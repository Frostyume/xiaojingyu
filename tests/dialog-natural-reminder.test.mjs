import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { bindOwnerCommitments, parseDelegationTime } from '../runtime/kernel/owner-commitments.js';
import { createDialogActions } from '../runtime/kernel/workspace-dialog-actions.js';

import { createWorkspaceDialog, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';
import { createOwnerDialog } from '../runtime/kernel/owner-dialog.js';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';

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
    if (Object.hasOwn(c, 'action')) {
      assert.ok(['reschedule', 'cancel'].includes(c.action));
      assert.deepEqual(Object.keys(c).sort(), ['action', 'detail', 'expires', 'kind', 'ticket', 'title']);
      assert.equal(c.kind, 'reminder');
    } else assert.ok(Object.keys(c).every(k => ['kind', 'title', 'detail', 'id', 'ticket', 'expires'].includes(k)));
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
  t.after(() => assert.equal(f.sent, 0));
  return f;
}

test('natural reminders: both word orders, local Chinese clocks, aliases and exact half-hour offset', t => {
  for (const [text, title, due] of [
    ['帮我明天下午三点提醒我带书', '带书', at(1, 15)],
    ['麻烦你明天下午三点提醒我带书', '带书', at(1, 15)],
    ['提醒我明天下午三点开会', '开会', at(1, 15)],
    ['提醒我明天下午三点整理材料', '整理材料', at(1, 15)],
    ['明天上午9点15提醒我到楼下拿快递', '到楼下拿快递', at(1, 9, 15)],
    ['明早九点提醒我读书', '读书', at(1, 9)],
    ['半小时后提醒我休息', '休息', at(0, 8, 30)],
    ['提醒我半个小时后喝水', '喝水', at(0, 8, 30)],
    ['请帮我在明晚八点半，提醒我给家人打电话', '给家人打电话', at(1, 20, 30)],
    ['明天上午十点零五分提醒我核对文件', '核对文件', at(1, 10, 5)],
    ['后天下午两点四十五分提醒我看书', '看书', at(2, 14, 45)],
    ['请提醒我在今天中午十二点吃饭', '吃饭', at(0, 12)],
    ['一个小时后提醒我准备发言', '准备发言', at(0, 9)],
    ['提醒我十五分钟后写总结', '写总结', at(0, 8, 15)],
    ['明天 18:30 提醒我交材料', '交材料', at(1, 18, 30)],
    ['委托 明天 09:15 交发票', '交发票', at(1, 9, 15)],
  ]) {
    const f = fixture(t);
    const card = f.preview(text);
    assert.equal(card.title, title);
    assert.ok(card.detail.includes(formatTime(due)));
    assert.match(card.detail, /QQ 私聊提醒一次/);
    assert.equal(f.tasks.list().length, 0);
    const saved = f.decide(card.ticket).cards[0];
    assert.equal(f.tasks.get(saved.id).next_check_at, due);
    assert.equal(f.tasks.get(saved.id).goal, title);
    assert.equal(f.tasks.get(saved.id).authorization.source, 'workspace_dialog_confirmed');
    assert.equal(f.tasks.list().length, 1);
  }
});

test('natural reminders: incomplete or conflicting times stay local without creating a preview', t => {
  const f = fixture(t);
  for (const input of ['帮我明天下午提醒我带书', '明天三点提醒我带书', '提醒我明天早上走走', '明早十二点提醒我带书',
    '明天下午十五点提醒我开会', '今天晚上十二点提醒我关灯', '明天上午三点六十分提醒我出发', '明天上午一二点提醒我吃饭',
    '明天下午三点或四点提醒我带书', '提醒我明天下午三点半左右开会', '提醒我明天下午三点到五点开会',
    '提醒我明天下午三点前带书', '提醒我明天下午三点后开会', '帮我大概明天下午提醒我带书',
    '请尽快提醒我取书', '麻烦你有空提醒我读书', '明天上午十点零十分提醒我整理材料',
    '半小时后提醒我读书，明早九点再听课', '提醒我明天下午三点开会，四点送资料', '明早九点提醒我每天写总结',
    '每天早上九点提醒我浇水', '一会儿提醒我散步', '半小时后提醒我', '提醒我三点带书', '三点提醒我起床',
    '明早\u200b九点提醒我读书', '明早九点提醒我\n读书', '半小时后提醒我[CQ:at,qq=all]',
    '提醒我明天 10:001 出门', '提醒我2027-02-29 10:00 出门', '半小时后提醒我' + '甲'.repeat(201)]) {
    const result = f.ask(input);
    assert.equal(result.cards.length, 0, input);
    assert.match(result.text, /时间|事项/);
  }
  assert.match(f.ask('今早七点提醒我读书').text, /已经过去/);
  assert.equal(f.actions.ask('谢谢你提醒我', f.turn()), null);
  assert.equal(f.actions.ask('如何设置一个好用的提醒？', f.turn()), null);
  assert.equal(f.tasks.list().length, 0);
});

test('natural reminders: message and goal limits reject the whole request, retaining full valid text', t => {
  const f = fixture(t);
  const goal = '🐳'.repeat(100);
  const raw = '提醒我明早九点' + goal;
  assert.ok(f.ask(raw).text.includes(goal));
  assert.equal(f.ask(raw + '多').cards.length, 0);
  const oversized = raw.padEnd(481, ' ');
  assert.equal(validRequest({ op: 'dialogSend', turn: f.turn(), text: oversized }, false), false);
  assert.equal(f.ask(oversized).cards.length, 0);
  assert.equal(f.tasks.list().length, 0);
});

test('natural reminders: no repeat, no hidden time shift, no stale or unauthorized confirmation', t => {
  const f = fixture(t);
  const turn = f.turn(), raw = '半小时后提醒我休息';
  const card = f.preview(raw, turn);
  f.time += 12345;
  assert.equal(f.preview(raw, turn).ticket, card.ticket);
  const id = f.decide(card.ticket).cards[0].id;
  assert.equal(f.tasks.get(id).next_check_at, at(0, 8, 30));
  assert.equal(f.decide(card.ticket).cards.length, 0);
  assert.equal(f.ask('今天 08:30 提醒我休息').cards[0].id, id);
  for (const reason of ['cancel', 'expired', 'replace', 'permission', 'owner', 'confirmation text']) {
    const g = fixture(t);
    const candidate = g.preview('提醒我明早九点读书');
    if (reason === 'cancel') g.decide(candidate.ticket, false);
    if (reason === 'expired') g.time = candidate.expires;
    if (reason === 'replace') g.ask('明天下午三点提醒我开会');
    if (reason === 'permission') g.allowed = false;
    if (reason === 'owner') g.owner = 'owner:10002';
    if (reason === 'confirmation text') g.ask('确认提醒');
    assert.equal(g.decide(candidate.ticket).cards.length, 0);
    assert.equal(g.tasks.list().length, 0);
  }
  assert.equal(f.tasks.list().length, 1);
});

test('natural reminders: show the effective quiet-hours delay and require a new preview if it changes', t => {
  const f = fixture(t, { enabled: true, start: '22:00', end: '07:00' });
  const first = f.preview('今晚十一点提醒我休息');
  assert.match(first.detail, /23:00.*静默.*07:00/);
  f.tasks.quiet.end = '07:30';
  assert.equal(f.decide(first.ticket).cards.length, 0);
  const second = f.preview('今晚十一点提醒我休息');
  const saved = f.tasks.get(f.decide(second.ticket).cards[0].id);
  assert.equal(saved.requested_next_check_at, at(0, 23));
  assert.equal(saved.next_check_at, at(1, 7, 30));
});

test('natural reminders: paired dialog never sends local instructions or credentials to inference or history', t => {
  const f = fixture(t), dialog = createWorkspaceDialog(f.options);
  const call = (body, peer = 'paired') => dialog.execute(peer, body, f.time + 10000, () => true);
  const send = (text, peer) => call({ op: 'dialogSend', text, model: true, turn: f.turn() }, peer);
  assert.equal(send('半小时后提醒我休息').state, 'denied');
  const pending = call({ op: 'dialogConnect' });
  dialog.consent('授权对话 ' + pending.code, f.time).committed();
  assert.equal(send('半小时后提醒我休息', 'other').state, 'denied');
  for (const text of ['明早九点提醒我读书', '帮我明天下午三点提醒我带书', '提醒我明天下午三点开会',
    '半小时后提醒我休息', '晚些时候提醒我取快递', '半小时后提醒我密码=SECRETvalue']) {
    const answer = send(text);
    assert.equal(answer.state, 'ready');
    assert.equal(answer.inference, undefined);
    assert.doesNotMatch(JSON.stringify(answer), /SECRETvalue/);
    assert.equal(answer.dialog.messages.at(-1).shareId, undefined);
    const context = call({ op: 'dialogContext', revision: answer.dialog.revision, draftBytes: 0 });
    assert.deepEqual(context.history, []);
  }
  assert.equal(f.tasks.list().length, 0);
});

