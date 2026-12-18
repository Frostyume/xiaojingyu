import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';

const now = () => Date.UTC(2026, 11, 17, 6);
const due = now() + 3600000;
const moved = due + 3600000;
const confirmation = { evidence: {
  source: 'user_confirmation', confirmed_by: 'owner:10001', message_id: 'c'.repeat(64),
} };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-commit-race-'));
  const file = join(dir, 'tasks.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Interleave real commits deterministically, after the first reader has
  // decided what to write but immediately before its BEGIN IMMEDIATE.
  let race;
  function service(first) {
    const db = openDatabase({ file, now });
    connections.push(db);
    const jobs = new JobQueue({ db, now });
    const outbox = new Outbox({ db, now, isReady: () => false, deliver() { assert.fail('unexpected delivery'); } });
    return new CommitmentService({
      db, jobs, outbox, now, quietHours: { enabled: false },
      transaction(fn) {
        if (first && race) {
          const commit = race;
          race = null;
          commit();
        }
        return db.transaction(fn);
      },
    });
  }
  const first = service(true);
  const second = service(false);
  function create(tasks, from, source, at) {
    const result = tasks.create({
      owner: 'owner:10001', target_session: 'private:10001', goal: '核对合成样本',
      source_event_id: from.repeat(64), next_check_at: at,
      authorization: { explicit: true, source, scope: 'this_item', granted_by: 'user' },
    });
    assert.equal(result.created, true);
    return result.commitment;
  }
  const original = create(first, 'a', 'workspace_dialog_confirmed', due);
  const id = original.id;
  const other = at => create(second, 'b', 'qq_owner_private', at);
  const jobs = () => first.jobs.listByDedupePrefix('commitment:' + id + ':');
  return { first, second, id, original, other, jobs, beforeLock(fn) { race = fn; } };
}

for (const action of ['cancel', 'pause', 'complete']) {
  test('stale reschedule cannot revive a reminder after ' + action, t => {
    const f = fixture(t);
    let winner;
    f.beforeLock(() => {
      const result = f.second[action](f.id, confirmation);
      assert.equal(result.ok, true);
      winner = result.commitment;
    });
    const result = f.first.reschedule(f.id, { next_check_at: moved });
    assert.deepEqual(f.first.get(f.id), winner);
    assert.deepEqual(f.jobs().map(row => row.state), ['cancelled']);
    assert.deepEqual(result, { ok: false, reason: 'changed' });
  });

  test('stale ' + action + ' cannot overwrite a newer schedule', t => {
    const f = fixture(t);
    let winner;
    f.beforeLock(() => {
      const result = f.second.reschedule(f.id, { next_check_at: moved });
      assert.equal(result.ok, true);
      winner = result.commitment;
    });
    const result = f.first[action](f.id, confirmation);
    assert.deepEqual(f.first.get(f.id), winner);
    assert.deepEqual(f.jobs().map(row => row.state), ['pending', 'cancelled']);
    assert.equal(f.jobs()[0].runAfter, moved);
    assert.deepEqual(result, { ok: false, reason: 'changed' });
  });
}

test('a competing move keeps its own version and audit trail', t => {
  const f = fixture(t);
  f.beforeLock(() => {
    const result = f.second.reschedule(f.id, { next_check_at: moved, actor: 'user' });
    assert.equal(result.ok, true);
  });
  const result = f.first.reschedule(f.id, { next_check_at: moved + 60000, actor: 'workspace_owner' });
  assert.deepEqual(result, { ok: false, reason: 'changed' });
  const task = f.first.get(f.id);
  assert.equal(task.next_check_at, moved);
  assert.equal(task.history.at(-1).actor, 'user');
  assert.deepEqual(f.jobs().map(row => row.state), ['pending', 'cancelled']);
});

test('a late rejected claim cannot overwrite a cancellation', t => {
  const f = fixture(t);
  f.beforeLock(() => { assert.equal(f.second.cancel(f.id).ok, true); });
  const result = f.first.complete(f.id, { evidence: { source: 'model_claim' } });
  assert.deepEqual(result, { ok: false, reason: 'changed' });
  assert.equal(f.first.get(f.id).status, 'cancelled');
  assert.deepEqual(f.jobs().map(row => row.state), ['cancelled']);
});

test('same clock and version do not hide a concurrent rejected completion claim', t => {
  const f = fixture(t);
  f.beforeLock(() => {
    const result = f.second.complete(f.id, { evidence: { source: 'model_claim' } });
    assert.equal(result.reason, 'evidence_required');
    assert.equal(result.commitment.schedule_version, f.original.schedule_version);
    assert.equal(result.commitment.updated_at, f.original.updated_at);
  });
  const result = f.first.reschedule(f.id, { next_check_at: moved });
  assert.equal(f.first.get(f.id).completion_claims_rejected, 1);
  assert.deepEqual(result, { ok: false, reason: 'changed' });
});

test('reschedule detects a conflicting reminder inserted before the lock', t => {
  const f = fixture(t);
  let winner;
  f.beforeLock(() => { winner = f.other(moved); });
  const result = f.first.reschedule(f.id, { next_check_at: moved });
  assert.deepEqual(result, { ok: false, reason: 'duplicate', commitment: winner });
  assert.deepEqual(f.first.get(f.id), f.original);
  assert.equal(f.first.list().filter(row => row.next_check_at === moved).length, 1);
});

for (const action of ['reschedule', 'pause']) {
  test(action + ' rechecks an outbox claim under the same lock', t => {
    const f = fixture(t);
    const payload = f.second._notification(f.original);
    const row = f.second.outbox.enqueue({
      key: f.original.target_session, kind: 'commitment', payload, dedupeKey: payload.dedupe_key,
    });
    f.beforeLock(() => {
      assert.equal(f.second.db.run(
        "UPDATE outbox SET state='sending',attempts=1,locked_until=? WHERE id=? AND state='pending'",
        now() + 30000, row.id
      ).changes, 1);
    });
    const result = f.first[action](f.id, { next_check_at: moved });
    assert.deepEqual(result, { ok: false, reason: 'delivery_in_progress' });
    assert.deepEqual(f.first.get(f.id), f.original);
    assert.equal(f.first.cancel(f.id).ok, true);
    assert.equal(f.second.outbox.findByDedupe(payload.dedupe_key).state, 'sending');
  });
}

test('an unrelated insert still permits a move and retirement of its unclaimed old envelope', t => {
  const f = fixture(t);
  const payload = f.first._notification(f.original);
  f.first.outbox.enqueue({
    key: f.original.target_session, kind: 'commitment', payload, dedupeKey: payload.dedupe_key,
  });
  f.beforeLock(() => f.other(moved + 60000));
  const result = f.first.reschedule(f.id, { next_check_at: moved });
  assert.equal(result.ok, true);
  assert.equal(f.second.list().length, 2);
  assert.equal(f.second.get(f.id).next_check_at, moved);
  assert.equal(f.second.outbox.findByDedupe(payload.dedupe_key).state, 'cancelled');
  assert.deepEqual(f.jobs().map(row => row.state), ['pending', 'cancelled']);
});
