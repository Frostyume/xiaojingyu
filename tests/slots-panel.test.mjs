import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openWorkspace } from './whale-browser.mjs';

const start = Date.UTC(2026, 11, 15, 8);
const until = start + 15 * 60000;
const list = { state: 'ready', readOnly: false, until, page: 0, total: 0, items: [] };
const query = { op: 'slots', day: 'today', minutes: 30 };
const sample = (request = query, at = start) => ({
  state: 'ready', readOnly: false, until,
  slots: { state: 'ready', day: request.day, minutes: request.minutes, at, expires: at + 300000,
    date: request.day === 'today' ? '2026-12-15' : '2026-12-16', syncedText: '2026-12-15 07:51',
    rows: request.minutes === 30 ? [
      { start: '09:00', end: '09:30' }, { start: '12:15', end: '12:45' }, { start: '17:30', end: '18:00' },
    ] : [{ start: '09:15', end: '10:15' }, { start: '16:00', end: '17:00' }] },
});
const unavailable = (request = query) => ({
  state: 'ready', readOnly: false, until, slots: { state: 'unavailable', day: request.day,
    minutes: request.minutes, at: start, expires: start + 15000, rows: [] },
});

// Exercise the real Host and encrypted task channel using an isolated local responder.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-slots-panel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  const id = createIdentity();
  const health = { protocol: 2, pid: 42, instance: randomUUID(), at: start, startedAt: start - 1000,
    workspacePublic: id.publicKey, workspaceTasks: true, workspaceApps: false,
    stateWritable: true, storage: true, delegations: { enabled: true, active: 0, awaiting: 0,
      paused: 0, blocked: 0, completedToday: 0 } };
  fs.writeFileSync(path.join(dir, 'bridge.lock'), '42');
  t.mock.method(Date, 'now', () => health.at);
  let rpc;
  apply({ connection: { rpc: { handle: (_, fn) => { rpc = fn; } } } }, { bridgeRoot: root });
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  function call(request, view = 'a'.repeat(32), peer = owner) {
    fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify(health));
    return rpc('tasks', { view, request }, AbortSignal.timeout(4000), peer);
  }
  let taskPeer;
  async function answer(request, reply) {
    const pending = call(request);
    const file = path.join(dir, requestFile);
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
    const { nonce, body } = id.open(envelope);
    assert.deepEqual(body, request);
    taskPeer ??= envelope.from;
    assert.equal(envelope.from, taskPeer);
    const response = id.seal(envelope.from, { nonce, at: Date.now(), reply });
    fs.writeFileSync(path.join(dir, answerFile), JSON.stringify(response));
    return pending;
  }
  return { call, answer, health, owner, hasRequest: () => fs.existsSync(path.join(dir, requestFile)) };
}

test('slots panel: requires the same writable task view and expires the result independently', async t => {
  const { answer, call, health, owner, hasRequest } = fixture(t);
  assert.equal((await call(query)).error.code, 'need-connect');
  for (const invalid of [{ minutes: '30' }, { minutes: 45 }, { day: 'yesterday' }, { reserve: true }]) {
    assert.equal((await call({ ...query, ...invalid })).error.code, 'bad-request');
  }
  await answer({ op: 'connect' }, { state: 'pending', readOnly: false, code: 'a'.repeat(12), until: start + 120000 });
  assert.equal((await call(query)).error.code, 'denied');
  const read = { op: 'list', page: 0 };
  await answer(read, list);
  assert.equal((await call(query, 'b'.repeat(32))).error.code, 'need-connect');
  assert.equal((await call(query, undefined, { ...owner, signal: new AbortController().signal })).error.code, 'need-connect');
  assert.equal(hasRequest(), false);
  assert.deepEqual((await answer(query, sample())).value, { ...sample(), remainingMs: 30000 });
  const tomorrow = { ...query, day: 'tomorrow', minutes: 60 };
  assert.deepEqual((await answer(tomorrow, sample(tomorrow))).value, { ...sample(tomorrow), remainingMs: 30000 });
  assert.deepEqual((await answer(query, unavailable())).value, { ...unavailable(), remainingMs: 15000 });
  health.at += 15000;
  const empty = sample(query, health.at);
  empty.slots.rows = [];
  assert.deepEqual((await answer(query, empty)).value, { ...empty, remainingMs: 30000 });
  assert.deepEqual((await answer(read, list)).value, { ...list, remainingMs: 30000 });
  health.at = until - 2000;
  assert.equal((await answer(query, sample(query, health.at))).value.remainingMs, 2000);
  health.at = until;
  assert.equal((await call(query)).error.code, 'need-connect');
  assert.equal(hasRequest(), false);
});

