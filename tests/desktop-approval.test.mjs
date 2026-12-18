import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { createScheduleApprovals } from '../runtime/kernel/schedule-approvals.js';
import { desktopDailyGoal, scheduleReceipt, scheduleProposalText } from '../runtime/kernel/schedule-receipt.js';
import { createProposalWorkspace } from '../runtime/kernel/workspace-proposal.js';

const owner = 'owner:10001', session = 'private:10001';
const start = new Date(2026, 11, 16, 10).getTime();
const stamp = text => createHash('sha256').update(text).digest('hex');
function formatTime(at) {
  const d = new Date(at), pad = n => String(n).padStart(2, '0');
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-') + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: start, online: true, sent: [] };
  let running = false, seq = 0;
  const now = () => f.time;
  const runCommand = fn => {
    running = true;
    try { return fn(); } finally { running = false; }
  };
  const transaction = fn => running ? fn() : db.transaction(() => runCommand(fn));
  const outbox = f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
    f.sent.push(payload.text);
    return { message_id: String(8000 + item.id) };
  } });
  const tasks = f.tasks = new CommitmentService({ db, now, transaction, jobs: new JobQueue({ db, now }),
    outbox, quietHours: { enabled: false }, notify() { assert.fail('unexpected notification'); } });
  const approvals = f.approvals = createScheduleApprovals(db, now, transaction);
  f.propose = async (extra = {}) => {
    const plan = { version: 1, eventId: stamp(session + '/' + ++seq), goal: '整理资料',
      first: start + 3600000, count: 3, ...extra };
    const p = approvals.propose(owner, session, plan);
    assert.ok(p.ok);
    const key = 'commitment-reply:' + plan.eventId;
    await outbox.sendCommandReply(key, () => ({ key: session, kind: 'commitment-reply',
      payload: { type: 'command_reply', owner, text: scheduleProposalText(plan, p.code, formatTime), approvals: [p.id] } }));
    return { ...p, plan, row: outbox.findByDedupe(key) };
  };
  f.preview = () => approvals.desktopPreview({ owner, session, outbox, formatTime });
  f.current = proof => approvals.desktopCurrent({ owner, session, proof });
  f.decide = (proof, accept = true, extra = {}) => approvals.desktopDecide({
    owner, session, proof, accept, eventId: stamp('desktop/' + ++seq), tasks, ...extra });
  f.workspace = () => createProposalWorkspace({ db, owner: () => owner, target: () => session,
    allowed: () => true, approvalSource: { approvals, outbox }, now, formatTime, tasks, runCommand, invalidate() {} });
  f.audit = () => JSON.parse(db.get("SELECT value FROM meta WHERE key GLOB 'whale-approval:*'").value);
  return f;
}

test('desktop approval: only complete and displayable daily originals with a gateway receipt', async t => {
  for (const goal of [null, '', ' 资料', 'a'.repeat(201), '口 令', '授 权', '确‐认 委托', '领取验证码',
    '授-权', '确认码 abcdefabcdef', 'API_KEY=example', 'Bearer example', 'password: example', 'https://test@example.invalid',
    '备份 １２３４５６', '审核 123 456', 'abc\n后续', '[CQ:at]', 'a\u200db', 'a\u2028b', 'a\ufe0fb']) {
    assert.equal(desktopDailyGoal(goal), false, String(goal));
  }
  assert.equal(desktopDailyGoal('账'.repeat(200)), true);
  const f = fixture(t);
  f.online = false;
  const original = await f.propose();
  assert.deepEqual(f.preview(), []);
  f.online = true;
  await f.outbox.drain(5);
  await f.propose({ version: 2, kind: 'weekly', acceptance: '检查结果' });
  await f.propose({ goal: '帮助授权' });
  await f.propose({ goal: '事项', extra: true });
  await f.propose({ first: start + 60001 });
  const rows = f.preview();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual(Object.keys(row).sort(), ['count', 'expiresAt', 'first', 'goal', 'id', 'proof']);
  assert.match(row.id, /^[a-f0-9]{32}$/);
  assert.notEqual(row.id, f.preview()[0].id);
  assert.equal(row.goal, original.plan.goal);
  assert.equal(row.first, '2026-12-16 11:00');
  assert.equal(row.count, 3);
  assert.equal(row.expiresAt, start + 600000);
  assert.equal(JSON.stringify(row.proof), '{}');
  assert.equal(Object.isFrozen(row.proof), true);
  f.db.run('UPDATE outbox SET result_json=? WHERE id=?', '{"message_id":"0"}', original.row.id);
  assert.deepEqual(f.preview(), []);
});

