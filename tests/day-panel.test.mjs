import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const question = '帮我看看明天有什么安排。';
const revision = 'b'.repeat(32);
const id = 'c_' + '3'.repeat(16);
const ok = value => ({ ok: true, value });

async function setup(t, ttl = 180000, options = {}) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  const now = Date.now(), until = now + 900000;
  const expiry = now + ttl;
  const title = '明天日程 · 2028-03-01';
  const assistant = { role: 'assistant', text: title + '\n按本机时间核对，冲突提醒 1 次。', cards: [{
    kind: 'calendar', title, detail: '日历忙段 1 段，委托提醒 1 次，冲突 1 次。空档仅供参考，未预约。',
    timeline: { day: '明天', date: '2028-03-01', expires: expiry, expiresInMs: ttl, partial: false,
      rows: [{ type: 'busy', start: '14:30', end: '15:30' }, { type: 'reminder', start: '15:00', conflict: true, id }],
      gaps: [{ start: '09:00', end: '09:30' }] },
  }] };
  if (options.corrupt) assistant.cards[0].timeline.rows[1].goal = '私人委托';
  const messages = [{ role: 'user', text: question, cards: [] }, assistant];
  if (options.history) messages.push({ role: 'user', text: '继续', cards: [] });
  const requests = [];
  await page.exposeFunction('runTask', ({ request, view }) => {
    requests.push(request);
    if (request.op === 'dialogConnect') return ok({
      state: 'pending', code: 'ab0123456789', remainingMs: 120000, until: Date.now() + 120000,
    });
    if (request.op === 'dialogWatch') return options.watch ? options.watch(until) : ok({ state: 'watch', until, changed: true });
    if (request.op === 'dialogRead') return ok({ state: 'ready', until, remainingMs: 900000,
      dialog: { model: 'offline', revision, messages } });
    return options.task ? options.task(request, view) : ok({ state: 'denied' });
  });
  const desktop = page.locator('.wh-desktop-form textarea');
  await desktop.fill('今天有哪些事要处理？');
  await button('转到授权对话').waitFor();
  await desktop.fill(question);
  await button('转到授权对话').click();
  await button('检查授权').click();
  const field = page.locator('.wh-paired textarea');
  const card = page.locator('.wh-day-agenda');
  if (!options.corrupt) {
    await card.waitFor();
    assert.equal(await field.inputValue(), question);
    assert.deepEqual(requests, [{ op: 'dialogConnect' }, { op: 'dialogRead' }]);
  }
  return { ...ui, field, requests, card };
}

native('day: paired actions prefill only, preserve drafts and do not expose the reminder id', async t => {
  const { page, card, field, button, requests, errors } = await setup(t);
  await page.setViewportSize({ width: 320, height: 740 });
  assert.equal(await card.locator('.wh-day-conflict').count(), 1);
  assert.ok(await card.evaluate(node => node.clientWidth >= node.scrollWidth));
  assert.ok(!(await card.evaluate(node => node.outerHTML)).includes(id));
  await button('选择空档').click();
  assert.equal(await field.inputValue(), question);
  await field.fill('');
  await button('选择空档').click();
  assert.equal(await field.inputValue(), '帮我找明天 30 分钟空档');
  await field.fill('');
  await button('刷新日程').click();
  assert.equal(await field.inputValue(), '明天有什么安排');
  await button('查看提醒').click();
  await button('申请任务授权').waitFor();
  assert.equal(requests.length, 2);
  assert.deepEqual(errors, []);
});

native('day: expire a live card and the associated review without requesting access', async t => {
  const { page, card, button, requests, errors } = await setup(t, 2500);
  await button('查看提醒').click();
  await button('申请任务授权').waitFor();
  await card.getByText(/日程快照已过期/).waitFor({ timeout: 7500 });
  assert.equal(await card.locator('button').count(), 0);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(requests.length, 2);
  assert.deepEqual(errors, []);
});

