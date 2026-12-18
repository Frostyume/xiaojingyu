import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const first = '整理蓝色海岸路线';
const second = '读书笔记 · 第二节';
const reply = (epoch = '7'.repeat(32), messages = []) => ({ ok: true, value: { state: 'offline', messages, turn: '', epoch } });

async function prepare(t) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  const requests = [];
  const host = { serve: () => reply() };
  await page.exposeFunction('runDesktop', payload => {
    requests.push(payload);
    return host.serve(payload);
  });
  const field = page.locator('.wh-desktop-form textarea');
  const ready = value => page.waitForFunction(text => {
    const el = document.querySelector('.wh-desktop-form textarea');
    return el && !el.disabled && text === el.value;
  }, value);
  await ready('');
  const dialog = page.locator('.wh-history-dialog');
  const open = async () => { await button('对话历史').click(); await dialog.waitFor(); };
  const select = dialog.locator('.wh-history-pick');
  const create = async () => {
    await open();
    await button('新对话').click();
    await dialog.waitFor({ state: 'detached' });
    await ready('');
  };
  return { ...ui, dialog, open, create, ready, field, select, requests, host };
}

native('desktop history: draft switch, delayed proof, delete, and no implicit transmission', async t => {
  const { page, button, dialog, open, create, ready, field, select, requests, host, errors, calls } = await prepare(t);
  await field.fill(first);
  await create();
  const original = requests[0].view;
  assert.notEqual(original, requests.at(-1).view);
  await field.fill(second);
  await page.setViewportSize({ width: 320, height: 660 });
  await open();
  assert.equal(await select.count(), 2);
  assert.ok(await dialog.evaluate(n => n.scrollWidth <= n.clientWidth));
  assert.match(await select.first().innerText(), /第二节/);
  assert.match(await select.last().innerText(), /蓝色海岸/);
  let finish;
  const hold = new Promise(resolve => { finish = resolve; });
  host.serve = () => hold;
  await select.last().click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea')?.disabled);
  assert.equal(await field.inputValue(), '');
  finish(reply());
  host.serve = () => reply();
  await ready(first);
  assert.equal(requests.at(-1).view, original);
  await open();
  await dialog.locator('.wh-history-remove').first().click();
  await page.keyboard.press('Escape');
  await select.first().waitFor();
  assert.ok(requests.every(r => r.op === 'read'));
  await dialog.locator('.wh-history-remove').first().click();
  await button('确认删除').click();
  await ready('');
  await page.getByText('已删除当前对话。', { exact: true }).waitFor();
  assert.equal(requests.filter(r => r.op === 'clear' && r.view === original).length, 1);
  await open();
  await select.last().click();
  await ready(second);
  assert.ok(requests.every(r => !Object.hasOwn(r, 'text') && !Object.hasOwn(r, 'messages')));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('desktop history: owner changes discard titles, drafts and stale operations', async t => {
  const { page, button, open, create, field, select, requests, host, errors } = await prepare(t);
  await field.fill(first);
  await create();
  await field.fill(second);
  host.serve = () => reply('e'.repeat(32));
  await button('对话历史').click();
  await page.getByText(/桌面连接已变化/).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await select.count(), 0);
  await button('重新读取').click();
  await open();
  assert.equal(await select.count(), 0);
  await page.locator('.wh-history-empty').waitFor();
  assert.equal(await page.locator('.wh-history-remove,.wh-history-export').count(), 0);
  assert.equal(await page.getByText(/蓝色海岸|第二节/).count(), 0);
  assert.ok(requests.every(r => r.op === 'read'));
  assert.deepEqual(errors, []);
});

const seed = [{ role: 'user', text: first }, { role: 'assistant', text: '周六去海边。' }];
const password = '仅合成测试使用的长口令-4321';
const stamp = { id: 'a'.repeat(32), savedAt: Date.UTC(2026, 2, 10, 10, 30) };

async function vault(t) {
  const ui = await openWorkspace(t, client, null, 'personal', { secure: true });
  const { page, button } = ui;
  const requests = [], views = new Map();
  const host = { epoch: '7'.repeat(32), saved: null, accept: null };
  await page.exposeFunction('runDesktop', async body => {
    requests.push(body);
    const special = await host.accept?.(body);
    if (special) return special;
    const ok = value => ({ ok: true, value });
    const slot = host.epoch + ':' + body.view;
    if (body.op === 'read') {
      if (!views.has(slot)) views.set(slot, requests.length === 1 ? seed : []);
      const messages = views.get(slot);
      const result = reply(host.epoch, messages);
      if (body.archive) result.value.completed = messages.length ? [0, 1] : [];
      return result;
    }
    if (body.op === 'resume') {
      views.set(slot, body.messages);
      return reply(host.epoch, body.messages);
    }
    if (body.op === 'copies') return ok({ copies: host.saved ? [stamp] : [] });
    if (body.op === 'saveCopy') { host.saved = body.serialized; return ok(stamp); }
    if (body.op === 'loadCopy') return ok({ serialized: host.saved });
    if (body.op === 'deleteCopy') { host.saved = null; return ok({ deleted: true }); }
    return { ok: false, error: { code: 'bad-request' } };
  });
  await page.setViewportSize({ width: 1280, height: 780 });
  await button('打开个人空间').click();
  const field = page.locator('.wh-desktop-form textarea:enabled');
  await field.waitFor();
  const open = async () => {
    const trigger = (await page.viewportSize()).width >= 860 ? '个人对话历史' : '对话历史';
    await button(trigger).click();
    await page.locator('.wh-history-dialog').waitFor();
  };
  const prepareCopy = async () => {
    await field.fill(second);
    await open();
    await button('保存加密副本').click();
    await page.getByLabel('设置口令').fill(password);
    await page.getByLabel('再次输入口令').fill(password);
    await button('生成加密副本').click();
    await button('保存到本机').waitFor({ timeout: 15000 });
  };
  const count = op => requests.filter(req => req.op === op).length;
  return { ...ui, field, host, requests, open, prepareCopy, count };
}

native('desktop history: a saved encrypted copy survives a fresh view, requires preview and deletes only after confirmation', async t => {
  const { page, field, host, requests, button, open, prepareCopy, count, calls, errors } = await vault(t);
  assert.equal(await button('对话历史').count(), 0);
  await prepareCopy();
  assert.equal(count('saveCopy') + count('copies'), 0);
  await button('保存到本机').evaluate(el => { el.click(); el.click(); });
  await page.getByText(/已保存到本机 · /).waitFor();
  assert.ok(!(await page.locator('dialog[open]').innerText()).includes('尚未保存'));
  assert.equal(count('saveCopy'), 1);
  const save = requests.find(req => req.op === 'saveCopy');
  assert.deepEqual(Object.keys(save).sort(), ['epoch', 'op', 'serialized', 'view']);
  assert.equal(save.epoch, host.epoch);
  assert.equal(save.view, requests[0].view);
  assert.equal(JSON.parse(save.serialized).format, 'whale-desktop');
  for (const text of [password, first, second, seed[1].text]) assert.ok(!JSON.stringify(requests).includes(text));
  await page.keyboard.press('Escape');
  assert.equal(await button('个人对话历史').evaluate(el => document.activeElement === el), true);
  await button('切回开发空间').click();
  host.epoch = '8'.repeat(32);
  await button('打开个人空间').click();
  await field.waitFor();
  await page.setViewportSize({ width: 320, height: 690 });
  await page.evaluate(() => document.body.toggleAttribute('data-ds-dark-theme', true));
  assert.equal(await button('个人对话历史').count(), 0);
  await open();
  assert.equal(count('copies'), 0);
  assert.equal((await page.locator('.wh-history-dialog').innerText()).includes(first), false);
  await button('本机加密副本').click();
  const saved = page.locator('.wh-copy-list');
  await saved.locator('.wh-copy-open').waitFor();
  assert.equal(count('loadCopy'), 0);
  assert.ok(await saved.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(!(await saved.innerText()).includes(stamp.id));
  await saved.locator('.wh-copy-open').click();
  const pass = page.getByLabel('副本口令');
  await pass.fill(password + 'x');
  await button('解密预览').click();
  await page.getByText(/未能打开副本/).waitFor({ timeout: 15000 });
  assert.equal(await pass.inputValue(), '');
  assert.equal(count('resume'), 0);
  await pass.fill(password);
  await button('解密预览').click();
  await page.locator('.wh-archive-preview').waitFor({ timeout: 15000 });
  assert.match(await page.locator('.wh-archive-preview').innerText(), /读书笔记/);
  assert.equal(count('resume'), 0);
  assert.ok(!JSON.stringify(requests).includes(password));
  await button('恢复为新对话').click();
  await page.waitForFunction(text => document.querySelector('.wh-desktop-form textarea:enabled')?.value === text, second);
  assert.equal(count('resume'), 1);
  assert.deepEqual(requests.find(req => req.op === 'resume').messages, seed);
  assert.equal(count('send'), 0);
  await open();
  await button('本机加密副本').click();
  await saved.locator('.wh-copy-delete').click();
  assert.equal(count('deleteCopy'), 0);
  await button('取消').click();
  await saved.locator('.wh-copy-delete').click();
  await button('确认删除副本').evaluate(el => { el.click(); el.click(); });
  await page.getByText('本机副本已删除', { exact: true }).waitFor();
  assert.equal(count('deleteCopy'), 1);
  assert.equal(host.saved, null);
  assert.equal(count('clear'), 0);
  assert.equal(count('send'), 0);
  for (const row of requests.filter(r => ['copies','loadCopy','deleteCopy'].includes(r.op))) {
    assert.equal(row.epoch, host.epoch);
    assert.deepEqual(Object.keys(row).sort(), row.op === 'copies' ? ['epoch', 'op', 'view'] : ['epoch', 'id', 'op', 'view']);
    if (row.op !== 'copies') assert.equal(row.id, stamp.id);
    assert.ok(requests.slice(0, requests.indexOf(row)).some(r => r.op === 'read' && r.view === row.view));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('desktop history: unsupported, invalid and stale copy receipts cannot disclose data or trigger retries', async t => {
  const { page, host, button, open, count, errors } = await vault(t);
  let mode = 'bad-request';
  host.accept = body => {
    if (body.op !== 'copies') return;
    return mode === 'invalid' ? { ok: true, value: { copies: [{ ...stamp, text: '不能出现的内容' }] } } :
      { ok: false, error: { code: mode, message: mode, details: {} } };
  };
  await open();
  await button('本机加密副本').click();
  await page.getByText(/本机副本功能暂不可用/).waitFor();
  assert.equal(count('copies'), 1);
  await button('返回历史').click();
  mode = 'invalid';
  await button('本机加密副本').click();
  await page.getByText(/未能核对本机副本/).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('不能出现的内容'));
  assert.equal(await page.locator('.wh-copy-open').count(), 0);
  await button('返回历史').click();
  mode = 'session-changed';
  await button('本机加密副本').click();
  await page.getByText(/桌面连接已变化/).waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(count('copies'), 3);
  assert.equal(count('saveCopy') + count('loadCopy') + count('resume') + count('deleteCopy'), 0);
  assert.deepEqual(errors, []);
});

native('desktop history: full vault preserves the encrypted file path and an interrupted write never claims success', async t => {
  const { page, button, open, prepareCopy, host, count, errors } = await vault(t);
  const full = 'copy-limit';
  host.accept = body => body.op === 'saveCopy' ? { ok: false, error: { code: full, message: full, details: {} } } : undefined;
  await prepareCopy();
  await button('保存到本机').click();
  await page.getByText(/本机已有 12 份副本/).waitFor();
  assert.equal(count('saveCopy'), 1);
  assert.equal(count('deleteCopy'), 0);
  const encrypted = await page.getByLabel('加密内容', { exact: true }).inputValue();
  await button('返回历史').click();
  await button('打开文件或粘贴密文').click();
  await page.getByLabel('粘贴加密内容').fill(encrypted);
  await page.getByLabel('副本口令').fill(password);
  await button('解密预览').click();
  await page.locator('.wh-archive-preview').waitFor({ timeout: 15000 });
  assert.equal(count('resume') + count('loadCopy'), 0);
  await page.keyboard.press('Escape');
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  host.accept = body => body.op === 'saveCopy' ? pending : undefined;
  await prepareCopy();
  await button('保存到本机').click();
  await page.getByText('正在核对操作结果…', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByText(/本机副本操作结果尚未确认/).waitFor();
  finish({ ok: true, value: stamp });
  await open();
  assert.equal(await page.getByText(/已保存到本机 · /).count(), 0);
  assert.equal(count('saveCopy'), 2);
  assert.deepEqual(errors, []);
});

native('desktop history: busy preserves drafts, interrupted deletion and private input stay guarded', async t => {
  const { page, button, open, field, requests, host, errors } = await prepare(t);
  host.serve = body => body.op === 'send' ? { ok: false, error: { code: 'busy', message: 'busy', details: {} } } : reply();
  await field.fill(first);
  await field.press('Enter');
  await page.waitForFunction(() => !!document.querySelector('.wh-desk-notice')?.textContent && !document.querySelector('.wh-desk-notice')?.textContent.includes('正在发送'));
  assert.match(await page.locator('.wh-desk-notice').innerText(), /草稿已保留/);
  assert.equal(await field.inputValue(), first);
  await field.fill('授权任务台 ' + 'b'.repeat(12));
  await button('对话历史').click();
  await page.getByText(/请先移除草稿/).waitFor();
  await field.fill(first);
  await open();
  await page.locator('.wh-history-remove').first().click();
  let finish;
  const hold = new Promise(resolve => { finish = resolve; });
  host.serve = () => hold;
  await button('确认删除').click();
  await page.keyboard.press('Escape');
  await page.getByText(/删除结果尚未核对/).waitFor();
  finish(reply());
  assert.ok(await button('对话历史').isDisabled());
  assert.equal(requests.filter(r => r.op === 'send').length, 1);
  assert.ok(!JSON.stringify(requests).includes('授权任务台'));
  assert.deepEqual(errors, []);
});
