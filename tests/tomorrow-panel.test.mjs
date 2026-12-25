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
const tomorrow = { op: 'tomorrow' };
const id = i => 'c_' + String(i + 1).padStart(16, '0');
const title = '<img src="invalid" onerror="window.leaked=1"> 核对资料';

function plan(state = 'ready', at = start) {
  const ready = state === 'ready', available = state !== 'unavailable';
  const items = available ? [
    { id: id(0), title, kind: 'waiting', start: '', end: '' },
    { id: id(1), title: 'x'.repeat(72), kind: 'waiting', start: ready ? '09:00' : '', end: ready ? '09:30' : '' },
    { id: id(2), title: '逾期样本', kind: 'overdue', start: ready ? '17:30' : '', end: ready ? '18:00' : '' },
  ] : [];
  return { state, date: '2026-12-16', at, expires: at + (available ? 300000 : 30000), total: available ? 5 : 0, items,
    syncedText: ready ? '2026-12-15 07:51' : '', conflicts: ready ? ['09:30', '12:03', '16:37'] : [],
    conflictCount: ready ? 4 : 0 };
}
const response = data => ({ state: 'ready', readOnly: false, until, tomorrow: data });

// Exercise the real Host and encrypted task channel using an isolated local responder.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-tomorrow-panel-'));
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

test('tomorrow panel: only a granted task view can read a plan and a short expiry does not consume its grant', async t => {
  const { answer, call, owner, health, hasRequest } = fixture(t);
  assert.equal((await call(tomorrow)).error.code, 'need-connect');
  for (const fields of [{ id: id(1) }, { page: 0 }, { minutes: 30 }, { reserve: true }]) {
    assert.equal((await call({ ...tomorrow, ...fields })).error.code, 'bad-request');
  }
  await answer({ op: 'connect' }, { state: 'pending', readOnly: false, until: start + 120000, code: 'a'.repeat(12) });
  assert.equal((await call(tomorrow)).error.code, 'denied');
  await answer({ op: 'list', page: 0 }, list);
  assert.equal((await call(tomorrow, 'b'.repeat(32))).error.code, 'need-connect');
  assert.equal((await call(tomorrow, undefined, { ...owner, signal: new AbortController().signal })).error.code, 'need-connect');
  assert.equal(hasRequest(), false);
  for (const state of ['ready', 'no_calendar', 'unavailable']) {
    const data = response(plan(state));
    assert.deepEqual((await answer(tomorrow, data)).value, { ...data, remainingMs: 30000 });
  }
  const brief = response({ ...plan(), expires: start + 5000 });
  assert.deepEqual((await answer(tomorrow, brief)).value, { ...brief, remainingMs: 5000 });
  health.at += 5000;
  assert.equal((await answer(tomorrow, brief)).error.code, 'unavailable');
  assert.equal((await answer(tomorrow, response(plan('ready', health.at)))).value.until, until);
  health.at = until - 1000;
  assert.equal((await answer(tomorrow, response(plan('ready', health.at)))).value.remainingMs, 1000);
  health.at = until;
  assert.equal((await call(tomorrow)).error.code, 'need-connect');
  assert.equal(hasRequest(), false);
});

test('tomorrow panel: rejects overlapping times, extra fields, mismatched totals, changed grants and history', async t => {
  const { answer, call, health, hasRequest } = fixture(t);
  const read = { op: 'list', page: 0 };
  await answer({ op: 'connect' }, { ...list, readOnly: true });
  assert.equal((await call(tomorrow)).error.code, 'denied');
  await answer(read, list);
  const sample = plan(), [one, two, three] = sample.items;
  for (const change of [
    { state: 'unknown' }, { date: '2026-02-30' }, { syncedText: '2026-12-15 10:75' }, { expires: start + 300001 },
    { at: start + 1 }, { total: 2 }, { conflictCount: 2 }, { conflicts: ['09:00', '09:30', '10:10'] },
    { conflicts: ['09:30', '09:30', '12:00'] }, { conflicts: ['09:30', '12:00', '18:00'] },
    { items: [one, two, three, three] }, { items: [one, one, three] }, { items: [one, three, two] },
    { items: [one, two, { ...three, start: '09:15', end: '09:45' }] },
    { ...plan('no_calendar'), items: sample.items }, { ...plan('unavailable'), total: 1, items: [one] },
    ...[{ title: 'x'.repeat(73) }, { id: 'wrong' }, { kind: 'today' }, { start: '' },
      { start: '08:45', end: '09:15' }, { start: '10:05', end: '10:35' },
      { start: '10:00', end: '11:00' }, { event: 'private-calendar' }].map(delta => ({ items: [one, { ...two, ...delta }, three] })),
  ]) {
    const reply = await answer(tomorrow, response({ ...sample, ...change }));
    assert.equal(reply.error?.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(reply), /private-calendar|核对资料/);
  }
  assert.equal((await answer(tomorrow, { ...response(sample), until: until - 1 })).error.code, 'denied');
  assert.equal((await answer(tomorrow, { ...response(sample), readOnly: true })).error.code, 'denied');
  assert.equal((await answer(read, response(sample))).error.code, 'unavailable');
  health.delegations.enabled = false;
  health.workspaceTaskHistory = true;
  assert.equal((await call(tomorrow)).error.code, 'unavailable');
  assert.equal(hasRequest(), false);
});

