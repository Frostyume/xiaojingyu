import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { createScheduleApprovals } from '../runtime/kernel/schedule-approvals.js';
import {
  DIGEST_KIND, DIGEST_SCHEMA, DIGEST_PLACEHOLDER, digestPlan, isDigest, nextDigestAt
} from '../runtime/kernel/today-digest.js';

const owner = 'owner:12345', session = 'private:12345';
const local = (day, hour = 0, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
const ref = n => n.toString(16).padStart(64, '0');

function fixture(t, quietHours = { enabled: false }) {
  const memory = new DatabaseSync(':memory:');
  t.after(() => memory.close());
  memory.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE jobs(id INTEGER PRIMARY KEY, type TEXT NOT NULL, job_key TEXT, payload_json TEXT,
      dedupe_key TEXT UNIQUE, state TEXT NOT NULL, run_after INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3, locked_until INTEGER, last_error TEXT, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, finished_at INTEGER);`);
  const db = {
    run: (sql, ...args) => memory.prepare(sql).run(...args),
    all: (sql, ...args) => memory.prepare(sql).all(...args),
    get: (sql, ...args) => memory.prepare(sql).get(...args),
    transaction(fn) {
      memory.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        memory.exec('COMMIT');
        return result;
      } catch (error) { memory.exec('ROLLBACK'); throw error; }
    }
  };
  const deliveries = new Map();
  const outbox = { findByDedupe: key => deliveries.get(key) };
  const f = { db, deliveries, time: local(1, 7), mode: 'sent', sent: [] };
  const now = () => f.time;
  let event = 10;
  f.restart = () => {
    const jobs = new JobQueue({ db, now });
    f.jobs = jobs;
    f.tasks = new CommitmentService({
      db, now, jobs, outbox, quietHours,
      async notify(payload) {
        const item = {
          id: deliveries.size + 1, kind: 'commitment', payload, key: session, dedupeKey: payload.dedupe_key,
          state: 'sending', createdAt: now(), updatedAt: now()
        };
        deliveries.set(item.dedupeKey, item);
        if (f.mode === 'pending') { item.state = 'pending'; return { state: 'pending' }; }
        f.deliver(item);
        return { ok: item.state === 'sent', state: item.state };
      }
    });
    f.approvals = createScheduleApprovals(db, now);
  };
  f.deliver = item => {
    item.state = 'sending';
    assert.equal(f.tasks.matchesDelivery(item), true);
    assert.equal(f.tasks.claimDigestDelivery(item), true);
    assert.equal(f.tasks.claimDigestDelivery(item), false);
    assert.equal(item.payload.kind, DIGEST_KIND);
    assert.equal(item.payload.text, DIGEST_PLACEHOLDER);
    assert.equal('goal' in item.payload || 'total' in item.payload, false);
    f.sent.push(item);
    item.state = f.mode;
    item.updatedAt = now();
    if (f.mode === 'sent') {
      item.result = { message_id: item.id + 300 };
      item.sentAt = now();
    }
  };
  f.plan = (first = local(1, 8), count = 3) => digestPlan({ first, count, eventId: ref(++event) });
  f.apply = plan => f.approvals.propose(owner, session, plan);
  f.accept = (request, patch) => {
    const sentAt = now();
    f.time += 1000;
    return f.approvals.settle({ owner, session, code: request.code, accept: true, tasks: f.tasks,
      eventId: ref(++event), digestReceipt: { sentAt, messageId: 77, reference: now() }, ...patch });
  };
  f.enable = (...args) => {
    const grant = f.accept(f.apply(f.plan(...args)));
    assert.equal(grant.ok, true);
    return grant.task;
  };
  f.job = task => f.jobs.latestByDedupePrefix('commitment:' + task.id + ':');
  f.tick = task => f.tasks.handleJob(f.job(task));
  f.restart();
  return f;
}

test('Daily digest: independent consent, exact schedule, receipt, replay and competing approval', t => {
  const f = fixture(t);
  const plan = f.plan();
  assert.equal(plan.expiresAt, local(4));
  for (const args of [[local(1, 8), 1], [local(2, 8), 15], [local(1, 8) + 1, 3]]) {
    assert.equal(f.plan(...args), null);
  }
  for (const p of [f.plan(local(3, 8)), { ...plan, expiresAt: local(8) }, { ...plan, count: 9 }, { ...plan, goal: 'other' }]) {
    assert.equal(f.apply(p).ok, false);
  }
  const request = f.apply(plan);
  assert.equal(f.apply(f.plan()).reason, 'digest_pending');
  for (const patch of [
    { digestReceipt: null }, { digestReceipt: { sentAt: f.time, messageId: 0, reference: f.time + 1 } },
    { digestReceipt: { sentAt: f.time, messageId: 5, reference: f.time } },
    { owner: 'owner:999' }, { session: 'group:12345' }, { eventId: plan.eventId }
  ]) assert.equal(f.accept(request, patch).ok, false);
  f.restart();
  const result = f.accept(request);
  assert.equal(result.ok, true);
  const { task } = result;
  assert.equal(f.job(task).payload.schema, DIGEST_SCHEMA);
  assert.equal(task.recurrence.kind, DIGEST_KIND);
  assert.equal(f.tasks.activeDigest(owner, session).id, task.id);
  assert.equal(f.tasks.activeDigest(owner, 'group:12345'), undefined);
  assert.equal(f.accept(request).ok, false);
  const other = f.apply(f.plan());
  assert.equal(f.accept(other).reason, 'digest_exists');
  assert.equal(f.tasks.cancel(task.id).ok, true);
  assert.equal(f.accept(other).ok, false);
  const audit = JSON.parse(f.db.get('SELECT value FROM meta WHERE key=?', task.recurrence.ledger).value);
  assert.equal(audit.retainUntil, local(4));
  assert.equal(audit.status, 'used');
});

test('Daily digest: old daily reminders never gain read access, even with the same words', t => {
  const f = fixture(t);
  const { first, count, eventId, goal } = f.plan();
  const existing = f.tasks.create({
    owner, target_session: session, goal, source_event_id: eventId, next_check_at: first,
    authorization: { explicit: true, granted_by: 'user', source: 'qq_daily_confirmed', scope: 'this_item' },
    recurrence: { kind: 'daily', count, approval: 'a'.repeat(18) },
    notification_budget: { explicitReminders: count }
  });
  assert.equal(existing.created, true);
  f.restart();
  const task = f.tasks.get(existing.commitment.id);
  assert.equal(task.goal, goal);
  assert.equal(isDigest(task), false);
  assert.equal(task.recurrence.kind, 'daily');
  assert.equal(f.job(task).payload.schema, 'commitment/v1');
  assert.notEqual(f.tasks._notification(task).text, DIGEST_PLACEHOLDER);
  assert.equal(f.tasks.activeDigest(owner, session), undefined);
});

test('Daily digest: versioned once a day, ordinary receipt never marks completion, hard expiry', async t => {
  const f = fixture(t), task = f.enable(local(1, 8), 2);
  const old = f.job(task);
  for (const n of [1, 2]) {
    f.time = local(n, 8);
    assert.equal(await f.tick(task), 'digest_scheduled');
    f.restart();
    const latest = f.tasks.get(task.id);
    assert.equal(latest.status, 'active');
    assert.equal(latest.notification_budget.explicitRemindersSent, n);
    assert.equal(f.job(task).payload.schema, DIGEST_SCHEMA);
    assert.equal(latest.next_check_at, n === 1 ? local(2, 8) : local(3));
    assert.equal(await f.tasks.handleJob(old), 'stale_version');
  }
  f.time = local(3);
  assert.equal(await f.tick(task), 'expired');
  assert.equal(f.tasks.activeDigest(owner, session), undefined);
  assert.equal(f.sent.length, 2);
});

test('Daily digest: pause and resume preserve the approved time, end date and version', async t => {
  const f = fixture(t), task = f.enable();
  const old = f.job(task);
  assert.equal(f.tasks.reschedule(task.id, { next_check_at: local(1, 9) }).ok, false);
  assert.equal(f.tasks.complete(task.id, { evidence: { source: 'user_confirmation', confirmed_by: owner } }).ok, false);
  assert.equal(f.tasks.pause(task.id).ok, true);
  assert.equal(f.tasks.activeDigest(owner, session).status, 'paused');
  f.time = local(2, 11);
  assert.equal(await f.tasks.handleJob(old), 'stale_version');
  assert.equal(f.tasks.resume(task.id, { next_check_at: local(2, 12) }).ok, false);
  const resumed = f.tasks.resume(task.id);
  assert.equal(resumed.commitment.next_check_at, local(3, 8));
  assert.equal(resumed.commitment.recurrence.anchor, task.recurrence.anchor);
  assert.equal(f.tasks.pause(task.id).ok, true);
  f.time = local(3, 9);
  assert.equal(nextDigestAt(task, f.time), null);
  assert.equal(f.tasks.resume(task.id).ok, false);
  f.time = local(4);
  assert.equal(await f.tick(task), 'expired');
  assert.equal(f.sent.length, 0);
});

test('Daily digest: no missed-day burst, quiet hours and no delivery past midnight cutoff', async t => {
  const f = fixture(t, { enabled: true, start: '22:00', end: '08:30' });
  const task = f.enable(local(1, 8));
  assert.equal(task.next_check_at, local(1, 8, 30));
  f.time = local(3, 7);
  assert.deepEqual(await f.tick(task), { retryAfterMs: 5400000 });
  f.time = local(3, 8);
  assert.deepEqual(await f.tick(task), { retryAfterMs: 1800000 });
  f.time = local(3, 9);
  assert.equal(await f.tick(task), 'digest_scheduled');
  f.time = local(4);
  assert.equal(await f.tick(task), 'expired');
  assert.equal(f.sent.length, 1);
});

test('Daily digest: consecutive overnight deferrals deliver each permitted morning without skipping alternate days', async t => {
  const f = fixture(t, { enabled: true, start: '23:30', end: '08:30' });
  const task = f.enable(local(1, 23, 55), 5);
  assert.equal(task.acceptance_condition, '到期自动结束，可提前取消');
  for (let day = 2; day <= 5; day++) {
    assert.equal(f.tasks.get(task.id).next_check_at, local(day, 8, 30));
    f.time = local(day, 8, 30);
    assert.equal(await f.tick(task), 'digest_scheduled');
    f.restart();
  }
  assert.equal(f.tasks.get(task.id).next_check_at, local(6));
  f.time = local(6);
  assert.equal(await f.tick(task), 'expired');
  assert.equal(f.sent.length, 4);
});

test('Daily digest: a queued send crossing midnight waits for local time and reconciles after restart', async t => {
  const f = fixture(t), task = f.enable();
  f.mode = 'pending';
  f.time = local(1, 8);
  assert.deepEqual(await f.tick(task), { retryAfterMs: 30000 });
  const item = [...f.deliveries.values()][0];
  f.time = local(2, 6);
  assert.equal(f.tasks.digestDelay(task), 7200000);
  assert.equal(f.tasks.matchesDelivery(item), false);
  f.time = local(2, 8);
  f.mode = 'sent';
  f.deliver(item);
  f.restart();
  assert.equal(await f.tick(task), 'digest_scheduled');
  assert.equal(f.tasks.get(task.id).next_check_at, local(3, 8));
  assert.equal(f.sent.length, 1);
});

test('Daily digest: cancellation and re-subscription cannot repeat a sent or uncertain day', async t => {
  for (const mode of ['sent', 'uncertain']) {
    const f = fixture(t), task = f.enable();
    f.mode = mode;
    f.time = local(1, 8);
    assert.equal(await f.tick(task), mode === 'sent' ? 'digest_scheduled' : 'delivery_unconfirmed');
    f.restart();
    assert.equal(f.tasks.cancel(task.id).ok, true);
    const again = f.enable(local(1, 10), 2);
    assert.equal(again.next_check_at, local(2, 10));
    f.time = local(1, 11);
    assert.ok((await f.tick(again)).retryAfterMs > 0);
    assert.equal(f.sent.length, 1);
  }
});

test('Daily digest: altered grants, receipts and schedules cannot become ordinary reminders', async t => {
  for (const mutate of [
    task => { task.notification_kind = 'explicit_reminder'; },
    task => { task.recurrence.kind = 'daily'; },
    task => { task.recurrence.anchor += 60000; },
    task => { task.expires_at += 86400000; },
    task => { task.authorization.revoked = true; },
    task => { task.notification_budget.explicitRemindersSent = 1; },
    task => { task.target_session = 'group:12345'; },
    (task, db) => { db.run('DELETE FROM meta WHERE key=?', task.recurrence.ledger); }
  ]) {
    const f = fixture(t), original = f.enable(), job = f.job(original);
    mutate(job.payload.commitment, f.db);
    f.jobs.updatePayload(job.dedupeKey, job.payload);
    f.time = local(1, 9);
    await f.tick(original);
    assert.equal(f.sent.length, 0);
  }
  for (const change of [{ result: { message_id: 0 } }, { receiptConflict: true }, { id: 999 }]) {
    const f = fixture(t), task = f.enable();
    f.mode = 'pending';
    f.time = local(1, 8);
    await f.tick(task);
    f.mode = 'sent';
    const item = [...f.deliveries.values()][0];
    f.deliver(item);
    Object.assign(item, change);
    f.restart();
    assert.equal(await f.tick(task), 'delivery_unconfirmed');
    assert.equal(f.tasks.get(task.id).status, 'blocked');
    await f.tick(task);
    assert.equal(f.sent.length, 1);
  }
});
