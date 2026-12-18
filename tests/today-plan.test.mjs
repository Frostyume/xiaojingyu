import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { todayLifetime } from '../runtime/kernel/owner-today.js';
import { latestTodayReceipt } from '../runtime/kernel/today-receipt.js';
import { todayPlan } from '../runtime/kernel/today-plan.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { answerFile, createIdentity, postRequest, validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const hour = 3600000;
const now = Date.parse('2026-01-01T00:00:00+08:00');
const local = (ms, offset) => new Date(ms + offset * hour).toISOString().slice(0, 16).replace('T', ' ');
const formatTime = ms => local(ms, 8);
const row = (n, overrides) => ({
  id: 'c_' + n.toString(16).padStart(16, '0'), goal: '跟进 ' + n, status: 'active', next_check_at: now,
  ...overrides,
});
const plan = tasks => todayPlan({ tasks, now, formatTime });

test('bridge-local day, effective reminder time and exact overdue boundary', () => {
  const end = now + 24 * hour;
  const result = plan([
    row(1, { next_check_at: end, requested_next_check_at: end - hour }),
    row(2, { next_check_at: end - 1, status: 'waiting_external' }),
    row(3), row(4, { next_check_at: now - 1 }),
  ]);
  assert.deepEqual(result, { date: '2026-01-01', total: 3, more: 0, items: [
    { id: row(4).id, title: '跟进 4', at: now - 1, timeText: '2025-12-31 23:59', kind: 'overdue', status: 'active' },
    { id: row(3).id, title: '跟进 3', at: now, timeText: '2026-01-01 00:00', kind: 'today', status: 'active' },
    { id: row(2).id, title: '跟进 2', at: end - 1, timeText: '2026-01-01 23:59', kind: 'today', status: 'waiting_external' },
  ] });
  // Simulate a host offset moving back one hour after local midnight.
  const longDay = todayPlan({ now, formatTime: ms => local(ms, ms < now + 2 * hour ? 8 : 7),
    tasks: [row(5, { next_check_at: end }), row(6, { next_check_at: end + hour })] });
  assert.deepEqual(longDay.items.map(item => item.timeText), ['2026-01-01 23:00']);
});

test('delivery is still waiting for the owner, and only presentation fields survive', () => {
  const task = Object.freeze(row(1, { status: 'waiting_user', next_check_at: null, last_notified_at: now - hour,
    goal: '  核对\n  项目\u0000\u202e 记录  ', evidence: [{ delivered: true, receipt_id: 'private' }],
    history: [{ type: 'notified' }], source_event_id: 'hidden', progress: [{ note: 'hidden' }] }));
  const blocked = row(2, { status: 'blocked', watch: {}, goal: '甲'.repeat(71) + '🐳结尾' });
  const result = plan(Object.freeze([blocked, task]));
  assert.deepEqual(result.items, [
    { id: task.id, title: '核对 项目 记录', at: null, timeText: '', kind: 'waiting', status: 'waiting_user' },
    { id: blocked.id, title: '甲'.repeat(71), at: null, timeText: '', kind: 'waiting', status: 'blocked' },
  ]);
});

test('omit internal polls, inactive, expired, malformed and revoked input', () => {
  const tasks = ['proposed', 'done', 'cancelled', 'expired', 'paused', 'failed', 'unknown']
    .map((status, i) => row(i, { status }));
  const badTimes = [null, NaN, -1, 0, 1.1, '123', Number.MAX_SAFE_INTEGER]
    .map((next_check_at, i) => row(i + 10, { next_check_at }));
  assert.deepEqual(plan([...tasks, ...badTimes, null, row(20, { id: 'other' }),
    row(21, { goal: {} }), row(22, { goal: '\n ' }), row(23, { status: 'waiting_external', watch: {} }),
    row(24, { notification_kind: 'github_watch' }), row(25, { authorization: { revoked: true } }),
    row(26, { expires_at: now }), row(27, { next_check_at: now + hour, expires_at: now + hour }),
    row(28, { authorization: { explicit: false } }),
  ]), { date: '2026-01-01', total: 0, more: 0, items: [] });
});

