import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, slotRequest } from '../runtime/kernel/owner-commitments.js';

const at = (day, h, m = 0) => new Date(2026, 11, 15 + day, h, m).getTime();
const today = '今天有一小时空闲时间吗？';
const tomorrow = '帮我找明天 30 分钟空档';
const candidates = text => text.split('\n')[1].match(/\d\d:\d\d–\d\d:\d\d/g) ?? [];

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const toggle = { enabled: true };
  const f = {
    db, toggle, cfg: { ownerQQ: '10001', simulation: { commitments: toggle } },
    time: at(0, 8), sent: [], online: true, allowed: true, writable: true, reads: 0,
    snapshot: { revision: 'PRIVATE-REVISION', at: at(0, 7, 55), coverage: { from: at(0, 0), until: at(2, 0) },
      intervals: [0, 1].map(day => ({ start: at(day, 9), end: at(day, 9, 30), title: '保密会议',
        attendees: ['private@example.invalid'], link: 'https://example.invalid/private' })) },
  };
  const now = () => f.time;
  let id = 0;
  f.restart = () => {
    const jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(9000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ db, jobs, outbox: f.outbox, cfg: f.cfg, now,
      available: () => f.allowed, workspaceWritable: () => f.writable,
      quietHours: { enabled: false }, quietDelay: () => 0,
      calendar() {
        f.reads++;
        if (f.fail) throw new Error('private-read-error');
        return f.snapshot;
      },
    });
  };
  f.restart();
  f.send = (text, options = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'in-' + ++id,
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...event },
    ...options,
  });
  f.last = () => f.sent.at(-1);
  return f;
}

test('owner slots: recognize focused questions, keep ambiguous conversation and unrelated commands intact', () => {
  for (const text of [today, '今天有一个小时的空闲时间吗', '今天 ６０ 分钟空档', '查空档 今天 1 小时']) {
    assert.deepEqual(slotRequest(text), { day: 'today', minutes: 60 }, text);
  }
  for (const text of [tomorrow, '请帮我找一下明天半小时的空档。', '明天我有三十分钟空闲时间吗？',
    '明天有没有半个小时的空余时间', '明天什么时候有30分钟空档？']) {
    assert.deepEqual(slotRequest(text), { day: 'tomorrow', minutes: 30 }, text);
  }
  for (const text of ['空档帮助', '查空档', '明天有45分钟空闲时间吗', '帮我找明天空档',
    '帮我找后天 30 分钟空档', '今天有一\u200b小时空闲时间吗', tomorrow + '\n']) {
    assert.deepEqual(slotRequest(text), { help: true }, text);
  }
  for (const text of [undefined, {}, '明天有空吗？', '空闲时间怎么安排', '今日待办', '今天日程', '查邮件 work',
    '委托 明天 09:00 查询空档', '我昨天找到了半小时空档', today + ' 约一下', '明天有30分钟空档就写报告']) {
    assert.equal(slotRequest(text), null, text);
  }
});

test('owner slots: original private owner, no queries for other users, disabled mode, stale events or help', async t => {
  const f = fixture(t);
  for (const options of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' }]) {
    assert.equal(await f.send(tomorrow, options), false);
  }
  assert.equal(await f.send(today, {}, { user_id: '10002' }), false);
  assert.equal(await f.send(today, {}, { message: [{ type: 'reply' }, { type: 'text', data: { text: today } }] }), false);
  assert.equal(await f.send('明天有空吗？'), false);
  await f.send('帮我找明天45分钟空档');
  assert.match(f.last(), /30、60 分钟/);
  await f.send(today, { messageId: '0' });
  assert.match(f.last(), /重新发送/);
  for (const time of [null, 0, f.time / 1000 + 1, f.time / 1000 - 300]) {
    await f.send(today, {}, { time });
    assert.match(f.last(), /重新发送/);
  }
  for (const [obj, field] of [[f, 'allowed'], [f, 'writable'], [f.toggle, 'enabled']]) {
    obj[field] = false;
    assert.equal(await f.send(tomorrow), true);
    assert.match(f.last(), /不可用/);
    obj[field] = true;
  }
  assert.equal(f.reads, 0);
  f.time = at(1, 0, 1);
  await f.send(today, {}, { time: at(0, 23, 59) / 1000 });
  assert.match(f.last(), /重新发送/);
  assert.equal(f.reads, 0);
});

