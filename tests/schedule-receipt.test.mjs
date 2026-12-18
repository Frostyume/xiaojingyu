import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { createScheduleApprovals } from '../runtime/kernel/schedule-approvals.js';
import { scheduleProposalText, matchesScheduleProposal, proposalDelivered, scheduleReceipt } from '../runtime/kernel/schedule-receipt.js';
import { digestReceipt, proposeDigest } from '../runtime/kernel/owner-digest.js';
import { proposeWatch } from '../runtime/kernel/project-watch.js';

const start = new Date(2026, 11, 13, 8).getTime();
const first = start + 3600000;
const owner = 'owner:10001', session = 'private:10001';
const hash = id => createHash('sha256').update(session + '/' + id).digest('hex');
const formatTime = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const daily = { version: 1, goal: 'Daily', count: 3, first, eventId: hash('daily') };
const weekly = { version: 2, goal: 'Weekly', kind: 'weekly', acceptance: 'Report', count: 2, first, eventId: hash('weekly') };
const origin = id => 'commitment-reply:' + id;

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, at: start, online: true, gateway: '-901', view: { binding: 'a'.repeat(64),
    revision: 'v1', at: start, repos: [{ name: 'acme/demo', pulls: 4 }] } };
  const now = () => f.at;
  const github = () => f.view;
  const watch = proposeWatch({ github, text: '关注 GitHub acme/demo 的 PR 数变化，到今天 09:00，最多提醒 2 次',
    parseTime: () => first, eventId: hash('watch'), reference: start, now: start }).plan;
  assert.ok(watch);
  f.restart = () => {
    f.approvals = createScheduleApprovals(db, now);
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(_payload, item) {
      f.sending = item;
      return { message_id: f.gateway };
    } });
    f.tasks = new CommitmentService({ db, now, github, jobs: new JobQueue({ db, now }), transaction: fn => fn(),
      quietHours: { enabled: false }, outbox: f.outbox });
  };
  f.restart();
  f.pending = () => f.approvals.pending(owner, session);
  f.submit = async (kind = 'daily') => {
    const payload = { type: 'command_reply', owner };
    const eventId = hash(kind);
    if (kind === 'digest') {
      payload.text = proposeDigest({ text: '订阅待办 09:00 共 2 天', at: now(), reference: start, messageId: kind,
        eventId, owner, session, parseTime: () => first, formatTime, tasks: f.tasks, approvals: f.approvals, payload });
    } else {
      const plan = { daily, weekly, watch }[kind];
      const proposed = f.approvals.propose(owner, session, plan);
      assert.ok(proposed.ok);
      payload.approvals = [proposed.id];
      payload.text = scheduleProposalText(plan, proposed.code, formatTime);
    }
    await f.outbox.sendCommandReply(origin(eventId), () => ({ key: session, kind: 'commitment-reply', payload }));
    const pending = f.pending().find(item => item.body.plan.eventId === eventId);
    assert.ok(pending);
    return pending;
  };
  f.row = pending => f.outbox.findByDedupe(origin(pending.body.plan.eventId));
  f.input = pending => ({ pending, outbox: f.outbox, at: now(), reference: now(), eventId: hash('confirm'),
    messageId: 'confirm', formatTime });
  f.settle = (pending, receipt, patch = {}) => f.approvals.settle({ owner, session, eventId: hash('confirm'),
    code: pending.code, accept: true, tasks: f.tasks, github, scheduleReceipt: receipt, ...patch });
  f.jobCount = () => db.get("SELECT COUNT(*) AS n FROM jobs WHERE type='commitment' OR dedupe_key GLOB 'commitment:*'").n;
  return f;
}

test('Schedule receipt: private originals support each cadence after service restart, without duplicate tasks', async t => {
  for (const kind of ['daily', 'weekly', 'watch']) {
    const f = fixture(t);
    const firstProposal = await f.submit(kind);
    assert.equal(matchesScheduleProposal(f.sending, firstProposal, formatTime), true);
    f.at += 1000;
    f.restart();
    const [pending] = f.pending();
    assert.deepEqual(pending, firstProposal);
    assert.equal(proposalDelivered(f.input(pending)), true);
    const receipt = scheduleReceipt(f.input(pending));
    assert.deepEqual(receipt, { messageId: '-901', sentAt: start, reference: f.at });
    const result = f.settle(pending, receipt);
    assert.equal(result.ok, true, kind);
    assert.equal(result.task.source_event_id, hash(kind));
    assert.equal(f.settle(pending, receipt).ok, false);
    assert.equal(f.jobCount(), 1);
    assert.deepEqual(f.pending(), []);
    const audit = f.db.get("SELECT value FROM meta WHERE key GLOB 'whale-approval:*'").value;
    assert.equal(JSON.parse(audit).status, 'used');
    assert.equal(Object.hasOwn(JSON.parse(audit), 'body'), false);
  }
});

