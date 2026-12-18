import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const prompt = '请总结这段记录。';
const fragment = '每日上午九点取样。';
const body = '# 海温观测\n\n' + fragment + '\n\n测量值123456\n下周继续';
const frame = (state = 'ready', epoch = '7'.repeat(32), messages = []) =>
  ({ ok: true, value: { state, messages, turn: '', epoch } });

async function prepare(t) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  const requests = [];
  const host = { serve: () => frame() };
  await page.exposeFunction('runDesktop', payload => {
    requests.push(payload);
    return host.serve(payload);
  });
  const field = page.locator('.wh-desktop-form textarea');
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea')?.disabled === false);
  await field.fill(prompt);
  const dialog = page.locator('.wh-file-dialog');
  const original = dialog.getByLabel('文件正文');
  const pick = async () => {
    await page.getByLabel('选择图片或文本').setInputFiles({
      name: '文件名不会上传.md', mimeType: 'text/markdown', buffer: Buffer.from(body),
    });
    await original.waitFor();
  };
  const select = async part => {
    await original.evaluate((el, value) => {
      el.focus();
      const i = el.value.indexOf(value);
      el.setSelectionRange(i, i + value.length);
    }, part);
    await button('仅附选中文字').click();
  };
  const send = async () => { await field.press('Enter'); await button('确认发送').waitFor(); };
  return { ...ui, field, pick, dialog, original, requests, host, select, send };
}

native('attachment: review only the selected part, validate cut boundaries and send once without a filename', async t => {
  const { page, button, field, pick, dialog, original, requests, host, select, send, calls, errors } = await prepare(t);
  await pick();
  await select('123456\n下周继续');
  await dialog.getByText(/请检查选中内容/).waitFor();
  await select(fragment);
  await button('预览附件').click();
  assert.equal(await original.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), fragment);
  await button('返回对话').click();
  await send();
  assert.equal(await dialog.locator('.wh-file-review').textContent(), fragment);
  await button('返回编辑').click();
  await send();
  assert.ok(requests.every(req => req.op === 'read'));
  requests.length = 0;
  host.serve = req => req.op !== 'send' ? frame() : frame('ready', undefined, [
    { role: 'user', text: prompt, attachment: 'text' }, { role: 'assistant', text: '已整理，温度为 $T_i$。' },
  ]);
  await button('确认发送').evaluate(el => { el.click(); el.click(); });
  await page.locator('.wh-desk-log math').waitFor();
  assert.deepEqual(requests.map(req => req.op), ['read', 'send']);
  assert.deepEqual(requests[1].attachment, { kind: 'text', text: fragment });
  assert.equal(requests[1].text, prompt);
  assert.doesNotMatch(JSON.stringify(requests), /文件名不会上传|海温观测|下周继续/);
  assert.equal(await page.locator('.wh-file-sent').innerText(), '附带文本 · 仅本轮');
  assert.equal(await button('重新编辑提问').count(), 0);
  assert.equal(await field.inputValue(), '');
  assert.equal(await button('移除附件').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('attachment: offline, cancelled late proof and owner change never transmit the question or file', async t => {
  const { page, button, field, pick, dialog, requests, host, send, calls, errors } = await prepare(t);
  await pick();
  await button('返回对话').click();
  await send();
  host.serve = () => frame('offline');
  await button('确认发送').click();
  await dialog.getByText(/模型未连接/).waitFor();
  assert.equal(await field.inputValue(), prompt);
  await button('返回编辑').click();
  await send();
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const late = new Promise(resolve => { release = resolve; });
  host.serve = () => { entered(); return late; };
  await button('确认发送').click();
  await started;
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  release(frame());
  await send();
  host.serve = () => frame('ready', '8'.repeat(32));
  await button('确认发送').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), '');
  assert.equal(await button('移除附件').count(), 0);
  assert.ok(requests.every(req => req.op === 'read'));
  assert.doesNotMatch(JSON.stringify(requests), /总结|取样|文件名|海温/);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('attachment: paste and drop stay local, revoke image URL and clear attachment on navigation', async t => {
  const { page, button, field, dialog, requests, original, errors } = await prepare(t);
  await page.setViewportSize({ width: 320, height: 700 });
  await field.evaluate(async el => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const png = await new Promise(resolve => canvas.toBlob(resolve));
    const data = new DataTransfer();
    data.items.add(new File([png], '海岸.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const img = dialog.locator('img');
  await img.waitFor();
  const url = await img.getAttribute('src');
  assert.match(url, /^blob:/);
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await button('关闭预览').click();
  await field.press('Enter');
  await dialog.getByText(/当前对话不上传图片/).waitFor();
  await button('移除图片').click();
  assert.equal(await page.evaluate(src => fetch(src).then(() => false, () => true), url), true);
  await field.evaluate((el, text) => {
    const data = new DataTransfer();
    data.items.add(new File([text], '单次材料.txt', { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, body);
  await original.waitFor();
  assert.equal(await original.inputValue(), body);
  await button('返回对话').click();
  await button('今日概览').click();
  await button('与我对话').click();
  await page.waitForFunction(value => document.querySelector('.wh-desktop-form textarea')?.value === value, prompt);
  assert.equal(await button('移除附件').count(), 0);
  assert.ok(requests.every(req => req.op === 'read'));
  assert.deepEqual(errors, []);
});
