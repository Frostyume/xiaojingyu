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
const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const list = { state: 'ready', readOnly: false, until, page: 0, total: 0, items: [] };
const approvals = { op: 'approvals' };

function plans(at = start) {
  const rows = [
    ['daily', '散步', '', 31], ['weekly', '核对周计划', '提交验收材料', 26],
    ['digest', '每日待办总数', '', 14], ['watch', '项目关注 ' + 'x'.repeat(140), '', 10],
  ].map(([kind, goal, acceptance, count], i) => {
    const expires = at + 15000 + i * 1000;
    return { kind, goal, acceptance, count, expires, first: stamp(at + 3600000).slice(0, 16),
      deadline: stamp(expires), receipt: i === 1 ? 'unverified' : 'sent' };
  });
  return { state: 'ready', readOnly: false, until, approvals: { at, rows } };
}

// Exercise the real Host and encrypted task channel using an isolated local responder.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-approval-panel-'));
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
    return rpc('tasks', { view, request }, new AbortController().signal, peer);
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

test('approval panel: only a writable task view can request proposals and their expiry never shortens its grant', async t => {
  const { call, answer, health, owner, hasRequest } = fixture(t);
  const read = { op: 'list', page: 0 };
  assert.equal((await call(approvals)).error.code, 'need-connect');
  assert.equal((await call({ ...approvals, code: '123456' })).error.code, 'bad-request');
  const pending = { state: 'pending', readOnly: false, until: start + 120000, code: 'a'.repeat(12) };
  await answer({ op: 'connect' }, pending);
  assert.equal((await call(approvals)).error.code, 'denied');
  assert.equal(hasRequest(), false);
  await answer(read, list);
  assert.equal((await call(approvals, 'b'.repeat(32))).error.code, 'need-connect');
  assert.equal((await call(approvals, undefined, { ...owner, signal: new AbortController().signal })).error.code, 'need-connect');
  assert.equal(hasRequest(), false);
  const sample = plans();
  sample.approvals.rows.reverse();
  const reply = await answer(approvals, sample);
  assert.deepEqual(reply.value, { ...sample, remainingMs: 15000 });
  health.at = start + 15000;
  assert.equal((await answer(approvals, sample)).error.code, 'unavailable');
  const empty = { ...sample, approvals: { at: health.at, rows: [] } };
  assert.deepEqual((await answer(approvals, empty)).value, { ...empty, remainingMs: 30000 });
  assert.deepEqual((await answer(read, list)).value, { ...list, remainingMs: 30000 });
  health.at = until;
  assert.equal((await call(approvals)).error.code, 'need-connect');
  assert.equal(hasRequest(), false);
});

test('approval panel: history, changed grants and invalid rows cannot expose a decision or its code', async t => {
  const { answer, call, health, hasRequest } = fixture(t);
  await answer({ op: 'connect' }, { ...list, readOnly: true });
  assert.equal((await call(approvals)).error.code, 'denied');
  await answer({ op: 'list', page: 0 }, list);
  const sample = plans();
  for (const reply of [
    { ...sample, readOnly: true }, { ...sample, until: until + 1 },
    { state: 'pending', code: '123456', until }, { ...sample, code: '123456' },
    { ...sample, approvals: { at: start, rows: Array(9).fill(sample.approvals.rows[0]) } },
    { ...sample, approvals: { at: start, rows: [{ ...sample.approvals.rows[0], code: '123456' }] } },
  ]) {
    const result = await answer(approvals, reply);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /123456|散步/);
  }
  health.delegations.enabled = false;
  health.workspaceTaskHistory = true;
  assert.equal((await call(approvals)).error.code, 'unavailable');
  assert.equal(hasRequest(), false);
});

