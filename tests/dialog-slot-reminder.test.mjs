import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { parseDelegationTime } from '../runtime/kernel/owner-commitments.js';
import { createDialogActions } from '../runtime/kernel/workspace-dialog-actions.js';

const at = (days, hour, minute = 0) => new Date(2026, 11, 16 + days, hour, minute).getTime();
const query = '帮我找明天 30 分钟空档';
const goal = '整理材料';
const pad = n => String(n).padStart(2, '0');
function formatTime(value) {
  const d = new Date(value);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const f = { db, owner: 'owner:10001', target: 'private:10001', time: at(0, 8), allowed: true, reads: 0,
    calendar: { revision: 'private-source', at: at(0, 7, 50), coverage: { from: at(0, 0), until: at(2, 0) },
      intervals: [{ start: at(1, 9), end: at(1, 10), title: '机密会议' }] } };
  const now = () => f.time;
  let sequence = 0, command = false;
  const tasks = f.tasks = new CommitmentService({
    db, jobs: new JobQueue({ db, now }), now, quietHours: { enabled: false },
    transaction: fn => command ? fn() : db.transaction(fn),
    notify() { assert.fail('no dispatch'); },
  });
  f.connect = () => createDialogActions({
    tasks, db, now, formatTime, parseTime: parseDelegationTime,
    owner: () => f.owner, target: () => f.target, allowed: () => f.allowed,
    mine: c => c?.owner === f.owner && c.target_session === f.target,
    invalidate() {},
    calendar() { f.reads++; f.onRead?.(); return f.calendar; },
    runCommand(fn) {
      command = true;
      try { return fn(); } finally { command = false; }
    },
  });
  f.actions = f.connect();
  f.turn = () => (++sequence).toString(16).padStart(32, '0');
  f.ask = text => f.actions.ask(text, f.turn());
  f.slots = (text = query) => {
    const result = f.ask(text);
    assert.ok(result?.cards.length && result.cards.length <= 3, result?.text);
    assert.doesNotMatch(JSON.stringify(result), /机密会议|private-source|owner:|private:/);
    for (const card of result.cards) {
      assert.equal(card.kind, 'calendar');
      assert.match(card.slot, /^[a-f0-9]{32}$/);
      assert.ok(card.expires > now() && card.expires <= now() + 300000);
      assert.equal(card.ticket, undefined);
    }
    return result.cards;
  };
  f.pick = (slot, text = goal, turn = f.turn()) => f.actions.prepareSlot(slot, text, turn);
  f.preview = (slot = f.slots()[0].slot) => {
    const result = f.pick(slot);
    const card = result.cards[0];
    assert.equal(card?.kind, 'reminder', result.text);
    assert.match(card.ticket, /^[a-f0-9]{32}$/);
    assert.equal(card.slot, undefined);
    return card;
  };
  f.decide = (card, accept = true) => f.actions.decide(card.ticket, accept);
  f.seed = (time, text = '原提醒') => tasks.create({
    owner: f.owner, target_session: f.target, goal: text, next_check_at: time, source_event_id: f.turn(),
    authorization: { explicit: true, source: 'qq_owner_private', scope: 'this_item', granted_by: 'user' },
  }).commitment;
  t.after(() => {
    try {
      assert.equal(db.get('SELECT COUNT(*) AS n FROM outbox').n, 0);
      assert.equal(db.get('SELECT COUNT(*) AS n FROM events').n, 0);
    } finally { db.close(); }
  });
  return f;
}