test('slots panel: rejects mismatched, expired, malformed or over-disclosing replies and blocks history', async t => {
  const { answer, call, health, hasRequest } = fixture(t);
  await answer({ op: 'connect' }, { ...list, readOnly: true });
  assert.equal((await call(query)).error.code, 'denied');
  await answer({ op: 'list', page: 0 }, list);
  const result = sample(), { rows } = result.slots;
  for (const change of [
    { day: 'tomorrow' }, { minutes: 60 }, { date: '2026-02-30' }, { syncedText: '2026-12-15 25:01' },
    { at: start + 1 }, { expires: start }, { expires: start + 300001 }, { state: 'unavailable' },
    { rows: [...rows, rows[0]] }, { rows: [rows[0], rows[0]] }, { rows: [{ start: '08:45', end: '09:15' }] },
    { rows: [{ start: '09:05', end: '09:35' }] }, { rows: [{ start: '17:45', end: '18:15' }] },
    { rows: [{ ...rows[0], title: 'private-event' }] }, { revision: 'private-calendar' },
  ]) {
    const reply = await answer(query, { ...result, slots: { ...result.slots, ...change } });
    assert.equal(reply.error?.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(reply), /private-|09:00/);
  }
  assert.equal((await answer(query, { ...result, until: until - 1 })).error.code, 'denied');
  assert.equal((await answer(query, { ...result, readOnly: true })).error.code, 'denied');
  assert.equal((await answer({ op: 'list', page: 0 }, result)).error.code, 'unavailable');
  health.delegations.enabled = false;
  health.workspaceTaskHistory = true;
  assert.equal((await call(query)).error.code, 'unavailable');
  assert.equal(hasRequest(), false);
});

