import test from 'node:test';
import assert from 'node:assert/strict';
import { todayBrief, currentTodayBrief, todayBriefQuery } from '../runtime/kernel/today-brief.js';
import { todayPlan } from '../runtime/kernel/today-plan.js';
import { createWorkspaceDialog, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';

const day = 86400000;
const at = new Date(2026, 4, 4, 10).getTime();
const start = new Date(at).setHours(0, 0, 0, 0);
const end = new Date(at).setHours(24, 0, 0, 0);
const pad = n => String(n).padStart(2, '0');
function formatTime(ms) {
  const d = new Date(ms);
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-') + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes());
}
const row = (n, overrides) => ({
  id: 'c_' + n.toString(16).padStart(16, '0'), status: 'active', goal: '事项' + n,
  owner: 'owner:12345', target_session: 'private:12345', next_check_at: at + 3600000 + n,
  schedule_version: 1, created_at: at - 120000, updated_at: at - 120000, authorization: { explicit: true }, ...overrides,
});
const sample = (overrides = {}) => ({
  revision: 'local-snapshot', at: at - 60000, coverage: { from: start, until: end },
  intervals: [{ start: at, end: at + 7200000, title: 'calendarSecret' }], ...overrides,
});
const input = (tasks = [], calendar = sample(), now = at) => ({ tasks, calendar, now, formatTime });
const query = (...args) => todayBrief(input(...args));

test('brief commands are anchored and reusable, including natural questions', () => {
  assert.equal(todayBriefQuery.global, false);
  for (const text of ['今日简报', '今天的简报', '今天有什么要紧事？', '我今天有哪些要紧事',
    '帮我看看今天的简报', '请给我一份今日简报。', '今天我有什么要紧事情?']) {
    assert.ok(todayBriefQuery.test(text) && todayBriefQuery.test(text));
  }
  for (const text of ['今日待办', '明天简报', '每天发今日简报', '取消今天的简报', '今天有什么要紧事要提醒我']) {
    assert.ok(!todayBriefQuery.test(text));
  }
});

test('same task order and full counts as todayPlan, including rows outside the eight-item view', () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(i));
  rows.push(row(15, { status: 'blocked' }), row(11, { status: 'waiting_user' }),
    row(12, { next_check_at: start - 1 }), row(13, { next_check_at: at - 1 }),
    row(14, { status: 'paused' }), row(1, { status: 'done', schedule_version: 2 }),
    row(16, { authorization: { revoked: true } }), row(17, { expires_at: at }));
  const result = query(rows);
  const plan = todayPlan(input(rows));
  assert.equal(plan.total, 13);
  assert.equal(plan.items.length, 8);
  assert.deepEqual(result.plan, { ...plan, more: 10, items: plan.items.slice(0, 3) });
  assert.deepEqual(result.plan.items.map(x => x.id), [row(11).id, row(15).id, row(12).id]);
  assert.deepEqual(result.counts, { at, until: at + 300000, date: '2026-05-04', total: 13,
    waiting: 2, overdue: 2, scheduled: 9, events: 1, reminders: 10, overlaps: 9 });
  assert.match(result.line, /^今日简报 · 2026-05-04\n待办共 13 项，待你处理 2 项，已逾期 2 项/);
  assert.doesNotMatch(JSON.stringify(result), /calendarSecret|owner:|private:|事项9/);
  assert.deepEqual(query(rows.reverse()), result);
});

test('real reminders include subscriptions, exclude watch polls, canceled and expiry maintenance', () => {
  const digest = { notification_kind: 'today_digest' };
  const rows = [row(1, digest), row(2, { ...digest, next_check_at: at + 200, expires_at: at + 200 }),
    row(3, { status: 'waiting_external', next_check_at: start }), row(4, { next_check_at: end }),
    row(5, { watch: {} }), row(6, { status: 'cancelled' }), row(7, { authorization: { explicit: false } }),
    row(8, { expires_at: at, next_check_at: at - 60000 }), row(9, { status: 'waiting_user' })];
  const { counts, line } = query(rows, null);
  assert.deepEqual([counts.total, counts.waiting, counts.overdue, counts.reminders], [2, 1, 1, 2]);
  assert.match(line, /今日计划提醒 2 项（含有效订阅）/);
});

