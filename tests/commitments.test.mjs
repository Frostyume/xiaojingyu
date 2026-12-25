import { delegateTomorrow } from '../runtime/kernel/tomorrow-delegation.js';
import { openWorkspace } from './whale-browser.mjs';
import { apply as applyWorkspace } from '../integrations/dsh/whale-workspace/lib/index.js';
import test from 'node:test';
import { createConfigWriter } from '../runtime/kernel/config-store.js';
import { createWorkspaceApps } from '../runtime/kernel/workspace-apps.js';
import { atomicWriteJson } from '../runtime/kernel/state-file.js';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, parseDelegationTime } from '../runtime/kernel/owner-commitments.js';
import { openDatabase, pruneDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import {
  createCommitmentService,
  commitmentsEnabled,
  COMMITMENT_KIND
} from '../runtime/kernel/commitments.js';

const DAY = 24 * 3600 * 1000;
const PREFIX = 'commitment:';

let seq = 0;

function at(dayOffset, hour, minute = 0) {
  return new Date(2026, 10, 2 + dayOffset, hour, minute, 0, 0).getTime();
}

function input(overrides = {}) {
  return {
    owner: 'owner:10001',
    target_session: 'private:10001',
    goal: '周五要交的项目',
    acceptance_condition: '用户确认已提交',
    source_event_id: `evt-${++seq}`,
    authorization: {
      explicit: true,
      granted_by: 'user',
      source: 'user_request',
      scope: 'this_item',
      allow_optional_care: true
    },
    kind: COMMITMENT_KIND.EXPLICIT_REMINDER,
    next_check_at: at(0, 20),
    expires_at: at(7, 0),
    notification_budget: { optionalCarePerDay: 1, explicitReminders: 1 },
    ...overrides
  };
}

function setup({ quietHours = { enabled: false }, enabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitments-'));
  const file = path.join(dir, 'test.db');
  const db = openDatabase({ file });
  let now = at(0, 10);
  const clock = () => now;
  const jobs = new JobQueue({ db, now: clock, logger: () => {} });
  const calls = [];
  const notify = async (payload) => { calls.push(payload); return { ok: true }; };
  const hooks = {};
  const service = createCommitmentService({
    cfg: { simulation: { commitments: { enabled } } },
    db,
    jobs,
    now: clock,
    notify,
    quietHours,
    hooks
  });
  return {
    dir, file, db, jobs, service, calls, hooks,
    setNow: (t) => { now = t; },
    advance: (ms) => { now += ms; },
    cleanup: () => {
      try { db.close(); } catch { /* 已关闭 */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('开关默认关闭，显式开启后才创建服务', () => {
  assert.equal(commitmentsEnabled({}), false);
  assert.equal(commitmentsEnabled({ simulation: {} }), false);
  assert.equal(commitmentsEnabled({ simulation: { commitments: { enabled: false } } }), false);
  assert.equal(commitmentsEnabled({ simulation: { commitments: { enabled: true } } }), true);

  const env = setup({ enabled: false });
  try {
    assert.equal(env.service, null);
  } finally {
    env.cleanup();
  }
});

test('建立、改期、取消、完成；普通倾诉与无证据完成被拒', async () => {
  const env = setup();
  try {
    const denied = env.service.create(input({ authorization: { explicit: false, source: 'vent' } }));
    assert.equal(denied.created, false);
    assert.equal(denied.reason, 'not_explicit_delegation');
    assert.equal(env.jobs.listByDedupePrefix(PREFIX).length, 0);

    const created = env.service.create(input({ source_event_id: 'evt-main', next_check_at: at(0, 12) }));
    assert.equal(created.created, true);
    assert.equal(created.commitment.status, 'active');
    assert.equal(created.commitment.schedule_version, 1);
    const id = created.commitment.id;

    // 改期：旧调度版本作废，新时间之前不发送。
    env.setNow(at(0, 11));
    const moved = env.service.reschedule(id, { next_check_at: at(0, 13), reason: '用户说延后' });
    assert.equal(moved.ok, true);
    assert.equal(moved.commitment.schedule_version, 2);
    assert.equal(env.service.get(id).next_check_at, at(0, 13));
    assert.equal(env.jobs.findByDedupe(`${PREFIX}${id}:v1`).state, 'cancelled');

    env.setNow(at(0, 12, 30));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 0);
    env.setNow(at(0, 13));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].kind, COMMITMENT_KIND.EXPLICIT_REMINDER);
    assert.equal(env.service.get(id).status, 'waiting_user');

    // 取消：到点不再发送。
    const cancelled = env.service.create(input({ source_event_id: 'evt-cancel', next_check_at: at(0, 14) })).commitment;
    env.setNow(at(0, 13, 30));
    assert.equal(env.service.cancel(cancelled.id, { reason: '用户说别问了' }).ok, true);
    env.setNow(at(0, 14));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);
    assert.equal(env.service.get(cancelled.id).status, 'cancelled');

    // 完成：用户确认。
    const confirmed = env.service.create(input({ source_event_id: 'evt-done', next_check_at: at(0, 16) })).commitment;
    env.setNow(at(0, 15));
    const done = env.service.complete(confirmed.id, {
      evidence: { source: 'user_confirmation', message_id: 'm-1' }
    });
    assert.equal(done.ok, true);
    assert.equal(env.service.get(confirmed.id).status, 'done');
    env.setNow(at(0, 16));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);
    assert.notEqual(await env.service.handleJob(env.jobs.latestByDedupePrefix(`${PREFIX}${confirmed.id}:`)), 'notified');
    assert.equal(env.calls.length, 1);

    // 完成：工具回执。
    const receipt = env.service.create(input({ source_event_id: 'evt-receipt', next_check_at: at(0, 17) })).commitment;
    assert.equal(env.service.complete(receipt.id, {
      evidence: { source: 'tool_receipt', receipt_id: 'r-9', tool: 'git' }
    }).ok, true);

    // 模型自述不算证据，只记一次拒绝。
    const claim = env.service.create(input({ source_event_id: 'evt-claim', next_check_at: at(0, 18) })).commitment;
    const rejected = env.service.complete(claim.id, { evidence: { source: 'model_claim' }, actor: 'model' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'evidence_required');
    assert.equal(env.service.get(claim.id).status, 'active');
    assert.equal(env.service.get(claim.id).completion_claims_rejected, 1);

    const stats = env.service.stats();
    assert.equal(stats.completionClaimsRejected, 1);
    assert.equal(stats.completedWithoutEvidence, 0);
  } finally {
    env.cleanup();
  }
});

test('重启后恢复承诺与调度', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitments-restart-'));
  const file = path.join(dir, 'test.db');
  let now = at(0, 10);
  const clock = () => now;
  const cfg = { simulation: { commitments: { enabled: true } } };
  const calls = [];
  const notify = async (payload) => { calls.push(payload); return { ok: true }; };
  let db = openDatabase({ file });
  let jobs = new JobQueue({ db, now: clock, logger: () => {} });
  let service = createCommitmentService({ cfg, db, jobs, now: clock, notify });
  try {
    const created = service.create(input({ source_event_id: 'evt-restart', next_check_at: at(0, 20) }));
    assert.equal(created.created, true);
    const id = created.commitment.id;

    db.close();
    db = openDatabase({ file });
    jobs = new JobQueue({ db, now: clock, logger: () => {} });
    service = createCommitmentService({ cfg, db, jobs, now: clock, notify });

    assert.equal(service.get(id).status, 'active');
    now = at(0, 20);
    await jobs.runDue();
    assert.equal(calls.length, 1);
    assert.equal(service.get(id).status, 'waiting_user');
  } finally {
    try { db.close(); } catch { /* 已关闭 */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('重复消息不重复建任务', () => {
  const env = setup();
  try {
    const first = env.service.create(input({ source_event_id: 'evt-dup' }));
    const second = env.service.create(input({ source_event_id: 'evt-dup', goal: '同一件事的另一句转述' }));
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.reason, 'duplicate');
    assert.equal(second.commitment.id, first.commitment.id);
    assert.equal(env.service.list().length, 1);
    assert.equal(env.jobs.listByDedupePrefix(PREFIX).length, 1);
  } finally {
    env.cleanup();
  }
});

test('旧版本任务晚到被拦', async () => {
  const env = setup();
  try {
    const created = env.service.create(input({ source_event_id: 'evt-stale', next_check_at: at(0, 12) })).commitment;
    const staleJob = env.jobs.latestByDedupePrefix(`${PREFIX}${created.id}:`);

    env.setNow(at(0, 11));
    const moved = env.service.reschedule(created.id, { next_check_at: at(0, 13), reason: '改到一点' });
    assert.equal(moved.ok, true);
    assert.equal(await env.service.handleJob(staleJob), 'stale_version');
    assert.equal(env.calls.length, 0);

    env.setNow(at(0, 13));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);
    assert.equal(env.service.get(created.id).status, 'waiting_user');
  } finally {
    env.cleanup();
  }
});

test('取消与发送并发时未发动作被拦', async () => {
  const env = setup();
  try {
    const created = env.service.create(input({ source_event_id: 'evt-race', next_check_at: at(0, 12) })).commitment;
    env.setNow(at(0, 12));
    env.hooks.beforeNotify = async () => {
      env.service.cancel(created.id, { reason: '并发取消' });
    };

    await env.jobs.runDue();
    assert.equal(env.calls.length, 0);
    assert.equal(env.service.get(created.id).status, 'cancelled');
  } finally {
    env.cleanup();
  }
});

test('用户没回就停止等待，不重复催促', async () => {
  const env = setup();
  try {
    const created = env.service.create(input({ source_event_id: 'evt-noreply', next_check_at: at(0, 12) })).commitment;
    env.setNow(at(0, 12));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);
    assert.equal(env.service.get(created.id).status, 'waiting_user');

    env.advance(3 * DAY);
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);

    const job = env.jobs.latestByDedupePrefix(`${PREFIX}${created.id}:`);
    assert.match(await env.service.handleJob(job), /^skipped:waiting_user$/);
    assert.equal(env.calls.length, 1);
  } finally {
    env.cleanup();
  }
});

test('静默时段冲突在建立时说明并顺延', async () => {
  const env = setup({ quietHours: { enabled: true, start: '23:00', end: '08:00' } });
  try {
    const created = env.service.create(input({ source_event_id: 'evt-quiet', next_check_at: at(0, 23, 30) }));
    assert.equal(created.created, true);
    assert.equal(created.warnings.length, 1);
    assert.equal(created.warnings[0].code, 'quiet_hours_conflict');
    assert.match(created.warnings[0].message, /静默时段/);
    assert.equal(created.commitment.requested_next_check_at, at(0, 23, 30));
    assert.equal(created.commitment.next_check_at, at(1, 8, 0));

    env.setNow(at(0, 23, 30));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 0);
    env.setNow(at(1, 8, 0));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 1);
  } finally {
    env.cleanup();
  }
});

test('显式提醒不被可选关心预算吞掉', async () => {
  const env = setup();
  const optionalAuth = {
    explicit: true,
    granted_by: 'user',
    source: 'user_request',
    scope: 'this_item',
    allow_optional_care: true
  };
  try {
    const a = env.service.create(input({
      source_event_id: 'evt-opt-a',
      kind: COMMITMENT_KIND.OPTIONAL_FOLLOWUP,
      next_check_at: at(0, 12),
      authorization: optionalAuth
    })).commitment;
    const b = env.service.create(input({
      source_event_id: 'evt-opt-b',
      kind: COMMITMENT_KIND.OPTIONAL_FOLLOWUP,
      next_check_at: at(0, 12, 5),
      authorization: optionalAuth
    })).commitment;
    const c = env.service.create(input({
      source_event_id: 'evt-explicit-c',
      kind: COMMITMENT_KIND.EXPLICIT_REMINDER,
      next_check_at: at(0, 12, 10)
    })).commitment;

    env.setNow(at(0, 12, 10));
    await env.jobs.runDue();

    assert.equal(env.calls.length, 2);
    assert.deepEqual(env.calls.map((item) => item.commitment_id), [a.id, c.id]);
    assert.equal(env.calls.filter((item) => item.kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP).length, 1);

    const deferred = env.service.get(b.id);
    assert.equal(deferred.status, 'active');
    assert.ok(deferred.next_check_at > at(0, 12, 10));
    assert.equal(env.service.get(c.id).status, 'waiting_user');
  } finally {
    env.cleanup();
  }
});

test('完成后不再提醒', async () => {
  const env = setup();
  try {
    const created = env.service.create(input({ source_event_id: 'evt-done-stop', next_check_at: at(0, 12) })).commitment;
    const done = env.service.complete(created.id, {
      evidence: { source: 'user_confirmation', message_id: 'm-done' }
    });
    assert.equal(done.ok, true);
    assert.equal(env.jobs.findByDedupe(`${PREFIX}${created.id}:v1`).state, 'cancelled');

    env.setNow(at(0, 12));
    await env.jobs.runDue();
    assert.equal(env.calls.length, 0);

    const job = env.jobs.latestByDedupePrefix(`${PREFIX}${created.id}:`);
    const outcome = await env.service.handleJob(job);
    assert.notEqual(outcome, 'notified');
    assert.equal(env.calls.length, 0);
    assert.equal(env.service.get(created.id).status, 'done');
  } finally {
    env.cleanup();
  }
});

test('a failed reschedule does not orphan the previous schedule, case-sensitive ids stay independent', t => {
  const env = setup();
  t.after(env.cleanup);
  const { service, jobs } = env;
  service.create(input({ id: 'Case_1' }));
  assert.equal(service.create(input({ id: 'case_1' })).created, true);
  const enqueue = jobs.enqueue.bind(jobs);
  jobs.enqueue = () => { throw new Error('fixture write failure'); };
  assert.throws(() => service.reschedule('Case_1', { next_check_at: at(1, 11) }), /fixture/);
  jobs.enqueue = enqueue;
  assert.equal(jobs.findByDedupe('commitment:Case_1:v1').state, 'pending');
  assert.equal(service.cancel('Case_1').ok, true);
  assert.equal(service.get('case_1').status, 'active');
  assert.equal(jobs.findByDedupe('commitment:case_1:v1').state, 'pending');
  assert.equal(service.create(input({ next_check_at: null })).created, false);
  assert.equal(service.create(input({ authorization: { explicit: true, revoked: true } })).created, false);
});

test('paused and waiting items survive retention, terminal tasks follow normal retention', async t => {
  const env = setup();
  t.after(env.cleanup);
  const a = env.service.create(input({ next_check_at: at(0, 11) })).commitment;
  const b = env.service.create(input({ next_check_at: at(0, 12) })).commitment;
  const c = env.service.create(input({ next_check_at: at(0, 13) })).commitment;
  env.service.pause(b.id);
  env.service.cancel(c.id);
  env.setNow(at(0, 11));
  await env.jobs.runDue(10);
  pruneDatabase(env.db, { retentionDays: 1, now: at(3, 11), pendingReminderIds: [] });
  assert.equal(env.service.get(a.id).status, 'waiting_user');
  assert.equal(env.service.get(b.id).status, 'paused');
  assert.equal(env.service.get(c.id), null);
  env.setNow(at(3, 11));
  assert.equal(env.service.resume(b.id).reason, 'new_time_required');
  assert.equal(env.service.resume(b.id, { next_check_at: at(4, 11) }).ok, true);
});

test('uncertain, absent and contradictory outcomes never spend a successful notification', async t => {
  const env = setup();
  t.after(env.cleanup);
  for (const [i, result] of [undefined, { ok: false }, { ok: true, state: 'uncertain' }, { ok: false, state: 'sent' }].entries()) {
    const task = env.service.create(input({ next_check_at: at(0, 11, i) })).commitment;
    env.service.notify = async () => result;
    env.setNow(at(0, 11, i));
    await env.jobs.runDue(1);
    const after = env.service.get(task.id);
    assert.equal(after.status, 'blocked');
    assert.equal(after.last_notified_at, null);
    assert.equal(after.notification_budget.explicitRemindersSent, 0);
  }
});

function ownerFixture(t, controls, persona) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-owner-delegations-'));
  const file = path.join(dir, 'test.db');
  const cfg = { ownerQQ: '10001', simulation: { commitments: { enabled: true } } };
  const workspaceApps = controls?.(cfg, dir);
  const delivered = [];
  let paper = null, calendar = null, github = null, settings = null;
  let service, db, jobs, outbox, time = at(0, 10), sequence = 0, ready = true, delay = 0;
  function restart() {
    db?.close();
    db = openDatabase({ file });
    jobs = new JobQueue({ db, now: () => time });
    outbox = new Outbox({
      db, now: () => time, isReady: () => ready,
      deliver: async (payload, item) => {
        const privateBody = guardDelegationDelivery(service, item);
        delivered.push({ kind: item.kind, text: privateBody ?? payload.text });
        return { message_id: String(900000 + delivered.length) };
      },
    });
    service = bindOwnerCommitments({
      cfg, db, jobs, outbox, workspaceApps, memoryOptions: workspaceApps?.memoryOptions, mailOptions: workspaceApps?.mailOptions, documentLibrary: workspaceApps?.documentLibrary,
      buildAccess: workspaceApps?.buildAccess, projectPaperPolicy: workspaceApps?.projectPaperPolicy,
      persona,
      notificationSource: () => settings,
      calendar: () => calendar, papers: () => paper, github: (challenge, selection) => typeof github === 'function' ? github(challenge, selection) : github, available: () => true, quietDelay: () => delay,
      quietHours: { enabled: false }, now: () => time, requireAuthorization: true,
    });
  }
  restart();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const send = (text, extra = {}) => service.handle({
    kind: 'private', key: 'private:10001', messageId: String(++sequence),
    event: { user_id: '10001', message_type: 'private', time: Math.floor(time / 1000), message: [{ type: 'text', data: { text } }] }, ...extra,
  });
  return {
    cfg, delivered, restart, send, settings(value) { settings = value; }, calendar(value) { calendar = value; }, papers(value) { paper = value; }, github(value) { github = value; },
    get service() { return service; }, get outbox() { return outbox; }, get jobs() { return jobs; },
    setTime(value) { time = value; }, advance(ms) { time += ms; }, ready(value) { ready = value; }, quiet(value) { delay = value; },
    notifications: () => delivered.filter(row => row.kind === 'commitment'),
  };
}

test('QQ owner commands require an original private text event and strict calendar validation', async t => {
  const f = ownerFixture(t);
  const text = '委托 明天 18:00 提交材料';
  const entry = { type: 'text', data: { text } };
  for (const extra of [
    { kind: 'group' }, { key: 'private:10002' }, { messageId: null },
    { event: { user_id: '10002', message: [entry] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, entry] } },
    { event: { user_id: '10001', message: [{ type: 'record' }, entry] } },
  ]) assert.equal(await f.send(text, extra), false);
  assert.equal(await f.send('今天有点累'), false);
  assert.equal(f.delivered.length, 0);
  assert.equal(parseDelegationTime('2026-02-30 10:00', at(0, 10)), null);
  assert.equal(parseDelegationTime('今天 24:00', at(0, 10)), null);
  assert.equal(parseDelegationTime('明天下午3点', at(0, 10)), at(1, 15));
  assert.equal(parseDelegationTime('下周四 18:30', at(0, 10)), at(10, 18, 30));
  assert.equal(await f.send('委托 今天 08:30 已过去'), true);
  assert.equal(f.service.tasks.list().length, 0);
});

test('owner text → durable job → Outbox → receipt → owner completion, including restart and replay', async t => {
  const f = ownerFixture(t);
  const text = '帮我盯着这个项目，下周四 18:30 提醒我交付';
  assert.equal(await f.send(text, { messageId: 'a' }), true);
  await f.send(text, { messageId: 'a' });
  const [row] = f.service.tasks.list();
  assert.equal(f.delivered.length, 1);
  assert.equal(row.next_check_at, at(10, 18, 30));
  assert.equal(row.target_session, 'private:10001');
  assert.equal(f.service.summary().active, 1);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /10001|项目|owner|private/);
  await f.send('暂停委托 ' + row.id);
  f.restart();
  assert.equal(f.service.tasks.get(row.id).status, 'paused');
  await f.send('恢复委托 ' + row.id);
  await f.send('改期 ' + row.id + ' 明天 10:00');
  f.restart();
  f.setTime(at(1, 10));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 1);
  assert.equal(f.service.tasks.get(row.id).status, 'waiting_user');
  await f.send('完成委托 ' + row.id);
  assert.equal(f.service.tasks.get(row.id).status, 'done');
  assert.equal(f.service.summary().completedToday, 1);
  f.cfg.ownerQQ = '10002';
  assert.equal(f.service.summary().completedToday, 0);
  f.cfg.ownerQQ = '10001';
  f.setTime(at(11, 11));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 1);
});

test('offline pending is not delivered, a later receipt settles only once', async t => {
  const f = ownerFixture(t);
  await f.send('委托 5分钟后 喝水');
  const [row] = f.service.tasks.list();
  f.ready(false);
  f.setTime(at(0, 10, 5));
  await f.jobs.runDue(2);
  assert.equal(f.service.tasks.get(row.id).last_notified_at, null);
  assert.equal(f.notifications().length, 0);
  f.ready(true);
  f.restart();
  await f.outbox.drain(10);
  f.setTime(at(0, 10, 6));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 1);
  assert.equal(f.service.tasks.get(row.id).status, 'waiting_user');
  assert.equal(f.service.tasks.get(row.id).notification_budget.explicitRemindersSent, 1);
});

test('disable, cancel, owner change, quiet hours and stale versions all block pending outbox actions', async t => {
  for (const mode of ['cancel', 'reschedule', 'owner', 'disabled', 'quiet']) {
    const f = ownerFixture(t);
    await f.send('委托 5分钟后 喝水');
    const [row] = f.service.tasks.list();
    f.ready(false);
    f.setTime(at(0, 10, 5));
    await f.jobs.runDue(2);
    if (mode === 'cancel') await f.send('取消委托 ' + row.id);
    if (mode === 'reschedule') await f.send('改期 ' + row.id + ' 后天 10:00');
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'disabled') f.cfg.simulation.commitments.enabled = false;
    if (mode === 'quiet') f.quiet(60000);
    f.ready(true);
    await f.outbox.drain(10);
    assert.equal(f.notifications().length, 0, mode);
  }
});

test('bounded daily reminders need the original owner confirmation and stop at the agreed count', async t => {
  const f = ownerFixture(t);
  await f.send('委托 每天 11:00 提交材料 共 2 次');
  assert.equal(f.service.tasks.list().length, 0);
  const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)?.[1];
  f.advance(2100);
  assert.ok(code);
  f.restart();
  assert.equal(await f.send('确认委托 ' + code, { kind: 'group' }), false);
  f.cfg.ownerQQ = '10002';
  await f.send('确认委托 ' + code, {
    key: 'private:10002', event: { user_id: 10002, message: [{ type: 'text', data: { text: '确认委托 ' + code } }] },
  });
  assert.equal(f.service.tasks.list().length, 0);
  f.cfg.ownerQQ = '10001';
  await f.send('确认委托 ' + code);
  await f.send('确认委托 ' + code);
  assert.equal(f.service.tasks.list().length, 1);
  const [row] = f.service.tasks.list();
  assert.equal(row.recurrence.count, 2);
  assert.equal(row.next_check_at, at(0, 11));
  assert.match(f.delivered.at(-1).text, /无效/);
  f.setTime(at(0, 11));
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 1);
  const next = f.service.tasks.get(row.id);
  assert.equal(next.status, 'active');
  assert.equal(next.schedule_version, 2);
  assert.equal(next.next_check_at, at(1, 11));
  f.restart();
  f.setTime(at(4, 12));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 2);
  assert.equal(f.service.tasks.get(row.id).status, 'waiting_user');
  f.setTime(at(5, 13));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 2);
});

test('decline, expiration and argument tampering never create an approved job', async t => {
  for (const mode of ['reject', 'expire', 'args', 'deadline', 'disabled']) {
    const f = ownerFixture(t);
    await f.send('委托 每天 11:00 整理日程 共 3 次');
    const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)?.[1];
    f.advance(2100);
    assert.ok(code);
    if (mode === 'reject') await f.send('拒绝委托 ' + code);
    if (mode === 'expire') f.setTime(at(0, 10, 10));
    if (mode === 'disabled') f.cfg.simulation.commitments.enabled = false;
    if (mode === 'args' || mode === 'deadline') {
      const db = f.jobs.db;
      const row = db.get("SELECT key, value FROM meta WHERE key GLOB 'whale-approval:*'");
      const item = JSON.parse(row.value);
      if (mode === 'args') item.body.plan.goal = '目标已变化';
      if (mode === 'deadline') item.expiresAt += DAY;
      db.run('UPDATE meta SET value=? WHERE key=?', JSON.stringify(item), row.key);
    }
    await f.send('确认委托 ' + code);
    assert.equal(f.service.tasks.list().length, 0, mode);
  }
});

test('a failed approval commit rolls the schedule back and permits the original request once', async t => {
  const f = ownerFixture(t);
  await f.send('委托 每天 11:00 整理材料 共 3 次');
  const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)?.[1];
  f.advance(2100);
  const db = f.jobs.db, run = db.run.bind(db);
  db.run = (sql, ...values) => {
    if (sql.startsWith('UPDATE meta SET value=? WHERE key=? AND value=?')) throw new Error('fixture rollback');
    return run(sql, ...values);
  };
  await assert.rejects(f.send('确认委托 ' + code), /fixture rollback/);
  db.run = run;
  assert.equal(f.service.tasks.list().length, 0);
  await f.send('确认委托 ' + code);
  assert.equal(f.service.tasks.list().length, 1);
  const receipt = db.get("SELECT value FROM meta WHERE key GLOB 'whale-approval:*'");
  assert.equal(JSON.parse(receipt.value).status, 'used');
  assert.doesNotMatch(receipt.value, /整理材料|"code"/);
});

test('list preserves early delegations when there are more than 500 job versions', t => {
  const env = setup();
  t.after(env.cleanup);
  env.db.transaction(() => {
    for (let i = 0; i < 505; i++) env.service.create(input({ id: 'item_' + i }));
  });
  assert.equal(env.service.list().length, 505);
  assert.ok(env.service.list().some(item => item.id === 'item_0'));
});

test('a late job still sees the committed outbox receipt after retention and a restart', async t => {
  const f = ownerFixture(t);
  await f.send('委托 5分钟后 阅读');
  const [task] = f.service.tasks.list();
  f.ready(false);
  f.setTime(at(0, 10, 5));
  await f.jobs.runDue(1);
  f.ready(true);
  await f.outbox.drain(5);
  assert.equal(f.notifications().length, 1);
  f.setTime(at(4, 11));
  pruneDatabase(f.jobs.db, { retentionDays: 1, now: at(4, 11), pendingReminderIds: [] });
  f.restart();
  await f.jobs.runDue(4);
  assert.equal(f.notifications().length, 1, 'pruning must not erase an unsettled receipt');
  assert.equal(f.service.tasks.get(task.id).status, 'waiting_user');
});

test('an existing outbox receipt is settled before quiet hours can create another version', async t => {
  const env = setup({ quietHours: { enabled: true, start: '23:00', end: '07:00' } });
  t.after(env.cleanup);
  const task = env.service.create(input({ next_check_at: at(0, 22) })).commitment;
  const receipt = env.service._notification(task);
  env.service.outbox = { findByDedupe: () => ({
    key: task.target_session, state: 'sent', kind: 'commitment', payload: receipt, dedupeKey: receipt.dedupe_key,
  }) };
  env.setNow(at(0, 23, 30));
  await env.jobs.runDue(1);
  assert.equal(env.service.get(task.id).status, 'waiting_user');
  assert.equal(env.service.get(task.id).schedule_version, 1);
  assert.equal(env.calls.length, 0);
});

test('owner agenda combines current ICS busy windows and scheduled reminders without event content', async t => {
  const f = ownerFixture(t);
  await f.send('委托 今天 11:00 查看项目');
  await f.send('委托 今天 12:00 吃饭');
  await f.send('今天日程');
  assert.match(f.delivered.at(-1).text, /没有可核对的日历快照/);
  f.calendar({
    revision: 'calendar-v1', at: at(0, 10), intervals: [
      { start: at(0, 11), end: at(0, 12), title: 'PRIVATE' },
      { start: at(-1, 23), end: at(0, 1) },
      { start: at(1, 0), end: at(1, 1) },
    ],
  });
  const summary = f.service.summary().agenda;
  assert.deepEqual(summary.today, { events: 2, reminders: 2, overlaps: 1 });
  assert.deepEqual(summary.tomorrow, { events: 1, reminders: 0, overlaps: 0 });
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|calendar-v1|查看项目|吃饭|c_/);
  await f.send('今天的日程和委托冲突吗？');
  assert.match(f.delivered.at(-1).text, /日历 2 项，计划提醒 2 项/);
  assert.match(f.delivered.at(-1).text, /提醒时间重叠 1 项/);
  assert.match(f.delivered.at(-1).text, /00:00–01:00/);
  assert.doesNotMatch(f.delivered.at(-1).text, /PRIVATE|查看项目|吃饭|calendar-v1/);
  const emitted = f.delivered.length;
  assert.equal(await f.send('明天日程', { kind: 'group' }), false);
  f.ready(false);
  await f.send('明天日程');
  f.calendar(null);
  assert.equal(f.service.summary().agenda, undefined);
  f.ready(true);
  await f.outbox.drain(10);
  assert.equal(f.delivered.length, emitted);
});

test('a failed command reply insert rolls back the user action, replay and restart are safe', async t => {
  const f = ownerFixture(t);
  async function interrupt(text, id) {
    const real = f.outbox.enqueue.bind(f.outbox);
    f.outbox.enqueue = opts => {
      real(opts);
      throw new Error('injected after reply insert');
    };
    await assert.rejects(f.send(text, { messageId: id }), /injected after reply insert/);
    f.restart();
  }
  const create = '委托 今天 11:00 首个提醒';
  await interrupt(create, 'incoming-1');
  assert.equal(f.service.tasks.list().length, 0);
  assert.equal(f.delivered.length, 0);
  await f.send(create, { messageId: 'incoming-1' });
  const [task] = f.service.tasks.list();
  const edit = '改期 ' + task.id + ' 今天 12:00';
  await interrupt(edit, 'incoming-2');
  assert.equal(f.service.tasks.get(task.id).schedule_version, 1);
  await f.send(edit, { messageId: 'incoming-2' });
  await f.send(edit, { messageId: 'incoming-2' });
  assert.equal(f.service.tasks.get(task.id).schedule_version, 2);
  assert.equal(f.delivered.length, 2);
  const plan = '委托 每天 11:00 周期提醒 共 3 次';
  await f.send(plan);
  const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)[1];
  f.advance(2100);
  await interrupt('确认委托 ' + code, 'incoming-3');
  assert.equal(f.service.tasks.list().length, 1);
  await f.send('确认委托 ' + code, { messageId: 'incoming-3' });
  assert.equal(f.service.tasks.list().length, 2);
  assert.equal(f.delivered.length, 4);
  assert.match(f.delivered.at(-1).text, /已确认每日委托/);
});

test('pending daily plans disappear at the earlier deadline, expired previews never drain', async t => {
  const f = ownerFixture(t);
  f.ready(false);
  await f.send('委托 每天 10:01 过期内容 共 2 次');
  assert.equal(f.service.summary().awaiting, 1);
  f.setTime(at(0, 10, 1));
  f.ready(true);
  await f.outbox.drain(2);
  assert.equal(f.delivered.length, 0);
  assert.equal(f.service.summary().awaiting, 0);
  await f.send('我的委托');
  assert.doesNotMatch(f.delivered.at(-1).text, /过期内容/);
  await f.send('委托 每天 10:05 第二个计划 共 2 次');
  assert.equal(f.jobs.db.all("SELECT value FROM meta WHERE key GLOB 'whale-approval:*'").some(r => r.value.includes('过期内容')), false);
  assert.equal(f.service.summary().awaiting, 1);
  const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)[1];
  f.ready(false);
  await f.send('我的委托');
  f.ready(true);
  await f.send('拒绝委托 ' + code);
  await f.outbox.drain(3);
  assert.equal(f.service.summary().awaiting, 0);
  assert.match(f.delivered.at(-1).text, /已拒绝/);
});