function editable(t, quiet) {
  const f = fixture(t, quiet);
  f.options.reminderChanges = true;
  f.actions = f.connect();
  f.create = () => f.decide(f.preview('明天下午三点提醒我交报告。').ticket).cards[0].id;
  return f;
}

test('natural follow-up: clarify day, replace a preview or discard the draft, never infer a task from a list', t => {
  const f = editable(t);
  const clarification = f.ask('明天提醒我交报告。');
  assert.match(clarification.text, /明天几点.*交报告/);
  assert.deepEqual(clarification.cards, []);
  for (const ambiguous of ['改成三点吧。', '改成下午三点或四点', '改成下午三点，顺便取消其他提醒']) {
    assert.equal(f.ask(ambiguous).cards.length, 0);
  }
  const first = f.preview('改成下午三点吧。');
  assert.equal(first.action, undefined);
  assert.equal(first.title, '交报告');
  assert.ok(first.detail.includes(formatTime(at(1, 15))));
  const replacement = f.preview('16:30');
  assert.notEqual(replacement.ticket, first.ticket);
  assert.ok(replacement.detail.includes(formatTime(at(1, 16, 30))));
  assert.deepEqual(f.decide(first.ticket).cards, []);
  assert.match(f.ask('刚才那个提醒取消掉。').text, /没有创建提醒/);
  assert.deepEqual(f.decide(replacement.ticket).cards, []);
  assert.equal(f.tasks.list().length, 0);
  f.ask('提醒我明天交报告');
  assert.equal(f.preview('下午三点').title, '交报告');
  f.ask('我的委托');
  assert.equal(f.ask('改成下午三点吧。').cards.length, 0);
  assert.equal(f.actions.ask('改成蓝色吧', f.turn()), null);
  assert.equal(f.actions.ask('今天下午三点开会', f.turn()), null);
  assert.equal(f.tasks.list().length, 0);
});

test('natural follow-up: a clock correction keeps the last preview date, without changing the old authorization', t => {
  const f = editable(t);
  const id = f.create();
  const first = f.preview('把刚才的提醒改到后天上午十点');
  const second = f.preview('改成下午三点吧。');
  assert.ok(second.detail.includes(formatTime(at(2, 15))));
  assert.deepEqual(f.decide(first.ticket).cards, []);
  assert.equal(f.tasks.get(id).next_check_at, at(1, 15));
  assert.equal(f.decide(second.ticket).cards[0].id, id);
  assert.equal(f.tasks.get(id).next_check_at, at(2, 15));
});

test('natural follow-up: after committing the edit only the same exact reminder can be cancelled, by button', t => {
  const f = editable(t);
  const id = f.create();
  assert.equal(f.actions.hasReminder(), true);
  const before = f.tasks.get(id);
  const turn = f.turn(), amend = '把刚才那个提醒改到后天下午四点。';
  const edit = f.preview(amend, turn);
  assert.equal(edit.action, 'reschedule');
  assert.match(edit.title, /改期.*交报告/);
  assert.ok(edit.detail.includes(formatTime(at(1, 15))));
  assert.ok(edit.detail.includes(formatTime(at(2, 16))));
  assert.equal(f.preview(amend, turn).ticket, edit.ticket);
  assert.deepEqual(f.tasks.get(id), before);
  assert.equal(f.decide(edit.ticket).cards[0]?.id, id);
  const after = f.tasks.get(id);
  assert.equal(after.next_check_at, at(2, 16));
  assert.equal(after.schedule_version, before.schedule_version + 1);
  assert.equal(after.source_event_id, before.source_event_id);
  assert.deepEqual(f.decide(edit.ticket).cards, []);
  const cancel = f.preview('刚才那个提醒取消掉。');
  assert.equal(cancel.action, 'cancel');
  assert.match(cancel.title, /取消提醒.*交报告/);
  assert.ok(cancel.detail.includes(formatTime(at(2, 16))));
  assert.deepEqual(f.tasks.get(id), after);
  assert.equal(f.decide(cancel.ticket).cards[0]?.id, id);
  assert.equal(f.tasks.get(id).status, 'cancelled');
  assert.equal(f.actions.hasReminder(), false);
  assert.equal(f.tasks.list().length, 1);
  assert.deepEqual(f.decide(cancel.ticket).cards, []);
});

test('natural follow-up: old grants, other views, stale references, pending delivery and ordinary turns cannot target a reminder', t => {
  for (const mode of ['legacy', 'different view', 'delivery', 'changed', 'expired', 'clock', 'midnight', 'owner', 'session', 'topic', 'list']) {
    const f = editable(t);
    if (mode === 'legacy') f.actions = createDialogActions({ ...f.options, reminderChanges: undefined });
    if (mode === 'midnight') f.time = at(0, 23, 59);
    const id = f.create();
    if (mode === 'different view') f.actions = f.connect();
    if (mode === 'delivery') f.tasks.deliveryInProgress = () => true;
    if (mode === 'expired') f.time += 120000;
    if (mode === 'midnight') f.time = at(1, 0);
    if (mode === 'clock') f.time--;
    if (mode === 'changed') f.tasks.reschedule(id, { next_check_at: at(1, 16) });
    if (mode === 'owner') f.owner = 'owner:20002';
    if (mode === 'session') f.target = 'private:20002';
    if (mode === 'topic') assert.equal(f.actions.ask('聊聊鲸鱼', f.turn()), null);
    if (mode === 'list') f.ask('我的委托');
    const before = f.tasks.get(id);
    const result = f.ask('刚才那个提醒取消掉。');
    assert.deepEqual(result.cards, [], mode);
    assert.doesNotMatch(result.text, /交报告|c_[a-f0-9]{16}/, mode);
    assert.deepEqual(f.tasks.get(id), before, mode);
    assert.equal(f.actions.hasReminder(), false, mode);
  }
});

test('natural follow-up: distinct change tickets, atomic rollback on lost authorization and delivery checks', t => {
  for (const mode of ['decline', 'typed', 'expired', 'different view', 'in transit', 'quiet', 'changed', 'duplicate', 'revoked', 'after reschedule', 'after cancel']) {
    const f = editable(t, { enabled: true, start: '22:00', end: '07:00' });
    const id = f.create();
    const cancel = mode === 'after cancel' || mode === 'in transit';
    const card = f.preview(cancel ? '取消刚才那个提醒' : '改成晚上十一点吧。');
    if (!cancel) assert.match(card.detail, /23:00.*静默.*07:00/);
    if (mode === 'typed') f.ask('确认改期');
    if (mode === 'expired') f.time += 120000;
    if (mode === 'different view') f.actions = f.connect();
    if (mode === 'in transit') f.tasks.deliveryInProgress = () => true;
    if (mode === 'quiet') f.tasks.quiet.end = '07:30';
    if (mode === 'changed') f.tasks.pause(id);
    if (mode === 'duplicate') {
      const other = f.connect();
      const preview = other.ask('明天晚上十一点提醒我交报告', f.turn());
      assert.ok(other.decide(preview.cards[0].ticket, true).cards[0]?.id);
    }
    if (mode === 'revoked') f.allowed = false;
    if (mode.startsWith('after ')) {
      const key = mode.slice(6), original = f.tasks[key].bind(f.tasks);
      f.tasks[key] = (...args) => { const result = original(...args); f.allowed = false; return result; };
    }
    const before = f.tasks.list();
    assert.deepEqual(f.decide(card.ticket, mode !== 'decline').cards, [], mode);
    assert.deepEqual(f.tasks.list(), before, mode);
    f.allowed = true;
    assert.deepEqual(f.decide(card.ticket).cards, [], mode);
    assert.deepEqual(f.tasks.list(), before, mode);
  }
});

test('natural follow-up: authorized paired conversation clarifies, creates and cancels once, without inference or cross-peer access', t => {
  const f = fixture(t), dialog = createWorkspaceDialog(f.options);
  const call = (body, peer = 'paired') => dialog.execute(peer, body, f.time + 10000, () => true);
  const send = text => {
    const answer = call({ op: 'dialogSend', text, model: true, turn: f.turn() });
    assert.equal(answer.state, 'ready');
    assert.equal(answer.inference, undefined);
    assert.equal(answer.dialog.messages.at(-1).shareId, undefined);
    return answer.dialog.messages.at(-1);
  };
  const pending = call({ op: 'dialogConnect' });
  dialog.consent('授权对话 ' + pending.code, f.time).committed();
  assert.match(send('明天提醒我交报告。').text, /明天几点/);
  const card = send('改成下午三点吧。').cards[0];
  assert.equal(f.tasks.list().length, 0);
  const create = { op: 'dialogDecide', ticket: card.ticket, turn: f.turn(), accept: true };
  const created = call(create).dialog.messages.at(-1).cards[0];
  assert.equal(f.tasks.get(created.id).next_check_at, at(1, 15));
  assert.equal(call({ op: 'dialogSend', text: '取消刚才那个提醒', turn: f.turn() }, 'other').state, 'denied');
  const cancel = send('刚才那个提醒取消掉。').cards[0];
  assert.equal(cancel?.action, 'cancel');
  assert.equal(f.tasks.get(created.id).status, 'active');
  const decision = { op: 'dialogDecide', ticket: cancel.ticket, turn: f.turn(), accept: true };
  assert.equal(call(decision, 'other').state, 'denied');
  assert.equal(f.tasks.get(created.id).status, 'active');
  const done = call(decision);
  assert.equal(done.dialog.messages.at(-1).cards[0]?.id, created.id);
  assert.equal(f.tasks.get(created.id).status, 'cancelled');
  assert.deepEqual(call({ op: 'dialogContext', revision: done.dialog.revision, draftBytes: 0 }).history, []);
  assert.equal(f.tasks.list().length, 1);
});

