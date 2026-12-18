import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, tomorrowRequest } from '../runtime/kernel/owner-commitments.js';

const ask = '帮我安排明天的待办';
const at = (day, hour, minute = 0) => new Date(2026, 11, 15 + day, hour, minute).getTime();
const times = body => body.match(/\d{2}:\d{2}–\d{2}:\d{2} · /g) ?? [];

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const toggle = { enabled: true };
  const f = {
    db, cfg: { ownerQQ: '10001', simulation: { commitments: toggle } }, toggle, time: at(0, 8),
    ready: true, allowed: true, writable: true, replies: [], reads: 0,
    calendar: { revision: 'PRIVATE-SOURCE', at: at(0, 7, 45), coverage: { from: at(0, 0), until: at(2, 0) },
      intervals: [{ start: at(1, 9, 30), end: at(1, 10), title: '机密会议', address: 'private@example.invalid',
        url: 'https://example.invalid/private' }] },
  };
  const now = () => f.time;
  let sequence = 0;
  f.restart = () => {
    f.jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item);
      f.replies.push(body ?? payload.text);
      return { message_id: String(90000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      available: () => f.allowed, workspaceWritable: () => f.writable, quietDelay: () => 0, quietHours: { enabled: false },
      calendar() { f.reads++; if (f.fail) throw new Error('sensitive fixture error'); return f.calendar; },
    });
  };
  f.restart();
  f.send = (text, changes = {}, extra = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'in-' + ++sequence,
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...extra },
    ...changes,
  });
  f.list = () => f.service.tasks.list();
  f.last = () => f.replies.at(-1);
  f.overdue = async () => {
    await f.send('委托 今天 08:10 核对样稿');
    f.time = at(0, 8, 15);
    return f.list().find(task => task.goal === '核对样稿');
  };
  return f;
}

test('owner tomorrow: exact private routing, strict event and no access on stale, mixed, disabled or ordinary queries', async t => {
  const f = fixture(t);
  for (const text of [ask, '明日安排', '明天的安排？', '请帮我规划一下明天的待办事项。', '帮我安排明日待办']) {
    assert.equal(tomorrowRequest(text), true, text);
  }
  for (const text of [null, '明天日程', '今日待办', '我有明天的安排', '委托 明天 10:00 核对', '明天有一小时空档吗？',
    '帮我安排明天的待办并改期', '明日安排会议', '明天怎么规划时间']) assert.equal(tomorrowRequest(text), false, text);
  for (const options of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' }]) {
    assert.equal(await f.send(ask, options), false);
  }
  assert.equal(await f.send(ask, {}, { user_id: '10002' }), false);
  assert.equal(await f.send(ask, {}, { message: [{ type: 'reply' }, { type: 'text', data: { text: ask } }] }), false);
  assert.equal(await f.send('明天怎么规划时间'), false);
  await f.send('明日\n安排');
  assert.match(f.last(), /单独发送/);
  for (const time of [null, 0, f.time / 1000 - 300, f.time / 1000 + 1]) {
    await f.send(ask, {}, { time });
    assert.match(f.last(), /重新发送/);
  }
  await f.send(ask, { messageId: '-0' });
  assert.match(f.last(), /重新发送/);
  f.time = at(1, 0, 1);
  await f.send(ask, {}, { time: at(0, 23, 59) / 1000 });
  assert.match(f.last(), /重新发送/);
  for (const [obj, field] of [[f, 'allowed'], [f, 'writable'], [f.toggle, 'enabled']]) {
    obj[field] = false;
    assert.equal(await f.send(ask), true);
    assert.match(f.last(), /无法生成/);
    obj[field] = true;
  }
  assert.equal(f.reads, 0);
});

test('owner tomorrow: view only current actionable reminders and bounded suggestions, never mutate schedules or persist the advice', async t => {
  const f = fixture(t);
  await f.send('委托 今天 08:02 等我核对');
  f.time = at(0, 8, 3);
  await f.jobs.runDue(1);
  assert.equal(f.list()[0].status, 'waiting_user');
  for (const time of ['08:10', '08:11', '08:12']) await f.send('委托 今天 ' + time + ' 逾期样稿' + time);
  for (const time of ['09:30', '09:30', '09:40', '09:45', '09:55']) await f.send('委托 明天 ' + time + ' 不公开的未来提醒');
  f.time = at(0, 8, 15);
  const tasks = f.list(), n = f.replies.length;
  await Promise.all([f.send(ask, { messageId: 'repeat' }), f.send(ask, { messageId: 'repeat' })]);
  assert.equal(f.replies.length, n + 1);
  const body = f.last();
  assert.match(body, /^明日安排 · 2026-12-16（本机时间）/);
  assert.match(body, /截至 2026-12-15 08:15.*共 4 项/);
  assert.match(body, /待你处理 · 等我核对/);
  assert.match(body, /已逾期 · 逾期样稿/);
  assert.equal(times(body).length, 3);
  assert.equal(body.match(/^查询委托 c_[a-f0-9]{16}$/gm).length, 3);
  assert.match(body, /另有 1 项未列出/);
  assert.match(body, /09:30、09:40、09:45，另有 1 个时刻/);
  assert.match(body, /日历同步于 2026-12-15 07:45/);
  assert.match(body, /未预约、未改期，未标记完成/);
  assert.doesNotMatch(body, /机密会议|PRIVATE|example|未来提醒/);
  const row = f.db.get('SELECT payload_json FROM outbox ORDER BY id DESC LIMIT 1');
  assert.doesNotMatch(row.payload_json, /样稿|核对样稿|PRIVATE|example|c_[a-f0-9]|2026-12|08:15/);
  assert.deepEqual(Object.keys(JSON.parse(row.payload_json).tomorrowRef).sort(), ['at', 'proof', 'until']);
  assert.deepEqual(f.list(), tasks);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-approval:*'").n, 0);
});