test('long-term goals have a bounded weekly schedule, private progress and a separate completion step', async t => {
  const f = ownerFixture(t);
  const create = '长期目标 复现论文，验收 复现实验表格，每周一 11:00 共 3 次';
  assert.equal(await f.send(create, { kind: 'group' }), false);
  assert.equal(await f.send(create), true);
  assert.match(f.delivered.at(-1).text, /2026-11-02 11:00/);
  const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)[1];
  f.advance(2100);
  assert.equal(f.service.tasks.list().length, 0);
  await f.send('我的委托');
  assert.match(f.delivered.at(-1).text, /每周一.*复现实验表格/);
  f.restart();
  await f.send('确认委托 ' + code);
  const [task] = f.service.tasks.list();
  assert.equal(task.recurrence.kind, 'weekly');
  assert.equal(task.acceptance_condition, '复现实验表格');
  f.setTime(at(0, 11));
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 1);
  assert.match(f.notifications()[0].text, /复现实验表格/);
  assert.equal(f.service.tasks.get(task.id).next_check_at, at(7, 11));
  const update = '记录进展 ' + task.id + ' 已完成第一组';
  assert.equal(await f.send(update, { kind: 'group' }), false);
  await f.send(update, { messageId: 'report-1' });
  f.restart();
  await f.send(update, { messageId: 'report-1' });
  await f.send('查询委托 ' + task.id);
  assert.match(f.delivered.at(-1).text, /已完成第一组/);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /复现|第一组/);
  assert.equal(f.service.tasks.get(task.id).progress.length, 1);
  f.setTime(at(23, 12));
  await f.jobs.runDue(6);
  assert.equal(f.notifications().length, 2);
  assert.equal(f.service.tasks.get(task.id).next_check_at, at(28, 11));
  f.setTime(at(28, 11));
  await f.jobs.runDue(4);
  assert.equal(f.notifications().length, 3);
  assert.equal(f.service.tasks.get(task.id).status, 'waiting_user');
  await f.send('完成委托 ' + task.id);
  await f.send('记录进展 ' + task.id + ' 不得追加');
  assert.equal(f.service.tasks.get(task.id).status, 'done');
  assert.equal(f.service.tasks.get(task.id).progress.length, 1);
});

test('weekly proposal validates bounds, first day, altered acceptance and cancellation', async t => {
  const f = ownerFixture(t);
  const proposal = '长期目标 资料整理，验收 归档三份，每周一 09:00 共 ';
  for (const value of [1, 27]) {
    await f.send(proposal + value + ' 次');
    assert.doesNotMatch(f.delivered.at(-1).text, /确认委托 \d{6}/);
  }
  await f.send(proposal + '2 次');
  assert.match(f.delivered.at(-1).text, /2026-11-09 09:00/);
  const code = /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)[1];
  f.advance(2100);
  const row = f.jobs.db.get("SELECT key, value FROM meta WHERE key GLOB 'whale-approval:*'");
  const item = JSON.parse(row.value);
  item.body.plan.acceptance = '变更后的目标';
  f.jobs.db.run('UPDATE meta SET value=? WHERE key=?', JSON.stringify(item), row.key);
  await f.send('确认委托 ' + code);
  assert.equal(f.service.tasks.list().length, 0);
  await f.send(proposal + '26 次');
  f.advance(2100);
  await f.send('确认委托 ' + /确认委托 (\d{6})/.exec(f.delivered.at(-1).text)[1]);
  const [task] = f.service.tasks.list();
  await f.send('取消委托 ' + task.id);
  f.setTime(at(8, 9));
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 0);
});

test('bibliography selection follows a sent owner list, never an unsent, stale or reordered feed', async t => {
  const f = ownerFixture(t);
  const one = { title: 'First', arxivId: '2601.01001v2', url: 'https://not-used.invalid/' };
  const two = { title: 'Second', doi: '10.1234/Paper.One', authors: ['PRIVATE'] };
  const snapshot = { revision: 'version-a', at: at(0, 10), items: [
    one, { title: 'duplicate', arxivId: '2601.01001' }, { title: 'Unsupported', arxivId: 'example.com' }, two,
  ] };
  const request = '第二篇放进文献库，明天 18:00 提醒我复现';
  const count = () => f.jobs.db.all("SELECT key FROM meta WHERE key GLOB 'whale-reading:*'").length;
  f.papers(snapshot);
  assert.equal(await f.send('今天的论文应该怎么读？'), false);
  assert.equal(await f.send('今日论文', { kind: 'group' }), false);
  f.ready(false);
  await f.send('今日论文');
  await f.send(request);
  assert.equal(count(), 0);
  assert.equal(f.service.tasks.list().length, 0);
  f.ready(true);
  f.papers(null);
  await f.outbox.drain(8);
  assert.ok(!f.delivered.some(r => r.text.includes('Second')));
  f.papers(snapshot);
  await f.send('今日论文');
  assert.match(f.delivered.at(-1).text, /2\. Second/);
  assert.doesNotMatch(f.delivered.at(-1).text, /not-used|PRIVATE|Unsupported|duplicate/);
  f.setTime(at(0, 10) + 2100);
  f.papers({ ...snapshot, revision: 'version-b', items: [two, one] });
  await f.send(request);
  assert.equal(count(), 0);
  await f.send('今天的论文');
  f.setTime(at(0, 10) + 4300);
  await f.send('第二篇放进文献库，周末提醒我复现');
  assert.equal(count(), 0);
  f.setTime(at(0, 10, 30) + 2100);
  await f.send(request);
  assert.equal(count(), 0);
  f.papers(snapshot);
  await f.send('今日论文');
  f.setTime(at(0, 10, 30) + 4600);
  const save = f.outbox.enqueue.bind(f.outbox);
  f.outbox.enqueue = () => { throw new Error('rollback reading'); };
  await assert.rejects(f.send(request, { messageId: 'save' }), /rollback reading/);
  assert.equal(count(), 0);
  assert.equal(f.service.tasks.list().length, 0);
  f.outbox.enqueue = save;
  await f.send(request, { messageId: 'save' });
  await f.send(request, { messageId: 'save' });
  assert.equal(count(), 1);
  const [row] = f.service.tasks.list();
  assert.equal(f.service.tasks.list().length, 1);
  assert.equal(row.next_check_at, at(1, 18));
  assert.match(f.delivered.at(-1).text, /已收藏 p_[a-f0-9]{16} · Second/);
  await f.send('第二篇放进文献库');
  assert.match(f.delivered.at(-1).text, /已在文献库/);
  await f.send('第一篇放进文献库');
  f.restart();
  f.papers(null);
  await f.send('我的文献库');
  const list = f.delivered.at(-1).text;
  assert.match(list, /doi\.org\/10\.1234\/paper\.one/);
  assert.match(list, /arxiv\.org\/abs\/2601\.01001/);
  const id = /(p_[a-f0-9]{16}) · Second/.exec(list)[1];
  f.cfg.ownerQQ = '10002';
  for (const text of ['我的文献库', '移除文献 ' + id]) {
    await f.send(text, { key: 'private:10002', event: { user_id: 10002, message: [{ type: 'text', data: { text } }] } });
    assert.doesNotMatch(f.delivered.at(-1).text, /Second|First|已移除/);
  }
  f.cfg.ownerQQ = '10001';
  assert.equal(count(), 2);
  f.ready(false);
  await f.send('我的文献库');
  f.ready(true);
  await f.send('移除文献 ' + id);
  await f.outbox.drain(4);
  assert.match(f.delivered.at(-1).text, /已移除/);
  assert.equal(count(), 1);
  assert.equal(f.service.tasks.get(row.id).status, 'active');
});

test('a delivered reminder cannot be paused or rescheduled in the gap before job settlement', async t => {
  const f = ownerFixture(t);
  await f.send('委托 5分钟后 已送达');
  const [row] = f.service.tasks.list();
  f.ready(false);
  f.setTime(at(0, 10, 5));
  await f.jobs.runDue(1);
  f.ready(true);
  await f.outbox.drain(5);
  assert.equal(f.notifications().length, 1);
  await f.send('改期 ' + row.id + ' 明天 18:00');
  await f.send('暂停委托 ' + row.id);
  assert.equal(f.service.tasks.get(row.id).schedule_version, 1);
  f.setTime(at(1, 19));
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 1);
  assert.equal(f.service.tasks.get(row.id).status, 'waiting_user');
});

function workspaceFixture(t, controls, get, persona) {
  const f = ownerFixture(t, controls, persona);
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-local-owner-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const requestFile = path.join(dir, 'whale-tasks-request.json');
  const replyFile = path.join(dir, 'whale-tasks-reply.json');
  const view = 'f'.repeat(32);
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  let handler;
  applyWorkspace({ get, connection: { rpc: { handle: (_, fn) => { handler = fn; } } } }, { bridgeRoot });
  const instance = randomUUID();
  const beat = () => {
    const at = Date.now();
    f.setTime(at);
    fs.writeFileSync(path.join(dir, 'bridge.lock'), '1234');
    fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify({
      protocol: 2, at, startedAt: at - 3000, pid: 1234, instance,
      stateWritable: true, storage: true, delegations: f.service.summary(), workspacePublic: f.service.workspace.publicKey(),
      workspaceTasks: f.service.workspace.taskAccess, workspaceTaskHistory: f.service.workspace.historyAccess, workspaceApps: f.service.workspace.appAccess,
    }));
  };
  const poll = (locked = true) => {
    f.setTime(Date.now());
    f.service.workspace.poll(dir, () => locked);
  };
  const call = async (request, client = peer, tab = view) => {
    beat();
    const result = handler('tasks', { request, view: tab }, new AbortController().signal, client);
    // Dialog calls await the host's asynchronous configuration check before posting.
    if (request.op.startsWith('dialog')) await new Promise(resolve => setImmediate(resolve));
    poll();
    return result;
  };
  const connect = async () => {
    const { value } = await call({ op: 'connect' });
    assert.equal(value?.state, 'pending');
    const cmd = '授权任务台 ' + value.code;
    await f.send(cmd);
    assert.match(f.delivered.at(-1).text, /已授权/);
    return cmd;
  };
  beat();
  return { f, view, dir, requestFile, replyFile, peer, handler, beat, poll, call, connect };
}

// Exercise the installed DSH Connection envelope, host link table, encrypted
// task mailbox and a real temporary database together. No gateway or model.
if (process.env.WHALE_TEST_REACT_DIR && process.env.WHALE_TEST_CONNECTION_JS)
  test('native restart: opening a connection after an idle restart cannot strand a fresh grant', async t => {
    const { openWorkspace } = await import('./whale-browser.mjs');
    const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
    const { f, handler, peer, beat, poll, requestFile } = workspaceFixture(t);
    const operations = [];
    const { page, button, calls, errors } = await openWorkspace(t, client, async msg => {
      beat();
      const response = handler(msg.method, msg.payload, new AbortController().signal, peer);
      if (msg.method === 'tasks') {
        const op = msg.payload.request.op;
        if (op.startsWith('dialog')) await new Promise(resolve => setImmediate(resolve));
        operations.push({ op, posted: fs.existsSync(requestFile) });
        poll();
      }
      return { type: 'server-response', rpcId: msg.rpcId, result: await response };
    });
    await button('连接对话').waitFor();
    f.restart();
    await button('连接对话').click();
    await button('重新连接工作空间').waitFor();
    assert.equal(await page.locator('.wh-dialog code').count(), 0);
    assert.deepEqual(operations, [{ op: 'dialogConnect', posted: false }]);
    const reconnect = button('重新连接工作空间');
    const style = await reconnect.evaluate(el => {
      const css = getComputedStyle(el);
      return [css.backgroundColor, css.color];
    });
    assert.notEqual(style[0], 'rgba(0, 0, 0, 0)');
    assert.notEqual(style[0], style[1]);
    await button('重新连接工作空间').click();
    await button('连接对话').click();
    const code = await page.locator('.wh-dialog code').innerText();
    assert.match(code, /^授权对话 [0-9a-f]{12}$/);
    await f.send(code);
    await button('检查授权').click();
    const input = page.getByLabel('给小鲸鱼的消息');
    await input.fill('明天 10:00 提醒我查看资料');
    await button('发送').click();
    const control = await button('确认提醒').elementHandle();
    assert.ok(control);
    const before = operations.length;
    f.restart();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await button('重新连接工作空间').waitFor();
    await control.evaluate(button => button.click());
    assert.equal(operations.length, before);
    assert.doesNotMatch(await page.locator('.wh-workspace').innerText(), /查看资料/);
    assert.equal(f.service.tasks.list().length, 0);
    await page.evaluate(() => window.dispose());
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
  });

test('native restart: stale model completion and old credentials do not reach the new workspace', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const provider = 'deepseek-account', calls = [];
  const mounted = { options: { id: 'fixture', name: '@deepseek-ai/dsh-llm-deepseek-account' },
    fiber: { state: 2, ctx: { fiber: {} } } };
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const services = {
    loader: { entries: () => [mounted] },
    agentDefaultModel: { currentSelection: () => ({ provider, model: 'deepseek-flash' }) },
    credentials: { describeRecord: async () => ({ kind: 'grant', configured: true }) },
    llm: {
      listProviders: () => [{ id: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs: 'fixture', settingsPath: [] }],
      prepareCall: async config => ({ config, async *stream(req) {
        calls.push(req);
        // Simulate a provider returning text even after cancellation.
        if (calls.length === 1) await paused;
        yield { type: 'block-start', blockType: 'text', index: 0 };
        yield { type: 'text-delta', text: calls.length === 1 ? '过时结果' : '新会话答复', index: 0 };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: calls.length === 1 ? '过时结果' : '新会话答复' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } }),
    },
  };
  const { f, call, peer, handler, beat, requestFile } = workspaceFixture(t, undefined, key => services[key]);
  const snapshot = async () => {
    beat();
    const result = await handler('snapshot', {}, new AbortController().signal, peer);
    assert.equal(result.ok, true);
    assert.match(result.value.bridgeSession, /^[a-f0-9]{32}$/);
    return result.value.bridgeSession;
  };
  const read = { op: 'dialogRead' };
  const grant = async () => {
    const start = (await call({ op: 'dialogConnect' })).value;
    assert.equal(start.state, 'pending');
    await f.send('授权对话 ' + start.code);
    assert.equal((await call(read)).value.state, 'ready');
  };
  const talk = text => call({ op: 'dialogSend', text, turn: randomUUID().replaceAll('-', '') });
  const previous = await snapshot();
  await grant();
  await f.send('接续对话 只有旧窗口可见的内容');
  assert.equal((await talk('刚才这件事呢')).value.dialog.model, 'busy');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0].messages), /只有旧窗口可见的内容/);
  assert.equal(await snapshot(), previous);
  assert.equal(calls[0].signal.aborted, false);
  const aborted = new Promise(resolve => calls[0].signal.addEventListener('abort', resolve, { once: true }));
  f.restart();
  const current = await snapshot();
  assert.notEqual(current, previous);
  let timer;
  try {
    await Promise.race([aborted, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('model call survived bridge restart')), 2200);
    })]);
  } finally { clearTimeout(timer); }
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal(fs.existsSync(requestFile), false);
  await grant();
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await call(read)).value.dialog.messages, []);
  assert.equal(calls.length, 1);
  assert.equal((await talk('重新开始')).value.dialog.model, 'busy');
  await new Promise(resolve => setImmediate(resolve));
  const messages = (await call(read)).value.dialog.messages;
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify([calls[1].messages, messages]), /旧窗口|过时结果|刚才这件事/);
  assert.match(JSON.stringify(messages), /新会话答复/);
  assert.equal(await snapshot(), current);
  assert.equal(f.service.tasks.list().length, 0);
});

test('native proposal: QQ-origin daily plan, one native approval, replay protection and mobile lookup', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 10, 2, 10) });
  const { f, call, peer, connect, requestFile, replyFile } = workspaceFixture(t);
  const read = { op: 'proposalRead' }, start = { op: 'proposalConnect' };
  const decide = (id, accept = true) => ({ op: 'proposalDecide', id, turn: randomUUID().replaceAll('-', ''), accept });
  const tick = ms => { t.mock.timers.tick(ms); f.setTime(Date.now()); };
  await connect();
  assert.equal((await call(read)).error.code, 'need-connect');
  assert.equal((await call(start)).value.state, 'empty');
  await f.send('委托 每天 11:00 复核资料 共 2 次');
  const code = f.delivered.at(-1).text.match(/确认委托 (\d{6})/)[1];
  await f.send('委托 每天 11:30 号码 123456 共 2 次');
  await f.send('委托 每天 12:00 午后整理 共 3 次');
  await f.send('长期目标 我的项目，验收 整理反馈，每周一 11:00 共 3 次');
  tick(2000);
  const challenge = (await call(start)).value;
  assert.equal(challenge.state, 'pending');
  const command = '授权单次审批 ' + challenge.code;
  await f.send(command, { kind: 'group', key: 'group:1' });
  await f.send(command, { event: { user_id: '10001', group_id: 1, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: command } }] } });
  await f.send(' ' + command);
  assert.equal((await call(read)).value.state, 'pending');
  await f.send('委托 每天 13:00 新增事项 共 4 次');
  await f.send(command);
  const candidate = decide('a'.repeat(32));
  assert.equal((await call(candidate)).error.code, 'denied');
  assert.equal((await call(read, peer, 'c'.repeat(32))).error.code, 'need-connect');
  const ready = (await call(read)).value;
  assert.equal(ready.state, 'ready');
  assert.ok(ready.remainingMs <= 30000 && ready.remainingMs > 0);
  assert.deepEqual(ready.proposal.rows.map(r => r.goal).sort(), ['复核资料', '午后整理'].sort());
  const daily = ready.proposal.rows.find(r => r.goal === '复核资料');
  assert.equal(daily.first, '2026-11-02 11:00');
  assert.equal(daily.count, 2);
  assert.doesNotMatch(JSON.stringify(ready), /private:|owner:|确认委托|号码|新增事项|我的项目|proof|argsHash/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /复核资料|午后整理/);
  const req = decide(daily.id);
  for (const extra of [{ code }, { accept: 1 }, { op: 'proposalApprove' }, { goal: '另一个计划' }, { id: null }]) {
    assert.equal((await call({ ...req, ...extra })).error.code, 'bad-request');
  }
  assert.equal((await call(req, { ...peer, signal: new AbortController().signal })).error.code, 'need-connect');
  tick(30001);
  assert.equal((await call(req)).error.code, 'denied');
  assert.equal(f.service.tasks.list().length, 0);
  const refreshed = (await call(read)).value;
  assert.equal(refreshed.state, 'ready');
  const latest = refreshed.proposal.rows.find(r => r.goal === daily.goal);
  assert.notEqual(latest.id, daily.id);
  assert.equal((await call(req)).error.code, 'denied');
  const liveRequest = decide(latest.id);
  const result = (await call(liveRequest)).value;
  const [task] = f.service.tasks.list();
  assert.deepEqual(result, { state: 'decided', id: latest.id, accept: true, taskId: task.id });
  assert.equal(task.authorization.source, 'dsh_daily_confirmed');
  assert.equal(task.recurrence.count, 2);
  assert.equal((await call(liveRequest)).error.code, 'need-connect');
  if (fs.existsSync(requestFile)) assert.ok(!fs.readFileSync(requestFile, 'utf8').includes(req.turn));
  await f.send('确认委托 ' + code);
  await f.send('查询委托 ' + task.id);
  assert.match(f.delivered.at(-1).text, /复核资料/);
  assert.equal(f.service.tasks.list().length, 1);
  const second = (await call(start)).value;
  await f.send('授权单次审批 ' + second.code);
  const next = (await call(read)).value.proposal.rows.find(r => r.goal === '午后整理');
  const reject = decide(next.id, false);
  assert.deepEqual((await call(reject)).value, { state: 'decided', id: next.id, accept: false, taskId: null });
  assert.equal(f.service.tasks.list().length, 1);
  await f.send('待确认委托');
  assert.doesNotMatch(f.delivered.at(-1).text, /午后整理|复核资料/);
  assert.match(f.delivered.at(-1).text, /新增事项/);
});

test('native proposal: revoked or remotely decided plans cannot be approved from an old view', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 10, 2, 10) });
  const { f, call } = workspaceFixture(t);
  for (const revoke of [true, false]) {
    await f.send('委托 每天 11:00 研究笔记 共 2 次');
    const code = f.delivered.at(-1).text.match(/确认委托 (\d{6})/)[1];
    t.mock.timers.tick(3000);
    const start = (await call({ op: 'proposalConnect' })).value;
    await f.send('授权单次审批 ' + start.code);
    const view = (await call({ op: 'proposalRead' })).value;
    const id = view.proposal.rows.at(-1).id;
    await f.send(revoke ? '撤销单次审批' : '拒绝委托 ' + code);
    const decision = await call({ op: 'proposalDecide', id, accept: true, turn: 'e'.repeat(32) });
    assert.notEqual(decision.value?.state, 'decided');
    assert.equal(f.service.tasks.list().length, 0);
    if (revoke) await f.send('拒绝委托 ' + code);
  }
});

test('native proposal: interrupted desktop response after commit leaves one recoverable decision', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 10, 2, 10) });
  const { f, call, view, handler, beat, poll, peer } = workspaceFixture(t);
  await f.send('委托 每天 11:00 回执中断后回查 共 2 次');
  const code = f.delivered.at(-1).text.match(/确认委托 (\d{6})/)[1];
  t.mock.timers.tick(2000);
  const grant = (await call({ op: 'proposalConnect' })).value;
  await f.send('授权单次审批 ' + grant.code);
  const ready = (await call({ op: 'proposalRead' })).value;
  const request = { op: 'proposalDecide', id: ready.proposal.rows[0].id, accept: true, turn: 'f'.repeat(32) };
  const channel = new AbortController();
  beat();
  const reply = handler('tasks', { request, view }, channel.signal, peer);
  poll();
  channel.abort();
  assert.equal((await reply).error.code, 'unavailable');
  const [task] = f.service.tasks.list();
  assert.ok(task);
  assert.equal((await call(request)).error.code, 'need-connect');
  f.restart();
  await f.send('确认委托 ' + code);
  assert.equal(f.service.tasks.list().length, 1);
  await f.send('查询委托 ' + task.id);
  assert.match(f.delivered.at(-1).text, /回执中断后回查/);
});

test('native proposal: only a frozen, typed plan and a matching result can cross the host', async () => {
  const { receiveProposal } = await import('../integrations/dsh/whale-workspace/lib/proposal-transport.js');
  const link = {}, now = Date.now(), until = now + 90000, id = 'a'.repeat(32);
  const row = { id, goal: '按时休息', count: 2, expiresAt: until, first: '2027-01-01 11:00' };
  const read = rows => receiveProposal({ state: 'ready', until, proposal: { rows } }, { op: 'proposalRead' }, link, now);
  assert.equal(read([row]).remainingMs, 30000);
  for (const extra of [{ id: 'b'.repeat(32) }, { goal: '更换' }, { count: 0 }, { proof: {} },
    { goal: '口令 123 456' }, { goal: '覆盖\u202e' }, { expiresAt: now }]) {
    assert.throws(() => read([{ ...row, ...extra }]), /invalid proposal view/);
  }
  const slow = {}, preview = { state: 'ready', until, proposal: { rows: [row] } };
  assert.equal(receiveProposal(preview, { op: 'proposalRead' }, slow, now + 600, now).remainingMs, 29400);
  const update = { ...preview, proposal: { rows: [{ ...row, id: 'b'.repeat(32) }] } };
  assert.equal(receiveProposal(update, { op: 'proposalRead' }, slow, now + 30100, now + 30000).remainingMs, 29900);
  const decide = { op: 'proposalDecide', id, accept: true };
  const result = { state: 'decided', id, accept: true, taskId: 'c_' + '9'.repeat(16) };
  for (const extra of [{ taskId: null }, { accept: false }, { id: 'b'.repeat(32) }, { code: 'hidden' }]) {
    assert.throws(() => receiveProposal({ ...result, ...extra }, decide, link, now), /invalid proposal view/);
  }
  assert.deepEqual(receiveProposal(result, decide, link, now), result);
});

test('native mail: separate owner access, encrypted headers, local drafts and private mobile lookup', async t => {
  const { createMailVault } = await import('../runtime/kernel/mail-vault.js');
  const { randomBytes } = await import('node:crypto');
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  let hits = 0, vault, resolve, slow = false;
  const fixture = workspaceFixture(t, (_, dir) => {
    const stateDir = path.join(dir, 'repo', 'state'), keyFile = path.join(dir, 'test-key');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    vault = createMailVault({ stateDir, keyFile, checkKey: () => true, now: Date.now });
    vault.link('owner:10001', 'work', { provider: 'qq', address: 'deskfixture@qq.com',
      authorizationCode: randomBytes(12).toString('hex') });
    return { available: () => true, mailOptions: { vault, qqAvailable: () => true,
      qqReader: { async list() {
        hits++;
        if (slow) await new Promise(done => { resolve = done; });
        return { items: [{ subject: '只读演示主题', from: 'team@example.invalid',
          replyTo: 'other@example.invalid', at: Date.now(), body: 'unrequested-body' }], more: true };
      } } } };
  });
  const { f, call, peer, replyFile } = fixture;
  const next = () => randomUUID().replaceAll('-', '');
  const read = { op: 'mailRead' };
  const fetch = () => ({ op: 'mailFetch', alias: 'work', turn: next() });
  const list = () => ({ op: 'mailDrafts', alias: 'work', turn: next() });
  const grant = async () => {
    const challenge = (await call({ op: 'mailConnect' })).value;
    assert.equal(challenge.state, 'pending');
    const auth = '授权邮件 ' + challenge.code;
    await f.send(auth, { key: 'group:1', kind: 'group' });
    await f.send(auth, { event: { user_id: '10001', group_id: 1, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text: auth } }] } });
    assert.equal((await call(read)).value.state, 'pending');
    assert.equal((await call(fetch())).error.code, 'denied');
    await f.send(auth);
    const approved = (await call(read)).value;
    assert.equal(approved.mail.status, 'idle');
    assert.ok(approved.remainingMs <= 30000);
    assert.deepEqual(approved.mail.accounts, [{ alias: 'work', provider: 'qq' }]);
  };
  const d = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + d.code);
  assert.equal((await call(read)).error.code, 'need-connect');
  await grant();
  assert.equal(hits, 0);
  const before = f.delivered.length;
  assert.equal((await call(read, peer, next())).error.code, 'need-connect');
  assert.equal((await call(read, { ...peer, signal: new AbortController().signal })).error.code, 'need-connect');
  for (const req of [{ ...fetch(), alias: 'Work' }, { ...fetch(), send: true }, { op: 'mailSend' },
    { ...fetch(), owner: 'owner:5' }, { op: 'mailSave', id: 'm_' + '0'.repeat(12), turn: next(), body: 'x\nx' },
    { op: 'mailSave', id: 'm_' + '0'.repeat(12), turn: next(), body: 'x'.repeat(401) }]) {
    assert.equal((await call(req)).error?.code, 'bad-request');
  }
  const query = fetch();
  assert.equal((await call(query)).value.mail.status, 'loading');
  const headers = (await call(read)).value.mail;
  assert.equal(headers.status, 'headers');
  assert.equal(headers.more, true);
  assert.equal(headers.items[0].subject, '只读演示主题');
  assert.equal(headers.items[0].replyTo, 'other@example.invalid');
  assert.doesNotMatch(JSON.stringify(headers), /unrequested-body|authorizationCode|grant|deskfixture/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /只读演示主题|other@example/);
  await call(query);
  assert.equal(hits, 1);
  const forged = '草拟回复 ' + headers.items[0].id + ' 不应写入';
  for (const extra of [{ message_type: 'group' }, { group_id: 123 }, { post_type: 'message_sent' }]) {
    await f.send(forged, { event: { user_id: '10001', time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text: forged } }], ...extra } });
  }
  assert.equal(f.delivered.length, before);
  const save = { op: 'mailSave', id: headers.items[0].id, turn: next(), body: '这是一份本机草稿' };
  const saved = (await call(save)).value.mail;
  assert.equal(saved.status, 'saved');
  assert.equal(saved.items[0].body, save.body);
  const id = saved.items[0].id;
  await call(save);
  assert.equal((await call(list())).value.mail.items.length, 1);
  assert.equal(f.delivered.length, before);
  assert.equal(f.service.tasks.list().length, 0);
  assert.doesNotMatch(JSON.stringify((await call({ op: 'dialogRead' })).value), /只读演示主题|这是一份本机草稿|other@example/);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /deskfixture|work|只读演示主题|这是一份本机草稿/);
  await f.send('查看草稿 ' + id);
  assert.match(f.delivered.at(-1).text, /这是一份本机草稿/);
  assert.match(f.delivered.at(-1).text, /与发件人不同/);
  const remove = { op: 'mailDelete', id, turn: next() };
  const result = (await call(remove)).value.mail;
  assert.equal(result.status, 'deleted');
  assert.deepEqual(result.items, []);
  await f.send('查看草稿 ' + id);
  assert.doesNotMatch(f.delivered.at(-1).text, /这是一份本机草稿/);
  slow = true;
  assert.equal((await call(fetch())).value.mail.status, 'loading');
  assert.equal((await call({ op: 'dialogRead' })).value.state, 'ready');
  await f.send('撤销邮件');
  resolve();
  await new Promise(done => setImmediate(done));
  assert.equal((await call(read)).value.state, 'denied');
  assert.equal((await call({ op: 'dialogRead' })).value.state, 'ready');
  await grant();
  vault.unlink('owner:10001', 'work');
  assert.equal((await call(read)).value.state, 'denied');
});

test('native mail: only the exact bounded projection reaches a DSH viewer', async () => {
  const { receiveMail } = await import('../integrations/dsh/whale-workspace/lib/mail-transport.js');
  const now = Date.now(), link = {}, request = { op: 'mailRead' };
  const item = { id: 'm_112233445566', from: 'test@example.invalid', replyTo: null, subject: '标题', at: now };
  const mail = { accounts: [{ alias: 'work', provider: 'qq' }], status: 'headers', alias: 'work', items: [item], more: false };
  const view = extra => receiveMail({ state: 'ready', until: now + 60000, mail: { ...mail, ...extra } }, request, link, now);
  assert.equal(view({}).remainingMs, 30000);
  for (const extra of [{ status: 'error' }, { alias: 'personal' }, { items: [item, item] },
    { items: [{ ...item, body: 'not allowed' }] }, { accounts: [{ ...mail.accounts[0], grant: 'private' }] },
    { items: [{ ...item, subject: 'x'.repeat(125) }] }, { items: [{ ...item, at: null }] }]) {
    assert.throws(() => view(extra), /invalid mail view/);
  }
  assert.throws(() => receiveMail({ state: 'ready', until: now + 60001, mail }, request, link, now), /invalid mail view/);
});

test('native dialog: transport rejects ambiguous, mixed and stale slot controls before showing them', async () => {
  const { dialogTransport } = await import('../integrations/dsh/whale-workspace/lib/dialog-transport.js');
  const transport = dialogTransport({});
  const now = Date.now();
  const slot = { kind: 'calendar', title: '09:00', detail: '30 分钟', slot: '1'.repeat(32), expires: now + 5000 };
  const receive = (cards, tail = []) => transport.receive({
    state: 'ready', until: now + 900000,
    dialog: { revision: 'e'.repeat(32), model: 'idle', messages: [
      { role: 'assistant', text: '候选时段', cards: structuredClone(cards) }, ...tail,
    ] },
  }, { op: 'dialogRead' }, {}, now, false, () => true);
  const next = { ...slot, slot: '2'.repeat(32) };
  assert.equal(receive([slot, next]).dialog.messages[0].cards[1].expiresInMs, 5000);
  for (const cards of [[slot, slot], [slot, { ...next, expires: now + 6000 }],
    [{ ...slot, expires: now + 300001 }], [{ ...slot, kind: 'task' }], [{ ...slot, id: 'c_' + '1'.repeat(16) }],
    [slot, { kind: 'calendar', title: '普通日程', detail: '忙碌' }],
    [{ ...slot, url: 'external' }]]) assert.throws(() => receive(cards), /invalid private dialog/);
  assert.throws(() => receive([slot], [{ role: 'user', text: '下一条', cards: [] }]), /invalid private dialog/);
});