test('one paired reminder keeps the 16:00 event, a 15:50 notice and its identity until confirmed cancellation', t => {
  const f = fixture(t), dialog = createWorkspaceDialog(f.options);
  const call = (body, peer = 'paired') => dialog.execute(peer, body, f.time + 10000, () => true);
  const pending = call({ op: 'dialogConnect' });
  dialog.consent('授权对话 ' + pending.code, f.time).committed();
  const last = body => {
    const answer = call(body);
    assert.equal(answer.state, 'ready');
    assert.equal(answer.inference, undefined);
    assert.equal(answer.dialog.messages.at(-1).shareId, undefined);
    return answer.dialog.messages.at(-1);
  };
  const ask = text => ({ op: 'dialogSend', text, model: true, turn: f.turn() });
  const yes = ticket => ({ op: 'dialogDecide', ticket, turn: f.turn(), accept: true });
  const first = last(ask('明天下午三点提醒我交报告。')).cards[0];
  assert.equal(f.tasks.list().length, 0);
  const id = last(yes(first.ticket)).cards[0].id;
  const source = f.tasks.get(id).source_event_id;
  const move = last(ask('改成四点吧。')).cards[0];
  assert.match(move.detail, /15:00.*16:00/);
  assert.equal(move.action, 'reschedule');
  assert.equal(f.tasks.get(id).next_check_at, at(1, 15));
  assert.equal(last(yes(move.ticket)).cards[0].id, id);
  const earlier = ask('提前十分钟提醒我。');
  const early = last(earlier).cards[0];
  assert.equal(early.action, 'reschedule');
  assert.match(early.detail, /事项时间 .*16:00.*提醒时间 .*15:50.*提前 10 分钟/);
  assert.equal(f.tasks.get(id).next_check_at, at(1, 16));
  assert.equal(last(earlier).cards[0].ticket, early.ticket);
  const decide = yes(early.ticket);
  assert.equal(call(decide, 'other').state, 'denied');
  const card = last(decide).cards[0];
  assert.equal(card.id, id);
  assert.match(card.detail, /事项时间 .*16:00.*提醒时间 .*15:50/);
  const saved = f.tasks.get(id);
  assert.equal(saved.event_at, at(1, 16));
  assert.equal(saved.next_check_at, at(1, 15, 50));
  assert.equal(saved.requested_next_check_at, saved.next_check_at);
  assert.equal(saved.source_event_id, source);
  assert.equal(saved.schedule_version, 3);
  assert.equal(last(decide).cards[0].id, id);
  assert.match(last(ask(earlier.text)).text, /未作更改.*16:00.*15:50/);
  assert.deepEqual(f.tasks.get(id), saved);
  const open = () => f.db.get("SELECT COUNT(*) AS n FROM jobs WHERE job_key=? AND state='pending'", id).n;
  assert.equal(open(), 1);
  const stop = last(ask('刚才那个取消掉。')).cards[0];
  assert.equal(stop.action, 'cancel');
  assert.match(stop.detail, /16:00.*15:50/);
  assert.deepEqual(f.tasks.get(id), saved);
  assert.equal(last(yes(stop.ticket)).cards[0].id, id);
  assert.equal(f.tasks.get(id).status, 'cancelled');
  assert.equal(f.tasks.list().length, 1);
  assert.equal(open(), 0);
  assert.equal(last(ask(earlier.text)).cards.length, 0);
});

test('a draft can be corrected before creation, later edits preserve or replace the absolute lead', t => {
  const f = editable(t);
  const first = f.preview('明天下午三点提醒我交报告');
  const second = f.preview('改成四点吧');
  const last = f.preview('提前十分钟提醒我');
  assert.equal(last.action, undefined);
  assert.equal(f.decide(first.ticket).cards.length, 0);
  assert.equal(f.decide(second.ticket).cards.length, 0);
  assert.equal(f.tasks.list().length, 0);
  const id = f.decide(last.ticket).cards[0].id;
  assert.equal(f.tasks.get(id).event_at, at(1, 16));
  const move = f.preview('改成五点吧');
  assert.match(move.detail, /17:00.*16:50/);
  assert.equal(f.decide(move.ticket).cards[0].id, id);
  assert.equal(f.ask('再提前十分钟提醒我').cards.length, 0);
  const half = f.preview('提前半小时提醒我');
  assert.equal(f.decide(half.ticket).cards[0].id, id);
  assert.equal(f.tasks.get(id).event_at, at(1, 17));
  assert.equal(f.tasks.get(id).next_check_at, at(1, 16, 30));
  const detail = f.connect().ask('查询委托 ' + id, f.turn());
  assert.match(detail.cards[0].detail, /17:00.*16:30/);
  assert.equal(f.tasks.pause(id).ok, true);
  assert.equal(f.tasks.resume(id).commitment.event_at, at(1, 17));
  assert.equal(f.tasks.reschedule(id, { next_check_at: at(1, 19) }).commitment.event_at, undefined);
});

test('paired edits: bare numeric clocks follow the same afternoon rule as spoken clocks', t => {
  for (const original of ['明天 15:00 提醒我带书', '明天上午九点提醒我带书', '明晚七点提醒我带书']) {
    const f = editable(t);
    const id = f.decide(f.preview(original).ticket).cards[0].id;
    for (const text of ['改成4点吧', '改成4点15分', '改成四点吧']) {
      const result = f.ask(text);
      assert.deepEqual(result.cards, [], text);
      assert.match(result.text, /说清/);
    }
    assert.equal(f.tasks.get(id).schedule_version, 1);
    assert.match(f.preview('改成04:00').detail, /改为.*04:00/);
  }
  const f = editable(t);
  const id = f.create();
  assert.equal(f.decide(f.preview('改成4点吧').ticket).cards[0].id, id);
  assert.equal(f.tasks.get(id).next_check_at, at(1, 16));
  const alert = f.preview('提前十分钟提醒');
  assert.match(alert.detail, /16:00.*15:50/);
  assert.equal(f.decide(alert.ticket).cards[0].id, id);
  assert.match(f.ask('提前10分钟提醒我').text, /未作更改/);
  assert.equal(f.tasks.get(id).schedule_version, 3);
  assert.equal(f.tasks.get(id).next_check_at, at(1, 15, 50));
  assert.equal(f.ask('再提前十分钟提醒').cards.length, 0);
  assert.equal(f.actions.ask('能说说提前十分钟出门的好处吗？', f.turn()), null);
});