test('Schedule receipt: preserve exact original text, canonical Sunday and watch baseline', async t => {
  const f = fixture(t);
  const code = '012345';
  assert.equal(scheduleProposalText(daily, code, () => 'T'),
    '每日委托待确认，仅发到你的 QQ 私聊。\nDaily\n首次计划 T，之后每天同一时间，最多 3 次。静默时段顺延，错过多天只补一次。\n请在 10 分钟内且首次计划前回复“确认委托 012345”或“拒绝委托 012345”。');
  assert.equal(scheduleProposalText(weekly, code, () => 'T'),
    '长期目标待确认，仅在你的 QQ 私聊每周跟进。\nWeekly\n验收条件 Report\n首次计划 T，每周日，最多 2 次。静默时段顺延，错过多周只补一次。由你确认达成。\n请在 10 分钟内且首次计划前回复“确认委托 012345”或“拒绝委托 012345”。');
  const request = await f.submit('watch');
  assert.match(f.row(request).payload.text, /当前 4（.* 同步）。\n截止 .*最多 2 次/);
  f.at += 1000;
  f.view.revision = 'v2';
  assert.equal(f.settle(request, scheduleReceipt(f.input(request))).reason, 'watch_changed');
  assert.equal(f.jobCount(), 0);
});

test('Schedule receipt: delivered status covers the digest, but only its original receipt can approve it', async t => {
  const f = fixture(t);
  const pending = await f.submit('digest');
  f.at += 1000;
  assert.equal(proposalDelivered(f.input(pending)), true);
  assert.equal(scheduleReceipt(f.input(pending)), null);
  assert.equal(matchesScheduleProposal(f.row(pending), pending, formatTime), false);
  assert.equal(f.settle(pending, {}).ok, false);
  for (const id of [[71], 7.1, 0, '00', Number.MAX_SAFE_INTEGER + 1]) {
    const item = f.row(pending);
    item.result.message_id = id;
    const input = { ...f.input(pending), outbox: { findByDedupe: () => item } };
    assert.equal(proposalDelivered(input), false);
    assert.equal(digestReceipt(input), null);
    assert.equal(f.settle(pending, null, { digestReceipt: { messageId: id, sentAt: start, reference: f.at } }).ok, false);
  }
  for (const patch of [{ sentAt: start - 1 }, { reference: start }, { reference: f.at + 1 }]) {
    assert.equal(f.settle(pending, null, { digestReceipt: { ...digestReceipt(f.input(pending)), ...patch } }).ok, false);
  }
  assert.equal(f.settle(pending, null, { digestReceipt: digestReceipt(f.input(pending)) }).ok, true);
});

test('Schedule receipt: damaged ids and non-string codes are not eligible for list or confirmation', async t => {
  const f = fixture(t);
  const pending = await f.submit();
  f.at += 1000;
  for (const patch of [{ id: [pending.id] }, { id: 'bad' }, { code: [pending.code] }, { code: Number(pending.code) }]) {
    const broken = { ...pending, ...patch };
    f.db.run("UPDATE meta SET value=? WHERE key GLOB 'whale-approval:*'", JSON.stringify(broken));
    assert.deepEqual(f.pending(), []);
    assert.equal(proposalDelivered(f.input(broken)), false);
    assert.equal(scheduleReceipt(f.input(broken)), null);
    assert.equal(f.settle(pending, null, { accept: false }).ok, false);
  }
});

test('Schedule receipt: reject competing lists, changed scope, damaged receipts and unreadable records', async t => {
  const f = fixture(t);
  for (const kind of ['daily', 'weekly', 'watch', 'digest']) {
    const pending = await f.submit(kind);
    const row = f.row(pending);
    f.at += 1000;
    for (const change of [
      item => { item.payload.text = '待确认 ' + pending.code; },
      item => { item.payload.text += ' '; }, item => { item.payload.type = 'other'; },
      item => { item.payload.owner = 'owner:20002'; }, item => { item.key = 'private:20002'; },
      item => { item.id = 0; }, item => { item.kind = 'notice'; },
      item => { item.dedupeKey = origin(hash('list')); }, item => { item.payload.replyToMessageId = 5; },
      item => { item.payload.atUserId = '10001'; }, item => { item.payload.approvals.push(pending.id); },
      item => { item.payload.approvals[0] = 'another'; }, item => { item.state = 'sending'; },
      item => { item.state = 'pending'; }, item => { item.state = 'uncertain'; },
      item => { item.receiptConflict = true; }, item => { item.result = {}; },
      item => { item.result.message_id = 0; }, item => { item.result.message_id = '0'; },
      item => { item.result.message_id = 'abc'; }, item => { item.createdAt--; },
      item => { item.updatedAt++; }, item => { item.sentAt--; },
      item => { item.sentAt = item.updatedAt = f.at + 1; }
    ]) {
      const changed = structuredClone(row);
      change(changed);
      const input = { ...f.input(pending), outbox: { findByDedupe: () => changed } };
      assert.equal(proposalDelivered(input), false, String(change));
      assert.equal(scheduleReceipt(input), null);
    }
    const broken = { ...f.input(pending), outbox: { findByDedupe() { throw new Error('unavailable'); } } };
    assert.equal(proposalDelivered(broken), false);
    assert.equal(scheduleReceipt(broken), null);
  }
});