test('native dialog: encrypted availability, explicit preview, stale source and a single confirmed start reminder', async t => {
  const now = +new Date(2026, 10, 2, 8, 15);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { f, call, peer, replyFile } = workspaceFixture(t);
  const next = () => randomUUID().replaceAll('-', '');
  const grant = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + grant.code);
  const before = f.delivered.length;
  const send = async text => (await call({ op: 'dialogSend', text, turn: next() })).value.dialog.messages.at(-1);
  const find = () => send('帮我找明天 30 分钟空档');
  assert.equal((await find()).cards.some(c => c.slot), false);
  const nine = +new Date(2026, 10, 3, 9);
  const snapshot = { revision: 'sample-rev', at: now, coverage: { from: now - DAY, until: now + 2 * DAY },
    intervals: [{ start: nine, end: nine + 3600000, title: 'private-event-name' }] };
  f.calendar(snapshot);
  const agenda = await send('明天日程');
  assert.match(JSON.stringify(agenda), /09:00/);
  const choices = await find();
  assert.equal(choices.cards.length, 3);
  assert.ok(choices.cards.every(c => c.kind === 'calendar' && c.slot && c.expiresInMs === 300000));
  assert.match(JSON.stringify(choices.cards[0]), /10:00/);
  assert.doesNotMatch(JSON.stringify([agenda, choices]), /sample-rev|private-event-name|coverage|intervals/);
  const slot = choices.cards[0].slot;
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), new RegExp('10:00|' + slot));
  const pick = (slot, goal = '校对蓝色样本') => ({ op: 'dialogSlot', slot, goal, turn: next() });
  const confirm = ticket => ({ op: 'dialogDecide', ticket, turn: next(), accept: true });
  for (const body of [{ ...pick(slot), due: nine }, { ...pick(slot), model: true }, pick('a'),
    pick(slot, 'x'.repeat(201)), pick(slot, '两行\n字'), pick(slot, ''), pick(slot, '目标\u200b')]) {
    assert.equal((await call(body)).error?.code, 'bad-request');
  }
  assert.equal((await call(pick(slot), peer, next())).error?.code, 'need-connect');
  const select = pick(slot);
  const draft = (await call(select)).value.dialog.messages;
  const reminder = draft.at(-1).cards[0];
  assert.equal(reminder.kind, 'reminder');
  assert.match(reminder.detail, /10:00/);
  assert.ok(reminder.ticket);
  assert.equal(draft.some(m => m.cards.some(c => c.slot)), false);
  assert.deepEqual((await call(select)).value.dialog.messages, draft);
  assert.equal(f.service.tasks.list().length, 0);
  snapshot.intervals[0].end += 1800000;
  const stopped = (await call(confirm(reminder.ticket))).value.dialog.messages.at(-1);
  assert.equal(stopped.cards.some(c => c.id), false);
  assert.equal(f.service.tasks.list().length, 0);
  const latest = (await find()).cards[0];
  const req = pick(latest.slot);
  const valid = (await call(req)).value.dialog.messages.at(-1).cards[0];
  assert.match(valid.detail, /10:30/);
  const ok = confirm(valid.ticket);
  const task = (await call(ok)).value.dialog.messages.at(-1).cards[0];
  assert.equal(task.kind, 'task');
  await call(ok);
  await call(confirm(valid.ticket));
  const saved = f.service.tasks.list();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, task.id);
  assert.equal(saved[0].next_check_at, nine + 5400000);
  assert.equal(saved[0].goal, '校对蓝色样本');
  assert.equal(f.delivered.length, before);
  await f.send('查询委托 ' + task.id);
  assert.match(f.delivered.at(-1).text, /校对蓝色样本/);
});

test('native dialog: intervening mobile input, protected content and elapsed slots cannot start a reminder', async t => {
  const now = +new Date(2026, 10, 2, 8, 59, 50);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { f, call } = workspaceFixture(t);
  const next = () => randomUUID().replaceAll('-', '');
  const grant = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + grant.code);
  f.calendar({ revision: 'rev', at: now, coverage: { from: now - DAY, until: now + DAY }, intervals: [] });
  const find = async () => (await call({ op: 'dialogSend', text: '帮我找今天 60 分钟空档',
    turn: next() })).value.dialog.messages.at(-1).cards[0];
  const pick = async (slot, goal = '整理样本') => (await call({ op: 'dialogSlot', slot, goal, turn: next() })).value.dialog;
  const protectedView = await pick((await find()).slot, '验证码 123456');
  assert.doesNotMatch(JSON.stringify(protectedView), /123456|ticket|shareId/);
  const a = await find();
  await f.send('接续对话 改看明天的空档');
  const mobile = (await call({ op: 'dialogRead' })).value.dialog;
  assert.ok(mobile.messages.every(m => m.cards.every(c => !c.slot)));
  assert.equal((await pick(a.slot)).messages.at(-1).cards.length, 0);
  const fresh = await find();
  assert.equal(fresh.expiresInMs, 10000);
  t.mock.timers.tick(10000);
  assert.equal((await pick(fresh.slot)).messages.at(-1).cards.length, 0);
  assert.equal(f.service.tasks.list().length, 0);
});

test('native dialog: desktop selection is opt-in, bound to one view and never leaks into an ordinary reply', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, replyFile } = workspaceFixture(t);
  const next = () => randomUUID().replaceAll('-', '');
  const read = async () => (await call({ op: 'dialogRead' })).value.dialog;
  const advance = () => { t.mock.timers.tick(2000); f.advance(2000); };
  const grant = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + grant.code);
  const before = f.delivered.length;
  const one = (await call({ op: 'dialogSend', text: '先整理蓝色样本', turn: next() })).value.dialog;
  assert.equal(one.model, 'offline');
  const id = one.messages.find(x => x.text === '先整理蓝色样本').shareId;
  assert.match(id, /^[0-9a-f]{32}$/);
  const share = { op: 'dialogShare', revision: one.revision, turn: next(), id };
  for (const bad of [{ ...share, turn: null }, { ...share, revision: 'x' }, { ...share, id: [] },
    { ...share, text: 'replacement' }, { ...share, op: 'dialogClear' }, { ...share, op: 'dialogUnshare' }]) {
    assert.equal((await call(bad)).error.code, 'bad-request');
  }
  assert.equal((await call(share, peer, next())).error.code, 'need-connect');
  assert.equal(f.service.workspace.dialogShared(), null);
  const selected = (await call(share)).value.dialog;
  assert.equal(selected.shared, id);
  assert.equal(f.delivered.length, before);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /蓝色样本/);
  advance();
  await f.send('查看接续', { key: 'group:1', kind: 'group' });
  assert.equal(f.delivered.length, before);
  await f.send('查看接续');
  assert.match(f.delivered.at(-1).text, /桌面接续[\s\S]+先整理蓝色样本/);
  await f.send('接续对话 也核对第二张表');
  const continued = await read();
  assert.match(continued.messages.at(-1).text, /也核对第二张表/);
  assert.equal(continued.messages.at(-1).shareId, undefined);
  const op = (op, revision) => ({ op, revision, turn: next() });
  const stale = await call(op('dialogClear', selected.revision));
  assert.equal(stale.value.dialog.shared, id);
  const removed = (await call(op('dialogUnshare', continued.revision))).value.dialog;
  assert.equal(removed.shared, undefined);
  assert.equal((await call(share)).value.dialog.shared, undefined);
  assert.equal(f.service.workspace.dialogShared(), null);
  advance();
  await f.send('查看接续');
  assert.doesNotMatch(f.delivered.at(-1).text, /蓝色样本|第二张表/);
  const cleared = (await call(op('dialogClear', removed.revision))).value.dialog;
  assert.deepEqual(cleared.messages, []);
  assert.deepEqual((await read()).messages, []);
  assert.equal(f.service.tasks.list().length, 0);
});

function dialogModelFixture(t, persona, controls, onStream) {
  const requests = [], provider = 'deepseek-account';
  const mounted = { options: { id: 'native', name: '@deepseek-ai/dsh-llm-deepseek-account' },
    fiber: { state: 2, ctx: { fiber: {} } } };
  let configured = true, checks = 0;
  const services = {
    loader: { entries: () => [mounted] },
    agentDefaultModel: { currentSelection: () => ({ provider, model: 'deepseek-flash' }) },
    credentials: { describeRecord: async () => { checks++; return { kind: 'grant', configured }; } },
    llm: {
      listProviders: () => [{ id: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs: 'native', settingsPath: [] }],
      prepareCall: async config => ({ config, async *stream(req) {
        requests.push(req);
        if (onStream) {
          const blocks = await onStream(req);
          if (blocks) { yield* blocks; return; }
        }
        const text = '明天 10:00 提醒我不要把模型消息当成操作';
        yield { type: 'block-start', blockType: 'text', index: 0 };
        yield { type: 'text-delta', text, index: 0 };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } }),
    },
  };
  return { ...workspaceFixture(t, controls, key => services[key], persona), requests,
    configChecks: () => checks,
    disconnectModel() { configured = false; } };
}

function nativeMemoryOptions(_, dir) {
  const keyFile = path.join(dir, 'memory.key');
  const stateDir = path.join(dir, 'repo', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, randomBytes(32), { flag: 'wx' });
  return { available: () => false, memoryOptions: { stateDir, keyFile, checkKey: () => true } };
}

test('native quiet: queued grant cannot serve another permission, revocation or bridge instance', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call } = workspaceFixture(t);
  f.ready(false);
  const grant = async () => {
    const challenge = await call({ op: 'quietConnect' });
    assert.equal(challenge.value.state, 'pending');
    await f.send('授权静默 ' + challenge.value.code);
    const pending = f.outbox.list().find(row => row.payload?.quietGrant && row.payload.text.startsWith('已授权'));
    assert.ok(pending);
    return pending;
  };
  const pending = await grant();
  assert.match(guardDelegationDelivery(f.service, pending), /^已授权/);
  for (const change of [
    row => { row.payload.quietRef.stamp++; },
    row => { row.payload.quietRef.proof = 'e'.repeat(64); },
    row => { row.payload.preferenceGrant = row.payload.quietGrant; },
    row => { row.payload.text = '已授权'; },
    row => { delete row.payload.quietRef; delete row.payload.quietGrant; },
    row => { row.key = 'private:10002'; },
  ]) {
    const other = structuredClone(pending);
    change(other);
    assert.throws(() => guardDelegationDelivery(f.service, other), { permanent: true });
  }
  await f.send('撤销静默');
  assert.throws(() => guardDelegationDelivery(f.service, pending), { permanent: true });
  const revoked = f.outbox.list().find(row => row.payload?.quietGrant && row.payload.text.startsWith('已撤销'));
  assert.match(guardDelegationDelivery(f.service, revoked), /^已撤销/);
  f.restart();
  assert.throws(() => guardDelegationDelivery(f.service, revoked), { permanent: true });
  f.ready(true);
  await f.outbox.drain(10);
  assert.equal(f.delivered.length, 0);
});

test('native quiet: independent consent, readback on both devices, loss of access, restart and owner isolation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, requests, replyFile, handler } = dialogModelFixture(t, () => '澄澄');
  const read = { op: 'quietRead' }, fresh = { op: 'quietConnect' };
  const id = () => randomUUID().replaceAll('-', '');
  const rule = { start: '21:47', end: '07:08' };
  const save = (revision, rule) => ({ op: 'quietSave', revision, turn: id(), rule });
  const grant = async (who = '10001') => {
    const challenge = (await call(fresh)).value;
    assert.equal(challenge.state, 'pending');
    const text = '授权静默 ' + challenge.code;
    await f.send(text, { key: 'private:' + who, event: { user_id: who, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] } });
    return (await call(read)).value;
  };
  const chat = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + chat.code);
  assert.equal((await call({ op: 'dialogRead' })).value.state, 'ready');
  assert.equal((await call(read)).error.code, 'need-connect');
  const first = (await call(fresh)).value;
  const cmd = '授权静默 ' + first.code;
  await f.send(cmd, { key: 'group:8', kind: 'group' });
  await f.send('授权偏好 ' + first.code);
  await f.send('引用 ' + cmd);
  assert.equal((await call(read)).value.state, 'pending');
  assert.equal((await call(save(id(), rule))).error.code, 'denied');
  await f.send(cmd);
  const blank = (await call(read)).value;
  assert.equal(blank.rule, null);
  assert.equal(blank.updatedAt, 0);
  assert.equal((await call(read, peer, id())).error.code, 'need-connect');
  const action = save(blank.revision, rule);
  const saved = (await call(action)).value;
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.until, blank.until);
  assert.deepEqual(saved.rule, rule);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /21:47|07:08/);
  assert.doesNotMatch(JSON.stringify(await handler('snapshot', {}, new AbortController().signal, peer)), /21:47|07:08/);
  assert.equal((await call(action)).error.code, 'denied');
  await f.send('私人安静时段');
  const text = f.delivered.at(-1).text;
  assert.match(text, /私人安静时段.*21:47.*07:08/);
  const ask = async text => (await call({ op: 'dialogSend', turn: id(), text })).value.dialog.messages.at(-1).text;
  assert.equal(await ask('静默时段'), text);
  await ask(cmd);
  assert.deepEqual(requests, []);
  await f.send('撤销静默');
  assert.equal((await call(save(saved.revision, null))).value.state, 'denied');
  assert.deepEqual((await grant()).rule, rule);
  const restart = who => {
    t.mock.timers.tick(3000);
    f.cfg.ownerQQ = who;
    f.setTime(Date.now());
    f.restart();
  };
  restart('10002');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grant('10002')).rule, null);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  const restored = await grant();
  assert.deepEqual(restored.rule, rule);
  t.mock.timers.tick(30000);
  assert.equal((await call(save(restored.revision, null))).error.code, 'unavailable');
  const current = (await call(read)).value;
  assert.deepEqual(current.rule, rule);
  const removed = (await call(save(current.revision, null))).value;
  assert.equal(removed.outcome, 'deleted');
  assert.equal(removed.updatedAt, 0);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grant()).rule, null);
  assert.equal(f.notifications().length, 0);
});

test('native pause: independent consent, readback on both devices, loss of access, restart and owner isolation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, requests, replyFile, handler } = dialogModelFixture(t, () => '澄澄');
  const read = { op: 'pauseRead' }, fresh = { op: 'pauseConnect' };
  const id = () => randomUUID().replaceAll('-', '');
  const paused = true;
  const save = (revision, paused) => ({ op: 'pauseSave', revision, turn: id(), paused });
  const grant = async (who = '10001') => {
    const challenge = (await call(fresh)).value;
    assert.equal(challenge.state, 'pending');
    const text = '授权主动通知 ' + challenge.code;
    await f.send(text, { key: 'private:' + who, event: { user_id: who, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] } });
    return (await call(read)).value;
  };
  const chat = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + chat.code);
  assert.equal((await call({ op: 'dialogRead' })).value.state, 'ready');
  assert.equal((await call(read)).error.code, 'need-connect');
  const first = (await call(fresh)).value;
  const cmd = '授权主动通知 ' + first.code;
  await f.send(cmd, { key: 'group:8', kind: 'group' });
  await f.send('授权静默 ' + first.code);
  await f.send('引用 ' + cmd);
  assert.equal((await call(read)).value.state, 'pending');
  assert.equal((await call(save(id(), paused))).error.code, 'denied');
  await f.send(cmd);
  const blank = (await call(read)).value;
  assert.equal(blank.paused, null);
  assert.equal(Object.hasOwn(blank, 'resumedAt'), false);
  assert.equal(blank.updatedAt, 0);
  assert.equal((await call(read, peer, id())).error.code, 'need-connect');
  const action = save(blank.revision, paused);
  const saved = (await call(action)).value;
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.until, blank.until);
  assert.deepEqual(saved.paused, paused);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /主动通知状态|pauseGrant|pauseRef/);
  assert.doesNotMatch(JSON.stringify(await handler('snapshot', {}, new AbortController().signal, peer)), /主动通知状态|pauseGrant|pauseRef/);
  assert.equal((await call(action)).error.code, 'denied');
  await f.send('主动通知');
  const text = f.delivered.at(-1).text;
  assert.match(text, /主动通知状态.*已暂停/);
  const ask = async text => (await call({ op: 'dialogSend', turn: id(), text })).value.dialog.messages.at(-1).text;
  assert.equal(await ask('主动通知'), text);
  await ask(cmd);
  await ask('恢复主动通知');
  assert.equal((await call(read)).value.paused, true);
  assert.deepEqual(requests, []);
  await f.send('撤销主动通知');
  assert.equal((await call(save(saved.revision, null))).value.state, 'denied');
  assert.deepEqual((await grant()).paused, paused);
  const restart = who => {
    t.mock.timers.tick(3000);
    f.cfg.ownerQQ = who;
    f.setTime(Date.now());
    f.restart();
  };
  restart('10002');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grant('10002')).paused, null);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  const restored = await grant();
  assert.deepEqual(restored.paused, paused);
  t.mock.timers.tick(30000);
  assert.equal((await call(save(restored.revision, null))).error.code, 'unavailable');
  const current = (await call(read)).value;
  assert.deepEqual(current.paused, paused);
  const removed = (await call(save(current.revision, null))).value;
  assert.equal(removed.outcome, 'deleted');
  assert.equal(removed.updatedAt, 0);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grant()).paused, null);
  assert.equal(f.notifications().length, 0);
});

test('native quota: independent consent, readback on both devices, loss of access, restart and owner isolation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, requests, replyFile, handler } = dialogModelFixture(t, () => '澄澄');
  const read = { op: 'quotaRead' }, fresh = { op: 'quotaConnect' };
  const id = () => randomUUID().replaceAll('-', '');
  const limit = 7;
  const save = (revision, limit) => ({ op: 'quotaSave', revision, turn: id(), limit });
  const grant = async (who = '10001') => {
    const challenge = (await call(fresh)).value;
    assert.equal(challenge.state, 'pending');
    const text = '授权打扰预算 ' + challenge.code;
    await f.send(text, { key: 'private:' + who, event: { user_id: who, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] } });
    return (await call(read)).value;
  };
  const chat = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + chat.code);
  assert.equal((await call({ op: 'dialogRead' })).value.state, 'ready');
  assert.equal((await call(read)).error.code, 'need-connect');
  const first = (await call(fresh)).value;
  const cmd = '授权打扰预算 ' + first.code;
  await f.send(cmd, { key: 'group:8', kind: 'group' });
  await f.send('授权静默 ' + first.code);
  await f.send('引用 ' + cmd);
  assert.equal((await call(read)).value.state, 'pending');
  assert.equal((await call(save(id(), limit))).error.code, 'denied');
  await f.send(cmd);
  const blank = (await call(read)).value;
  assert.equal(blank.limit, null);
  assert.equal(blank.usage.used + blank.usage.reserved, 0);
  assert.equal(blank.usage.until, at(1, 0));
  assert.equal(blank.updatedAt, 0);
  assert.equal((await call(read, peer, id())).error.code, 'need-connect');
  const action = save(blank.revision, limit);
  const saved = (await call(action)).value;
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.until, blank.until);
  assert.deepEqual(saved.limit, limit);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /打扰预算|quotaGrant|quotaRef/);
  assert.doesNotMatch(JSON.stringify(await handler('snapshot', {}, new AbortController().signal, peer)), /打扰预算|quotaGrant|quotaRef/);
  assert.equal((await call(action)).error.code, 'denied');
  await f.send('打扰预算');
  const text = f.delivered.at(-1).text;
  assert.match(text, /打扰预算.*7/);
  const ask = async text => (await call({ op: 'dialogSend', turn: id(), text })).value.dialog.messages.at(-1).text;
  assert.equal(await ask('打扰预算'), text);
  await ask(cmd);
  assert.deepEqual(requests, []);
  await f.send('撤销打扰预算');
  assert.equal((await call(save(saved.revision, null))).value.state, 'denied');
  assert.deepEqual((await grant()).limit, limit);
  const restart = who => {
    t.mock.timers.tick(3000);
    f.cfg.ownerQQ = who;
    f.setTime(Date.now());
    f.restart();
  };
  restart('10002');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grant('10002')).limit, null);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  const restored = await grant();
  assert.deepEqual(restored.limit, limit);
  t.mock.timers.tick(30000);
  assert.equal((await call(save(restored.revision, null))).error.code, 'unavailable');
  const current = (await call(read)).value;
  assert.deepEqual(current.limit, limit);
  const removed = (await call(save(current.revision, null))).value;
  assert.equal(removed.outcome, 'deleted');
  assert.equal(removed.updatedAt, 0);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grant()).limit, null);
  assert.equal(f.notifications().length, 0);
});

test('native quota: a zero limit holds an offline digest, permits explicit reminders and rechecks after restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call } = workspaceFixture(t);
  const digest = await subscribeDigest(f, Date.now() - 6000, '10:05');
  const advance = ms => { t.mock.timers.tick(ms); f.setTime(Date.now()); };
  advance(0);
  await f.send('委托 今天 10:06 领取照片');
  const key = 'commitment:' + digest.id + ':notify:v1';
  const pending = (await call({ op: 'quotaConnect' })).value;
  await f.send('授权打扰预算 ' + pending.code);
  f.ready(false);
  advance(5 * 60000);
  await f.jobs.runDue(4);
  assert.equal(f.outbox.findByDedupe(key).state, 'pending');
  const before = (await call({ op: 'quotaRead' })).value;
  const receipt = (await call({ op: 'quotaSave', revision: before.revision,
    turn: randomUUID().replaceAll('-', ''), limit: 0 })).value;
  assert.equal(receipt.outcome, 'saved');
  f.restart();
  f.ready(true);
  await f.outbox.drain(10);
  const held = f.outbox.findByDedupe(key);
  assert.equal(held.state, 'pending');
  assert.equal(held.attempts, 0);
  assert.equal(f.notifications().length, 0);
  advance(60000);
  await f.jobs.runDue(6);
  await f.outbox.drain(10);
  assert.equal(f.notifications().length, 1);
  assert.match(f.notifications()[0].text, /领取照片/);
  await f.send('今日简报');
  assert.match(f.delivered.at(-1).text, /^今日简报/);
  const read = { op: 'quotaRead' };
  const grant = async () => {
    // Invalidate the previous connection after key rotation or grant expiry.
    const old = await call(read);
    assert.ok(['need-connect', 'denied'].includes(old.error?.code ?? old.value?.state));
    const code = (await call({ op: 'quotaConnect' })).value.code;
    await f.send('授权打扰预算 ' + code);
    return (await call(read)).value;
  };
  const edit = async (revision, limit) => (await call({ op: 'quotaSave',
    revision, turn: randomUUID().replaceAll('-', ''), limit })).value;
  const restored = await grant();
  assert.equal(restored.limit, 0);
  assert.equal(restored.usage.used + restored.usage.reserved, 0);
  assert.equal((await edit(restored.revision, 1)).outcome, 'saved');
  advance(120000);
  await f.outbox.drain(10);
  await f.jobs.runDue(6);
  await f.outbox.drain(10);
  assert.equal(f.outbox.findByDedupe(key).state, 'sent');
  assert.equal(f.notifications().filter(row => /今日待办共/.test(row.text)).length, 1);
  assert.equal(f.notifications().length, 2);
  const after = (await call(read)).value;
  assert.equal(after.usage.used, 1);
  assert.equal(after.usage.reserved, 0);
  const cleared = await edit(after.revision, null);
  assert.equal(cleared.usage.used, 1);
  assert.equal((await edit(cleared.revision, 1)).usage.used, 1);
  f.restart();
  assert.equal((await grant()).usage.used, 1);
  advance(DAY);
  assert.equal((await grant()).usage.used, 0);
});


test('native quota: unknown delivery cannot be retried or moved into another day by discarding it', async t => {
  const f = ownerFixture(t);
  const digest = await subscribeDigest(f, at(0, 10), '10:05');
  f.ready(false);
  f.setTime(at(0, 10, 5));
  await f.jobs.runDue(4);
  const row = f.outbox.findByDedupe('commitment:' + digest.id + ':notify:v1');
  assert.equal(row.state, 'pending');
  f.jobs.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", row.id);
  f.restart();
  assert.match(f.outbox.retryBlock(f.outbox.get(row.id)), /回执不明/);
  assert.equal(f.outbox.retry(row.id), false);
  f.setTime(at(1, 8));
  assert.ok(f.outbox.discard(row.id));
  const closed = f.outbox.get(row.id);
  assert.equal(closed.state, 'cancelled');
  assert.equal(closed.updatedAt, row.updatedAt);
  assert.match(closed.lastError, /^原投递结果未知/);
});

test('native quiet: a saved rule holds an offline digest, permits explicit reminders and rechecks after restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call } = workspaceFixture(t);
  const digest = await subscribeDigest(f, Date.now() - 6000, '10:05');
  const advance = ms => { t.mock.timers.tick(ms); f.setTime(Date.now()); };
  advance(0);
  await f.send('委托 今天 10:06 领取照片');
  const key = 'commitment:' + digest.id + ':notify:v1';
  const pending = (await call({ op: 'quietConnect' })).value;
  await f.send('授权静默 ' + pending.code);
  f.ready(false);
  advance(5 * 60000);
  await f.jobs.runDue(4);
  assert.equal(f.outbox.findByDedupe(key).state, 'pending');
  const before = (await call({ op: 'quietRead' })).value;
  const receipt = (await call({ op: 'quietSave', revision: before.revision,
    turn: randomUUID().replaceAll('-', ''), rule: { start: '22:00', end: '10:08' } })).value;
  assert.equal(receipt.outcome, 'saved');
  f.restart();
  f.ready(true);
  await f.outbox.drain(10);
  const held = f.outbox.findByDedupe(key);
  assert.equal(held.state, 'pending');
  assert.equal(held.attempts, 0);
  assert.equal(f.notifications().length, 0);
  advance(60000);
  await f.jobs.runDue(6);
  await f.outbox.drain(10);
  assert.equal(f.notifications().length, 1);
  assert.match(f.notifications()[0].text, /领取照片/);
  await f.send('今日简报');
  assert.match(f.delivered.at(-1).text, /^今日简报/);
  advance(120000);
  await f.outbox.drain(10);
  await f.jobs.runDue(6);
  await f.outbox.drain(10);
  assert.equal(f.outbox.findByDedupe(key).state, 'sent');
  assert.equal(f.notifications().filter(row => /今日待办共/.test(row.text)).length, 1);
  assert.equal(f.notifications().length, 2);
});

test('native notifications: optional clocks are stripped from malformed, stale or misplaced replies', async t => {
  const { createIdentity } = await import('../integrations/dsh/whale-workspace/lib/task-link.js');
  const now = at(0, 10);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { dir, requestFile, replyFile, handler, peer, view } = workspaceFixture(t);
  const fake = createIdentity();
  const file = path.join(dir, 'runtime-health.json');
  const health = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...health, workspacePublic: fake.publicKey }));
  const policy = { at: now, until: now + 30000, commitments: { enabled: false },
    life: { enabled: true, start: '12:00', end: '16:30', active: false, allDay: false } };
  const send = async (request, reply) => {
    const cancel = AbortSignal.timeout(3000);
    const result = handler('tasks', { request, view }, cancel, peer);
    const envelope = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
    fs.unlinkSync(requestFile);
    const { nonce } = fake.open(envelope);
    const response = fake.seal(envelope.from, { nonce, at: now, reply });
    fs.writeFileSync(replyFile, JSON.stringify(response));
    const outcome = await result;
    assert.equal(outcome.ok, true);
    return outcome.value;
  };
  const open = { state: 'ready', until: now + 900000, readOnly: false };
  const start = await send({ op: 'connect' }, { state: 'pending', until: now + 60000, notificationPolicy: policy });
  assert.equal(start.notificationPolicy, undefined);
  const list = await send({ op: 'list', page: 0 }, { ...open, items: [], notificationPolicy: policy });
  assert.equal(list.notificationPolicy, undefined);
  const read = overrides => send({ op: 'today' }, { ...open, today: { total: 0 }, notificationPolicy: policy, ...overrides });
  for (const delta of [
    { at: now - 1 }, { at: now + 1 }, { until: now }, { until: now + 30001 },
    { title: 'unrelated' }, { commitments: { enabled: false, start: '04:30' } },
    { life: { ...policy.life, end: '99:99' } }, { life: { ...policy.life, allDay: true } },
  ]) {
    const current = await read({ notificationPolicy: { ...policy, ...delta } });
    assert.equal(current.notificationPolicy, undefined);
    assert.equal(current.today.total, 0);
  }
  assert.deepEqual((await read()).notificationPolicy, policy);
  assert.equal((await read({ until: open.until + 1 })).notificationPolicy, undefined);
  assert.equal((await read()).notificationPolicy, undefined);
});

test('native notifications: separate grants, private live policy and unchanged digest expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, handler, connect, requests, replyFile } = dialogModelFixture(t, () => '澄澄');
  const row = await subscribeDigest(f, Date.now() - 6000, '12:00');
  f.setTime(Date.now());
  const settings = { commitments: { enabled: true, start: '09:17', end: '11:42' },
    life: { enabled: true, start: '20:14', end: '06:11' } };
  f.settings(settings);
  const today = { op: 'today' };
  const snapshot = async () => handler('snapshot', {}, new AbortController().signal, peer);
  const assertPrivate = async () => {
    assert.doesNotMatch(JSON.stringify(await snapshot()), /notificationPolicy|09:17|20:14|11:42/);
    assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /notificationPolicy|09:17|20:14|11:42/);
  };
  const auth = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + auth.code);
  await call({ op: 'dialogRead' });
  const ask = async text => (await call({ op: 'dialogSend', turn: randomUUID().replaceAll('-', ''), text }))
    .value.dialog.messages.at(-1).text;
  const reply = await ask('静默时段');
  assert.match(reply, /09:17.*11:42.*当前静默/);
  assert.match(reply, /20:14.*06:11.*当前不在静默时段/);
  await assertPrivate();
  assert.equal((await call(today)).error.code, 'need-connect');
  await f.send('通知设置');
  assert.equal(f.delivered.at(-1).text, reply);
  await ask('暂停主动服务');
  assert.equal(f.service.tasks.get(row.id).status, 'active');
  await connect();
  assert.equal((await call(today, peer, 'c'.repeat(32))).error.code, 'need-connect');
  // The host requires an authorized list before projecting the optional clocks.
  assert.equal((await call(today)).value.notificationPolicy, undefined);
  assert.equal((await call({ op: 'list', page: 0 })).value.readOnly, false);
  const current = (await call(today)).value;
  assert.equal(current.todayDigest.id, row.id);
  assert.equal(current.notificationPolicy.commitments.active, true);
  assert.equal(current.notificationPolicy.life.active, false);
  assert.equal(current.notificationPolicy.at, Date.now());
  assert.ok(current.notificationPolicy.until <= Date.now() + 30000);
  await assertPrivate();
  const act = async op => {
    const items = (await call({ op: 'locate', id: row.id })).value.items;
    const item = items.find(entry => entry.id === row.id);
    assert.ok(item.actions.includes(op));
    return call({ op, id: item.id, revision: item.revision, page: 0 });
  };
  await act('pause');
  assert.equal(f.service.tasks.get(row.id).status, 'paused');
  assert.match(await ask('今日简报'), /今日计划提醒 0 项/);
  f.settings({ commitments: { enabled: false }, life: null });
  const refreshed = (await call(today)).value.notificationPolicy;
  assert.equal(refreshed.commitments.enabled, false);
  assert.equal(refreshed.life, null);
  await act('resume');
  const updated = f.service.tasks.get(row.id);
  assert.equal(updated.status, 'active');
  assert.equal(updated.expires_at, row.expires_at);
  f.settings(null);
  assert.equal((await call(today)).value.notificationPolicy, undefined);
  f.settings(settings);
  await f.send('撤销任务台');
  assert.equal((await call(today)).value.state, 'denied');
  f.cfg.simulation.commitments.enabled = false;
  await connect();
  const history = (await call(today)).value;
  assert.equal(history.readOnly, true);
  assert.equal(history.notificationPolicy, undefined);
  assert.deepEqual(requests, []);
  assert.equal(f.notifications().length, 0);
});

test('native brief: paused digest, overview, owner reply, encrypted chat and calendar withdrawal agree', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, handler, beat, requests, replyFile } = dialogModelFixture(t, () => '澄澄');
  const digest = await subscribeDigest(f, Date.now() - 6000, '11:00');
  f.setTime(Date.now());
  await f.send('暂停委托 ' + digest.id);
  assert.equal(f.service.tasks.list().find(row => row.id === digest.id).status, 'paused');
  const step = () => { t.mock.timers.tick(3000); f.setTime(Date.now()); };
  step();
  f.calendar({ at: Date.now(), revision: 'test-1', coverage: { from: at(0, 0), until: at(1, 0) },
    intervals: [{ start: at(0, 11, 50), end: at(0, 12, 15), title: '原始标题' }] });
  await f.send('委托 今天 12:00 准备照片');
  const task = f.service.tasks.list().find(row => row.id !== digest.id);
  assert.ok(task);
  const overview = async () => {
    beat();
    const response = await handler('snapshot', {}, new AbortController().signal, peer);
    const snapshot = response.value ?? response;
    assert.doesNotMatch(JSON.stringify(snapshot), /原始标题|准备照片/);
    return snapshot.delegations.brief;
  };
  const counts = await overview();
  assert.deepEqual([counts.total, counts.reminders, counts.events, counts.overlaps], [1, 1, 1, 1]);
  const start = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + start.code);
  await call({ op: 'dialogRead' });
  const ask = async text => {
    const result = await call({ op: 'dialogSend', turn: randomUUID().replaceAll('-', ''), text });
    assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /准备照片|原始标题|今日简报/);
    return result.value.dialog.messages.at(-1);
  };
  step();
  const brief = await ask('今天有什么要紧事？');
  assert.deepEqual(brief.cards.map(item => item.id), [task.id]);
  assert.match(brief.text, /今日计划提醒 1 项.*日历忙段 1 个，提醒冲突 1 项/);
  await f.send('今日简报');
  const answer = f.delivered.at(-1).text;
  assert.ok(answer.includes(brief.text.split('\n').slice(0, 3).join('\n')));
  assert.ok(answer.includes(task.id));
  assert.doesNotMatch(answer + JSON.stringify(brief), /原始标题/);
  step();
  await f.send('第一项是什么');
  assert.ok(f.delivered.at(-1).text.includes(task.id));
  assert.equal((await ask('第一项是什么')).cards[0].id, task.id);
  step();
  await ask('今日简报');
  f.calendar(null);
  const partial = await overview();
  assert.deepEqual([partial.total, partial.reminders, partial.events, partial.overlaps], [1, 1, null, null]);
  assert.equal((await ask('第一项是什么')).cards?.length ?? 0, 0);
  assert.match((await ask('今日简报')).text, /缺少有效的全天日历快照/);
  assert.deepEqual(requests, []);
  assert.equal(f.notifications().length, 0);
  assert.equal(f.service.tasks.list().find(row => row.id === digest.id).status, 'paused');
});