test('desktop approval: accepts once, records independent DSH decision and the original QQ item', async t => {
  const f = fixture(t), p = await f.propose(), [row] = f.preview(), [other] = f.preview();
  assert.ok(f.current(row.proof));
  const eventId = stamp('independent-decision');
  const { ok, task } = f.decide(row.proof, true, { eventId });
  assert.ok(ok);
  assert.match(task.id, /^c_[a-f0-9]{16}$/);
  assert.deepEqual(f.tasks.get(task.id), task);
  assert.equal(task.goal, p.plan.goal);
  assert.equal(task.source_event_id, p.plan.eventId);
  assert.equal(task.target_session, session);
  assert.equal(task.authorization.source, 'dsh_daily_confirmed');
  assert.equal(task.recurrence.kind, 'daily');
  assert.equal(task.recurrence.anchor, p.plan.first);
  assert.equal(task.recurrence.count, 3);
  const audit = f.audit();
  assert.equal(audit.status, 'used');
  assert.equal(audit.taskId, task.id);
  assert.equal(audit.eventId, eventId);
  assert.equal(audit.source, 'dsh_daily_confirmed');
  assert.equal(f.current(other.proof), false);
  assert.equal(f.decide(other.proof, false).ok, false);
  assert.equal(f.decide(row.proof).ok, false);
  assert.deepEqual(f.preview(), []);
  assert.equal(f.tasks.list().length, 1);
  assert.equal(f.sent.length, 1);
});

test('desktop approval: no serialized, wrong owner, reused, cross-instance or direct-create shortcut', async t => {
  const f = fixture(t), p = await f.propose(), [{ proof, id }] = f.preview();
  for (const fake of [null, id, p.code, structuredClone(proof), Object.freeze({})]) {
    assert.equal(f.decide(fake, false).ok, false);
    assert.equal(f.decide(fake).ok, false);
  }
  for (const extra of [{ owner: 'owner:10002' }, { session: 'private:10002' }, { tasks: {} }]) {
    assert.equal(f.decide(proof, true, extra).ok, false);
  }
  assert.equal(f.decide(proof, 'false').ok, false);
  const restarted = createScheduleApprovals(f.db, () => f.time);
  assert.equal(restarted.desktopCurrent({ owner, session, proof }), false);
  assert.equal(f.decide(f.preview()[0].proof, false, { eventId: p.plan.eventId }).ok, false);
  assert.equal(f.decide(f.preview()[0].proof, false, { eventId: 'short' }).ok, false);
  const forged = f.tasks.create({ owner, target_session: session, goal: p.plan.goal, source_event_id: p.plan.eventId,
    authorization: { explicit: true, granted_by: 'user', scope: 'this_item', source: 'dsh_daily_confirmed' },
    next_check_at: p.plan.first, recurrence: { kind: 'daily', count: 3, approval: p.id },
    notification_budget: { explicitReminders: 3 } });
  assert.equal(forged.created, false);
  assert.deepEqual(f.decide(proof, false), { ok: true, task: null });
  assert.equal(f.audit().status, 'rejected');
  assert.equal(f.decide(proof).ok, false);
  assert.equal(f.tasks.list().length, 0);
});

test('desktop approval: original QQ confirmation still needs a later QQ message and its own proof', async t => {
  const f = fixture(t), p = await f.propose(), [{ proof }] = f.preview();
  const messageId = 'qq-confirm', eventId = stamp(session + '/' + messageId);
  const receipt = () => scheduleReceipt({ pending: f.approvals.pending(owner, session)[0], outbox: f.outbox,
    reference: f.time, eventId, messageId, at: f.time, formatTime });
  const settle = candidate => f.approvals.settle({ owner, session, code: p.code, accept: true,
    eventId, tasks: f.tasks, scheduleReceipt: candidate }, proof);
  assert.equal(receipt(), null);
  assert.equal(settle(proof).ok, false);
  f.time += 2000;
  const valid = receipt();
  assert.ok(valid);
  assert.equal(settle({ ...valid }).ok, false);
  const response = settle(valid);
  assert.equal(response.task.authorization.source, 'qq_daily_confirmed');
  assert.equal(f.current(proof), false);
  assert.equal(f.decide(proof).ok, false);
  assert.equal(f.tasks.list().length, 1);
});

