import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarSlots } from '../runtime/kernel/calendar-slots.js';

const local = (h, m = 0, s = 0) => new Date(2026, 11, 31, h, m, s).getTime();
const base = local(8);
const coverage = { from: local(9), until: local(18) };
const slot = (start, end) => ({ start, end });
const task = (h, m, extra = {}) => ({ status: 'active', next_check_at: local(h, m), ...extra });
function query(changes = {}, calendar = {}) {
  return calendarSlots({
    day: 'today', minutes: 30, now: base, tasks: [],
    calendar: { revision: 'private-version', at: local(7, 17, 32), intervals: [], coverage, ...calendar },
    ...changes
  });
}

test('calendar slots: local display, three distinct periods, no private fields or input mutation', () => {
  const intervals = Object.freeze([
    Object.freeze({ start: local(18), end: local(19), get title() { assert.fail('read event name'); } }),
    Object.freeze({ start: local(6), end: local(9), participants: ['private'] })
  ]);
  const tasks = Object.freeze([Object.freeze({ ...task(10, 45), get goal() { assert.fail('read goal'); } })]);
  assert.deepEqual(query({ tasks }, { intervals }), {
    state: 'ready', day: 'today', minutes: 30, date: '2026-12-31', at: base,
    syncedText: '2026-12-31 07:17', expires: local(8, 5),
    rows: [slot('09:00', '09:30'), slot('12:00', '12:30'), slot('15:00', '15:30')]
  });
});

test('calendar slots: today starts strictly after now, on a quarter-hour grid, ending no later than 18:00', () => {
  assert.deepEqual(query({ now: local(9) }).rows[0], slot('09:15', '09:45'));
  assert.deepEqual(query({ now: local(9, 14, 59) }).rows[0], slot('09:15', '09:45'));
  assert.deepEqual(query({ now: local(16, 59), minutes: 60 }).rows, [slot('17:00', '18:00')]);
  assert.deepEqual(query({ now: local(17), minutes: 60 }).rows, []);
  assert.deepEqual(query({ now: local(17, 29) }).rows, [slot('17:30', '18:00')]);
  const late = query({ now: local(17, 30) });
  assert.equal(late.state, 'ready');
  assert.deepEqual(late.rows, []);
});

test('calendar slots: tomorrow across New Year requires its entire local workday and expires at midnight', () => {
  const q = { now: local(23, 59, 59), day: 'tomorrow', minutes: 60 };
  assert.equal(query(q).state, 'unavailable');
  const tomorrow = { from: local(33), until: local(42) };
  const result = query(q, { coverage: tomorrow, intervals: [slot(local(17), local(33, 5))] });
  assert.equal(result.date, '2027-01-01');
  assert.equal(result.at, q.now);
  assert.equal(result.expires, local(24));
  assert.deepEqual(result.rows, [slot('09:15', '10:15'), slot('12:00', '13:00'), slot('15:00', '16:00')]);
  assert.equal(query(q).expires, local(24));
});

test('calendar slots: reject incomplete, malformed, future, stale or absent snapshots without outputting details', () => {
  const expected = { state: 'unavailable', day: 'today', minutes: 30, at: base, expires: local(8, 0, 30), rows: [] };
  assert.deepEqual(query({ calendar: null }), expected);
  assert.deepEqual(query({ tasks: undefined }), expected);
  for (const invalid of [
    { revision: '' }, { revision: 2 }, { at: base + 1 }, { at: base - 86400000 }, { at: NaN },
    { coverage: undefined }, { coverage: {} }, { coverage: { ...coverage, from: local(9) + 1 } },
    { coverage: { ...coverage, until: local(18) - 1 } }, { coverage: { ...coverage, until: Infinity } },
    { intervals: null }, { intervals: [null] }, { intervals: [slot(local(8), local(8))] },
    { intervals: [slot(local(10), local(9))] }, { intervals: [slot('private', local(12))] },
    { intervals: [slot(local(9), local(10)), slot(local(15), NaN)] }
  ]) assert.deepEqual(query({}, invalid), expected);
  for (const invalid of [{ day: 'private' }, { minutes: 45 }, { minutes: '30' }, { now: Infinity }]) {
    const result = query(invalid);
    assert.equal(result.state, 'unavailable');
    assert.deepEqual(result.rows, []);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('calendar slots: earliest of five minutes, next start, local midnight and exact freshness deadline', () => {
  assert.equal(query().expires, base + 300000);
  assert.equal(query({ now: local(8, 59) }).expires, local(9));
  assert.equal(query({ now: local(23, 59) }).expires, local(24));
  assert.equal(query({}, { at: base - 86400000 + 1 }).expires, base + 1);
  assert.equal(query({ now: local(8, 59) }, { at: local(8, 59, 30) - 86400000 }).expires, local(8, 59, 30));
});

test('calendar slots: busy intervals may touch but not overlap a candidate, including by one millisecond', () => {
  const start = local(9), end = local(9, 30);
  const right = slot(end, local(20));
  assert.deepEqual(query({}, { intervals: [right, slot(local(6), start)] }).rows, [slot('09:00', '09:30')]);
  for (const intervals of [
    [right, slot(start, start + 1)], [right, slot(end - 1, end)], [slot(local(0), local(24))],
    [slot(local(10), local(18)), slot(local(9), local(13))]
  ]) {
    const result = query({}, { intervals });
    assert.equal(result.state, 'ready');
    assert.deepEqual(result.rows, []);
  }
});

test('calendar slots: an active reminder excludes only the containing slots, with no assumed duration', () => {
  const tasks = [task(9, 0), task(12, 14, { status: 'waiting_external' }),
    task(15, 30), task(8, 59), task(9, 15, { notification_kind: 'today_digest', expires_at: local(18) })];
  assert.deepEqual(query({ tasks }).rows, [slot('09:30', '10:00'), slot('12:15', '12:45'), slot('15:00', '15:30')]);
  assert.deepEqual(query({ tasks: [task(9, 0, { next_check_at: local(9, 30) - 1 })] }).rows[0], slot('09:30', '10:00'));
});

test('calendar slots: ignore polls, revoked tasks, housekeeping and reminders that cannot fire', () => {
  const tasks = [
    { watch: {} }, { notification_kind: 'github_watch' }, { status: 'paused' }, { status: 'waiting_user' },
    { status: 'done' }, { status: 'blocked' }, { status: 'cancelled' }, { authorization: { revoked: true } },
    { authorization: { explicit: false } }, { expires_at: local(9) }, { expires_at: local(8) },
    { notification_kind: 'today_digest', expires_at: local(9) }
  ].map(extra => task(9, 0, extra));
  assert.deepEqual(query({ tasks }).rows, query().rows);
});

test('calendar slots: preserve three disjoint choices even if filling noon first would block a third', () => {
  const intervals = [slot(local(13, 45), local(18)), slot(local(11, 15), local(11, 45)), slot(local(8), local(10, 15))];
  assert.deepEqual(query({ minutes: 60 }, { intervals }).rows, [
    slot('10:15', '11:15'), slot('11:45', '12:45'), slot('12:45', '13:45')
  ]);
});
