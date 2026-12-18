import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { parseDelegationTime } from '../runtime/kernel/owner-commitments.js';
import { createDialogActions } from '../runtime/kernel/workspace-dialog-actions.js';

const at = (day, hour, minute = 0) => new Date(2026, 11, 16 + day, hour, minute).getTime();
const ask = '明天 10:00 提醒我整理材料';
const pad = n => String(n).padStart(2, '0');
function formatTime(value) {
  const d = new Date(value);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function valid(result) {
  assert.deepEqual(Object.keys(result).sort(), ['cards', 'text']);
  assert.ok(typeof result.text === 'string' && result.text.trim() && result.text.length <= 500);
  assert.ok(Array.isArray(result.cards) && result.cards.length <= 3);
  for (const c of result.cards) {
    assert.ok(['task', 'reminder', 'calendar'].includes(c.kind));
    assert.ok(typeof c.title === 'string' && c.title.trim() && c.title.length <= 100);
    assert.ok(typeof c.detail === 'string' && c.detail.trim() && c.detail.length <= 300);
    if (c.id) assert.match(c.id, /^c_[a-f0-9]{16}$/);
    if (c.ticket) {
      assert.equal(c.kind, 'reminder');
      assert.match(c.ticket, /^[a-f0-9]{32}$/);
      assert.ok(Number.isSafeInteger(c.expires));
    } else assert.ok(!Object.hasOwn(c, 'expires'));
    assert.ok(Object.keys(c).every(k => ['kind', 'title', 'detail', 'id', 'ticket', 'expires'].includes(k)));
  }
  return result;
}

function fixture(t, quietHours = { enabled: false }) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, owner: 'owner:10001', target: 'private:10001', time: at(0, 8), allowed: true,
    sent: 0, invalidations: 0, reads: 0, calendar: { revision: 'test-revision', at: at(0, 7, 50),
      coverage: { from: at(0, 0), until: at(2, 0) }, intervals: [
        { start: at(1, 9), end: at(1, 10), title: '不应显示的会议', url: 'https://example.invalid' },
      ] } };
  const now = () => f.time;
  const jobs = new JobQueue({ db, now });
  let command = false, sequence = 0;
  const runCommand = fn => {
    command = true;
    try { return fn(); } finally { command = false; }
  };
  const tasks = new CommitmentService({ db, jobs, now, quietHours, transaction: fn => command ? fn() : db.transaction(fn),
    notify() { f.sent++; throw new Error('unexpected delivery'); } });
  f.tasks = tasks;
  f.options = {
    tasks, db, runCommand, now, formatTime, parseTime: parseDelegationTime,
    owner: () => f.owner, target: () => f.target, allowed: () => f.allowed,
    mine: task => task?.owner === f.owner && task.target_session === f.target,
    invalidate: () => { f.invalidations++; },
    calendar() { f.reads++; return f.calendar; },
  };
  f.connect = () => createDialogActions(f.options);
  f.actions = f.connect();
  f.turn = () => (++sequence).toString(16).padStart(32, '0');
  f.ask = (text, turn = f.turn()) => valid(f.actions.ask(text, turn));
  f.decide = (ticket, yes = true) => valid(f.actions.decide(ticket, yes));
  f.preview = (text = ask, turn) => {
    const result = f.ask(text, turn);
    assert.equal(result.cards[0]?.kind, 'reminder', result.text);
    return result.cards[0];
  };
  // Seed an existing private task through the shared service, not a QQ event.
  f.seed = (goal, when = at(0, 12), opts = {}) => tasks.create({
    owner: f.owner, target_session: f.target, goal, next_check_at: when, source_event_id: f.turn(),
    authorization: { explicit: true, source: 'qq_owner_private', granted_by: 'user', scope: 'this_item' }, ...opts,
  }).commitment;
  t.after(() => assert.equal(f.sent, 0));
  return f;
}

test('dialog actions: a DSH turn sees existing private tasks by exact id, today and stable card order', t => {
  const f = fixture(t);
  assert.equal(f.actions.ask('你好，今天想聊聊论文', f.turn()), null);
  assert.equal(f.actions.ask('提醒是什么？', f.turn()), null);
  assert.equal(f.ask('我的委托').cards.length, 0);
  const foreign = f.seed('别人的事项', at(0, 9), { owner: 'owner:10002', target_session: 'private:10002' });
  f.seed('错误目标', at(0, 9), { target_session: 'private:10002' });
  const own = f.seed('核对数据', at(0, 10));
  for (let i = 1; i <= 3; i++) { f.time++; f.seed('草稿 ' + i, at(1, 10 + i)); }
  const list = f.ask('我的委托');
  assert.equal(list.cards.length, 3);
  assert.equal(list.cards[0].title, '草稿 3');
  assert.doesNotMatch(JSON.stringify(list), /别人的事项|错误目标|qq_owner_private|owner:|private:/);
  assert.equal(f.ask('第二项是什么').cards[0].id, list.cards[1].id);
  assert.equal(f.ask('查看第三项').cards[0].id, list.cards[2].id);
  assert.equal(f.ask('查询委托 ' + own.id).cards[0].title, '核对数据');
  assert.equal(f.ask('查询委托 ' + foreign.id).cards.length, 0);
  assert.deepEqual(f.ask('今日待办').cards.map(c => c.id), [own.id]);
  assert.equal(f.reads, 0);
});