test('paired edits: a previous-day alert runs once, with no second job at the event or the old time', async t => {
  for (const cancel of [false, true]) {
    const f = editable(t);
    const id = f.create();
    const latest = () => f.tasks.jobs.latestByDedupePrefix('commitment:' + id + ':');
    const prior = [latest()];
    assert.equal(f.decide(f.preview('改成明天凌晨零点五分').ticket).cards[0].id, id);
    prior.push(latest());
    const edit = f.preview('提前十分钟提醒我');
    assert.match(edit.detail, /事项时间 2026-12-17 00:05.*提醒时间 2026-12-16 23:55/);
    assert.equal(f.decide(edit.ticket).cards[0].id, id);
    assert.equal(f.decide(edit.ticket).cards.length, 0);
    assert.match(f.ask('提前十分钟提醒我').text, /未作更改/);
    const active = latest();
    assert.equal(active.payload.commitment.event_at, at(1, 0, 5));
    assert.equal(active.payload.commitment.next_check_at, at(0, 23, 55));
    const timeline = day => f.connect().ask(day + '有哪些日程？', f.turn()).cards[0]
      .timeline.rows.filter(row => row.type === 'reminder');
    assert.deepEqual(timeline('今天'), [{ type: 'reminder', id, start: '23:55', conflict: false }]);
    assert.deepEqual(timeline('明天'), []);
    if (cancel) {
      const stop = f.preview('刚才那个取消掉');
      assert.equal(f.decide(stop.ticket).cards[0].id, id);
      assert.equal(f.decide(stop.ticket).cards.length, 0);
      assert.deepEqual(timeline('今天'), []);
      prior.push(active);
    }

    // Rebind the real worker to the same in-memory database. The transport
    // only renders the guarded payload and returns a synthetic receipt.
    const { db } = f, now = () => f.time;
    const jobs = new JobQueue({ db, now });
    const rendered = [];
    const outbox = new Outbox({ db, now, deliver(payload, item) {
      rendered.push(service.guard(item));
      return { message_id: 101 };
    } });
    const service = bindOwnerCommitments({
      db, jobs, outbox, now, available: () => true, quietDelay: () => 0, quietHours: { enabled: false },
      cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } },
    });
    for (const old of prior) {
      assert.equal(jobs.findByDedupe(old.dedupeKey).state, 'cancelled');
      assert.equal(await service.tasks.handleJob(old), 'stale_version');
    }
    f.time = at(0, 23, 55) - 1;
    assert.equal(await jobs.runDue(), 0);
    f.time++;
    assert.equal(await jobs.runDue(), cancel ? 0 : 1);
    if (!cancel) assert.match(rendered[0], /交报告.*事项时间 2026-12-17 00:05.*计划提醒时间 2026-12-16 23:55/);
    const saved = service.tasks.get(id);
    assert.equal(saved.status, cancel ? 'cancelled' : 'waiting_user');
    assert.equal(saved.notification_budget.explicitRemindersSent, cancel ? 0 : 1);
    assert.equal(saved.next_check_at, null);
    assert.deepEqual(timeline('今天'), []);
    for (const clock of [at(1, 0, 5), at(1, 15)]) {
      f.time = clock;
      assert.equal(await jobs.runDue(), 0);
      await service.tasks.handleJob(active);
    }
    assert.deepEqual(service.tasks.get(id), saved);
    assert.equal(rendered.length, cancel ? 0 : 1);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM outbox').n, rendered.length);
  }
});

test('paired edits: neither an advance nor a cancellation can consume a previous-day ticket', t => {
  for (const text of ['提前十分钟提醒我', '刚才那个取消掉']) {
    const f = editable(t);
    f.time = at(1, 0) - 15000;
    const id = f.create();
    const before = f.tasks.get(id);
    const ticket = f.preview(text);
    assert.equal(ticket.expires, at(1, 0));
    f.time = ticket.expires;
    assert.deepEqual(f.decide(ticket.ticket).cards, []);
    assert.deepEqual(f.ask(text).cards, []);
    assert.deepEqual(f.tasks.get(id), before);
  }
});

test('only explicit afternoon context resolves bare hours; no cross-owner, expired or quiet lead writes', t => {
  for (const original of ['明天上午九点提醒我带书', '明天 15:00 提醒我带书', '明晚七点提醒我带书']) {
    const f = editable(t);
    const id = f.decide(f.preview(original).ticket).cards[0].id;
    assert.equal(f.ask('改成四点吧').cards.length, 0);
    assert.equal(f.tasks.get(id).schedule_version, 1);
  }
  const f = editable(t);
  for (const text of ['提前十分钟提醒我', '刚才那个取消掉', '提前0分钟提醒我', '提前25小时提醒我']) {
    assert.equal(f.ask(text).cards.length, 0);
  }
  f.ask('明天提醒我交报告');
  assert.match(f.ask('提前十分钟提醒我').text, /具体时间/);
  const g = editable(t, { enabled: true, start: '14:00', end: '15:00' });
  const id = g.create();
  assert.match(g.ask('提前十分钟提醒我').text, /静默.*未作更改/);
  assert.equal(g.tasks.get(id).next_check_at, at(1, 15));
  const h = editable(t);
  const soon = h.decide(h.preview('5分钟后提醒我读书').ticket).cards[0].id;
  assert.match(h.ask('提前十分钟提醒我').text, /过去/);
  assert.equal(h.tasks.get(soon).schedule_version, 1);
  for (const mode of ['owner', 'expired', 'quiet', 'decline', 'revoked', 'queued']) {
    const f = editable(t);
    const id = f.create();
    const before = f.tasks.get(id);
    const early = f.preview('提前十分钟提醒我');
    if (mode === 'owner') f.owner = 'owner:30001';
    if (mode === 'expired') f.time += 120000;
    if (mode === 'quiet') f.tasks.quiet = { enabled: true, start: '14:00', end: '15:00' };
    if (mode === 'revoked') f.allowed = false;
    if (mode === 'queued') f.tasks.deliveryInProgress = () => true;
    assert.equal(f.decide(early.ticket, mode !== 'decline').cards.length, 0, mode);
    assert.deepEqual(f.tasks.get(id), before, mode);
  }
});

test('a fresh owner binding rechecks the exact delivery version and renders both clocks without sending', t => {
  const f = editable(t);
  const id = f.create();
  const prior = f.tasks._notification(f.tasks.get(id));
  f.decide(f.preview('提前十分钟提醒我').ticket);
  const notice = f.tasks._notification(f.tasks.get(id));
  f.time = at(1, 14, 50);
  const service = bindOwnerCommitments({
    db: f.db, jobs: f.tasks.jobs, now: () => f.time, available: () => true, quietDelay: () => 0,
    cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } },
    outbox: { sendNow: () => assert.fail('no delivery permitted') }
  });
  const guard = payload => service.guard({ kind: 'commitment', key: f.target, payload, dedupeKey: payload.dedupe_key });
  assert.throws(() => guard(prior), { permanent: true });
  assert.match(guard(notice), /交报告.*事项时间 .*15:00.*计划提醒时间 .*14:50/);
  assert.equal(f.tasks.cancel(id).ok, true);
  assert.throws(() => guard(notice), { permanent: true });
});

// Two writers of the same owner database. No inbound event or live gateway.
function fromOwner(f, goal, due, extra = {}) {
  return f.tasks.create({ owner: f.owner, target_session: f.target, goal, next_check_at: due,
    authorization: { explicit: true, source: 'qq_owner_private', granted_by: 'user', scope: 'this_item' },
    source_event_id: f.turn(), ...extra });
}

test('cancelled history stays queryable but never runs, even when the old job is already claimed', async t => {
  for (const mode of ['before', 'claimed', 'paused']) {
    const f = editable(t);
    const id = f.create();
    const old = f.tasks.jobs.latestByDedupePrefix('commitment:' + id + ':');
    if (mode === 'claimed') {
      let checked = false;
      f.tasks.hooks.beforeNotify = () => {
        assert.equal(f.tasks.jobs.findByDedupe(old.dedupeKey).state, 'running');
        assert.equal(f.tasks.cancel(id, { actor: 'workspace_owner' }).ok, true);
        checked = true;
      };
      f.time = at(1, 15);
      await f.tasks.jobs.runDueOnce();
      assert.ok(checked);
    } else if (mode === 'before') {
      const ticket = f.preview('刚才那个取消掉').ticket;
      assert.equal(f.decide(ticket).cards[0].id, id);
    } else {
      assert.equal(f.tasks.pause(id).ok, true);
      assert.equal(f.tasks.cancel(id).ok, true);
    }
    const record = f.tasks.get(id);
    assert.equal(record.status, 'cancelled');
    assert.equal(record.next_check_at, null);
    assert.equal(record.paused_until_resume, null);
    assert.equal(f.tasks.cancel(id).already, true);
    assert.equal(f.tasks.resume(id).ok, false);
    assert.equal(f.tasks.reschedule(id, { next_check_at: at(2, 10) }).ok, false);
    assert.equal(f.tasks.jobs.findByDedupe(old.dedupeKey).state, 'cancelled');
    assert.equal(await f.tasks.handleJob(old), 'stale_version');
    f.time = at(2, 10);
    assert.equal(await f.tasks.jobs.runDue(), 0);
    const result = f.connect().ask('我的委托', f.turn());
    assert.match(result.text, /未结束的委托 0 条，历史记录 1 条/);
    assert.equal(result.cards[0].id, id);
    assert.match(result.cards[0].detail, /已取消.*历史记录/);
    assert.doesNotMatch(result.cards[0].detail, /计划提醒|下次核对/);
    assert.equal(f.ask('今日待办').cards.length, 0);
    assert.equal(f.sent, 0);
  }
});