test('dialog slot: one explicit start reminder, no booking, no automatic writes and no QQ ingress or dispatch', t => {
  const f = fixture(t);
  const [first] = f.slots();
  assert.match(first.title, /2026-12-17.*10:00–10:30/);
  const initial = structuredClone(f.calendar);
  const card = f.preview(first.slot);
  assert.match(card.detail, /2026-12-17 10:00.*空档开始.*QQ.*不预约/);
  assert.equal(card.expires, f.time + 120000);
  assert.equal(f.tasks.list().length, 0);
  const result = f.decide(card);
  assert.match(result.text, /已创建.*起点.*未预约/);
  const saved = f.tasks.get(result.cards[0].id);
  assert.equal(saved.next_check_at, at(1, 10));
  assert.equal(saved.requested_next_check_at, at(1, 10));
  assert.equal(saved.goal, goal);
  assert.equal(saved.owner, f.owner);
  assert.equal(saved.target_session, f.target);
  assert.equal(saved.authorization.source, 'workspace_dialog_confirmed');
  assert.equal(saved.recurrence, null);
  assert.deepEqual(initial, f.calendar);
  assert.ok(!JSON.stringify(saved).includes(first.slot) && !JSON.stringify(saved).includes(card.ticket));
  assert.equal(f.decide(card).cards.length, 0);
  assert.equal(f.pick(first.slot).cards.length, 0);
  assert.equal(f.ask('查询委托 ' + saved.id).cards[0].title, goal);
  assert.equal(f.tasks.list().length, 1);
  assert.ok(!f.slots().some(c => c.title.includes('10:00–')));
});

test('dialog slot: schedule and slot prompts stay local, typed positions cannot choose a slot', t => {
  const f = fixture(t);
  assert.equal(f.ask('今天我想聊聊电影'), null);
  assert.equal(f.reads, 0);
  f.seed(at(1, 9, 30));
  const view = f.ask('明天日程');
  assert.match(view.text, /提醒时间重叠 1 项/);
  assert.doesNotMatch(JSON.stringify(view), /原提醒|机密会议|private-source|c_[a-f0-9]{16}/);
  assert.equal(view.cards[0].slot, undefined);
  assert.match(f.ask('帮我找后天 30 分钟空档').text, /今天或明天/);
  assert.equal(f.slots('今天有一小时空闲时间吗？')[0].title.includes('09:00–10:00'), true);
  for (const text of ['第一个空档提醒我整理材料', '请在第二个空档提醒我开会', '第 ３ 段空档', '用第一个提醒我读书']) {
    const [card] = f.slots();
    const result = f.ask(text);
    assert.match(result.text, /卡片/);
    assert.equal(result.cards.length, 0);
    assert.equal(f.pick(card.slot).cards.length, 0);
  }
  f.calendar = null;
  assert.equal(f.ask(query).cards.length, 0);
  assert.equal(f.ask('今天日程').cards.length, 0);
  assert.equal(f.tasks.list().length, 1);
});

test('dialog slot: selection is single-use, bound to a dialog, a current batch and a plain single goal', t => {
  const f = fixture(t);
  const [a, b] = f.slots();
  assert.equal(f.connect().prepareSlot(a.slot, goal, f.turn()).cards.length, 0);
  assert.equal(f.pick('a'.repeat(32)).cards.length, 0);
  assert.equal(f.pick(a.slot).cards.length, 0);
  assert.equal(f.pick(b.slot).cards.length, 0);
  for (const text of [' ', '甲'.repeat(201), '重复\n换行', '暗\u200b号', '[CQ:at,qq=all]', '每天喝水', '确认委托 123456']) {
    const [first] = f.slots();
    assert.equal(f.pick(first.slot, text).cards.length, 0);
    assert.equal(f.pick(first.slot).cards.length, 0);
  }
  for (const text of ['随便聊聊', '今天日程', '我的委托', query]) {
    const [first] = f.slots();
    f.ask(text);
    assert.equal(f.pick(first.slot).cards.length, 0);
  }
  const [first, second] = f.slots();
  const ticket = f.preview(first.slot);
  assert.equal(f.pick(second.slot).cards.length, 0);
  assert.equal(f.decide(ticket).cards.length, 0);
  assert.equal(f.tasks.list().length, 0);
});

