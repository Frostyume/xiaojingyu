import test from 'node:test';
import assert from 'node:assert/strict';
import { tomorrowPlan } from '../runtime/kernel/tomorrow-plan.js';
import { calendarSlots } from '../runtime/kernel/calendar-slots.js';

const local = (hour, minute = 0, second = 0) => new Date(2026, 11, 31, hour, minute, second).getTime();
const next = (hour, minute, second) => local(hour + 24, minute, second);
const now = local(17);
const coverage = { from: next(9), until: next(18) };
const calendar = { at: local(16, 10), revision: 'hidden', coverage, intervals: [] };
const id = n => 'c_' + n.toString(16).padStart(16, '0');
const task = (n, patch = {}) => ({ id: id(n), status: 'active', next_check_at: now - 1000,
  goal: '任务 ' + n, notification_kind: 'explicit_reminder', authorization: { explicit: true, revoked: false }, ...patch });
const range = (start, end) => ({ start, end });
const entry = (n, kind, start = '', end = '') => ({ id: id(n), title: '任务 ' + n, kind, start, end });
const plan = (tasks, extra = {}) => tomorrowPlan({ tasks, now, calendar, ...extra });

test('tomorrow: owner waiting work first, limited display, calendar and reminder conflicts, local year rollover', () => {
  const tasks = [task(1), task(2, { status: 'blocked' }), task(3, { status: 'waiting_user' }),
    task(4, { status: 'waiting_external', next_check_at: now - 2000 }),
    task(5, { next_check_at: next(9, 29) }), task(6, { next_check_at: next(12) })];
  const busy = { ...calendar, intervals: [range(next(9), next(9, 30)), range(next(15, 30), next(16))] };
  assert.deepEqual(plan(tasks, { calendar: busy }), {
    state: 'ready', date: '2027-01-01', at: now, expires: local(17, 5), syncedText: '2026-12-31 16:10',
    total: 4, items: [entry(2, 'waiting', '09:30', '10:00'), entry(3, 'waiting', '12:15', '12:45'),
      entry(4, 'overdue', '15:00', '15:30')], conflicts: ['09:29'], conflictCount: 1
  });
});

test('tomorrow: untrusted calendars yield only tasks, and missing task access yields no data', () => {
  for (const bad of [null, { ...calendar, revision: '' }, { ...calendar, at: now + 1 },
    { ...calendar, at: now - 86400000 }, { ...calendar, intervals: [null] }, { ...calendar, coverage: null },
    { ...calendar, coverage: { ...coverage, from: next(9) + 1 } },
    { ...calendar, coverage: { ...coverage, until: next(18) - 1 } },
    { ...calendar, intervals: [range(next(9), next(9))] }]) {
    const result = plan([task(1), task(2, { next_check_at: next(10) })], { calendar: bad });
    assert.deepEqual(result, { state: 'no_calendar', date: '2027-01-01', at: now, expires: local(17, 5),
      syncedText: '', total: 1, items: [entry(1, 'overdue')], conflicts: [], conflictCount: 0 });
  }
  assert.deepEqual(plan(null), { state: 'unavailable', date: '2027-01-01', at: now, expires: local(17, 0, 30),
    syncedText: '', total: 0, items: [], conflicts: [], conflictCount: 0 });
  assert.equal(plan([], { now: NaN }).state, 'unavailable');
  const empty = plan([]);
  assert.equal(empty.state, 'ready');
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
});

test('tomorrow: late, revoked, superseded, terminal, watch and digest data cannot enter the action list', () => {
  const inputs = [
    { status: 'paused' }, { status: 'done' }, { status: 'cancelled' }, { status: 'expired' }, { status: 'failed' },
    { status: 'waiting_user', watch: {} }, { status: 'blocked', notification_kind: 'github_watch' },
    { authorization: { source: 'qq_github_confirmed' } }, { status: 'blocked', notification_kind: 'today_digest' },
    { recurrence: { kind: 'today_digest' } }, { notification_kind: 'optional_followup' }, { next_check_at: now },
    { next_check_at: now + 1 }, { next_check_at: null }, { expires_at: next(9, 30) - 1 },
    { expires_at: now }, { status: 'waiting_user', expires_at: next(0) },
    { authorization: { revoked: true } }, { authorization: { explicit: false } }, { id: 'other' }, { goal: '\n ' }
  ].map((patch, i) => task(i + 1, patch));
  const result = plan([...inputs, null, task(50, { schedule_version: 2, status: 'cancelled' }),
    task(50, { schedule_version: 1 }), task(51, { updated_at: now - 1 }), task(51, { updated_at: now, status: 'paused' })]);
  assert.equal(result.total, 0);
  assert.deepEqual(result.items, []);
});