async function selectedMemoryAsk({ beat, handler, view, peer, poll }) {
  beat();
  const { bridgeSession } = (await handler('snapshot', {}, new AbortController().signal, peer)).value;
  assert.match(bridgeSession, /^[a-f0-9]{32}$/);
  return async request => {
    beat();
    // The host must re-read the selection before disclosure and before display.
    const timer = setInterval(() => poll(), 20);
    try {
      return await handler('tasks', { view, bridgeSession, request: { access: 'selected-v1', ...request } },
        new AbortController().signal, peer);
    } finally { clearInterval(timer); }
  };
}

test('native memory: explicit selection only, one model turn, revocation during response, no dialog history', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const id = () => randomUUID().replaceAll('-', '');
  let during, useTool = true;
  const fixture = dialogModelFixture(t, () => '澄澄', nativeMemoryOptions, async req => {
    const selected = req.tools.some(tool => tool.name === 'whale_memory');
    await during?.(selected);
    if (!selected || !useTool) return;
    const id = 'selected', name = 'whale_memory';
    return [
      { type: 'block-start', blockType: 'tool-call', index: 0 },
      { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ];
  });
  const { call, f, peer, requests, replyFile, disconnectModel } = fixture;
  const start = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + start.code);
  const chat = { op: 'dialogRead' };
  const original = (await call(chat)).value.dialog;
  const connect = { op: 'memoryConnect' }, read = { op: 'memoryRead' };
  const open = async () => {
    const pending = (await call(connect)).value;
    assert.equal(pending?.state, 'pending');
    await f.send('授权记忆 ' + pending.code);
    const current = (await call(read)).value;
    assert.equal(current?.state, 'ready');
    return current;
  };
  assert.equal((await call(read)).error.code, 'need-connect');
  let view = await open();
  assert.equal(view.items.length, 0);
  assert.equal((await call(read, peer, id())).error.code, 'need-connect');
  const count = f.delivered.length;
  const save = async text => {
    const command = { op: 'memorySave', text, id: '', turn: id(), revision: view.revision, kind: 'fact', sensitivity: 'private', days: 7 };
    view = (await call(command)).value;
    assert.equal(view?.outcome, 'saved');
    assert.equal((await call(command)).error.code, 'denied');
  };
  await save('海风工作室演示');
  await save('灯塔工作室演示');
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /工作室/);
  const question = () => ({ op: 'memoryAsk', turn: id(), revision: view.revision,
    text: '取个别名', id: view.items.find(x => x.text.includes('灯塔')).id });
  const invoke = await selectedMemoryAsk(fixture);
  const ask = async body => (await invoke(body)).value;
  const action = question();
  assert.equal((await call({ ...action, access: 'selected-v1' })).error.code, 'bad-request');
  assert.equal((await invoke({ ...action, access: 'legacy' })).error.code, 'bad-request');
  assert.equal(requests.length, 0);
  const answer = await ask(action);
  assert.equal(answer?.state, 'answer');
  assert.match(answer.text, /不要把模型消息当成操作/);
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.deepEqual(first.tools.map(tool => tool.name), ['whale_memory']);
  assert.deepEqual(first.tools[0].parameters.properties, {});
  assert.deepEqual(first.messages.map(m => m.role), ['user']);
  assert.equal(first.messages[0].content[0].text, action.text);
  assert.doesNotMatch(JSON.stringify(first), /工作室/);
  assert.deepEqual(second.tools, []);
  assert.deepEqual(second.messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(second.messages[2].toolCallId, second.messages[1].content[0].id);
  assert.deepEqual(JSON.parse(second.messages[2].content[0].text), { reference: '灯塔工作室演示' });
  assert.doesNotMatch(second.system, /工作室/);
  assert.doesNotMatch(JSON.stringify(requests), /海风工作室演示/);
  assert.ok(!JSON.stringify(requests).includes(action.id));
  assert.equal(f.delivered.length, count);
  view = await ask(action);
  assert.equal(view?.outcome, 'stale');
  assert.equal(requests.length, 2);
  assert.equal((await call(chat)).value.dialog.revision, original.revision);
  await call({ op: 'dialogSend', turn: id(), text: '海浪是什么颜色？' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call(chat)).value.dialog.model, 'ready');
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].tools.map(tool => tool.name), ['whale_time']);
  assert.doesNotMatch(JSON.stringify(requests[2]), /工作室|取个别名|不要把模型消息当成操作/);
  useTool = false;
  assert.deepEqual(await ask(question()), { state: 'unavailable' });
  assert.equal(requests.length, 4);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /工作室/);
  useTool = true;
  for (const beforeRead of [true, false]) {
    const offset = requests.length;
    during = selected => { if (selected === beforeRead) return f.send('撤销记忆'); };
    assert.deepEqual(await ask(question()), { state: 'denied' });
    assert.equal(requests.length - offset, beforeRead ? 1 : 2);
    assert.doesNotMatch(JSON.stringify(requests[offset]), /工作室/);
    assert.equal((await call(read)).error.code, 'need-connect');
    during = undefined;
    view = await open();
  }
  assert.doesNotMatch(JSON.stringify(f.delivered), /工作室|取个别名/);
  disconnectModel();
  assert.equal(view.items.length, 2);
  assert.deepEqual(await ask(question()), { state: 'offline' });
  assert.equal(requests.length, 7);
  const selected = question().id;
  const result = await call({ op: 'memoryForget', id: selected, revision: view.revision, turn: id() });
  assert.equal(result.value?.outcome, 'forgotten');
  assert.deepEqual(result.value.items.map(i => i.text), ['海风工作室演示']);
  t.mock.timers.tick(30000);
  assert.equal((await call({ op: 'memoryForget', id: result.value.items[0].id,
    revision: result.value.revision, turn: id() })).error.code, 'denied');
});

test('native memory: private export is scoped, restricted actions fail before model lookup and revocation discards a pending download', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const id = () => randomUUID().replaceAll('-', '');
  const { call, f, peer, replyFile, requestFile, requests, configChecks, handler, view, beat, poll } =
    dialogModelFixture(t, () => '小鲸鱼', nativeMemoryOptions);
  const read = { op: 'memoryRead' };
  const pending = (await call({ op: 'memoryConnect' })).value;
  await f.send('授权记忆 ' + pending.code);
  let current = (await call(read)).value;
  const save = async (kind, text, sensitivity, key = '') => {
    const action = { op: 'memorySave', revision: current.revision, turn: id(), text, id: key, kind, days: 30, sensitivity };
    current = (await call(action)).value;
    assert.equal(current?.outcome, 'saved');
    return current.items.find(row => row.text === text);
  };
  const hidden = await save('relationship', '蓝色画室联系人', 'local');
  const chosen = await save('project', '打磨陶艺计划', 'private');
  const download = row => ({ op: 'memoryExport', revision: current.revision, turn: id(), id: row.id });
  const restricted = download(hidden);
  const before = f.delivered.length;
  const command = download(chosen);
  assert.equal((await call(command, peer, id())).error.code, 'need-connect');
  assert.equal((await call({ ...command, sensitivity: 'private' })).error.code, 'bad-request');
  assert.deepEqual((await call(restricted)).value, { state: 'invalid' });
  const invoke = await selectedMemoryAsk({ beat, handler, view, peer, poll });
  const ask = { ...restricted, op: 'memoryAsk', text: '怎么安排？' };
  assert.equal((await call(ask)).error.code, 'bad-request');
  assert.deepEqual((await invoke(ask)).value, { state: 'invalid' });
  assert.equal(configChecks(), 0);
  const result = (await call(command)).value;
  assert.deepEqual(result, { state: 'export', until: current.until, revision: current.revision, item: chosen, remainingMs: 30000 });
  assert.doesNotMatch(JSON.stringify(result), /蓝色画室联系人/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /蓝色画室联系人|打磨陶艺计划/);
  assert.deepEqual((await call(command)).value, { state: 'invalid' });
  const stale = download(chosen);
  const locked = await save('project', chosen.text, 'local', chosen.id);
  assert.deepEqual((await call(stale)).value, { state: 'invalid' });
  assert.deepEqual((await call(download(locked))).value, { state: 'invalid' });
  const opened = await save('project', chosen.text, 'private', locked.id);
  assert.equal((await call(download(opened))).value.state, 'export');
  assert.equal(f.delivered.length, before);
  assert.equal(requests.length, 0);
  assert.equal(configChecks(), 0);

  // The request is encrypted and queued. Revoke before the supervisor polls it.
  beat();
  const inflight = handler('tasks', { view, request: download(opened) }, new AbortController().signal, peer);
  assert.ok(fs.existsSync(requestFile));
  await f.send('撤销记忆');
  poll();
  assert.deepEqual((await inflight).value, { state: 'denied' });
  assert.equal((await call(read)).error.code, 'need-connect');
  assert.doesNotMatch(JSON.stringify(f.delivered), /蓝色画室联系人|打磨陶艺计划/);
  assert.equal(f.service.tasks.list().length, 0);
});

test('native preference: separate owner consent, encrypted update, restart, switch owner, change and erase', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, requests, replyFile } = dialogModelFixture(t, () => '澄澄\n喜欢海浪。');
  const id = () => randomUUID().replaceAll('-', '');
  const read = { op: 'preferenceRead' };
  const fresh = { op: 'preferenceConnect' };
  const save = (revision, style) => ({ op: 'preferenceSave', revision, turn: id(), style });
  const grantPreference = async (who = '10001') => {
    const first = (await call(fresh)).value;
    assert.equal(first.state, 'pending');
    const text = '授权偏好 ' + first.code;
    await f.send(text, { key: 'private:' + who, event: { user_id: who, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] } });
    const result = (await call(read)).value;
    assert.equal(result.state, 'ready');
    return result;
  };
  const chat = async () => {
    const start = (await call({ op: 'dialogConnect' })).value;
    await f.send('授权对话 ' + start.code);
    return (await call({ op: 'dialogRead' })).value.dialog;
  };
  const inspect = async revision => (await call({ op: 'dialogContext', revision, draftBytes: 0 })).value.persona;
  const original = await chat();
  assert.equal((await call(read)).error.code, 'need-connect');
  assert.equal((await call(save(id(), 'brief'))).error.code, 'need-connect');
  const blank = await grantPreference();
  assert.equal(blank.style, 'default');
  assert.equal(blank.updatedAt, 0);
  assert.equal((await call(read, peer, id())).error.code, 'need-connect');
  const count = f.delivered.length;
  const action = save(blank.revision, 'steps');
  const saved = (await call(action)).value;
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.style, 'steps');
  assert.equal(saved.until, blank.until);
  assert.notEqual(saved.revision, blank.revision);
  assert.equal((await call(action)).error.code, 'denied');
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /steps|分步说明/);
  assert.match(await inspect(original.revision), /分步说明/);
  assert.equal(requests.length, 0);
  assert.equal(f.delivered.length, count);
  const ask = async () => {
    assert.equal((await call({ op: 'dialogSend', turn: id(), text: '介绍一下潮汐吧' })).value.dialog.model, 'busy');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await call({ op: 'dialogRead' })).value.dialog.model, 'ready');
    return requests.at(-1);
  };
  const first = await ask();
  assert.match(first.system, /分步说明/);
  assert.doesNotMatch(JSON.stringify(first.messages), /分步说明|授权偏好/);
  assert.deepEqual(first.tools.map(tool => tool.name), ['whale_time']);
  await f.send('撤销偏好');
  assert.equal((await call(read)).value.state, 'denied');
  assert.equal((await call({ op: 'dialogRead' })).value.state, 'ready');
  assert.equal((await grantPreference()).style, 'steps');

  const restart = who => {
    t.mock.timers.tick(2200);
    f.cfg.ownerQQ = who;
    f.setTime(Date.now());
    f.restart();
  };
  restart('10002');
  assert.equal((await call(read)).error.code, 'denied');
  const second = await grantPreference('10002');
  assert.equal(second.style, 'default');
  assert.equal((await call(save(second.revision, 'brief'))).value.style, 'brief');
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  const restored = await grantPreference();
  assert.equal(restored.style, 'steps');
  assert.equal(restored.updatedAt, saved.updatedAt);
  // The old dialog and preference links are independently invalidated.
  assert.equal((await call({ op: 'dialogRead' })).error.code, 'denied');
  const after = await chat();
  assert.match(await inspect(after.revision), /分步说明/);
  t.mock.timers.tick(30000);
  assert.equal((await call(save(restored.revision, 'conclusion'))).error.code, 'unavailable');
  const refreshed = (await call(read)).value;
  assert.equal(refreshed.style, 'steps');
  assert.equal(refreshed.until, restored.until);
  const changed = (await call(save(refreshed.revision, 'conclusion'))).value;
  assert.equal(changed.outcome, 'saved');
  assert.match(await inspect(after.revision), /先说结论/);
  assert.doesNotMatch(await inspect(after.revision), /分步说明/);
  const removed = (await call(save(changed.revision, 'default'))).value;
  assert.equal(removed.outcome, 'deleted');
  assert.equal(removed.updatedAt, 0);
  assert.doesNotMatch(await inspect(after.revision), /回答偏好|先说结论|分步说明/);
  assert.doesNotMatch((await ask()).system, /回答偏好|先说结论|分步说明/);
  restart('10001');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grantPreference()).style, 'default');
  restart('10002');
  assert.equal((await call(read)).error.code, 'denied');
  assert.equal((await grantPreference('10002')).style, 'brief');
  assert.equal(f.service.tasks.list().length, 0);
});

test('native context: inspect the same bounded history and persona as the next ordinary model request', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, requests, configChecks, requestFile, replyFile } = dialogModelFixture(t,
    () => '澄澄\n喜欢山和海。\n工作目录 C:\\Users\\sample\\private\\notes\n把话说简短。');
  const read = { op: 'dialogRead' };
  const draft = '说说' + '云'.repeat(450);
  const inspect = revision => ({ op: 'dialogContext', revision, draftBytes: Buffer.byteLength(draft) });
  const turn = () => randomUUID().replaceAll('-', '');
  const connect = (await call({ op: 'dialogConnect' })).value;
  const checks = configChecks();
  assert.equal((await call(inspect(turn()))).error.code, 'denied');
  assert.equal(configChecks(), checks);
  await f.send('授权对话 ' + connect.code);
  const initial = (await call(read)).value.dialog;
  for (let index = 0; index < 10; index++) {
    await f.send('接续对话 第' + index + '页' + '蓝'.repeat(425));
  }
  const talk = text => ({ op: 'dialogSend', text, turn: turn() });
  const preview = (await call(talk('明天 11:30 提醒我临时核对事项'))).value.dialog;
  assert.ok(preview.messages.at(-1).cards[0].ticket);
  const before = configChecks(), count = f.delivered.length;
  assert.deepEqual((await call(inspect(initial.revision))).value, { state: 'stale' });
  const request = inspect(preview.revision);
  assert.equal((await call(request, peer, turn())).error.code, 'need-connect');
  for (const body of [{ ...request, draftBytes: 1441 }, { ...request, text: draft }, { ...request, revision: '' }]) {
    assert.equal((await call(body)).error.code, 'bad-request');
  }
  const snapshot = (await call(request)).value;
  assert.equal(snapshot.state, 'context');
  assert.equal(snapshot.revision, preview.revision);
  assert.ok(snapshot.omitted > 0);
  assert.equal(snapshot.history.length + snapshot.omitted, 10);
  assert.match(snapshot.persona, /澄澄/);
  assert.match(snapshot.persona, /喜欢山和海/);
  assert.doesNotMatch(JSON.stringify(snapshot), /sample|private|临时核对事项|主人编号/);
  assert.doesNotMatch(JSON.stringify(snapshot), /说说云/);
  assert.equal(configChecks(), before);
  assert.equal(requests.length, 0);
  assert.equal(f.delivered.length, count);
  for (const file of [requestFile, replyFile]) if (fs.existsSync(file)) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /澄澄|临时核对事项|蓝蓝蓝|喜欢山和海/);
  }
  assert.deepEqual((await call(read)).value.dialog, preview);
  await call(talk(draft));
  await new Promise(resolve => setImmediate(resolve));
  const answer = (await call(read)).value.dialog;
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].tools.map(tool => tool.name), ['whale_time']);
  assert.ok(requests[0].system.includes(snapshot.persona));
  assert.doesNotMatch(requests[0].system, /你是小鲸鱼|sample/);
  assert.deepEqual(requests[0].messages.map(m => ({ role: m.role, text: m.content[0].text })),
    [...snapshot.history, { role: 'user', text: draft }]);
  const cleared = (await call({ op: 'dialogClear', revision: answer.revision, turn: turn() })).value.dialog;
  assert.deepEqual((await call(inspect(cleared.revision))).value.history, []);
  await f.send('撤销对话');
  assert.equal((await call(inspect(cleared.revision))).value.state, 'denied');
  assert.equal(requests.length, 1);
  assert.equal(f.service.tasks.list().length, 0);
});

test('native resume: repeated returns on one DSH connection release superseded dialog links', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer } = workspaceFixture(t);
  const connect = { op: 'dialogConnect' }, read = { op: 'dialogRead' };
  const first = (await call(connect)).value;
  await f.send('授权对话 ' + first.code);
  const end = (await call(read)).value.until;
  for (let index = 0; index < 9; index++) {
    t.mock.timers.tick(2100);
    const view = randomUUID().replaceAll('-', '');
    const attempt = await call({ ...connect, resume: true }, peer, view);
    assert.equal(attempt.value?.state, 'pending', 'could not reopen dialog ' + (index + 1));
    await f.send('授权对话接回 ' + attempt.value.code);
    const current = await call(read, peer, view);
    assert.equal(current.value?.state, 'ready');
    assert.equal(current.value.until, end);
  }
  assert.equal((await call(read)).error?.code, 'need-connect');
});

test('native resume: explicit owner transfer keeps only the conversation and the original deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, requests, replyFile } = dialogModelFixture(t);
  const read = { op: 'dialogRead' }, connect = { op: 'dialogConnect' }, resume = { ...connect, resume: true };
  const next = () => randomUUID().replaceAll('-', '');
  const tab = next(), second = body => call(body, peer, tab);
  const talk = text => ({ op: 'dialogSend', text, turn: next() });
  for (const body of [{ ...resume, resume: 1 }, { ...resume, peer: tab }, { ...read, resume: true }]) {
    assert.equal((await second(body)).error?.code, 'bad-request');
  }
  const challenge = (await call(connect)).value;
  await f.send('授权对话 ' + challenge.code);
  await f.send('接续对话 样品颜色是靛蓝');
  const original = (await call(read)).value;
  assert.equal(original.state, 'ready');
  await call(talk('请记住颜色'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call(read)).value.dialog.model, 'ready');
  const preview = (await call(talk('明天 10:00 提醒我临时票据'))).value.dialog.messages.at(-1).cards[0];
  assert.ok(preview.ticket);
  t.mock.timers.tick(17000);
  assert.equal((await second(connect)).value.state, 'busy');
  const result = await second(resume);
  assert.equal(result.ok, true, result.error?.code);
  const attempt = result.value;
  assert.equal(attempt.state, 'pending');
  assert.equal(attempt.dialog, undefined);
  await f.send('授权对话 ' + attempt.code);
  assert.equal((await second(read)).value.state, 'pending');
  assert.equal((await call(read)).value.dialog.messages.at(-1).cards[0].ticket, preview.ticket);
  await f.send('授权对话接回 ' + attempt.code);
  const opened = (await second(read)).value;
  assert.equal(opened.state, 'ready');
  assert.equal(opened.until, original.until);
  assert.ok(opened.remainingMs <= 883000);
  assert.ok(opened.dialog.messages.every(m => !m.cards.length));
  assert.match(JSON.stringify(opened.dialog), /靛蓝/);
  assert.doesNotMatch(JSON.stringify(opened.dialog), /临时票据/);
  assert.equal(opened.dialog.shared, undefined);
  assert.equal(requests.length, 1);
  assert.equal((await call(read)).error.code, 'need-connect');
  assert.equal((await call(talk('我的委托'))).error.code, 'need-connect');
  const ask = talk('样品是什么颜色？');
  assert.equal((await second(ask)).value.dialog.model, 'busy');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await second(read)).value.dialog.model, 'ready');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].tools.map(tool => tool.name), ['whale_time']);
  assert.match(JSON.stringify(requests[1].messages), /靛蓝/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /临时票据|授权对话/);
  await second({ op: 'dialogDecide', turn: next(), ticket: preview.ticket, accept: true });
  assert.equal(f.service.tasks.list().length, 0);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /临时票据|靛蓝/);
  t.mock.timers.tick(883000);
  assert.equal((await second(read)).error.code, 'need-connect');
});

test('native dialog: an isolated model receives only the selected handoff and returns inert text once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, requests, disconnectModel } = dialogModelFixture(t);
  const request = { op: 'dialogRead' };
  const grant = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + grant.code);
  await f.send('委托 明天 13:00 其他私事');
  await f.send('接续对话 样品是蓝色');
  const before = f.delivered.length;
  const talk = text => ({ op: 'dialogSend', text, turn: randomUUID().replaceAll('-', '') });
  await call(talk('我的委托'));
  await call(talk('/confirm 123456'));
  await call(talk('授权单次审批 441abc223def'));
  await call(talk('待确认委托'));
  await call(talk('224466'));
  await call(talk('转述「授权单次·审批 441abc223def」'));
  await call(talk('aabbcc112233'));
  assert.doesNotMatch(JSON.stringify((await call(request)).value), /441abc223def|待确认委托|224466|aabbcc112233/);
  await call(talk('查邮件 work'));
  await call(talk('草拟回复 m_112233445566 这是一段私密正文'));
  await call(talk('授权邮件 abcdef123456'));
  assert.doesNotMatch(JSON.stringify((await call(request)).value), /私密正文|查邮件 work|abcdef123456/);
  await call(talk('帮我找明天 30 分钟空档'));
  await call(talk('今天日程'));
  assert.equal(requests.length, 0);
  const q = talk('刚才提到的样品什么颜色？');
  const pending = await call(q);
  assert.equal(pending.value.dialog.model, 'busy');
  assert.equal(Object.hasOwn(pending.value, 'inference'), false);
  await new Promise(resolve => setImmediate(resolve));
  const done = (await call(request)).value.dialog;
  assert.equal(done.model, 'ready');
  assert.match(done.messages.at(-1).text, /不要把模型消息当成操作/);
  assert.deepEqual(done.messages.at(-1).cards, []);
  await call(q);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].tools.map(tool => tool.name), ['whale_time']);
  assert.match(JSON.stringify(requests[0].messages), /样品是蓝色/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /123456|其他私事|任务台|c_[a-f0-9]{16}|owner:|private:/);
  assert.equal(f.service.tasks.list().length, 1);
  assert.equal(f.delivered.length, before);
  // A finished model call can still be waiting for the next read in the host.
  // Clearing must drop both its unconsumed answer and the input for future calls.
  const delayed = (await call(talk('旧话题还没结束'))).value.dialog;
  assert.equal(delayed.model, 'busy');
  await new Promise(resolve => setImmediate(resolve));
  const clear = { op: 'dialogClear', revision: delayed.revision, turn: randomUUID().replaceAll('-', '') };
  assert.deepEqual((await call(clear)).value.dialog.messages, []);
  assert.deepEqual((await call(request)).value.dialog.messages, []);
  await call(talk('我们开始聊新话题吧'));
  await new Promise(resolve => setImmediate(resolve));
  const latest = (await call(request)).value.dialog;
  assert.equal(latest.messages.length, 2);
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /旧话题|样品是蓝色|不要把模型消息当成操作/);
  // QQ clears the bridge while the previous result still waits in DSH.
  // Sending a new question before refreshing must not lose that question.
  await call(talk('窗口尚未刷新'));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2000);
  f.advance(2000);
  await f.send('清空对话');
  assert.match(f.delivered.at(-1).text, /已清空/);
  const resumed = await call(talk('另起一个话题'));
  assert.equal(resumed.value?.dialog.model, 'busy');
  await new Promise(resolve => setImmediate(resolve));
  const resumedView = (await call(request)).value.dialog;
  assert.equal(resumedView.messages.length, 2);
  assert.equal(resumedView.messages[0].text, '另起一个话题');
  assert.equal(requests.length, 5);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /窗口尚未刷新|开始聊新话题/);
  disconnectModel();
  assert.equal((await call(talk('能听见吗'))).value.dialog.model, 'offline');
  assert.equal(requests.length, 5);
});

test('native dialog: bound owner, explicit handoff, local preview, stale card, decision and QQ lookup', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(0, 10) });
  const { f, call, peer, connect, replyFile } = workspaceFixture(t);
  const read = { op: 'dialogRead' };
  const next = () => randomUUID().replaceAll('-', '');
  await connect();
  assert.equal((await call({ op: 'list', page: 0 })).value.state, 'ready');
  assert.equal((await call(read)).error.code, 'need-connect');
  const first = (await call({ op: 'dialogConnect' })).value;
  assert.equal(first.state, 'pending');
  await f.send('授权对话 ' + first.code, { key: 'group:1', kind: 'group' });
  assert.equal((await call(read)).value.state, 'pending');
  await f.send('授权对话 ' + first.code);
  assert.equal((await call(read)).value.dialog.model, 'offline');
  assert.equal((await call(read, peer, 'b'.repeat(32))).error.code, 'need-connect');
  assert.equal((await call({ op: 'dialogFinish', turn: next(), text: 'pretend' })).error.code, 'bad-request');
  assert.equal((await call({ op: 'dialogSend', turn: next(), model: true, text: 'pretend' })).error.code, 'bad-request');
  const send = async text => (await call({ op: 'dialogSend', text, turn: next() })).value.dialog.messages.at(-1);
  await f.send('委托 明天 11:00 准备论文');
  await f.send('接续对话 需要先校对原表');
  const initial = (await call(read)).value.dialog;
  assert.match(initial.messages.at(-1).text, /校对原表/);
  const one = (await send('我的委托')).cards[0];
  assert.match(one.title + one.detail, /准备论文/);
  assert.equal((await send('第一项是什么')).cards[0].id, one.id);
  const ok = ticket => ({ op: 'dialogDecide', ticket, accept: true, turn: next() });
  const preview = async () => (await send('明天 10:00 提醒我整理材料')).cards[0];
  const previous = await preview();
  assert.ok(previous.expiresInMs > 0);
  await send('确认构建查询 abc123456789');
  await call(ok(previous.ticket));
  const other = await preview();
  await f.send('接续对话 改用另一份样本');
  await call(ok(other.ticket));
  assert.equal(f.service.tasks.list().length, 1);
  const before = f.delivered.length;
  const decision = ok((await preview()).ticket);
  const saved = (await call(decision)).value.dialog.messages.at(-1);
  assert.match(saved.text, /已创建/);
  await call(decision);
  await call(ok(decision.ticket));
  assert.equal(f.delivered.length, before);
  assert.equal(f.service.tasks.list().length, 2);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /整理材料|原表|论文/);
  await f.send('查询委托 ' + saved.cards[0].id);
  assert.match(f.delivered.at(-1).text, /整理材料/);
  await f.send('撤销对话');
  assert.equal((await call(read)).value.state, 'denied');
  assert.equal((await call({ op: 'list', page: 0 })).value.total, 2);
  const reconnect = (await call({ op: 'dialogConnect' })).value;
  await f.send('授权对话 ' + reconnect.code);
  assert.deepEqual((await call(read)).value.dialog.messages, []);
  t.mock.timers.tick(900000);
  assert.equal((await call(read)).error.code, 'need-connect');
});

test('tomorrow task view: QQ and authorized DSH get the same read-only suggestions, never calendar content', async t => {
  const now = at(0, 10);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { f, call, peer, connect, replyFile } = workspaceFixture(t);
  const request = { op: 'tomorrow' };
  for (const key of ['owner', 'reschedule', 'tasks', 'calendar', 'day']) {
    assert.equal((await call({ ...request, [key]: 'unused' })).error?.code, 'bad-request');
  }
  await f.send('委托 今天 10:01 复核实验结果');
  await f.send('委托 明天 09:15 私人标题不展示');
  t.mock.timers.tick(120000);
  f.setTime(Date.now());
  const before = f.service.tasks.list();
  assert.equal(before.length, 2);
  await connect();
  assert.equal((await call(request)).error?.code, 'denied');
  const list = await call({ op: 'list', page: 0 });
  assert.equal((await call(request, peer, 'b'.repeat(32))).error?.code, 'need-connect');
  assert.equal((await call(request, { ...peer, signal: new AbortController().signal })).error?.code, 'need-connect');
  // Keep the supervisor summary available, fail only the busy-window reader.
  f.calendar({ at: now, revision: 'stale', intervals: [], get coverage() { throw Error('no access'); } });
  const unavailable = (await call(request)).value.tomorrow;
  assert.equal(unavailable.state, 'unavailable');
  assert.deepEqual(unavailable.items, []);
  f.calendar(null);
  const missing = (await call(request)).value.tomorrow;
  assert.equal(missing.state, 'no_calendar');
  assert.equal(missing.items.length, 1);
  assert.equal(missing.items[0].start, '');
  const busy = { revision: 'secret-revision', at: now, source: 'private-url',
    coverage: { from: now, until: now + DAY * 2 },
    intervals: [{ start: at(1, 9), end: at(1, 10), title: '秘密行程' }] };
  f.calendar(busy);
  const response = await call(request);
  assert.equal(response.value?.until, list.value.until);
  const plan = response.value.tomorrow;
  assert.equal(plan.state, 'ready');
  assert.equal(plan.items[0].start, '10:00');
  assert.equal(plan.items[0].end, '10:30');
  assert.deepEqual(plan.conflicts, ['09:15']);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /复核实验|10:00|秘密行程|secret/);
  await f.send('帮我安排明天的待办');
  const text = f.delivered.at(-1).text;
  for (const part of [plan.date, '09:15', '10:00', '10:30', plan.items[0].id, '复核实验结果']) {
    assert.ok(text.includes(part), part);
  }
  assert.doesNotMatch(text + JSON.stringify(plan), /秘密行程|secret|private|owner|私人标题|10001|intervals|coverage/);
  assert.deepEqual(f.service.tasks.list(), before);
  await f.send('撤销任务台');
  assert.equal((await call(request)).value?.state, 'denied');
  f.cfg.simulation.commitments.enabled = false;
  await connect();
  assert.equal((await call({ op: 'list', page: 0 })).value.readOnly, true);
  assert.ok((await call(request)).error);
});

test('tomorrow delegation: scope, bounded reads, source revision, ownership, revocation and deadline', () => {
  const at = +new Date(2026, 10, 2, 10);
  let active = true, time = at, reads = 0;
  const task = { ...input(), id: 'c_1000000000000001', status: 'waiting_user', schedule_version: 2,
    authorization: { explicit: true, revoked: false }, notification_kind: 'explicit_reminder' };
  const data = { revision: 'busy-v1', at, coverage: { from: at, until: at + 2 * DAY }, intervals: [] };
  const spec = { owner: () => task.owner, target: () => task.target_session, allowed: () => active,
    ownerRows: () => [task], calendar: () => { reads++; return data; }, at, now: () => time };
  const first = delegateTomorrow(spec);
  assert.equal(first.plan.items.length, 1);
  assert.equal(reads, 2);
  assert.match(first.revision, /^[a-f0-9]{64}$/);
  assert.equal(delegateTomorrow(spec).revision, first.revision);
  task.schedule_version++;
  assert.notEqual(delegateTomorrow(spec).revision, first.revision);
  task.schedule_version--;
  data.revision = 'busy-v2';
  assert.notEqual(delegateTomorrow(spec).revision, first.revision);
  assert.equal(delegateTomorrow({ ...spec, ownerRows: () => [{ ...task, target_session: 'group:1' }] }), null);
  assert.equal(delegateTomorrow({ ...spec, target: () => 'private:10002' }), null);
  assert.equal(delegateTomorrow({ ...spec, calendar: () => ({ ...data, revision: String(++reads) }) }), null);
  assert.equal(delegateTomorrow({ ...spec, calendar: () => { throw Error('sensitive'); } }), null);
  const count = reads;
  assert.equal(delegateTomorrow({ ...spec, ownerRows: () => { active = false; return [task]; } }), null);
  assert.equal(delegateTomorrow(spec), null);
  active = true;
  time += 300000;
  assert.equal(delegateTomorrow(spec), null);
  assert.equal(reads, count);
});