test('dialog slot: refuse old candidates or a modified source before selection and before preview', t => {
  for (const mode of ['replaced', 'batch', 'clock', 'expired', 'owner', 'permission', 'preview']) {
    const f = fixture(t);
    const [card] = f.slots();
    if (mode === 'replaced') f.calendar.revision = 'another';
    if (mode === 'batch') f.calendar.intervals.push({ start: at(1, 10), end: at(1, 10, 5) });
    if (mode === 'clock') f.time--;
    if (mode === 'expired') f.time = card.expires;
    if (mode === 'owner') f.owner = 'owner:10002';
    if (mode === 'permission') f.allowed = false;
    if (mode === 'preview') f.onRead = () => { if (f.reads === 3) f.calendar = null; };
    assert.equal(f.pick(card.slot).cards.length, 0, mode);
    assert.equal(f.tasks.list().length, 0);
  }
});

test('dialog slot: confirmation expires before the first suggested start and respects the original slot deadline', t => {
  const f = fixture(t);
  f.time = at(0, 8, 59);
  const [first, second] = f.slots('今天30分钟空档');
  const card = f.preview(second.slot);
  assert.equal(first.expires, at(0, 9));
  assert.equal(card.expires, first.expires);
  f.time = card.expires;
  assert.equal(f.decide(card).cards.length, 0);
  assert.equal(f.tasks.list().length, 0);
});

test('dialog slot: quiet hours refuse the preview or confirmation without shifting the chosen time', t => {
  const f = fixture(t);
  const quiet = () => { f.tasks.quiet = { enabled: true, start: '09:30', end: '11:00' }; };
  const [first] = f.slots();
  quiet();
  assert.match(f.pick(first.slot).text, /静默时段.*未改期/);
  f.tasks.quiet.enabled = false;
  const preview = f.preview();
  quiet();
  assert.match(f.decide(preview).text, /静默时段/);
  assert.equal(f.tasks.list().length, 0);
  assert.match(f.ask('明天 10:00 提醒我读书').cards[0].detail, /静默.*11:00/);
});

test('dialog slot: cancellation, revoked access, altered schedule, conflicts or a concurrent reminder cancel the write', t => {
  for (const mode of ['cancel', 'revoked', 'source', 'overlap', 'newReminder', 'cleared', 'replaced', 'expired']) {
    const f = fixture(t);
    const card = f.preview();
    if (mode === 'revoked') f.allowed = false;
    if (mode === 'source') f.calendar.revision = 'changed';
    if (mode === 'overlap') f.calendar.intervals.push({ start: at(1, 10, 15), end: at(1, 11) });
    if (mode === 'newReminder') f.seed(at(1, 10, 29));
    if (mode === 'cleared') f.ask('说说最近的事');
    if (mode === 'replaced') f.slots();
    if (mode === 'expired') f.time += 120000;
    const before = f.tasks.list();
    assert.equal(f.decide(card, mode !== 'cancel').cards.length, 0, mode);
    assert.equal(f.decide(card).cards.length, 0);
    assert.deepEqual(f.tasks.list(), before);
  }
});

test('dialog slot: recheck after the database lock, roll back when access is lost during creation', t => {
  for (const mode of ['changed', 'quiet', 'revoked', 'after', 'clock']) {
    const f = fixture(t);
    const preview = f.preview();
    const transaction = f.db.transaction.bind(f.db);
    f.db.transaction = fn => transaction(() => {
      if (mode === 'changed') f.calendar.revision = 'updated-under-lock';
      if (mode === 'quiet') f.tasks.quiet = { enabled: true, start: '09:30', end: '11:00' };
      if (mode === 'revoked') f.allowed = false;
      return fn();
    });
    const create = f.tasks.create.bind(f.tasks);
    let inserts = 0;
    f.tasks.create = data => {
      inserts++;
      const result = create(data);
      if (mode === 'after') f.allowed = false;
      if (mode === 'clock') f.time = preview.expires;
      return result;
    };
    assert.equal(f.decide(preview).cards.length, 0, mode);
    assert.equal(f.tasks.list().length, 0);
    assert.equal(inserts, Number(mode === 'after' || mode === 'clock'));
    assert.equal(f.db.get('SELECT COUNT(*) AS n FROM jobs').n, 0);
  }
});
