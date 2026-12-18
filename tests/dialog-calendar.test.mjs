import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDialogCalendar } from '../runtime/kernel/workspace-dialog-calendar.js';

const at = (day, hour = 0, minute = 0) => new Date(2026, 4, day, hour, minute).getTime();
const query = '帮我找明天 30 分钟空档';
function fixture(time = at(11, 8, 30)) {
  const f = {
    time, enabled: true, reads: 0,
    calendar: { at: time - 1000, revision: 'source-A', coverage: { from: at(10), until: at(14) }, intervals: [] },
    tasks: [],
  };
  const api = createDialogCalendar({
    calendar: () => { f.reads++; return f.calendar; },
    ownerRows: () => f.tasks,
    now: () => f.time,
    allowed: () => f.enabled,
  });
  return Object.assign(f, api);
}

test('local agenda only displays times and counts, clips cross-midnight entries and flags partial coverage', () => {
  const f = fixture();
  f.calendar.intervals = [
    { start: at(11, 23), end: at(12, 1), title: '日历标题' },
    { start: at(10, 23), end: at(11, 1), participant: '私人参与人' },
    { start: at(11, 9), end: at(11, 11), link: 'https://private.invalid' },
    { start: at(11, 13), end: at(11, 14) },
  ];
  const task = { status: 'active', next_check_at: at(11, 10), id: '私密编号', goal: '私密提醒' };
  f.tasks.push(task, { ...task, watch: {} }, { ...task, authorization: { revoked: true } });
  const today = f.ask('今天的日程和委托冲突吗？');
  assert.equal(today.cards.length, 3);
  assert.match(today.text, /日历 4 项，计划提醒 1 项/);
  assert.match(today.text, /提醒时间重叠 1 项/);
  assert.match(today.text, /23:00–24:00/);
  assert.match(today.cards[0].title, /00:00–01:00/);
  assert.doesNotMatch(JSON.stringify(today), /私密|日历标题|私人参与人|private\.invalid|source-A/);
  for (const card of today.cards) {
    assert.deepEqual(Object.keys(card).sort(), ['detail', 'kind', 'title']);
    assert.equal(card.kind, 'calendar');
    assert.ok(card.title.length <= 100 && card.detail.length <= 300);
  }
  delete f.calendar.coverage;
  assert.match(f.ask('明天日程').text, /未覆盖全天/);
  assert.equal(f.ask('明天日程').cards.length, 1);
  assert.equal(f.ask(query).cards.length, 0);
});

test('unrelated requests, unsupported durations and denied access do not read the calendar', () => {
  const f = fixture();
  for (const text of ['明日安排', '第一个空档提醒我开会', '如何安排日程？', null]) assert.equal(f.ask(text), null);
  for (const text of ['查空档', '帮我找后天 30 分钟空档', '帮我找今天 15 分钟空档']) {
    assert.match(f.ask(text).text, /30、60/);
  }
  for (const value of [false, 1, undefined]) {
    f.enabled = value;
    assert.equal(f.ask('今天日程').cards.length, 0);
    assert.equal(f.ask(query).cards.length, 0);
  }
  assert.equal(f.reads, 0);
});

test('a batch has bounded unique choices and one immutable selection, valid only on the originating dialog', () => {
  const f = fixture();
  f.calendar.intervals.push({ start: at(12, 9), end: at(12, 10) });
  f.tasks = [{ id: 'r1', status: 'waiting_external', next_check_at: at(12, 10, 14), schedule_version: 1 }];
  const { cards, text } = f.ask(query);
  assert.match(text, /未预约/);
  assert.equal(cards.length, 3);
  assert.equal(new Set(cards.map(c => c.slot)).size, 3);
  for (const card of cards) {
    assert.deepEqual(Object.keys(card).sort(), ['detail', 'expires', 'kind', 'slot', 'title']);
    assert.equal(card.kind, 'calendar');
    assert.ok(card.title.length <= 100 && card.detail.length <= 300);
    assert.match(card.slot, /^[a-f0-9]{32}$/);
    assert.equal(card.expires, f.time + 300000);
  }
  assert.match(cards[0].title, /10:15–10:45/);
  f.time += 4000;
  const selected = f.select(cards[0].slot);
  assert.deepEqual(selected, { due: at(12, 10, 15), expires: cards[0].expires });
  assert.ok(Object.isFrozen(selected));
  assert.equal(f.select(cards[0].slot), null);
  assert.equal(f.select(cards[1].slot), null);
  assert.equal(f.valid({ ...selected }), false);
  assert.equal(fixture().valid(selected), false);
  assert.equal(f.valid(selected), true);
  f.time = selected.expires - 1;
  assert.equal(f.valid(selected), true);
  f.time++;
  assert.equal(f.valid(selected), false);
  f.time--;
  assert.equal(f.valid(selected), false);
});