test('busy windows are half-open and nested windows do not double count the same reminder', () => {
  const intervals = [{ start: at + 5, end: at + 10 }, { start: start - 1, end: start },
    { start: at, end: at + 60 }, { start: end, end: end + 1 }];
  const rows = [0, 5, 5, 59, 60].map((ms, i) => row(i, { next_check_at: at + ms }));
  const { counts, expires } = query(rows, sample({ intervals }));
  assert.deepEqual([counts.events, counts.reminders, counts.overlaps], [2, 5, 4]);
  assert.equal(expires, at + 1);
  const empty = query([], sample({ intervals: [] }));
  assert.deepEqual([empty.counts.events, empty.counts.overlaps, empty.plan.total], [0, 0, 0]);
  assert.match(empty.line, /日历忙段 0 个，提醒冲突 0 项/);
});

test('future, stale, partial and malformed calendar sources cannot imply an empty day', () => {
  const missing = query([row(1)], null);
  assert.deepEqual([missing.counts.events, missing.counts.overlaps, missing.counts.reminders], [null, null, 1]);
  assert.match(missing.line, /缺少有效的全天日历快照，无法核对忙段和提醒冲突/);
  for (const calendar of [sample({ coverage: null }), sample({ revision: '' }), sample({ at: at + 1 }),
    sample({ at: at - day }), sample({ coverage: { from: start, until: end - 1 } }),
    sample({ coverage: { from: start + 1, until: end } }), sample({ intervals: [null] }),
    sample({ intervals: [{ start: 3, end: 3 }] }), sample({ at: 1n })]) {
    assert.deepEqual(query([row(1)], calendar), missing);
  }
});

test('revision stays stable between reads, binds hidden schedules, calendar and interval evidence', () => {
  const rows = [row(1), row(2), row(3), row(4)];
  const first = query(rows);
  assert.match(first.revision, /^[0-9a-f]{64}$/);
  assert.equal(query(rows, sample(), at + 1100).revision, first.revision);
  assert.notEqual(query(rows, sample({ revision: 'renewed' })).revision, first.revision);
  const changed = sample();
  changed.intervals[0].title = 'otherSecret';
  assert.equal(query(rows, changed).revision, first.revision);
  changed.intervals[0].start++;
  assert.notEqual(query(rows, changed).revision, first.revision);
  rows[3].schedule_version++;
  assert.notEqual(query(rows).revision, first.revision);
});

test('expiry never crosses the next time-dependent state, source lifetime or host midnight', () => {
  assert.equal(query().expires, at + 300000);
  assert.equal(query([row(1, { next_check_at: at + 111 })]).expires, at + 111);
  assert.equal(query([row(1, { status: 'waiting_user', expires_at: at + 123 })]).expires, at + 123);
  assert.equal(query([], sample({ at: at - day + 7 })).expires, at + 7);
  assert.equal(query([], sample(), end - 1).expires, end);
  const shifted = input([row(1, { next_check_at: end - 3600000 })], sample({
    coverage: { from: start - 3600000, until: end - 3600000 },
  }), end - 3600001);
  shifted.formatTime = ms => formatTime(ms + 3600000);
  const brief = todayBrief(shifted);
  assert.equal(brief.expires, end - 3600000);
  assert.deepEqual([brief.counts.events, brief.counts.reminders, brief.plan.total], [1, 0, 0]);
});