test('cross-surface edits, same clock, pending previews and early alerts never schedule two notices', t => {
  const f = editable(t);
  const id = f.create();
  const change = f.preview('改成四点吧');
  assert.equal(f.tasks.reschedule(id, { next_check_at: at(1, 17) }).ok, true);
  assert.equal(f.decide(change.ticket).cards.length, 0);
  const before = f.tasks.get(id);
  assert.equal(before.next_check_at, at(1, 17));
  assert.equal(f.tasks.reschedule(id, { next_check_at: at(1, 17) }).already, true);
  assert.deepEqual(f.tasks.get(id), before);
  const matching = fromOwner(f, '交报告', at(1, 17));
  assert.equal(matching.created, false);
  assert.equal(matching.commitment.id, id);
  assert.equal(matching.reason, 'duplicate');
  const other = fromOwner(f, '交报告', at(1, 18)).commitment;
  assert.notEqual(other.id, id);
  const collision = f.tasks.reschedule(other.id, { actor: 'workspace_owner', next_check_at: at(1, 17) });
  assert.equal(collision.ok, false);
  assert.equal(collision.reason, 'duplicate');
  assert.deepEqual(f.tasks.get(other.id), other);
  assert.equal(f.tasks.pause(other.id).ok, true);
  assert.equal(f.tasks.resume(other.id, { next_check_at: at(1, 17) }).reason, 'duplicate');
  assert.equal(f.tasks.get(other.id).status, 'paused');
  assert.equal(fromOwner(f, '另一份报告', at(1, 17)).created, true);
  assert.equal(fromOwner(f, '交报告', at(1, 17), { owner: 'owner:20002', target_session: 'private:20002' }).created, true);
  const proposed = f.preview('明天下午两点提醒我取书');
  const owner = fromOwner(f, '取书', at(1, 14)).commitment;
  assert.equal(f.decide(proposed.ticket).cards[0].id, owner.id);
  assert.equal(f.tasks.list().filter(r => r.goal === '取书').length, 1);
  const g = editable(t);
  const early = g.create();
  g.decide(g.preview('提前十分钟提醒我').ticket);
  for (const slot of [at(1, 14, 50), at(1, 15)]) {
    assert.equal(fromOwner(g, '交报告', slot).commitment.id, early);
  }
  assert.equal(g.tasks.list().length, 1);
  assert.equal(g.tasks.cancel(early).ok, true);
  assert.equal(fromOwner(g, '交报告', at(1, 15)).created, true);
  assert.equal(g.tasks.list({ status: 'active' }).length, 1);
});

test('changing a schedule retires only its untouched offline envelope, atomically with the old job', async t => {
  for (const mode of ['cancel', 'reschedule', 'rollback', 'sending', 'uncertain', 'attempted', 'conflict']) {
    const f = editable(t);
    const id = f.create();
    const box = new Outbox({ db: f.db, now: () => f.time, isReady: () => false,
      deliver() { f.sent++; assert.fail('no dispatch in this fixture'); } });
    f.tasks.outbox = box;
    const stage = task => {
      const payload = f.tasks._notification(task);
      return box.enqueue({ key: f.target, kind: 'commitment', dedupeKey: payload.dedupe_key, payload }).id;
    };
    const old = f.tasks.get(id);
    const staged = stage(old);
    const untouched = stage(fromOwner(f, '其他事项', at(1, 15)).commitment);
    if (mode === 'sending' || mode === 'uncertain') f.db.run('UPDATE outbox SET state=? WHERE id=?', mode, staged);
    if (mode === 'attempted') f.db.run('UPDATE outbox SET attempts=1 WHERE id=?', staged);
    if (mode === 'conflict') f.db.run("UPDATE outbox SET result_json='{}' WHERE id=?", staged);
    const original = box.get(staged);
    f.time = at(1, 15);
    if (mode === 'rollback') {
      f.db.run("CREATE TEMP TRIGGER abort_move BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'test failure'); END");
      assert.throws(() => f.tasks.reschedule(id, { next_check_at: at(1, 18) }), /test failure/);
      assert.deepEqual(f.tasks.get(id), old);
      assert.deepEqual(box.get(staged), original);
      assert.equal(f.tasks.matchesDelivery(original), true);
      continue;
    }
    if (mode === 'reschedule') assert.equal(f.tasks.reschedule(id, { next_check_at: at(1, 18) }).ok, true);
    else assert.equal(f.tasks.cancel(id).ok, true);
    assert.equal(f.tasks.matchesDelivery(original), false, mode);
    if (mode === 'cancel' || mode === 'reschedule') assert.equal(box.get(staged).state, 'cancelled');
    else assert.deepEqual(box.get(staged), original, mode);
    assert.equal(box.get(untouched).state, 'pending');
    assert.equal(f.sent, 0);
  }
});

test('discarding an uncertain delivery cannot unlock a move, but the owner can still stop the task', t => {
  const f = editable(t);
  const id = f.create();
  const box = new Outbox({ db: f.db, now: () => f.time, isReady: () => false,
    deliver() { f.sent++; assert.fail('offline fixture'); } });
  f.tasks.outbox = box;
  const task = f.tasks.get(id), payload = f.tasks._notification(task);
  f.time = task.next_check_at;
  const row = box.enqueue({ key: f.target, kind: 'commitment', dedupeKey: payload.dedupe_key, payload });
  f.db.run("UPDATE outbox SET state='uncertain', attempts=1 WHERE id=?", row.id);
  assert.equal(box.discard(row.id), true);
  const closed = box.get(row.id);
  assert.equal(closed.state, 'cancelled');
  assert.equal(f.tasks.deliveryInProgress(task), true);
  assert.equal(f.tasks.reschedule(id, { next_check_at: at(1, 17) }).reason, 'delivery_in_progress');
  assert.equal(f.tasks.pause(id).reason, 'delivery_in_progress');
  assert.deepEqual(f.tasks.get(id), task);
  assert.equal(f.tasks.cancel(id).ok, true);
  assert.deepEqual(box.get(row.id), closed);
  assert.equal(f.tasks.matchesDelivery(closed), false);
});

test('different quiet-hour requests that would release together are deduplicated; replay does not revive cancellation', t => {
  const f = editable(t, { enabled: true, start: '22:00', end: '07:00' });
  const id = f.decide(f.preview('今天晚上十一点提醒我带书').ticket).cards[0].id;
  const saved = f.tasks.get(id);
  assert.equal(saved.next_check_at, at(1, 7));
  assert.equal(fromOwner(f, '带书', at(1, 6)).commitment.id, id);
  assert.equal(f.tasks.cancel(id).ok, true);
  const replay = f.tasks.create({ owner: f.owner, target_session: f.target, goal: saved.goal,
    source_event_id: saved.source_event_id, authorization: saved.authorization, next_check_at: saved.requested_next_check_at });
  assert.equal(replay.created, false);
  assert.equal(replay.commitment.id, id);
  assert.equal(replay.commitment.status, 'cancelled');
  assert.equal(f.tasks.list({ status: 'active' }).length, 0);
});

function pairedStatus(t, sync = false) {
  const f = editable(t);
  const dialog = f.dialog = createWorkspaceDialog(f.options);
  const rpc = f.rpc = (body, peer = 'paired') => dialog.execute(peer, body, f.time + 10000, () => true, f.time);
  const read = f.read = () => rpc({ op: 'dialogRead' }).dialog;
  const code = rpc({ op: 'dialogConnect' }).code;
  dialog.consent('授权对话 ' + code, f.time).committed();
  if (sync) {
    const res = rpc({ op: 'dialogSync', revision: read().revision, turn: f.turn() });
    dialog.consent('授权双端对话 ' + res.dialog.sync.code, f.time).committed();
    f.time += 2000;
  }
  f.send = text => {
    const res = rpc({ op: 'dialogSend', revision: read().revision, model: true, text, turn: f.turn() });
    assert.equal(res.state, 'ready');
    assert.equal(res.inference, undefined, text);
    const last = res.dialog.messages.at(-1);
    assert.equal(last.shareId, undefined, text);
    return last;
  };
  f.createPaired = () => {
    const ticket = f.send('明天下午三点提醒我交报告').cards[0].ticket;
    return rpc({ op: 'dialogDecide', turn: f.turn(), accept: true, ticket }).dialog.messages.at(-1).cards[0].id;
  };
  f.history = () => rpc({ op: 'dialogContext', revision: read().revision, draftBytes: 0 }).history;
  return f;
}

test('paired status re-reads the selected id through dashboard moves, pause, resume and cancellation, never the model', t => {
  const f = pairedStatus(t);
  const id = f.createPaired();
  assert.match(f.send('刚才那条提醒还在吗？').text, /进行中.*15:00/);
  assert.match(f.send('还会提醒我吗？').text, /进行中.*15:00/);
  assert.equal(f.tasks.reschedule(id, { actor: 'workspace_owner', next_check_at: at(1, 17) }).ok, true);
  assert.match(f.read().messages.at(-1).text, /过期或状态有变/);
  const now = f.send('现在改到几点了？');
  assert.match(now.text, /计划提醒.*17:00/);
  assert.doesNotMatch(now.text, /15:00|交报告|c_/);
  assert.equal(f.tasks.pause(id, { actor: 'workspace_owner' }).ok, true);
  assert.match(f.send('这个提醒现在是什么状态？').text, /已暂停/);
  assert.equal(f.tasks.resume(id, { actor: 'workspace_owner' }).ok, true);
  assert.match(f.send('什么时候提醒我？').text, /计划提醒.*17:00/);
  assert.equal(f.tasks.cancel(id, { actor: 'workspace_owner' }).ok, true);
  assert.match(f.send('刚才那个取消了吗？').text, /已取消.*停止/);
  assert.match(f.send('提醒取消了没有？').text, /已取消.*停止/);
  assert.equal(f.tasks.get(id).status, 'cancelled');
  assert.match(f.send('我还有几条提醒？').text, /一次性提醒 0 条/);
  assert.match(f.send('我现在还有几个未完成的任务？').text, /未结束的委托 0 条/);
  assert.deepEqual(f.history(), []);
  const ordinary = f.rpc({ op: 'dialogSend', text: '聊聊读书的方法', turn: f.turn(), model: true });
  assert.deepEqual(ordinary.inference.history, []);
  assert.doesNotMatch(JSON.stringify(ordinary.inference), /交报告|委托状态|c_[a-f0-9]{16}|已取消|17:00/);
});