test('deduplicate before filtering, then count all and prioritize waiting and overdue over today', () => {
  const tasks = Array.from({ length: 10 }, (_, i) => row(i, { next_check_at: now + i * hour }));
  tasks.push(tasks[1], row(2, { schedule_version: 2, status: 'paused' }), row(3, { updated_at: now, status: 'done' }),
    row(4, { schedule_version: 3, next_check_at: now + 24 * hour }),
    row(10, { status: 'waiting_user' }), row(11, { next_check_at: now - hour }),
    row(12, { next_check_at: now - 2 * hour }));
  const result = plan(tasks);
  assert.equal(result.total, 10);
  assert.equal(result.more, 2);
  assert.deepEqual(result.items.map(item => item.id), [10, 12, 11, 0, 1, 5, 6, 7].map(n => row(n).id));
  assert.deepEqual(plan(tasks.reverse()), result);
});

test('today request accepts no filters, target, pagination or mutation fields', () => {
  assert.equal(validRequest({ op: 'today' }), true);
  for (const key of ['owner', 'time', 'id', 'page', 'revision', 'action']) {
    assert.equal(validRequest({ op: 'today', [key]: 0 }), false);
  }
});

test('encrypted task queries honor the same private owner, view, grant, expiry and read-only access', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-today-'));
  t.after(() => fs.rmdirSync(dir));
  const answer = path.join(dir, answerFile);
  const peer = createIdentity();
  let time = now, writable = true, history = false, reads = 0;
  const mine = row(1, { owner: 'owner:1', target_session: 'private:1' });
  const tasks = { list() {
    reads++;
    return [mine, row(2, { owner: 'owner:2', target_session: 'private:2' }),
      row(3, { owner: mine.owner, target_session: 'group:1' })];
  } };
  const workspace = createTaskWorkspace({
    tasks, owner: () => mine.owner, mine: c => c.owner === mine.owner && c.target_session === mine.target_session,
    now: () => time, formatTime, allowed: () => writable, historyAllowed: () => history,
    appOptions: {}, appsAllowed: () => true, cfg: { ownerQQ: '1' }, requireAuthorization: true,
  });
  function request(op, client = peer) {
    const nonce = randomBytes(16).toString('hex');
    postRequest(dir, client.seal(workspace.publicKey(), { at: time, nonce, body: { op } }));
    workspace.poll(dir, () => true);
    const envelope = JSON.parse(fs.readFileSync(answer, 'utf8'));
    fs.unlinkSync(answer);
    const result = client.open(envelope);
    assert.equal(result.nonce, nonce);
    return result.reply;
  }
  function authorize() {
    const pending = request('connect');
    assert.equal(pending.state, 'pending');
    assert.deepEqual(request('today'), pending);
    workspace.consent('授权任务台 ' + pending.code, time, 'task-' + pending.code).committed();
  }

  const denied = { state: 'denied' };
  const app = workspace.appConsent('授权应用台 ' + request('appConnect').code, time, 'app');
  app.committed();
  assert.deepEqual(request('today'), denied);
  authorize();
  assert.deepEqual(request('today', createIdentity()), denied);
  assert.equal(reads, 0);
  const ready = { state: 'ready', readOnly: false, until: now + 15 * 60000, today: plan([mine]) };
  assert.deepEqual(request('today'), ready);
  workspace.consent('撤销任务台');
  assert.deepEqual(request('today'), denied);
  assert.equal(workspace.appActive(app.id), true);

  authorize();
  writable = false;
  history = true;
  assert.deepEqual(request('today'), denied);
  authorize();
  assert.deepEqual(request('today'), { ...ready, readOnly: true });
  time = ready.until;
  assert.deepEqual(request('today'), denied);
  time = now;
  assert.deepEqual(request('today'), denied);
  history = false;
  assert.deepEqual(request('today'), denied);
  assert.equal(reads, 2);
});

function receiptFixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const owner = 'owner:1', target = 'private:1';
  const at = new Date(2026, 0, 1, 12).getTime();
  let created, sequence = 0;
  const outbox = new Outbox({ db, now: () => created, deliver: () => assert.fail('read-only') });
  function add({ key = target, start = at - 4000, sent = at - 3000, state = 'sent', message = '-123', payload } = {}) {
    created = start;
    const dedupeKey = 'commitment-reply:' + (++sequence).toString(16).padStart(64, '0');
    const { id } = outbox.enqueue({ key, kind: 'commitment-reply', dedupeKey, payload: {
      type: 'command_reply', owner, text: '今日待办', today: 'a'.repeat(64), validUntil: start + todayLifetime, ...payload,
    } });
    if (state !== 'pending') db.run('UPDATE outbox SET state=?,sent_at=?,updated_at=?,result_json=? WHERE id=?',
      state, sent, sent, JSON.stringify({ message_id: message }), id);
    return id;
  }
  const read = overrides => latestTodayReceipt({ db, outbox, owner, target, now: at, reference: at, ...overrides });
  return { db, outbox, add, read, at };
}