test('a changed or failed live source falls back without reusing older busy information', () => {
  const plain = query([row(1)], null);
  const project = calendar => currentTodayBrief(input([row(1)], calendar));
  assert.deepEqual(project(() => sample()), query([row(1)]));
  assert.deepEqual(project(() => { throw Error('calendarSecret'); }), plain);
  for (const next of [() => null, () => { throw Error('calendarSecret'); },
    () => sample({ revision: 'other' }), () => sample({ intervals: [] })]) {
    let reads = 0;
    assert.deepEqual(project(() => reads++ ? next() : sample()), plain);
  }
});

function fixture() {
  let turn = 0;
  const f = { at, rows: [row(1), row(2), row(3), row(4), row(5, { owner: 'owner:45678' }),
    row(6, { target_session: 'private:45678' })], snapshot: () => sample(), allowed: true };
  f.chat = createWorkspaceDialog({
    owner: () => 'owner:12345', target: () => 'private:12345', allowed: () => f.allowed, now: () => f.at,
    mine: () => true, tasks: { list: () => f.rows, get: id => f.rows.find(x => x.id === id) },
    calendar: () => f.snapshot(), formatTime,
  });
  f.rpc = body => f.chat.execute('private-page', body, f.at + 8000, () => true);
  f.send = text => {
    const result = f.rpc({ op: 'dialogSend', turn: (++turn).toString(16).padStart(32, '0'), text, model: true });
    assert.equal(result.state, 'ready');
    assert.equal(result.inference, undefined);
    assert.ok(result.dialog.messages.every(x => !x.shareId));
    return result.dialog.messages.at(-1);
  };
  f.history = () => f.rpc({ op: 'dialogContext', revision: f.rpc({ op: 'dialogRead' }).dialog.revision, draftBytes: 0 }).history;
  const pending = f.rpc({ op: 'dialogConnect' });
  f.chat.consent('授权对话 ' + pending.code, f.at).committed();
  return f;
}

test('native brief is local, owner-only and keeps the original ordinal without using model or handoff', () => {
  const f = fixture();
  const reply = f.send('今天有什么要紧事？');
  assert.ok(reply.text.startsWith(query(f.rows.slice(0, 4)).line));
  assert.match(reply.text, /另有 1 项未显示/);
  assert.deepEqual(reply.cards.map(x => [x.kind, x.id]), [1, 2, 3].map(n => ['task', row(n).id]));
  f.at += 42000;
  assert.equal(f.send('查看第二项').cards[0].id, row(2).id);
  assert.match(f.send('第四项是什么').text, /已变化或过期/);
  assert.deepEqual(f.history(), []);
});

test('native follow-up rejects changes beyond the three cards, revoked source and expired views', () => {
  for (const change of [
    f => { ++f.rows[3].schedule_version; }, f => { f.snapshot = () => sample({ revision: 'renewed' }); },
    f => { f.snapshot = () => null; }, f => { f.at += 300000; },
  ]) {
    const f = fixture();
    assert.equal(f.send('今天的简报').cards.length, 3);
    change(f);
    assert.match(f.send('第二项是什么').text, /已变化或过期/);
  }
  const f = fixture();
  f.snapshot = () => { throw Error('calendarSecret'); };
  const response = f.send('今日简报');
  assert.match(response.text, /无法核对忙段和提醒冲突/);
  assert.equal(response.cards.length, 3);
});

test('pasting an owner brief into a dialog or handoff cannot turn it into conversation history', () => {
  const f = fixture();
  const heading = query().line;
  for (const text of [heading, '看一下 ' + heading.split('\n')[0], '今天的简报 · 2026-05-04',
    ...heading.split('\n').slice(1)]) {
    assert.ok(!shareableDialogText(text));
    assert.equal(f.chat.consent('接续对话 ' + text.replaceAll('\n', ' '), f.at)?.committed, undefined);
    assert.match(f.send(text).text, /粘贴的简报不会转交给模型/);
  }
  assert.equal(f.chat.consent('接续对话 今天的 简报', f.at)?.committed, undefined);
  assert.match(f.send('今日 简报').text, /^今日简报 · /);
  assert.deepEqual(f.history(), []);
});