if (process.env.WHALE_TEST_REACT_DIR) test('slots panel: 320px explicit keyboard query, list navigation and expiry after sleep', async t => {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 760 });
  const requests = [];
  let mode = 'ready';
  await page.exposeFunction('runTask', ({ view, request }) => {
    requests.push({ view, request });
    const ready = (value, remainingMs = 30000) => ({ ok: true, value: { ...value, remainingMs } });
    if (request.op === 'connect') return ready({ state: 'pending', until, code: 'a'.repeat(12), readOnly: false });
    if (request.op === 'list') {
      const items = Array.from({ length: request.page ? 1 : 5 }, (_, i) => ({ status: 'active', goal: 'private-goal',
        id: 'c_' + String(i + request.page * 5).padStart(16, '0'), actions: [] }));
      return ready({ ...list, page: request.page, total: 6, items, readOnly: mode === 'history' });
    }
    if (request.op === 'today') return ready({ state: 'ready', readOnly: false, until,
      today: { date: '2026-12-15', total: 0, more: 0, items: [] } });
    if (request.op === 'approvals') return ready({ state: 'ready', readOnly: false, until, approvals: { at: start, rows: [] } });
    assert.equal(request.op, 'slots');
    if (mode === 'unavailable') return ready(unavailable(request));
    const result = sample(request);
    if (mode === 'empty') result.slots.rows = [];
    if (mode === 'corrupt') result.slots.rows[0].title = 'private-event';
    if (mode === 'expires') result.slots.expires = start + 15000;
    return ready(result, mode === 'short' ? 5000 : 30000);
  });
  const search = page.locator('details.wh-slot-search');
  const summary = search.locator('summary');
  const day = page.getByRole('combobox', { name: '日期' });
  const duration = page.getByRole('combobox', { name: '时长' });
  const submit = button('查询空档');
  const panel = page.locator('.wh-tasks');
  const heading = page.locator('.wh-slots-heading');
  const rows = page.locator('.wh-slots li');
  const fits = async () => assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const open = async () => {
    const before = requests.length;
    await summary.press('Enter');
    await day.waitFor();
    assert.match(await search.innerText(), /已同步.*日历.*下次提醒.*不会预约/);
    await fits();
    assert.equal(requests.length, before);
  };
  await button('我的日程').click();
  await visible('在“任务中心”授权后展开“查空档”，可查看今天或明天的候选时段。');
  await button('任务中心').click();
  assert.equal(await search.count(), 0);
  assert.deepEqual(requests, []);
  await button('连接我的委托').click();
  await button('我已授权，查看委托').waitFor();
  assert.equal(await search.count(), 0);
  await button('我已授权，查看委托').click();
  await button('下一页').click();
  await visible('第 2 / 2 页');
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => now;
    window.resumeSlots = (type, elapsed) => {
      now += elapsed;
      (type === 'visibilitychange' ? document : window).dispatchEvent(new Event(type));
    };
    const initial = window.reply;
    window.refreshes = 0;
    Object.defineProperty(window, 'reply', { get() { window.refreshes++; return initial; } });
  });
  for (const name of ['今日待办', '待确认委托']) {
    await button(name).click();
    assert.equal(await search.count(), 0);
    await button('全部委托').click();
    await visible('第 2 / 2 页');
    assert.equal(await summary.innerText(), '查空档');
  }
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list', 'list', 'today', 'list', 'approvals', 'list']);
  await open();
  await page.keyboard.press('Tab');
  assert.equal(await day.evaluate(el => el === document.activeElement), true);
  assert.equal(await day.inputValue(), 'today');
  assert.equal(await duration.inputValue(), '30');
  await day.selectOption('tomorrow');
  await duration.selectOption('60');
  assert.equal(requests.length, 7);
  await submit.press('Enter');
  await visible('候选空档 · 明天 60 分钟');
  assert.equal(await heading.evaluate(el => el === document.activeElement), true);
  assert.deepEqual(requests.at(-1).request, { op: 'slots', day: 'tomorrow', minutes: 60 });
  assert.deepEqual(await rows.allTextContents(), ['09:15–10:15', '16:00–17:00']);
  const text = await panel.innerText();
  assert.match(text, /2026-12-16 · 桥接本机时间 09:00–18:00/);
  assert.match(text, /日历同步于 2026-12-15 07:51/);
  assert.match(text, /未预约/);
  assert.doesNotMatch(text, /private-goal|c_[a-f0-9]{16}/);
  assert.deepEqual(await panel.locator('button').allTextContents(), ['全部委托', '断开授权', '查询空档']);
  await fits();
  await open();
  assert.equal(await day.inputValue(), 'tomorrow');
  assert.equal(await duration.inputValue(), '60');
  await day.selectOption('today');
  await duration.selectOption('30');
  mode = 'empty';
  await submit.click();
  await visible('本次范围内未找到匹配的空档。');
  assert.deepEqual(requests.at(-1).request, query);
  assert.equal(await rows.count(), 0);
  await open();
  mode = 'unavailable';
  await submit.click();
  await visible('目前无法核对空档。请检查日历订阅和最近一次同步的覆盖范围。');
  assert.doesNotMatch(await panel.innerText(), /日历同步于|2026-12-1/);
  await button('全部委托').click();
  await visible('第 2 / 2 页');
  assert.deepEqual(requests.at(-1).request, { op: 'list', page: 1 });
  mode = 'corrupt';
  await open();
  await submit.click();
  await visible('未能确认操作结果，请刷新核对。');
  assert.doesNotMatch(await panel.textContent(), /private-event|日历同步于/);
  await button('重新读取委托').click();
  await visible('第 1 / 2 页');
  for (const [event, lifetime, state] of [['focus', 5000, 'short'], ['pageshow', 15000, 'expires'],
    ['visibilitychange', 30000, 'ready']]) {
    mode = state;
    await open();
    await submit.click();
    await visible('候选空档 · 今天 30 分钟');
    await fits();
    const count = requests.length;
    await page.evaluate(([type, ms]) => window.resumeSlots(type, ms), [event, lifetime - 1]);
    assert.equal(await rows.count(), 3);
    await page.evaluate(type => window.resumeSlots(type, 1), event);
    assert.equal(await heading.count(), 0);
    assert.doesNotMatch(await panel.textContent(), /日历同步于|09:00–09:30/);
    assert.equal(requests.length, count);
    if (event === 'visibilitychange') mode = 'history';
    await button('重新读取委托').click();
    await visible('第 1 / 2 页');
  }
  assert.equal(await search.count(), 0);
  assert.equal(await button('待确认委托').count(), 0);
  assert.equal(await page.evaluate(() => window.refreshes), 0);
  assert.equal(new Set(requests.map(r => r.view)).size, 1);
  assert.equal(requests.filter(r => r.request.op === 'slots').length, 7);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