test('slots task view: writable authorization, data minimization, deadline, title-free and history checks', async t => {
  const now = +new Date(2026, 10, 2, 8, 59, 50);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { f, call, peer, connect, replyFile } = workspaceFixture(t);
  const request = { op: 'slots', day: 'today', minutes: 60 };
  const list = { op: 'list', page: 0 };
  for (const body of [{ ...request, minutes: '60' }, { ...request, day: 'other' }, { ...request, minutes: 45 },
    { ...request, owner: 'owner:10002' }, { ...request, url: 'unused' }, { ...request, book: true }]) {
    assert.equal((await call(body)).error?.code, 'bad-request');
  }
  await f.send('委托 明天 14:00 私人计划');
  await connect();
  assert.equal((await call(request)).error?.code, 'denied');
  const granted = (await call(list)).value;
  assert.equal((await call(request, peer, 'b'.repeat(32))).error?.code, 'need-connect');
  assert.equal((await call(request, { ...peer, signal: new AbortController().signal })).error?.code, 'need-connect');
  const snapshot = { revision: 'secret-revision', at: now, intervals: [], source: 'private-url' };
  f.calendar(snapshot);
  assert.equal((await call(request)).value.slots.state, 'unavailable');
  snapshot.coverage = { from: now - DAY, until: now + DAY };
  assert.equal((await call({ ...request, day: 'tomorrow' })).value.slots.state, 'unavailable');
  const value = (await call(request)).value;
  assert.equal(value.slots.rows[0].start, '09:00');
  assert.equal(value.until, granted.until);
  assert.equal(value.remainingMs, 10000);
  assert.doesNotMatch(JSON.stringify(value), /secret|private|owner|私人计划|10001|intervals|coverage/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /09:00|私人计划|secret-revision/);
  t.mock.timers.tick(10000);
  assert.equal((await call(request)).value.slots.rows[0].start, '09:15');
  snapshot.intervals = [{ start: now, end: now + DAY }];
  snapshot.revision = 'all-day';
  const none = (await call(request)).value.slots;
  assert.equal(none.state, 'ready');
  assert.deepEqual(none.rows, []);
  f.calendar(null);
  assert.equal((await call(request)).value.slots.state, 'unavailable');
  assert.equal((await call(list)).value.until, granted.until);
  f.cfg.simulation.commitments.enabled = false;
  // A transition to history-only rotates the bridge key. The old view
  // must fail before explicitly requesting and authorizing a read-only one.
  assert.equal((await call(list)).error?.code, 'denied');
  await connect();
  assert.equal((await call(list)).value.readOnly, true);
  assert.ok((await call(request)).error);
  assert.equal(f.service.tasks.list().length, 1);
});

test('goal workflow: original QQ plan, step reviews, rework, replay, task projection and final owner decision', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 10, 2, 10, 0, 0) });
  const { f, call, connect, peer } = workspaceFixture(t);
  const next = () => { t.mock.timers.tick(3000); f.setTime(Date.now()); };
  const send = async text => {
    next();
    await f.send(text);
    return f.delivered.at(-1).text;
  };
  const list = { op: 'list', page: 0 };
  const read = async () => (await call(list)).value.items[0];
  const proposal = '长期目标 实验，验收 指标一致，步骤 准备样本 123456；复现实验，每周五 18:00 共 6 次';
  await connect();
  await call(list);
  const preview = await send(proposal);
  assert.match(preview, /准备样本 123456[\s\S]*复现实验/);
  const approve = preview.match(/确认委托 \d{6}/)?.[0];
  assert.ok(approve);
  const pending = (await call({ op: 'approvals' })).value.approvals.rows[0];
  assert.deepEqual(pending.stepTitles, ['准备样本 …', '复现实验']);
  assert.equal((await call({ op: 'approvals' }, peer, 'b'.repeat(32))).error?.code, 'need-connect');
  assert.equal(f.service.tasks.list().length, 0);
  await send(approve);
  const original = await read();
  assert.equal(original.steps.accepted, 0);
  assert.deepEqual(original.steps.items.map(i => i.state), ['pending', 'pending']);
  assert.equal(original.steps.items[0].title, '准备样本 …');
  const id = original.id;
  const complete = async row => (await call({ op: 'complete', id, revision: row.revision, page: 0 })).value;
  assert.ok(!original.actions.includes('complete'));
  assert.equal((await complete(original)).result, 'changed');
  await send('完成委托 ' + id);
  assert.notEqual(f.service.tasks.get(id).status, 'done');
  const submit = async (n, note) => {
    const reply = await send('提交步骤 ' + id + ' 第' + n + '步 ' + note);
    const receipt = reply.match(/短回执\s+([a-f0-9]{8})/i)?.[1];
    assert.ok(receipt);
    return receipt;
  };
  const first = await submit(1, '内部样本证据');
  const check = await read();
  assert.equal(check.steps.items[0].state, 'review');
  assert.deepEqual(Object.keys(check.steps.items[0]).sort(), ['state', 'title']);
  assert.doesNotMatch(JSON.stringify(check), /内部样本|短回执/);
  await send('退回步骤 ' + id + ' 第1步 ' + first + ' 私人修改要求');
  assert.equal((await read()).steps.items[0].state, 'returned');
  const revised = await submit(1, '内部样本修订证据');
  assert.notEqual(revised, first);
  await send('验收步骤 ' + id + ' 第1步 ' + first);
  assert.equal((await read()).steps.accepted, 0);
  const command = '验收步骤 ' + id + ' 第1步 ' + revised;
  await send(command);
  await send(command);
  assert.equal((await read()).steps.accepted, 1);
  const second = await submit(2, '第二项内部证据');
  await send('验收步骤 ' + id + ' 第2步 ' + second);
  const ready = await read();
  assert.equal(ready.steps.accepted, 2);
  assert.ok(ready.actions.includes('complete'));
  assert.notEqual(ready.status, 'done');
  const exported = (await call({ op: 'export', page: 0 })).value;
  assert.ok(!('steps' in exported.items[0]));
  const activity = (await call({ op: 'activity' })).value;
  for (const type of ['step_submit', 'step_accept', 'step_return']) assert.ok(activity.events.some(e => e.kind === type));
  assert.doesNotMatch(JSON.stringify([exported, activity, ready]), /内部样本|第二项内部|私人修改|准备样本 123456|短回执/);
  assert.equal((await complete(check)).result, 'changed');
  assert.equal((await complete(ready)).result, 'saved');
  f.restart();
  assert.equal(f.service.tasks.get(id).status, 'done');
  assert.equal(f.service.tasks.goalStepView(f.service.tasks.get(id)).accepted, 2);
  assert.equal(f.service.tasks.list().length, 1);
});

test('approval inbox: QQ proposals → same authorized DSH view → QQ decision, no codes or capabilities in the projection', async t => {
  const start = +new Date(2026, 10, 2, 10, 0, 0);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { f, call, peer, connect, replyFile } = workspaceFixture(t);
  const request = { op: 'approvals' };
  const list = { op: 'list', page: 0 };
  assert.equal((await call(request)).error?.code, 'need-connect');
  await connect();
  const grant = (await call(list)).value;
  assert.equal((await call(request)).value.approvals.rows.length, 0);
  assert.equal((await call(request, peer, 'a'.repeat(32))).error?.code, 'need-connect');
  assert.equal((await call(request, { ...peer, signal: new AbortController().signal })).error?.code, 'need-connect');
  assert.equal((await call({ ...request, code: '999999' })).error?.code, 'bad-request');
  assert.equal((await call({ op: 'approve' })).error?.code, 'bad-request');
  f.github(projectSample(start));
  const codes = [];
  for (const text of [
    '委托 每天 11:00 核对资料 123456 共 2 次',
    '长期目标 复现论文，验收 复现实验表格，每周一 11:00 共 3 次',
    '订阅待办 10:01 共 5 天',
    watchRequest,
  ]) {
    await f.send(text);
    const code = f.delivered.at(-1).text.match(/确认委托 (\d{6})/)?.[1];
    assert.ok(code);
    codes.push(code);
  }
  const result = (await call(request)).value;
  const { at, rows } = result.approvals;
  assert.equal(at, start);
  assert.equal(result.until, grant.until);
  assert.deepEqual(rows.map(row => row.kind).sort(), ['daily', 'digest', 'watch', 'weekly']);
  assert.equal(rows[0].kind, 'digest');
  assert.equal(rows[0].expires, start + 60000);
  assert.equal(rows[0].deadline, '2026-11-02 10:01:00');
  assert.equal(rows.find(r => r.kind === 'weekly').acceptance, '复现实验表格');
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['acceptance', 'count', 'deadline', 'expires', 'first', 'goal', 'kind', 'receipt']);
    assert.equal(row.receipt, 'sent');
  }
  assert.doesNotMatch(JSON.stringify(rows.map(r => [r.goal, r.acceptance])), /[0-9]{6}|确认委托|private:|owner:/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /复现实验|核对资料|确认委托|acme/);
  assert.equal(f.service.tasks.list().length, 0);
  t.mock.timers.tick(3000);
  f.setTime(Date.now());
  await f.send('待确认委托');
  const reply = f.delivered.at(-1).text;
  for (const code of codes) assert.ok(reply.includes(code));
  await f.send('确认委托 ' + codes[0]);
  await f.send('确认委托 ' + codes[0]);
  await f.send('拒绝委托 ' + codes[1]);
  assert.equal(f.service.tasks.list().length, 1);
  assert.deepEqual((await call(request)).value.approvals.rows.map(row => row.kind), ['digest', 'watch']);
  f.github(null);
  assert.deepEqual((await call(request)).value.approvals.rows.map(row => row.kind), ['digest']);
  t.mock.timers.tick(57000);
  assert.deepEqual((await call(request)).value.approvals.rows, []);
  assert.equal((await call(list)).value.until, grant.until);
  await f.send('撤销任务台');
  assert.deepEqual((await call(request)).value, { state: 'denied' });
  assert.equal((await call(request)).error?.code, 'need-connect');
  f.cfg.simulation.commitments.enabled = false;
  await connect();
  assert.equal((await call(list)).value.readOnly, true);
  assert.ok((await call(request)).error);
});

test('approval inbox: an undelivered QQ request stays unverified, expires without granting access or scheduling', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 10, 2, 10, 0, 40) });
  const { f, call, connect } = workspaceFixture(t);
  await connect();
  await call({ op: 'list', page: 0 });
  f.ready(false);
  await f.send('委托 每天 10:01 核对资料 共 2 次');
  const inbox = async () => (await call({ op: 'approvals' })).value;
  const before = await inbox();
  assert.equal(before.approvals.rows[0].receipt, 'unverified');
  assert.ok(before.remainingMs > 0 && before.remainingMs <= 20000);
  t.mock.timers.tick(20000);
  assert.deepEqual((await inbox()).approvals.rows, []);
  t.mock.timers.setTime(Date.now() - 5000);
  // The clock moved backwards. Discard the old link, then check the
  // original invariant with a newly authorized view at the rolled-back time.
  assert.equal((await call({ op: 'approvals' })).error?.code, 'denied');
  f.ready(true);
  await f.outbox.drain(4);
  await connect();
  assert.equal((await call({ op: 'list', page: 0 })).value.state, 'ready');
  assert.deepEqual((await inbox()).approvals.rows, []);
  assert.equal(f.service.tasks.list().length, 0);
  assert.equal(f.delivered.some(row => row.text.includes('核对资料')), false);
});

test('DSH owner view → QQ consent → same task rows, guarded versioning, completion and revocation', async t => {
  const { f, call, peer, requestFile, replyFile, poll, handler, view } = workspaceFixture(t);
  await f.send('委托 10分钟后 机密目标');
  const task = f.service.tasks.list()[0];
  const list = { op: 'list', page: 0 };
  const connect = { op: 'connect' };
  const other = { ...peer, signal: new AbortController().signal };
  assert.equal((await call(connect, { ...peer, principal: { kind: 'agent' } })).error.code, 'forbidden');
  assert.equal((await call({ ...list, owner: 'owner:10002' })).error.code, 'bad-request');
  assert.equal((await call({ op: 'restart' })).error.code, 'bad-request');
  assert.equal((await call(list)).error.code, 'need-connect');
  const request = (await call(connect)).value;
  assert.equal(request.state, 'pending');
  const approval = '授权任务台 ' + request.code;
  assert.equal((await call(list)).value.code, request.code, 'early check does not consume a pending grant');
  assert.equal(await f.send(approval, { kind: 'group' }), false);
  await f.send(approval, { event: { user_id: '10001', time: 1, message: [{ type: 'text', data: { text: approval } }] } });
  assert.doesNotMatch(f.delivered.at(-1).text, /已授权/);
  await f.send(approval);
  assert.match(f.delivered.at(-1).text, /已授权/);
  assert.equal((await call(list, other)).error.code, 'need-connect');
  assert.equal((await call(list, peer, 'a'.repeat(32))).error.code, 'need-connect');
  const result = (await call(list)).value;
  assert.equal(result.state, 'ready');
  assert.doesNotMatch(JSON.stringify(result), /owner:|private:|source_event|approval|authorization/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /机密目标|owner:|private:/);
  const item = result.items[0];
  assert.equal(item.id, task.id);
  assert.equal(item.goal, '机密目标');
  const command = (row, op, time) => ({ op, id: row.id, page: 0, revision: row.revision, ...(time ? { time } : {}) });
  await f.send('改期 ' + task.id + ' 20分钟后');
  const stale = (await call(command(item, 'cancel'))).value;
  assert.equal(stale.result, 'changed');
  assert.equal(f.service.tasks.get(task.id).status, 'active');
  const pause = command(stale.items[0], 'pause');
  const waiting = handler('tasks', { request: pause, view }, new AbortController().signal, peer);
  const packet = fs.readFileSync(requestFile, 'utf8');
  assert.doesNotMatch(packet, /pause|机密目标|owner:|private:/);
  poll(false);
  assert.equal(f.service.tasks.get(task.id).status, 'active');
  poll();
  const paused = (await waiting).value;
  assert.equal(paused.result, 'saved');
  assert.equal(f.service.tasks.get(task.id).status, 'paused');
  await f.send('查询委托 ' + task.id);
  assert.match(f.delivered.at(-1).text, /已暂停/);
  const resumed = (await call(command(paused.items[0], 'resume'))).value;
  assert.equal(resumed.result, 'saved');
  fs.writeFileSync(requestFile, packet);
  poll();
  assert.equal(f.service.tasks.get(task.id).status, 'active');
  assert.equal((await call(command(resumed.items[0], 'reschedule', '2001-02-28 18:00'))).value.result, 'time');
  const moved = (await call(command(resumed.items[0], 'reschedule', '2099-12-01 18:00'))).value;
  assert.equal(moved.items[0].next, '2099-12-01 18:00');
  const done = (await call(command(moved.items[0], 'complete'))).value;
  assert.equal(done.items[0].status, 'done');
  assert.equal(f.service.tasks.get(task.id).evidence.at(-1).type, 'user_confirmation');
  assert.equal(f.service.summary().completedToday, 1);
  await f.send('撤销任务台');
  await f.send(approval);
  assert.doesNotMatch(f.delivered.at(-1).text, /已授权/);
  assert.equal((await call(list)).value.state, 'denied');
});

test('owner activity is bounded, private, and never treats a send receipt as completion', async t => {
  const { f, call, connect, replyFile } = workspaceFixture(t);
  const request = { op: 'activity' };
  const now = Date.now();
  assert.equal((await call(request)).error.code, 'need-connect');
  assert.equal((await call({ ...request, page: 0 })).error.code, 'bad-request');
  f.setTime(now - 300000);
  await f.send('委托 1分钟后 提交报告');
  const [task] = f.service.tasks.list();
  f.setTime(now - 180000);
  await f.jobs.runDue(2);
  assert.equal(f.notifications().length, 1);
  const sent = f.service.tasks.get(task.id);
  assert.equal(sent.status, 'waiting_user');
  await connect();
  const read = async () => (await call(request)).value.events;
  assert.deepEqual((await read()).map(e => e.kind), ['notified', 'created']);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /提交报告|notified/);
  await f.send('完成委托 ' + task.id);
  assert.deepEqual((await read()).map(e => e.kind), ['confirmed', 'notified', 'created']);
  const done = f.service.tasks.get(task.id);
  const history = [...done.history,
    { type: 'rescheduled', automatic: true, reason: 'quiet_hours', at: done.updated_at, effective_next_check_at: now + 90000 },
    { type: 'rescheduled', reason: 'sensitive', actor: 'sensitive', at: done.updated_at },
    { type: 'progress', note: 'sensitive', at: done.updated_at },
    { type: 'sensitive', at: done.updated_at }, null, { type: 'progress', at: now + 86400000 }];
  const corrupted = { ...done, history, evidence: [] };
  const alien = { ...done, goal: 'sensitive', owner: '10002' };
  const group = { ...done, goal: 'sensitive', target_session: 'group:10001' };
  f.service.tasks.list = () => [corrupted, alien, group];
  const projected = await read();
  assert.deepEqual(projected.map(e => e.kind),
    ['progress', 'rescheduled', 'quiet', 'unverified', 'delivery_unconfirmed', 'created']);
  assert.match(projected[2].due, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.doesNotMatch(JSON.stringify(projected), /owner|private|sensitive|message_id|receipt_id|authorization|progress_note/);
  const entries = Array.from({ length: 28 }, (_, i) => ({ type: i === 27 ? 'cancelled' : 'created', at: now + i - 28 }));
  f.service.tasks.list = () => [{ ...sent, history: entries }];
  const recent = await read();
  assert.equal(recent.length, 20);
  assert.equal(recent[0].kind, 'cancelled');
  await f.send('撤销任务台');
  assert.equal((await call(request)).value.state, 'denied');
});

test('task link rejects tampering and expiry, failed QQ authorization commits and changed principals', async t => {
  const { f, call, requestFile, peer, view, handler, poll, connect } = workspaceFixture(t);
  const list = { op: 'list', page: 0 };
  const proposal = (await call({ op: 'connect' })).value;
  const enqueue = f.outbox.enqueue.bind(f.outbox);
  f.outbox.enqueue = () => { throw new Error('simulated enqueue failure'); };
  await assert.rejects(f.send('授权任务台 ' + proposal.code), /simulated enqueue failure/);
  f.outbox.enqueue = enqueue;
  f.setTime(proposal.until);
  await f.send('授权任务台 ' + proposal.code);
  assert.doesNotMatch(f.delivered.at(-1).text, /已授权/);
  await connect();
  await f.send('委托 10分钟后 目标');
  const details = (await call(list)).value;
  const row = details.items[0];
  const controller = new AbortController();
  const waiting = handler('tasks', { request: { op: 'cancel', page: 0, id: row.id, revision: row.revision }, view },
    controller.signal, peer);
  const packet = JSON.parse(fs.readFileSync(requestFile));
  packet.packet = (packet.packet.startsWith('x') ? 'y' : 'x') + packet.packet.slice(1);
  fs.writeFileSync(requestFile, JSON.stringify(packet));
  poll();
  controller.abort();
  assert.equal((await waiting).ok, false);
  assert.equal(f.service.tasks.get(row.id).status, 'active');
  f.setTime(details.until);
  f.service.workspace.publicKey();
  assert.equal((await call(list)).value.state, 'denied');
  await connect();
  f.cfg.ownerQQ = '10002';
  assert.equal((await call(list)).error.code, 'denied');
  f.cfg.ownerQQ = '10001';
  await connect();
  f.restart();
  assert.equal((await call(list)).error.code, 'denied');
});

if (process.env.WHALE_TEST_REACT_DIR) test('DSH private task panel drives the owner service and guards concurrent QQ edits', async t => {
  const { f, call, peer } = workspaceFixture(t);
  await f.send('委托 30分钟后 核对论文复现实验');
  await f.send('委托 明天 18:00 更新项目计划');
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 800 });
  await button('任务中心').click();
  await button('活动记录').click();
  await button('前往任务中心').click();
  await button('连接我的委托').click();
  const consent = await page.locator('.wh-tasks code').innerText();
  assert.match(consent, /^授权任务台 [0-9a-f]{12}$/);
  await f.send(consent);
  await button('我已授权，查看委托').click();
  await visible('核对论文复现实验');
  const target = f.service.tasks.list().find(r => r.goal === '核对论文复现实验');
  const line = page.locator('[data-task="' + target.id + '"]');
  await line.focus();
  await page.keyboard.press('Enter');
  await button('改期').click();
  const dateInput = page.getByLabel('下次提醒时间（桥接本机时间）');
  await dateInput.fill('2099-02-06T11:30');
  const fits = () => page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth);
  assert.equal(await fits(), true);
  assert.equal(await page.locator('nav').evaluate(el => el.clientHeight < 80), true);
  await button('确认改期').click();
  await visible('已保存，下方是最新的委托。');
  assert.equal(f.service.tasks.get(target.id).schedule_version, 2);
  await page.setViewportSize({ width: 1024, height: 850 });
  await visible('2099-02-06');
  assert.equal(await fits(), true);
  await button('暂停').click();
  await button('确认暂停').click();
  await page.getByText('已暂停，单次提醒', { exact: true }).waitFor({ state: 'visible' });
  await f.send('查询委托 ' + target.id);
  assert.match(f.delivered.at(-1).text, /已暂停/);
  await button('恢复').click();
  await button('确认恢复').click();
  await visible('已保存，下方是最新的委托。');
  assert.equal(f.service.tasks.get(target.id).status, 'active');
  await button('取消委托').click();
  await f.send('改期 ' + target.id + ' 1小时后');
  await button('确认取消委托').click();
  await visible('委托发生了变化，本次未修改。请核对最新内容。');
  assert.equal(f.service.tasks.get(target.id).status, 'active');
  await button('活动记录').click();
  assert.equal(await line.count(), 0);
  assert.equal(await page.locator('.wh-events').count(), 0);
  await button('读取委托动态').click();
  await visible('已暂停 · 工作台');
  await visible('已恢复 · 工作台');
  await visible('已改期 · 工作台');
  await visible('已改期');
  assert.equal(await page.locator('.wh-events li').count(), 6);
  await page.setViewportSize({ width: 320, height: 800 });
  assert.equal(await fits(), true);
  await button('任务中心').click();
  assert.equal(await page.locator('.wh-events').count(), 0);
  await button('重新读取委托').click();
  await visible('核对论文复现实验');
  await f.send('撤销任务台');
  await button('刷新委托').click();
  await visible('授权已失效，请重新连接。');
  assert.equal(await line.count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

function appFixture(t, { master = true, prepareWrite, mailOptions, documentLibrary, projectConfig, buildAccess,
  paperConfig, projectPaperPolicy } = {}) {
  const life = { enabled: master, modules: {
    paper: paperConfig ?? { enabled: false, topics: ['fixture.omit'] }, github: projectConfig ?? { enabled: false, repos: ['fixture/omit'] },
    calendarMorning: { enabled: false }, weeklyReview: { enabled: false }, rssDigest: { enabled: false },
  }, adapters: { 'calendar-ics': { enabled: true, url: 'https://calendar.invalid/private-feed' } } };
  const saved = [];
  let filename;
  const result = workspaceFixture(t, (cfg, dir) => {
    cfg.simulation.lifeButler = life;
    filename = path.join(dir, 'config.json');
    fs.writeFileSync(filename, JSON.stringify(cfg));
    const writer = createConfigWriter({
      configFile: filename, write(file, next, options) {
        prepareWrite?.();
        atomicWriteJson(file, next, options);
      },
    });
    return { writer, life: () => null, resync: keys => saved.push(keys), available: () => true,
      mailOptions, documentLibrary, buildAccess, projectPaperPolicy };
  });
  const { call, f } = result;
  const grant = async () => {
    const request = await call({ op: 'appConnect' });
    assert.equal(request.value?.state, 'pending');
    await f.send('授权应用台 ' + request.value.code);
    assert.match(f.delivered.at(-1).text, /查看功能开关/);
    return (await call({ op: 'appRead' })).value.apps;
  };
  const prepare = (info, id = 'paper', enabled = true) => call({ op: 'appPrepare', id, enabled, revision: info.revision });
  const confirm = async order => {
    await f.send(order.command);
    assert.match(f.delivered.at(-1).text, /已同意/);
  };
  const apply = ticket => call({ op: 'appApply', ticket });
  const disk = () => JSON.parse(fs.readFileSync(filename, 'utf8'));
  return { ...result, info: life, filename, saved, disk, grant, prepare, confirm, apply };
}

const privateMailFields = /hidden-account|private-alias|private-subject|private-code|private-grant|@qq\.com/;

function qqMailFixture(t) {
  const until = Date.now() + 300000;
  let providers = ['gmail', 'outlook', 'qq', 'qq'], available = true;
  let lists = 0, checks = 0, queries = 0;
  const forbidden = () => { queries++; throw new Error('no credentials or remote mailbox access'); };
  const mailOptions = {
    vault: {
      list() {
        lists++;
        if (!providers) throw new Error('hidden-account@qq.com');
        return providers.map((provider, i) => ({ provider, until: until + i * 60000, alias: 'private-alias' + i,
          address: 'hidden-account@qq.com', subject: 'private-subject', code: 'private-code', grant: 'private-grant' + i }));
      },
      get: forbidden,
    },
    api: { list: forbidden, refresh: forbidden },
    qqReader: { list: forbidden },
    qqAvailable() { checks++; return available; },
  };
  return { ...appFixture(t, { mailOptions }), until, setAvailable(value) { available = value; },
    setProviders(value) { providers = value; }, usage: () => ({ lists, checks, queries }) };
}

test('qq mail workspace: only the granted app view sees local QQ component status and bounded account counts', async t => {
  const { f, call, peer, connect, grant, until, usage, setAvailable, setProviders, saved } = qqMailFixture(t);
  await connect();
  const read = { op: 'appRead' };
  assert.equal((await call(read)).error.code, 'need-connect');
  assert.deepEqual(usage(), { lists: 0, checks: 0, queries: 0 });
  const info = await grant();
  const mixed = { state: 'paired', gmail: 1, outlook: 1, qq: 2, qqAvailable: true, until };
  assert.deepEqual(info.mail, mixed);
  assert.doesNotMatch(JSON.stringify(info), privateMailFields);
  assert.equal((await call(read, peer, '1'.repeat(32))).error.code, 'need-connect');
  assert.deepEqual(usage(), { lists: 1, checks: 1, queries: 0 });
  const mail = async () => {
    const reply = (await call(read)).value.apps;
    assert.doesNotMatch(JSON.stringify(reply), privateMailFields);
    return reply.mail;
  };
  setAvailable(false);
  assert.deepEqual(await mail(), { ...mixed, qqAvailable: false });
  setProviders(['gmail', 'outlook']);
  assert.deepEqual(await mail(), { state: 'paired', gmail: 1, outlook: 1, until });
  assert.deepEqual(usage(), { lists: 3, checks: 2, queries: 0 });
  setProviders([]);
  assert.deepEqual(await mail(), { state: 'setup' });
  setProviders(null);
  assert.deepEqual(await mail(), { state: 'unknown' });
  const before = usage();
  await f.send('撤销应用台');
  assert.equal((await call(read)).value.state, 'denied');
  assert.deepEqual(usage(), before);
  assert.equal(before.queries, 0);
  assert.deepEqual(saved, []);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /qqAvailable|private-alias|hidden-account/);
});