async function browserFixture(t) {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const ui = await openWorkspace(t, client);
  const { page, button, calls, errors } = ui;
  await page.setViewportSize({ width: 320, height: 760 });
  const requests = [];
  let mode = 'ready', release;
  const held = new Promise(resolve => { release = resolve; });
  await page.exposeFunction('runTask', ({ request, view }) => {
    requests.push({ request, view });
    const ready = (value, remainingMs = 30000) => ({ ok: true, value: { ...value, remainingMs } });
    if (request.op === 'disconnect') return ready({ state: 'closed' });
    if (['connect', 'list', 'locate'].includes(request.op)) {
      const page = request.page ?? 0;
      const items = Array.from({ length: page ? 1 : 5 }, (_, i) => ({
        id: id(page * 5 + i), goal: '原委托 ' + i, status: 'waiting_user', actions: [] }));
      return ready({ ...list, readOnly: mode === 'history', page, items, total: 6 });
    }
    assert.deepEqual(request, tomorrow);
    const data = plan(['no_calendar', 'unavailable'].includes(mode) ? mode : 'ready');
    if (mode === 'hold') return new Promise(resolve => release(() => resolve(ready(response(data)))));
    if (mode === 'empty') Object.assign(data, { total: 0, items: [], conflictCount: 0, conflicts: [] });
    if (mode === 'busy') for (const item of data.items) item.start = item.end = '';
    if (mode === 'corrupt') data.items[0].private = 'private-event';
    if (mode === 'expires') data.expires = start + 10000;
    if (mode === 'changed') return ready({ ...response(data), until: until - 1 });
    return ready(response(data), mode === 'short' ? 5000 : 30000);
  });
  const open = button('明日安排'), panel = page.locator('.wh-tasks');
  const heading = page.locator('.wh-tomorrow-heading');
  const rows = page.locator('.wh-tomorrow [data-tomorrow-task]');
  await button('任务中心').click();
  await button('连接我的委托').waitFor();
  assert.equal(await open.count(), 0);
  await button('连接我的委托').click();
  await open.waitFor();
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => now;
    window.resumePlan = (type, elapsed) => {
      now += elapsed;
      (type === 'visibilitychange' ? document : window).dispatchEvent(new Event(type));
    };
    const initial = window.reply;
    window.refreshes = 0;
    Object.defineProperty(window, 'reply', { get() { window.refreshes++; return initial; } });
  });
  const finish = async () => {
    assert.equal(await page.evaluate(() => window.refreshes), 0);
    await page.evaluate(() => window.dispose());
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
  };
  return { ...ui, open, panel, heading, rows, requests, held, finish, set(value) { mode = value; } };
}

