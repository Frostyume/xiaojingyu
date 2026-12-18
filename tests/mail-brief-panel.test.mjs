import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
import { mailBrief } from '../runtime/kernel/mail-brief.js';
import { importantMailRequest } from '../runtime/kernel/mail-input.js';

const now = new Date(2032, 1, 29, 12).getTime();
const yesterday = new Date(now).setHours(0, 0, 0, -1);
const alias = 'trial';
const prompt = '帮我整理一下今天的重要邮件。';
const from = 'review@trial.invalid';
const accounts = [{ alias, provider: 'qq' }];
const header = (subject, n, overrides = {}) => ({ subject, id: 'm_' + String(n).padStart(12, '0'),
  at: now - n, from, replyTo: from, ...overrides });
const samples = [
  header('直接展示 <img src=invalid> 请确认截止时间', 1),
  header('会议变更', 2, { replyTo: 'elsewhere@trial.invalid' }),
  header('阅读周报', 3),
  header('紧急催办', 4, { at: yesterday }),
  header('尚未到达', 5, { at: now + 1 }),
];
const ok = value => ({ ok: true, value });

test('mail brief: identical owner and DSH policies, no implicit send or external subject in templates', () => {
  // The web entry is self-contained and cannot import the private kernel.
  const embedded = fn => fn.toString().split('\n').map(line => '      ' + line).join('\n');
  assert.ok(client.includes(embedded(mailBrief)));
  assert.ok(client.includes(importantMailRequest.toString().split('\n').find(line => line.trim().startsWith('return /')).trim().replace('.test(question)', '.test(compact)')));
  const result = mailBrief(samples, true, now);
  assert.deepEqual([result.total, result.more, result.day, result.outside, result.unknown], [5, true, '2032-02-29', 1, 1]);
  assert.deepEqual(result.priority.map(x => x.row.id), [samples[0].id, samples[1].id]);
  assert.equal(result.priority[0].row, samples[0]);
  assert.doesNotMatch(result.priority[0].template, /直接展示|<img|invalid|收件人/);
  assert.match(result.priority[0].template, /截止/);
  assert.equal(result.priority[1].template, '');
  assert.deepEqual(result.ordinary.map(item => item.row), [samples[2]]);
  assert.equal(mailBrief([header('例行通知，无需回复', 1), header('Shipping update', 2)], false, now).ordinary.length, 2);
  assert.equal(mailBrief([], false, now).priority.length, 0);
  for (const sample of [header('请确认 OTP123456', 1), header('紧急汇款', 1), header('请确认登录码', 1), header('PIN code', 2), header('请确认密码', 2), header('邮件', 3, { replyTo: null }),
    header('账号将到期', 4, { from: 'no-reply@trial.invalid', replyTo: 'no-reply@trial.invalid' })]) {
    const page = mailBrief([sample], false, now);
    assert.equal([...page.priority, ...page.ordinary][0].template, '');
  }
});

async function opened(t, { query = prompt, at = now, late = false } = {}) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  const requests = [];
  const until = at + 800000;
  const ready = (status = 'idle', items = [], values = {}) => ok({ state: 'ready', until, remainingMs: 30000,
    mail: { status, items, alias: status === 'idle' ? '' : alias, accounts, more: false, ...values } });
  const host = { serve: () => ready('headers', samples, { more: true }) };
  // React may still be reading the first snapshot. Never jump to 2032 mid-read.
  const field = page.locator('.wh-desktop-form textarea:enabled');
  await field.waitFor();
  await page.evaluate(at => {
    window.clock = at;
    Date.now = () => window.clock;
    window.reply.value.at = at;
  }, at);
  await page.exposeFunction('runTask', body => {
    requests.push(body);
    if (body.request.op === 'mailConnect') return ready();
    if (late) return page.evaluate(() => { window.clock += 300; }).then(() => ready('loading'));
    return host.serve(body.request);
  });
  await button('刷新').click();
  await field.fill(query);
  await field.press('Enter');
  await button('连接邮件').waitFor();
  assert.deepEqual(requests, []);
  await button('连接邮件').click();
  await button('查未读').waitFor();
  const ops = () => requests.map(row => row.request.op);
  assert.deepEqual(ops(), ['mailConnect']);
  const panel = page.locator('.wh-mail-session');
  const card = panel.locator('.wh-inbox-brief');
  const modal = panel.locator('dialog[open]');
  await button('查未读').click();
  if (late) await panel.getByText(/核对超时/).waitFor();
  else await card.waitFor();
  return { ...ui, field, card, panel, modal, ops, requests, host, ready };
}