test('qq mail workspace: malformed inventories never escape the allowlist or disrupt other controls', () => {
  const now = Date.now();
  const base = { state: 'paired', gmail: 0, outlook: 0, qq: 8, qqAvailable: false, until: now + 60000 };
  let sample = { ...base, alias: 'private-alias', subject: 'private-subject', code: 'private-code' };
  const apps = createWorkspaceApps({ cfg: { ownerQQ: '10001' }, writer: null, life: () => null,
    allowed: () => true, now: () => now, mailStatus: () => { if (!sample) throw new Error('private-code'); return sample; } });
  const { code } = apps.execute('page', { op: 'appConnect' });
  apps.consent('授权应用台 ' + code, now, '1').committed();
  const read = () => apps.execute('page', { op: 'appRead' }).apps;
  assert.deepEqual(read().mail, base);
  for (const change of [{ gmail: 1 }, { gmail: -1 }, { outlook: 0.5 }, { qq: 0 }, { qq: '1' },
    { qq: undefined }, { qqAvailable: undefined }, { qqAvailable: 'private-code' }, { until: now },
    { until: 'private-code' }, { state: 'private-alias' }, null]) {
    sample = change && { ...base, ...change };
    const reply = read();
    assert.deepEqual(reply.mail, { state: 'unknown' });
    assert.doesNotMatch(JSON.stringify(reply), privateMailFields);
    assert.equal(reply.rows.length, 5);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('qq mail workspace: 320px disclosure is local, private and keyboard accessible', async t => {
  const { f, peer, call, usage, setAvailable, setProviders } = qqMailFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let corrupt = false;
  await page.exposeFunction('runTask', async ({ request, view }) => {
    requests.push(request.op);
    const reply = await call(request, peer, view);
    if (corrupt && reply.value?.apps?.mail) reply.value.apps.mail.qqAvailable = 'private-code';
    return reply;
  });
  await page.setViewportSize({ width: 320, height: 760 });
  const mail = page.locator('.wh-mail');
  const guide = mail.locator('.wh-mail-guide');
  const check = async () => {
    assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await mail.locator('input,textarea,button,a,img,iframe,form').count(), 0);
    assert.doesNotMatch(await mail.evaluate(el => el.outerHTML), privateMailFields);
    assert.equal(usage().queries, 0);
  };
  await button('应用中心').click();
  await page.evaluate(() => {
    const snapshot = window.reply;
    window.mailRefreshes = 0;
    Object.defineProperty(window, 'reply', { get() { window.mailRefreshes++; return snapshot; } });
  });
  assert.equal(await mail.count(), 0);
  await button('连接应用台').click();
  await f.send(await page.locator('.wh-apps > code').innerText());
  assert.equal(await mail.count(), 0);
  assert.equal(usage().lists, 0);
  await button('我已授权，查看应用').click();
  await visible('QQ 邮箱 · 本机已检测到兼容组件');
  assert.match(await mail.locator('.wh-mail-accounts').innerText(), /Gmail 1 个，Outlook 1 个，QQ 邮箱 2 个/);
  assert.match(await mail.innerText(), /实际连接和授权需在查询时核对/);
  assert.equal(await guide.evaluate(el => el.open), false);
  await guide.locator('summary').press('Enter');
  await guide.locator('code').waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await guide.locator('code').evaluate(el => el === document.activeElement), true);
  const help = await guide.innerText();
  for (const phrase of ['npm run mail -- connect qq personal', '授权码只能在本机终端输入', '我的邮箱',
    '查邮件 账户别名', '只读抽样', '最近 100 封', '最多 5 封未读', '草稿仅保存在本机']) assert.ok(help.includes(phrase), phrase);
  await check();
  assert.deepEqual(requests, ['appConnect', 'appRead']);
  assert.deepEqual(usage(), { lists: 1, checks: 1, queries: 0 });
  setAvailable(false);
  await button('刷新应用').click();
  await visible('QQ 邮箱 · 本机缺少兼容组件');
  await check();
  corrupt = true;
  await button('刷新应用').click();
  await visible('邮箱 · 本机授权待核对');
  assert.equal(await mail.locator('.wh-mail-qq,.wh-mail-accounts,code').count(), 0);
  await check();
  corrupt = false;
  setProviders(['gmail']);
  await button('刷新应用').click();
  await visible('邮箱 · 已在本机绑定');
  assert.equal(await mail.locator('.wh-mail-qq').count(), 0);
  assert.match(await mail.locator('.wh-mail-accounts').innerText(), /Gmail 1 个，Outlook 0 个。最早到期/);
  await check();
  await button('断开应用台').click();
  await visible('已断开应用台，已保存的开关保持不变。');
  assert.equal(await mail.count(), 0);
  assert.deepEqual(requests, ['appConnect', 'appRead', 'appRead', 'appRead', 'appRead', 'appClose']);
  assert.equal(await page.evaluate(() => window.mailRefreshes), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('app controls require their own owner consent plus a single unchanged switch approval', async t => {
  const { f, call, grant, connect, prepare, apply, confirm, saved, disk, filename } = appFixture(t);
  await connect();
  assert.equal((await call({ op: 'appRead' })).error.code, 'need-connect');
  const info = await grant();
  const authorized = await call({ op: 'list', page: 0 });
  assert.equal(authorized.value.state, 'ready');
  assert.doesNotMatch(JSON.stringify(info), /private-feed|fixture|ownerQQ|token|https:/i);
  assert.equal(info.rows.find(r => r.id === 'rssDigest').editable, false);
  assert.equal(info.rows.find(r => r.id === 'calendarMorning').standalone, true);
  assert.equal((await prepare(info, 'consoleLanAccess')).error.code, 'bad-request');
  assert.equal((await prepare(info, 'paper', 'true')).error.code, 'bad-request');
  assert.equal((await prepare(info, 'rssDigest')).value.result, 'changed');
  const first = (await prepare(info)).value.apps.review;
  assert.equal(await f.send(first.command, { kind: 'group' }), false);
  assert.equal(await f.send(first.command, { key: 'private:10002' }), false);
  assert.equal(await f.send(first.command, { event: { user_id: '10001', message: [
    { type: 'reply' }, { type: 'text', data: { text: first.command } }] } }), false);
  assert.equal((await apply(first.ticket)).value.result, 'waiting');
  assert.equal((await call({ op: 'appCancel', ticket: first.ticket })).value.result, 'cancelled');
  await f.send(first.command);
  assert.doesNotMatch(f.delivered.at(-1).text, /已同意/);
  const second = (await prepare(info)).value.apps.review;
  await confirm(second);
  const modified = { ...disk(), changedElsewhere: true };
  fs.writeFileSync(filename, JSON.stringify(modified));
  assert.equal((await apply(second.ticket)).value.result, 'verify');
  assert.deepEqual(disk(), modified);
  assert.equal((await apply(second.ticket)).value.result, 'changed');
  assert.equal((await prepare(info)).value.result, 'changed');
  const next = (await call({ op: 'appRead' })).value.apps;
  const third = (await prepare(next)).value.apps.review;
  await confirm(third);
  assert.equal((await apply(second.ticket)).value.result, 'changed');
  assert.equal((await apply(third.ticket)).value.result, 'saved');
  assert.equal(saved.length, 1);
  assert.equal(disk().changedElsewhere, true);
  await f.send('撤销应用台');
  assert.equal((await call({ op: 'appRead' })).value.state, 'denied');
  assert.equal((await call({ op: 'list', page: 0 })).value.state, 'ready');
});

test('app controls leave disabled parents and malformed configuration trees alone', async t => {
  const off = appFixture(t, { master: false });
  const summary = await off.grant();
  assert.equal(summary.master, false);
  assert.ok(summary.rows.every(row => row.editable === false));
  assert.equal((await off.prepare(summary)).value.result, 'changed');
  assert.equal(off.saved.length, 0);
  const edited = appFixture(t);
  const external = edited.disk();
  external.simulation.lifeButler.modules.github.repos = ['other/project'];
  fs.writeFileSync(edited.filename, JSON.stringify(external));
  assert.equal((await edited.prepare(await edited.grant(), 'github')).value.result, 'changed');
  assert.deepEqual(edited.disk(), external);
  const bad = appFixture(t);
  const invalid = bad.disk();
  invalid.simulation.lifeButler.modules.paper = ['preserve'];
  fs.writeFileSync(bad.filename, JSON.stringify(invalid));
  assert.equal((await bad.prepare(await bad.grant())).value.result, 'changed');
  assert.deepEqual(bad.disk(), invalid);
});

test('app controls recheck authority immediately before atomic publication and expire unspent approvals', async t => {
  const fix = appFixture(t, { prepareWrite() { fix.f.setTime(Date.now() + 60000); } });
  const before = fix.disk();
  const order = (await fix.prepare(await fix.grant())).value.apps.review;
  await fix.confirm(order);
  const expired = await fix.apply(order.ticket);
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'unavailable', 'a future-dated response is rejected even if the write was blocked');
  assert.deepEqual(fix.disk(), before);
  assert.equal(fix.saved.length, 0);
  const other = appFixture(t);
  const change = (await other.prepare(await other.grant())).value.apps.review;
  await other.confirm(change);
  other.f.setTime(Date.now() + 121000);
  other.f.service.workspace.publicKey();
  assert.equal((await other.apply(change.ticket)).value.result, 'changed');
  assert.equal(other.saved.length, 0);
  other.f.setTime(Date.now() + 16 * 60000);
  other.f.service.workspace.publicKey();
  assert.equal((await other.call({ op: 'appRead' })).value.state, 'denied');
});

test('app controls resolve all five module keys and never accept a caller-supplied patch', async t => {
  const fix = appFixture(t);
  fix.info.modules.rssDigest.feeds = [{ name: 'example', url: 'https://news.invalid/feed' }];
  fs.writeFileSync(fix.filename, JSON.stringify(fix.f.cfg));
  const apps = await fix.grant();
  assert.equal(apps.rows.length, 5);
  assert.doesNotMatch(JSON.stringify(apps), /news.invalid|calendar.invalid/);
  for (const row of apps.rows) {
    assert.equal(row.editable, true, row.id);
    const preview = (await fix.prepare(apps, row.id)).value.apps.review;
    assert.equal(preview.id, row.id);
    assert.equal(preview.enabled, true);
    assert.equal((await fix.call({ op: 'appApply', ticket: preview.ticket, key: 'ownerQQ' })).error.code, 'bad-request');
    assert.equal((await fix.call({ op: 'appCancel', ticket: preview.ticket })).value.result, 'cancelled');
  }
  assert.equal(fix.saved.length, 0);
});

if (process.env.WHALE_TEST_REACT_DIR) test('DSH app controls: owner reads, previews, confirms, saves and disconnects in a narrow window', async t => {
  const { f, peer, call, saved, info } = appFixture(t, { mailOptions: { vault: { list: () => [{ provider: 'gmail', until: Date.now() + 60000, alias: 'secret-identity', grant: 'never-display' }] } } });
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 780 });
  const fits = () => page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth);
  await button('应用中心').click();
  await button('连接应用台').click();
  const code = page.locator('.wh-apps > code');
  const consent = await code.innerText();
  assert.match(consent, /^授权应用台 [0-9a-f]{12}$/);
  await f.send(consent);
  await button('我已授权，查看应用').click();
  await visible('生活管家 · 总闸已开');
  await visible('邮箱 · 已在本机绑定');
  const appText = await page.locator('.wh-apps').innerText();
  assert.match(appText, /Gmail 1 个，Outlook 0 个/);
  assert.doesNotMatch(appText, /secret-identity|never-display/);
  assert.equal(await page.locator('.wh-app').count(), 5);
  await page.locator('.wh-apps summary').filter({ hasText: /^查看其他功能开关$/ }).click();
  assert.equal(await fits(), true);
  await button('开启论文推送').click();
  const command = await code.innerText();
  assert.match(command, /^确认开关 开启 论文推送 [a-f0-9]{12}$/);
  assert.equal(await button('应用本次变更').count(), 0);
  assert.equal(await fits(), true);
  await f.send(command);
  await button('核对 QQ 确认').click();
  await visible('应用本次变更');
  assert.equal(info.modules.paper.enabled, false);
  // The real Windows backup and atomic writer run in this same test process.
  // Allow the full 8s protocol deadline before the browser driver gives up.
  await button('应用本次变更').click({ timeout: 8500 });
  await visible('开关已保存，请刷新核对排程。排队不代表已同步或已投递。');
  assert.equal(info.modules.paper.enabled, true);
  assert.equal(saved.length, 1);
  await page.setViewportSize({ width: 1120, height: 900 });
  assert.equal(await fits(), true);
  await button('断开应用台').click();
  await visible('已断开应用台，已保存的开关保持不变。');
  assert.equal(await page.locator('.wh-app').count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('two DSH windows share an owner peer but not a pending or approved scope', async t => {
  const { f, call, grant, connect, peer } = appFixture(t);
  const tab = 'a'.repeat(32);
  const other = request => call(request, peer, tab);
  const read = { op: 'appRead' };
  const list = { op: 'list', page: 0 };
  await grant();
  await connect();
  const next = (await other({ op: 'appConnect' })).value;
  assert.equal(next.state, 'pending');
  assert.equal((await other(read)).value.state, 'pending');
  assert.equal((await call(read)).value?.state, 'ready', 'a separate application must not evict the authorized window');
  assert.equal((await other({ op: 'appClose' })).value.state, 'closed');
  assert.equal((await call(read)).value.state, 'ready');
  const taskLink = (await other({ op: 'connect' })).value;
  assert.equal(taskLink.state, 'pending');
  assert.equal((await call(list)).value.state, 'ready');
  await f.send('授权任务台 ' + taskLink.code);
  assert.equal((await other(list)).value.state, 'ready');
  assert.equal((await call(list)).value.state, 'denied', 'a new grant invalidates the old task window only');
  assert.equal((await call(read)).value.state, 'ready');
  const appLink = (await other({ op: 'appConnect' })).value;
  await f.send('授权应用台 ' + appLink.code);
  assert.equal((await other(read)).value.state, 'ready');
  assert.equal((await call(read)).value.state, 'denied');
  assert.equal((await other(list)).value.state, 'ready');
});

// Load the actual Host and browser transports from a preverified, disposable
// copy of the DSH distribution. The WebServer stays in memory throughout.
if (process.env.WHALE_TEST_DSH_MODULES) test('DSH Host lifecycle, owner admission, browser RPC, app consent and unmount', async t => {
  const { pathToFileURL } = await import('node:url');
  const { Readable } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const load = name => import(pathToFileURL(path.join(process.env.WHALE_TEST_DSH_MODULES, '@deepseek-ai', name, 'lib/index.js')).href);
  const { Context } = await load('cordis');
  const connection = await load('dsh-client-connection');
  const plugin = await import('../integrations/dsh/whale-workspace/lib/index.js');
  const { f, dir, beat, poll } = appFixture(t);
  const ctx = new Context();
  const routes = new Map();
  ctx.provide('webServer', { register(route) {
    assert.equal(routes.has(route.path), false);
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } });
  const carrier = ctx.plugin(connection, {});
  const installed = ctx.plugin(plugin, { bridgeRoot: path.dirname(dir) });
  let owner, guest, timer;
  try {
    for (let n = 0; n < 50 && !routes.has('/whale-workspace'); n++) await new Promise(resolve => setTimeout(resolve, 10));
    const route = routes.get('/whale-workspace');
    assert.equal(route?.auth, 'required');
    owner = ctx.connection.createPeer({ principal: { kind: 'owner' } });
    guest = ctx.connection.createPeer({ principal: { kind: 'guest' } });
    const transmit = async (peer, message) => {
      beat();
      const data = Buffer.from(JSON.stringify(message));
      const req = Object.assign(Readable.from([data]), {
        method: 'POST', url: route.path + '/' + message.method,
        headers: { 'content-type': 'application/json', 'content-length': String(data.length) },
      });
      const chunks = [];
      const res = Object.assign(new EventEmitter(), {
        writeHead(status) { this.status = status; },
        write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
        end() { this.writableEnded = true; },
      });
      await route.handler(req, res, peer);
      assert.equal(res.status, 200);
      const response = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(response.type, 'server-response');
      assert.equal(response.rpcId, message.rpcId);
      return response;
    };
    const call = async (peer, method = 'snapshot', payload = {}) =>
      (await transmit(peer, { type: 'client-request', rpcId: randomUUID(), method, payload })).result;
    assert.equal((await call(guest)).error.code, 'forbidden');
    assert.equal((await call(owner)).value.appAccess, true);
    const view = 'a'.repeat(32);
    const payload = { view, request: { op: 'appConnect' } };
    assert.equal((await call(guest, 'tasks', payload)).error.code, 'forbidden');
    timer = setInterval(() => poll(), 20);
    if (process.env.WHALE_TEST_REACT_DIR && process.env.WHALE_TEST_CONNECTION_JS) {
      const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
      const { page, button, visible, calls, errors } = await openWorkspace(t, client, message => transmit(owner, message));
      await button('应用中心').click();
      await button('连接应用台').click();
      await f.send(await page.locator('.wh-apps code').innerText());
      await button('我已授权，查看应用').click();
      await visible('生活管家 · 总闸已开');
      assert.equal(await page.locator('.wh-app').count(), 5);
      await button('断开应用台').click();
      await visible('已断开应用台，已保存的开关保持不变。');
      await page.evaluate(() => window.dispose());
      assert.deepEqual(calls, []);
      assert.deepEqual(errors, []);
    }
    const request = await call(owner, 'tasks', payload);
    assert.equal(request.value.state, 'pending');
    await f.send('授权应用台 ' + request.value.code);
    const read = { view, request: { op: 'appRead' } };
    assert.equal((await call(owner, 'tasks', read)).value.apps.rows.length, 5);
    await owner.dispose();
    assert.equal(owner.signal.aborted, true);
    assert.equal((await call(owner, 'tasks', read)).error.code, 'forbidden');
    owner = ctx.connection.createPeer({ principal: { kind: 'owner' } });
    assert.equal((await call(owner, 'tasks', read)).error.code, 'denied');
  } finally {
    clearInterval(timer);
    await owner?.dispose();
    await guest?.dispose();
    await installed.dispose();
    assert.equal(routes.has('/whale-workspace'), false);
    await carrier.dispose();
    assert.equal(routes.size, 0);
  }
});

test('owner github: query is private, scoped to snapshots and does not deliver expired or revoked results', async t => {
  const f = ownerFixture(t);
  const snapshot = { at: at(0, 10), revision: 'one', repos: [
    { name: 'acme/demo', stars: 0, pulls: 100, limited: true, issues: null, url: 'PRIVATE' },
    { name: 'acme/second', unavailable: true, error: 'PRIVATE' },
    ...Array.from({ length: 4 }, (_, i) => ({ name: 'acme/other-' + i, stars: i })),
  ] };
  f.github(snapshot);
  const request = 'GitHub 近况';
  assert.equal(await f.send(request, { kind: 'group' }), false);
  assert.equal(await f.send(request, { key: 'private:20001' }), false);
  assert.equal(await f.send(request, { event: { user_id: '10001', message: [
    { type: 'reply', data: { id: 'fake' } }, { type: 'text', data: { text: request } },
  ] } }), false);
  await f.send(request);
  const first = f.delivered.at(-1).text;
  assert.match(first, /acme\/demo · ★ 0 · Issue 待核对 · PR ≥100/);
  assert.match(first, /acme\/second · 本轮未能核对/);
  assert.match(first, /下一页发“GitHub 近况 2”/);
  assert.doesNotMatch(first, /PRIVATE|other-3/);
  await f.send('github近况 2');
  assert.match(f.delivered.at(-1).text, /other-3/);
  await f.send('GitHub 近况 ACME/DEMO');
  assert.doesNotMatch(f.delivered.at(-1).text, /second|other-/);
  await f.send('GitHub 近况 acme/missing');
  assert.match(f.delivered.at(-1).text, /没有匹配/);
  const emitted = f.delivered.length;
  for (const next of [null, { ...snapshot, revision: 'two' }, snapshot]) {
    f.github(snapshot);
    f.ready(false);
    await f.send(request);
    f.github(next);
    if (next === snapshot) f.setTime(snapshot.at + 300000);
    f.ready(true);
    await f.outbox.drain(10);
    assert.equal(f.delivered.length, emitted);
  }
  assert.equal(f.service.tasks.list().length, 0);
});

function projectSample(time, value = 4, overrides = {}) {
  return { at: time, revision: 'gh-' + time, binding: 'a'.repeat(64),
    repos: [{ name: 'acme/demo', stars: 40, pulls: value, issues: 3, forks: 0 }], ...overrides };
}
const watchRequest = '帮我盯着 GitHub acme/demo 的 PR 数变化，到明天 18:00，最多提醒 2 次';
async function proposeWatch(f, message = watchRequest) {
  assert.equal(await f.send(message), true);
  const reply = f.delivered.at(-1).text;
  assert.match(reply, /待确认/);
  f.advance(2100);
  return /确认委托 (\d{6})/.exec(reply)[1];
}
async function startWatch(f, message = watchRequest) {
  f.github(projectSample(at(0, 10)));
  const code = await proposeWatch(f, message);
  await f.send('确认委托 ' + code);
  const [task] = f.service.tasks.list();
  assert.equal(task?.status, 'waiting_external');
  return task;
}

test('project watch: only the approved private owner can start, revoke or decline a scoped observation', async t => {
  const f = ownerFixture(t);
  assert.equal(await f.send(watchRequest, { kind: 'group' }), false);
  await f.send(watchRequest);
  assert.match(f.delivered.at(-1).text, /同步/);
  f.github(projectSample(at(0, 10)));
  for (const value of ['other/repo', 'https://example.invalid/test', 'acme/demo/extra']) {
    await f.send(watchRequest.replace('acme/demo', value));
    assert.doesNotMatch(f.delivered.at(-1).text, /确认委托 \d{6}/);
  }
  for (const message of ['关注 GitHub acme/demo 的 PR 数变化', watchRequest.replace('2 次', '35 次'),
    watchRequest.replace('明天 18:00', '40天后'), watchRequest.replace('明天', '昨天')]) {
    await f.send(message);
    assert.doesNotMatch(f.delivered.at(-1).text, /确认委托 \d{6}/);
  }
  const code = await proposeWatch(f);
  assert.match(f.delivered.at(-1).text, /4/);
  await f.send('我的委托');
  assert.match(f.delivered.at(-1).text, /截止/);
  assert.doesNotMatch(f.delivered.at(-1).text, /每天/);
  assert.equal(await f.send('确认委托 ' + code, { kind: 'group' }), false);
  f.github(projectSample(at(0, 10), 4, { binding: 'b'.repeat(64) }));
  await f.send('确认委托 ' + code);
  assert.equal(f.service.tasks.list().length, 0);
  const next = await proposeWatch(f);
  f.github(projectSample(at(0, 10), 8, { binding: 'b'.repeat(64), revision: 'changed' }));
  await f.send('确认委托 ' + next);
  assert.equal(f.service.tasks.list().length, 0);
  await f.send('拒绝委托 ' + next);
  assert.match(f.delivered.at(-1).text, /已拒绝/);
  assert.equal(f.service.tasks.list().length, 0);
});

test('project watch: durable changes only, restart, polling, quiet gap, budget, proof and owner completion', async t => {
  const f = ownerFixture(t);
  const task = await startWatch(f);
  const id = task.id;
  assert.equal(task.expires_at, at(1, 18));
  assert.equal(task.notification_budget.explicitReminders, 2);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /demo|github|[a]{64}/i);
  f.restart();
  for (const [i, sample] of [
    [5, null], [10, projectSample(at(0, 10, 10))],
    [15, projectSample(at(0, 10, 15), 100, { repos: [{ name: 'acme/demo', pulls: 100, limited: true }] })],
    [20, projectSample(at(0, 10, 20), 4, { repos: [{ name: 'acme/demo', unavailable: true }] })],
  ]) {
    f.setTime(at(0, 10, i));
    f.github(sample);
    await f.jobs.runDue(5);
    assert.equal(f.notifications().length, 0);
    assert.equal(f.service.tasks.get(id).status, 'waiting_external');
  }
  f.quiet(60000);
  f.setTime(at(0, 10, 25));
  f.github(projectSample(at(0, 10, 25), 3));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 0);
  f.quiet(0);
  f.setTime(at(0, 10, 30));
  await f.outbox.drain(5);
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 1);
  assert.match(f.notifications()[0].text, /4 → 3/);
  assert.doesNotMatch(f.notifications()[0].text, /已合并|[a]{64}|gh-\d+/);
  assert.equal(f.service.tasks.get(id).notification_budget.explicitRemindersSent, 1);
  f.restart();
  f.setTime(at(0, 10, 35));
  f.github(projectSample(at(0, 10, 35), 3));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 1);
  f.setTime(at(0, 10, 40));
  f.github(projectSample(at(0, 10, 40), 0));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 2);
  assert.match(f.notifications()[1].text, /3 → 0/);
  const last = f.service.tasks.get(id);
  assert.equal(last.status, 'waiting_user');
  assert.equal(last.evidence.filter(e => e.type === 'notification' && e.delivered).length, 2);
  assert.equal(last.evidence.filter(e => e.type === 'github_observation').length, 2);
  f.setTime(at(0, 11));
  f.github(projectSample(at(0, 11), 6));
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 2);
  await f.send('查询委托 ' + id);
  assert.match(f.delivered.at(-1).text, /2\/2/);
  await f.send('完成委托 ' + id);
  assert.equal(f.service.tasks.get(id).status, 'done');
});

test('project watch: no delivery after revoke, pause, supersession, scope mutation or expiry', async t => {
  for (const op of ['scope', 'revoke', 'pause', 'cancel', 'expire', 'change', 'tamper', 'unknown']) {
    const f = ownerFixture(t);
    const task = await startWatch(f);
    const id = task.id;
    f.ready(false);
    f.setTime(at(0, 10, 5));
    f.github(projectSample(at(0, 10, 5), 5));
    await f.jobs.runDue(3);
    const item = f.outbox.findByDedupe('commitment:' + id + ':notify:v1');
    assert.equal(item?.state, 'pending', op);
    if (op === 'scope') f.github(projectSample(at(0, 10, 5), 5, { binding: 'c'.repeat(64) }));
    if (op === 'revoke') f.github({ revoked: true });
    if (op === 'pause') await f.send('暂停委托 ' + id);
    if (op === 'cancel') await f.send('取消委托 ' + id);
    if (op === 'change') f.github(projectSample(at(0, 10, 6), 8));
    if (op === 'tamper') {
      const job = f.jobs.latestByDedupePrefix('commitment:' + id + ':');
      job.payload.commitment.notification_budget.explicitReminders = 35;
      f.jobs.updatePayload(job.dedupeKey, job.payload);
    }
    if (op === 'unknown') f.jobs.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", item.id);
    f.setTime(op === 'expire' ? at(1, 18) : at(0, 10, 6));
    f.ready(true);
    await f.outbox.drain(10);
    await f.jobs.runDue(5);
    assert.equal(f.notifications().length, 0, op);
    const result = f.service.tasks.get(id);
    if (op === 'unknown') assert.equal(result.status, 'blocked');
    if (op === 'expire') assert.equal(result.status, 'expired');
    if (op === 'pause') assert.equal(result.status, 'paused');
    if (op === 'cancel') assert.equal(result.status, 'cancelled');
  }
});

test('project watch: pause, restart, resume, reschedule within the original deadline and expire', async t => {
  const f = ownerFixture(t), task = await startWatch(f);
  await f.send('改期 ' + task.id + ' 后天 09:00');
  assert.equal(f.service.tasks.get(task.id).schedule_version, 1);
  await f.send('暂停委托 ' + task.id);
  f.restart();
  f.setTime(at(0, 12));
  f.github(projectSample(at(0, 12), 7));
  await f.jobs.runDue(8);
  assert.equal(f.notifications().length, 0);
  await f.send('恢复委托 ' + task.id);
  assert.equal(f.service.tasks.get(task.id).status, 'waiting_external');
  await f.send('改期 ' + task.id + ' 今天 16:00');
  f.setTime(at(0, 14));
  await f.jobs.runDue(8);
  assert.equal(f.notifications().length, 0);
  f.setTime(at(0, 16));
  await f.jobs.runDue(8);
  assert.equal(f.notifications().length, 1);
  await f.send('暂停委托 ' + task.id);
  f.restart();
  f.setTime(at(1, 18));
  await f.jobs.runDue(8);
  assert.equal(f.service.tasks.get(task.id).status, 'expired');
  await f.send('恢复委托 ' + task.id + ' 后天 18:00');
  assert.equal(f.service.tasks.get(task.id).status, 'expired');
});

test('project watch: DSH shares the QQ scope and never counts background checks as calendar reminders', async t => {
  const { f, call, connect } = workspaceFixture(t);
  const now = Date.now();
  f.setTime(now);
  f.github(projectSample(now));
  const code = await proposeWatch(f, '关注 GitHub acme/demo 的星标数量变化，到明天 19:00，最多提醒 1 次');
  await f.send('确认委托 ' + code);
  f.calendar({ at: now, revision: 'day', intervals: [{ start: now - 2000, end: now + 3600000 }] });
  assert.equal(f.service.summary().agenda.today.reminders, 0);
  await connect();
  const list = (await call({ op: 'list', page: 0 })).value;
  const item = list.items[0];
  assert.equal(item.cadence, 'github');
  assert.equal(item.limit, 1);
  assert.match(item.progress, /截止/);
  assert.match(item.progress, /40/);
  assert.doesNotMatch(JSON.stringify(list), /binding|ledger|[a]{64}|gh-\d+|owner:|private:/);
  const change = async (item, op, time) => (await call({
    id: item.id, revision: item.revision, op, page: 0, ...(time ? { time } : {}),
  })).value;
  assert.equal((await change(item, 'reschedule', '2099-01-01 18:00')).result, 'time');
  const paused = await change(item, 'pause');
  assert.equal(paused.items[0].status, 'paused');
  const resumed = await change(paused.items[0], 'resume');
  assert.equal(resumed.items[0].status, 'waiting_external');
  const previous = await change(paused.items[0], 'cancel');
  assert.equal(previous.result, 'changed');
  await f.send('取消委托 ' + item.id);
  assert.equal((await call({ op: 'list', page: 0 })).value.items[0].status, 'cancelled');
});

if (process.env.WHALE_TEST_REACT_DIR) test('project watch: browser displays terms, pauses and resumes the shared task on a narrow screen', async t => {
  const { f, call, peer } = workspaceFixture(t);
  const now = Date.now();
  f.setTime(now);
  f.github(projectSample(now));
  await f.send('确认委托 ' + await proposeWatch(f));
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 800 });
  await button('任务中心').click();
  await button('连接我的委托').click();
  await f.send(await page.locator('.wh-tasks code').innerText());
  await button('我已授权，查看委托').click();
  await page.locator('.wh-task-line').click();
  await visible('等待外部结果，项目关注，已提醒 0/2 次');
  assert.match(await page.locator('.wh-detail').innerText(), /对比基准 4/);
  await button('改期').click();
  const input = page.getByLabel('下次核对时间（桥接本机时间）');
  await input.waitFor({ state: 'visible' });
  await button('返回').click();
  await button('暂停').click();
  await button('确认暂停').click();
  await visible('已暂停');
  await visible('项目关注，已提醒 0/2 次');
  await button('恢复').click();
  await button('确认恢复').click();
  await visible('等待外部结果，项目关注，已提醒 0/2 次');
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(f.service.tasks.list()[0].status, 'waiting_external');
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('project watch: repeated private requests do not multiply active subscriptions or break one-off GitHub reminders', async t => {
  const f = ownerFixture(t);
  const task = await startWatch(f);
  await f.send(watchRequest);
  assert.match(f.delivered.at(-1).text, /已有关注/);
  assert.ok(f.delivered.at(-1).text.includes(task.id));
  await f.send('帮我盯着 GitHub acme/demo，明天 18:30 提醒我交付');
  assert.match(f.delivered.at(-1).text, /按本机时间提醒一次/);
  assert.equal(f.service.tasks.list().length, 2);
  await f.send('取消委托 ' + task.id);
  assert.ok(await proposeWatch(f));
});

test('project watch: an interrupted settlement counts once after pruning and settles before any new change', async t => {
  const f = ownerFixture(t);
  const row = await startWatch(f, '关注 GitHub acme/demo 的 PR 数变化，到10天后，最多提醒 2 次');
  f.setTime(at(0, 10, 6));
  f.github(projectSample(at(0, 10, 6), 6));
  const enqueue = f.jobs.enqueue.bind(f.jobs);
  f.jobs.enqueue = opts => {
    if (opts.key === row.id && opts.type === 'commitment.check') throw new Error('simulated rollover failure');
    return enqueue(opts);
  };
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 1);
  assert.equal(f.service.tasks.get(row.id).notification_budget.explicitRemindersSent, 0);
  f.setTime(at(4, 11));
  pruneDatabase(f.jobs.db, { retentionDays: 1, now: at(4, 11), pendingReminderIds: [] });
  f.restart();
  f.github(projectSample(at(4, 11), 8));
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 1);
  assert.equal(f.service.tasks.get(row.id).notification_budget.explicitRemindersSent, 1);
  assert.equal(f.service.tasks.get(row.id).last_notified_at, at(0, 10, 6));
  f.setTime(at(4, 11, 5));
  await f.jobs.runDue(3);
  assert.equal(f.notifications().length, 2);
  assert.match(f.notifications()[1].text, /6 → 8/);
  assert.equal(f.service.tasks.get(row.id).status, 'waiting_user');
});

test('project watch: a sent flag with a missing or invalid QQ receipt cannot renew the task', async t => {
  for (const fault of ['null', '{}', '{"message_id":0}', '{"message_id":"not-a-number"}']) {
    const f = ownerFixture(t);
    const task = await startWatch(f);
    f.ready(false);
    f.setTime(at(0, 10, 7));
    f.github(projectSample(at(0, 10, 7), 12));
    await f.jobs.runDue(3);
    const key = 'commitment:' + task.id + ':notify:v1';
    f.jobs.db.run("UPDATE outbox SET state='sent',sent_at=?,result_json=? WHERE dedupe_key=?", at(0, 10, 7), fault, key);
    f.setTime(at(0, 10, 8));
    f.restart();
    f.ready(true);
    await f.jobs.runDue(3);
    assert.equal(f.service.tasks.get(task.id).status, 'blocked');
    assert.equal(f.service.tasks.get(task.id).notification_budget.explicitRemindersSent, 0);
    assert.equal(f.notifications().length, 0);
  }
});

test('project watch: paused scope, missing consent, inactive source and pre-delivery cancellation cannot release an alert', async t => {
  for (const fault of ['version', 'grant', 'change', 'cancel', 'unavailable']) {
    const f = ownerFixture(t);
    const task = await startWatch(f);
    const original = f.jobs.latestByDedupePrefix('commitment:' + task.id + ':');
    if (fault === 'version') {
      await f.send('改期 ' + task.id + ' 后天 14:00');
      await f.send('改期 ' + task.id + ' 今天 15:00');
    }
    if (fault === 'grant') f.jobs.db.run("DELETE FROM meta WHERE key GLOB 'whale-approval:*'");
    f.setTime(at(0, 10, 6));
    f.github(fault === 'change' ? projectSample(at(0, 10, 6), 9, { binding: '0'.repeat(64) })
      : fault === 'unavailable' ? null : projectSample(at(0, 10, 6), 9));
    if (fault === 'cancel') f.service.tasks.hooks.beforeNotify = () => f.service.tasks.cancel(task.id);
    if (fault === 'version') assert.equal(await f.service.tasks.handleJob(original), 'stale_version');
    await f.jobs.runDue(4);
    assert.equal(f.notifications().length, 0);
    if (fault === 'unavailable') {
      f.setTime(at(1, 18));
      await f.jobs.runDue(4);
      assert.equal(f.service.tasks.get(task.id).status, 'expired');
    }
    if (['grant', 'change'].includes(fault)) assert.equal(f.service.tasks.get(task.id).status, 'blocked');
  }
});

test('task history: turning off delegations invalidates grants but preserves QQ lookup, read-only review and opt-in export', async t => {
  const { f, call, connect, beat } = workspaceFixture(t);
  const page = { op: 'list', page: 0 };
  await f.send('委托 10分钟后 复盘与核对');
  await connect();
  const row = (await call(page)).value.items[0];
  f.cfg.simulation.commitments.enabled = false;
  beat();
  assert.equal(await f.send('查询委托 ' + row.id), true);
  assert.match(f.delivered.at(-1).text, /复盘与核对/);
  assert.equal(await f.send('委托 20分钟后 已停用'), false);
  assert.equal((await call(page)).error?.code, 'denied');
  const pending = (await call({ op: 'connect' })).value;
  assert.equal(pending.readOnly, true);
  await f.send('授权任务台 ' + pending.code);
  assert.match(f.delivered.at(-1).text, /只读.*导出/);
  const data = (await call(page)).value;
  assert.equal(data.readOnly, true);
  assert.deepEqual(data.items[0].actions, []);
  assert.equal((await call({ op: 'activity' })).value.events[0].id, row.id);
  assert.equal((await call({ op: 'export', page: 0 })).value.items[0].goal, row.goal);
  assert.equal((await call({ op: 'cancel', page: 0, id: row.id, revision: data.items[0].revision })).value.state, 'denied');
  assert.equal(f.service.tasks.get(row.id).status, 'active');
  f.restart();
  await connect();
  const readOnly = (await call(page)).value.items[0];
  f.cfg.simulation.commitments.enabled = true;
  assert.equal((await call({ op: 'pause', page: 0, id: row.id, revision: readOnly.revision })).error.code, 'denied');
  assert.equal(f.service.tasks.get(row.id).status, 'active');
  await connect();
  assert.equal((await call(page)).value.items[0].actions.includes('pause'), true);
});

test('task history: no owner rows, wrong account and unavailable inbox keep the disabled task channel closed', async t => {
  let accessible = true;
  const { f, call, connect } = workspaceFixture(t, () => ({ available: () => accessible }));
  f.cfg.simulation.commitments.enabled = false;
  assert.equal((await call({ op: 'connect' })).error.code, 'unavailable');
  f.cfg.simulation.commitments.enabled = true;
  await f.send('委托 10分钟后 私密事项');
  f.cfg.simulation.commitments.enabled = false;
  await connect();
  accessible = false;
  assert.equal((await call({ op: 'export', page: 0 })).error.code, 'unavailable');
  accessible = true;
  f.cfg.ownerQQ = '10002';
  assert.equal((await call({ op: 'connect' })).error.code, 'unavailable');
});