if (process.env.WHALE_TEST_REACT_DIR) test('tomorrow panel: 320px suggestions are plain text, locate by ID and never reserve or reschedule', async t => {
  const { page, button, visible, open, panel, heading, rows, requests, set, finish } = await browserFixture(t);
  const fits = async () => assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await button('下一页').click();
  await visible('第 2 / 2 页');
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list']);
  await open.press('Enter');
  await visible('明日安排 · 2026-12-16');
  assert.equal(await heading.evaluate(el => el === document.activeElement), true);
  assert.equal(await rows.count(), 3);
  assert.equal(await rows.first().locator('strong').textContent(), title);
  assert.equal(await panel.locator('input,form,img,iframe,a,code').count(), 0);
  assert.equal(await page.evaluate(() => !!window.leaked), false);
  const text = await panel.innerText();
  for (const phrase of ['只读建议，未预约、未改期', '待你处理', '已逾期', '未分时', '建议 09:00–09:30',
    '建议 17:30–18:00', '还有 2 项未显示', '日历同步于 2026-12-15 07:51', '09:30、12:03、16:37', '另有 1 个时间点']) {
    assert.ok(text.includes(phrase), phrase);
  }
  await fits();
  const refresh = async mode => {
    set(mode);
    await button('刷新安排').click();
    await heading.waitFor();
    await fits();
  };
  await refresh('busy');
  assert.deepEqual(await panel.locator('.wh-tomorrow-time').allTextContents(), Array(3).fill('未分时'));
  await refresh('no_calendar');
  assert.equal(await rows.count(), 3);
  assert.match(await panel.innerText(), /仅列待办，不推算空档或冲突/);
  assert.doesNotMatch(await panel.innerText(), /日历同步于|09:30|16:37/);
  await refresh('unavailable');
  assert.equal(await rows.count(), 0);
  assert.match(await panel.innerText(), /无法生成明日安排/);
  await refresh('empty');
  assert.match(await panel.innerText(), /当前没有符合明日安排条件的委托。请在今日待办中核对临近期限的事项。/);
  assert.equal(await rows.count(), 0);
  await button('全部委托').click();
  await visible('第 2 / 2 页');
  assert.deepEqual(requests.at(-1).request, { op: 'list', page: 1 });
  set('ready');
  await open.click();
  await rows.nth(1).press('Enter');
  await page.locator('.wh-selected').waitFor();
  assert.equal(await page.locator('.wh-selected').getAttribute('data-task'), id(1));
  assert.equal(await heading.count(), 0);
  assert.deepEqual(requests.at(-1).request, { op: 'locate', id: id(1) });
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list', ...Array(5).fill('tomorrow'), 'list', 'tomorrow', 'locate']);
  assert.equal(new Set(requests.map(r => r.view)).size, 1);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('tomorrow panel: expiry on resume, delayed replies, disconnect and history never retain a plan', async t => {
  const { page, button, visible, open, panel, heading, rows, requests, set, held, finish } = await browserFixture(t);
  const reread = async () => { await button('重新读取委托').click(); await open.waitFor(); };
  for (const [event, ms, mode] of [['focus', 5000, 'short'], ['visibilitychange', 10000, 'expires'], ['pageshow', 30000, 'ready']]) {
    set(mode);
    await open.click();
    await heading.waitFor();
    const count = requests.length;
    await page.evaluate(([type, elapsed]) => window.resumePlan(type, elapsed), [event, ms - 1]);
    assert.equal(await rows.count(), 3);
    await page.evaluate(type => window.resumePlan(type, 1), event);
    assert.equal(await heading.count(), 0);
    assert.doesNotMatch(await panel.textContent(), /核对资料|17:30|16:37/);
    assert.equal(requests.length, count);
    await reread();
  }
  set('corrupt');
  await open.click();
  await visible('未能确认操作结果，请刷新核对。');
  assert.doesNotMatch(await panel.textContent(), /核对资料|private-event/);
  await reread();
  set('hold');
  await open.click();
  const respond = await held;
  await button('今日概览').click();
  respond();
  await button('任务中心').click();
  await button('重新读取委托').waitFor();
  assert.equal(await rows.count(), 0);
  await reread();
  set('changed');
  await open.click();
  await visible('授权已失效，请重新连接。');
  assert.equal(await heading.count(), 0);
  set('ready');
  await button('连接我的委托').click();
  await open.click();
  await heading.waitFor();
  await button('断开授权').click();
  await visible('已断开任务台，提醒仍按原计划执行。');
  assert.equal(await rows.count(), 0);
  set('history');
  await button('连接我的委托').click();
  await visible('当前为只读模式，可核对历史和导出摘要。');
  assert.equal(await open.count(), 0);
  assert.doesNotMatch(await panel.textContent(), /核对资料|17:30|16:37/);
  await finish();
});