native('mail brief: explicit sample, scoped result, local toggles and editable drafts on a narrow screen', async t => {
  const { page, button, field, card, panel, modal, ops, requests, calls, errors } = await opened(t);
  await page.setViewportSize({ width: 320, height: 720 });
  assert.match(await card.innerText(), /建议先看这 2 封/);
  assert.equal(await card.locator('img,iframe,a').count(), 0);
  assert.doesNotMatch(await card.innerText(), /紧急催办|尚未到达|m_\d{12}/);
  assert.equal(await card.locator('.wh-inbox-priority li').count(), 2);
  assert.equal(await card.locator('.wh-inbox-ordinary li').count(), 1);
  assert.ok(await card.evaluate(node => node.scrollWidth <= node.clientWidth));
  await button('手写回复草稿').click();
  assert.match(await modal.innerText(), /回复地址与发件人不同/);
  assert.equal(await modal.getByRole('textbox').inputValue(), '');
  assert.equal(await button('保存本地草稿').isDisabled(), true);
  await button('取消').click();
  await button('查看全部样本').click();
  assert.equal(await panel.locator('.wh-mail-header').count(), 5);
  await button('整理今天的重要邮件').click();
  await button('预填回复草稿').first().click();
  const input = modal.getByRole('textbox');
  assert.match(await input.inputValue(), /截止/);
  await input.fill('这份草稿不能出现在对话中');
  await page.keyboard.press('Escape');
  assert.deepEqual(ops(), ['mailConnect', 'mailFetch']);
  assert.equal(requests[1].request.alias, alias);
  await button('收起邮件').click();
  await field.waitFor();
  assert.equal(await field.inputValue(), '');
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /这份草稿|trial.invalid|催办/);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('mail brief: mismatched draft receipt clears sensitive content and offers a manual check, no replay', async t => {
  const { panel, modal, requests, button, host, ready, ops, errors } = await opened(t);
  await button('预填回复草稿').first().click();
  const text = '请确认时区。';
  await modal.getByRole('textbox').fill(text);
  host.serve = () => ready('saved', [{ from, replyTo: from, address: 'me@trial.invalid', id: 'd_deadbeef0001',
    subject: 'Re: 另一封不同的信', body: text }]);
  await button('保存本地草稿').click();
  await panel.getByText(/暂时无法核实结果/).waitFor();
  assert.equal(requests.at(-1).request.id, samples[0].id);
  assert.deepEqual(ops(), ['mailConnect', 'mailFetch', 'mailSave']);
  assert.doesNotMatch(await panel.innerText(), /正在核对邮件状态|已保存本地草稿|另一封|trial.invalid/);
  host.serve = () => ready();
  await button('重新读取邮件').click();
  await button('查未读').waitFor();
  assert.deepEqual(ops().slice(3), ['mailRead']);
  assert.deepEqual(errors, []);
});

for (const event of ['midnight', 'rollback', 'hide']) native('mail brief: purge a prefilled reply and stale controls on ' + event, async t => {
  const start = new Date(now).setHours(23, 59, 55, 0);
  const { page, panel, button, modal, ops, errors } = await opened(t, { at: start });
  await button('预填回复草稿').first().click();
  await modal.getByRole('textbox').fill('绝不能自动保存');
  const residual = await page.evaluate(event => {
    const input = document.querySelector('dialog[open] textarea');
    const save = document.querySelector('dialog[open] .wh-primary');
    window.clock += event === 'midnight' ? 5100 : event === 'rollback' ? -600 : 0;
    window.dispatchEvent(new Event(event === 'hide' ? 'pagehide' : 'focus'));
    save.click();
    return input.value;
  }, event);
  assert.equal(residual, '');
  assert.doesNotMatch(await panel.textContent(), /收件人|紧急催办|trial.invalid|绝不能|m_\d{12}/);
  assert.deepEqual(ops(), ['mailConnect', 'mailFetch']);
  assert.deepEqual(errors, []);
});

native('mail brief: a loading response arriving tomorrow cannot start a next-day poll', async t => {
  const start = new Date(now).setHours(23, 59, 59, 800);
  const { panel, ops, errors } = await opened(t, { at: start, late: true });
  assert.doesNotMatch(await panel.innerText(), /直接展示|trial.invalid/);
  assert.deepEqual(ops(), ['mailConnect', 'mailFetch']);
  assert.deepEqual(errors, []);
});
