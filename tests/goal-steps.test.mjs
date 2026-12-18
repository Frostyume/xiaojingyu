import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import {
  STEP_SCHEMA, validGoalSteps, goalStepView, privateGoalStep, pendingStepRevision, lastGoalStepAt
} from '../runtime/kernel/goal-steps.js';

const owner = 'owner:12345', session = 'private:12345';
const event = n => n.toString(16).padStart(64, '0');
const start = new Date(2026, 11, 14, 10).getTime();
const day = 86400000;
const titles = ['准备数据', '复现表格'];
const evidence = { source: 'user_confirmation', confirmed_by: owner, message_id: event(500) };

function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(
    'CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
    'CREATE TABLE jobs(id INTEGER PRIMARY KEY, type TEXT NOT NULL, job_key TEXT, payload_json TEXT,' +
    'dedupe_key TEXT UNIQUE, state TEXT NOT NULL, run_after INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,' +
    'max_attempts INTEGER NOT NULL DEFAULT 3, locked_until INTEGER, last_error TEXT, created_at INTEGER NOT NULL,' +
    'updated_at INTEGER NOT NULL, finished_at INTEGER);');
  const db = {
    run: (sql, ...args) => sqlite.prepare(sql).run(...args),
    all: (sql, ...args) => sqlite.prepare(sql).all(...args),
    get: (sql, ...args) => sqlite.prepare(sql).get(...args),
    transaction(fn) {
      sqlite.exec('BEGIN IMMEDIATE');
      try { const result = fn(); sqlite.exec('COMMIT'); return result; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    }
  };
  const f = { time: start, sent: [], db };
  const now = () => f.time;
  let seq = 10;
  f.restart = () => {
    f.jobs = new JobQueue({ db, now });
    f.tasks = new CommitmentService({ db, jobs: f.jobs, now, quietHours: { enabled: false },
      async notify(payload) {
        assert.equal(f.tasks.matchesDelivery({ kind: 'commitment', key: session, payload, dedupeKey: payload.dedupe_key }), true);
        f.sent.push(payload);
        return { ok: true, state: 'sent' };
      }
    });
  };
  f.restart();
  f.plan = {
    owner, target_session: session, goal: '复现实验', source_event_id: event(1),
    authorization: { explicit: true, granted_by: 'user', source: 'qq_weekly_confirmed', scope: 'this_item' },
    acceptance_condition: '表格一致', next_check_at: start + day, steps: [...titles],
    recurrence: { kind: 'weekly', count: 2, approval: 'a'.repeat(18) }, notification_budget: { explicitReminders: 2 }
  };
  f.create = (patch = {}) => {
    const result = f.tasks.create({ ...f.plan, ...patch });
    assert.equal(result.created, true);
    f.id = result.commitment.id;
    return result.commitment;
  };
  f.get = () => f.tasks.get(f.id);
  f.view = () => f.tasks.goalStepView(f.get());
  f.job = () => f.jobs.latestByDedupePrefix('commitment:' + f.id + ':');
  f.action = (step, action, patch = {}) => {
    f.time += 2000;
    return f.tasks.step(f.id, { owner, step, action, eventId: event(++seq), reference: f.time,
      ...(action !== 'accept' && { note: action === 'submit' ? 'private evidence' : 'private feedback' }), ...patch });
  };
  f.pass = step => {
    const submit = f.action(step, 'submit');
    assert.equal(submit.ok, true);
    assert.equal(f.action(step, 'accept', { revision: submit.revision }).ok, true);
  };
  f.complete = (input = evidence) => f.tasks.complete(f.id, { evidence: input });
  return f;
}

test('goal steps: title constraints and no implicit conversion of existing weekly tasks', t => {
  const f = fixture(t);
  for (const invalid of [null, [], ['one'], [...titles, ...titles, ...titles], ['a', 'a '], ['a b', 'ab'],
    ['a', '  '], ['a', 1], ['a', 'b\n'], ['a', 'b;'], ['a', 'b；'], ['a', '😀'.repeat(21)], ['a', '\u202eb']]) {
    assert.equal(validGoalSteps(invalid), false);
    assert.equal(f.tasks.create({ ...f.plan, steps: invalid }).created, false);
  }
  assert.equal(validGoalSteps(['a', 'b', 'c', 'd', '😀'.repeat(20)]), true);
  for (const patch of [
    { target_session: 'group:12345' }, { source_event_id: 'malformed' }, { recurrence: undefined },
    { recurrence: { ...f.plan.recurrence, kind: 'daily' }, authorization: { ...f.plan.authorization, source: 'qq_daily_confirmed' } },
    { authorization: { ...f.plan.authorization, granted_by: 'model' } }
  ]) assert.equal(f.tasks.create({ ...f.plan, ...patch }).created, false);
  f.create({ steps: undefined });
  assert.equal(f.view(), null);
  assert.equal(f.action(1, 'submit').ok, false);
  assert.equal(f.complete().ok, true);
});