test('dialog actions: stale ordinals never refer to a different, expired or updated task', t => {
  const f = fixture(t);
  f.seed('第一个');
  f.time++;
  const b = f.seed('第二个');
  assert.equal(f.ask('第二项是什么').cards.length, 0);
  f.ask('我的委托');
  f.tasks.cancel(b.id);
  assert.equal(f.ask('查看第一项').cards.length, 0);
  f.ask('我的委托');
  f.time += 300000;
  assert.equal(f.ask('第二项是什么').cards.length, 0);
  f.ask('我的委托');
  f.actions.ask('我们聊点别的', f.turn());
  assert.equal(f.ask('第二项是什么').cards.length, 0);
  f.ask('我的委托');
  assert.equal(valid(f.connect().ask('第二项是什么', f.turn())).cards.length, 0);
  f.owner = 'owner:10002';
  f.target = 'private:10002';
  assert.equal(f.ask('我的委托').cards.length, 0);
});

test('dialog actions: tomorrow uses the same delegated busy snapshot and advises without booking', t => {
  const f = fixture(t);
  const todo = f.seed('整理旧稿', at(0, 7));
  f.seed('冲突事项不应显示', at(1, 9, 20));
  const before = f.tasks.list();
  const advice = f.ask('明日安排');
  assert.match(advice.text, /2026-12-17.*09:20.*未预约、未改期/);
  assert.equal(advice.cards[0].kind, 'calendar');
  assert.equal(advice.cards[0].id, todo.id);
  assert.match(advice.cards[0].detail, /10:00–10:30/);
  assert.doesNotMatch(JSON.stringify(advice), /冲突事项|不应显示|example|test-revision/);
  assert.equal(f.ask('第一项是什么').cards[0].id, todo.id);
  f.calendar.revision = 'replacement';
  assert.equal(f.ask('第一项是什么').cards.length, 0);
  f.calendar = null;
  const noCalendar = f.ask('帮我安排明天的待办');
  assert.match(noCalendar.text, /只列待办/);
  assert.equal(noCalendar.cards[0].title, '整理旧稿');
  assert.deepEqual(f.tasks.list(), before);
});

test('dialog actions: preview has no effects and explicit confirmation creates one shared task without dispatch', t => {
  const f = fixture(t);
  const turn = f.turn(), card = f.preview(ask, turn);
  assert.match(card.detail, /2026-12-17 10:00.*QQ 私聊/);
  assert.equal(card.expires, f.time + 120000);
  assert.deepEqual(f.preview(ask, turn), card);
  assert.equal(f.tasks.list().length, 0);
  assert.equal(f.decide('f'.repeat(32)).cards.length, 0);
  assert.equal(f.decide(card.ticket, 'true').cards.length, 0);
  const saved = f.decide(card.ticket);
  assert.equal(saved.cards[0].kind, 'task');
  const task = f.tasks.get(saved.cards[0].id);
  assert.equal(task.owner, f.owner);
  assert.equal(task.target_session, f.target);
  assert.equal(task.goal, '整理材料');
  assert.equal(task.requested_next_check_at, at(1, 10));
  assert.equal(task.next_check_at, at(1, 10));
  assert.equal(task.authorization.source, 'workspace_dialog_confirmed');
  assert.equal(task.authorization.granted_by, 'user');
  assert.equal(task.authorization.explicit, true);
  assert.equal(task.recurrence, null);
  assert.equal(f.invalidations, 1);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM outbox').n, 0);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM events').n, 0);
  assert.ok(!JSON.stringify(task).includes(card.ticket));
  assert.equal(f.decide(card.ticket).cards.length, 0);
  assert.equal(f.ask(ask, turn).cards.length, 0);
  assert.equal(f.ask(ask).cards[0].id, task.id);
  assert.equal(f.ask('查询委托 ' + task.id).cards[0].id, task.id);
  assert.equal(f.tasks.list().length, 1);
});