test('status requires one exact, visible task and a live reference; it cannot grant editing or restore stale state', t => {
  const f = pairedStatus(t);
  const id = fromOwner(f, '私有样本', at(1, 11)).commitment.id;
  const other = fromOwner(f, '另一个样本', at(1, 12)).commitment.id;
  assert.equal(f.send('我的委托').cards.length, 2);
  assert.match(f.send('刚才那个提醒还在吗').text, /无法确定/);
  assert.equal(f.send('查询委托 ' + id).cards[0].id, id);
  assert.match(f.send('刚才那条提醒几点了？').text, /11:00/);
  assert.equal(f.send('刚才那个取消掉').cards.length, 0);
  assert.equal(f.tasks.get(id).status, 'active');
  f.send('查询委托 ' + id);
  const old = f.tasks.get.bind(f.tasks);
  f.tasks.get = () => old(other);
  const wrong = f.send('刚才那个取消了吗？');
  assert.match(wrong.text, /过期或状态有变/);
  assert.doesNotMatch(wrong.text, /私有样本|另一个样本|11:00|12:00/);
  f.tasks.get = old;
  f.send('查询委托 ' + id);
  f.time += 120000;
  assert.match(f.send('刚才那条提醒还在吗').text, /无法确定/);
  assert.equal(f.rpc({ op: 'dialogSend', text: '现在改到几点了', turn: f.turn(), model: true }, 'stranger').state, 'denied');
  f.send('查询委托 ' + id);
  const result = f.send('现在改到几点了');
  assert.equal(shareableDialogText(result.text), false);
  assert.equal(shareableDialogText('刚才那条提醒还在吗'), false);
  assert.equal(f.dialog.consent('接续对话 ' + result.text, f.time).committed, undefined);
  assert.doesNotMatch(f.send('引用：' + result.text).text, /11:00/);
  assert.deepEqual(f.history(), []);
  f.allowed = false;
  assert.deepEqual(f.rpc({ op: 'dialogRead' }), { state: 'denied' });
  f.allowed = true;
  assert.deepEqual(f.rpc({ op: 'dialogRead' }), { state: 'denied' });
});

test('authorized mobile status remains private, checks the live task immediately before delivery and drops stale replies', t => {
  const f = pairedStatus(t, true), items = [];
  const owner = createOwnerDialog({ ...f.options,
    workspace: { dialogSyncScope: f.dialog.syncScope, dialogMobile: f.dialog.mobile },
    outbox: { findByDedupe: () => null, async sendCommandReply(dedupeKey, prepare) {
      items.push({ ...prepare(), dedupeKey, createdAt: f.time });
    } } });
  const scope = f.dialog.syncScope();
  const mobile = (text, marker = 'commitment-reply:' + f.turn().repeat(2)) => {
    owner.mobile(scope, f.target, marker, f.time, text);
    return items.at(-1);
  };
  const id = f.createPaired();
  const same = mobile('刚才那条提醒还在吗');
  assert.match(owner.delivery(same), /无法确定/);
  f.time += 2000;
  const before = f.read();
  const queued = mobile('刚才那条提醒还在吗');
  assert.match(owner.delivery(queued), /计划提醒.*15:00/);
  assert.doesNotMatch(owner.delivery(queued), /交报告|c_[a-f0-9]{16}/);
  assert.equal(owner.delivery({ ...queued, key: 'private:10002' }), null);
  mobile('刚才那条提醒还在吗', queued.dedupeKey);
  assert.equal(items.length, 2);
  assert.equal(f.tasks.reschedule(id, { actor: 'workspace_owner', next_check_at: at(1, 19) }).ok, true);
  assert.equal(owner.delivery(queued), null);
  const moved = mobile('现在改到几点了？');
  assert.match(owner.delivery(moved), /19:00/);
  assert.equal(f.tasks.cancel(id, { actor: 'workspace_owner' }).ok, true);
  assert.equal(owner.delivery(moved), null);
  const done = mobile('刚才那个取消了吗？');
  assert.match(owner.delivery(done), /已取消/);
  const final = f.read();
  const expected = structuredClone(before);
  const original = expected.messages.at(-1).cards[0];
  assert.equal(original.id, id);
  assert.match(original.detail, /当前状态 · 进行中.*15:00/);
  original.detail = '当前状态 · 已取消 · 历史记录，已停止后续提醒';
  assert.deepEqual(final, expected);
  assert.deepEqual(f.history(), []);
  assert.doesNotMatch(JSON.stringify(items), /交报告|委托状态|已取消|19:00|15:00|c_[a-f0-9]{16}/);
  f.time += 30000;
  assert.equal(owner.delivery(done), null);
  const last = mobile('刚才那个取消了吗');
  assert.match(owner.delivery(last), /已取消/);
  f.dialog.consent('撤销双端对话', f.time);
  assert.equal(owner.delivery(last), null);
  mobile('现在改到几点了？');
  assert.equal(items.at(-1), last);
});

test('paired follow-up questions distinguish completed edits from commands and require a live id', t => {
  const f = pairedStatus(t, true);
  const id = f.createPaired();
  const read = text => {
    f.time += 1200;
    let answer;
    assert.equal(f.dialog.mobile(f.dialog.syncScope(), text, f.time, value => { answer = value; }), true);
    assert.equal(typeof answer, 'string', text);
    assert.equal(f.rpc({ op: 'dialogPulse' }).inference, undefined, text);
    return answer;
  };
  const original = f.tasks.get(id);
  for (const text of ['那现在几点提醒我？', '刚才那条提醒改期成功了吗？', '那条提醒已经取消了吗？',
    '现在还会再提醒我吗？']) {
    assert.match(read(text), /委托状态 · 进行中.*15:00/u);
    assert.equal(shareableDialogText(text), false);
    assert.deepEqual(f.tasks.get(id), original);
  }
  assert.deepEqual(f.history(), []);
  assert.equal(f.read().sync.remaining, 8);
  assert.match(read('刚才那条提醒取消掉。'), /确认更改 [a-f0-9]{12}/u);
  assert.equal(f.read().messages.at(-1).cards[0].action, 'cancel');
  assert.deepEqual(f.tasks.get(id), original);
  f.time += 120000;
  assert.match(read('刚才那个提醒取消成功了吗？'), /无法确定/u);
  assert.deepEqual(f.tasks.get(id), original);
  assert.equal(f.rpc({ op: 'dialogSend', text: '那现在几点提醒我？', turn: f.turn(),
    revision: f.read().revision, model: true }, 'not-the-owner').state, 'denied');
});

test('task status uses the event and alert clocks, rejects a targeted replacement and does not revive a cleared selection', t => {
  const f = pairedStatus(t);
  const id = f.createPaired();
  const card = f.send('提前十分钟提醒我').cards[0];
  f.rpc({ op: 'dialogDecide', turn: f.turn(), ticket: card.ticket, accept: true });
  assert.match(f.send('请问刚才设的提醒现在是几点？').text, /事项时间 .*15:00.*计划提醒 .*14:50/);
  const original = f.tasks.get.bind(f.tasks);
  f.tasks.get = key => ({ ...original(key), source_event_id: '0'.repeat(64), goal: '另一条私人内容' });
  const bad = f.send('刚才那个提醒还会提醒我吗');
  assert.match(bad.text, /过期或状态有变/);
  assert.doesNotMatch(JSON.stringify(bad), /另一条私人内容|14:50/);
  f.tasks.get = original;
  f.send('查询委托 ' + id);
  const cleared = f.rpc({ op: 'dialogClear', turn: f.turn(), revision: f.read().revision });
  assert.deepEqual(cleared.dialog.messages, []);
  assert.match(f.send('刚才的提醒还在吗？').text, /无法确定/);
  assert.deepEqual(f.history(), []);
});

const questionStats = '我还有多少未结束的委托？其中有多少一次性提醒还在排程中？';
function askStats(f, text = questionStats) {
  return { op: 'dialogSend', text, model: true, taskAccess: true, revision: f.read().revision, turn: f.turn() };
}
const finishStats = (f, request, text) => f.rpc({ op: 'dialogFinish', turn: request.turn, text });