test('goal steps: independent approval, projection privacy, ordered review and new revisions after return', t => {
  const f = fixture(t), task = f.create();
  assert.equal(f.job().payload.schema, STEP_SCHEMA);
  assert.equal(lastGoalStepAt(task), start);
  assert.deepEqual(f.view(), { accepted: 0, items: titles.map(title => ({ title, state: 'pending' })) });
  assert.equal(f.tasks.create({ ...f.plan, source_event_id: event(6) }).created, false);
  assert.equal(f.complete().reason, 'steps_incomplete');
  assert.equal(f.action(2, 'submit').reason, 'step_order');
  assert.equal(f.action(1, 'accept').ok, false);
  const first = f.action(1, 'submit', { eventId: event(93) });
  assert.match(first.revision, /^[a-f0-9]{8}$/);
  assert.equal(pendingStepRevision(f.get()), first.revision);
  assert.equal(f.action(1, 'submit').ok, false);
  assert.equal(f.action(2, 'accept', { revision: first.revision }).ok, false);
  assert.equal(f.action(1, 'return', { revision: first.revision }).ok, true);
  f.restart();
  assert.deepEqual(privateGoalStep(f.get(), 1), { title: titles[0], state: 'returned', revision: null,
    note: 'private evidence', feedback: 'private feedback' });
  assert.equal(pendingStepRevision(f.get()), null);
  const next = f.action(1, 'submit');
  assert.notEqual(next.revision, first.revision);
  assert.equal(f.action(1, 'accept', { revision: first.revision }).reason, 'step_revision');
  assert.equal(f.action(1, 'return', { revision: first.revision }).reason, 'step_revision');
  assert.equal(f.action(1, 'accept', { revision: next.revision }).ok, true);
  assert.equal(f.action(1, 'accept', { revision: next.revision }).ok, false);
  assert.equal(f.complete().ok, false);
  f.pass(2);
  assert.deepEqual(f.view(), { accepted: 2, items: titles.map(title => ({ title, state: 'accepted' })) });
  assert.doesNotMatch(JSON.stringify([f.view(), f.get().history]), /private|revision/);
  assert.equal(f.get().progress, undefined);
  assert.equal(f.get().status, 'active');
  for (const bad of [null, { source: 'tool_receipt', receipt_id: 'receipt' }, { ...evidence, message_id: event(1) },
    { ...evidence, confirmed_by: 'owner:67890' }, { ...evidence, message_id: event(93) }]) assert.equal(f.complete(bad).ok, false);
  assert.equal(f.complete().ok, true);
  assert.equal(f.get().status, 'done');
  assert.equal(f.view().accepted, 2);
  assert.equal(f.action(2, 'submit').ok, false);
});

test('goal steps: owner, freshness, evidence length, controls and replay are checked on every write', t => {
  const f = fixture(t);
  f.create();
  for (const patch of [{ owner: 'owner:9' }, { step: '1' }, { note: ' ' }, { note: 'a'.repeat(201) },
    { note: 'abc\n' }, { eventId: event(1) }, { eventId: 1 }, { reference: start }, { reference: start + day },
    { revision: 'abcd1234' }, { action: 'complete' }]) assert.equal(f.action(1, 'submit', patch).ok, false);
  f.time += 300000;
  assert.equal(f.action(1, 'submit', { reference: f.time - 298000 }).reason, 'step_stale');
  const submit = f.action(1, 'submit', { eventId: event(91), note: 'x'.repeat(200) });
  assert.equal(submit.ok, true);
  assert.equal(f.action(1, 'accept', { revision: submit.revision, reference: f.time }).reason, 'step_stale');
  assert.equal(f.action(1, 'accept', { revision: submit.revision, eventId: event(91) }).reason, 'step_duplicate');
  assert.equal(f.action(1, 'return', { revision: submit.revision, note: '' }).ok, false);
  assert.equal(f.action(1, 'accept', { revision: submit.revision, note: 'extra' }).ok, false);
  f.time = start;
  assert.equal(f.action(1, 'accept', { revision: submit.revision }).ok, false);
});

test('goal steps: free-form progress, pause, resume, reschedule, expiry and cancellation stay separate', t => {
  const f = fixture(t);
  f.create();
  f.pass(1);
  assert.equal(f.tasks.recordProgress(f.id, { owner, note: 'ordinary progress', eventId: event(66) }).ok, true);
  assert.equal(f.view().accepted, 1);
  assert.equal(f.action(2, 'submit', { eventId: event(66) }).ok, false);
  assert.equal(f.tasks.pause(f.id).ok, true);
  assert.equal(f.view().accepted, 1);
  assert.equal(f.action(2, 'submit').ok, false);
  assert.equal(f.tasks.resume(f.id).ok, true);
  assert.equal(f.tasks.reschedule(f.id, { next_check_at: start + 2 * day }).ok, true);
  f.restart();
  f.pass(2);
  assert.equal(f.get().progress[0].note, 'ordinary progress');
  assert.equal(f.tasks.pause(f.id).ok, true);
  assert.equal(f.complete().ok, false);
  assert.equal(f.tasks.cancel(f.id).ok, true);
  assert.equal(f.action(2, 'submit').ok, false);
  assert.equal(f.complete().ok, false);
  const expiring = fixture(t);
  expiring.create({ expires_at: start + day });
  expiring.time += day;
  assert.equal(expiring.action(1, 'submit').ok, false);
});