test('dialog actions: reject cancellation, replacement, expiry, cross-page decisions and revoked access', t => {
  for (const mode of ['cancel', 'replace', 'other', 'chat', 'text', 'expire', 'clock', 'owner', 'target', 'revoked', 'due']) {
    const f = fixture(t);
    const card = f.preview(mode === 'due' ? '1分钟后提醒我读书' : ask);
    if (mode === 'cancel') f.decide(card.ticket, false);
    if (mode === 'replace') f.preview('提醒我 明天 12:00 整理其他材料');
    if (mode === 'other') {
      const other = f.connect();
      assert.equal(valid(other.decide(card.ticket, true)).cards.length, 0);
      f.actions = other;
    }
    if (mode === 'chat') f.actions.ask('我们聊聊', f.turn());
    if (mode === 'text') f.ask('确认提醒');
    if (mode === 'expire') f.time = card.expires;
    if (mode === 'clock') f.time--;
    if (mode === 'owner') f.owner = 'owner:10002';
    if (mode === 'target') f.target = 'private:10002';
    if (mode === 'revoked') f.allowed = false;
    if (mode === 'due') f.time += 60000;
    assert.equal(f.decide(card.ticket).cards.length, 0, mode);
    assert.equal(f.tasks.list().length, 0, mode);
  }
});

test('dialog actions: reject ambiguous, malformed, repeated and out-of-range requests before a ticket exists', t => {
  const f = fixture(t);
  for (const text of ['每天 10:00 提醒我喝水', '提醒我做事', '明天 24:00 提醒我整理', '今天 07:59 提醒我起床',
    '明天 10:00 提醒我整理材料，后天 10:00 提醒我备份', '明天 10:00 提醒我每天喝水',
    '明天 10:00 提醒我', '委托 明天 10:00 第一行\n隐形第二行', '明天 10:00 提醒我[CQ:at,qq=all]',
    '明天 10:00 提醒我' + '甲'.repeat(201), '委托 2027-02-29 09:00 无效日期']) {
    assert.equal(f.ask(text).cards.length, 0, text);
  }
  assert.equal(f.ask(ask, 'turn-id').cards.length, 0);
  assert.equal(f.preview('委托 后天 18:00 整理材料').title, '整理材料');
  assert.equal(f.preview('30分钟后提醒我开会').title, '开会');
  assert.equal(f.preview('明天上午10点提醒我读书').title, '读书');
  assert.equal(f.preview('明天 10:00 提醒我' + '甲'.repeat(200)).title.length, 100);
  assert.equal(f.tasks.list().length, 0);
});

test('dialog actions: quiet hours require the same effective time at preview and commit', t => {
  const quiet = { enabled: true, start: '22:00', end: '07:00' };
  const f = fixture(t, quiet);
  const first = f.preview('今天 23:30 提醒我收工');
  assert.match(first.detail, /2026-12-16 23:30.*静默.*2026-12-17 07:00/);
  f.tasks.quiet.end = '07:30';
  assert.equal(f.decide(first.ticket).cards.length, 0);
  assert.equal(f.tasks.list().length, 0);
  const next = f.preview('今天 23:30 提醒我收工');
  assert.match(next.detail, /07:30/);
  const item = f.tasks.get(f.decide(next.ticket).cards[0].id);
  assert.equal(item.requested_next_check_at, at(0, 23, 30));
  assert.equal(item.next_check_at, at(1, 7, 30));
});

test('dialog actions: the local time shown in a preview cannot drift before confirmation', t => {
  const f = fixture(t);
  let offset = 0;
  f.options.formatTime = value => formatTime(value + offset);
  f.actions = f.connect();
  const first = f.preview();
  offset = 3600000;
  assert.equal(f.decide(first.ticket).cards.length, 0);
  assert.equal(f.tasks.list().length, 0);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM jobs').n, 0);
});

test('dialog actions: a new QQ task between preview and commit prevents a duplicate by contents', t => {
  const f = fixture(t);
  const first = f.preview();
  const old = f.seed('整理材料', at(1, 10));
  const answer = f.decide(first.ticket);
  assert.equal(answer.cards[0].id, old.id);
  assert.equal(f.tasks.list().length, 1);
});

test('dialog actions: lost authorization or altered schedule inside the transaction rolls the entire creation back', t => {
  for (const change of ['before', 'after', 'schedule', 'time']) {
    const f = fixture(t);
    const card = f.preview();
    const execute = f.db.transaction.bind(f.db);
    f.db.transaction = fn => execute(() => {
      if (change === 'before') f.allowed = false;
      return fn();
    });
    const create = f.tasks.create.bind(f.tasks);
    f.tasks.create = input => {
      const result = create(change === 'schedule' ? { ...input, next_check_at: input.next_check_at + 60000 } : input);
      if (change === 'after') f.allowed = false;
      if (change === 'time') f.time = card.expires;
      return result;
    };
    assert.equal(f.decide(card.ticket).cards.length, 0);
    assert.equal(f.tasks.list().length, 0, change);
    assert.equal(f.db.get('SELECT COUNT(*) AS n FROM jobs').n, 0);
    f.allowed = true;
    assert.equal(f.decide(card.ticket).cards.length, 0);
  }
});