native('day: newer owner turn removes existing controls without replacing the draft', async t => {
  const { field, card, button, requests, errors } = await setup(t);
  await button('关注更新').click();
  await button('刷新并保留草稿').waitFor();
  assert.match(await card.innerText(), /对话已有更新/);
  assert.equal(await card.locator('button').count(), 0);
  assert.equal(await field.inputValue(), question);
  assert.deepEqual(requests.slice(2), [{ op: 'dialogWatch', revision }]);
  assert.deepEqual(errors, []);
});

native('day: earlier turns never restore time-sensitive actions', async t => {
  const { card, errors } = await setup(t, 180000, { history: true });
  assert.match(await card.innerText(), /历史快照/);
  assert.equal(await card.locator('button').count(), 0);
  assert.deepEqual(errors, []);
});

native('day: extra fields fail closed before rendering the information or allowing actions', async t => {
  const { page, card, requests, errors } = await setup(t, 180000, { corrupt: true });
  await page.waitForFunction(() => !document.querySelector('.wh-dialog code'));
  assert.equal(await card.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').innerText(), /私人委托|冲突提醒|查看提醒/);
  assert.equal(requests.length, 2);
  assert.deepEqual(errors, []);
});

for (const changed of [false, true]) native('day: hold task authorization until watch resolves, changed=' + changed, async t => {
  let entered, release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const { button, requests, card, errors, page } = await setup(t, 180000, {
    watch: async until => {
      entered();
      await gate;
      return ok({ state: 'watch', until, changed });
    },
    task: req => {
      if (req.op === 'connect') return ok({ state: 'pending', code: 'a'.repeat(12),
        remainingMs: 119000, until: Date.now() + 119000 });
      return ok({ state: 'denied' });
    },
  });
  try {
    await button('关注更新').click();
    await started;
    await button('查看提醒').click();
    await button('申请任务授权').click();
    await page.waitForTimeout(120);
    assert.deepEqual(requests.slice(2), [{ op: 'dialogWatch', revision }]);
  } finally { release(); }
  if (changed) {
    await card.getByText(/对话已有更新/).waitFor();
    assert.equal(await button('检查任务授权').count(), 0);
    assert.equal(requests.length, 3);
  } else {
    await button('检查任务授权').waitFor();
    assert.deepEqual(requests.slice(3), [{ op: 'connect' }]);
  }
  assert.deepEqual(errors, []);
});

native('day: transport busy keeps the task view and a manual retry checks the latest task first', async t => {
  const attempts = [];
  const ui = await setup(t, 180000, {
    task: (req, view) => {
      attempts.push([req.op, view]);
      if (req.op === 'connect') return ok({ state: 'pending', code: 'a'.repeat(12),
        remainingMs: 119000, until: Date.now() + 119000 });
      if (attempts.length === 2) return { ok: false, error: { code: 'busy', message: 'busy', details: {} } };
      return ok({ state: 'ready', until: Date.now() + 600000, remainingMs: 29000, page: 0, readOnly: false,
        items: [{ id, goal: '散步', status: 'active', cadence: 'once', next: '2028-03-01 15:00',
          actions: ['reschedule'], revision: 'f'.repeat(64) }] });
    },
  });
  const { button, page, requests, errors } = ui;
  await button('查看提醒').click();
  await button('申请任务授权').click();
  await button('检查任务授权').click();
  await page.getByText('通道忙碌', { exact: true }).waitFor();
  assert.equal(attempts.length, 2);
  await button('关闭详情').click();
  await button('查看提醒').click();
  await button('改期').click();
  assert.deepEqual(attempts.map(row => row[0]), ['connect', 'locate', 'locate']);
  assert.equal(new Set(attempts.map(row => row[1])).size, 1);
  await button('09:00–09:30').click();
  const input = page.locator('dialog[open] input');
  assert.equal(await input.inputValue(), '2028-03-01T09:00');
  assert.equal(await button('09:00–09:30').getAttribute('aria-pressed'), 'true');
  await input.fill('2028-03-01T10:00');
  assert.equal(await button('09:00–09:30').getAttribute('aria-pressed'), 'false');
  assert.equal(requests.length, 5);
  assert.deepEqual(errors, []);
});