test('explicit paired stats sends only the two owner counts, without private task fields or model history', t => {
  const f = pairedStatus(t);
  const prior = { op: 'dialogSend', text: '先聊一本私人读物', model: true, turn: f.turn() };
  assert.equal(f.rpc(prior).inference.taskStats, undefined);
  finishStats(f, prior, '上一轮的普通回复');
  const history = f.history();
  assert.equal(history.length, 2);
  const id = fromOwner(f, '绝密项目一', at(1, 16)).commitment.id;
  const paused = fromOwner(f, '绝密项目二', at(1, 14)).commitment.id;
  assert.equal(f.tasks.pause(paused).ok, true);
  const closed = fromOwner(f, '已取消的项目', at(1, 13)).commitment.id;
  assert.equal(f.tasks.cancel(closed).ok, true);
  fromOwner(f, '另一位主人的提醒', at(1, 9), { owner: 'owner:20002', target_session: 'private:20002' });
  const before = f.tasks.list();
  const action = askStats(f);
  const answer = f.rpc(action);
  assert.equal(answer.state, 'ready');
  assert.equal(answer.dialog.model, 'busy');
  assert.deepEqual(answer.dialog.messages.at(-1), { role: 'user', text: questionStats, cards: [] });
  const sent = answer.inference;
  assert.deepEqual(Object.keys(sent).sort(), ['history', 'persona', 'taskStats', 'text', 'turn', 'until']);
  assert.deepEqual(sent.taskStats, { openTasks: 2, scheduledReminders: 1, sampledAt: f.time });
  assert.deepEqual(sent.history, []);
  assert.equal(sent.turn, action.turn);
  assert.equal(sent.until, f.time + 30000);
  assert.equal(sent.text, action.text);
  assert.doesNotMatch(JSON.stringify(sent), /绝密|项目|另一位|c_[a-f0-9]{16}|owner:|private:|私人读物|普通回复/);
  assert.equal(f.rpc(action).state, 'stale');
  assert.equal(f.rpc({ op: 'dialogContext', revision: f.read().revision, draftBytes: 0 }).state, 'stale');
  sent.taskStats.openTasks = 500;
  const response = finishStats(f, action, '还有两件事，可以先做其中一件。');
  const summary = response.dialog.messages.at(-1);
  assert.match(summary.cards[0].title, /^任务概况 · \d{2}:\d{2}$/);
  assert.deepEqual(summary, { role: 'assistant', text: '还有两件事，可以先做其中一件。',
    cards: [{ kind: 'task', title: summary.cards[0].title, detail: '未结束委托 2 项，其中排程中的一次性提醒 1 项' }] });
  assert.deepEqual(f.history(), history);
  assert.deepEqual(f.tasks.list(), before);
  assert.equal(f.dialog.shared(), null);
  const oldView = f.read();
  assert.equal(f.rpc({ ...action, revision: oldView.revision }).state, 'stale');
  assert.deepEqual(finishStats(f, action, '不应采纳重复结果').dialog, oldView);
  assert.equal(f.tasks.cancel(id).ok, true);
  const next = askStats(f, '根据目前的任务和提醒数量，帮我安排一下今天的工作节奏？');
  assert.deepEqual(f.rpc(next).inference.taskStats, { openTasks: 1, scheduledReminders: 0, sampledAt: f.time });
  finishStats(f, next, '试着只选一项。');
  const normal = f.rpc({ op: 'dialogSend', text: '现在说说读书', turn: f.turn(), model: true });
  assert.equal(normal.inference.taskStats, undefined);
  assert.deepEqual(normal.inference.history, history);
});

test('statistics permission is one turn on the exact paired page, never a sync or business write', t => {
  const f = pairedStatus(t);
  const request = askStats(f);
  assert.equal(f.rpc(request, 'unpaired').state, 'denied');
  const initial = f.read();
  for (const diff of [{ model: false }, { taskAccess: false }, { taskAccess: 1 }, { taskAccess: null },
    { taskStats: {} }, { extra: 1 }, { turn: 'other' }, { text: 'x'.repeat(481) }, { revision: undefined }]) {
    assert.equal(f.rpc({ ...request, ...diff }).state, 'denied');
  }
  for (const op of ['dialogPulse', 'dialogRead', 'dialogContext', 'dialogSync', 'dialogClear', 'dialogDecide',
    'dialogClose', 'dialogConnect', 'dialogFinish', 'dialogSlot']) {
    assert.equal(f.rpc({ op, taskAccess: true }).state, 'denied');
  }
  assert.equal(f.rpc({ ...request, revision: 'a'.repeat(32) }).state, 'stale');
  assert.deepEqual(f.read(), initial);
  const p = f.rpc({ op: 'dialogSync', turn: f.turn(), revision: f.read().revision }).dialog.sync;
  assert.equal(f.rpc(askStats(f)).state, 'denied');
  f.dialog.consent('授权双端对话 ' + p.code, f.time).committed();
  assert.equal(f.rpc(askStats(f)).state, 'denied');
  assert.equal(f.read().sync.remaining, 8);
  assert.deepEqual(f.read().messages, []);
  const a = pairedStatus(t);
  const ticket = a.send('明天下午三点提醒我交报告').cards[0].ticket;
  const reads = a.reads;
  const list = a.tasks.list.bind(a.tasks);
  let sampled = 0;
  a.tasks.list = () => { sampled++; return list(); };
  for (const text of ['明天下午三点提醒我交报告', '刚才那个取消掉', '改成下午三点', '确认提醒',
    '查询委托 c_' + 'a'.repeat(16), '查询我的邮件', '授权静默 123456abcdef', '记住我以后更喜欢简短一点的回答',
    '帮我记住：私人内容', '查看接续', '读网页 https://example.invalid', 'api_key=synthetic',
    '看看 C:\\Users\\demo\\secrets', '今天日程', '帮我找明天 30 分钟空档', '我的委托', '今日简报']) {
    const result = a.rpc(askStats(a, text));
    assert.equal(result.inference, undefined, text);
    assert.match(result.dialog.messages.at(-1).text, /只允许询问任务统计/, text);
    assert.deepEqual(result.dialog.messages.at(-1).cards, []);
  }
  assert.equal(sampled, 0);
  assert.equal(a.reads, reads);
  a.rpc({ op: 'dialogDecide', turn: a.turn(), ticket, accept: true });
  assert.deepEqual(list(), []);
  assert.deepEqual(a.history(), []);
});

test('paired stats fail closed on changing counts, failed re-read, timeout, lock loss, permission changes and clear', t => {
  for (const mode of ['cancel', 'pause', 'storage', 'expired', 'grant', 'owner', 'lock', 'clear', 'unsafe', 'error']) {
    const f = pairedStatus(t);
    const id = fromOwner(f, '不公开事项', at(1, 10)).commitment.id;
    const request = askStats(f, '我还有几个未完成的任务？');
    const sent = f.rpc(request);
    assert.deepEqual(sent.inference.taskStats, { openTasks: 1, scheduledReminders: 1, sampledAt: f.time });
    if (mode === 'cancel') f.tasks.cancel(id);
    if (mode === 'pause') f.tasks.pause(id);
    if (mode === 'storage') f.tasks.list = () => { throw new Error('内部错误不应外传'); };
    if (mode === 'expired') f.time += 30000;
    if (mode === 'grant') f.allowed = false;
    if (mode === 'owner') f.owner = 'owner:20002';
    if (mode === 'clear') f.rpc({ op: 'dialogClear', revision: f.read().revision, turn: f.turn() });
    const text = mode === 'unsafe' ? 'api_key=不应采纳' : mode === 'error' ? '' : '不应采纳的过时结果';
    const reply = f.dialog.execute('paired', { op: 'dialogFinish', turn: request.turn, text },
      f.time + 10000, () => mode !== 'lock', f.time);
    assert.doesNotMatch(JSON.stringify(reply), /不应采纳|不公开事项|内部错误/);
    if (['owner', 'grant', 'lock'].includes(mode)) assert.equal(reply.state, 'denied');
    else {
      if (mode === 'clear') assert.deepEqual(reply.dialog.messages, []);
      else assert.match(reply.dialog.messages.at(-1).text,
        ['unsafe', 'error'].includes(mode) ? /未能取得/ : /已变化或过期/, mode);
      assert.deepEqual(f.history(), []);
    }
  }
});