test('owner slots: include only busy periods and next reminders, never create reservations or store a private answer', async t => {
  const f = fixture(t);
  await f.send('委托 明天 09:45 机密委托');
  const before = f.service.tasks.list();
  await f.send(tomorrow, { messageId: 'check' });
  await f.send(tomorrow, { messageId: 'check' });
  assert.equal(f.sent.length, 2);
  assert.match(f.last(), /明天 2026-12-16 · 30 分钟候选空档/);
  assert.match(f.last(), /09:00–18:00/);
  assert.match(f.last(), /日历同步于 2026-12-15 07:55/);
  assert.match(f.last(), /委托下次提醒，未预约/);
  assert.equal(candidates(f.last()).length, 3);
  assert.equal(candidates(f.last())[0], '10:00–10:30');
  assert.doesNotMatch(f.last(), /机密|保密|PRIVATE|example|https:|c_[a-f0-9]/);
  const p = f.outbox.get(2).payload;
  assert.deepEqual(Object.keys(p).sort(), ['owner', 'slotRef', 'text', 'type']);
  assert.deepEqual(Object.keys(p.slotRef).sort(), ['at', 'proof', 'until']);
  assert.match(p.slotRef.proof, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(p), /机密|保密|PRIVATE|example|https:|明天|tomorrow|2026-12|分钟|\d\d:\d\d/);
  await f.send(today);
  assert.equal(candidates(f.last())[0], '09:30–10:30');
  assert.deepEqual(f.service.tasks.list(), before);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-approval:*'").n, 0);
});

test('owner slots: no coverage or an invalid calendar cannot be reported as available or booked', async t => {
  const f = fixture(t);
  const base = f.snapshot;
  for (const bad of [null, {}, { revision: '' }, { at: at(-1, 8) }, { at: at(0, 8, 1) },
    { coverage: null }, { coverage: { from: at(0, 0), until: at(1, 17, 59) } },
    { intervals: [{ start: 50, end: 1 }] }]) {
    f.snapshot = bad === null ? null : { ...base, ...bad };
    if (bad && !Object.keys(bad).length) f.fail = true;
    await f.send(tomorrow);
    f.fail = false;
    assert.match(f.last(), /无法核对空档/);
    assert.doesNotMatch(f.last(), /private-read-error|候选空档|没有找到/);
  }
  f.snapshot = { ...base, intervals: [{ start: at(1, 9), end: at(1, 18) }] };
  await f.send(tomorrow);
  assert.match(f.last(), /没有找到符合条件的空档/);
  assert.match(f.last(), /未预约/);
  assert.deepEqual(f.service.tasks.list(), []);
});

test('owner slots: one matching delayed result after restart, never after owner, authority, source, or reminder changes', async t => {
  for (const mode of ['same', 'owner', 'permission', 'write', 'disable', 'expired', 'revision', 'interval',
    'coverage', 'stale', 'cancel', 'reschedule', 'added', 'first-choice', 'midnight']) {
    const f = fixture(t);
    if (mode === 'midnight') f.time = at(0, 23, 59);
    if (mode === 'first-choice') f.time = at(0, 9, 29);
    if (mode === 'stale') f.snapshot.at = at(-1, 8, 1);
    await f.send('委托 明天 17:45 机密事项');
    const [task] = f.service.tasks.list();
    f.online = false;
    await f.send(mode === 'first-choice' ? today : tomorrow);
    assert.equal(f.outbox.get(2).state, 'pending');
    f.online = true;
    f.time += 1000;
    if (mode === 'same') f.restart();
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'permission') f.allowed = false;
    if (mode === 'write') f.writable = false;
    if (mode === 'disable') f.toggle.enabled = false;
    if (mode === 'expired') f.time = at(0, 8, 5);
    if (mode === 'revision') f.snapshot.revision = 'different';
    if (mode === 'interval') f.snapshot.intervals[0].end++;
    if (mode === 'coverage') f.snapshot.coverage.until = at(1, 16);
    if (mode === 'stale') f.time = at(0, 8, 1);
    if (mode === 'cancel') await f.send('取消委托 ' + task.id);
    if (mode === 'reschedule') await f.send('改期 ' + task.id + ' 明天 17:30');
    if (mode === 'added') await f.send('委托 明天 17:15 另一个提醒');
    if (mode === 'first-choice') f.time = at(0, 9, 30);
    if (mode === 'midnight') f.time = at(1, 0);
    const count = f.sent.length;
    await f.outbox.drain(3);
    if (mode === 'same') {
      assert.equal(f.sent.length, count + 1);
      assert.match(f.last(), /候选空档/);
    } else {
      assert.equal(f.sent.length, count, mode);
      assert.equal(f.outbox.get(2).state, 'dead', mode);
    }
  }
});

test('owner slots: damaged, mixed and replayed response envelopes never pass the private guard', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send(today);
  const item = f.outbox.get(1);
  for (const alter of [
    p => { delete p.slotRef; }, p => { p.slotRef = null; }, p => { p.text = 'other'; },
    p => { p.atUserId = '10002'; }, p => { p.slotRef.proof = 'a'.repeat(64); },
    p => { p.slotRef.until++; }, p => { p.slotRef.extra = 42; }, p => { p.owner = 'owner:12345'; },
    (_, i) => { i.dedupeKey = 'commitment-reply:' + 'f'.repeat(64); }, (_, i) => { i.key = 'group:10001'; },
  ]) {
    const copy = structuredClone(item);
    alter(copy.payload, copy);
    assert.throws(() => guardDelegationDelivery(f.service, copy));
  }
  assert.throws(() => guardDelegationDelivery(null, item));
});