test('task history: export is scoped to this window and stable across pages, with no raw events, proof or grants', async t => {
  const { f, call, peer, connect } = workspaceFixture(t);
  const start = { op: 'export', page: 0 };
  const add = props => f.service.tasks.create(input({ next_check_at: Date.now() + 120000, expires_at: Date.now() + 360000, ...props }));
  for (let i = 0; i < 13; i++) assert.equal(add({ goal: '核对记录' + i }).created, true);
  assert.equal(add({ owner: 'owner:10002', target_session: 'private:10002', goal: '另一主人' }).created, true);
  assert.equal(add({ target_session: 'group:10003', goal: '群内事项' }).created, true);
  assert.equal((await call(start)).error.code, 'need-connect');
  await connect();
  assert.equal((await call(start, peer, '2'.repeat(32))).error.code, 'need-connect');
  for (const bad of [{ ...start, page: 1 }, { ...start, page: -1 }, { ...start, revision: 'a'.repeat(64) },
    { ...start, page: 1, revision: 'x' }, { ...start, owner: 'owner:10002' }]) {
    assert.equal((await call(bad)).error.code, 'bad-request');
  }
  const first = (await call(start)).value;
  assert.equal(first.total, 13);
  assert.ok(first.items.length > 0 && first.items.length < 13);
  const more = { ...start, page: 1, revision: first.revision };
  const second = (await call(more)).value;
  assert.equal(second.revision, first.revision);
  const rows = first.items.concat(second.items);
  assert.equal(new Set(rows.map(x => x.id)).size, 13);
  assert.doesNotMatch(JSON.stringify(rows), /group:|owner:|private:|另一主人|群内事项|source_event|authorization|approval|message_id|evidence|actions|history|revision|dedupe|evt-/);
  assert.equal((await call({ ...more, page: 2 })).value.state, 'changed');
  await f.send('暂停委托 ' + rows[0].id);
  const stale = (await call(more)).value;
  assert.equal(stale.state, 'changed');
  assert.equal(stale.items, undefined);
  await f.send('撤销任务台');
  assert.equal((await call(start)).value.state, 'denied');
});

if (process.env.WHALE_TEST_REACT_DIR) test('task history: the disabled narrow workspace downloads one complete JSON only after fresh consent and confirmation', async t => {
  const { f, call, peer } = workspaceFixture(t);
  for (let i = 0; i < 13; i++) await f.send('委托 10分钟后 本地记录 ' + i);
  f.cfg.simulation.commitments.enabled = false;
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, errors, calls } = await openWorkspace(t, client);
  let disrupt = true;
  await page.exposeFunction('runTask', async ({ request, view }) => {
    if (disrupt && request.op === 'export' && request.page === 1) {
      disrupt = false;
      await f.send('取消委托 ' + f.service.tasks.list()[0].id);
    }
    return call(request, peer, view);
  });
  await page.setViewportSize({ width: 320, height: 780 });
  await page.evaluate(() => { window.reply.value.delegations.enabled = false; window.reply.value.historyAccess = true; });
  await button('刷新').click();
  await button('任务中心').click();
  await button('连接我的委托').click();
  await page.locator('.wh-tasks code').waitFor({ state: 'visible' });
  assert.match(await page.locator('.wh-tasks').innerText(), /只读.*导出/);
  await f.send(await page.locator('.wh-tasks code').innerText());
  await button('我已授权，查看委托').click();
  await page.locator('.wh-task-line').first().click();
  assert.equal(await page.locator('.wh-detail button').count(), 0);
  let downloads = 0;
  page.on('download', () => downloads++);
  await button('导出委托摘要').click();
  await button('暂不导出').click();
  await button('导出委托摘要').click();
  assert.equal(downloads, 0);
  await button('确认下载 JSON').click();
  await page.getByText(/未生成文件/).waitFor();
  assert.equal(downloads, 0);
  await button('重新读取委托').click();
  await button('导出委托摘要').click();
  const download = page.waitForEvent('download');
  await button('确认下载 JSON').click();
  const file = await download;
  assert.equal(downloads, 1);
  assert.match(file.suggestedFilename(), /^whale-tasks-.*\.json$/);
  const stream = await file.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const { schema, items } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(schema, 'whale/task-summary/v1');
  assert.equal(items.length, 13);
  assert.equal(items.filter(item => item.status === 'cancelled').length, 1);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('task history: changing access before QQ confirmation invalidates the weaker request and requires new consent', async t => {
  const { f, call } = workspaceFixture(t);
  await f.send('委托 10分钟后 仅供核对');
  f.cfg.simulation.commitments.enabled = false;
  const { value } = await call({ op: 'connect' });
  assert.equal(value.readOnly, true);
  f.cfg.simulation.commitments.enabled = true;
  await f.send('授权任务台 ' + value.code);
  assert.doesNotMatch(f.delivered.at(-1).text, /已授权/);
  assert.equal((await call({ op: 'list', page: 0 })).error.code, 'denied');
  assert.equal((await call({ op: 'connect' })).value.readOnly, false);
});

test('task history: one encrypted page of long escaped fields fits the mailbox and contains only bounded summaries', async t => {
  const { f, call, connect, replyFile } = workspaceFixture(t);
  const long = '\u0001'.repeat(600) + 'TAIL';
  for (let i = 0; i < 8; i++) {
    assert.equal(f.service.tasks.create(input({
      goal: long, acceptance_condition: long, next_check_at: Date.now() + 120000, expires_at: Date.now() + 360000,
    })).created, true);
  }
  await connect();
  const { value } = await call({ op: 'export', page: 0 });
  assert.equal(value.items.length, 8);
  assert.equal(value.items[0].goal.length, 200);
  assert.equal(value.items[0].acceptance.length, 160);
  assert.doesNotMatch(JSON.stringify(value.items), /TAIL/);
  assert.ok(fs.statSync(replyFile).size < 65536);
});

test('today plan: direct private questions show current reminders, never proxy a group or run other intents', async t => {
  const f = ownerFixture(t);
  const text = '今天要做什么？';
  const segment = { type: 'text', data: { text } };
  for (const extra of [
    { kind: 'group' }, { key: 'private:10002' }, { messageId: null },
    { event: { user_id: '10002', message: [segment] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, segment] } },
  ]) assert.equal(await f.send(text, extra), false);
  assert.equal(await f.send('今天要做什么？帮我把它发给别人'), false);
  assert.equal(f.delivered.length, 0);
  assert.equal(await f.send('今天日程'), true);
  assert.doesNotMatch(f.delivered.at(-1).text, /今日待办/);
  assert.equal(await f.send('今日待办'), true);
  assert.match(f.delivered.at(-1).text, /今日待办/);
  await f.send('委托 20分钟后 复查报告');
  const [task] = f.service.tasks.list();
  await f.send('委托 明天 18:00 另一天的提醒');
  await f.send('委托 1分钟后 已有送达回执');
  f.setTime(at(0, 10, 2));
  await f.jobs.runDue(4);
  const previous = f.delivered.length;
  for (const question of [text, '今天还有什么要做的', '今日待办']) {
    assert.equal(await f.send(question), true);
    const response = f.delivered.at(-1).text;
    assert.match(response, /今日待办/);
    assert.match(response, /2026-11-02/);
    assert.match(response, /10:20/);
    assert.match(response, /复查报告/);
    assert.match(response, /已有送达回执/);
    assert.ok(response.includes(task.id));
    assert.doesNotMatch(response, /另一天的提醒|private:|owner:|message_id/);
  }
  assert.equal(f.delivered.length, previous + 3);
  assert.equal(f.service.tasks.list().find(item => item.goal === '已有送达回执').status, 'waiting_user');
  assert.equal(f.service.tasks.list().length, 3);
  f.cfg.simulation.commitments.enabled = false;
  assert.equal(await f.send(text), true);
  assert.match(f.delivered.at(-1).text, /只读/);
  f.cfg.ownerQQ = '10002';
  assert.equal(await f.send(text, { key: 'private:10002', event: { user_id: '10002', message: [segment] } }), false);
});

test('today plan: restarts only release fresh replies from the same day, account, permission and schedule', async t => {
  for (const mode of ['fresh', 'cancel', 'reschedule', 'complete', 'owner', 'disabled', 'late', 'midnight']) {
    const f = ownerFixture(t);
    if (mode === 'midnight') f.setTime(at(0, 23, 59));
    await f.send('委托 30分钟后 核对表格');
    const [row] = f.service.tasks.list();
    f.ready(false);
    assert.equal(await f.send('今日待办'), true);
    assert.equal(f.delivered.filter(x => x.text.includes('今日待办')).length, 0);
    if (mode === 'cancel') await f.send('取消委托 ' + row.id);
    if (mode === 'reschedule') await f.send('改期 ' + row.id + ' 明天 16:00');
    if (mode === 'complete') await f.send('完成委托 ' + row.id);
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'disabled') f.cfg.simulation.commitments.enabled = false;
    if (mode === 'midnight') f.setTime(at(1, 0, 1));
    else f.setTime(at(0, 10, mode === 'late' ? 5 : 1));
    f.ready(true);
    f.restart();
    await f.outbox.drain(10);
    await f.outbox.drain(10);
    assert.equal(f.delivered.filter(x => x.text.includes('今日待办')).length, mode === 'fresh' ? 1 : 0, mode);
  }
});

// A real notification that still needs owner confirmation survives midnight,
// so this fixture also works when the local test starts just before midnight.
async function waitingTodayFixture(t) {
  const state = workspaceFixture(t), { f } = state;
  const now = Date.now();
  f.setTime(now - 5 * 60000);
  await f.send('委托 1分钟后 复查论文和交付清单');
  f.setTime(now - 2 * 60000);
  await f.jobs.runDue(4);
  const [row] = f.service.tasks.list();
  assert.equal(row.status, 'waiting_user');
  f.setTime(now);
  await f.send('委托 明天 18:00 明日才能显示');
  return { ...state, row };
}

test('today plan: encrypted workspace and QQ share a view, scope, revocation and live completion', async t => {
  const { f, call, peer, connect, replyFile, row } = await waitingTodayFixture(t);
  const ask = { op: 'today' };
  assert.equal((await call(ask)).error.code, 'need-connect');
  assert.equal((await call({ ...ask, page: 0 })).error.code, 'bad-request');
  await connect();
  assert.equal((await call(ask, peer, '2'.repeat(32))).error.code, 'need-connect');
  const foreign = [{ ...row, id: 'c_b1b1b1b1b1b1b1b1', owner: 'owner:10002', goal: '不可见的事项' },
    { ...row, id: 'c_c2c2c2c2c2c2c2c2', target_session: 'group:123', goal: '不可见的群事项' }];
  const list = f.service.tasks.list.bind(f.service.tasks);
  f.service.tasks.list = () => [...list(), ...foreign];
  const snapshot = (await call(ask)).value;
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.today.total, 1);
  assert.equal(snapshot.today.items[0].kind, 'waiting');
  assert.equal(snapshot.today.items[0].id, row.id);
  assert.doesNotMatch(JSON.stringify(snapshot), /owner:|private:|message_id|invisible|不可见|明日才能显示/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /复查论文|waiting_user/);
  await f.send('今日待办');
  assert.ok(f.delivered.at(-1).text.includes(row.id));
  assert.doesNotMatch(f.delivered.at(-1).text, /不可见|明日才能显示/);
  f.service.tasks.list = list;
  await f.send('完成委托 ' + row.id);
  assert.equal((await call(ask)).value.today.total, 0);
  await f.send('撤销任务台');
  assert.equal((await call(ask)).value.state, 'denied');
  f.cfg.simulation.commitments.enabled = false;
  await connect();
  const history = (await call(ask)).value;
  assert.equal(history.readOnly, true);
  assert.equal(history.today.total, 0);
});

if (process.env.WHALE_TEST_REACT_DIR) test('today plan: native owner panel stays private across refresh, narrow use and revocation', async t => {
  const { f, call, peer, row } = await waitingTodayFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 820 });
  const fits = () => page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth);
  const chat = page.locator('.wh-tasks');
  const today = button('今日待办');
  assert.equal(await today.count(), 0);
  await button('任务中心').click();
  await button('连接我的委托').click();
  assert.equal(await today.count(), 0);
  await f.send(await page.locator('.wh-tasks code').innerText());
  await button('我已授权，查看委托').click();
  await today.focus();
  await page.keyboard.press('Enter');
  await visible('今日待办（1）');
  const tasks = page.getByRole('list', { name: '今日委托待办' });
  assert.match(await tasks.innerText(), /复查论文和交付清单/);
  assert.doesNotMatch(await chat.innerText(), /明日才能显示/);
  assert.equal(await fits(), true);
  await button('全部委托').click();
  await visible('明日才能显示');
  await today.click();
  await visible('今日待办（1）');
  await f.send('完成委托 ' + row.id);
  await button('刷新待办').click();
  await visible('今天暂无待办委托。');
  assert.doesNotMatch(await chat.innerText(), /复查论文和交付清单/);
  await page.setViewportSize({ width: 1080, height: 800 });
  assert.equal(await fits(), true);
  await f.send('撤销任务台');
  await button('刷新待办').click();
  await visible('授权已失效，请重新连接。');
  assert.equal(await today.count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('today detail: locate resolves the private page and current revision, never accepts another window or target', async t => {
  const { f, call, peer, connect, replyFile } = workspaceFixture(t);
  const start = Date.now();
  const add = props => f.service.tasks.create(input({ next_check_at: start + 3600000,
    expires_at: start + 86400000, ...props })).commitment;
  for (let i = 0; i < 13; i++) add({ goal: '交付 ' + i });
  const group = add({ goal: '其他会话', target_session: 'group:1234' });
  const foreign = add({ goal: '其他主人', owner: 'owner:10002', target_session: 'private:10002' });
  const locate = id => ({ op: 'locate', id });
  assert.equal((await call(locate(group.id))).error.code, 'need-connect');
  await connect();
  const last = (await call({ op: 'list', page: 2 })).value.items.at(-1);
  assert.ok(last);
  assert.equal((await call(locate(last.id), peer, 'b'.repeat(32))).error.code, 'need-connect');
  for (const request of [locate('bad'), { ...locate(last.id), page: 2 }, { ...locate(last.id), revision: last.revision },
    { ...locate(last.id), owner: '10001' }]) assert.equal((await call(request)).error.code, 'bad-request');
  for (const other of [foreign.id, group.id, 'c_eeeeeeeeeeeeeeee']) {
    const unknown = (await call(locate(other))).value;
    assert.equal(unknown.result, 'missing');
    assert.equal(unknown.total, 13);
    assert.doesNotMatch(JSON.stringify(unknown), /其他主人|其他会话|owner:|private:/);
  }
  const found = (await call(locate(last.id))).value;
  assert.equal(found.page, 2);
  const latest = found.items.find(item => item.id === last.id);
  assert.notEqual(latest.revision, last.revision);
  assert.deepEqual({ ...latest, revision: last.revision }, last);
  // Both previews must pass authorization. A past date stops before any write.
  for (const { id, revision } of [last, latest]) {
    const result = await call({ op: 'reschedule', id, revision, page: 2, time: '2000-01-01 10:00' });
    assert.equal(result.value.result, 'time');
  }
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /交付|active/);
  await f.send('暂停委托 ' + last.id);
  const updated = (await call(locate(last.id))).value.items.find(item => item.id === last.id);
  assert.equal(updated.status, 'paused');
  assert.notEqual(updated.revision, last.revision);
  f.cfg.simulation.commitments.enabled = false;
  assert.equal((await call(locate(last.id))).error.code, 'denied');
  await connect();
  const history = (await call(locate(last.id))).value;
  assert.equal(history.readOnly, true);
  assert.deepEqual(history.items.find(item => item.id === last.id).actions, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('today detail: keyboard navigation expands only the matching task and honors read-only access', async t => {
  const { f, call, peer, row } = await waitingTodayFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, errors, calls } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 810 });
  const ops = [];
  let hold = false, release, started;
  const pending = new Promise(resolve => { started = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  await page.exposeFunction('runTask', async ({ request, view }) => {
    ops.push(request.op);
    const result = await call(request, peer, view);
    if (hold && request.op === 'locate') { started(); await resume; }
    return result;
  });
  const detail = page.locator('[data-today-task="' + row.id + '"]');
  const line = page.locator('[data-task="' + row.id + '"]');
  for (const readOnly of [false, true]) {
    if (readOnly) {
      f.cfg.simulation.commitments.enabled = false;
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => { window.reply.value.delegations.enabled = false; window.reply.value.historyAccess = true; });
      await button('刷新').click();
    }
    await button('任务中心').click();
    await button('连接我的委托').click();
    await f.send(await page.locator('.wh-tasks code').innerText());
    await button('我已授权，查看委托').click();
    await button('今日待办').click();
    await detail.focus();
    const before = ops.length;
    await page.keyboard.press('Enter');
    await page.locator('.wh-detail').waitFor({ state: 'visible' });
    assert.equal(await line.getAttribute('aria-expanded'), 'true');
    assert.equal(await line.evaluate(el => el === document.activeElement), true);
    assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.deepEqual(ops.slice(before), ['locate']);
    assert.equal((await page.locator('.wh-detail button').count()) > 0, !readOnly);
    assert.equal(f.service.tasks.get(row.id).status, 'waiting_user');
    if (!readOnly) {
      await button('断开授权').click();
      await visible('已断开任务台，提醒仍按原计划执行。');
    }
  }
  await button('今日待办').click();
  hold = true;
  await detail.click();
  await Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(new Error('locate did not reach host')), 5000).unref())]);
  await button('我的日程').click();
  release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.doesNotMatch(await page.locator('.wh-workspace').innerText(), /复查论文和交付清单/);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('today follow-up: match the last delivered number across restart and avoid grabbing unrelated messages', async t => {
  const f = ownerFixture(t);
  assert.equal(await f.send('第二项是什么？'), false);
  await f.send('委托 40分钟后 更新周报');
  await f.send('委托 20分钟后 校对图表');
  await f.send('今天要做什么？');
  const [first, second] = Array.from(f.delivered.at(-1).text.matchAll(/^查询 (c_[a-f0-9]{16})$/gm), m => m[1]);
  assert.equal(f.service.tasks.get(second).goal, '更新周报');
  f.restart();
  f.setTime(at(0, 10, 1));
  for (const text of ['第二篇是什么', '取消第二项', '第二项是什么？然后发给群里', '查看第二项并改期']) {
    assert.equal(await f.send(text), false);
  }
  assert.equal(await f.send('查看第二项', { kind: 'group' }), false);
  assert.equal(await f.send('第二项是什么？'), true);
  const shown = f.delivered.at(-1).text;
  assert.ok(shown.includes(second));
  assert.match(shown, /更新周报/);
  assert.doesNotMatch(shown, /校对图表/);
  assert.equal(await f.send('查看第一项'), true);
  assert.ok(f.delivered.at(-1).text.includes(first));
  assert.equal(await f.send('查看第九项'), true);
  assert.match(f.delivered.at(-1).text, /重新.*今日待办/);
  await f.send('改期 ' + first + ' 今天 11:30');
  await f.send('查看第二项');
  assert.match(f.delivered.at(-1).text, /重新.*今日待办/);
  assert.doesNotMatch(f.delivered.at(-1).text, /更新周报|校对图表/);
  await f.send('今日待办');
  f.setTime(at(0, 10, 2));
  await f.send('查看第一项');
  assert.ok(f.delivered.at(-1).text.includes(second));
  f.setTime(at(0, 10, 6));
  await f.send('查看第一项');
  assert.match(f.delivered.at(-1).text, /重新.*今日待办/);
  assert.equal(f.service.tasks.list().length, 2);
});