test('all intervening requests invalidate both choices and previews, including unrelated conversation', () => {
  for (const next of ['随便聊聊', query, '今天日程', '查空档']) {
    const f = fixture();
    const first = f.ask(query).cards[0];
    f.ask(next);
    assert.equal(f.select(first.slot), null);
    const selection = f.select(f.ask(query).cards[0].slot);
    assert.ok(selection);
    f.ask(next);
    assert.equal(f.valid(selection), false);
  }
  const f = fixture();
  const [card] = f.ask(query).cards;
  assert.equal(f.select('not-a-slot'), null);
  assert.equal(f.select(card.slot), null);
});

test('a changed source, window, reminder or permission blocks selection and revalidation even if visible rows match', () => {
  for (const mutate of [
    f => { f.calendar.revision += '-new'; },
    f => { f.calendar.at++; },
    f => { f.calendar.coverage.until++; },
    f => { f.calendar.intervals.push({ start: at(12, 9), end: at(12, 10) }); },
    f => { f.calendar.intervals.push({ start: at(12, 19), end: at(12, 20) }); },
    f => { f.tasks[0].schedule_version++; },
    f => { f.tasks[0].next_check_at++; },
    f => { f.tasks[0].status = 'paused'; },
    f => { f.tasks[0].authorization = { revoked: true }; },
    f => { f.tasks.push({ id: 'r2', status: 'active', next_check_at: at(12, 9, 15) }); },
    f => { f.tasks = null; },
    f => { f.calendar = null; },
    f => { f.enabled = false; },
    f => { f.time--; },
  ]) {
    for (const after of [false, true]) {
      const f = fixture();
      f.tasks = [{ id: 'r1', status: 'active', schedule_version: 1, next_check_at: at(12, 17) }];
      const slot = f.ask(query).cards[0].slot;
      const selection = after && f.select(slot);
      const before = structuredClone({ calendar: f.calendar, tasks: f.tasks, time: f.time, enabled: f.enabled });
      mutate(f);
      if (after) {
        assert.ok(selection);
        assert.equal(f.valid(selection), false);
        Object.assign(f, before);
        assert.equal(f.valid(selection), false);
      } else assert.equal(f.select(slot), null);
    }
  }
});

test('the first candidate, local midnight, source age and rollback bound every choice', () => {
  for (const [start, sync, text, expires] of [
    [at(11, 8, 59), at(11, 8), '今天有一小时空闲时间吗？', at(11, 9)],
    [at(11, 23, 59), at(11, 23), query, at(12)],
    [at(11, 8), at(10, 8, 1), query, at(11, 8, 1)],
  ]) {
    const f = fixture(start);
    f.calendar.at = sync;
    const cards = f.ask(text).cards;
    assert.equal(cards.length, 3);
    assert.equal(cards[2].expires, expires);
    f.time = expires;
    assert.equal(f.select(cards[2].slot), null);
  }
  const f = fixture();
  const card = f.ask(query).cards[0];
  f.time += 100;
  const selected = f.select(card.slot);
  assert.ok(selected);
  f.time--;
  assert.equal(f.valid(selected), false);
});

test('missing, invalid, expired and insufficient snapshots never make available slots', () => {
  for (const mutate of [
    f => { f.calendar = null; },
    f => { f.calendar.revision = ''; },
    f => { f.calendar.at = f.time - 86400000; },
    f => { f.calendar.at = f.time + 1; },
    f => { f.calendar.coverage.from = at(12, 9) + 1; },
    f => { f.calendar.coverage.until = at(12, 18) - 1; },
    f => { f.calendar.intervals = [{ start: at(12), end: at(12) }]; },
    f => { f.calendar.intervals = [{ start: at(12), end: at(13) }]; },
    f => { f.tasks = {}; },
    f => { f.calendar = { get revision() { throw new Error('private diagnostic'); } }; },
  ]) {
    const f = fixture();
    mutate(f);
    const value = f.ask(query);
    assert.deepEqual(value.cards, []);
    assert.doesNotMatch(value.text, /private diagnostic/);
    assert.match(value.text, /未预约/);
  }
});