test('reuse only the current private list within its lifetime, ignoring other sessions and follow-ups', t => {
  const { add, read, at, outbox } = receiptFixture(t);
  assert.equal(read(), null);
  add({ key: 'private:2', payload: { owner: 'owner:2' } });
  assert.equal(read(), null);
  const id = add();
  add({ payload: { today: undefined, todayPick: { position: 2 } } });
  add({ payload: { today: undefined, paperRevision: 'other' } });
  assert.deepEqual(read(), outbox.get(id));
  assert.deepEqual(read({ owner: 'owner:2' }), { stale: true });
  assert.deepEqual(read({ now: at - 4000 + todayLifetime }), { stale: true });
  assert.equal(read({ now: at - 4000 + 24 * hour }), null);
  const midnight = new Date(2026, 0, 2).getTime();
  add({ start: midnight - 2000, sent: midnight - 1000 });
  assert.deepEqual(read({ now: midnight, reference: midnight }), { stale: true });
});

test('a newer unresolved or damaged receipt never falls back to a previous list', t => {
  const { db, add, read, at } = receiptFixture(t);
  add();
  for (const changes of [
    { state: 'pending' }, { state: 'uncertain' }, { message: 0 }, { message: '0' }, { message: null },
    { payload: { today: null } }, { payload: { owner: 'owner:2' } }, { payload: { validUntil: at + todayLifetime } },
    { payload: { today: undefined, text: '今日待办 · 已损坏' } },
    { sent: at - 5000 }, { sent: at + 1000 },
  ]) {
    add(changes);
    assert.deepEqual(read(), { stale: true });
  }
  for (const damage of ["payload_json='{'", "result_json='{'", "dedupe_key='wrong'", "locked_until=1"]) {
    db.run('UPDATE outbox SET ' + damage + ' WHERE id=?', add());
    assert.deepEqual(read(), { stale: true });
  }
});

test('respect QQ second resolution and refuse ambiguous or out-of-order lists', t => {
  const { add, read, at } = receiptFixture(t);
  const reference = at - 1000;
  const first = add({ sent: reference + 999 });
  assert.equal(read({ reference }).id, first);
  assert.deepEqual(read({ reference: reference - 1000 }), { stale: true });
  const second = add({ sent: reference + 999, payload: { today: 'b'.repeat(64) } });
  assert.deepEqual(read({ reference }), { stale: true });
  assert.deepEqual(read(), { stale: true }); // Both different lists share the same delivery timestamp.
  const third = add({ sent: at, payload: { today: 'c'.repeat(64) } });
  assert.ok(third > second);
  assert.deepEqual(read({ reference: at }), { stale: true });
  assert.equal(read({ now: at + 1000, reference: at + 1000 }).id, third);
  add({ sent: at - 1500 });
  assert.deepEqual(read({ now: at + 1000, reference: at + 1000 }), { stale: true });
});

test('today digest view: exclude the subscription even when blocked, count all real tasks before paging', () => {
  const service = { notification_kind: 'today_digest', recurrence: { kind: 'today_digest' } };
  const actual = Array.from({ length: 10 }, (_, i) => row(i + 1));
  const ordinary = row(11, { goal: '今日待办', recurrence: { kind: 'daily' } });
  const source = [
    row(12, { schedule_version: 1 }),
    row(12, { ...service, schedule_version: 2 }),
    row(13, { ...service, status: 'blocked' }),
    row(14, { ...service, status: 'waiting_user' }),
    row(16, { authorization: { source: 'qq_today_digest_confirmed' } }),
    ...actual, ordinary,
  ];
  const expected = plan([...actual, ordinary]);
  assert.deepEqual(plan(source), expected);
  assert.equal(expected.total, 11);
  assert.equal(expected.items.length, 8);
  assert.equal(expected.more, 3);
  assert.equal(plan([ordinary]).items[0].title, '今日待办');
  assert.equal(plan([row(15, service)]).total, 0);
});