test('goal steps: actual weekly delivery, restart, final reminder and workspace confirmation preserve the seal', async t => {
  const f = fixture(t);
  f.create();
  const { revision } = f.action(1, 'submit');
  f.time += day;
  assert.equal(await f.tasks.handleJob(f.job()), 'weekly_scheduled');
  f.restart();
  assert.equal(pendingStepRevision(f.get()), revision);
  assert.equal(f.view().items[0].state, 'review');
  assert.equal(f.action(1, 'accept', { revision }).ok, true);
  f.time = f.get().next_check_at;
  assert.equal(await f.tasks.handleJob(f.job()), 'notified');
  assert.equal(f.get().status, 'waiting_user');
  assert.equal(f.view().accepted, 1);
  assert.equal(f.sent.length, 2);
  assert.doesNotMatch(JSON.stringify(f.sent), /private evidence|revision|准备数据/);
  assert.equal(f.complete().ok, false);
  f.pass(2);
  assert.equal(f.complete({ ...evidence, message_id: 'workspace:' + 'b'.repeat(32) }).ok, true);
  assert.equal(f.view().accepted, 2);
});

test('goal steps: corrupt, missing or rolled-back evidence cannot bypass completion, even as an ordinary task', t => {
  for (const corrupt of [
    c => { c.steps.entries[0].note = 'other'; },
    c => { c.owner = 'owner:999'; },
    c => { c.steps.titles.reverse(); },
    c => { c.steps.entries = []; },
    c => { delete c.steps; },
    (c, p) => { delete c.steps; delete c.recurrence; p.schema = 'commitment/v1'; c.authorization.source = 'qq'; },
    (c, p, initial) => { p.commitment = initial; }
  ]) {
    const f = fixture(t), initial = f.create();
    const { revision } = f.action(1, 'submit');
    const payload = f.job().payload;
    corrupt(payload.commitment, payload, initial);
    assert.equal(f.jobs.updatePayload(f.job().dedupeKey, payload), 1);
    f.restart();
    assert.deepEqual(f.view(), { invalid: true });
    assert.equal(f.complete().ok, false);
    assert.equal(f.action(1, 'accept', { revision }).ok, false);
  }
  const f = fixture(t);
  f.create();
  f.db.run("DELETE FROM meta WHERE key GLOB 'whale-goal-steps:*'");
  assert.deepEqual(f.view(), { invalid: true });
  assert.equal(f.complete().ok, false);
  assert.deepEqual(goalStepView({ steps: [] }), { invalid: true });
});

test('goal steps: failed writes roll back the detached seal and the task, including a nested approval transaction', t => {
  const f = fixture(t);
  f.db.run("CREATE TRIGGER missing BEFORE INSERT ON meta WHEN NEW.key GLOB 'whale-goal-approval:*' BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => f.create(), /登记失败/);
  f.db.run('DROP TRIGGER missing');
  assert.equal(f.tasks.list().length, 0);
  assert.throws(() => f.db.transaction(() => { f.create(); throw new Error('abort'); }), /abort/);
  assert.equal(f.db.get('SELECT count(*) AS n FROM meta').n, 0);
  f.db.transaction(() => f.create());
  f.db.run("CREATE TRIGGER skipped BEFORE UPDATE ON jobs BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => f.action(1, 'submit'));
  f.db.run('DROP TRIGGER skipped');
  assert.equal(f.view().items[0].state, 'pending');
  f.pass(1);
  assert.equal(f.view().accepted, 1);
});

test('goal steps: bounded audit preserves enough room for final acceptance and rejects old events after history rolls', t => {
  const f = fixture(t);
  f.create();
  for (let round = 0; round < 62; round++) {
    const { revision } = f.action(1, 'submit');
    assert.equal(f.action(1, 'return', { revision }).ok, true);
  }
  f.restart();
  assert.equal(f.action(1, 'submit', { eventId: event(11) }).reason, 'step_duplicate');
  const { revision } = f.action(1, 'submit');
  assert.equal(f.action(1, 'return', { revision }).ok, false);
  assert.equal(f.action(1, 'accept', { revision }).ok, true);
  f.pass(2);
  assert.equal(f.get().steps.entries.length, 128);
  assert.equal(f.complete().ok, true);
});