if (process.env.WHALE_TEST_REACT_DIR) test('approval panel: 320px read-only list, explicit refresh, expiry on resume and history isolation', async t => {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 760 });
  const requests = [];
  let mode = 'plans';
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.exposeFunction('runTask', ({ view, request }) => {
    requests.push({ view, request });
    const ready = (value, remainingMs = 30000) => ({ ok: true, value: { ...value, remainingMs } });
    if (request.op === 'connect') return ready({ state: 'pending', until, code: 'a'.repeat(12), readOnly: false });
    if (request.op === 'list') return ready({ ...list, readOnly: mode === 'history' });
    if (request.op === 'disconnect') return ready({ state: 'closed' });
    assert.deepEqual(request, approvals);
    const reply = plans();
    if (mode === 'late') return new Promise(resolve => release(() => resolve(ready(reply, 5000))));
    if (mode === 'empty') reply.approvals.rows = [];
    if (mode === 'bad') reply.approvals.rows[0].kind = 'unknown';
    if (mode === 'changed') reply.until++;
    return ready(reply, mode === 'short' ? 5000 : 30000);
  });
  const heading = page.locator('.wh-approvals-heading');
  const rows = page.locator('.wh-approvals li');
  const panel = page.locator('.wh-tasks');
  const open = button('待确认委托');
  const listPage = async () => button('重新读取委托').click();
  await button('任务中心').click();
  assert.equal(await open.count(), 0);
  await button('连接我的委托').click();
  await button('我已授权，查看委托').waitFor();
  assert.equal(await open.count(), 0);
  await button('我已授权，查看委托').click();
  await open.waitFor();
  await page.evaluate(() => {
    // Freeze browser timers relative to wall time, as on resume after sleep.
    let now = Date.now();
    Date.now = () => now;
    window.resumeTasks = (event, elapsed) => {
      now += elapsed;
      (event === 'visibilitychange' ? document : window).dispatchEvent(new Event(event));
    };
    const initial = window.reply;
    window.refreshes = 0;
    Object.defineProperty(window, 'reply', { get() { window.refreshes++; return initial; } });
  });
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list']);
  await open.press('Enter');
  await visible('待确认委托（4）');
  assert.equal(await heading.evaluate(el => el === document.activeElement), true);
  assert.equal(await rows.count(), 4);
  assert.deepEqual(await panel.locator('button').allTextContents(), ['全部委托', '刷新待确认', '断开授权']);
  assert.equal(await panel.locator('input,code,textarea,a,form').count(), 0);
  const text = await panel.innerText();
  for (const phrase of ['每日委托 · 最多 31 次', '每周目标 · 最多 26 次', '每日待办订阅 · 共 14 天', '项目关注 · 最多 10 次',
    '原申请回执已核实', '原申请回执待核实', '验收要求 提交验收材料', '确认截止 2026-12-15 08:00:15',
    '确认委托 六位码', '拒绝委托 六位码', 'QQ 主人私聊发送“待确认委托”']) assert.ok(text.includes(phrase), phrase);
  assert.doesNotMatch(text, /\d{6}|授权任务台/);
  const watch = await page.locator('.wh-approvals [data-kind="watch"]').innerText();
  assert.match(watch, /关注截止 2026-12-15 09:00/);
  assert.doesNotMatch(watch, /首次计划/);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list', 'approvals']);
  mode = 'empty';
  await button('刷新待确认').click();
  await visible('当前没有待确认的委托。');
  assert.equal(await rows.count(), 0);
  await button('全部委托').click();
  await open.waitFor();
  assert.deepEqual(requests.at(-1).request, { op: 'list', page: 0 });
  for (const event of ['visibilitychange', 'pageshow', 'focus']) {
    mode = event === 'focus' ? 'short' : 'plans';
    await open.click();
    await visible('待确认委托（4）');
    const count = requests.length;
    await page.evaluate(([type, elapsed]) => window.resumeTasks(type, elapsed), [event, mode === 'short' ? 4999 : 14999]);
    assert.equal(await rows.count(), 4);
    await page.evaluate(type => window.resumeTasks(type, 1), event);
    assert.equal(await heading.count(), 0);
    assert.doesNotMatch(await panel.textContent(), /散步|提交验收材料|确认截止/);
    assert.equal(requests.length, count);
    await listPage();
    await open.waitFor();
  }
  // The display deadline can pass in transit while the task grant remains valid.
  mode = 'late';
  await open.click();
  const respond = await delayed;
  await page.evaluate(() => window.resumeTasks('focus', 5000));
  respond();
  await visible('待确认清单已过期，请重新读取委托。');
  assert.equal(await rows.count(), 0);
  await listPage();
  await open.waitFor();
  mode = 'bad';
  await open.click();
  await visible('未能确认操作结果，请刷新核对。');
  assert.equal(await rows.count(), 0);
  await listPage();
  mode = 'changed';
  await open.click();
  await visible('授权已失效，请重新连接。');
  assert.equal(await rows.count(), 0);
  assert.equal(new Set(requests.map(item => item.view)).size, 1);
  mode = 'history';
  await button('连接我的委托').click();
  await button('我已授权，查看委托').click();
  await visible('当前为只读模式，可核对历史和导出摘要。');
  assert.equal(await open.count(), 0);
  assert.equal(await page.evaluate(() => window.refreshes), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