test('tomorrow: reserve early choices for deadlines, skip unplaceable work, never schedule past exclusive expiry', () => {
  const tasks = [task(1, { expires_at: next(10, 30) }), task(2, { expires_at: next(9, 30) }),
    task(3, { expires_at: next(10) })];
  assert.deepEqual(plan(tasks).items, [entry(2, 'overdue', '09:00', '09:30'), entry(3, 'overdue', '09:30', '10:00'),
    entry(1, 'overdue', '10:00', '10:30')]);
  const busy = { ...calendar, intervals: [range(next(9), next(9) + 1)] };
  assert.deepEqual(plan(tasks, { calendar: busy }).items, [entry(2, 'overdue'), entry(3, 'overdue', '09:15', '09:45'),
    entry(1, 'overdue', '09:45', '10:15')]);
  const full = plan(tasks, { calendar: { ...calendar, intervals: [range(next(0), next(24))] } });
  assert.equal(full.state, 'ready');
  assert.ok(full.items.every(item => item.start === '' && item.end === ''));
});

test('tomorrow: expiry precedes the next change, midnight and stale data, with strict overdue boundaries', () => {
  assert.equal(plan([task(1)]).expires, now + 300000);
  assert.equal(plan([task(1)], { now: local(23, 59) }).expires, next(0));
  assert.equal(plan([task(1)], { now: local(23, 59), calendar: null }).expires, next(0));
  assert.equal(plan([task(1)], { calendar: { ...calendar, at: now - 86400000 + 2 } }).expires, now + 2);
  const due = [task(1, { next_check_at: now })];
  assert.equal(plan(due).expires, now + 1);
  assert.equal(plan(due).total, 0);
  assert.equal(plan(due, { now: now + 1 }).total, 1);
  assert.equal(plan([task(1, { next_check_at: now + 60000 })], { calendar: null }).expires, now + 60001);
});

test('tomorrow: nested busy intervals, minute deduplication and strict clipping to the 09–18 workday', () => {
  const intervals = [range(next(9, 15), next(9, 20)), range(next(17), next(20)), range(next(8), next(10))];
  const times = [next(18), next(17, 59, 59), next(9, 59), next(9, 1, 10), next(9), next(9, 1, 48), next(10), next(8, 59)];
  const tasks = times.map((at, i) => task(i + 1, { next_check_at: at }));
  tasks.push(task(20, { notification_kind: 'today_digest', next_check_at: next(17, 1) }),
    task(21, { next_check_at: next(9, 2), expires_at: next(9, 2) }),
    task(22, { next_check_at: next(9, 3), status: 'paused' }),
    task(23, { next_check_at: next(9, 4), watch: {} }), task(24, { next_check_at: next(9, 5), authorization: { revoked: true } }));
  const result = plan(tasks, { calendar: { ...calendar, intervals } });
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.conflicts, ['09:00', '09:01', '09:59']);
  assert.equal(result.conflictCount, 5);
  assert.deepEqual(plan([tasks[1]], { calendar: { ...calendar, intervals } }).conflicts, ['17:59']);
});

test('tomorrow: no unneeded titles, private evidence, task metadata or calendar attributes leave the reader', () => {
  const event = Object.freeze({ start: next(9), end: next(10), get title() { assert.fail('event title'); } });
  const reminder = task(2, { next_check_at: next(11) });
  Object.defineProperty(reminder, 'goal', { get() { assert.fail('future title'); } });
  const row = task(1, { goal: ' [CQ:x]\n<a>\u202e 文本', source_event_id: 'hidden', progress: ['hidden'] });
  Object.defineProperty(row, 'evidence', { get() { assert.fail('evidence'); } });
  const result = plan(Object.freeze([Object.freeze(row), Object.freeze(reminder), task(3, { goal: '甲'.repeat(71) + '🐳' })]),
    { calendar: Object.freeze({ ...calendar, intervals: Object.freeze([event]) }) });
  assert.equal(result.items[0].title, '［CQ:x］ ＜a＞ 文本');
  assert.equal(result.items[1].title, '甲'.repeat(71));
  assert.doesNotMatch(JSON.stringify(result), /hidden|\\n|\[CQ:|<a>/);
});

test('tomorrow: large conflict scans are bounded and the original calendar slots skip that scan entirely', () => {
  let reads = 0;
  const intervals = Array.from({ length: 10000 }, () => ({
    get start() { assert.ok(++reads < 2000000); return next(17); },
    end: next(18)
  }));
  const tasks = Array.from({ length: 10000 }, (_, i) => task(i + 1, { next_check_at: i ? next(9) : next(17, 59) }));
  const large = { ...calendar, intervals };
  const result = plan(tasks, { calendar: large });
  assert.equal(result.conflictCount, 1);
  assert.deepEqual(result.conflicts, ['17:59']);
  reads = 0;
  const original = calendarSlots({ calendar: { ...large, coverage: { from: local(9), until: local(18) } },
    tasks: [task(1, { next_check_at: local(9) })], now: local(19), day: 'today', minutes: 30 });
  // All starts are past. Each interval's start is read twice for validation,
  // and the in-window reminder must not trigger a separate conflict sweep.
  assert.ok(reads <= 20000);
  assert.deepEqual(original, { state: 'ready', day: 'today', minutes: 30, at: local(19), date: '2026-12-31',
    syncedText: '2026-12-31 16:10', expires: local(19, 5), rows: [] });
  assert.deepEqual(calendarSlots({ calendar, tasks: [], now, day: 'tomorrow', minutes: 60 }).rows, [
    range('09:00', '10:00'), range('12:00', '13:00'), range('15:00', '16:00')
  ]);
});