test('statistics read no title, body or evidence; handover and the model context retain neither side of this turn', t => {
  const f = pairedStatus(t);
  const seed = fromOwner(f, '私有任务名', at(1, 12)).commitment;
  let privateReads = 0;
  const item = (n, changes) => ({ ...seed, ...changes, id: 'c_' + n.toString(16).padStart(16, '0'),
    get goal() { privateReads++; throw new Error('no title access'); },
    get evidence() { privateReads++; throw new Error('no evidence access'); },
    get acceptance_condition() { privateReads++; throw new Error('no raw text'); } });
  f.tasks.list = () => [
    item(1, {}), item(2, { status: 'paused', next_check_at: null }),
    item(3, { status: 'waiting_user', next_check_at: null }),
    item(4, { recurrence: { kind: 'daily' } }), item(5, { status: 'waiting_external', watch: {} }),
    item(6, { status: 'blocked' }), item(7, { status: 'failed' }),
    item(8, { status: 'expired' }), item(9, { status: 'cancelled' }), item(10, { status: 'done' }),
    item(11, { expires_at: f.time }), item(12, { authorization: { explicit: true, revoked: true } }),
    item(13, { target_session: 'private:30003' }), item(14, { owner: 'owner:30003' }),
  ];
  const request = askStats(f);
  assert.deepEqual(f.rpc(request).inference.taskStats, { openTasks: 6, scheduledReminders: 1, sampledAt: f.time });
  assert.equal(f.rpc({ op: 'dialogConnect', resume: true }, 'new').state, 'busy');
  const res = finishStats(f, request, '按数量先安排一件。');
  assert.equal(res.dialog.messages.length, 2);
  assert.ok(res.dialog.messages.every(line => !line.shareId));
  assert.equal(privateReads, 0);
  const next = f.rpc({ op: 'dialogConnect', resume: true }, 'new');
  f.dialog.consent('授权对话接回 ' + next.code, f.time).committed();
  assert.deepEqual(f.rpc({ op: 'dialogRead' }, 'new').dialog.messages, []);
  assert.equal(f.rpc({ op: 'dialogRead' }).state, 'denied');
});

test('the statistics deadline never outlives the paired page; failed sampling cannot become zero counts', t => {
  const f = pairedStatus(t);
  const until = f.rpc({ op: 'dialogRead' }).until;
  f.tasks.list = () => { throw new Error('private sample failure'); };
  const failed = f.rpc(askStats(f));
  assert.equal(failed.inference, undefined);
  assert.match(failed.dialog.messages.at(-1).text, /重新核对/);
  assert.doesNotMatch(JSON.stringify(failed), /private sample failure/);
  f.tasks.list = () => [];
  f.time = until - 15000;
  const request = askStats(f);
  const result = f.rpc(request);
  assert.equal(result.inference.until, until);
  assert.deepEqual(result.inference.taskStats, { openTasks: 0, scheduledReminders: 0, sampledAt: f.time });
  f.time = until;
  assert.deepEqual(finishStats(f, request, '授权已过期'), { state: 'denied' });
});

test('QQ follow-up proposes only the just-confirmed DSH reminder; private buttons commit once', t => {
  const f = pairedStatus(t, true), items = [];
  const owner = createOwnerDialog({ ...f.options,
    workspace: { dialogSyncScope: f.dialog.syncScope, dialogMobile: f.dialog.mobile },
    outbox: { findByDedupe: () => null, async sendCommandReply(dedupeKey, prepare) {
      items.push({ ...prepare(), dedupeKey, createdAt: f.time });
    } } });
  const scope = f.dialog.syncScope(), id = f.createPaired();
  for (const [text, action, expected] of [['改成四点吧。', 'reschedule', at(1, 16)],
    ['提前十分钟提醒我。', 'reschedule', at(1, 15, 50)], ['刚才那个取消掉。', 'cancel', null]]) {
    const before = f.tasks.get(id);
    f.time += 2000;
    const marker = 'commitment-reply:' + f.turn().repeat(2);
    owner.mobile(scope, f.target, marker, f.time, text);
    const item = items.at(-1);
    assert.ok(item, text);
    // A preview can only be consumed by the currently claimed outbox row.
    assert.equal(owner.delivery(item), null);
    Object.assign(item, { id: items.length, state: 'sending' });
    assert.match(owner.delivery(item), /预览并点击确认/);
    assert.doesNotMatch(owner.delivery(item), /交报告|c_[a-f0-9]{16}/);
    const view = f.read();
    assert.equal(view.model, 'idle');
    const card = view.messages.at(-1).cards[0];
    assert.equal(card.action, action);
    assert.ok(card.ticket);
    owner.mobile(scope, f.target, marker, f.time, text);
    assert.deepEqual(f.read(), view);
    assert.deepEqual(f.tasks.get(id), before);
    const accept = { op: 'dialogDecide', ticket: card.ticket, turn: f.turn(), accept: true };
    assert.equal(f.rpc(accept).state, 'ready');
    const after = f.tasks.get(id);
    if (expected) assert.equal(after.next_check_at, expected);
    else assert.equal(after.status, 'cancelled');
    assert.equal(owner.delivery(item), null);
    f.rpc(accept);
    assert.deepEqual(f.tasks.get(id), after);
    assert.deepEqual(f.history(), []);
    assert.equal(f.read().sync.remaining, 8);
  }
  assert.equal(items.length, 3);
  assert.doesNotMatch(JSON.stringify(items), /交报告|c_[a-f0-9]{16}|改成四点|提前十分钟/);
});

test('QQ preview refuses stale timestamps, changed schedules, old peers and revoked approvals', t => {
  const f = pairedStatus(t, true), scope = f.dialog.syncScope(), id = f.createPaired();
  const propose = () => {
    let answer;
    f.dialog.mobile(scope, '改成四点吧', f.time, text => { answer = text; });
    return answer;
  };
  const initial = f.read();
  assert.match(propose(), /未生成预览/);
  assert.deepEqual(f.read(), initial);
  f.time += 2000;
  assert.match(propose(), /预览并点击确认/);
  const ticket = f.read().messages.at(-1).cards[0].ticket;
  const accept = () => ({ op: 'dialogDecide', ticket, accept: true, turn: f.turn() });
  assert.notEqual(f.rpc(accept(), 'different').state, 'ready');
  assert.equal(f.tasks.get(id).next_check_at, at(1, 15));
  f.dialog.endSync();
  assert.equal(propose(), undefined);
  f.rpc(accept());
  assert.equal(f.tasks.get(id).next_check_at, at(1, 15));
  const b = pairedStatus(t, true), other = b.createPaired();
  b.time += 2000;
  assert.ok(b.tasks.reschedule(other, { actor: 'workspace_owner', next_check_at: at(1, 19) }).ok);
  const previous = b.read();
  let answer;
  b.dialog.mobile(b.dialog.syncScope(), '刚才那个取消掉', b.time, text => { answer = text; });
  assert.match(answer, /未生成预览/);
  assert.deepEqual(b.read(), previous);
  assert.equal(b.tasks.get(other).next_check_at, at(1, 19));
});

test('ordinary watch detects visible task changes without exposing data or consuming the frame', t => {
  const f = pairedStatus(t);
  const id = f.createPaired();
  const initial = f.read();
  const request = { op: 'dialogWatch', revision: initial.revision, tasks: 'displayed-v1' };
  const expected = { state: 'watch', changed: false, until: f.rpc({ op: 'dialogRead' }).until };
  assert.deepEqual(f.rpc(request), expected);
  assert.ok(f.tasks.reschedule(id, { actor: 'workspace_owner', next_check_at: at(1, 19) }).ok);
  const get = f.tasks.get.bind(f.tasks);
  let reads = 0;
  f.tasks.get = key => { reads++; return get(key); };
  f.rpc(request, 'other');
  assert.equal(f.rpc({ ...request, tasks: 'counts-v1' }).state, 'denied');
  assert.equal(f.rpc({ ...request, id }).state, 'denied');
  assert.equal(reads, 0);
  for (let i = 0; i < 2; i++) assert.deepEqual(f.rpc(request), { ...expected, changed: true });
  assert.equal(reads, 2);
  const updated = f.read();
  assert.equal(updated.revision, initial.revision);
  assert.match(updated.messages.at(-1).cards[0].detail, /19:00/);
  assert.deepEqual(f.rpc(request), expected);
  assert.ok(f.tasks.cancel(id, { actor: 'workspace_owner' }).ok);
  assert.deepEqual(f.rpc(request), { ...expected, changed: true });
  assert.match(f.read().messages.at(-1).cards[0].detail, /已取消/);
  assert.deepEqual(f.rpc(request), expected);
  assert.deepEqual(f.history(), []);
});

test('watch reports expiration of a visible task answer once per refreshed view', t => {
  const f = pairedStatus(t);
  f.createPaired();
  assert.match(f.send('刚才那条提醒还在吗？').text, /进行中/);
  const request = { op: 'dialogWatch', revision: f.read().revision, tasks: 'displayed-v1' };
  assert.equal(f.rpc(request).changed, false);
  f.time += 30000;
  assert.equal(f.rpc(request).changed, true);
  assert.match(f.read().messages.at(-1).text, /过期或状态有变/);
  assert.equal(f.rpc(request).changed, false);
});