test('owner tomorrow: empty results, no coverage, failure and no free windows give distinct responses', async t => {
  const f = fixture(t);
  await f.send('明日安排');
  assert.match(f.last(), /共 0 项/);
  assert.doesNotMatch(f.last(), /查询委托 c_/);
  await f.overdue();
  const source = f.calendar;
  for (const missing of [null, { ...source, at: at(-1, 8) }, { ...source, coverage: null },
    { ...source, coverage: { from: at(1, 9), until: at(1, 17, 59) } }]) {
    f.calendar = missing;
    await f.send(ask);
    assert.match(f.last(), /仅列待办/);
    assert.match(f.last(), /核对样稿/);
    assert.doesNotMatch(f.last(), /暂无合适空档|重叠的提醒时间|未发现提醒/);
    assert.equal(times(f.last()).length, 0);
  }
  f.fail = true;
  await f.send(ask);
  assert.match(f.last(), /无法生成/);
  assert.doesNotMatch(f.last(), /sensitive|核对样稿/);
  f.fail = false;
  f.calendar = { ...source, intervals: [{ start: at(1, 9), end: at(1, 18) }] };
  await f.send(ask);
  assert.match(f.last(), /暂无合适空档.*核对样稿/);
  assert.equal(times(f.last()).length, 0);
});

test('owner tomorrow: before sending, revalidate original snapshot, owner, task revisions, permission and day', async t => {
  for (const mode of ['same', 'owner', 'disabled', 'write', 'permission', 'expire', 'midnight', 'reverse',
    'calendar', 'interval', 'missing', 'restored', 'stale', 'cancel', 'move', 'new', 'clock']) {
    const f = fixture(t);
    const task = await f.overdue();
    if (mode === 'stale') f.calendar.at = at(-1, 8, 16);
    if (mode === 'midnight') f.time = at(0, 23, 59);
    if (mode === 'clock') await f.send('委托 今天 08:16 即将到期');
    const source = f.calendar;
    if (mode === 'restored') f.calendar = null;
    f.ready = false;
    await f.send(ask);
    const id = f.db.get('SELECT MAX(id) AS max FROM outbox').max;
    assert.ok(f.outbox.get(id).payload.tomorrowRef, mode);
    f.time += 1000;
    f.ready = true;
    if (mode === 'same') f.restart();
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'write') f.writable = false;
    if (mode === 'permission') f.allowed = false;
    if (mode === 'expire') f.time = at(0, 8, 20);
    if (mode === 'midnight') f.time = at(1, 0);
    if (mode === 'reverse') {
      f.time = at(0, 8, 14);
      assert.throws(() => guardDelegationDelivery(f.service, f.outbox.get(id)));
      // The normal worker does not claim a row before its first scheduled attempt.
      await f.outbox.drain(1);
      assert.equal(f.outbox.get(id).state, 'pending');
      f.time = at(0, 8, 20);
    }
    if (mode === 'calendar') f.calendar.revision = 'different';
    if (mode === 'interval') f.calendar.intervals[0].end++;
    if (mode === 'missing') f.calendar = null;
    if (mode === 'restored') f.calendar = source;
    if (mode === 'stale') f.time = at(0, 8, 16);
    if (mode === 'cancel') await f.send('取消委托 ' + task.id);
    if (mode === 'move') await f.send('改期 ' + task.id + ' 明天 16:30');
    if (mode === 'new') await f.send('委托 明天 17:45 新增');
    if (mode === 'clock') f.time = at(0, 8, 17);
    const count = f.replies.length;
    await f.outbox.drain(4);
    if (mode === 'same') {
      assert.equal(f.replies.length, count + 1);
      assert.match(f.last(), /明日安排.*2026-12-16/);
    } else {
      assert.equal(f.replies.length, count, mode);
      assert.equal(f.outbox.get(id).state, 'dead', mode);
    }
  }
});

test('owner tomorrow: stripped, mixed, changed, reassigned or extended proof must not deliver', async t => {
  const f = fixture(t);
  f.ready = false;
  await f.send(ask);
  const original = f.outbox.get(1);
  for (const mutate of [
    p => { delete p.tomorrowRef; }, p => { p.tomorrowRef = null; }, p => { p.tomorrowRef.proof = '0'.repeat(64); },
    p => { p.text = 'other'; }, p => { p.owner = 'owner:10002'; }, p => { p.tomorrowRef.at--; },
    p => { p.tomorrowRef.until++; }, p => { p.tomorrowRef.extra = 1; }, p => { p.replyToMessageId = '1'; },
    (_, item) => { item.key = 'group:10001'; }, (_, item) => { item.dedupeKey = 'commitment-reply:' + '0'.repeat(64); },
  ]) {
    const item = structuredClone(original);
    mutate(item.payload, item);
    assert.throws(() => guardDelegationDelivery(f.service, item));
  }
  assert.throws(() => guardDelegationDelivery(null, original));
});