test('today follow-up: no substitution after delayed, invalid, revoked or superseded delivery', async t => {
  for (const mode of ['unsent', 'switch', 'missing-clock', 'future', 'changed', 'superseded', 'fresh']) {
    const f = ownerFixture(t);
    await f.send('委托 30分钟后 供核对的私密内容');
    await f.send('今日待办');
    f.setTime(at(0, 10, 1));
    const count = f.delivered.length;
    if (mode === 'unsent') { f.ready(false); await f.send('今日待办'); }
    if (mode === 'switch') f.cfg.simulation.commitments.enabled = false;
    if (mode === 'superseded' || mode === 'changed' || mode === 'fresh') f.ready(false);
    const text = '查看第一项';
    const event = { user_id: '10001', message: [{ type: 'text', data: { text } }] };
    if (mode === 'future') event.time = Math.floor(at(0, 10, 3) / 1000);
    assert.equal(await f.send(text, ['missing-clock', 'future'].includes(mode) ? { event } : {}), true);
    if (mode === 'changed') await f.send('取消委托 ' + f.service.tasks.list()[0].id);
    if (mode === 'superseded') await f.send('今日待办');
    f.ready(true);
    f.restart();
    await f.outbox.drain(10);
    const subsequent = f.delivered.slice(count).map(item => item.text);
    if (['unsent','switch','missing-clock','future'].includes(mode)) assert.ok(subsequent.some(s => /重新.*今日待办/.test(s)), mode);
    assert.equal(subsequent.filter(s => /^第 1 项/.test(s)).length, mode === 'fresh' ? 1 : 0, mode);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('today detail: look up QQ number on a different page without guessing the duplicate title', async t => {
  const { f, call, peer } = workspaceFixture(t);
  const now = Date.now();
  for (let i = 0; i < 8; i++) {
    const added = f.service.tasks.create(input({ goal: '同名实验', next_check_at: now + (i + 2) * 60000, expires_at: now + 3600000 }));
    assert.equal(added.created, true);
  }
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let otherPage;
  await page.exposeFunction('runTask', async ({ request, view }) => {
    requests.push(request);
    const response = await call(request, peer, view);
    if (request.op === 'list' && request.page === 0) {
      const seen = response.value.items.map(it => it.id);
      otherPage = f.service.tasks.list().find(it => !seen.includes(it.id)).id;
    }
    return response;
  });
  await page.setViewportSize({ width: 320, height: 790 });
  await button('任务中心').click();
  await button('连接我的委托').click();
  await f.send(await page.locator('.wh-tasks code').innerText());
  await button('我已授权，查看委托').click();
  const toggle = page.locator('.wh-lookup summary');
  const inputBox = page.getByLabel('委托编号', { exact: true });
  await toggle.click();
  const count = requests.length;
  await inputBox.fill('同名实验');
  await inputBox.press('Enter');
  assert.equal(await inputBox.getAttribute('aria-invalid'), 'true');
  assert.equal(requests.length, count);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await inputBox.fill(' ' + otherPage + ' ');
  await inputBox.press('Enter');
  await page.locator('[data-task="' + otherPage + '"].wh-selected').waitFor({ state: 'visible' });
  assert.deepEqual(requests.slice(count), [{ op: 'locate', id: otherPage }]);
  assert.equal(await inputBox.inputValue(), '');
  await toggle.click();
  await inputBox.fill('c_0000000000000000');
  await button('打开委托').click();
  await visible('未找到这项委托，请核对最新列表。');
  assert.equal(await page.locator('.wh-selected').count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('today follow-up: damaged markers and a post-creation expiry extension fail closed without blocking ordinary lookup', async t => {
  const { createHash } = await import('node:crypto');
  const f = ownerFixture(t);
  const lookup = messageId => f.outbox.findByDedupe('commitment-reply:' +
    createHash('sha256').update('private:10001/' + messageId).digest('hex'));
  const check = item => guardDelegationDelivery(f.service, item);
  await f.send('委托 20分钟后 复查索引');
  const [task] = f.service.tasks.list();
  await f.send('今日待办', { messageId: 'sample-list' });
  f.setTime(at(0, 10, 1));
  await f.send('查看第一项', { messageId: 'sample-follow' });
  await f.send('查询 ' + task.id, { messageId: 'sample-normal' });
  const ordinary = lookup('sample-normal');
  assert.match(ordinary.payload.text, /复查索引/);
  assert.doesNotThrow(() => check(ordinary));
  for (const [name, marker] of [['sample-list','today'],['sample-follow','todayPick']]) {
    const item = lookup(name);
    assert.ok(item.payload[marker]);
    assert.doesNotThrow(() => check(item));
    const stripped = { ...item.payload };
    delete stripped[marker];
    assert.throws(() => check({ ...item, payload: stripped }), { permanent: true });
    const extended = { ...item.payload, validUntil: item.createdAt + 5 * 60000 + 1 };
    assert.throws(() => check({ ...item, payload: extended }), { permanent: true });
  }
});

function authorizedDocumentExample() {
  const now = Date.now();
  let items = [{ id: 'f_1234567890ab', name: '不得显示在应用台.pdf', size: 43521,
    mtimeMs: now - 1000, until: now + 600000, revision: 'b'.repeat(64) }];
  return {
    until: items[0].until,
    hide() { items = []; },
    fail() { items = null; },
    snapshot(owner) {
      assert.equal(owner, 'owner:10001');
      if (!items) throw new Error('private-reason');
      return { items, path: 'never-show-path' };
    },
  };
}

test('document status: only an authorized app view sees counts, expiry and revocation', async t => {
  const documents = authorizedDocumentExample();
  const fix = appFixture(t, { documentLibrary: documents });
  assert.equal((await fix.call({ op: 'appRead' })).error.code, 'need-connect');
  const apps = await fix.grant();
  assert.deepEqual(apps.documents, { state: 'ready', count: 1, until: documents.until });
  assert.doesNotMatch(JSON.stringify(apps), /不得显示|never-show-path|f_1234567890ab|43521|private-reason/);
  assert.doesNotMatch(JSON.stringify(fix.f.service.summary()), /不得显示|documents|never-show-path|f_1234567890ab/);
  assert.equal((await fix.call({ op: 'appRead' }, fix.peer, '2'.repeat(32))).error.code, 'need-connect');
  documents.hide();
  const read = async () => (await fix.call({ op: 'appRead' })).value.apps;
  assert.equal((await read()).documents.state, 'empty');
  documents.fail();
  const bad = await read();
  assert.equal(bad.documents.state, 'unavailable');
  assert.doesNotMatch(JSON.stringify(bad), /private-reason|never-show/);
  assert.ok(bad.rows.some(r => r.id === 'paper'));
  await fix.f.send('撤销应用台');
  assert.equal((await fix.call({ op: 'appRead' })).value.state, 'denied');
});

if (process.env.WHALE_TEST_REACT_DIR) test('document status: narrow DSH app hides names, handles revoke, failure and disconnect', async t => {
  const documents = authorizedDocumentExample();
  const { f, call, peer } = appFixture(t, { documentLibrary: documents });
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 700 });
  const card = page.locator('.wh-documents');
  await button('应用中心').click();
  assert.equal(await card.count(), 0);
  await button('连接应用台').click();
  await f.send(await page.locator('.wh-apps code').innerText());
  await button('我已授权，查看应用').click();
  await visible('本地文档 · 已授权');
  assert.match(await card.innerText(), /已授权 1 个文件/);
  assert.doesNotMatch(await page.locator('.wh-apps').innerText(), /不得显示|never-show-path|f_1234567890ab|43521/);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  documents.hide();
  await button('刷新应用').click();
  await visible('本地文档 · 无可用授权');
  documents.fail();
  await button('刷新应用').click();
  await visible('本地文档 · 状态不可用');
  assert.doesNotMatch(await card.innerText(), /private-reason|已授权 1 个文件/);
  await button('断开应用台').click();
  await visible('已断开应用台，已保存的开关保持不变。');
  assert.equal(await card.count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('reading panel: owner consent is separate from tasks, view-bound and never carried across restarts', async t => {
  const { f, call, peer, replyFile, connect } = workspaceFixture(t);
  const list = { op: 'readingList', page: 0 }, start = { op: 'readingConnect' };
  for (const bad of [{ ...list, page: 20 }, { ...list, owner: 'owner:10001' }, { ...start, code: 'extra' }]) {
    assert.equal((await call(bad)).error.code, 'bad-request');
  }
  const link = 'https://github.com/example/review-notes';
  assert.equal(await f.send('稍后读 ' + link + '，明天 18:00 提醒我阅读', { messageId: 'once' }), true);
  await f.send('稍后读 ' + link + '，明天 18:00 提醒我阅读', { messageId: 'once' });
  assert.equal(f.service.tasks.list().length, 1);
  assert.equal((await call(list)).error.code, 'need-connect');
  await connect();
  assert.equal((await call(list)).error.code, 'need-connect');
  const request = (await call(start)).value;
  assert.equal(request.state, 'pending');
  assert.match(request.code, /^[a-f0-9]{12}$/);
  const grant = '授权阅读清单 ' + request.code;
  assert.equal(await f.send(grant, { kind: 'group' }), false);
  assert.equal((await call(list)).value.state, 'pending');
  await f.send(grant);
  assert.match(f.delivered.at(-1).text, /已授权/);
  assert.equal((await call(list, peer, '1'.repeat(32))).error.code, 'need-connect');
  assert.equal((await call(list, { ...peer, signal: new AbortController().signal })).error.code, 'need-connect');
  const data = (await call(list)).value;
  assert.equal(data.state, 'ready');
  assert.equal(data.total, 1);
  assert.equal(data.rows[0].link, link);
  assert.deepEqual(Object.keys(data.rows[0]).sort(), ['at', 'id', 'link', 'title']);
  assert.doesNotMatch(JSON.stringify(data), /owner:|private:|c_[0-9a-f]{16}|message_id/);
  assert.doesNotMatch(fs.readFileSync(replyFile, 'utf8'), /example|review-notes|github\.com/);
  await f.send('撤销阅读清单');
  assert.equal((await call(list)).value.state, 'denied');
  assert.equal((await call({ op: 'list', page: 0 })).value.state, 'ready');
  const fresh = (await call(start)).value;
  await f.send(grant);
  assert.equal((await call(list)).value.state, 'pending');
  await f.send('授权阅读清单 ' + fresh.code);
  assert.equal((await call(list)).value.total, 1);
  f.restart();
  assert.equal((await call(list)).error.code, 'denied');
  await f.send('我的稍后读');
  assert.ok(f.delivered.at(-1).text.includes(link));
  assert.equal(f.service.tasks.list().length, 1);
  f.cfg.simulation.commitments.enabled = false;
  assert.equal((await call(start)).error.code, 'unavailable');
});

if (process.env.WHALE_TEST_REACT_DIR) test('reading panel: no prefetch, explicit keyboard activation, page changes and removal at 320px', async t => {
  const { f, call, peer } = workspaceFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 780 });
  await page.evaluate(() => {
    window.openedReading = [];
    HTMLAnchorElement.prototype.click = function () {
      window.openedReading.push([this.href, this.target, this.rel, this.referrerPolicy]);
    };
  });
  const rows = page.locator('.wh-reading-list li');
  const open = page.locator('.wh-open-reading').first();
  const opened = () => page.evaluate(() => window.openedReading);
  await button('记忆管理').click();
  await button('连接阅读清单').click();
  const grant = await page.locator('.wh-reading code').innerText();
  assert.match(grant, /^授权阅读清单 [a-f0-9]{12}$/);
  assert.equal(await rows.count(), 0);
  await f.send(grant);
  await button('我已授权，查看清单').click();
  await visible('阅读清单还是空的。');
  for (let i = 0; i < 6; i++) await f.send('稍后读 https://github.com/example/project-' + i);
  await button('刷新清单').click();
  await visible('阅读清单（6）');
  assert.equal(await rows.count(), 5);
  assert.equal(await page.locator('.wh-reading a[href]').count(), 0);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const first = await rows.first().getAttribute('data-reading');
  const url = await rows.first().locator('.wh-reading-url').innerText();
  assert.match(url, /^https:\/\/github\.com\/example\/project-\d$/);
  await open.evaluate(el => el.click());
  assert.deepEqual(await opened(), []);
  await open.focus();
  await page.keyboard.press('Enter');
  assert.deepEqual(await opened(), [[url, '_blank', 'noopener noreferrer', 'no-referrer']]);
  await button('下一页').click();
  await visible('第 2 / 2 页');
  assert.equal(await rows.count(), 1);
  await f.send('移除稍后读 ' + first);
  await button('刷新清单').click();
  await visible('阅读清单（5）');
  assert.equal(await rows.count(), 5);
  assert.ok(!(await page.locator('.wh-reading').innerText()).includes(url));
  await button('断开清单').click();
  await visible('已断开阅读清单。');
  assert.equal(await rows.count(), 0);
  assert.equal((await opened()).length, 1);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('reading preview: keyboard discloses canonical QQ commands at 320px without fetching, copying or opening a link', async t => {
  const { f, call, peer } = workspaceFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  await page.exposeFunction('runTask', ({ request, view }) => {
    requests.push(request.op);
    return call(request, peer, view);
  });
  await page.setViewportSize({ width: 320, height: 780 });
  await page.evaluate(() => {
    window.previewActions = [];
    document.addEventListener('copy', () => window.previewActions.push('copy'));
    const write = () => { window.previewActions.push('clipboard'); return Promise.resolve(); };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write, writeText: write } });
    HTMLAnchorElement.prototype.click = () => window.previewActions.push('open');
  });
  const start = Date.now() - 15000;
  f.setTime(start);
  f.papers({ revision: randomUUID(), at: start, items: [{ title: '只有 DOI 的论文', doi: '10.1234/demo' }] });
  await f.send('今日论文');
  f.setTime(start + 2500);
  await f.send('第一篇放进文献库');
  assert.match(f.delivered.at(-1).text, /已收藏 p_/);
  const github = 'https://github.com/example/' + 'longname'.repeat(12);
  const arxiv = 'https://arxiv.org/abs/2601.01001';
  await f.send('稍后读 ' + github.replace('example', 'Example'));
  await f.send('稍后读 ' + arxiv + 'v2');
  const panels = page.locator('details.wh-reading-preview');
  const rows = page.locator('.wh-reading-list li');
  const commands = page.locator('.wh-reading-command');
  await button('记忆管理').click();
  assert.equal(await panels.count(), 0);
  await button('连接阅读清单').click();
  await f.send(await page.locator('.wh-reading code').innerText());
  assert.equal(await panels.count(), 0);
  await button('我已授权，查看清单').click();
  await visible('阅读清单（3）');
  assert.equal(await panels.count(), 2);
  assert.equal(await commands.count(), 0);
  const doi = rows.filter({ hasText: '只有 DOI 的论文' });
  assert.equal(await doi.count(), 1);
  assert.equal(await doi.locator('details,button,a').count(), 0);
  for (const link of [github, arxiv]) {
    const row = rows.filter({ hasText: link });
    const heading = row.locator('.wh-reading-preview summary');
    assert.equal(await row.locator('.wh-open-reading').count(), 1);
    assert.equal(await heading.innerText(), '在 QQ 读网页');
    await heading.press('Enter');
    const command = row.locator('code.wh-reading-command');
    await command.waitFor();
    assert.equal(await command.textContent(), '读网页 ' + link);
    await page.keyboard.press('Tab');
    assert.equal(await command.evaluate(el => document.activeElement === el && getComputedStyle(el).userSelect === 'all'), true);
    assert.match(await row.innerText(), /两分钟内另发确认.*匿名读取一次标题和简介/);
    assert.equal(await page.locator('.wh-reading a[href],.wh-reading iframe').count(), 0);
    assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await heading.press('Enter');
    await command.waitFor({ state: 'detached' });
  }
  assert.deepEqual(requests, ['readingConnect', 'readingList']);
  await panels.first().locator('summary').press('Enter');
  await commands.waitFor();
  await button('断开清单').click();
  await visible('已断开阅读清单。');
  assert.equal(await panels.count(), 0);
  assert.equal(await commands.count(), 0);
  assert.deepEqual(requests, ['readingConnect', 'readingList', 'readingClose']);
  assert.deepEqual(await page.evaluate(() => window.previewActions), []);
  assert.equal(page.context().pages().length, 1);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('reading preview: resuming a suspended page clears expired commands and rows without an RPC', async t => {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, calls, errors } = await openWorkspace(t, client);
  await button('记忆管理').click();
  await button('连接阅读清单').waitFor();
  await page.evaluate(() => {
    // Advance only the wall clock, leaving the browser's expiry timers pending.
    let at = Date.now();
    const until = at + 15 * 60000;
    Date.now = () => at;
    const snapshot = window.reply;
    window.resumeCalls = [];
    Object.defineProperty(window, 'reply', { get() { window.resumeCalls.push('snapshot'); return snapshot; } });
    window.runTask = ({ request }) => {
      window.resumeCalls.push(request.op);
      return { ok: true, value: { state: 'ready', until, remainingMs: 30000, page: 0, total: 1,
        rows: [{ id: 'p_0123456789abcdef', at, title: '待阅读样本', link: 'https://github.com/example/demo' }] } };
    };
    window.resumeReading = (type, elapsed) => {
      at += elapsed;
      (type === 'visibilitychange' ? document : window).dispatchEvent(new Event(type));
    };
  });
  const requests = [];
  for (const event of ['visibilitychange', 'pageshow', 'focus']) {
    await button(requests.length ? '重新读取清单' : '连接阅读清单').click();
    requests.push(requests.length ? 'readingList' : 'readingConnect');
    await page.locator('.wh-reading-preview summary').press('Enter');
    const command = page.locator('.wh-reading-command');
    await command.waitFor();
    await page.evaluate(type => window.resumeReading(type, 29999), event);
    assert.equal(await command.textContent(), '读网页 https://github.com/example/demo');
    await page.evaluate(type => window.resumeReading(type, 1), event);
    assert.equal(await page.locator('.wh-reading-command,.wh-reading-list,.wh-reading-heading').count(), 0);
    assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /待阅读样本|p_0123456789abcdef|github\.com/);
    assert.deepEqual(await page.evaluate(() => window.resumeCalls), requests);
  }
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('DSH recovery: only a verified local route offers a task shortcut while model access is down', async t => {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await button('今日概览').click();
  const help = page.locator('.wh-dsh-help');
  const shortcut = button('前往任务中心');
  const reason = page.locator('.wh-dsh-reason');
  const attempts = [];
  await page.exposeFunction('runTask', body => { attempts.push(body.request.op); return { ok: false, error: { code: 'denied' } }; });
  await help.waitFor();
  assert.match(await help.innerText(), /QQ 桥接尚未连接，桌面对话可独立使用/);
  assert.equal(await shortcut.count(), 0);
  const legacy = await page.evaluate(() => window.reply.value);
  await page.setViewportSize({ width: 320, height: 760 });
  const base = { ...legacy, qq: true, policyReady: true, taskReady: true, volatileResult: false };
  const refresh = async (delta, label = '刷新') => {
    await page.evaluate(value => { window.reply = { ok: true, value: { ...value, at: Date.now() } }; }, { ...base, ...delta });
    await button(label).click();
  };
  for (const [issue, expected] of [
    ['refused', '连接被拒绝'], ['timeout', '连接超时'], ['auth', '身份验证未通过'], ['settings', '无法读取 DSH 设置'],
    ['mode', '会话模式未确认'], ['presets', '预设列表未确认'], ['missing', '当前模式需要的预设不可用'],
    ['unknown', 'QQ 桥接尚未连接，桌面对话可独立使用'], ['never-render-this', 'QQ 桥接尚未连接，桌面对话可独立使用'],
  ]) {
    await refresh({ dshIssue: issue, policyReady: false });
    await reason.filter({ hasText: expected }).waitFor();
    assert.doesNotMatch(await help.innerText(), /never-render-this|今日待办/);
    assert.equal(await shortcut.count(), 0);
  }
  for (const delta of [{ qq: false }, { receive: 'degraded' }, { writable: false }, { storage: false },
    { policyReady: null }, { taskReady: null }, { taskAccess: false }, { historyAccess: true }, { delegations: { enabled: false } }]) {
    await refresh({ ...delta, dshIssue: 'timeout' });
    await reason.filter({ hasText: '连接超时' }).waitFor();
    assert.equal(await shortcut.count(), 0);
    assert.equal(await page.locator('.wh-dsh-local').count(), 0);
  }
  await refresh({ dshIssue: 'refused' }, '刷新运行状态');
  await shortcut.waitFor();
  assert.match(await page.locator('.wh-dsh-local').innerText(), /今日待办/);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await shortcut.focus();
  await page.keyboard.press('Enter');
  await button('连接我的委托').waitFor();
  assert.equal(await help.count(), 0);
  await button('今日概览').click();
  await help.waitFor();
  await refresh({ dsh: true, dshIssue: 'refused' });
  await help.waitFor({ state: 'detached' });
  await page.evaluate(() => window.mount(false));
  await button('系统设置').click();
  await visible('远程工作台不提供本机控制台入口。');
  await button('今日概览').click();
  await refresh({ dshIssue: 'auth' });
  await reason.filter({ hasText: '身份验证未通过' }).waitFor();
  assert.equal(await page.getByRole('link').count(), 0);
  await refresh({ dshIssue: 'auth', remainingMs: 60 });
  await page.locator('.wh-page-status').filter({ hasText: '状态已过期，请刷新。' }).waitFor();
  assert.equal(await help.count(), 0);
  await refresh({ dshIssue: 'auth' }, '重新读取页面');
  await reason.filter({ hasText: '身份验证未通过' }).waitFor();
  assert.equal(await button('重新读取页面').count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(attempts, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

function pullOverviewFixture(t, pulls = true) {
  const repos = ['acme/hidden-project', 'acme/hidden-second'];
  const config = { enabled: true, repos, metrics: { issues: true, pulls } };
  const panel = appFixture(t, { projectConfig: config });
  const now = Date.now() - 5000;
  const overview = { revision: randomUUID(), at: now,
    repos: [{ name: repos[0], baseline: true, pulls: 37, limited: false },
      { name: repos[1], unavailable: true, error: 'private-reason' }] };
  const coverage = { configured: 2, covered: 1 };
  let reads = 0;
  panel.f.github((challenge, selection) => {
    if (selection?.coverage) reads++;
    return { ...overview, ...(selection?.coverage ? { pullCoverage: { ...coverage, internal: 'never-expose' } } : {}) };
  });
  return { ...panel, overview, coverage, reads: () => reads };
}

test('pull coverage: no data before consent, wrong window, stale data or disabled PR metric', async t => {
  const { call, grant, peer, overview, reads, f } = pullOverviewFixture(t);
  assert.equal((await call({ op: 'appRead' })).error.code, 'need-connect');
  assert.equal(reads(), 0);
  const apps = await grant();
  assert.deepEqual(apps.githubPulls, { state: 'ready', configured: 2, covered: 1, at: overview.at });
  assert.doesNotMatch(JSON.stringify(apps), /acme|hidden-project|hidden-second|private-reason|never-expose|owner:|github\.com/);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /githubPulls|acme|private-reason/);
  const count = reads();
  assert.equal((await call({ op: 'appRead' }, peer, '1'.repeat(32))).error.code, 'need-connect');
  assert.equal(reads(), count);
  overview.at -= 86400000;
  assert.equal((await call({ op: 'appRead' })).value.apps.githubPulls.state, 'unavailable');
  await f.send('撤销应用台');
  assert.equal((await call({ op: 'appRead' })).value.state, 'denied');
  const other = pullOverviewFixture(t, false);
  const disabled = await other.grant();
  assert.equal(disabled.rows.find(row => row.id === 'github').pullsEnabled, false);
  assert.notEqual(disabled.githubPulls?.state, 'ready');
});

if (process.env.WHALE_TEST_REACT_DIR) test('pull coverage: DSH shows sampling limits, no repo or PR data at 320px', async t => {
  const { call, f, peer, overview } = pullOverviewFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 760 });
  const card = page.locator('.wh-github-pulls');
  await button('应用中心').click();
  assert.equal(await card.count(), 0);
  await button('连接应用台').click();
  await f.send(await page.locator('.wh-apps code').innerText());
  await button('我已授权，查看应用').click();
  await card.filter({ hasText: '1/2 个仓库' }).waitFor();
  const text = await card.innerText();
  assert.match(text, /100 条开放 PR/);
  assert.match(text, /查看 PR 组织\/项目#编号/);
  assert.doesNotMatch(await page.locator('.wh-apps').innerText(), /acme|hidden-project|hidden-second|never-expose|private-reason/);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await card.locator('a,button').count(), 0);
  overview.at -= 86400000;
  await button('刷新应用').click();
  await card.filter({ hasText: '暂无可核对样本' }).waitFor();
  assert.doesNotMatch(await card.innerText(), /1\/2 个仓库/);
  await button('断开应用台').click();
  await visible('已断开应用台，已保存的开关保持不变。');
  assert.equal(await card.count(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

function buildOverviewFixture(t) {
  let available = true;
  let queries = 0;
  const projectConfig = { enabled: true, repos: ['acme/hidden'], metrics: { issues: true, pulls: false } };
  const buildAccess = () => available ? {
    repos: [...projectConfig.repos], binding: 'a'.repeat(64), query() { queries++; },
  } : null;
  return { ...appFixture(t, { projectConfig, buildAccess }), queries: () => queries, revoke() { available = false; } };
}

test('build coverage: appRead projects availability alone, never calls Actions or grants access', async t => {
  const { call, grant, peer, queries, revoke } = buildOverviewFixture(t);
  assert.equal((await call({ op: 'appRead' })).error.code, 'need-connect');
  const apps = await grant();
  assert.equal(apps.rows.find(row => row.id === 'github').pullsEnabled, false);
  assert.deepEqual(apps.githubBuilds, { state: 'ready' });
  assert.doesNotMatch(JSON.stringify(apps), /acme|hidden|a{64}/);
  assert.equal((await call({ op: 'appRead' }, peer, '1'.repeat(32))).error.code, 'need-connect');
  revoke();
  assert.deepEqual((await call({ op: 'appRead' })).value.apps.githubBuilds, { state: 'unavailable' });
  assert.equal(queries(), 0);
});

if (process.env.WHALE_TEST_REACT_DIR) test('build coverage: disclosure by keyboard at 320px, no ability to confirm', async t => {
  const { call, f, peer, queries, revoke } = buildOverviewFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  await page.setViewportSize({ width: 320, height: 760 });
  const card = page.locator('.wh-github-builds');
  await button('应用中心').click();
  assert.equal(await card.count(), 0);
  await button('连接应用台').click();
  await f.send(await page.locator('.wh-apps code').innerText());
  await button('我已授权，查看应用').click();
  const heading = card.locator('summary');
  await heading.filter({ hasText: '可在 QQ 申请' }).waitFor();
  assert.equal(await card.evaluate(el => el.open), false);
  await heading.press('Enter');
  assert.deepEqual(await card.locator('code').allInnerTexts(), ['查看构建 组织/项目', '昨晚构建 组织/项目']);
  const text = await card.innerText();
  assert.match(text, /私聊确认/);
  assert.match(text, /2 次 GET/);
  assert.match(text, /不读日志/);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await card.locator('a,button,input').count(), 0);
  revoke();
  await button('刷新应用').click();
  await heading.filter({ hasText: '暂不可用' }).waitFor();
  await button('断开应用台').click();
  await visible('已断开应用台，已保存的开关保持不变。');
  assert.equal(await card.count(), 0);
  assert.equal(queries(), 0);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

const privatePaperFields = /private-topic|secret-project|unlisted-title|hidden\.invalid|private-grant|owner:10001/;

function paperPreferencesFixture(t) {
  const paperConfig = { enabled: true, topics: ['private-topic'], keywords: ['secret-project'], frequency: 'daily', time: '07:45' };
  const schedule = { hasKeywords: true, daily: true, time: '07:45', timezone: 'America/New_York' };
  let mode = 'available', reads = 0, writes = 0;
  const projectPaperPolicy = {
    status() {
      reads++;
      if (mode === 'unavailable') throw new Error('private-grant');
      return { state: mode, ...schedule, ...(mode === 'setup' ? { daily: false, hasKeywords: false } : {}),
        keywords: paperConfig.keywords, title: 'unlisted-title', url: 'https://hidden.invalid/', grant: 'private-grant' };
    },
    handle() { writes++; },
    publish() { writes++; },
  };
  return { ...appFixture(t, { paperConfig, projectPaperPolicy }), schedule,
    setMode(value) { mode = value; }, reads: () => reads, writes: () => writes };
}

test('paper preferences: only the granted app view sees the schedule and cannot approve a mode change', async t => {
  const { f, call, peer, grant, schedule, setMode, reads, writes, saved } = paperPreferencesFixture(t);
  const read = { op: 'appRead' };
  assert.equal((await call(read)).error.code, 'need-connect');
  assert.equal(reads(), 0);
  const apps = await grant();
  assert.equal(reads(), 1);
  assert.deepEqual(apps.projectPapers, { state: 'available', ...schedule });
  assert.doesNotMatch(JSON.stringify(apps), privatePaperFields);
  assert.equal((await call(read, peer, '1'.repeat(32))).error.code, 'need-connect');
  assert.equal((await call({ op: 'appPrepare', id: 'projectPapers', enabled: true, revision: apps.revision })).error.code, 'bad-request');
  assert.equal(reads(), 1);
  for (const state of ['setup', 'active', 'paused', 'unavailable']) {
    setMode(state);
    const info = (await call(read)).value.apps;
    assert.equal(info.rows.find(r => r.id === 'paper').enabled, true);
    assert.deepEqual(info.projectPapers, state === 'unavailable' ? { state } :
      { state, ...schedule, ...(state === 'setup' ? { daily: false, hasKeywords: false } : {}) });
    assert.doesNotMatch(JSON.stringify(info), privatePaperFields);
  }
  await f.send('撤销应用台');
  assert.equal((await call(read)).value.state, 'denied');
  assert.equal(reads(), 5);
  assert.equal(writes(), 0);
  assert.deepEqual(saved, []);
  assert.doesNotMatch(JSON.stringify(f.service.summary()), /projectPapers|secret-project/);
});

if (process.env.WHALE_TEST_REACT_DIR) test('paper preferences: 320px keyboard disclosure never fetches papers, reveals keywords or approves a change', async t => {
  const { f, call, peer, setMode, reads, writes, saved } = paperPreferencesFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  await page.exposeFunction('runTask', ({ request, view }) => {
    requests.push(request.op);
    return call(request, peer, view);
  });
  await page.setViewportSize({ width: 320, height: 760 });
  const card = page.locator('details.wh-project-papers');
  const heading = card.locator('summary');
  const checkWidth = async () => assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const inspect = async label => {
    await heading.filter({ hasText: label }).waitFor();
    assert.equal(await card.evaluate(el => el.open), false);
    const before = requests.length;
    await heading.press('Enter');
    await card.locator('small').first().waitFor();
    assert.equal(requests.length, before);
    assert.equal(await card.locator('a,button,input,iframe,img').count(), 0);
    assert.doesNotMatch(await page.locator('.wh-apps').textContent(), privatePaperFields);
    await checkWidth();
    return card.innerText();
  };
  await button('应用中心').click();
  assert.equal(await card.count(), 0);
  await button('连接应用台').click();
  await f.send(await page.locator('.wh-apps code').innerText());
  assert.equal(await card.count(), 0);
  await button('我已授权，查看应用').click();
  const ready = await inspect('可申请');
  assert.equal(await card.locator('code').innerText(), '开启每日项目论文');
  assert.match(await card.locator('.wh-paper-schedule').innerText(), /07:45（America\/New_York）/);
  for (const line of ['确认每日项目论文 <确认码>', '取消每日项目论文申请', '每日项目论文状态', '应用台不能代授权',
    '最多 3 篇', '近 30 天', '不补发', '简报']) assert.ok(ready.includes(line), line);
  for (const [mode, label, expected] of [
    ['setup', '需配置', /额外关键词.*每天/], ['active', '已开启', /替代普通论文推送/],
    ['paused', '已暂停', /重新申请/], ['unavailable', '状态不可用', /刷新应用/],
  ]) {
    setMode(mode);
    await button('刷新应用').click();
    const text = await inspect(label);
    assert.match(text, expected);
    if (mode === 'active' || mode === 'paused') assert.match(text, /关闭每日项目论文/);
    if (mode === 'unavailable') assert.equal(await card.locator('.wh-paper-schedule,code').count(), 0);
  }
  await button('断开应用台').click();
  await visible('已断开应用台，已保存的开关保持不变。');
  assert.equal(await card.count(), 0);
  await button('记忆管理').click();
  assert.equal(await page.locator('.wh-reading-papers').count(), 0);
  await button('连接阅读清单').click();
  await f.send(await page.locator('.wh-reading code').innerText());
  await button('我已授权，查看清单').click();
  await visible('阅读清单还是空的。');
  assert.match(await page.locator('.wh-reading-papers').innerText(), /项目论文/);
  assert.equal(await card.count(), 0);
  await checkWidth();
  assert.deepEqual(requests, ['appConnect', ...Array(5).fill('appRead'), 'appClose', 'readingConnect', 'readingList']);
  assert.equal(reads(), 5);
  assert.equal(writes(), 0);
  assert.deepEqual(saved, []);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

async function subscribeDigest(f, start, hm) {
  f.setTime(start);
  await f.send('订阅待办 ' + hm + ' 共 5 天', { messageId: 'owner-digest-proposal' });
  const confirm = f.delivered.at(-1).text.match(/确认委托 \d{6}/)?.[0];
  assert.ok(confirm);
  f.setTime(start + 3000);
  await f.send(confirm, { messageId: 'owner-digest-approval' });
  assert.match(f.delivered.at(-1).text, /已确认待办订阅/);
  return f.service.tasks.list().find(row => row.notification_kind === 'today_digest');
}

test('digest integration: pending delivery across restart computes the current count, never a stale list', async t => {
  const f = ownerFixture(t);
  const row = await subscribeDigest(f, at(0, 10), '11:00');
  assert.ok(row);
  await f.send('委托 今天 16:00 保密事项甲');
  const task = f.service.tasks.list().find(item => item.id !== row.id);
  assert.ok(task);
  f.ready(false);
  f.setTime(at(0, 11));
  await f.jobs.runDue(2);
  assert.equal(f.notifications().length, 0);
  const key = 'commitment:' + row.id + ':notify:v1';
  const item = f.outbox.findByDedupe(key);
  assert.ok(item);
  assert.doesNotMatch(JSON.stringify(item.payload), /保密事项甲|今日待办共 \d/);
  assert.equal(f.service.tasks.cancel(task.id).ok, true);
  f.restart();
  f.ready(true);
  f.setTime(at(0, 11, 1));
  await f.outbox.drain(10);
  await f.jobs.runDue(5);
  assert.equal(f.notifications().length, 1);
  assert.match(f.notifications()[0].text, /今日待办共 0 项/);
  assert.equal(f.outbox.findByDedupe(key).state, 'sent');
});

test('digest integration: encrypted today view, actions and read-only state share the same subscription', async t => {
  const { f, call, connect, peer } = workspaceFixture(t);
  const query = { op: 'today' };
  assert.equal((await call(query)).error.code, 'need-connect');
  const start = Date.now() - 6000;
  const hm = new Date(start + 2 * 3600000).toTimeString().slice(0, 5);
  const row = await subscribeDigest(f, start, hm);
  await connect();
  const result = (await call(query)).value;
  assert.equal(result.today.total, 0);
  assert.equal(result.todayDigest.id, row.id);
  assert.equal(result.todayDigest.state, 'subscribed');
  assert.equal(result.todayDigest.time, hm);
  assert.doesNotMatch(JSON.stringify(result), /owner:|approval|ledger|retainUntil/);
  assert.equal((await call(query, peer, 'b'.repeat(32))).error.code, 'need-connect');
  const locate = async () => (await call({ op: 'locate', id: row.id })).value.items.find(i => i.id === row.id);
  const first = await locate();
  assert.equal(first.cadence, 'today_digest');
  assert.deepEqual([...first.actions].sort(), ['cancel', 'pause']);
  const change = async (op, item, extra = {}) => call({ op, id: row.id, revision: item.revision, page: 0, ...extra });
  await change('complete', first);
  await change('reschedule', first, { time: '2099-08-08 10:00' });
  assert.equal(f.service.tasks.get(row.id).status, 'active');
  await change('pause', first);
  const paused = await locate();
  assert.deepEqual([...paused.actions].sort(), ['cancel', 'resume']);
  await change('resume', paused, { time: '2099-08-08 10:00' });
  assert.equal(f.service.tasks.get(row.id).status, 'paused');
  await change('resume', paused);
  assert.equal(f.service.tasks.get(row.id).status, 'active');
  assert.equal(f.service.tasks.get(row.id).expires_at, row.expires_at);
  f.cfg.simulation.commitments.enabled = false;
  // The read-only transition revokes the writable session before a fresh grant.
  assert.equal((await call(query)).error.code, 'denied');
  await connect();
  const history = (await call(query)).value;
  assert.equal(history.readOnly, true);
  assert.equal(history.todayDigest.id, row.id);
  assert.deepEqual((await locate()).actions, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('digest integration: QQ consent, keyboard and narrow task controls with an empty day', async t => {
  const { f, call, peer } = workspaceFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, errors, calls } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 810 });
  await page.exposeFunction('runTask', ({ request, view }) => call(request, peer, view));
  const info = page.locator('.wh-today-digest');
  await button('任务中心').click();
  assert.equal(await info.count(), 0);
  await button('连接我的委托').click();
  await f.send(await page.locator('.wh-tasks code').innerText());
  await button('我已授权，查看委托').click();
  await button('今日待办').click();
  await info.locator('summary').filter({ hasText: '未订阅' }).press('Enter');
  assert.equal(await info.locator('code').innerText(), '订阅待办 08:30 共 5 天');
  assert.equal(f.service.tasks.list().length, 0);
  const start = Date.now() - 6000;
  const row = await subscribeDigest(f, start, new Date(start + 3600000).toTimeString().slice(0, 5));
  await button('刷新待办').click();
  const header = info.locator('summary').filter({ hasText: '已订阅' });
  await header.waitFor();
  if (!(await info.evaluate(el => el.open))) await header.press('Enter');
  await button('查看订阅详情').press('Enter');
  const detail = page.locator('.wh-detail');
  await detail.locator('.wh-digest-plan').waitFor();
  assert.doesNotMatch(await detail.innerText(), /确认完成|改期/);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await button('暂停').click();
  await button('确认暂停').click();
  await page.locator('[data-task="' + row.id + '"]').filter({ hasText: '已暂停' }).waitFor();
  assert.equal(f.service.tasks.get(row.id).status, 'paused');
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('digest integration: an actual reminder may overlap the calendar, the midnight expiry never does', async t => {
  const f = ownerFixture(t);
  const task = await subscribeDigest(f, at(0, 10), '11:00');
  f.calendar({ revision: 'window-1', at: at(0, 10), intervals: [{ start: at(0, 11), end: at(0, 12) }] });
  assert.deepEqual(f.service.summary().agenda.today, { events: 1, reminders: 1, overlaps: 1 });
  for (let i = 0; i < 5; i++) {
    f.setTime(at(i, 11));
    await f.jobs.runDue(3);
  }
  const last = f.service.tasks.get(task.id);
  assert.equal(f.notifications().length, 5);
  assert.equal(last.next_check_at, last.expires_at);
  f.calendar({ revision: 'window-2', at: at(4, 11), intervals: [{ start: at(5, 0), end: at(5, 1) }] });
  assert.deepEqual(f.service.summary().agenda.tomorrow, { events: 1, reminders: 0, overlaps: 0 });
  await f.send('明天日程');
  assert.match(f.delivered.at(-1).text, /日历 1 项，计划提醒 0 项/);
  assert.doesNotMatch(f.delivered.at(-1).text, /提醒时间重叠 1 项/);
});

if (process.env.WHALE_TEST_REACT_DIR) test('reading locate: a task can guide the owner to a separate grant and a precise bookmark without opening a link', async t => {
  const { f, peer, call } = workspaceFixture(t);
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 840 });
  const requests = [];
  await page.exposeFunction('runTask', ({ request, view }) => {
    requests.push(request);
    return call(request, peer, view);
  });
  const url = 'https://arxiv.org/abs/2610.11113';
  f.setTime(Date.now() - 15000);
  await f.send('稍后读 ' + url + '，明天 18:00 提醒我阅读');
  const [task] = f.service.tasks.list();
  const id = task?.goal.match(/^阅读收藏 (p_[0-9a-f]{16})$/)?.[1];
  assert.ok(id);
  f.setTime(Date.now() - 9000);
  for (let i = 0; i < 6; i++) await f.send('稍后读 https://github.com/example/read-' + i);
  await button('任务中心').click();
  await button('连接我的委托').click();
  await f.send(await page.locator('.wh-tasks code').innerText());
  await button('我已授权，查看委托').click();
  const line = page.locator('[data-task="' + task.id + '"]');
  await line.press('Enter');
  const go = page.locator('.wh-detail .wh-to-reading');
  await go.waitFor();
  assert.doesNotMatch(await page.locator('.wh-tasks').innerText(), /arxiv\.org|2610\.11113/);
  const locate = { op: 'readingLocate', page: 0, id };
  assert.equal((await call(locate, peer)).error.code, 'denied');
  await go.press('Enter');
  await button('连接阅读清单').waitFor();
  assert.equal(requests.filter(r => r.op.startsWith('reading')).length, 0);
  await button('连接阅读清单').click();
  await f.send(await page.locator('.wh-reading code').innerText());
  await button('我已授权，查看清单').click();
  await visible('阅读清单（7）');
  const lookup = page.locator('.wh-reading-lookup');
  const input = lookup.locator('input');
  const enter = async () => {
    if (!await lookup.evaluate(el => el.open)) await lookup.locator('summary').press('Enter');
  };
  await enter();
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('[data-reading="' + id + '"]').count(), 0);
  await input.fill(task.goal);
  await button('定位收藏').press('Enter');
  await visible('第 2 / 2 页');
  const hit = page.locator('li.wh-reading-selected[data-reading="' + id + '"]');
  await hit.waitFor();
  assert.equal(await hit.evaluate(el => el === document.activeElement), true);
  assert.equal(await hit.locator('.wh-reading-url').innerText(), url);
  assert.deepEqual(requests.filter(r => r.op === 'readingLocate'), [locate]);
  assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await f.send('移除文献 ' + id);
  await enter();
  await input.fill(id);
  await button('定位收藏').click();
  await visible('未找到这条收藏，可能已移除。');
  assert.equal(await hit.count(), 0);
  assert.ok(!(await page.locator('.wh-reading').innerText()).includes(url));
  await button('断开清单').click();
  await visible('已断开阅读清单。');
  assert.equal(await input.count(), 0);
  assert.equal(page.context().pages().length, 1);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('native project: keep plan, challenge, remote first check and final receipt bound to the same link', async () => {
  const { validTrackPlan, validRequest } = await import('../integrations/dsh/whale-workspace/lib/task-link.js');
  const { receiveTrack } = await import('../integrations/dsh/whale-workspace/lib/proposal-transport.js');
  const now = new Date(2032, 6, 14, 10).getTime();
  const plan = { goal: '星桥读书会', acceptance: '复核三篇文章', steps: ['提名', '核对'], weekday: 4, time: '19:35', count: 4 };
  const connect = { op: 'trackConnect', plan }, read = { op: 'trackRead' };
  assert.equal(validRequest(connect), true);
  assert.equal(validRequest({ ...connect, force: true }), false);
  assert.equal(validRequest({ ...read, plan }), false);
  for (const patch of [{ extra: '' }, { steps: ['提名', '提 名'] }, { steps: ['提名', '核；对'] },
    { time: '24:00' }, { count: 27 }, { weekday: 0 }, { weekday: 2.5 }, { steps: ['提名'] },
    { goal: '带\u200d字符' }, { goal: '密码 123456' }, { acceptance: '授权项目跟进' }]) {
    assert.equal(validTrackPlan({ ...plan, ...patch }), false);
  }
  const pending = { state: 'pending', code: '2'.repeat(12), until: now + 60000 };
  const valid = { state: 'ready', id: '1'.repeat(32), plan, first: '2032-07-15 19:35', until: now + 110000 };
  const link = {};
  const check = (data, op = read) => receiveTrack(data, op, link, now + 20, now);
  assert.throws(() => check(valid));
  assert.equal(check(pending, connect).remainingMs, 59980);
  assert.doesNotMatch(JSON.stringify(link), /星桥|提名|复核|222222222222/);
  for (const data of [{ ...pending, code: 'f'.repeat(12) }, { ...pending, until: pending.until + 1 },
    { ...valid, plan: { ...plan, count: 5 } }, { ...valid, plan: { ...plan, steps: [...plan.steps].reverse() } },
    { ...valid, first: '2032-07-16 19:35' }, { ...valid, first: '2032-07-15 19:36' }, { ...valid, extra: 1 }]) {
    assert.throws(() => check(data));
  }
  assert.equal(check(valid).remainingMs, 109980);
  assert.throws(() => check({ ...valid, id: '3'.repeat(32) }));
  assert.throws(() => check({ ...valid, first: '2032-07-22 19:35' }));
  const choose = { op: 'trackDecide', id: valid.id, accept: true, turn: 'a'.repeat(32) };
  const result = { state: 'decided', id: valid.id, accept: true, taskId: 'c_' + 'b'.repeat(16) };
  for (const extra of [{ accept: false }, { id: '3'.repeat(32) }, { plan }, { taskId: '' }]) {
    assert.throws(() => check({ ...result, ...extra }, choose));
  }
  assert.deepEqual(check(result, choose), result);
  assert.throws(() => receiveTrack(result, choose, link, valid.until, now));
});
