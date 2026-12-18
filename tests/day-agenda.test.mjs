import test from 'node:test';
import assert from 'node:assert/strict';
import { createDialogCalendar } from '../runtime/kernel/workspace-dialog-calendar.js';
import { dayLookupText } from '../runtime/kernel/day-agenda.js';
import { createWorkspaceDialog, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';
import { bindOwnerCommitments, dayAgendaQuery, guardDelegationDelivery, todayBriefQuery, tomorrowRequest } from '../runtime/kernel/owner-commitments.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createIdentity } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const at = (day, h = 0, m = 0) => new Date(2026, 11, day, h, m).getTime();
const id = n => 'c_' + n.toString(16).padStart(16, '0');
const entry = (n, next_check_at, fields = {}) => ({
  id: id(n), status: 'active', goal: 'secret-task', owner: 'owner:10001', target_session: 'private:10001',
  next_check_at, ...fields,
});
const event = (start, end) => ({ start, end, title: 'secret-name', participants: ['secret-contact'] });
const prompt = '帮我看看明天有什么安排。';
const dayQueries = ['帮我看看 明天有什么安排？！', '帮我\u0600看看　明天有什么安\u200b排?！。'];
const briefQueries = ['今天有哪些事要处理？？', '我今\u0600天 有什么要处\ufe0f理的！？。'];
function setup() {
  const f = {
    now: at(10, 8), allowed: true, tasks: [],
    calendar: { revision: 'secret-source', at: at(10, 7), intervals: [], coverage: { from: at(9), until: at(13) } },
  };
  f.service = createDialogCalendar({ now: () => f.now, calendar: () => f.calendar,
    ownerRows: () => f.tasks, allowed: () => f.allowed });
  f.ask = (question = prompt) => f.service.ask(question);
  return f;
}

test('local agenda and brief use separate exact phrases without taking planning, booking or reminder commands', () => {
  for (const q of [prompt, '今天有哪些安排', '明天有什么日程', '明天有什么安排', '我今天有哪些日程？', '请帮我查一下明天有哪些安排呢']) {
    assert.equal(dayAgendaQuery.exec(q)?.[1], q.includes('今天') ? '今天' : '明天');
    assert.equal(todayBriefQuery.test(q), false);
    assert.equal(tomorrowRequest(q), false);
    assert.equal(shareableDialogText(q), false);
  }
  for (const q of ['我今天有什么要处理的', '今天有哪些事要处理？', '今天有什么要紧事', '请帮我看看今天有哪些事情需要我处理。', '今天的简报']) {
    assert.equal(todayBriefQuery.test(q), true);
    assert.equal(dayAgendaQuery.test(q), false);
    assert.equal(shareableDialogText(q), false);
  }
  for (const q of ['明日安排', '明天日程', '帮我安排明天的待办', '明天有什么安排，发给同事', '今天有什么要处理的软件问题？',
    '今天有哪些事要处理，顺便删除', '明天有什么电影', '他说今天有哪些安排', '今天有哪些日程提醒我']) {
    assert.equal(dayAgendaQuery.test(q) || todayBriefQuery.test(q), false, q);
  }
  const f = setup();
  assert.equal(f.ask('明日安排'), null);
  assert.equal(tomorrowRequest('明日安排'), true);
  f.calendar.intervals.push(event(at(11, 10), at(11, 11)));
  const legacy = f.ask('明天日程');
  assert.match(legacy.text, /明天 · 日历 1 项/);
  assert.equal(legacy.cards[0].timeline, undefined);
  const gap = f.ask('明天30分钟空档').cards[0].slot;
  assert.match(gap, /^[a-f0-9]{32}$/);
  assert.equal(f.ask().cards[0].slot, undefined);
  assert.equal(f.service.select(gap), null);
});

test('local day clips overnight spans, merges adjacent occupancy, compares instants before minute rounding', () => {
  const f = setup();
  f.calendar.intervals = [event(at(11, 10, 30), at(11, 11)), event(at(11, 9), at(11, 10, 30)),
    event(at(10, 23), at(11, 0, 30)), event(at(11, 23), at(12, 5)),
    event(at(11, 9, 30), at(11, 10)), event(at(11, 13) + 100, at(11, 13) + 200)];
  f.tasks = [entry(1, at(11, 9)), entry(2, at(11, 11)), entry(3, at(11, 13)), entry(4, at(11, 13) + 100)];
  const result = f.ask();
  const [card] = result.cards;
  assert.equal(result.cards.length, 1);
  assert.equal(card.title, '明天日程 · 2026-12-11');
  assert.equal(card.kind, 'calendar');
  assert.match(card.detail, /^日历忙段 4 段，委托提醒 4 次，冲突 2 次。跨日忙段仅列当天部分。/);
  assert.equal(card.timeline.partial, false);
  assert.equal(card.timeline.expires, f.now + 300000);
  assert.deepEqual(card.timeline.rows, [
    { type: 'busy', start: '00:00', end: '00:30' },
    { type: 'busy', start: '09:00', end: '11:00' },
    { type: 'reminder', start: '09:00', conflict: true, id: id(1) },
    { type: 'reminder', start: '11:00', conflict: false, id: id(2) },
    { type: 'busy', start: '13:00', end: '13:01' },
    { type: 'reminder', start: '13:00', conflict: false, id: id(3) },
    { type: 'reminder', start: '13:00', conflict: true, id: id(4) },
    { type: 'busy', start: '23:00', end: '24:00' },
  ]);
  assert.equal(card.timeline.gaps.length, 3);
  assert.equal(card.timeline.gaps[0].start, '11:15');
  assert.doesNotMatch(JSON.stringify(result), /secret-|participants|owner:|private:|ticket|slot/);
});

test('filters invisible reminders and older versions before projecting ids and finding gaps', () => {
  const f = setup();
  const atNine = at(11, 9);
  f.tasks = [entry(1, atNine), entry(1, atNine, { status: 'done', schedule_version: 2 }),
    entry(2, atNine, { watch: true }), entry(3, atNine, { notification_kind: 'github_watch' }),
    entry(4, atNine, { expires_at: atNine }), entry(5, atNine, { authorization: { revoked: true } }),
    entry(6, atNine, { authorization: { explicit: false } }), entry(7, atNine, { status: 'paused' }),
    entry(8, atNine, { id: 'invalid-secret-id' }), entry(9, at(12)), entry(10, at(11) - 1),
    entry(11, at(11, 10), { status: 'waiting_external' }), entry(12, at(11, 10), { notification_kind: 'today_digest' })];
  const result = f.ask();
  const { rows, gaps } = result.cards[0].timeline;
  assert.deepEqual(rows.map(row => row.id), [id(11), id(12)]);
  assert.equal(gaps[0].start, '09:00');
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('select conflicts before truncating and sort the selected subset chronologically', () => {
  const f = setup();
  f.tasks = Array.from({ length: 14 }, (_, i) => entry(i, at(11, i)));
  f.calendar.intervals = [event(at(11, 11), at(11, 15))];
  const first = f.ask().cards[0];
  assert.match(first.detail, /仅展示其中 8 条，优先列出冲突/);
  assert.deepEqual(first.timeline.rows.map(row => row.start), ['00:00', '01:00', '02:00', '03:00', '11:00', '11:00', '12:00', '13:00']);
  assert.equal(first.timeline.rows[4].type, 'busy');
  assert.equal(first.timeline.rows.filter(r => r.conflict).length, 3);
  f.calendar.intervals = [event(at(11), at(12))];
  const all = f.ask().cards[0];
  assert.ok(all.timeline.rows.every(r => r.type === 'reminder' && r.conflict));
  assert.match(all.detail, /冲突 14 次/);
  assert.deepEqual(all.timeline.gaps, []);
});

test('partial and stale feeds never offer a free slot; grant loss and invalid timestamps fail closed', () => {
  for (const coverage of [undefined, {}, { from: at(11, 8), until: at(11, 21) }, { from: at(11), until: at(12) - 1 }]) {
    const f = setup();
    f.calendar.coverage = coverage;
    f.tasks = [entry(1, at(11, 11))];
    const result = f.ask();
    assert.match(result.text, /日历未覆盖全天/);
    assert.equal(result.cards[0].timeline.partial, true);
    assert.deepEqual(result.cards[0].timeline.gaps, []);
    assert.equal(result.cards[0].timeline.rows.length, 1);
  }
  for (const change of [f => { f.calendar.at = f.now - 86400000; }, f => { f.calendar.at = f.now + 1; },
    f => { f.calendar = null; }, f => { f.calendar.intervals = [{ start: 13, end: 12 }]; },
    f => { f.allowed = false; }, f => { f.calendar.revision = ''; },
    f => { Object.defineProperty(f, 'tasks', { get() { f.allowed = false; return []; } }); },
    f => { Object.defineProperty(f, 'calendar', { get() { throw Error('secret-log'); } }); }]) {
    const f = setup();
    change(f);
    const result = f.ask();
    assert.deepEqual(result.cards, []);
    assert.match(result.text, /无法核对日历/);
    assert.doesNotMatch(result.text, /secret/);
  }
});

test('freshness ends by the earliest of 5m, first gap, midnight, reminder or source expiry', () => {
  const f = setup();
  f.now = at(10, 8, 59);
  assert.equal(f.ask('今天有什么安排？').cards[0].timeline.expires, at(10, 9));
  f.calendar.at = f.now - 86400000 + 200;
  assert.equal(f.ask().cards[0].timeline.expires, f.now + 200);
  f.calendar.at = f.now;
  f.tasks = [entry(1, at(10, 8, 55), { expires_at: f.now + 100 })];
  assert.equal(f.ask('今天有哪些日程').cards[0].timeline.expires, f.now + 100);
  f.now = at(10, 23, 59);
  assert.equal(f.ask().cards[0].timeline.expires, at(11));
});

function paired(f) {
  const room = createWorkspaceDialog({
    owner: () => 'owner:10001', target: () => 'private:10001', allowed: () => f.allowed,
    now: () => f.now, calendar: () => f.calendar, mine: () => true, tasks: { list: () => f.tasks },
    formatTime: () => '2026-12-10 08:00', parseTime: () => null,
  });
  const call = (body, peer = 'desk') => room.execute(peer, body, f.now + 8000, () => true, f.now);
  const p = call({ op: 'dialogConnect' });
  room.consent('授权对话 ' + p.code, f.now).committed();
  let n = 0;
  const send = text => call({ op: 'dialogSend', text, model: true, turn: (++n).toString(16).padStart(32, '0') });
  return { send, call, room };
}

test('paired owner sees only own schedule and no agenda enters inference, sharing, QQ handoff or resumed context', () => {
  const f = setup();
  f.tasks = [entry(1, at(11, 10)), entry(2, at(11, 11), { owner: 'owner:10002' }),
    entry(3, at(11, 11), { target_session: 'group:10001' })];
  const { send, call, room } = paired(f);
  const result = send(prompt);
  assert.equal(result.inference, undefined);
  const lines = result.dialog.messages;
  assert.ok(lines.every(line => !line.shareId));
  const { text, cards } = lines.at(-1);
  assert.deepEqual(cards[0].timeline.rows.map(row => row.id), [id(1)]);
  assert.doesNotMatch(JSON.stringify(lines), /secret-|owner:|private:/);
  for (const sample of [text, cards[0].title, cards[0].detail, '今天 · 日历 1 项，计划提醒 1 项。', '忙碌时段 09:00–10:00']) {
    assert.equal(shareableDialogText(sample), false);
    assert.equal(room.consent('接续对话 ' + sample, f.now).committed, undefined);
    const paste = send('请分析 ' + sample);
    assert.equal(paste.inference, undefined);
    assert.match(paste.dialog.messages.at(-1).text, /不会转交给模型/);
  }
  assert.equal(room.consent('接续对话 ' + prompt, f.now).committed, undefined);
  assert.deepEqual(call({ op: 'dialogRead' }, 'other'), { state: 'denied' });
  f.now += 300001;
  const old = call({ op: 'dialogRead' }).dialog.messages.find(m => m.cards[0]?.timeline);
  assert.ok(old.cards[0].timeline.expires < f.now);
  assert.equal(old.cards[0].slot, undefined);
  assert.deepEqual(send('明天有什么电影？').inference.history, []);
  f.allowed = false;
  assert.deepEqual(call({ op: 'dialogRead' }), { state: 'denied' });
});

test('draft normalization is limited to exact read-only lookups, including repeated punctuation', () => {
  const f = setup();
  const { send, call, room } = paired(f);
  for (const question of [...dayQueries, ...briefQueries]) {
    const reply = send(question);
    assert.equal(reply.inference, undefined);
    const assistant = reply.dialog.messages.at(-1);
    assert.equal(reply.dialog.messages.at(-2).text, question);
    assert.equal(shareableDialogText(question), false);
    assert.equal(room.consent('接续对话 ' + question, f.now).committed, undefined);
    if (dayQueries.includes(question)) {
      assert.equal(assistant.cards[0].timeline.day, '明天');
      assert.deepEqual(f.ask(question), f.ask(prompt));
    } else assert.match(assistant.text, /^今日简报 · /);
  }
  for (const command of ['撤 销对话！！', '授 权对话 123456abcdef？！', '删除委托？', '明天 8 点提醒我写信！',
    '今 天有哪些事要处理？帮我安排！', '帮我看看 明天有什么安排？！发到群里', '明天有什么安排。取消委托']) {
    assert.equal(dayLookupText(command), '');
    assert.equal(f.ask(command), null);
  }
  room.consent('撤 销对话！！', f.now);
  assert.equal(call({ op: 'dialogRead' }).state, 'ready');
  const ordinary = '明天 有什么电影？！';
  const next = send(ordinary);
  assert.equal(next.inference.text, ordinary);
  assert.deepEqual(next.inference.history, []);
});

test('natural brief stays local and anonymous when there is no calendar', () => {
  const f = setup();
  f.calendar = null;
  const { send } = paired(f);
  for (const q of ['今天有哪些事要处理', '我今天有什么要处理的']) {
    const result = send(q);
    assert.equal(result.inference, undefined);
    assert.match(result.dialog.messages.at(-1).text, /今日简报/);
  }
  const noFeed = send(prompt);
  assert.equal(noFeed.inference, undefined);
  assert.deepEqual(noFeed.dialog.messages.at(-1).cards, []);
});

test('six full timeline replies fit the encrypted RPC envelope and remain pure data', t => {
  const f = setup();
  f.tasks = Array.from({ length: 24 }, (_, i) => entry(i, at(11, 1, i)));
  f.calendar.intervals = [event(at(10, 23), at(11, 3))];
  const { send } = paired(f);
  let reply;
  for (let i = 0; i < 6; i++) reply = send(prompt);
  assert.equal(reply.dialog.messages.length, 12);
  assert.ok(reply.dialog.messages.every((line, i) => !(i % 2) ||
    line.cards[0].timeline.rows.length === 8 && line.cards[0].timeline.gaps.length === 3));
  const a = createIdentity(), b = createIdentity();
  const packet = a.seal(b.publicKey, { nonce: 'a'.repeat(32), at: f.now, reply });
  const size = Buffer.byteLength(JSON.stringify(packet));
  t.diagnostic('encrypted timeline reply: ' + size + ' bytes');
  assert.ok(size < 65536, 'encrypted response is ' + size + ' bytes');
  assert.deepEqual(b.open(packet).reply, reply);
});

test('QQ aliases stay inside the existing owner-only agenda path and expire with the source', async t => {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = setup();
  f.calendar.intervals = [event(at(11, 9), at(11, 11))];
  f.calendar.at = f.now - 86400000 + 900;
  const now = () => f.now, jobs = new JobQueue({ db, now }), seen = [];
  let serial = 0;
  const outbox = new Outbox({ db, now, isReady: () => true, async deliver(payload, item) {
    guardDelegationDelivery(service, item);
    seen.push(item);
    return { message_id: ++serial };
  } });
  const service = bindOwnerCommitments({ db, jobs, outbox, now, available: () => true, calendar: () => f.calendar,
    quietHours: { enabled: false }, quietDelay: () => 0, cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } } });
  const ask = (text, user = '10001', kind = 'private') => service.handle({
    kind, key: kind + ':' + user, messageId: String(++serial), event: { message_type: kind, user_id: user,
      time: Math.floor(f.now / 1000), message: [{ type: 'text', data: { text } }] },
  });
  assert.equal(await ask(prompt, '10002'), false);
  assert.equal(await ask(prompt, '10001', 'group'), false);
  assert.equal(seen.length, 0);
  assert.equal(await ask(prompt), true);
  const natural = seen[0];
  assert.equal(natural.payload.agenda, f.calendar.revision);
  assert.equal(natural.payload.validUntil, f.now + 900);
  assert.doesNotMatch(natural.payload.text, /secret-|owner:|private:/);
  assert.match(natural.payload.text, /忙碌时段 09:00–11:00/);
  assert.equal(await ask('明天日程'), true);
  assert.equal(seen[1].payload.text, natural.payload.text);
  f.calendar.revision = 'next';
  assert.throws(() => guardDelegationDelivery(service, natural));
  f.calendar.revision = natural.payload.agenda;
  f.now += 900;
  assert.throws(() => guardDelegationDelivery(service, natural));
  await ask(prompt);
  assert.match(seen.at(-1).payload.text, /没有可核对的日历快照/);
  f.calendar.at = f.now;
  delete f.calendar.coverage;
  await ask(prompt);
  assert.match(seen.at(-1).payload.text, /日历未覆盖全天/);
  for (const question of [...dayQueries, ...briefQueries]) {
    const count = seen.length;
    assert.equal(await ask(question, '10002'), false);
    assert.equal(await ask(question, '10001', 'group'), false);
    assert.equal(seen.length, count);
    assert.equal(await ask(question), true);
    assert.equal(seen.length, count + 1);
    const { payload } = seen.at(-1);
    if (dayQueries.includes(question)) {
      assert.equal(payload.agenda, f.calendar.revision);
      assert.match(payload.text, /明天 · 日历 1 项/);
    } else assert.match(payload.text, /^今日简报 · /);
  }
  assert.equal(await ask('帮我看看 明天有什么安排？！发给同事'), false);
  assert.equal(service.tasks.list().length, 0);
});