test('Schedule receipt: only a distinct confirmation event strictly after the gateway receipt is eligible', async t => {
  const f = fixture(t);
  const pending = await f.submit();
  const input = f.input(pending);
  assert.equal(scheduleReceipt(input), null);
  input.at += 2000;
  input.reference += 1000;
  assert.ok(scheduleReceipt(input));
  for (const patch of [
    { reference: start - 1 }, { reference: start }, { reference: input.at + 1 }, { reference: NaN },
    { messageId: 'daily', eventId: hash('daily') }, { messageId: '-901', eventId: hash('-901') },
    { messageId: 'different' }, { eventId: hash('unrelated') }, { messageId: '0', eventId: hash('0') },
    { messageId: ' ', eventId: hash(' ') }, { at: pending.expiresAt }, { at: start - 1 }
  ]) assert.equal(scheduleReceipt({ ...input, ...patch }), null);
});

test('Schedule receipt: settlement requires the bound, current proof from the same SQLite outbox', async t => {
  const f = fixture(t);
  const one = await f.submit();
  const two = await f.submit('weekly');
  f.at += 1000;
  const valid = scheduleReceipt(f.input(one));
  assert.ok(valid);
  for (const fake of [undefined, null, { ...valid }, scheduleReceipt(f.input(two))]) {
    assert.equal(f.settle(one, fake).ok, false);
  }
  assert.equal(f.settle(one, valid, { eventId: hash('other') }).ok, false);
  const other = fixture(t);
  const stranger = scheduleReceipt({ ...f.input(one), outbox: { db: other.db, findByDedupe: () => f.row(one) } });
  assert.equal(f.settle(one, stranger).ok, false);
  f.db.run('UPDATE outbox SET result_json=? WHERE id=?', JSON.stringify({ message_id: 908 }), f.row(one).id);
  assert.equal(f.settle(one, valid).ok, false);
  assert.equal(f.jobCount(), 0);
  assert.equal(f.pending().length, 2);
});

test('Schedule receipt: rejection needs no approval receipt and never creates a task', async t => {
  const f = fixture(t);
  f.online = false;
  for (const kind of ['daily', 'weekly', 'watch', 'digest']) {
    const pending = await f.submit(kind);
    f.at += 1000;
    assert.equal(proposalDelivered(f.input(pending)), false);
    assert.equal(f.settle(pending, null).ok, false);
    assert.deepEqual(f.settle(pending, null, { accept: false }), { ok: true, task: null });
    assert.equal(f.pending().length, 0);
  }
  assert.equal(f.jobCount(), 0);
});

test('Schedule receipt: observed TTL and earlier first run remain expired across clock rollback and restart', async t => {
  for (const cause of ['ttl', 'first', 'settle']) {
    const f = fixture(t);
    const plan = { ...daily, first: cause === 'first' ? start + 5000 : first };
    const offered = f.approvals.propose(owner, session, plan);
    const [pending] = f.pending();
    const other = f.approvals.propose('owner:20002', 'private:20002', daily);
    const foreign = f.approvals.pending('owner:20002', 'private:20002')[0];
    f.db.run('INSERT INTO meta VALUES(?,?)', 'whale-approval:unrelated', JSON.stringify(pending));
    f.db.run('INSERT INTO meta VALUES(?,?)', 'unrelated', 'untouched');
    f.at = Math.min(plan.first, pending.expiresAt);
    if (cause === 'settle') assert.equal(f.settle(pending, null, { accept: false }).ok, false);
    else f.db.transaction(() => assert.deepEqual(f.pending(), []));
    f.at = start + 1000;
    f.restart();
    assert.deepEqual(f.pending(), []);
    assert.equal(f.settle(pending, null, { accept: false }).ok, false);
    const rows = f.db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-approval:*'");
    const audit = rows.filter(row => row.key !== 'whale-approval:unrelated').map(row => JSON.parse(row.value));
    const expired = audit.find(row => row.id === offered.id);
    assert.equal(expired.status, 'expired');
    assert.equal(Object.hasOwn(expired, 'body'), false);
    assert.deepEqual(audit.find(row => row.id === other.id), foreign);
    assert.equal(rows.find(row => row.key === 'whale-approval:unrelated').value, JSON.stringify(pending));
    assert.equal(f.db.get("SELECT value FROM meta WHERE key='unrelated'").value, 'untouched');
  }
});

test('Schedule receipt: failed task and approval commit roll back together, permitting a verified retry', async t => {
  const f = fixture(t);
  const pending = await f.submit();
  f.at += 1000;
  const receipt = scheduleReceipt(f.input(pending));
  f.db.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON meta WHEN OLD.key GLOB 'whale-approval:*' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  assert.throws(() => f.settle(pending, receipt), /fixture failure/);
  assert.equal(f.jobCount(), 0);
  assert.equal(f.pending().length, 1);
  f.db.exec('DROP TRIGGER interrupt');
  f.restart();
  assert.equal(f.settle(pending, scheduleReceipt(f.input(pending))).ok, true);
  assert.equal(f.jobCount(), 1);
});