test('desktop approval: changed approval or gateway original invalidates acceptance and rejection', async t => {
  for (const sql of [
    'UPDATE outbox SET result_json=\'{"message_id":"99999"}\'',
    "UPDATE outbox SET state='pending'",
    "UPDATE outbox SET payload_json=json_set(payload_json,'$.text','另一份申请')",
    "UPDATE outbox SET key='private:10002'",
    'UPDATE outbox SET id=id+30',
    "UPDATE meta SET value=json_set(value,'$.body.plan.count',4) WHERE key GLOB 'whale-approval:*'",
  ]) {
    const f = fixture(t);
    await f.propose();
    const [a] = f.preview(), [b] = f.preview(), [c] = f.preview();
    f.db.run(sql);
    assert.equal(f.current(a.proof), false, sql);
    assert.equal(f.decide(b.proof).ok, false, sql);
    assert.equal(f.decide(c.proof, false).ok, false, sql);
    assert.equal(f.tasks.list().length, 0);
    assert.equal(f.audit().status, 'pending');
  }
});

test('desktop approval: earliest deadline and clock rollback cannot revive a seen stale proof', async t => {
  for (const delay of [60000, 3600000]) {
    const f = fixture(t);
    await f.propose({ first: start + delay });
    const [row] = f.preview();
    assert.equal(row.expiresAt, start + Math.min(delay, 600000));
    f.time = row.expiresAt - 1;
    assert.equal(f.current(row.proof), true);
    f.time++;
    assert.equal(f.current(row.proof), false);
    f.time = start;
    assert.equal(f.decide(row.proof).ok, false);
    assert.deepEqual(f.preview(), []);
  }
  const f = fixture(t);
  await f.propose();
  const [{ proof }] = f.preview();
  f.time += 2000;
  assert.ok(f.current(proof));
  f.time--;
  assert.equal(f.current(proof), false);
  f.time += 2000;
  assert.equal(f.decide(proof).ok, false);
});

test('desktop approval: receipt replaced during commit rolls back both audit and job', async t => {
  const f = fixture(t);
  await f.propose();
  const [{ proof }] = f.preview();
  f.db.run("CREATE TEMP TRIGGER swap_receipt AFTER UPDATE OF value ON meta WHEN NEW.key GLOB 'whale-approval:*' " +
    "BEGIN UPDATE outbox SET state='pending'; END");
  assert.throws(() => f.decide(proof), /桌面审批已变化/);
  assert.equal(f.tasks.list().length, 0);
  assert.equal(f.db.get('SELECT count(*) AS n FROM jobs').n, 0);
  assert.equal(f.audit().status, 'pending');
  assert.equal(f.decide(proof).ok, false);
  f.db.run('DROP TRIGGER swap_receipt');
  assert.throws(() => f.decide(f.preview()[0].proof, true, {
    tasks: { db: f.db, create: () => ({ created: true, commitment: null }) },
  }), /桌面委托登记未核实/);
  assert.equal(f.audit().status, 'pending');
  assert.equal(f.decide(f.preview()[0].proof).ok, true);
});

test('desktop approval: real workspace uses one page grant with no internal proof in either direction', async t => {
  for (const accept of [true, false]) {
    const f = fixture(t);
    await f.propose();
    const workspace = f.workspace();
    const send = body => workspace.execute('test-page', body, f.time + 5000, () => true);
    const grant = send({ op: 'proposalConnect' });
    assert.equal(grant.state, 'pending');
    f.time += 2000;
    workspace.consent('授权单次审批 ' + grant.code, f.time, 'qq-grant').committed();
    const { proposal } = send({ op: 'proposalRead' });
    const [row] = proposal.rows;
    assert.deepEqual(Object.keys(row).sort(), ['count', 'expiresAt', 'first', 'goal', 'id']);
    const request = { op: 'proposalDecide', id: row.id, turn: 'b'.repeat(32), accept };
    const result = send(request);
    assert.equal(result.state, 'decided');
    assert.equal(result.accept, accept);
    assert.equal(result.taskId, accept ? f.tasks.list()[0].id : null);
    assert.equal(send(request).state, 'denied');
    assert.equal(f.tasks.list().length, accept ? 1 : 0);
  }
});
