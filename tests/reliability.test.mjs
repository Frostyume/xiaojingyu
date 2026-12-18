import { createPrivateRoute } from '../runtime/kernel/transport.js';
// Offline integration regressions. No project entry point, external requests or real state.
import test from 'node:test';
import { mergePrivateTurns } from '../runtime/kernel/session-map.js';
import { workspaceIdFromCreate, sessionIdFromCreate } from '../channels/dsh/client.js';
import { SnowLumaTimeoutError, SnowLumaConnectionError, SnowLumaAbortError, SnowLumaApiError, SnowLumaParseError } from '@snowluma/sdk';
import { isQuietNow, quietEndAt } from '../services/persona/quiet-hours.js';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTokenLedger, usageOfEvent } from '../services/social/token-ledger.js';
import { openDatabase, pruneDatabase } from '../runtime/kernel/db.js';
import { dueReminders } from '../services/social/reminders.js';
import { guardDelegationDelivery, memoryQuestionInput, memoryDraftInput, memoryAccessCommand, preferenceJournalInput } from '../runtime/kernel/owner-commitments.js';
import { lifeNoticeGate } from '../runtime/kernel/life-notice-pause.js';
import { projectPaperNotice } from '../runtime/kernel/project-paper-policy.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Inbox, inboundDedupeKey, inboundMessageRefs } from '../runtime/kernel/inbox.js';

import { BudgetStore } from '../runtime/kernel/budget.js';
import * as prices from '../services/social/model-prices.js';
import { isCredentialName, isBridgeSnapshotName } from '../runtime/kernel/state-acl.mjs';
import { recordModuleSend, recordModuleFailure, resetShareFailures } from '../runtime/share/share-state.js';
import { parseShareOutput, validateShareOutput } from '../runtime/share/share-modules.js';
import { pickSceneSticker, loadSceneStickers } from '../services/media/scene-stickers.js';

const key = 'private:1';
const noop = () => {};
const bridge = readFileSync(new URL('../app/whale.js', import.meta.url), 'utf8').replaceAll('\r', '');
function section(start, end, source = bridge) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
function dbFor(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  return db;
}
test('SDK and socket errors after dispatch keep a single uncertain row across drain and restart', async t => {
  const failures = [
    new SnowLumaTimeoutError('timed out', 100),
    new SnowLumaConnectionError('SnowLuma WebSocket closed'),
    new SnowLumaConnectionError('SnowLuma WebSocket client closed'),
    new SnowLumaAbortError(),
    new SnowLumaParseError('SnowLuma WebSocket response is invalid'),
    new SnowLumaApiError({ status: 'failed', retcode: 1 }),
    Object.assign(new Error('disconnected'), { code: 'UND_ERR_SOCKET' }),
    new TypeError('fetch failed', { cause: Object.assign(new Error('body timeout'), { code: 'UND_ERR_BODY_TIMEOUT' }) }),
    new TypeError('fetch failed', { cause: Object.assign(new Error('broken pipe'), { code: 'EPIPE' }) })
  ];
  for (const error of failures) {
    const db = dbFor(t);
    let at = Date.now(), calls = 0;
    const options = { db, now: () => at, deliver: async () => {
      if (++calls === 1) throw error;
      return { message_id: 17 };
    } };
    const out = new Outbox(options);
    const msg = { key, payload: { text: 'pending receipt' }, dedupeKey: 'uncertain' };
    const result = await out.sendNow(msg);
    at += 600000;
    const next = new Outbox(options);
    next.recover();
    await next.drain();
    assert.equal(calls, 1, error.name);
    assert.equal(result.state, 'uncertain');
    assert.equal((await next.sendNow(msg)).state, 'uncertain');
    assert.equal(next.findByDedupe('uncertain').attempts, 1);
  }
});

test('SDK pre-connect errors and explicit gateway failures still retry normally', async t => {
  for (const error of [
    new SnowLumaConnectionError('SnowLuma WebSocket closed before opening'),
    new SnowLumaConnectionError('SnowLuma WebSocket is not open'),
    new SnowLumaApiError({ status: 'failed', retcode: 1200 }),
    new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })
  ]) {
    let at = Date.now(), calls = 0;
    const out = new Outbox({ db: dbFor(t), now: () => at, deliver: async () => {
      if (++calls === 1) throw error;
      return { message_id: 12 };
    } });
    const result = await out.sendNow({ key, dedupeKey: 'retry', payload: { text: 'hello' } });
    assert.equal(result.state, 'pending');
    at += 600000;
    await out.drain();
    assert.equal(out.findByDedupe('retry').state, 'sent');
    assert.equal(calls, 2);
  }
});

test('T07 lost acknowledgement is uncertain even when HTTP times out first', async t => {
  const db = dbFor(t);
  let time = Date.now(), calls = 0;
  const out = new Outbox({ db, now: () => time, deliver: async () => {
    calls++;
    throw new DOMException('simulated', 'TimeoutError');
  } });
  const msg = { key, dedupeKey: 'once', payload: { text: 'demo' } };
  const result = await out.sendNow(msg);
  time += 6000;
  await out.drain();
  assert.equal(calls, 1);
  assert.equal(result.state, 'uncertain');
  assert.equal((await out.sendNow(msg)).queued, false);
});

test('T06 permanent failures never become queued on duplicate submission', async t => {
  const out = new Outbox({ db: dbFor(t), deliver: async () => {
    throw Object.assign(new Error('invalid'), { permanent: true });
  } });
  const msg = { key, dedupeKey: 'fail', payload: { text: 'demo' } };
  assert.equal((await out.sendNow(msg)).state, 'dead');
  assert.equal((await out.sendNow(msg)).queued, false);
});

test('receipt conflict: old queue states cannot resubmit a positive acknowledgement', async t => {
  for (const state of ['pending', 'dead', 'failed', 'uncertain']) {
    const db = dbFor(t);
    let sends = 0;
    const box = new Outbox({ db, deliver: async () => ({ message_id: ++sends }) });
    const entry = await box.sendNow({ key, dedupeKey: 'old-attempt', payload: { text: 'fixture' } });
    assert.equal(entry.ok, true);
    db.run('UPDATE outbox SET state=? WHERE id=?', state, entry.id);
    const previous = box.get(entry.id);
    const restart = new Outbox({ db, deliver: async () => ({ message_id: ++sends }) });
    restart.recover();
    await restart.drain();
    assert.equal(sends, 1, state);
    assert.equal(restart.retry(entry.id), false, state);
    assert.equal(restart.get(entry.id).sentAt, previous.sentAt);
    assert.deepEqual(restart.get(entry.id).result, previous.result);
    assert.equal(restart.stats().conflictingReceipts, 1);
    pruneDatabase(db, { now: Date.now() + 40 * 86400000 });
    assert.ok(restart.get(entry.id));
    assert.ok(restart.discard(entry.id));
    assert.equal(restart.get(entry.id).state, 'cancelled');
    assert.equal(restart.stats().conflictingReceipts, 0);
  }
});

test('receipt conflict: one bad pending row never blocks a clean neighbour or escapes as a retry', async t => {
  const db = dbFor(t), sends = [];
  const box = new Outbox({ db, deliver: async part => { sends.push(part.text); return { message_id: 321 }; } });
  const edits = [
    ['sent_at', 100], ['result_json', '{"message_id":321}'], ['result_json', 'broken'],
    ['result_json', '{"pendingAttempt":"invalid"}'], ['locked_until', 200]
  ];
  const blocked = edits.map(([field, value], i) => {
    const { id } = box.enqueue({ key, dedupeKey: 'blocked-' + i, payload: { text: 'fixture' } });
    db.run('UPDATE outbox SET ' + field + '=? WHERE id=?', value, id);
    return id;
  });
  const clean = box.enqueue({ key, dedupeKey: 'clean', payload: { text: 'valid' } });
  await box.drain();
  assert.deepEqual(sends, ['valid']);
  assert.equal(box.get(clean.id).state, 'sent');
  for (const id of blocked) {
    assert.equal(box.get(id).state, 'uncertain');
    assert.equal(box.retry(id), false);
  }
  assert.equal(box.stats().conflictingReceipts, edits.length);
});

test('receipt conflict: evidence on a later segment prevents a partial dispatch and survives retention', async t => {
  const db = dbFor(t);
  let sends = 0;
  const box = new Outbox({ db, deliver: async () => ({ message_id: ++sends }) });
  const batch = 'fixture-late';
  box.prepareBatch({ key, dedupeKey: batch, parts: [{ text: 'one' }, { text: 'two' }] }).close();
  db.run("UPDATE outbox SET state='dead', sent_at=123 WHERE dedupe_key=?", batch + '#1');
  await box.drain();
  assert.equal(sends, 0);
  const first = box.findByDedupe(batch + '#0');
  assert.equal(first.state, 'uncertain');
  assert.equal(box.retry(first.id), false);
  assert.equal(box.discard(first.id), true);
  pruneDatabase(db, { now: Date.now() + 40 * 86400000 });
  assert.equal(box.get(first.id).state, 'cancelled');
  assert.equal(box.stats().conflictingReceipts, 1);
});

test('receipt conflict: a pending attempt is not a terminal receipt and cannot release a later segment', async t => {
  const db = dbFor(t);
  let calls = 0;
  const box = new Outbox({ db, deliver: async () => ({ message_id: ++calls }) });
  const parts = [{text:'one'}, {text:'two'}];
  const batch = 'fixture-pair';
  box.prepareBatch({ key, dedupeKey: batch, parts }).close();
  const marker = JSON.stringify({ pendingAttempt: crypto.randomUUID() });
  db.run("UPDATE outbox SET state='sent', result_json=? WHERE dedupe_key=?", marker, batch + '#0');
  const again = box.prepareBatch({ key, dedupeKey: batch, parts });
  try { assert.equal((await again.send(0)).ok, false); } finally { again.close(); }
  await box.drain();
  assert.equal(calls, 0);
  assert.equal(box.stats().conflictingReceipts, 1);
  assert.equal(box.findByDedupe(batch + '#1').state, 'pending');
});

function pausedAttempt(t) {
  const db = dbFor(t);
  let time = 200000, finish, started;
  const pending = new Promise(resolve => { started = resolve; });
  const notices = [];
  const first = new Outbox({ db, now: () => time, sendTimeoutMs: 30000,
    onTerminal: (_, state) => notices.push(state),
    deliver: () => new Promise((resolve, reject) => { finish = { resolve, reject }; started(); }) });
  const second = new Outbox({ db, now: () => time, deliver: async () => ({ message_id: 82 }) });
  const send = first.sendNow({ key, dedupeKey: 'old-attempt', payload: { text: 'sample' } });
  const expire = async () => {
    await pending;
    const row = second.findByDedupe('old-attempt');
    time += first.sendTimeoutMs + 1;
    assert.equal(second.recover().uncertain, 1);
    time = 200000; // Even an identical deadline, timestamp and attempt count are not ownership.
    return { row, finish };
  };
  return { db, send, notices, second, expire };
}

for (const [outcome, complete] of [
  ['success', f => f.resolve({ message_id: 81 })],
  ['ambiguous', f => f.reject(Object.assign(new Error('unknown'), { code: 'ECONNRESET' }))],
  ['rejected', f => f.reject(Object.assign(new Error('denied'), { permanent: true }))],
  ['deferred', f => f.reject(Object.assign(new Error('deferred'), { holdMs: 1000 }))],
  ['retryable', f => f.reject(new Error('offline'))]
]) {
  test('outbound lease: late ' + outcome + ' cannot overwrite a reviewed stop or a new receipt', async t => {
    for (const retry of [false, true]) {
      const f = pausedAttempt(t);
      const { row, finish } = await f.expire();
      if (retry) {
        assert.ok(f.second.retry(row.id));
        assert.equal(await f.second.dispatchRetry(row.id), 'sent');
      } else assert.ok(f.second.discard(row.id));
      const before = f.second.get(row.id);
      complete(finish);
      const answer = await f.send;
      assert.equal(answer.state, 'uncertain');
      assert.equal(answer.ok, false);
      assert.deepEqual(f.second.get(row.id), before);
      assert.deepEqual(f.notices, []);
    }
  });
}

test('outbound lease: a late ACK cannot settle a second active attempt with an identical deadline', async t => {
  const f = pausedAttempt(t);
  const { row, finish } = await f.expire();
  assert.ok(f.second.retry(row.id));
  let release, started;
  const pending = new Promise(resolve => { started = resolve; });
  f.second.deliver = () => new Promise(resolve => { release = resolve; started(); });
  const secondSend = f.second.dispatchRetry(row.id);
  await pending;
  const active = f.second.get(row.id);
  assert.equal(active.lockedUntil, row.lockedUntil);
  assert.equal(active.attempts, row.attempts);
  finish.resolve({ message_id: 81 });
  const firstResult = await f.send;
  const during = f.second.get(row.id);
  release({ message_id: 82 });
  const secondResult = await secondSend;
  assert.equal(firstResult.state, 'uncertain');
  assert.deepEqual(during, active);
  assert.equal(secondResult, 'sent');
  assert.deepEqual(f.second.get(row.id).result, { message_id: 82 });
  assert.deepEqual(f.notices, []);
});

test('outbound lease: losing a claim cannot dispatch or erase the original pending message', async t => {
  for (const fault of ['DELETE FROM outbox WHERE id=NEW.id', "UPDATE outbox SET payload_json='{}' WHERE id=NEW.id"]) {
    const db = dbFor(t);
    let sends = 0;
    const box = new Outbox({ db, deliver: async () => ({ message_id: ++sends }) });
    db.exec("CREATE TEMP TRIGGER lose_claim AFTER UPDATE OF state ON outbox WHEN NEW.state='sending' BEGIN " + fault + "; END");
    const result = await box.sendNow({ key, dedupeKey: 'missing-attempt', payload: { text: 'fixture' } });
    assert.equal(sends, 0);
    assert.equal(result.ok, false);
    assert.equal(box.get(result.id).state, 'pending');
    assert.equal(box.get(result.id).payload.text, 'fixture');
    db.exec('DROP TRIGGER lose_claim');
    await box.drain();
    assert.equal(box.get(result.id).state, 'sent');
    assert.equal(sends, 1);
  }
});

test('outbound lease: a reverted ACK cannot become a successful response or repeat transport', async t => {
  const db = dbFor(t);
  let sends = 0;
  const notices = [];
  const box = new Outbox({ db, deliver: async () => ({ message_id: ++sends }), onTerminal: (_, state) => notices.push(state) });
  db.exec("CREATE TEMP TRIGGER lose_ack AFTER UPDATE OF state ON outbox WHEN NEW.state='sent' " +
    "BEGIN UPDATE outbox SET state='pending' WHERE id=NEW.id; END");
  const answer = await box.sendNow({ key, dedupeKey: 'lost-ack', payload: { text: 'sample' } });
  db.exec('DROP TRIGGER lose_ack');
  await box.drain();
  assert.equal(sends, 1);
  assert.equal(answer.state, 'uncertain');
  assert.equal(box.get(answer.id).state, 'uncertain');
  assert.deepEqual(notices, ['uncertain']);
});

test('outbound lease: an ignored failure write cannot claim a dead letter or strand the lease', async t => {
  const db = dbFor(t);
  let time = 200000, calls = 0;
  const notices = [];
  const box = new Outbox({ db, now: () => time, deliver: async () => {
    calls++;
    throw Object.assign(new Error('rejected'), { permanent: true });
  }, onTerminal: (_, state) => notices.push(state) });
  box.recover();
  db.exec("CREATE TEMP TRIGGER lose_rejection BEFORE UPDATE OF state ON outbox WHEN NEW.state='dead' BEGIN SELECT RAISE(IGNORE); END");
  const answer = await box.sendNow({ key, dedupeKey: 'lost-denial', payload: { text: 'sample' } });
  assert.equal(answer.state, 'uncertain');
  assert.deepEqual(notices, []);
  time += box.sendTimeoutMs + 1;
  await box.drain();
  assert.equal(box.get(answer.id).state, 'uncertain');
  assert.equal(calls, 1);
});

test('outbound lease: an expired send cannot revert to pending during recovery', async t => {
  const db = dbFor(t);
  let calls = 0;
  const box = new Outbox({ db, now: () => 50000, deliver: async () => ({ message_id: ++calls }) });
  const item = box.enqueue({ key, dedupeKey: 'expired', payload: { text: 'sample' } });
  db.run("UPDATE outbox SET state='sending', locked_until=NULL WHERE id=?", item.id);
  db.exec("CREATE TEMP TRIGGER reverse_recovery AFTER UPDATE OF state ON outbox WHEN NEW.state='uncertain' " +
    "BEGIN UPDATE outbox SET state='pending' WHERE id=NEW.id; END");
  assert.throws(() => box.recover());
  assert.equal(box.get(item.id).state, 'sending');
  db.exec('DROP TRIGGER reverse_recovery');
  await box.drain();
  assert.equal(box.get(item.id).state, 'uncertain');
  assert.equal(calls, 0);
});

test('outbound lease: a lost dispatch reservation before the transport microtask prevents any send', async t => {
  const db = dbFor(t);
  let calls = 0;
  const box = new Outbox({ db, now: () => 50000, deliver: async () => ({ message_id: ++calls }) });
  const item = box.enqueue({ key, dedupeKey: 'claim-shift', payload: { text: 'sample' } });
  const running = box._attempt(item.id);
  db.run("UPDATE outbox SET state='cancelled' WHERE id=?", item.id);
  assert.equal(await running, 'uncertain');
  assert.equal(box.get(item.id).state, 'cancelled');
  assert.equal(calls, 0);
});

test('outbound lease: a failed job deletion does not retire evidence needed for manual retry', t => {
  const db = dbFor(t);
  const jobs = new JobQueue({ db });
  const dedupeKey = 'old-life-brief';
  const { id } = jobs.enqueue({ type: 'life.brief', key, payload: { kind: 'morning' }, dedupeKey });
  const batch = Outbox.lifeNoticeBatch('life-brief-morning', dedupeKey);
  assert.ok(Outbox.beginLifeNotice(db, { key, batch, direct: true, text: 'fixture' }).confirm());
  db.run("UPDATE jobs SET state='dead' WHERE id=?", id);
  db.exec('CREATE TEMP TRIGGER keep_dead BEFORE DELETE ON jobs BEGIN SELECT RAISE(IGNORE); END');
  const now = Date.now() + 40 * 86400000;
  assert.equal(pruneDatabase(db, { now }).jobs, 0);
  assert.equal(Outbox.beginLifeNotice(db, { key, batch, direct: true, text: 'fixture' }).state, 'sent');
  db.exec('DROP TRIGGER keep_dead');
  assert.equal(pruneDatabase(db, { now }).jobs, 1);
  assert.equal(db.get("SELECT COUNT(*) n FROM meta WHERE key GLOB 'life-direct:*'").n, 0);
});

test('T12 restart before previous leases expire recovers later without automatic resend', async t => {
  const db = dbFor(t);
  let time = Date.now(), calls = 0, jobs = 0;
  const now = () => time;
  const queue = new JobQueue({ db, now, handlers: { example: async () => { jobs++; } } });
  const out = new Outbox({ db, now, deliver: async () => { calls++; } });
  const entry = out.enqueue({ key });
  db.run("UPDATE outbox SET state='sending', locked_until=? WHERE id=?", time + 30000, entry.id);
  queue.enqueue({ type: 'example' });
  queue._claimDue();
  out.recover();
  queue.recover();
  await queue.runDue();
  assert.equal(jobs, 0);
  time += 660000;
  await out.drain();
  await queue.runDue();
  assert.equal(out.get(entry.id).state, 'uncertain');
  assert.equal(calls, 0);
  assert.equal(jobs, 1);
});

test('T09 cancel while executing cannot be undone by task completion', async t => {
  const db = dbFor(t);
  const jobs = new JobQueue({ db, handlers: { example: async () => { jobs.cancel('cancel'); } } });
  jobs.enqueue({ type: 'example', dedupeKey: 'cancel' });
  await jobs.runDue();
  assert.equal(jobs.findByDedupe('cancel').state, 'cancelled');
});

function failJobSettlement(db) {
  db.exec("CREATE TEMP TRIGGER reject_job_finish BEFORE UPDATE OF state ON jobs " +
    "WHEN OLD.state='running' AND NEW.state<>'running' " +
    "BEGIN SELECT RAISE(ABORT, 'fixture settlement outage'); END");
  return () => db.exec('DROP TRIGGER reject_job_finish');
}

test('job settlement: transient write outage must not strand the row or invoke the handler twice', async t => {
  const db = dbFor(t);
  let at = 200000, calls = 0;
  const q = new JobQueue({ db, now: () => at, jobTimeoutMs: 10000, handlers: { example: () => { calls++; } } });
  q.recover();
  q.enqueue({ type: 'example', dedupeKey: 'once' });
  const release = failJobSettlement(db);
  await assert.rejects(q.runDueOnce(), /settlement outage/);
  assert.equal(q.findByDedupe('once').state, 'running');
  at += 20000;
  release();
  await q.runDue();
  assert.equal(q.findByDedupe('once').state, 'done');
  assert.equal(calls, 1);
  assert.equal(q.findByDedupe('once').attempts, 1);
});

test('job settlement: restarting after a failed finish preserves the outcome and original deadlines', async t => {
  for (const kind of ['success', 'hold', 'failure', 'exhausted', 'unknown']) {
    const db = dbFor(t);
    let at = 500000, calls = 0;
    const opts = { db, now: () => at, jobTimeoutMs: 10000, retryBaseMs: 60000, handlers: {
      example() {
        calls++;
        if (kind === 'hold') return { retryAfterMs: 90000 };
        if (kind === 'failure' || kind === 'exhausted') throw new Error('fixture refusal');
      }
    } };
    const q = new JobQueue(opts);
    q.recover();
    q.enqueue({ type: kind === 'unknown' ? 'missing' : 'example', dedupeKey: 'original',
      maxAttempts: kind === 'exhausted' ? 1 : 3, payload: { text: 'private fixture text' } });
    const release = failJobSettlement(db);
    await assert.rejects(q.runDueOnce(), /settlement outage/);
    assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM meta')), /private fixture text|fixture refusal/);
    release();
    at += 20000;
    const next = new JobQueue(opts);
    next.recover();
    assert.equal(await next.runDueOnce(), 'idle', kind);
    const row = next.findByDedupe('original');
    const retry = kind === 'hold' || kind === 'failure';
    assert.equal(row.state, retry ? 'pending' : kind === 'success' ? 'done' : 'dead', kind);
    assert.equal(row.attempts, kind === 'hold' ? 0 : 1, kind);
    if (retry) assert.equal(row.runAfter, kind === 'failure' ? 560000 : 590000, kind);
    else assert.equal(row.finishedAt, 500000, kind);
    assert.equal(calls, kind === 'unknown' ? 0 : 1, kind);
    // Recovery is idempotent even if the original process later resumes.
    await q.runDue();
    next.recover();
    assert.deepEqual(next.findByDedupe('original'), row);
  }
});

test('job settlement: ownership cannot be reused after cancel and re-claim in the same millisecond', async t => {
  for (const outcome of ['done', 'retry', 'failed']) {
    const db = dbFor(t);
    let release, started;
    const gate = new Promise(resolve => { release = resolve; });
    const running = new Promise(resolve => { started = resolve; });
    const opts = { db, now: () => 800000, jobTimeoutMs: 10000 };
    const first = new JobQueue({ ...opts, handlers: { demo: async () => {
      await gate;
      if (outcome === 'failed') throw new Error('late failure');
      if (outcome === 'retry') return { retryAfterMs: 90000 };
    } } });
    let finish;
    const second = new JobQueue({ ...opts, handlers: { demo: async () => {
      started();
      await new Promise(resolve => { finish = resolve; });
    } } });
    first.enqueue({ type: 'demo', dedupeKey: 'replace' });
    const old = first.runDueOnce();
    assert.equal(second.cancel('replace'), 1);
    second.enqueue({ type: 'demo', dedupeKey: 'replace', payload: { version: 2 } });
    const current = second.runDueOnce();
    await running;
    try {
      release();
      assert.equal(await old, 'cancelled', outcome);
      assert.equal(second.findByDedupe('replace').state, 'running');
    } finally { finish(); }
    assert.equal(await current, 'done');
    assert.equal(second.findByDedupe('replace').payload.version, 2);
  }
});

test('job settlement: recovery cannot reclaim the active handler of this worker, even after expiry', async t => {
  const db = dbFor(t);
  let at = 700000, finish;
  const q = new JobQueue({ db, now: () => at, jobTimeoutMs: 10000, handlers: {
    demo: () => new Promise(resolve => { finish = resolve; })
  } });
  q.enqueue({ type: 'demo', dedupeKey: 'long' });
  const pending = q.runDueOnce();
  try {
    at += 15000;
    assert.equal(q.recover().stale, 0);
    assert.equal(q.findByDedupe('long').state, 'running');
    assert.equal(await q.runDueOnce(), 'busy');
  } finally { finish(); }
  assert.equal(await pending, 'done');
});

test('job settlement: an intervening reschedule cannot release a job before its new deadline', async t => {
  const db = dbFor(t);
  let at = 900000, calls = 0;
  const q = new JobQueue({ db, now: () => at, handlers: { demo: () => { calls++; } } });
  q.recover();
  const input = { type: 'demo', dedupeKey: 'later' };
  q.enqueue(input);
  const get = db.get.bind(db);
  let intercepted = false;
  db.get = (sql, ...args) => {
    const row = get(sql, ...args);
    if (!intercepted && /^SELECT .*FROM jobs WHERE state = 'pending' AND run_after <=/.test(sql)) {
      intercepted = true;
      q.enqueue({ ...input, runAfter: at + 60000 });
    }
    return row;
  };
  assert.equal(await q.runDueOnce(), 'idle');
  assert.ok(intercepted);
  assert.equal(calls, 0);
  assert.equal(q.findByDedupe('later').state, 'pending');
  at += 60000;
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(calls, 1);
});

test('job settlement: an actual SQLite close and reopen repairs the job before lease expiry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-job-receipt-'));
  const file = join(dir, 'fixture.db');
  let db = openDatabase({ file });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let delivered = 0;
  const opts = { now: () => 900000, handlers: { notify: async () => { delivered++; } } };
  const before = new JobQueue({ ...opts, db });
  before.enqueue({ type: 'notify', dedupeKey: 'on-disk' });
  failJobSettlement(db);
  await assert.rejects(before.runDueOnce(), /settlement outage/);
  assert.equal(before.stats().pendingSettlements, 1);
  db.close();
  db = openDatabase({ file });
  const after = new JobQueue({ ...opts, db });
  assert.equal(after.stats().pendingSettlements, 1);
  after.recover();
  assert.equal(after.findByDedupe('on-disk').state, 'done');
  assert.equal(after.stats().pendingSettlements, 0);
  assert.equal(await after.runDueOnce(), 'idle');
  assert.equal(delivered, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'job-claim:*'").n, 0);
});

test('job settlement: failed local and journal writes retain a result in the same process', async t => {
  const db = dbFor(t);
  let calls = 0, at = 123000;
  const q = new JobQueue({ db, now: () => at, handlers: { run: () => { calls++; } } });
  q.enqueue({ type: 'run', dedupeKey: 'lost' });
  const release = failJobSettlement(db);
  db.exec("CREATE TEMP TRIGGER reject_journal BEFORE UPDATE OF value ON meta " +
    "BEGIN SELECT RAISE(ABORT, 'fixture second outage'); END");
  await assert.rejects(q.runDueOnce(), /settlement outage/);
  assert.equal(q.stats().pendingSettlements, 1);
  at += 86400000;
  await assert.rejects(q.runDueOnce(), /settlement outage/);
  db.exec('DROP TRIGGER reject_journal');
  release();
  await q.runDue();
  assert.equal(q.stats().pendingSettlements, 0);
  assert.equal(q.findByDedupe('lost').state, 'done');
  assert.equal(calls, 1);
});

test('job settlement: a stuck receipt does not block an unrelated task or override a cancellation', async t => {
  const db = dbFor(t);
  let at = 550000;
  const seen = [];
  const q = new JobQueue({ db, now: () => at, handlers: { run: job => { seen.push(job.payload.version); } } });
  const input = { type: 'run', dedupeKey: 'bad', payload: { version: 1 } };
  q.enqueue(input);
  db.exec("CREATE TEMP TRIGGER single_outage BEFORE UPDATE ON jobs WHEN OLD.dedupe_key='bad' AND OLD.state='running' " +
    "AND NEW.state='done' BEGIN SELECT RAISE(ABORT, 'one row'); END");
  await assert.rejects(q.runDueOnce(), /one row/);
  q.enqueue({ type: 'run', dedupeKey: 'ok', payload: { version: 2 } });
  at += 86400000;
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(q.findByDedupe('bad').state, 'running');
  assert.equal(q.stats().pendingSettlements, 1);
  assert.equal(q.cancel('bad'), 1);
  db.exec('DROP TRIGGER single_outage');
  q.recover();
  assert.equal(q.stats().pendingSettlements, 0);
  assert.equal(q.findByDedupe('bad').state, 'cancelled');
  q.enqueue({ ...input, payload: { version: 3 } });
  await q.runDue();
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'job-claim:*'").n, 0);
});

for (const fault of ['damaged-live', 'bad-journal-token', 'changed-deadline']) {
  test('recovery preflight: ' + fault + ' cannot requeue the handler when its lease expires', async t => {
    const db = dbFor(t);
    let calls = 0, now = 100;
    const opts = { db, now: () => now, handlers: { notify: () => { calls++; } } };
    const old = new JobQueue(opts);
    old.enqueue({ type: 'notify', dedupeKey: 'job-test' });
    const { job } = old._claimDue();
    const broken = fault === 'damaged-live' ? 'live:truncated' : JSON.stringify({
      id: job.id, lockedUntil: job.lockedUntil + (fault === 'changed-deadline' ? 1 : 0),
      attempts: job.attempts, at: now, runAfter: now + 1000, state: 'pending',
      token: fault === 'bad-journal-token' ? 'live:' : 'live:' + crypto.randomUUID()
    });
    db.run('UPDATE meta SET value=? WHERE key=?', broken, 'job-claim:' + job.id);
    const next = new JobQueue(opts);
    const before = next.stats();
    now = job.lockedUntil + 1;
    next.recover();
    await next.runDueOnce();
    assert.equal(calls, 0);
    assert.equal(next.findByDedupe('job-test').state, 'dead');
    assert.equal(before.invalidSettlements, 1);
    assert.equal(before.pendingSettlements, 0);
    assert.equal(next.stats().invalidSettlements, 0);
  });
}

test('recovery preflight: a blocked stop cannot requeue a damaged claim after lease expiry', async t => {
  const db = dbFor(t);
  let calls = 0, now = 20;
  const q = new JobQueue({ db, now: () => now, handlers: { notify: () => { calls++; } } });
  q.enqueue({ type: 'notify', dedupeKey: 'held' });
  const { job } = q._claimDue();
  db.run('UPDATE meta SET value=? WHERE key=?', 'live:truncated', 'job-claim:' + job.id);
  db.exec("CREATE TEMP TRIGGER reject_stop BEFORE UPDATE OF state ON jobs WHEN NEW.state='dead' " +
    "BEGIN SELECT RAISE(ABORT,'fixture'); END");
  now = job.lockedUntil + 1;
  assert.equal(q.recover().stale, 0);
  assert.equal(await q.runDueOnce(), 'idle');
  assert.equal(q.stats().invalidSettlements, 1);
  assert.equal(q.findByDedupe('held').state, 'running');
  db.exec('DROP TRIGGER reject_stop');
  q.recover();
  assert.equal(q.findByDedupe('held').state, 'dead');
  assert.equal(calls, 0);
});

test('recovery preflight: only intact live claims and legacy unmarked jobs can expire normally', async t => {
  const db = dbFor(t);
  let calls = 0, now = 20;
  const q = new JobQueue({ db, now: () => now, handlers: { notify: () => { calls++; } } });
  for (const key of ['old', 'current', 'extended', 'binary']) {
    q.enqueue({ type: 'notify', dedupeKey: key });
    const { job, token } = q._claimDue();
    if (key === 'old') db.run('DELETE FROM meta WHERE key=?', 'job-claim:' + job.id);
    if (key === 'extended' || key === 'binary') db.run('UPDATE meta SET value=? WHERE key=?',
      key === 'binary' ? Buffer.from(token) : token + '\0extra', 'job-claim:' + job.id);
  }
  const before = q.stats();
  assert.equal(before.invalidSettlements, 2);
  assert.equal(before.unconfirmedRunning, 4);
  now += q.jobTimeoutMs + 1;
  assert.equal(q.recover().stale, 2);
  await q.runDue();
  assert.equal(calls, 2);
  for (const key of ['extended', 'binary']) assert.equal(q.findByDedupe(key).state, 'dead');
});

test('recovery preflight: cleanup preserves unresolved results and ages stops only after review', t => {
  const db = dbFor(t);
  let now = 20;
  const q = new JobQueue({ db, now: () => now });
  const { id } = q.enqueue({ type: 'notify', dedupeKey: 'held' });
  q._claimDue();
  db.run('UPDATE meta SET value=? WHERE key=?', '{', 'job-claim:' + id);
  q.recover();
  const later = 45 * 86400000;
  now += later;
  assert.equal(pruneDatabase(db, { now }).jobs, 0);
  assert.equal(q.stats().stoppedSettlements, 1);
  assert.equal(q.acknowledge(id, () => false), false);
  assert.equal(q.acknowledge(id, () => true), true);
  assert.equal(q.stats().stoppedSettlements, 0);
  assert.equal(pruneDatabase(db, { now }).jobs, 0);
  assert.equal(q.findByDedupe('held').state, 'dead');
  assert.equal(pruneDatabase(db, { now: now + later }).jobs, 1);
});

test('recovery preflight: automatic registration cannot revive or overwrite a stopped claim', async t => {
  const db = dbFor(t);
  let calls = 0;
  const q = new JobQueue({ db, handlers: { notify: () => { calls++; } } });
  const input = { type: 'notify', dedupeKey: 'same', payload: { original: true } };
  const { id } = q.enqueue(input);
  q._claimDue();
  db.run('UPDATE meta SET value=? WHERE key=?', '{', 'job-claim:' + id);
  q.recover();
  assert.equal(q.findByDedupe('same').state, 'dead');
  const refresh = q.enqueue({ ...input, payload: {} });
  await q.runDue();
  assert.equal(calls, 0);
  assert.equal(refresh.state, 'dead');
  assert.equal(q.clearDead('notify'), 0);
  assert.deepEqual(q.findByDedupe('same').payload, input.payload);
  assert.equal(q.stats().stoppedSettlements, 1);
  assert.equal(q.retry(id), false);
  const fresh = q.enqueue({ type: 'other', dedupeKey: 'unrelated' });
  await q.runDue();
  assert.equal(q.findByDedupe('unrelated').state, 'dead');
  assert.equal(q.enqueue({ type: 'other', dedupeKey: 'unrelated' }).id, fresh.id);
  assert.equal(q.findByDedupe('unrelated').state, 'pending');
});

test('job settlement: a malformed result stops for review without re-dispatch', async t => {
  const db = dbFor(t);
  let calls = 0;
  const q = new JobQueue({ db, handlers: { run: () => { calls++; } } });
  q.enqueue({ type: 'run', dedupeKey: 'invalid' });
  const release = failJobSettlement(db);
  await assert.rejects(q.runDueOnce(), /settlement outage/);
  release();
  db.run("UPDATE meta SET value='{' WHERE key GLOB 'job-claim:*'");
  q.recover();
  assert.equal(q.findByDedupe('invalid').state, 'dead');
  assert.match(q.findByDedupe('invalid').lastError, /人工核对/);
  assert.equal(await q.runDueOnce(), 'idle');
  assert.equal(calls, 1);
});

test('job settlement: a simultaneous claim cannot be replaced by a stale enqueue or operator retry', async t => {
  const db = dbFor(t);
  const q = new JobQueue({ db });
  const next = new JobQueue({ db });
  const input = { type: 'example', dedupeKey: 'same', payload: { value: 1 } };
  const { id } = q.enqueue(input);
  const get = db.get.bind(db);
  let acquired = false;
  db.get = (sql, ...args) => {
    const row = get(sql, ...args);
    if (!acquired && sql.startsWith('SELECT * FROM jobs WHERE dedupe_key =')) {
      acquired = true;
      next._claimDue();
    }
    return row;
  };
  assert.equal(q.enqueue({ ...input, payload: { value: 2 } }).running, true);
  assert.ok(acquired);
  assert.equal(q.retry(id), false);
  const row = next.findByDedupe('same');
  assert.equal(row.state, 'running');
  assert.equal(row.payload.value, 1);
});

test('job settlement: a confirmed reminder is reconciled locally and never submitted twice', async t => {
  let calls = 0, at = Date.now();
  const h = delivery(t, async () => ({ message_id: ++calls }));
  const db = h.outbox.db;
  const q = new JobQueue({ db, now: () => at, handlers: { 'reminder.due': h.handleReminderJob } });
  q.enqueue({ type: 'reminder.due', dedupeKey: 'reminder:a', key, payload: { reminderId: 'a' } });
  const release = failJobSettlement(db);
  await assert.rejects(q.runDueOnce(), /settlement outage/);
  assert.equal(h.reminder.status, 'sent');
  assert.equal(h.outbox.stats().byState.sent, 1);
  release();
  at += 3600000;
  const next = new JobQueue({ db, now: () => at, handlers: { 'reminder.due': () => assert.fail('replayed') } });
  next.recover();
  assert.equal(await next.runDueOnce(), 'idle');
  assert.equal(next.findByDedupe('reminder:a').state, 'done');
  assert.equal(calls, 1);
});

test('job settlement: a refused claim cannot dispatch and a refused cleanup cannot swallow the result', async t => {
  const db = dbFor(t);
  let calls = 0;
  const q = new JobQueue({ db, handlers: { run: () => { calls++; } } });
  q.enqueue({ type: 'run', dedupeKey: 'refused' });
  db.exec("CREATE TEMP TRIGGER ignore_claim BEFORE INSERT ON meta WHEN NEW.key GLOB 'job-claim:*' " +
    "BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(q.runDueOnce(), /领取记录/);
  assert.equal(calls, 0);
  assert.equal(q.findByDedupe('refused').attempts, 0);
  assert.equal(q.findByDedupe('refused').state, 'pending');
  db.exec('DROP TRIGGER ignore_claim');
  db.exec("CREATE TEMP TRIGGER ignore_cleanup BEFORE DELETE ON meta WHEN OLD.key GLOB 'job-claim:*' " +
    "BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(q.runDueOnce(), /清理任务领取记录/);
  assert.equal(calls, 1);
  assert.equal(q.stats().pendingSettlements, 1);
  db.exec('DROP TRIGGER ignore_cleanup');
  await q.runDue();
  assert.equal(q.stats().pendingSettlements, 0);
  assert.equal(calls, 1);
  assert.equal(q.findByDedupe('refused').state, 'done');
});

// This isolated worker runs the bridge's real admission check with an empty
// in-memory blocklist. The full route suite covers owner and blocklist changes.
function inboundWorkerSource() {
  return section('function inboundSenderBlocked(', '\n  }') + '\n  }\n'
    + 'const exitSavers = []; const inboundWriteBacklog = new Map();\n'
    + section('function conflictingOwnerRoute(', 'function recordInbound(')
    + section('function recordInbound(', 'bot.onPrivateMessage(');
}
const inboundDependencies = {
  privateRoute: createPrivateRoute(undefined, () => '1'),
  activeSessionId: () => undefined, // These workers start with an empty session map.
  holdsExitLock: () => true, inboundMessageRefs, memoryQuestionInput, memoryDraftInput, memoryAccessCommand, preferenceJournalInput,
  blacklistCfg: () => ({ enabled: true }),
  blacklistStore: { isBlocked: () => false }
};

test('T10/T11 startup replay and live delivery share a single owner and drain all pages', async t => {
  const inbox = new Inbox({ db: dbFor(t) });
  const calls = [];
  let release;
  const block = new Promise(r => { release = r; });
  const cfg = { inboxReplayMaxAgeMs: 120000 };
  const state = { conversations: new Map() };
  const env = { ...inboundDependencies, inbox, cfg, STORAGE: cfg, storageCfg: () => cfg, inboundModeReady: true,
    crypto, state: { sessions: {} }, sessionPolicy: () => 'fixture', isSessionAllowedInCurrentMode: () => true, log: noop, socialV2: state,
    simulation: state, convKey: () => key, inboundDedupeKey,
    handleIncoming: async (_kind, _id, event) => {
      calls.push(event.message_id);
      if (calls.length === 1) await block;
    } };
  const body = inboundWorkerSource();
  const api = new Function(...Object.keys(env), body + '\nreturn {processInbound,replayInbox,recordInbound}')( ...Object.values(env));
  const event = { message_id: 1 };
  const first = api.processInbound('private', 1, event, api.recordInbound('private', 1, event));
  for (let id = 2; id <= 101; id++) api.recordInbound('private', 1, { message_id: id });
  await api.replayInbox();
  release();
  await first;
  assert.equal(calls.filter(x => x === 1).length, 1);
  assert.equal(new Set(calls).size, 101);
  assert.equal(inbox.stats().unprocessed, 0);
});

function unit(name, source = bridge) {
  const start = source.match(new RegExp('^  (?:async )?function ' + name + '\\(', 'm'))?.index;
  assert.ok(start != null, name);
  const end = source.indexOf('\n  }', start);
  assert.ok(end > start);
  return source.slice(start, end + 4);
}
const priv = bridge.includes('function sendMessagesV2(');
function delivery(t, sendText, connected = true, save = () => true) {
  const db = dbFor(t);
  const reminder = { id: 'a', status: 'pending', dueAt: Date.now(), key, text: 'test', attempts: 0 };
  const state = { unread: [{ seq: 1, ref: 'demo' }, { seq: 2, ref: 'later' }], lastUnreadSeq: 2, modelSeenSeqs: new Set([1]) };
  const snowlumaHealth = { connected };
  const cfg = {};
  const store = { reminders: [reminder] };
  const sessions = { [key]: 'active' };
  const env = {
    privateRoute: inboundDependencies.privateRoute,
    guardDelegationDelivery, ownerCommitments: null, projectPaperNotice, lifeNoticeGate,
    crypto, cfg, Outbox, db, replyCheckpoints: null, innerLife: null, storageCfg: () => cfg, STORAGE: cfg, snowlumaHealth, inboundModeReady: true, transport: { sendText },
    modeAllowed: () => true, currentMode: priv ? 'reserved2' : 'simulation',
    reminderStore: store, reminderStoreWritable: true, dueReminders,
    reminderAllowed: target => target !== cfg.block,
    bot: { sendPrivateMessage: (id, text) => sendText({ text }), sendGroupMessage: (id, text) => sendText({ text }) },
    escapeCqText: value => value, text: value => value, withTimeout: promise => promise, SEND_TIMEOUT_MS: 100,
    log: noop, saveRemindersSafe: () => cfg.save?.() ?? true, appendActivity: noop, remindersEnabled: () => cfg.enabled !== false,
    reminderDisabledReason: () => 'fixture',
    reminderLimits: () => ({ overdueGraceMs: 60000 }), reminderQuietDeferMs: () => 0,
    reminderDeadline: (item, ms) => item.dueAt + ms, isSessionAllowedInCurrentMode: () => true,
    shouldBlockSilentReply: () => false, KNOWN_AGENT_TOKENS: new Set(),
    shouldAuditKey: () => false, redactKnownTokensOnly: x => x, splitForQQ: msg => cfg.split || [msg],
    conversationWritable: true, socialV2: { conversations: new Map([[key, state]]) }, simulation: { conversations: new Map([[key, state]]) },
    state: { sessions }, sessionPolicy: () => cfg.policy || 'fixture', sleep: noop, lastSendFailed: new Map(),
    stripTrailingPeriodV2: x => x, stripTrailingPeriod: x => x,
    saveSocialV2State: save, saveSimulationState: save, getSimulationState: () => state, getSocialV2State: () => state
  };
  const send = priv ? 'sendMessagesV2' : 'sendMessages';
  const names = ['ownsMapping', 'activeSessionId', 'trackOutbound', 'requireMessageReceipt', 'processDueReminders', 'captureSendGuard', 'sendToQQ', 'handleReminderJob', 'auditAndSend', 'checkReminderDelivery', 'reminderIdOf',
    'replyDigest', 'commitReadUpdate', 'toolReadProof', 'resumeToolRead', 'releaseTextSlots', 'restoreReplyText', 'resumeForegroundHistory', 'reconcileDelayedReply', send, ...(priv ? ['readThroughSeqV2','acknowledgeMessagesV2','noteModelMessagesV2']
      : ['computeReadThroughSeq','acknowledgeMessages','noteModelMessages'])];
  const api = new Function(...Object.keys(env), 'let outbox, pendingOutbound = new Map(), reminderSweepActive = false, sendChain = Promise.resolve();\n' +
    [...names, 'authorizeShare'].map(n => unit(n)).join('\n') + '\n' +
    section('    const permanent = (error)', '    // Defer draining') +
    '\nreturn {outbox, disableOutbox: () => { outbox = null; }, processDueReminders, setMode: value => { currentMode = value; }, handleReminderJob, send: ' + send + '}')(...Object.values(env));
  return { ...api, reminder, snowlumaHealth, state, sessions, cfg, store };
}

test('T06/T08 bridge distinguishes failed, uncertain and pending, delayed ack only covers original unread', async t => {
  for (const status of ['dead', 'uncertain', 'pending']) {
    const h = delivery(t, async () => {
      if (status === 'dead') throw Object.assign(new Error('failed'), { permanent: true });
      if (status === 'uncertain') return {};
      return { message_id: 8 };
    }, status !== 'pending');
    await assert.rejects(h.send(key, ['sample'], [], null, null, {
      dedupeKey: 'reply:demo', ack: { through: 1, ref: 'demo' }
    }), err => {
      assert.deepEqual(err.outcomes, [status]);
      assert.equal(err.queuedCount, status === 'pending' ? 1 : 0);
      return true;
    });
    assert.equal(h.state.unread.length, 2);
    h.snowlumaHealth.connected = true;
    await h.outbox.drain();
    assert.equal(h.state.unread.length, status === 'pending' ? 1 : 2);
  }
});

test('T09 disconnected reminder respects cancellation or expiry before delivery', async t => {
  for (const result of ['cancelled', 'expired', 'sent']) {
    let calls = 0;
    const h = delivery(t, async () => ({ message_id: ++calls }), false);
    await h.handleReminderJob({ payload: { reminderId: h.reminder.id } });
    assert.equal(h.outbox.reminderState('a'), 'pending');
    if (result === 'cancelled') {
      h.reminder.status = 'cancelled';
      assert.equal(h.outbox.cancelReminder('a'), false);
    }
    if (result === 'expired') h.reminder.dueAt -= 86400000;
    h.snowlumaHealth.connected = true;
    await h.outbox.drain();
    assert.equal(calls, result === 'sent' ? 1 : 0);
    assert.equal(h.reminder.status, result === 'expired' ? 'failed' : result);
  }
});

test('T09 old text reminder segments stay cancelled without affecting another reminder', async t => {
  const out = new Outbox({ db: dbFor(t), deliver: async () => ({ message_id: 1 }) });
  for (const id of ['a#0','a#1','abc#0']) out.enqueue({ key, dedupeKey: 'reminder:' + id });
  out.cancelReminder('a');
  await out.drain();
  assert.equal(out.reminderState('a'), 'cancelled');
  assert.equal(out.reminderState('abc'), 'sent');
});

const inner = readFileSync(new URL('../services/persona/inner-life.js', import.meta.url), 'utf8').replaceAll('\r', '');
test('T13/T14 rejected and expired inner turns cannot consume subsequent replies', async () => {
  const waiters = new Map(), collectors = new Map(), innerSessions = new Set();
  let id = 1, calls = 0;
  const env = {
    collectors, waiters, innerSessions,
    ensureInnerSession: async () => { innerSessions.add(String(id)); return String(id); },
    invalidateInnerSession: () => { innerSessions.delete(String(id++)); },
    api: { sessions: { prompt: async () => ({ result: { ok: ++calls > 1 } }) } },
    createTurnCollector: () => ({ push: ev => ev.type === 'turn/end'
      ? { text: ev.reply, reason: { kind: 'completed' } } : null })
  };
  const api = new Function(...Object.keys(env),
    section('  let turnChain =', '  function buildBasePrompt(', inner) +
    'return {runTurn,handleEvent}')( ...Object.values(env));
  const finish = (session, reply) => {
    api.handleEvent(session, { type: 'turn/start' });
    api.handleEvent(session, { type: 'turn/end', reply });
  };
  await assert.rejects(api.runTurn('a', 200), /prompt/);
  assert.equal(waiters.size, 0);
  await assert.rejects(api.runTurn('b', 5), /超时/);
  for (let i = 0; i < 100; i++) {
    const answer = api.runTurn('new', 1000);
    await new Promise(resolve => setImmediate(resolve));
    finish('2', 'late');
    finish(String(id), 'current');
    assert.equal(await answer, 'current');
  }
  assert.equal(waiters.size, 0);
  assert.equal(collectors.size, 0);
});

test('T14 early turn/end does not cancel the deadline for a hung prompt', async () => {
  const env = {
    collectors: new Map(), waiters: new Map(), innerSessions: new Set(['s']),
    ensureInnerSession: async () => 's', invalidateInnerSession: noop,
    api: { sessions: { prompt: () => {
      api.handleEvent('s', { type: 'turn/start' });
      return new Promise(() => {});
    } } }, createTurnCollector: () => ({ push: () => ({ text: 'early', reason: { kind: 'completed' } }) })
  };
  const api = new Function(...Object.keys(env),
    section('  let turnChain =', '  function buildBasePrompt(', inner) +
    'return {runTurn,handleEvent}')(...Object.values(env));
  await assert.rejects(api.runTurn('x', 10), /超时/);
  assert.equal(env.waiters.size, 0);
});

function usageHarness(t, budgetStore) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = Object.keys(prices.DEFAULT_PRICE_TABLE.models)[0];
  const env = { ...prices, createTokenLedger, usageOfEvent, budgetStore, priceTable: prices.resolvePriceTable(),
    TOKEN_USAGE_FILE: join(dir, 'usage.jsonl'), reverse: new Map([['s', key]]),
    cfg: { dsh: { model } }, simulation: { conversations: new Map() }, rebuildInFlightCollector: noop,
    log: (...args) => { if (args.some(v => /失败/.test(String(v)))) assert.fail(args.join(' ')); } };
  const open = () => new Function(...Object.keys(env),
    'let tokenLedger = null; const exitSavers = [];\n' + section('  tokenLedger = createTokenLedger({', '  function rebuildInFlightCollector(') +
    'return { recordSessionUsage, recordSessionSnapshot, tokenLedger };')(...Object.values(env));
  return { open, model };
}

function usageEvent(model, time, seq = 1, size = 120, turn = 1) {
  return { type: 'assistant/message', time, seq,
    data: { turn, step: 0, usage: { inputTokens: size, outputTokens: 5, model } } };
}

test('budget recovery: an ignored SQLite insert is recovered from a duplicate snapshot exactly once', t => {
  const db = dbFor(t);
  const budget = new BudgetStore({ db });
  const { open, model } = usageHarness(t, budget);
  const h = open(), time = Date.UTC(2026, 8, 1, 15, 59, 59);
  const event = usageEvent(model, time);
  db.exec('CREATE TEMP TRIGGER refuse_charge BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(IGNORE); END');
  h.recordSessionUsage('s', event);
  assert.equal(h.tokenLedger.summary().totals.totalTokens, 125);
  assert.equal(budget.dayUsage({ at: time, key }).tokens, 0);
  db.exec('DROP TRIGGER refuse_charge');
  for (let i = 0; i < 3; i++) h.recordSessionSnapshot('s', { records: [{ type: 'event', event }] });
  const saved = budget.dayUsage({ at: time, key });
  assert.equal(saved.tokens, 125);
  assert.equal(saved.steps, 1);
  assert.equal(h.tokenLedger.stats().pendingBudget, 0);
  assert.equal(budget.dayUsage({ at: time + 1000, key }).tokens, 0);
  assert.equal(h.tokenLedger.summary().totals.totalTokens, 125);
});

test('budget recovery: only the latest failed charge survives compaction, restart and repeated reconnects', t => {
  const db = dbFor(t);
  const budget = new BudgetStore({ db });
  const { open, model } = usageHarness(t, budget);
  const h = open(), time = Date.now();
  db.exec("CREATE TEMP TRIGGER fail_charge BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(ABORT,'blocked'); END");
  h.recordSessionUsage('s', usageEvent(model, time));
  h.recordSessionUsage('s', usageEvent(model, time + 1, 2, 320));
  h.recordSessionSnapshot('s', { records: [usageEvent(model, undefined, 3, 100, 2)] });
  assert.equal(h.tokenLedger.compact(), true);
  db.exec('DROP TRIGGER fail_charge');
  const newer = open();
  const at = time + 1;
  assert.equal(budget.dayUsage({ key, at }).tokens, 325);
  assert.equal(budget.dayUsage({ key, at }).steps, 1);
  assert.equal(newer.tokenLedger.stats().pendingBudget, 0);
  assert.equal(newer.tokenLedger.summary().totals.totalTokens, 430);
  assert.equal(budget.recent()[0].at, at);
  db.exec('DELETE FROM usage_ledger');
  assert.equal(open().tokenLedger.stats().pendingBudget, 0);
  assert.equal(budget.dayUsage({ key, at }).tokens, 0, 'do not recreate deliberately retired usage');
});

test('budget recovery: a failed replacement cannot silently roll back a newer sample or lose its quote', t => {
  const db = dbFor(t);
  const budget = new BudgetStore({ db });
  const { open, model } = usageHarness(t, budget);
  const h = open(), time = Date.now();
  h.recordSessionUsage('s', usageEvent(model, time));
  db.exec("CREATE TEMP TRIGGER lose_charge AFTER UPDATE ON usage_ledger BEGIN DELETE FROM usage_ledger WHERE id=NEW.id; END");
  h.recordSessionUsage('s', usageEvent(model, time, 2, 1000000));
  assert.equal(budget.dayUsage({ key, at: time }).tokens, 125);
  assert.equal(h.tokenLedger.stats().pendingBudget, 1);
  db.exec('DROP TRIGGER lose_charge');
  const quote = prices.priceUsage(prices.normalizeUsage({inputTokens: 1000000,outputTokens: 5}), { model, at: time });
  h.tokenLedger.retryBudget();
  const saved = budget.dayUsage({key, at: time});
  assert.equal(saved.tokens, 1000005);
  assert.equal(saved.cost, quote.cost.total);
  assert.equal(h.tokenLedger.stats().pendingBudget, 0);
  assert.equal(open().tokenLedger.stats().pendingBudget, 0);
});

function compactLedger(t, maxLines = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-retain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage.jsonl');
  const at = Date.UTC(2026, 5, 1, 6);
  let clock = at;
  const open = (extra = {}) => createTokenLedger({ file, resolveKey: () => key, maxLines, now: () => ++clock, ...extra });
  const event = (seq, n = 5, turn = seq) => usageEvent('fixture', at + seq, seq, n, turn);
  const submit = (ledger, seq, n, turn) => ledger.ingestEvent({ sessionId: 's', event: event(seq, n, turn) });
  const project = (ledger, seq) => ledger.ingestBaseline({ sessionId: 's',
    projection: { asOfSeq: seq, values: { tokenUsage: { inputTokens: 5 * seq, outputTokens: 5 * seq } } }, at });
  const totals = ledger => {
    const summary = ledger.summary().totals;
    const chart = ledger.series({ hours: 1, at: at + 30000 });
    assert.equal(chart.totals.tokens + chart.offChartTokens, summary.totalTokens);
    assert.ok(Math.abs(chart.totals.cost + chart.offChartCost - summary.cost) < 1e-9);
    return summary.totalTokens;
  };
  return { at, file, open, event, submit, project, totals };
}

test('budget recovery: a newer baseline can cover part of an evicted window without resurrecting covered usage', t => {
  const { open, submit, project, totals } = compactLedger(t);
  const ledger = open();
  for (let i = 1; i <= 5; i++) submit(ledger, i);
  assert.equal(totals(ledger), 50);
  project(ledger, 2);
  assert.equal(totals(ledger), 50);
  project(ledger, 3);
  assert.equal(totals(ledger), 50);
  submit(ledger, 6);
  assert.equal(totals(ledger), 60);
  assert.equal(totals(open()), 60);
});

test('budget recovery: an evicted replay and a higher sequence correction use one logical charge', t => {
  const { open, event, submit, totals } = compactLedger(t);
  let ledger = open();
  for (const i of [1, 3, 5, 7]) submit(ledger, i);
  ledger = open();
  const again = () => ledger.ingestSnapshotRecords({ sessionId: 's', records: [1, 3, 5, 7].map(n => event(n)) });
  assert.equal(again(), 0);
  assert.equal(totals(ledger), 40);
  assert.equal(submit(ledger, 2), true, 'an older, never observed step is still admissible');
  assert.equal(totals(ledger), 50);
  assert.equal(submit(ledger, 8, 25, 1), true);
  assert.equal(totals(ledger), 70);
  ledger = open();
  assert.equal(again(), 0);
  assert.equal(totals(ledger), 70);
});

test('budget recovery: a busy journal amortizes rewrites while retaining failed charges through eviction', t => {
  const { open, submit, totals } = compactLedger(t, 40);
  const ledger = open({ onSample: () => false });
  const rewrites = new Set();
  for (let i = 1; i <= 80; i++) {
    submit(ledger, i);
    rewrites.add(ledger.stats().lastCompactedAt);
  }
  rewrites.delete(0);
  assert.ok(rewrites.size <= 12, 'unexpected full rewrites ' + rewrites.size);
  assert.ok(ledger.stats().samples <= 40);
  const seen = new Set();
  const restored = open({ onSample: s => { seen.add(s.turn); return true; } });
  assert.ok(seen.size > 0 && seen.size <= 16);
  assert.equal(restored.stats().pendingBudget, 80 - seen.size);
  for (let i = 0; i < 80 && restored.stats().pendingBudget; i++) {
    const count = seen.size;
    restored.retryBudget();
    assert.ok(seen.size > count && seen.size <= count + 16);
  }
  assert.equal(seen.size, 80);
  assert.equal(restored.stats().pendingBudget, 0);
  assert.equal(totals(open()), 800);
});

test('budget recovery: an older journal cannot replace a different charge at the same millisecond', t => {
  const db = dbFor(t);
  const budget = new BudgetStore({ db });
  const { open, model } = usageHarness(t, budget);
  const h = open(), time = Date.now();
  db.exec('CREATE TEMP TRIGGER miss_charge BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(IGNORE); END');
  h.recordSessionUsage('s', usageEvent(model, time));
  db.exec('DROP TRIGGER miss_charge');
  // A newer database was paired with an older usage file.
  assert.ok(budget.record({ key, sessionId: 's', turn: 1, step: 0, at: time, tokensIn: 660, tokensOut: 5, model }));
  const newer = open();
  newer.tokenLedger.retryBudget();
  assert.equal(budget.dayUsage({ key, at: time }).tokens, 665);
  assert.equal(newer.tokenLedger.stats().pendingBudget, 1);
  assert.equal(newer.tokenLedger.reset(), false);
});

test('budget recovery: bounded replay includes every usage event in the 200-record follow window', t => {
  const { open, event, submit, project, totals } = compactLedger(t, 20);
  const ledger = open();
  for (let i = 1; i <= 250; i++) submit(ledger, i);
  project(ledger, 90);
  assert.equal(ledger.compact(), true);
  const next = open();
  const records = Array.from({ length: 200 }, (_, i) => event(51 + i));
  assert.equal(next.ingestSnapshotRecords({ sessionId: 's', records }), 0);
  assert.equal(totals(next), 2500);
  project(next, 245);
  for (let i = 251; i <= 280; i++) submit(next, i);
  assert.equal(totals(open()), 2800);
});

test('usage price, retries and unique turns use the model price table', t => {
  const budgetStore = new BudgetStore({ db: dbFor(t) });
  const { open, model } = usageHarness(t, budgetStore);
  const h = open();
  const raw = { inputTokens: 1000000, outputTokens: 150, reasoningTokens: 30 };
  const time = Date.now();
  h.recordSessionUsage('s', { type: 'model/selection', data: { model: 'unknown' } });
  for (const step of [1, 1, 2]) {
    h.recordSessionUsage('s', { type: 'assistant/message', seq: step, time, data: { turn: 1, step, usage: { ...raw, model } } });
  }
  const buckets = prices.normalizeUsage(raw);
  const quote = prices.priceUsage(buckets, { model, at: time });
  const day = budgetStore.dayUsage({ key, at: time });
  assert.ok(quote.cost.total > 0);
  assert.equal(day.cost, quote.cost.total * 2);
  assert.equal(day.tokens, prices.totalTokensOf(buckets) * 2);
  assert.equal(day.turns, 1);
  assert.equal(day.steps, 2);
  assert.equal(budgetStore.recent()[0].model, model);
  assert.equal(budgetStore.recent()[0].tier, quote.rates.tier);
});

test('stream updates, retries and reconnect snapshots reconcile without double counting', t => {
  const budget = new BudgetStore({ db: dbFor(t) });
  const { open, model } = usageHarness(t, budget);
  const h = open();
  const time = Date.UTC(2026, 5, 2, 5);
  const message = (seq, n, turn = 1) => ({ seq, time: time + seq, type: 'assistant/message',
    data: { turn, step: 1, usage: { inputTokens: n, outputTokens: 5, model } } });
  const stream = { seq: 1, time, type: 'assistant/attempt',
    data: { turn: 1, step: 1, stream: [{ usage: { inputTokens: 10 } }] } };
  const retry = { seq: 3, time: time + 3, type: 'llm/retry-started', data: { turn: 1, step: 1, retry: 1 } };
  const events = [stream, message(2, 100), retry, message(4, 200)];
  for (const e of events) h.recordSessionUsage('s', e);
  assert.equal(budget.dayUsage({ key, at: time }).tokens, 310);
  const records = [...events, message(5, 300, 2)].map(event => ({ type: 'event', event }));
  for (const app of [h, h, open()]) {
    app.recordSessionSnapshot('s', { records });
    app.recordSessionUsage('s', message(2, 999));
    const day = budget.dayUsage({ key, at: time });
    assert.deepEqual([day.tokens, day.turns, day.steps], [615, 2, 3]);
    const details = app.tokenLedger.conversation(key);
    assert.equal(details.turns.reduce((n, item) => n + prices.totalTokensOf(item.buckets), 0), 615);
  }
  // Reconnect can start after the retry marker once a later turn exists.
  const reopened = open();
  reopened.recordSessionSnapshot('s', { records: records.slice(-2) });
  assert.equal(budget.dayUsage({ key, at: time }).tokens, 615);
  assert.equal(reopened.tokenLedger.conversation(key).turns.reduce((n, item) => n + prices.totalTokensOf(item.buckets), 0), 615);
});

test('budget day ends at Shanghai midnight and missing coordinates are not turn zero', t => {
  const budget = new BudgetStore({ db: dbFor(t) });
  const at = Date.UTC(2026, 5, 2, 15, 59, 59);
  const base = { key, sessionId: 's', at, tokensIn: 10 };
  assert.equal(budget.record(base), false);
  assert.equal(budget.record({ ...base, turn: 0, step: 0 }), true);
  assert.equal(budget.record({ ...base, turn: 1, step: 1, at: at + 1000 }), true);
  assert.equal(budget.dayUsage({ at, key }).tokens, 10);
  assert.equal(budget.dayUsage({ at }).tokens, 10);
  assert.equal(budget.dayUsage({ at: at + 1000, key }).tokens, 10);
  assert.equal(budget.usageSince(at).tokens, 20);
});

test('share: malformed and short samples rejected, sustained failures cool and pause, explicit reset', () => {
  const m = { facets: {}, history: [] };
  const state = { modules: { demo: m } };
  for (let i = 0; i < 30; i++) {
    assert.equal(parseShareOutput('no json ' + i).ok, false);
    const sample = parseShareOutput(JSON.stringify({ text: 'sample ' + i }));
    assert.equal(sample.ok, true);
    const result = validateShareOutput('fun', sample.value, { content: { minChars: 40 } }, {});
    assert.equal(result.error, 'too-short');
    assert.equal(result.min, 40);
  }
  for (let i = 1; i <= 5; i++) {
    recordModuleFailure(state, 'demo', 'fun', i, 'too-short');
    assert.equal(Boolean(m.cooldownUntil), i >= 3);
    assert.equal(Boolean(m.paused), i >= 5);
  }
  resetShareFailures(m);
  assert.equal(m.paused, false);
  recordModuleFailure(state, 'demo', 'fun', 8, 'too-short');
  recordModuleSend(state, 'demo', 'fun', 9, { text: 'approved' });
  assert.equal(m.consecutiveFailures, 0);
});

test('life share: preview and send use frozen manifest file, partial delivery never retries text', async () => {
  const entries = loadSceneStickers('pixel');
  const first = entries[0];
  assert.ok(first);
  assert.equal(pickSceneSticker(first.scene, assert.fail, 'pixel', first.file).file, first.file);
  assert.equal(pickSceneSticker(first.scene, assert.fail, 'pixel', '../outside.png'), null);
  const draft = { text: 'draft', target: 'group:1', sceneFile: first.file, style: 'pixel', scene: first.scene };
  let sends = 0, file;
  const env = { sendToQQ: async () => { sends++; return true; }, log: noop,
    sendSceneSticker: async (_, __, opts) => { file = opts.sceneFile; return false; },
    isSessionAllowedInCurrentMode: () => true };
  const send = new Function(...Object.keys(env),
    section('  async function sendLifeShareDraft(', '\n  }\n', inner) + '\n  } return sendLifeShareDraft;')(...Object.values(env));
  assert.equal((await send(draft, () => false)).status, 'draft-changed');
  assert.equal(sends, 0);
  const result = await send(draft, () => true);
  assert.equal(file, first.file);
  assert.equal(result.partial, true);
  assert.equal(result.status, 'sent');
  assert.equal(sends, 1);
  file = undefined;
  let valid = true;
  const stale = await send({ ...draft, text: 'other draft' }, () => { const prior = valid; valid = false; return prior; });
  assert.equal(stale.status, 'delivery-unconfirmed');
  assert.equal(sends, 2);
  assert.equal(file, undefined);
});

test('config protection includes backups and write temporaries, excludes examples', () => {
  for (const name of ['config.json', 'config.json.bak-dsh-2026', 'config.json.42.abcd.tmp'])
    assert.equal(isCredentialName(name), true);
  for (const name of ['config.example.json', 'config.json.example', 'other.json'])
    assert.equal(isCredentialName(name), false);
});

import { freshInstance, restartMatches, queueFeedback, ownsConsole, checkConsoleReply, receiveStatus } from '../runtime/kernel/supervisor.js';

test('restart requires fresh, local, guarded instance identity and a live request', () => {
  const info = { instance: crypto.randomUUID(), pid: 11, at: 1000, guarded: true };
  assert.ok(freshInstance(info, 11, 1001));
  assert.ok(restartMatches(info, { ...info }, 11, 1002));
  assert.ok(!freshInstance({ ...info, instance: [info.instance] }, 11, 1002));
  assert.ok(!freshInstance({ ...info, instance: '-'.repeat(36) }, 11, 1002));
  assert.ok(!restartMatches(info, { ...info }, 12, 1002));
  assert.ok(!restartMatches(info, { ...info, instance: crypto.randomUUID() }, 11, 1002));
  assert.ok(!restartMatches(info, info, 11, 20000));
  assert.ok(!restartMatches({ ...info, guarded: false }, info, 11, 1002));
  assert.ok(!freshInstance(info, 11, 31000));
  assert.ok(!freshInstance(info, 11, 0));
});

test('controller message separates queue admission, blocked login and event-driven retry', () => {
  assert.match(queueFeedback({}), /尚未确认/);
  assert.match(queueFeedback({ blocked: { outcome: 'login', retryAt: 1 } }), /恢复登录.*新事件/);
  assert.match(queueFeedback({ blocked: { outcome: 'unknown' } }), /人工恢复/);
});

import { SleepConsolidator, nextSleepAt } from '../runtime/persona/cognition/sleep-consolidation.js';
import { ensureExperienceSchema as setupExperiences } from '../runtime/persona/cognition/experience.js';

test('sleep: owner-only review, later expiry reconsidered, rejection final, missing source excluded', async t => {
  const db = dbFor(t);
  setupExperiences(db);
  const at = Date.now();
  const day = 86400000;
  const c = new SleepConsolidator({ db, config: { enabled: true, forgetBelow: 0.5 } });
  db.run("INSERT INTO cognition_experiences(id, occurred_at, topic, summary, strength, created_at, dedupe_key) VALUES ('e1', ?, 'topic', 'test entry', 0.01, ?, 'd1')", at, at);
  assert.equal((await c.run({ now: at })).proposals, 0);
  const owner = { key: 'private:1', owner: '1' };
  assert.equal(c.ownerSummaries(owner).length, 1);
  assert.deepEqual(c.ownerSummaries({ ...owner, key: 'group:1' }), []);
  assert.deepEqual(c.ownerSummaries({ ...owner, key: 'private:2' }), []);
  const result = await c.run({ now: at + 181 * day });
  assert.equal(result.processed, 0);
  assert.equal(result.proposals, 1);
  const proposal = c.listPendingProposals()[0];
  assert.ok(c.decideProposal({ id: proposal.id, decision: 'reject' }).ok);
  assert.equal((await c.run({ now: at + 182 * day })).proposals, 0);
  db.run("DELETE FROM cognition_experiences WHERE id='e1'");
  assert.deepEqual(c.ownerSummaries(owner), []);
});

test('gateway success followed by a database write failure is never replayed', async t => {
  const db = dbFor(t);
  const run = db.run.bind(db);
  let sends = 0;
  db.run = (sql, ...args) => {
    if (sql.includes("SET state = 'sent'")) throw new Error('storage temporarily unavailable');
    return run(sql, ...args);
  };
  const box = new Outbox({ db, deliver: async () => ({ message_id: ++sends }) });
  const payload = { key, dedupeKey: 'same', payload: { text: 'test' } };
  assert.equal((await box.sendNow(payload)).state, 'uncertain');
  assert.equal((await box.sendNow(payload)).state, 'uncertain');
  await box.drain();
  assert.equal(sends, 1);
});

test('replaying an id with a changed batch must not reuse success or send extra parts', async t => {
  let sends = 0;
  const h = delivery(t, async () => ({ message_id: ++sends }));
  const opts = { dedupeKey: 'reply:repeat' };
  assert.deepEqual(await h.send(key, ['first'], [], null, null, opts), { sent: ['first'], fresh: ['first'] });
  assert.deepEqual(await h.send(key, ['first'], [], null, null, opts), { sent: ['first'], fresh: [] });
  await assert.rejects(h.send(key, ['first', 'extra'], [], null, null, opts));
  await assert.rejects(h.send(key, ['changed'], [], null, null, opts));
  assert.equal(sends, 1);
});

test('backup ACL migration filters out unrelated databases', () => {
  const stamp = new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toISOString().replace(/[:.]/g, '-');
  assert.equal(isBridgeSnapshotName('bridge-' + stamp + '.db'), true);
  assert.equal(isBridgeSnapshotName('bridge-daily-' + stamp + '-' + 'a'.repeat(16) + '.db'), true);
  for (const kind of ['daily', 'migration']) {
    const name = 'bridge-' + kind + '-' + 'b'.repeat(16) + '-' + stamp + '-' + 'a'.repeat(16) + '.db';
    assert.equal(isBridgeSnapshotName(name), true);
    const protectedName = name.slice(0, -3) + '-' + 'c'.repeat(32) + '.db';
    assert.equal(isBridgeSnapshotName(protectedName), true);
    assert.equal(isBridgeSnapshotName(protectedName + '-wal'), false);
    assert.equal(isBridgeSnapshotName(protectedName.replace('c'.repeat(32), 'other')), false);
    assert.equal(isBridgeSnapshotName(name.replace('b'.repeat(16), 'other')), false);
  }
  assert.equal(isBridgeSnapshotName('bridge.db'), false);
  assert.equal(isBridgeSnapshotName('another-project.db'), false);
});

test('MCP rejects incomplete success, invalid JSON, timeout and explicit negative replies', async () => {
  const headers = [];
  let response;
  const env = {
    crypto, agentHeaders: x => ({ ...x }), agentApiBase: () => 'http://fixture.invalid',
    fetch: async (_, options) => {
      headers.push(options.headers);
      if (response instanceof Error) throw response;
      return { ok: response?.ok !== false, status: 409, json: async () => response };
    },
    errorText: (text, fallback) => text || fallback
  };
  const mcp = readFileSync(new URL('../mcp/qq-actions.js', import.meta.url), 'utf8').replaceAll('\r', '');
  const api = new Function(...Object.keys(env), section('async function agentApi(', '\n}', mcp)
    + '\n} return agentApi')(...Object.values(env));
  for (response of [null, {}, { ok: true, sent: 0 }, { ok: true, sent: 1, failed: 1 },
    { ok: false, error: 'queued' }, new Error('timeout')]) {
    await assert.rejects(api('/api/fixture/send-message', { method: 'POST' }));
  }
  response = { ok: true, sent: 1, failed: 0 };
  assert.equal((await api('/api/fixture/send-burst')).sent, 1);
  assert.equal(new Set(headers.map(x => x['x-delivery-id'])).size, headers.length);
  await api('/api/fixture/get-messages');
  assert.equal(headers.at(-1)['x-delivery-id'], undefined);
});

test('two-part send requires all receipts and matches the original unread message id', async t => {
  const h = delivery(t, async () => ({ message_id: 9 }), false);
  await assert.rejects(h.send(key, ['a', 'b'], [], null, null, {
    dedupeKey: 'reply:batch', ack: { through: 1, ref: 'demo' }
  }));
  h.snowlumaHealth.connected = true;
  await h.outbox.drainOnce();
  assert.equal(h.state.unread.length, 2);
  h.state.unread[0].ref = 'replacement';
  await h.outbox.drainOnce();
  assert.equal(h.state.unread.length, 2);
});

test('timely valid fun and knowledge outputs remain admissible under the same validators', () => {
  for (let i = 0; i < 30; i++) {
    const text = '模型根据上下文选择下一段文字。比如把图书馆的目录和借阅记录放在一起，就能看出读者正在找什么。';
    for (const template of ['fun', 'knowledge']) {
      const item = { title: '测试' + i, text: i + text.repeat(template === 'fun' ? 1 : 5),
        techName: '模型', terms: [{ name: '模型', plain: '学习到的规律' }, { name: '上下文', plain: '前面的内容' }] };
      const sample = parseShareOutput(JSON.stringify(item));
      assert.equal(sample.ok, true);
      const result = validateShareOutput(template, sample.value, {}, {});
      assert.equal(result.ok, true, result.error);
    }
  }
});

test('reminder replay uses the durable receipt even after the grace window', async t => {
  const h = delivery(t, async () => ({ message_id: 9 }));
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  assert.equal(h.outbox.reminderState('a'), 'sent');
  h.reminder.status = 'pending'; // stale file after a crash
  h.reminder.dueAt -= 86400000;
  const outcome = await h.handleReminderJob({ payload: { reminderId: 'a' } });
  assert.equal(outcome.status, 'sent');
  assert.equal(h.reminder.status, 'sent');
});

test('a committed late receipt survives a missed callback and does not replay transport', async t => {
  let sends = 0;
  const h = delivery(t, async () => ({ message_id: ++sends }), false);
  await assert.rejects(h.send(key, ['first'], [], null, null, {
    dedupeKey: 'reply:recover', ack: { through: 1, ref: 'demo' }
  }));
  h.snowlumaHealth.connected = true;
  const save = h.outbox.onTerminal;
  h.outbox.onTerminal = null;
  await h.outbox.drain();
  assert.equal(h.state.unread.length, 2);
  h.outbox.onTerminal = save;
  h.outbox.recover();
  assert.equal(h.state.unread.length, 1);
  // A second restart should have no work left, even if a sequence number is reused.
  h.state.unread.unshift({ seq: 1, ref: 'demo' });
  h.outbox.recover();
  assert.equal(h.state.unread.length, 2);
  assert.equal(sends, 1);
});

test('a foreground last segment completes a batch that started in the background', async t => {
  let sends = 0;
  const h = delivery(t, async () => ({ message_id: ++sends }));
  const batch = 'reply:mixed';
  const part = i => ({ key, dedupeKey: batch + '#' + i, payload: {
    batch, partCount: 2, digest: 'fixture', text: String(i), ack: { through: 1, ref: 'demo' }
  } });
  h.outbox.enqueue(part(0));
  await h.outbox.drainOnce();
  assert.equal(h.state.unread.length, 2);
  await h.outbox.sendNow(part(1));
  assert.equal(h.state.unread.length, 1);
  assert.equal(sends, 2);
});

test('operator discard never turns an active send into a second retryable delivery', async t => {
  let started, release;
  const waiting = new Promise(resolve => { started = resolve; });
  const box = new Outbox({ db: dbFor(t), deliver: () => new Promise(resolve => {
    release = resolve;
    started();
  }) });
  const pending = box.sendNow({ key, dedupeKey: 'inflight' });
  await waiting;
  const id = box.findByDedupe('inflight').id;
  const discarded = box.discard(id);
  const retried = box.retry(id);
  release({ message_id: 7 });
  await pending;
  assert.equal(discarded, false);
  assert.equal(retried, false);
  assert.equal(box.get(id).state, 'sent');
});

test('deferred receipt retries state writes after pruning, without losing unread or resending', async t => {
  let saves = 0, sends = 0;
  const h = delivery(t, async () => ({ message_id: ++sends }), false, () => ++saves !== 2);
  const batch = 'reply:recover-write';
  await assert.rejects(h.send(key, ['a', 'b'], [], null, null, {
    dedupeKey: batch, ack: { through: 1, ref: 'demo' }
  }));
  h.snowlumaHealth.connected = true;
  // Commit the confirmed prefix. Fail the final history and read cursor write together.
  await h.outbox.drainOnce();
  assert.equal(saves, 1);
  assert.deepEqual(h.state.recentMessages.map(m => m.text), ['a']);
  assert.equal(h.state.unread.length, 2);
  await h.outbox.drainOnce();
  assert.deepEqual(h.state.recentMessages.map(m => m.text), ['a']);
  assert.equal(saves, 2);
  assert.equal(h.outbox.needsReplyUpdate(batch), true);
  assert.equal(h.state.unread.length, 2);
  assert.equal(h.state.lastAiReplyAt || 0, 0);
  const future = Date.now() + 40 * 86400000;
  assert.equal(pruneDatabase(h.outbox.db, { now: future }).outbox, 0);
  h.state.unread.push({ seq: 3, ref: 'after' });
  h.state.lastUnreadSeq = 3;
  h.outbox.now = () => future;
  await h.outbox.drainOnce();
  assert.equal(h.outbox.needsReplyUpdate(batch), false);
  assert.deepEqual(h.state.unread.map(x => x.seq), [2, 3]);
  assert.equal(saves, 3);
  assert.deepEqual(h.state.recentMessages.map(m => m.text), ['a', 'b']);
  assert.equal(sends, 2);
  assert.equal(pruneDatabase(h.outbox.db, { now: future }).outbox, 2);
});

test('ordinary immediate receipt does not automatically acknowledge a model read', async t => {
  const h = delivery(t, async () => ({ message_id: 7 }));
  await h.send(key, ['immediate'], [], null, null, {
    dedupeKey: 'reply:immediate', ack: { through: 1, ref: 'demo' }
  });
  h.outbox.recover();
  assert.equal(h.state.unread.length, 2);
});

test('inner session creation timeout isolates late completion and 100 concurrent callers', { timeout: 5000 }, async () => {
  let creates = 0, late, active = 0, peak = 0;
  const saved = [], calls = [];
  const env = {
    collectors: new Map(), waiters: new Map(), innerSessions: new Set(), cfg: {}, files: { session: 'fixture' },
    fs: { mkdirSync: noop, rmSync: noop }, path: { join: () => 'fixture' }, stateDir: 'fixture',
    readJson: () => null, writeJson: (_, value) => saved.push(value.sessionId), log: noop,
    workspaceIdFromCreate, sessionIdFromCreate,
    resolvePresetName: () => 'preset', ensureChatModel: async () => 'ok', unwrap: x => x,
    createTurnCollector: () => ({ push: ev => ev.type === 'turn/end'
      ? { text: ev.reply, reason: { kind: 'completed' } } : null }),
    api: {
      workspace: { create: async () => ({ workspaceId: 'w' }) }, events: { follow: noop },
      sessions: {
        create: async () => ++creates === 1
          ? new Promise(resolve => { late = resolve; }) : { sessionId: 'current' },
        prompt: async ({ sessionId, content }) => {
          active++;
          peak = Math.max(peak, active);
          assert.equal(sessionId, 'current');
          calls.push(content[0].text);
          await new Promise(resolve => setImmediate(resolve));
          if (calls.length === 1) late({ sessionId: 'stale' });
          api.handleEvent(sessionId, { type: 'turn/start' });
          api.handleEvent(sessionId, { type: 'turn/end', reply: content[0].text });
          active--;
          return { result: { ok: true } };
        }
      }
    }
  };
  const api = new Function(...Object.keys(env), 'let innerSessionId = null, innerSessionPreset = null;\n' +
    section('  async function ensureInnerSession(', '  function buildBasePrompt(', inner) +
    'return {runTurn,handleEvent}')(...Object.values(env));
  const stuck = api.runTurn('stuck', 40);
  const expired = api.runTurn('expired before start', 5);
  const prompts = Array.from({ length: 100 }, (_, i) => 'item-' + i);
  const results = Promise.all(prompts.map(text => api.runTurn(text, 3000)));
  await Promise.all([assert.rejects(stuck, /超时/), assert.rejects(expired, /超时/)]);
  assert.deepEqual(await results, prompts);
  assert.deepEqual(calls, prompts);
  assert.equal(peak, 1);
  assert.deepEqual(saved, ['current']);
  assert.deepEqual([...env.innerSessions], ['current']);
  assert.equal(env.waiters.size + env.collectors.size, 0);
});

test('paused reminders remain schedulable without spending attempts or making deliveries', async t => {
  let now = Date.now(), calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }));
  const q = new JobQueue({ db: h.outbox.db, now: () => now, handlers: { 'reminder.due': h.handleReminderJob } });
  const dedupeKey = 'reminder:a';
  q.enqueue({ type: 'reminder.due', dedupeKey, key, payload: { reminderId: 'a' }, maxAttempts: 1 });
  h.cfg.enabled = false;
  for (let i = 0; i < 3; i++) {
    assert.equal(await q.runDueOnce(), 'retry');
    const current = q.findByDedupe(dedupeKey);
    assert.equal(current.attempts, 0);
    assert.equal(h.reminder.attempts, 0);
    assert.equal(h.reminder.status, 'pending');
    assert.equal(calls, 0);
    assert.ok(current.runAfter > now);
    now = current.runAfter;
  }
  h.cfg.enabled = true;
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(calls, 1);
  assert.equal(h.reminder.status, 'sent');
  assert.equal(await q.runDueOnce(), 'idle');
});

test('operator diagnostics reject mismatched ownership, empty HTTP success and an unhealthy receive path', async () => {
  const source = readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8').replaceAll('\r', '');
  const check = section('  const lockPid = ', '  // ── 角色 / preset', source);
  const view = { runId: 'one', version: 'fixture', entryHash: 'sample', storage: true,
    guarded: true, console: true, consolePort: 8181, stateWritable: true };
  const body = {
    mode: 'test', dshReady: true, supervisor: view,
    snowluma: { connected: true, good: true, lastPacketAgoMs: 1 }
  };
  async function run({ reply = body, owner = 11, alive = true, hash = 'sample' } = {}) {
    const checks = {};
    let calls = 0;
    const deps = {
      fs: { existsSync: () => true, readFileSync: () => '11' },
      path: { join: () => 'fixture' }, STATE_DIR: 'fixture', ROOT: 'fixture',
      cfg: { consolePort: 8181, consoleToken: 'fixture' }, pidAlive: () => alive,
      listens: [{ port: 8181, pid: owner, addr: '127.0.0.1' }],
      supervisorView: () => view, runtimeBuild: () => ({ ...view, entryHash: hash }),
      ownsConsole, checkConsoleReply, receiveStatus,
      add: (id, status) => { checks[id] = status; },
      fetch: async (_, options) => {
        calls++;
        assert.equal(options.redirect, 'error');
        return { ok: true, json: async () => reply };
      }
    };
    await new Function(...Object.keys(deps), 'return (async () => {\n' + check + '\n})();')(...Object.values(deps));
    return { calls, checks };
  }
  assert.equal((await run({ owner: 12 })).calls, 0);
  assert.equal((await run({ alive: false })).calls, 0);
  assert.equal((await run({ reply: {} })).checks['bridge.api'], 'fail');
  assert.equal((await run({ hash: 'different' })).checks['bridge.version'], 'warn');
  for (const other of [{ version: 'other' }, { entryHash: 'other' }, { runId: 'other' }]) {
    const mismatch = await run({ reply: { ...body, supervisor: { ...view, ...other } } });
    assert.equal(mismatch.checks['bridge.api'], 'fail');
    assert.equal(mismatch.checks['bridge.version'], 'warn');
  }
  const live = await run({ reply: { ...body, supervisor: {
    ...view, volatileJobResult: true, stateWritable: false, backupError: true
  } } });
  for (const id of ['bridge.job-result', 'bridge.writable', 'bridge.backup']) assert.equal(live.checks[id], 'fail', id);
  assert.notEqual((await run({ reply: { ...body, dshPolicyIssue: 'fixture' } })).checks['bridge.dsh'], 'ok');
  const degraded = { ...body, snowluma: { ...body.snowluma, good: false } };
  assert.equal((await run({ reply: degraded })).checks['bridge.snowluma'], 'fail');
  const healthy = await run();
  assert.equal(healthy.checks['bridge.api'], 'ok');
  assert.equal(healthy.checks['bridge.snowluma'], 'ok');
  assert.equal(healthy.checks['bridge.version'], 'ok');
  assert.equal(healthy.checks['bridge.job-result'], undefined);
  assert.equal(healthy.checks['bridge.private-turns'], 'warn', 'older heartbeat');
  view.privateSessions = 1;
  view.privateStateUnverified = false;
  assert.equal((await run({ owner: 12 })).checks['bridge.private-turns'], 'ok');
  const dirty = { ...body, privateStateUnverified: true, privateSessions: 0 };
  assert.equal((await run({ reply: dirty })).checks['bridge.private-turns'], 'fail');
  view.privateStateUnverified = true;
  assert.equal((await run({ owner: 12 })).checks['bridge.private-turns'], 'fail');
  assert.equal((await run({ reply: {} })).checks['bridge.private-turns'], 'fail');
  const clean = { ...body, privateStateUnverified: false, privateSessions: 0 };
  assert.equal((await run({ reply: clean })).checks['bridge.private-turns'], 'ok');
  assert.equal((await run({ reply: { ...clean, privateSessions: -1 } })).checks['bridge.private-turns'], 'fail');
  assert.equal((await run({ reply: { ...clean, supervisor: { ...view, runId: 'other' } } })).checks['bridge.private-turns'], 'fail');
  view.volatileJobResult = true;
  assert.equal((await run()).checks['bridge.job-result'], 'fail');
});

test('every segment is durable before transport, even if the process stops during the first request', async t => {
  const observed = [];
  const h = delivery(t, async ({ text }) => {
    observed.push({ text, rows: h.outbox.db.get('SELECT COUNT(*) AS n FROM outbox').n });
    return { message_id: observed.length };
  });
  const batch = 'reply:staged';
  await h.send(key, ['first', 'second', 'third'], [], null, null, { dedupeKey: batch });
  assert.deepEqual(observed.map(x => x.rows), [3, 3, 3]);
  assert.deepEqual(observed.map(x => x.text), ['first', 'second', 'third']);
});

test('a failed second insert rolls back all reply segments before any gateway call', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }));
  h.outbox.db.run("CREATE TRIGGER fail_segment BEFORE INSERT ON outbox WHEN NEW.dedupe_key='reply:io#1' BEGIN SELECT RAISE(FAIL, 'fixture'); END");
  await assert.rejects(h.send(key, ['first', 'second', 'third'], [], null, null, { dedupeKey: 'reply:io' }));
  assert.equal(calls, 0);
  assert.equal(h.outbox.db.get('SELECT COUNT(*) AS n FROM outbox').n, 0);
});

test('unknown first receipt blocks only that reply until explicit resolution, including after restart', async t => {
  const calls = [];
  const h = delivery(t, async ({ text }) => {
    calls.push(text);
    return calls.length === 1 ? {} : { message_id: calls.length };
  });
  const batch = 'reply:hold';
  await assert.rejects(h.send(key, ['a', 'b', 'c'], [], null, null, {
    dedupeKey: batch, ack: { through: 1, ref: 'demo' }
  }), err => {
    assert.deepEqual(err.outcomes, ['uncertain', 'pending', 'pending']);
    return true;
  });
  const restarted = new Outbox({ db: h.outbox.db, deliver: h.outbox.deliver, onTerminal: h.outbox.onTerminal });
  restarted.recover();
  restarted.enqueue({ key, payload: { text: 'other' } });
  await restarted.drain();
  assert.deepEqual(calls, ['a', 'other']);
  assert.equal(h.state.unread.length, 2);
  assert.equal(restarted.findByDedupe(batch + '#1').attempts, 0);
  assert.equal(restarted.retry(restarted.findByDedupe(batch + '#0').id), true);
  await restarted.drain();
  assert.deepEqual(calls, ['a', 'other', 'a', 'b', 'c']);
  assert.equal(h.state.unread.length, 1);
});

test('backoff on a reminder holds the remainder, cancellation prevents any further sends', async t => {
  const calls = [];
  const h = delivery(t, async ({ text }) => {
    calls.push(text);
    throw new Error('offline fixture');
  });
  h.cfg.split = ['a', 'b'];
  const result = await h.handleReminderJob({ payload: { reminderId: h.reminder.id } });
  assert.ok(result.retryAfterMs > 0);
  assert.deepEqual(calls, ['a']);
  const parts = h.outbox.reminderParts(h.reminder.id);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].attempts, 0);
  assert.equal(h.outbox.cancelReminder(h.reminder.id), false);
  assert.equal(h.outbox.reminderState(h.reminder.id), 'cancelled');
  await h.outbox.drain();
  assert.deepEqual(calls, ['a']);
});

test('pruning cannot detach an earlier foreground receipt from an unfinished reply', async t => {
  const calls = [];
  const h = delivery(t, async ({ text }) => {
    calls.push(text);
    if (calls.length === 2) throw new Error('fixture');
    return { message_id: calls.length };
  });
  const batch = 'reply:retain';
  const now = Date.now();
  const future = now + 40 * 86400000;
  await assert.rejects(h.send(key, ['a', 'b'], [], null, null, { dedupeKey: batch }));
  assert.equal(pruneDatabase(h.outbox.db, { now: future }).outbox, 0);
  h.outbox.now = () => future;
  await h.outbox.drain();
  assert.deepEqual(calls, ['a', 'b', 'b']);
  assert.equal(h.outbox.findByDedupe(batch + '#1').state, 'sent');
  assert.equal(pruneDatabase(h.outbox.db, { now: future }).outbox, 0);
  assert.equal(pruneDatabase(h.outbox.db, { now: future + 40 * 86400000 }).outbox, 2);
});

test('retry only starts at the failed segment and reopens never-attempted dependents', async t => {
  const calls = [];
  const h = delivery(t, async ({ text }) => {
    calls.push(text);
    if (calls.length === 1) throw Object.assign(new Error('temporary fixture rejection'), { permanent: true });
    return { message_id: calls.length };
  });
  const batch = 'reply:resume';
  await assert.rejects(h.send(key, ['a', 'b', 'c'], [], null, null, { dedupeKey: batch }));
  assert.deepEqual(calls, ['a']);
  assert.equal(h.outbox.retry(h.outbox.findByDedupe(batch + '#2').id), false);
  assert.equal(h.outbox.retry(h.outbox.findByDedupe(batch + '#0').id), true);
  await h.outbox.drain();
  assert.deepEqual(calls, ['a', 'a', 'b', 'c']);
});

test('deferred delivery checks the captured session and policy again, even after restart', async t => {
  for (const update of ['session', 'policy']) {
    let calls = 0;
    const h = delivery(t, async () => ({ message_id: ++calls }), false);
    await assert.rejects(h.send(key, ['a', 'b'], [], null, null, {
      dedupeKey: 'reply:defer', ack: { through: 1, ref: 'demo' }
    }));
    if (update === 'session') h.sessions[key] = 'different';
    else h.cfg.policy = 'different';
    const recovered = new Outbox({ db: h.outbox.db, deliver: h.outbox.deliver, onTerminal: h.outbox.onTerminal });
    recovered.recover();
    await recovered.drain();
    assert.equal(calls, 0, update);
    assert.equal(h.state.unread.length, 2);
    assert.equal(recovered.stats().pending, 0);
  }
});

test('a delayed receipt for a retired session cannot mark a replacement conversation as read', async t => {
  const h = delivery(t, async () => {
    h.sessions[key] = 'different';
    return { message_id: 7 };
  }, false);
  await assert.rejects(h.send(key, ['a'], [], null, null, {
    dedupeKey: 'reply:retired', ack: { through: 1, ref: 'demo' }
  }));
  h.snowlumaHealth.connected = true;
  await h.outbox.drain();
  assert.equal(h.outbox.findByDedupe('reply:retired#0').state, 'sent');
  assert.equal(h.state.unread.length, 2);
  assert.equal(h.state.lastAiReplyAt || 0, 0);
  assert.equal(h.outbox.needsReplyUpdate('reply:retired'), false);
});

test('disconnected reminders wait for their delivery mode without using retries', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }), false);
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  h.setMode('other');
  h.snowlumaHealth.connected = true;
  await h.outbox.drain();
  assert.equal(calls, 0);
  assert.equal(h.outbox.reminderState('a'), 'pending');
  assert.equal(h.outbox.reminderParts('a')[0].attempts, 0);
  h.setMode(priv ? 'reserved2' : 'simulation');
  h.outbox.now = () => Date.now() + 600000;
  await h.outbox.drain();
  assert.equal(calls, 1);
  assert.equal(h.reminder.status, 'sent');
});

test('fallback sweeps do not overlap and never skip a later due item behind held rows', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const h = delivery(t, async () => { calls++; await pending; return { message_id: 7 }; });
  h.disableOutbox();
  const earlier = Array.from({ length: 5 }, (_, index) => ({
    ...h.reminder, id: 'held-' + index, key: 'group:88', dueAt: Date.now() - 5000
  }));
  h.store.reminders.unshift(...earlier);
  h.cfg.block = 'group:88';
  const first = h.processDueReminders();
  const next = h.processDueReminders();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, next]);
  assert.equal(calls, 1);
  assert.equal(h.reminder.status, 'sent');
  assert.equal(earlier.every(row => row.status === 'pending'), true);
});

test('direct reminder has a persisted pre-send marker, no automatic replay on an unknown outcome', async t => {
  for (const failure of ['before', 'timeout', 'after']) {
    let calls = 0;
    const h = delivery(t, async () => {
      calls++;
      if (failure === 'timeout') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      return { message_id: 9 };
    });
    h.disableOutbox();
    let disk = { ...h.reminder };
    h.cfg.save = () => {
      if (failure === 'before' || (failure === 'after' && calls)) return false;
      disk = { ...h.reminder };
      return true;
    };
    await h.processDueReminders();
    if (failure === 'before') {
      assert.equal(calls, 0);
      assert.equal(h.reminder.status, 'pending');
      assert.ok(!h.reminder.unconfirmedAt);
      continue;
    }
    assert.equal(calls, 1);
    assert.ok(disk.unconfirmedAt);
    const restart = delivery(t, async () => ({ message_id: ++calls }));
    Object.assign(restart.reminder, disk);
    await restart.processDueReminders();
    await restart.handleReminderJob({ payload: { reminderId: 'a' } });
    assert.equal(calls, 1);
    assert.equal(restart.reminder.status, 'pending');
  }
});

test('polled reminder reconciles the stored receipt before applying expiry or new permissions', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }));
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  h.reminder.status = 'pending';
  h.reminder.dueAt -= 86400000;
  h.cfg.block = key;
  await h.processDueReminders();
  assert.equal(h.reminder.status, 'sent');
  assert.equal(calls, 1);
});

test('revoked reminder permission fences pending deliveries at both entry points', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }), false);
  h.cfg.block = key;
  const blocked = await h.handleReminderJob({ payload: { reminderId: 'a' } });
  assert.ok(blocked.retryAfterMs > 0);
  assert.equal(h.outbox.reminderState('a'), null);
  h.cfg.block = '';
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  h.cfg.block = key;
  h.snowlumaHealth.connected = true;
  await h.outbox.drain();
  assert.equal(calls, 0);
  assert.equal(h.outbox.reminderState('a'), 'pending');
  assert.equal(h.outbox.reminderParts('a')[0].attempts, 0);
});

function sleepFixture(t, overrides = {}, generate = null) {
  const db = dbFor(t);
  setupExperiences(db);
  const at = Date.now();
  const day = 86400000;
  const config = { enabled: true, forgetBelow: 0.05, ...overrides };
  const c = new SleepConsolidator({ db, now: () => at, config, generate });
  const add = (id, age = 200, strength = 0.01, summary = id) => {
    const created = at - age * day;
    db.run("INSERT INTO cognition_experiences(id, occurred_at, topic, summary, strength, created_at, dedupe_key) VALUES (?, ?, 'topic', ?, ?, ?, ?)",
      id, created, summary, strength, created, id);
  };
  return { db, c, at, day, add, owner: { key: 'private:1', owner: '1' } };
}

test('sleep: interrupted commit cannot expose an observation or consume part of a batch', async t => {
  const { db, c, add } = sleepFixture(t);
  add('one');
  add('two');
  db.exec("CREATE TRIGGER interrupt BEFORE UPDATE OF observed_at ON cognition_experiences WHEN NEW.id='two' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END");
  await assert.rejects(c.run(), /simulated interruption/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM cognition_observations').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM cognition_experiences WHERE observed_at IS NOT NULL').n, 0);
  db.exec('DROP TRIGGER interrupt');
  assert.equal((await c.run()).processed, 2);
  assert.equal((await c.run()).processed, 0);
  assert.equal(c.listObservations()[0].proof_count, 2);
});

test('sleep: a source replaced during generation is never marked read for the old summary', async t => {
  let first = true;
  const { db, c, add, owner } = sleepFixture(t, {}, async () => {
    if (first) {
      first = false;
      db.run("UPDATE cognition_experiences SET summary = 'current' WHERE id='same'");
      return 'stale';
    }
    return 'current';
  });
  add('same', 1);
  assert.equal((await c.run()).processed, 0);
  assert.equal(db.get('SELECT observed_at FROM cognition_experiences').observed_at, null);
  assert.deepEqual(c.ownerSummaries(owner), []);
  assert.equal((await c.run()).processed, 1);
  assert.deepEqual(c.ownerSummaries(owner), ['current']);
  db.run("DELETE FROM cognition_experiences WHERE id='same'");
  add('same', 1, 0.3, 'another');
  assert.deepEqual(c.ownerSummaries(owner), []);
});

test('sleep: a zero or fractional budget never rounds up into a write or an extra model call', async t => {
  let calls = 0;
  const { c, db, add } = sleepFixture(t, {}, () => { calls++; return 'test'; });
  add('one');
  add('two');
  assert.equal((await c.run({ limit: 0 })).processed, 0);
  assert.equal(calls, 0);
  assert.equal((await c.run({ limit: 1.9, maxLlmCalls: 0.5 })).processed, 1);
  assert.equal(calls, 0);
  assert.equal(db.get('SELECT count(*) AS n FROM cognition_experiences WHERE observed_at IS NULL').n, 1);
  const off = new SleepConsolidator({ db, config: { enabled: true, maxEpisodes: 0 }, generate: assert.fail });
  assert.equal((await off.run()).processed, 0);
});

test('sleep: approval is bound to the reviewed source, with no false approval on missing data', async t => {
  for (const change of ['summary', 'recall', 'missing', 'target', 'threshold', 'invalid']) {
    const { c, db, add } = sleepFixture(t);
    add('old');
    add('keep', 1);
    await c.run();
    const { id } = c.listPendingProposals()[0];
    if (change === 'summary') db.run("UPDATE cognition_experiences SET summary='replacement' WHERE id='old'");
    if (change === 'recall') db.run("UPDATE cognition_experiences SET strength=1, recall_count=recall_count+1 WHERE id='old'");
    if (change === 'missing') db.run("DELETE FROM cognition_experiences WHERE id='old'");
    if (change === 'target') db.run("UPDATE cognition_deletion_proposals SET target_id='keep' WHERE id=?", id);
    if (change === 'threshold') c.settings.forgetBelow = 0;
    const decision = change === 'invalid' ? 'constructor' : 'approve';
    assert.equal(c.decideProposal({ id, decision }).ok, false, change);
    assert.equal(c.getProposal(id).status, 'pending');
    assert.ok(db.get("SELECT id FROM cognition_experiences WHERE id='keep'"));
    if (change !== 'missing') assert.ok(db.get("SELECT id FROM cognition_experiences WHERE id='old'"));
    assert.equal(c.decideProposal({ id, decision: 'reject' }).ok, true);
  }
});

test('sleep: tie timestamps refine the most recently inserted evidence exactly once', async t => {
  const { c, add, db } = sleepFixture(t);
  for (let i = 1; i <= 8; i++) {
    const previous = db.get("SELECT name FROM sqlite_master WHERE name='cognition_observations'")
      && db.get('SELECT id FROM cognition_observations ORDER BY rowid DESC LIMIT 1');
    add('day-' + i, 1);
    await c.run();
    const newest = db.get('SELECT proof_count, refines_id FROM cognition_observations ORDER BY rowid DESC LIMIT 1');
    assert.equal(newest.proof_count, i);
    assert.equal(newest.refines_id, previous?.id ?? null);
  }
});

test('sleep: eligibility uses the original outcome and summary half-life', async t => {
  const { c, db, add } = sleepFixture(t, { forgetBelow: 0.001 });
  add('milestone', 181, 1);
  add('comfort', 181, 1, '安慰');
  db.run("UPDATE cognition_experiences SET outcome='resolved' WHERE id='milestone'");
  assert.equal((await c.run()).proposals, 0);
});

test('sleep: after review data changes, a new id requires a fresh decision and old approval cannot apply', async t => {
  const { db, add, c } = sleepFixture(t);
  add('stale');
  await c.run();
  const previous = c.listPendingProposals()[0].id;
  db.run("UPDATE cognition_experiences SET recall_count=1 WHERE id='stale'");
  assert.equal((await c.run()).proposals, 1);
  const fresh = c.listPendingProposals()[0].id;
  assert.notEqual(fresh, previous);
  assert.equal(c.decideProposal({ id: previous, decision: 'approve' }).ok, false);
  assert.equal(c.decideProposal({ id: fresh, decision: 'approve' }).deleted, 1);
  assert.equal(c.countProposals().approved, 1);
});

test('sleep: later eligible records behind a full retained page are revisited without scanning everything', async t => {
  const { db, add, c } = sleepFixture(t, { forgetBelow: 0.001 });
  db.transaction(() => {
    for (let i = 1; i <= 1000; i++) add('hold-' + i, 190, 1, '安慰');
    add('faded', 181);
  });
  await c.run();
  db.run('UPDATE cognition_experiences SET observed_at=occurred_at');
  await c.run();
  await c.run();
  assert.deepEqual(c.listPendingProposals().map(p => p.targetId), ['faded']);
});

test('sleep: configuration refresh preserves an overdue job and still accepts midnight', t => {
  const db = dbFor(t);
  const at = Date.parse('2026-04-04T17:00:00Z');
  const jobQueue = new JobQueue({ db, now: () => at });
  const config = { enabled: true, hour: 0 };
  const type = 'cognition.sleep';
  const sync = Function('db', 'jobQueue', 'Date', 'sleepConsolidationConfig', 'nextSleepAt',
    unit('syncCognitionSleepJob') + '; return syncCognitionSleepJob')(db, jobQueue, { now: () => at }, () => config, nextSleepAt);
  assert.equal(sync(), nextSleepAt(at, 0));
  const first = jobQueue.findByDedupe(type);
  db.run("UPDATE jobs SET run_after=?, attempts=1, last_error='retry' WHERE id=?", at - 1, first.id);
  sync();
  assert.equal(jobQueue.findByDedupe(type).runAfter, at - 1);
  assert.equal(jobQueue.findByDedupe(type).attempts, 1);
  config.enabled = false;
  sync();
  assert.equal(jobQueue.findByDedupe(type).state, 'cancelled');
});

test('sleep: a pause during generation stops the remaining calls and does not retire any inputs', async t => {
  let active = true, calls = 0;
  const { db, c, add } = sleepFixture(t, {}, async () => { active = false; calls++; return 'interrupted'; });
  add('first', 2);
  add('second', 1);
  db.run('UPDATE cognition_experiences SET topic=id');
  const result = await c.run({ canContinue: () => active });
  assert.equal(calls, 1);
  assert.equal(result.processed, 0);
  assert.equal(db.get('SELECT count(*) AS n FROM cognition_experiences WHERE observed_at IS NULL').n, 2);
  assert.equal(c.listObservations().length, 0);
});

test('sleep: a queued summary obeys the model-call cap and checks permission at actual submission', async () => {
  let calls = 0, permitted = true, revokedOnSetup = false;
  const deps = {
    collectors: new Map(), waiters: new Map(), innerSessions: new Set(['s']),
    ensureInnerSession: async () => { if (revokedOnSetup) permitted = false; return 's'; },
    invalidateInnerSession: noop,
    api: { sessions: { prompt: async () => {
      calls++;
      return { result: { ok: false, error: { code: 404, message: 'not found' } } };
    } } }
  };
  const life = new Function(...Object.keys(deps), section('  let turnChain =', '  function buildBasePrompt(', inner) +
    'return {runTurn}')(...Object.values(deps));
  const generate = Function('innerLife', 'cfg', 'SLEEP_SUMMARY_TURN_MS',
    unit('sleepSummaryGenerator') + '; return sleepSummaryGenerator()')(life, {}, 500);
  const group = { topic: 'test', quote: 'q', summary: 's', canContinue: () => permitted };
  await assert.rejects(generate(group), /404/);
  assert.equal(calls, 1, 'a single generation must not spend a second prompt on a session retry');
  revokedOnSetup = true;
  await assert.rejects(generate(group));
  assert.equal(calls, 1);
  assert.equal(deps.waiters.size, 0);
});

test('sleep: busy inner work and idle consolidation both prevent a guarded restart', () => {
  let inner = true, sweep = false, saved = 0;
  const check = Function('innerLife', 'saveState', 'stateWritable', 'conversationWritable', 'reminderStoreWritable',
    'pendingOutbound', 'outbox', 'jobQueue', 'reminderSweepActive', 'inboundInflight', 'inboundWriteBacklog', 'replayingInbox', 'sleepConsolidating',
    'saveSimulationState', 'saveRemindersSafe', 'promptWorkBusy', 'holdsExitLock', 'tokenLedger', 'resetJournal', unit('prepareGuardedRestart') + '; return prepareGuardedRestart');
  function attempt(buffered = 0, replaying = false) {
    const refusal = {};
    const allowed = check({ isBusy: () => inner }, () => { saved++; return true; }, true, true, true,
      new Set(), null, null, false, new Set(), { size: buffered }, replaying, sweep, () => true, () => true, () => false,
      () => true, { flushBudget: () => true }, { finish: noop })(refusal);
    return { allowed, reason: refusal.reason };
  }
  assert.deepEqual(attempt(), { allowed: false, reason: 'busy' });
  inner = false;
  sweep = true;
  assert.deepEqual(attempt(), { allowed: false, reason: 'busy' });
  assert.equal(saved, 0);
  sweep = false;
  assert.deepEqual(attempt(1), { allowed: false, reason: 'busy' });
  assert.deepEqual(attempt(0, true), { allowed: false, reason: 'busy' });
  assert.equal(saved, 0);
  assert.equal(attempt().allowed, true);
});

test('a failed startup backup defers memory and history deletion until the first verified retry', () => {
  const body = section('      // Only merge missing keys', '      log(' + String.fromCharCode(96) + '[db] SQLite 已就绪');
  const calls = [], errors = [];
  let nextCheck, fail = true, missing = false;
  const deps = {
    sessionFileMissing: true, stateWritable: false,
    state: { sessions: {} }, mergePrivateTurns,
    sessionMapStore: { loadAll: () => [], readPrivateTurns: () => ({}) }, storageErrors: errors,
    db: {}, dbFile: 'fixture.db', backupDir: 'fixture', storageCfg: () => ({}), STORAGE: {},
    reminderStoreWritable: true, reminderStore: { reminders: [{ id: 'a', status: 'pending' }, { id: 'b', status: 'sent' }] },
    memoryStore: { prune: () => { calls.push('memory'); return 1; } },
    reminderLimits: () => ({ overdueGraceMs: 1234567 }),
    pruneDatabase: (_, options) => {
      calls.push(options.pendingReminderIds?.join(',') === 'a' && options.reminderGraceMs === 1234567 ? 'history' : 'unsafe');
      return {};
    },
    dailyBackup: () => {
      calls.push('backup');
      if (fail) throw new Error('unavailable');
      missing = false;
      return 'fixture-copy';
    },
    snapshotFileStamp: () => missing ? '' : 'fixture-stamp',
    setInterval: (fn, delay) => { assert.equal(delay, 3600000); nextCheck = fn; return { unref: noop }; },
    log: noop
  };
  new Function(...Object.keys(deps), 'let storageReady = false;\n' + body)(...Object.values(deps));
  assert.deepEqual(calls, ['backup']);
  nextCheck();
  assert.deepEqual(calls, ['backup', 'backup']);
  assert.deepEqual(errors, ['daily-backup']);
  fail = false;
  nextCheck();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, ['backup', 'backup', 'backup', 'memory', 'history']);
  nextCheck();
  assert.equal(calls.length, 5);
  missing = fail = true;
  nextCheck();
  assert.deepEqual(errors, ['daily-backup']);
  fail = false;
  nextCheck();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls.slice(5), ['backup', 'backup']);
});

test('restart safety: command line rejects a failed private save and distinguishes a replacement from healthy service', async () => {
  const source = readFileSync(new URL('../tools/request-restart.mjs', import.meta.url), 'utf8').replaceAll('\r', '');
  const code = source.slice(source.indexOf('try {\n  const id = requestRestart(dir);'));
  const invoke = new Function('dir', 'delay', 'requestRestart', 'supervisorView', 'console', 'process', 'targetBuild',
    'return (async () => {\n' + code + '\n})();');
  const build = { entryHash: '0123456789abcdef', version: 'fixture' };
  for (const stage of ['refused', 'busy', 'replaced', 'unverified', 'legacy', 'timeout', 'source', 'package', 'unknown']) {
    const out = [], warnings = [], errors = [], result = {};
    let polls = 0;
    const next = () => {
      if (++polls === 1 || stage === 'timeout') return { restart: { id: 'other', state: 'replaced' } };
      const state = stage === 'refused' || stage === 'busy' ? 'refused' : 'replaced';
      return { entryHash: stage === 'source' ? 'fedcba9876543210' : stage === 'unknown' ? null : build.entryHash,
        version: stage === 'package' ? 'other' : build.version,
        restart: { id: 'ticket', state, reason: stage === 'busy' ? 'busy' : 'private' },
        privateStateUnverified: stage === 'legacy' ? null : stage === 'unverified' };
    };
    await invoke('fixture', async () => {}, () => 'ticket', next, {
      log: s => out.push(s), warn: s => warnings.push(s), error: s => errors.push(s)
    }, result, stage === 'unknown' ? { ...build, entryHash: null } : build);
    if (stage === 'busy') {
      assert.equal(result.exitCode, 1);
      assert.equal(polls, 2);
      assert.equal(out.length, 0);
      assert.match(errors[0], /拒绝重启.*可靠性与配置.*队列和任务.*若有过期隔离.*不会自动补投/);
      assert.doesNotMatch(errors[0], /\d+ 条|稍后重试|仍在执行/);
    } else if (stage === 'refused' || stage === 'timeout') {
      assert.equal(result.exitCode, 1);
      assert.match(errors[0], stage === 'refused' ? /静默记录.*拒绝重启/ : /未确认/);
      assert.equal(out.length, 0);
    } else if (['source', 'package', 'unknown'].includes(stage)) {
      assert.equal(result.exitCode, 2);
      assert.match(out[0], /实例更换/);
      assert.match(warnings[0], /版本/);
    } else {
      assert.equal(result.exitCode, undefined);
      assert.match(out[0], /实例更换.*独立验收/);
      if (stage !== 'replaced') assert.match(warnings[0], /静默记录/);
      else assert.equal(warnings.length, 0);
    }
  }
});

test('exit signals: the paired launcher stops on manual recovery before any automatic restart', () => {
  const bat = readFileSync(new URL('../bin/boot.cmd', import.meta.url), 'utf8').replaceAll('\r', '');
  const loop = bat.slice(bat.indexOf(':loop\n'));
  assert.match(loop, /^:loop\nnode [^\n]+\nset code=%errorlevel%\nif "%code%"=="3" \(\n(?: +echo [^\n]+\n)* +exit \/b 3\n\)/i);
  assert.ok(loop.indexOf('goto loop') > loop.indexOf('exit /b 3'));
});

test('exit signals never write after losing the lock and never overwrite unloaded state', () => {
  const body = section('  await pumpMux();\n}', 'main().catch(').split('\n').slice(2).join('\n');
  function simulate(signal, { owner = true, loaded = true, pid = '7', deny = false, fail = false, volatile = false, unverified = false, buffered = 0, usage = false } = {}) {
    const calls = [], handlers = new Map();
    const saveState = () => {
      calls.push('sessions');
      if (fail) throw new Error('simulated full disk');
      return true;
    };
    const deps = {
      privateStateUnverified: unverified, jobQueue: { hasVolatileSettlement: volatile },
      inboundWriteBacklog: { size: buffered }, tokenLedger: loaded ? { hasVolatileBudget: () => usage } : null,
      exitSavers: loaded ? [saveState, () => { calls.push('conversations'); return true; },
        () => { calls.push('reminders'); return true; }] : [],
      process: { pid: 7, on: (name, fn) => handlers.set(name, fn),
        exit: code => { handlers.get('exit')(); calls.push(code); } },
      fs: { readFileSync() { if (deny) throw new Error('denied'); return pid; },
        lstatSync: () => ({ isFile: () => true, nlink: 1 }) },
      ownsInstanceLock: owner, LOCK_FILE: 'fixture',
      releaseLock: () => calls.push('release'), log: noop, saveState, lifeButlerInstance: null
    };
    new Function(...Object.keys(deps), body)(...Object.values(deps));
    handlers.get(signal)(new Error('simulated'));
    return calls;
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'uncaughtException']) {
    for (const change of [{ owner: false }, { loaded: false }, { pid: '8' }, { deny: true }]) {
      const calls = simulate(signal, change);
      assert.ok(!calls.some(value => ['sessions', 'conversations', 'reminders'].includes(value)));
      assert.equal(calls.filter(x => x === 'release').length, 1);
    }
  }
  assert.deepEqual(simulate('SIGINT'), ['sessions', 'conversations', 'reminders', 'release', 0]);
  assert.deepEqual(simulate('SIGTERM', { fail: true }), ['sessions', 'conversations', 'reminders', 'release', 1]);
  assert.deepEqual(simulate('uncaughtException'), ['sessions', 'release', 1]);
  for (const signal of ['SIGINT', 'SIGTERM', 'uncaughtException']) {
    for (const pending of [{ volatile: true }, { usage: true }, { buffered: 1 }]) {
      assert.deepEqual(simulate(signal, pending).slice(-2), ['release', 3]);
      assert.deepEqual(simulate(signal, { ...pending, owner: false }), ['release', 3]);
    }
    assert.deepEqual(simulate(signal, { unverified: true, fail: true }).slice(-2), ['release', 3]);
    assert.deepEqual(simulate(signal, { unverified: true, owner: false }), ['release', 3]);
  }
  const registration = ['saveState', 'saveSimulationState', 'saveRemindersSafe'];
  const loads = ['loadState', 'loadSimulationState', 'startReminderLoop'];
  for (let i = 0; i < loads.length; i++) {
    const init = bridge.indexOf('  ' + loads[i] + '();');
    assert.ok(init !== -1 && bridge.indexOf('exitSavers.push(' + registration[i] + ');') > init);
  }
});

test('a stale job or an old outbox row cannot deliver a reminder before its current due time', async t => {
  const job = { key, payload: { reminderId: 'a' } };
  for (const path of ['direct', 'job', 'replay']) {
    let calls = 0;
    const h = delivery(t, async () => ({ message_id: ++calls }), path !== 'replay');
    if (path === 'direct') h.disableOutbox();
    if (path === 'replay') await h.handleReminderJob(job);
    h.reminder.dueAt = Date.now() + 120000;
    h.snowlumaHealth.connected = true;
    if (path === 'replay') {
      await h.outbox.drain();
      assert.equal(h.outbox.reminderState('a'), 'pending');
      assert.equal(h.outbox.reminderParts('a')[0].attempts, 0);
    } else {
      const result = await h.handleReminderJob(job);
      assert.ok(result.retryAfterMs > 0, path);
      assert.equal(h.outbox.reminderState('a'), null);
    }
    assert.equal(calls, 0, path);
    assert.equal(h.reminder.status, 'pending');
    assert.equal(h.reminder.attempts, 0);
    h.reminder.dueAt = Date.now();
    if (path === 'replay') {
      h.outbox.now = () => Date.now() + 180000;
      await h.outbox.drain();
    } else await h.handleReminderJob(job);
    assert.equal(calls, 1);
    assert.equal(h.reminder.status, 'sent');
  }
});

test('disabling the outbox worker still observes old sent, pending and uncertain reminder rows', async t => {
  for (const state of ['sent', 'pending', 'uncertain']) {
    let calls = 0;
    const h = delivery(t, async () => {
      calls++;
      return state === 'uncertain' ? {} : { message_id: 4 };
    }, state !== 'pending');
    await h.handleReminderJob({ payload: { reminderId: 'a' } });
    assert.equal(h.outbox.reminderState('a'), state);
    const initial = calls;
    h.disableOutbox();
    h.snowlumaHealth.connected = true;
    h.reminder.status = 'pending';
    delete h.reminder.outboxAt; // older JSON files have no delivery marker
    await h.processDueReminders();
    assert.equal(calls, initial, state);
    assert.equal(h.reminder.status, state === 'sent' ? 'sent' : 'pending');
  }
});

test('lost receipts cannot turn an already attempted queued reminder into a second send', async t => {
  let calls = 0, saved;
  const h = delivery(t, async () => ({ message_id: ++calls }));
  h.cfg.save = () => {
    if (calls) return false;
    saved = structuredClone(h.reminder);
    return true;
  };
  const job = { payload: { reminderId: 'a' } };
  await h.handleReminderJob(job);
  assert.equal(calls, 1);
  assert.equal(h.outbox.reminderState('a'), 'sent');
  assert.ok(saved?.outboxAt && saved.status === 'pending');
  for (const fallback of [true, false]) {
    const fresh = delivery(t, async () => ({ message_id: ++calls }));
    Object.assign(fresh.reminder, saved);
    if (fallback) fresh.disableOutbox();
    await fresh.handleReminderJob(job);
    await fresh.processDueReminders();
    assert.equal(fresh.reminder.status, 'pending');
    assert.equal(calls, 1);
  }
  h.cfg.save = () => true;
  await h.handleReminderJob(job);
  assert.equal(h.reminder.status, 'sent');
  assert.equal(calls, 1);
});

test('queued reminder waits for the pre-send marker, then resumes without using attempts', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }));
  h.cfg.save = () => false;
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  assert.equal(calls, 0);
  assert.equal(h.reminder.outboxAt, undefined);
  assert.equal(h.outbox.reminderParts('a')[0].attempts, 0);
  h.cfg.save = () => true;
  h.outbox.now = () => Date.now() + 600000;
  await h.outbox.drain();
  assert.equal(calls, 1);
  assert.equal(h.reminder.status, 'sent');
});

test('an unresolved direct reminder blocks an older queued send after a mode switch', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }), false);
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  h.reminder.unconfirmedAt = Date.now();
  h.snowlumaHealth.connected = true;
  await h.outbox.drain();
  assert.equal(calls, 0);
  assert.equal(h.outbox.reminderState('a'), 'pending');
  assert.equal(h.reminder.status, 'pending');
});

test('expired reminders are not completed while terminal JSON persistence is failing', async t => {
  const h = delivery(t, assert.fail);
  h.reminder.dueAt -= 86400000;
  const q = new JobQueue({ db: h.outbox.db, handlers: { 'reminder.due': h.handleReminderJob } });
  q.enqueue({ type: 'reminder.due', key, dedupeKey: 'reminder:a', payload: { reminderId: 'a' } });
  h.cfg.save = () => false;
  assert.equal(await q.runDueOnce(), 'retry');
  assert.equal(h.reminder.status, 'pending');
  assert.equal(q.findByDedupe('reminder:a').attempts, 0);
  h.cfg.save = () => true;
  q.now = () => Date.now() + 120000;
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(h.reminder.status, 'failed');
});

test('night quiet defers delivery, and expiry starts at quiet end for a due time inside the window', () => {
  const policy = { enabled: true, start: '23:30', end: '08:30' };
  const fn = new Function('nightQuietConfig', 'isNightQuietNow', 'quietEndAt', 'isQuietNow',
    unit('reminderQuietDeferMs') + '\n' + unit('reminderDeadline') + '\nreturn { reminderQuietDeferMs, reminderDeadline };');
  const { reminderQuietDeferMs, reminderDeadline } = fn(() => policy, date => isQuietNow(policy, date), quietEndAt, isQuietNow);
  const before = new Date(2026, 4, 2, 22, 0).getTime();
  const at = new Date(2026, 4, 3, 2, 5).getTime();
  const end = new Date(2026, 4, 3, 8, 30).getTime();
  assert.equal(reminderQuietDeferMs(at), end - at);
  assert.equal(reminderQuietDeferMs(end), 0);
  assert.equal(reminderDeadline({ dueAt: at }, 60000), end + 60000);
  assert.equal(reminderDeadline({ dueAt: before }, 60000), before + 60000);
  policy.enabled = false;
  assert.equal(reminderDeadline({ dueAt: at }, 60000), at + 60000);
});

test('retention protects stale JSON reconciliation and releases the proof once settled', async t => {
  let calls = 0;
  const h = delivery(t, async () => ({ message_id: ++calls }));
  const db = h.outbox.db;
  h.cfg.split = ['first', 'second'];
  const q = new JobQueue({ db, handlers: { 'reminder.due': h.handleReminderJob } });
  q.enqueue({ type: 'reminder.due', key, payload: { reminderId: 'a' }, dedupeKey: 'reminder:a' });
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(calls, 2);
  assert.equal(h.outbox.reminderState('a'), 'sent');
  const now = Date.now() + 40 * 86400000;
  h.reminder.status = 'pending';
  delete h.reminder.outboxAt;
  for (const pendingReminderIds of [null, ['a']]) {
    const result = pruneDatabase(db, { now, pendingReminderIds });
    assert.equal(result.outbox, 0);
    assert.equal(result.jobs, 0);
  }
  await h.processDueReminders();
  assert.equal(h.reminder.status, 'sent');
  assert.equal(calls, 2);
  const released = pruneDatabase(db, { now, pendingReminderIds: [] });
  assert.equal(released.outbox, 2);
  assert.equal(released.jobs, 1);
});

test('receipt lookup and cancellation are bound to the original session and complete segment set', t => {
  const h = delivery(t, assert.fail);
  const box = h.outbox;
  const db = box.db;
  for (const suffix of ['#0', '#2']) {
    const { id } = box.enqueue({ key, kind: 'reminder', dedupeKey: 'reminder:a' + suffix, payload: { partCount: 2 } });
    db.run("UPDATE outbox SET state='sent' WHERE id=?", id);
  }
  assert.equal(Outbox.reminderState(db, 'a', key), 'incomplete');
  assert.equal(Outbox.reminderState(db, 'a', 'private:2'), 'conflict');
  box.enqueue({ key, dedupeKey: 'reminder:b' });
  assert.equal(Outbox.cancelReminder(db, 'b', 'private:2'), false);
  assert.equal(box.reminderState('b'), 'pending');
  assert.equal(Outbox.cancelReminder(db, 'b', key), false);
  assert.equal(box.reminderState('b'), 'cancelled');
});

function sendToolFrames(state, save = () => true, outbox = null) {
  const deliveryTurn = { calls: new Map(), names: new Map(), sent: false, latest: true };
  const env = {
    privateRoute: inboundDependencies.privateRoute,
    key, crypto, outbox, deliveryTurn,
    appendToolLog: noop, sanitizeToolArgs: v => v, log: noop, liveReplyLatencies: [],
    getSocialV2State: () => state, getSimulationState: () => state,
    saveSocialV2State: save, saveSimulationState: save, state: { sessions: { [key]: 'active' } },
    sessionPolicy: () => 'current', isSessionAllowedInCurrentMode: () => true
  };
  const names = ['ownsMapping', 'activeSessionId', 'captureSendGuard', 'toolReadProof', 'persistToolRead', 'commitReadUpdate', ...(priv ? ['readThroughSeqV2', 'noteModelMessagesV2', 'acknowledgeMessagesV2']
    : ['computeReadThroughSeq', 'noteModelMessages', 'acknowledgeMessages'])];
  const handle = new Function(...Object.keys(env), 'let liveLastReplyLatency;\n' +
    section('const SEND_TOOL_RE =', '// 分句规则提示', bridge) +
    names.map(n => unit(n)).join('\n') + '\nreturn frame => {\n' +
    section("            if (frame.event.type === 'tool/call') {", '            // collector ') + '\n}')(...Object.values(env));
  const end = new Function('deliveryTurn',
    section('              const sendToolSucceeded = deliveryTurn?', '\n              if (currentMode ===') +
    'return ' + section('                if (sendToolSucceeded', ') {').split('if (')[1] + ';');
  const emit = (type, data) => handle({ sessionId: 'active', event: { type, data } });
  return {
    get sent() { return deliveryTurn.sent; }, suppressForwarding: () => end(deliveryTurn),
    call: id => emit('tool/call', { name: 'mcp__snowluma__qq_send_message', callId: id, arguments: { key } }),
    result: (id, receipt = {}, isError = false) => emit('tool/result', { message: {
      source: { callId: id }, isError, content: [{ type: 'text', text: typeof receipt === 'string' ? receipt
        : JSON.stringify({ ok: true, key, sent: 1, failed: 0, ...receipt }) }]
    } })
  };
}

function unreadPair() {
  return { unread: [{ seq: 1, ref: 'first' }, { seq: 2, ref: 'second' }],
    lastUnreadSeq: 2, lastReadThroughSeq: 0, modelSeenSeqs: new Set([1]) };
}

test('foreground tool receipts are bound to the unread frontier at call time, including duplicate frames', () => {
  const st = unreadPair();
  const f = sendToolFrames(st);
  f.call('first');
  st.modelSeenSeqs.add(2);
  f.call('first');
  f.call('second');
  f.result('first');
  assert.equal(st.lastReadThroughSeq, 1);
  assert.deepEqual(st.unread.map(m => m.seq), [2]);
  assert.equal(f.sent, true);
  f.call('first');
  f.result('first');
  assert.equal(st.lastReadThroughSeq, 1);
  f.result('second');
  assert.equal(st.lastReadThroughSeq, 2);
});

test('no foreground acknowledgement for another target, replaced cursor, replay or incomplete receipt', () => {
  for (const body of [{ key: 'group:2' }, { ok: false }, { sent: 0 }, { queued: 1 }, { uncertain: 1 },
      { failed: 1 }, { duplicate: true }, 'not-json', 'null', '']) {
    const st = unreadPair();
    const f = sendToolFrames(st);
    f.call('send');
    f.result('send', body);
    assert.equal(st.unread.length, 2);
    assert.equal(st.lastReadThroughSeq, 0);
  }
  const st = unreadPair();
  const f = sendToolFrames(st);
  f.call('old');
  st.unread[0] = { seq: 1, ref: 'replacement' };
  f.result('old');
  f.call('error');
  f.result('error', {}, true);
  assert.equal(st.unread.length, 2);
  assert.equal(st.lastReadThroughSeq, 0);
});

test('confirmed foreground reply leaves a durable local-only retry if read storage fails', t => {
  const db = dbFor(t);
  const box = new Outbox({ db, deliver: async () => assert.fail('unexpected send') });
  const st = unreadPair();
  const f = sendToolFrames(st, () => false, box);
  f.call('first');
  st.modelSeenSeqs.add(2);
  f.result('first');
  f.result('first');
  for (const body of [{ key: 'group:2' }, { duplicate: true }, { queued: 1 }, { uncertain: 1 }, { sent: 0 }]) {
    const id = JSON.stringify(body);
    f.call(id);
    f.result(id, body);
  }
  const rows = db.all("SELECT key,value FROM meta WHERE key GLOB 'outbox-read:*'");
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].value), { key, through: 1 });
  assert.match(rows[0].key, /^outbox-read:[a-f0-9]{64}$/);
  assert.equal(st.unread.length, 2);
  assert.equal(db.get('SELECT count(*) n FROM outbox').n, 0);
  assert.equal(f.sent, true);
  assert.equal(f.suppressForwarding(), true);
});

test('confirmed foreground reply retains unread when both local stores reject writes', () => {
  const st = unreadPair();
  let attempts = 0;
  const f = sendToolFrames(st, () => false, { deferReadUpdate() { attempts++; throw new Error('db write refused'); } });
  f.call('a');
  f.result('a');
  assert.equal(attempts, 1);
  assert.equal(st.lastReadThroughSeq, 0);
  assert.equal(st.unread.length, 2);
  assert.equal(f.suppressForwarding(), true);
});

test('failed foreground read persistence restores model receipts without resending', () => {
  const st = unreadPair();
  let writes = 0;
  const f = sendToolFrames(st, () => ++writes > 1);
  f.call(0);
  f.result(0);
  assert.equal(f.sent, true);
  assert.equal(writes, 1);
  assert.equal(st.lastReadThroughSeq, 0);
  assert.deepEqual(st.unread.map(m => m.seq), [1, 2]);
  assert.deepEqual([...st.modelSeenSeqs], [1]);
  f.call('retry');
  f.result('retry');
  assert.equal(st.lastReadThroughSeq, 1);
  assert.equal(writes, 2);
});

test('two failed receipt writes after delivery keep the lease recoverable without a restart', async t => {
  let now = Date.now(), sends = 0;
  const h = delivery(t, async () => ({ message_id: ++sends }));
  const box = h.outbox;
  box.now = () => now;
  box.recover();
  const run = box.db.run.bind(box.db);
  box.db.run = (sql, ...args) => {
    if (/SET state = '(sent|uncertain)'/.test(sql)) throw new Error('temporary write failure');
    return run(sql, ...args);
  };
  const batch = 'reply:locked';
  let states;
  await assert.rejects(h.send(key, ['a', 'b'], [], null, null, { dedupeKey: batch }), err => {
    states = err.outcomes;
    return true;
  });
  box.db.run = run;
  assert.equal(box.findByDedupe(batch + '#0').state, 'sending');
  now += box.sendTimeoutMs + 1;
  await box.drain();
  assert.equal(box.findByDedupe(batch + '#0').state, 'uncertain');
  assert.equal(box.findByDedupe(batch + '#1').state, 'pending');
  assert.deepEqual(states, ['uncertain', 'pending']);
  assert.equal(h.state.unread.length, 2);
  assert.equal(sends, 1);
});

test('local reconciliation retries after a transient metadata read error without any new send', async t => {
  let now = Date.now(), saves = 0, sends = 0;
  const h = delivery(t, async () => ({ message_id: ++sends }), false, () => ++saves > 1);
  const box = h.outbox;
  box.now = () => now;
  const batch = 'reply:local-update';
  await assert.rejects(h.send(key, ['one'], [], null, null, {
    dedupeKey: batch, ack: { through: 1, ref: 'demo' }
  }));
  h.snowlumaHealth.connected = true;
  await box.drain();
  assert.equal(saves, 1);
  const all = box.db.all.bind(box.db);
  let failures = 0;
  box.db.all = (sql, ...args) => {
    if (sql.includes('FROM meta')) {
      failures++;
      throw new Error('transient metadata failure');
    }
    return all(sql, ...args);
  };
  now += 61000;
  await box.drainOnce().catch(err => assert.match(err.message, /metadata failure/));
  assert.equal(failures, 1);
  assert.equal(box.needsReplyUpdate(batch), true);
  assert.equal(h.state.unread.length, 2);
  box.db.all = all;
  h.snowlumaHealth.connected = false;
  now += 61000;
  await box.drainOnce();
  assert.equal(box.needsReplyUpdate(batch), false);
  assert.equal(h.state.unread.length, 1);
  assert.equal(saves, 2);
  assert.equal(sends, 1);
});

test('an outstanding or uncertain tool send blocks automatic forwarding without claiming success', () => {
  for (const [body, isError, hold] of [
    [undefined, false, true], ['malformed', false, true],
    ['{"ok":false,"deliveryPending":true}', true, true],
    ['{"ok":false,"queued":1}', true, true],
    ['{"ok":false,"sent":1,"failed":1}', true, true],
    ['{"ok":false,"uncertain":1}', true, true],
    ['{"ok":false,"sent":0,"failed":1}', true, false],
    ['denied', true, false]
  ]) {
    const st = unreadPair();
    const f = sendToolFrames(st);
    f.call('sender');
    if (body !== undefined) f.result('sender', body, isError);
    assert.equal(f.sent, false);
    assert.equal(f.suppressForwarding(), hold);
    assert.equal(st.unread.length, 2);
  }
});

test('all five text routes distinguish unresolved transport from an explicit refusal', async () => {
  let response, header;
  const mcp = readFileSync(new URL('../mcp/qq-actions.js', import.meta.url), 'utf8').replaceAll('\r', '');
  const env = {
    crypto, agentHeaders: () => ({}), agentApiBase: () => 'http://fixture.invalid',
    fetch: async (_, options) => {
      header = options.headers['x-delivery-id'];
      if (response instanceof Error) throw response;
      return { ok: response.status === 200, status: response.status, json: async () => response.body };
    },
    errorText: (text, fallback) => text || fallback, serializeModelData: JSON.stringify
  };
  const api = new Function(...Object.keys(env), section('async function agentApi(', '\n}', mcp)
    + '\n} return agentApi')(...Object.values(env));
  const asError = new Function('serializeModelData', section('function sendToolError(', '\n}', mcp)
    + '\n} return sendToolError')(JSON.stringify);
  for (const route of ['/api/send/group', '/api/send/private', '/api/send/reply',
      '/api/fixture/send-message', '/api/fixture/send-burst']) {
    for (response of [new Error('timeout'), { status: 200, body: null }, { status: 502 },
        { status: 409, body: { ok: false, deliveryPending: true } },
        { status: 200, body: { ok: true, sent: 1, deliveryPending: true } },
        { status: 409, body: { ok: false, queued: 1 } }, { status: 409, body: { ok: false, uncertain: 1 } },
        { status: 200, body: { ok: false, sent: 1, failed: 1 } }]) {
      await assert.rejects(api(route), err => {
        const result = asError(err, 'send failed');
        assert.equal(result.isError, true);
        const f = sendToolFrames(unreadPair());
        f.call('pending');
        f.result('pending', result.content[0].text, result.isError);
        assert.equal(f.suppressForwarding(), true);
        assert.equal(f.sent, false);
        return err.deliveryPending === true;
      });
      assert.ok(header);
    }
    response = { status: 403, body: { ok: false, error: 'denied' } };
    await assert.rejects(api(route), err => {
      assert.ok(!err.deliveryPending && err.message === 'denied');
      const rejection = asError(err, 'send failed: ');
      const model = sendToolFrames(unreadPair());
      model.call('denied');
      model.result('denied', rejection.content[0].text, rejection.isError);
      assert.equal(model.suppressForwarding(), false);
      assert.equal(model.sent, false);
      return true;
    });
    response = { status: 200, body: { ok: true, key, sent: 1, failed: 0 } };
    assert.equal((await api(route)).sent, 1);
  }
});

test('a committed send is still confirmed if the database becomes unreadable immediately afterwards', async t => {
  const db = dbFor(t);
  const get = db.get.bind(db);
  let sends = 0, unreadable = false;
  db.get = (...args) => {
    if (unreadable) throw new Error('temporary read failure');
    return get(...args);
  };
  const box = new Outbox({
    db, deliver: async () => ({ message_id: ++sends }),
    onTerminal: () => { unreadable = true; }
  });
  const opts = { key, dedupeKey: 'confirmed-before-outage', payload: { text: 'sample' } };
  const result = await box.sendNow(opts);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'sent');
  unreadable = false;
  assert.equal((await box.sendNow(opts)).duplicate, true);
  assert.equal(sends, 1);
});

test('a no-op receipt update never confirms delivery', async t => {
  const db = dbFor(t);
  const run = db.run.bind(db);
  db.run = (sql, ...args) => sql.includes("SET state = 'sent'") ? { changes: 0 } : run(sql, ...args);
  let sends = 0;
  const box = new Outbox({ db, deliver: async () => ({ message_id: ++sends }) });
  const result = await box.sendNow({ key, dedupeKey: 'no-op', payload: { text: 'sample' } });
  assert.equal(result.ok, false);
  assert.equal(result.state, 'uncertain');
  assert.equal(box.get(result.id).state, 'uncertain');
  await box.drain();
  assert.equal(sends, 1);
});

function inboxWorker(t, handler, existing, privateRoute = inboundDependencies.privateRoute) {
  let time = Date.now();
  const inbox = existing ?? new Inbox({ db: dbFor(t), now: () => time });
  const cfg = { inboxReplayMaxAgeMs: 2000 };
  const state = { conversations: new Map() };
  const timers = [];
  const env = { ...inboundDependencies, privateRoute, inbox, cfg, STORAGE: cfg, storageCfg: () => cfg, inboundModeReady: true,
    crypto, state: { sessions: {} }, sessionPolicy: () => 'fixture', isSessionAllowedInCurrentMode: () => true, log: noop, socialV2: state, simulation: state,
    convKey: (kind, id) => kind + ':' + id, inboundDedupeKey, handleIncoming: handler,
    setTimeout: fn => { timers.push(fn); return { unref: noop }; } };
  const api = new Function(...Object.keys(env), inboundWorkerSource()
    + '\nreturn {processInbound, replayInbox, recordInbound, flushOnExit: exitSavers[0]}')( ...Object.values(env));
  const record = event => api.recordInbound('private', 1, event);
  return {
    inbox, state, record, replay: api.replayInbox, timers, flushOnExit: api.flushOnExit,
    live: event => api.processInbound('private', 1, event, record(event)),
    advance: ms => { time += ms; }
  };
}

test('exit signals: a real WAL writer cannot consume the input buffer before commit', t => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-lock-'));
  const file = join(root, 'fixture.db');
  const connections = new Set();
  function connect() {
    const db = openDatabase({ file });
    connections.add(db);
    return db;
  }
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const db = connect(), other = connect();
  const inbox = new Inbox({ db });
  const worker = inboxWorker(t, assert.fail, inbox);
  assert.equal(db.get('PRAGMA journal_mode').journal_mode, 'wal');
  db.exec('PRAGMA busy_timeout = 0');
  other.exec('BEGIN IMMEDIATE');
  try {
    for (let id = 1; id <= 256; id++) {
      const event = { message_id: id, user_id: 1, raw_message: 'fixture-' + id };
      assert.equal(worker.record(event).waiting, true);
      event.raw_message = 'changed';
    }
    assert.equal(worker.flushOnExit(), false);
    assert.equal(inbox.stats().total, 0);
  } finally { other.exec('ROLLBACK'); }
  // Allow for a slow test disk. One attempt is bounded, and an incomplete
  // attempt must report failure while retaining the rest in arrival order.
  let before = 0;
  while (before < 256) {
    const flushed = worker.flushOnExit();
    const saved = inbox.stats().total;
    assert.equal(flushed, saved === 256);
    assert.ok(saved > before);
    before = saved;
  }
  for (const c of [other, db]) { c.close(); connections.delete(c); }
  const next = new Inbox({ db: connect() });
  const restored = [...next.replayPages({ maxAgeMs: 600000 })].flat();
  assert.equal(restored.length, 256);
  for (const [i, row] of restored.entries()) {
    assert.equal(row.messageId, String(i + 1));
    assert.equal(row.payload.raw_message, 'fixture-' + (i + 1));
    assert.equal(next.record(row).duplicate, true);
  }
  assert.equal(next.stats().total, 256);
});

test('inbox message identity includes segment content and sender when gateway IDs are missing', () => {
  const event = { time: 5, user_id: 1, message: [{ type: 'text', data: { text: 'one', flag: 1 } }] };
  const hash = overrides => inboundDedupeKey('group', 1, { ...event, ...overrides });
  assert.notEqual(hash(), hash({ message: [{ type: 'text', data: { text: 'two', flag: 1 } }] }));
  assert.notEqual(hash(), hash({ user_id: 2 }));
  assert.equal(hash(), hash({ user_id: '1', message: [{ data: { flag: 1, text: 'one' }, type: 'text' }] }));
  assert.equal(hash({ message_id: -7 }), 'group:1:msg:-7');
  assert.equal(hash({ message_id: ' ', msg_id: -7 }), 'group:1:msg:-7');
  assert.notEqual(hash({ message_id: 0 }), hash({ message_id: 0, user_id: 2 }));
});

test('inbox expiry is terminal on reconnect as well as on startup, and releases retained data', async t => {
  for (const replayFirst of [false, true]) {
    let calls = 0;
    const h = inboxWorker(t, async () => { calls++; });
    const event = { message_id: 5 };
    h.record(event);
    h.advance(2001);
    if (replayFirst) await h.replay();
    await h.live(event);
    await h.replay();
    assert.equal(calls, 0);
    assert.equal(h.inbox.stats().unprocessed, 0);
    assert.equal(h.inbox.stats().expired, 1);
    assert.equal(h.inbox.stats().uncertain, 0);
    assert.equal(h.inbox.recent()[0].error, 'inbox:expired');
    assert.equal(pruneDatabase(h.inbox.db, { now: h.inbox.now() + 40 * 86400000 }).events, 1);
  }
});

test('inbox reconnect uses the original payload and honors previous unread persistence', async t => {
  const texts = [];
  const h = inboxWorker(t, async (_k, _id, event) => { texts.push(event.raw_message); });
  const first = { message_id: 7, raw_message: 'first' };
  h.record(first);
  await h.live({ ...first, raw_message: 'replacement' });
  assert.deepEqual(texts, ['first']);
  const second = { message_id: 8, raw_message: 'second' };
  h.record(second);
  h.state.conversations.set(key, { unread: [{ messageId: '8', isSelf: false }], recentMessages: [] });
  await h.live(second);
  assert.deepEqual(texts, ['first']);
  assert.equal(h.inbox.stats().unprocessed, 0);
  const third = { message_id: 9, raw_message: 'third' };
  h.record(third);
  h.state.conversations.set(key, { recentMessages: [{ messageId: '9', isSelf: true }] });
  await h.replay();
  assert.deepEqual(texts, ['first', 'third']);
});

test('inbox retryable failure stays pending, but a dispatch with an unknown outcome is never executed twice', async t => {
  const calls = [];
  const h = inboxWorker(t, async (_k, _id, event, _cfg, beforeDispatch) => {
    calls.push(event.message_id);
    if (calls.length === 1) throw Error('preparation failed');
    beforeDispatch?.();
    if (event.message_id === 2) throw Error('transport interrupted');
  });
  await h.live({ message_id: 1 });
  assert.equal(h.inbox.stats().unprocessed, 1);
  await h.live({ message_id: 2 });
  await h.replay();
  await h.live({ message_id: 2 });
  assert.deepEqual(calls, [1, 2, 1]);
  assert.equal(h.inbox.stats().unprocessed, 0);
  assert.equal(h.inbox.stats().uncertain, 1);
  assert.equal(h.inbox.recent()[0].error, 'inbox:uncertain');
});

test('inbox completion write failure cannot abandon a replay page or dispatch twice', async t => {
  const calls = [];
  const h = inboxWorker(t, async (_k, _id, event, _cfg, beforeDispatch) => {
    beforeDispatch?.();
    calls.push(event.message_id);
  });
  const mark = h.inbox.markProcessed.bind(h.inbox);
  h.inbox.markProcessed = (id, opts) => {
    if (id === 1) throw Error('simulated database outage');
    return mark(id, opts);
  };
  for (let id = 1; id <= 22; id++) h.record({ message_id: id });
  await h.replay();
  assert.equal(calls.length, 22);
  h.inbox.markProcessed = mark;
  const next = inboxWorker(t, async () => { calls.push('replayed'); }, h.inbox);
  await next.replay();
  assert.equal(calls.length, 22);
  assert.equal(h.inbox.stats().uncertain, 1);
  assert.equal(h.inbox.stats().unprocessed, 0);
});

test('inbox temporary database outage buffers one immutable event and cannot bypass deduplication', async t => {
  const seen = [];
  const h = inboxWorker(t, async (_k, _id, event, _cfg, beforeDispatch) => {
    beforeDispatch();
    seen.push(event.raw_message);
  });
  const db = h.inbox.db;
  const run = db.run.bind(db);
  db.run = (sql, ...params) => {
    if (sql.includes('INSERT INTO events')) throw Error('temporary write failure');
    return run(sql, ...params);
  };
  const event = { message_id: '7', raw_message: 'original' };
  await h.live(event);
  event.raw_message = 'replacement';
  await h.live(event);
  assert.deepEqual(seen, []);
  assert.equal(h.timers.length, 1);
  db.run = run;
  await h.timers.shift()();
  assert.deepEqual(seen, ['original']);
  await h.live(event);
  assert.deepEqual(seen, ['original']);
  assert.equal(h.inbox.stats().total, 1);
  assert.equal(h.inbox.stats().unprocessed, 0);
});

test('inbox retry after a database outage retains the original expiry deadline', async t => {
  let calls = 0;
  const h = inboxWorker(t, async () => { calls++; });
  const record = h.inbox.record.bind(h.inbox);
  h.inbox.record = () => { throw Error('temporary database failure'); };
  await h.live({ message_id: 1 });
  h.inbox.record = record;
  h.advance(2001);
  await h.timers.shift()();
  assert.equal(calls, 0);
  assert.equal(h.inbox.stats().expired, 1);
  assert.equal(h.inbox.stats().unprocessed, 0);
});

test('inbox retry remains scheduled if the first timer fires while draining a slow replay page', async t => {
  let release, signal;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { signal = resolve; });
  const calls = [];
  const h = inboxWorker(t, async (_k, _id, event) => {
    calls.push(event.message_id);
    if (calls.length === 1) throw Error('temporary');
    if (event.message_id === 2) {
      signal();
      await blocked;
    }
  });
  h.record({ message_id: 1 });
  h.record({ message_id: 2 });
  const sweep = h.replay();
  // If the worker rejects both rows before dispatch, fail with a useful
  // error instead of awaiting an event that can never arrive.
  const entered = await Promise.race([started.then(() => true), sweep.then(() => false)]);
  assert.equal(entered, true, 'replay returned before reaching the second handler');
  await h.timers.shift()();
  release();
  await sweep;
  assert.equal(h.timers.length, 1);
  await h.timers.shift()();
  assert.deepEqual(calls, [1, 2, 1]);
  assert.equal(h.inbox.stats().unprocessed, 0);
});

test('inbox slow live handler is not expired by a simultaneous startup scan', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = inboxWorker(t, async (_k, _id, _event, _cfg, beforeDispatch) => {
    beforeDispatch();
    await gate;
  });
  const work = h.live({ message_id: 4 });
  h.advance(2100);
  await h.replay();
  assert.equal(h.inbox.stats().unprocessed, 1);
  assert.equal(h.inbox.stats().expired, 0);
  release();
  await work;
  assert.equal(h.inbox.stats().uncertain, 0);
  assert.equal(h.inbox.stats().unprocessed, 0);
});

test('inner session setup uses the SDK workspace, rejects a different preset and rechecks cached sessions', async () => {
  let preset = 'chat', echo = 'standard', serial = 0;
  const created = [], renamed = [], followed = [], saved = [];
  const env = {
    cfg: {}, collectors: new Map(), innerSessions: new Set(), files: { session: 'fixture' },
    fs: { mkdirSync: noop, rmSync: noop }, path: { join: () => 'fixture' }, stateDir: 'fixture',
    readJson: () => null, writeJson: (_, value) => saved.push(value), log: noop, getRoleName: () => 'fixture',
    workspaceIdFromCreate, sessionIdFromCreate,
    resolvePresetName: () => preset, ensureChatModel: async () => 'ok', unwrap: x => x,
    api: {
      workspace: {
        create: async () => ({ created: true, workspace: { workspaceId: 'nested' } }),
        rename: async ({ workspaceId }) => renamed.push(workspaceId)
      },
      events: { follow: id => followed.push(id) },
      sessions: { create: async params => {
        created.push(params);
        return { sessionId: 'session-' + (++serial), agentPreset: echo };
      } }
    }
  };
  const setup = new Function(...Object.keys(env), 'let innerSessionId = null, innerSessionPreset = null;\n' +
    section('  async function ensureInnerSession(', '  // The provider may finish', inner) +
    'return () => ensureInnerSession(task => task);')(...Object.values(env));
  await assert.rejects(setup(), /preset/);
  assert.deepEqual(created[0], { workspaceId: 'nested', agentPreset: 'chat' });
  assert.deepEqual(renamed, ['nested']);
  assert.equal(saved.length + followed.length, 0);
  echo = preset;
  assert.equal(await setup(), 'session-2');
  assert.equal(await setup(), 'session-2');
  preset = '';
  await assert.rejects(setup(), /preset/);
  preset = echo = 'simulation';
  assert.equal(await setup(), 'session-3');
  assert.deepEqual(saved, [{ sessionId: 'session-2', preset: 'chat' }, { sessionId: 'session-3', preset: 'simulation' }]);
  assert.deepEqual([...env.innerSessions], ['session-3']);
  env.api.workspace.create = async () => ({ workspace: {} });
  preset = 'another';
  await assert.rejects(setup(), /workspace/);
  assert.equal(created.length, 3);
  env.api.workspace.create = async () => ({ workspace: { workspaceId: 'nested' } });
  env.api.sessions.create = async params => {
    preset = '';
    return { sessionId: 'late', agentPreset: params.agentPreset };
  };
  await assert.rejects(setup(), /preset/);
  assert.equal(saved.length, 2);
  assert.equal(followed.includes('late'), false);
});

test('reminder snapshot: only the next segment retries after a confirmed prefix and a definite rejection', async t => {
  const calls = [];
  const h = delivery(t, async ({ text }) => {
    calls.push(text);
    if (calls.length === 2) throw new Error('second rejected');
    return { message_id: calls.length };
  });
  h.cfg.split = ['first', 'second', 'third'];
  await h.handleReminderJob({ payload: { reminderId: h.reminder.id } });
  const parts = h.outbox.reminderParts('a');
  assert.deepEqual(parts.map(row => row.state), ['sent','pending','pending']);
  assert.deepEqual(calls, ['first', 'second']);
  assert.ok(parts[0].payload.outboxAttemptId);
  assert.notEqual(parts[0].payload.outboxAttemptId, parts[1].payload.outboxAttemptId);
  assert.equal(h.reminder.outboxAttemptId, parts[1].payload.outboxAttemptId);
  h.outbox.now = () => Date.now() + 600000;
  await h.outbox.drain();
  assert.deepEqual(calls, ['first', 'second', 'second', 'third']);
  assert.equal(h.outbox.reminderState('a'), 'sent');
  assert.equal(h.reminder.status, 'sent');
});

test('reminder snapshot: an incomplete or inconsistent pending batch is detected before sending its first part', async t => {
  for (const damage of ['lost-head','lost-tail','different-count','payload-id','payload-text','batch-id','wrong-digest']) {
    const calls = [];
    const h = delivery(t, async ({ text }) => { calls.push(text); return { message_id: 12 }; }, false);
    h.cfg.split = ['first','second'];
    await h.handleReminderJob({ payload: { reminderId: 'a' } });
    const box = h.outbox;
    const [first,last] = box.reminderParts('a');
    if (damage === 'lost-head') box.db.run('DELETE FROM outbox WHERE id=?', first.id);
    else if (damage === 'lost-tail') box.db.run('DELETE FROM outbox WHERE id=?', last.id);
    else {
      const updates = {
        'different-count': { partCount: 1 }, 'payload-id': { reminderId: 'b' },
        'payload-text': { text: 'different message' }, 'batch-id': { batch: 'reminder:b' },
        'wrong-digest': { digest: 'another batch' }
      };
      box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({ ...last.payload, ...updates[damage] }), last.id);
    }
    h.snowlumaHealth.connected = true;
    await box.drain();
    assert.equal(calls.length, 0, damage);
    const held = box.get(damage === 'lost-head' ? last.id : first.id);
    assert.equal(held.state, 'uncertain', damage);
    if (damage === 'lost-head') assert.equal(held.attempts, 0);
    assert.equal(h.reminder.status, 'pending', damage);
    await h.processDueReminders();
    assert.equal(calls.length, 0, damage);
  }
});

test('reminder snapshot: a mixed retry generation cannot dispatch a second segment', async t => {
  const calls = [];
  const h = delivery(t, async ({ text }) => {
    calls.push(text);
    if (text === 'second') throw new Error('second rejected');
    return { message_id: calls.length };
  });
  h.cfg.split = ['first', 'second'];
  await h.handleReminderJob({ payload: { reminderId: 'a' } });
  h.reminder.outboxAttemptId = h.outbox.reminderParts('a')[0].payload.outboxAttemptId;
  h.outbox.now = () => Date.now() + 600000;
  await h.outbox.drain();
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(h.outbox.reminderState('a'), 'uncertain');
  assert.equal(h.reminder.status, 'pending');
});

test('sticker storage: MCP distinguishes missing, partial and confirmed sticker edit receipts', async () => {
  const mcp = readFileSync(new URL('../mcp/qq-actions.js', import.meta.url), 'utf8').replaceAll('\r', '');
  let response;
  const env = {
    agentHeaders: () => ({}), agentApiBase: () => 'http://fixture.invalid',
    fetch: async (_, options) => {
      assert.equal(options.redirect, 'manual');
      if (response instanceof Error) throw response;
      return { ok: response.status === 200, ...response, json: async () => response.body };
    },
    errorText: (text, fallback) => text || fallback
  };
  const api = new Function(...Object.keys(env), section('async function agentApi(', '\n}', mcp)
    + '\n} return agentApi')(...Object.values(env));
  for (const kind of ['note', 'remark']) {
    const path = '/api/simulation/sticker-' + kind;
    for (response of [new Error('fixture-timeout'), { status: 200, body: null }, { status: 302 },
      { status: 200, body: { ok: true } }, { status: 502, body: { ok: false, remoteUpdated: null } },
      { status: 200, redirected: true, body: { ok: true, sticker: { id: 'x' } } }]) {
      await assert.rejects(api(path), kind === 'remark' ? /勿重复修改/ : /核对/);
    }
    response = { status: 403, body: { ok: false, error: 'disabled' } };
    await assert.rejects(api(path), /disabled/);
    response = { status: 200, body: { ok: true, sticker: { id: 'x' } } };
    assert.equal((await api(path)).sticker.id, 'x');
  }
  response = { status: 503, body: { ok: false, remoteUpdated: true, retryable: false } };
  await assert.rejects(api('/api/simulation/sticker-remark'), /QQ 已确认.*勿重复修改/);
  response = { status: 503, body: { ok: false, remoteUpdated: false, error: 'not writable' } };
  await assert.rejects(api('/api/simulation/sticker-remark'), /not writable/);
});

test('gateway receipt: MCP holds unresolved media and accepts only signed nonzero message receipts', async () => {
  const mcp = readFileSync(new URL('../mcp/qq-actions.js', import.meta.url), 'utf8').replaceAll('\r', '');
  let response, header;
  const env = {
    crypto, agentHeaders: () => ({}), agentApiBase: () => 'http://fixture.invalid',
    fetch: async (_, options) => {
      header = options.headers['x-delivery-id'];
      if (response instanceof Error) throw response;
      return { ok: response.status === 200, status: response.status, json: async () => response.body };
    },
    errorText: (text, fallback) => text || fallback
  };
  const api = new Function(...Object.keys(env), section('async function agentApi(', '\n}', mcp)
    + '\n} return agentApi')(...Object.values(env));
  const asError = new Function('serializeModelData', section('function sendToolError(', '\n}', mcp)
    + '\n} return sendToolError')(JSON.stringify);
  for (const route of ['send-image', 'send-sticker', 'send-voice']) {
    const path = '/api/simulation/' + route;
    for (response of [new Error('timeout'), { status: 200, body: null }, { status: 502 },
      { status: 200, body: { ok: true, sent: 1 } }, { status: 200, body: { ok: true, messageId: '0' } },
      { status: 200, body: { ok: true, messageId: [9] } }, { status: 409, body: { ok: false, uncertain: 1 } },
      { status: 200, body: { ok: true, messageId: 12, deliveryPending: true } }]) {
      await assert.rejects(api(path), error => {
        assert.equal(error.deliveryPending, true);
        const result = asError(error, 'fixture');
        assert.equal(JSON.parse(result.content[0].text).deliveryPending, true);
        return true;
      });
      assert.equal(header, undefined, 'direct media has no durable delivery id');
    }
    response = { status: 403, body: { ok: false, error: 'denied' } };
    await assert.rejects(api(path), error => !error.deliveryPending && error.message === 'denied');
    for (const messageId of [-8, '12']) {
      response = { status: 200, body: { ok: true, key, messageId } };
      assert.equal((await api(path)).messageId, messageId);
    }
  }
});

test('gateway receipt: MCP does not redirect send POSTs or retry a contradictory denial', async () => {
  const mcp = readFileSync(new URL('../mcp/qq-actions.js', import.meta.url), 'utf8').replaceAll('\r', '');
  let response;
  const redirects = [];
  const env = {
    crypto, agentHeaders: () => ({}), agentApiBase: () => 'http://fixture.invalid',
    fetch: async (_, options) => {
      redirects.push(options.redirect);
      return { ok: response.status === 200, ...response, json: async () => response.body };
    },
    errorText: (text, fallback) => text || fallback
  };
  const api = new Function(...Object.keys(env), section('async function agentApi(', '\n}', mcp)
    + '\n} return agentApi')(...Object.values(env));
  for (const route of ['send/private', 'send-burst', 'send-message', 'send-image', 'send-sticker', 'send-voice']) {
    const path = '/api/fixture/' + route;
    for (response of [
      { status: 307, body: { ok: false, error: 'moved' } },
      { status: 200, redirected: true, body: { ok: true, messageId: '3', sent: 1 } },
      { status: 422, body: { ok: false, messageId: '3', failed: 1 } }
    ]) {
      await assert.rejects(api(path, { method: 'POST', redirect: 'follow' }), e => e.deliveryPending === true);
      assert.equal(redirects.at(-1), 'manual');
    }
  }
  response = { status: 200, body: { ok: true } };
  assert.equal((await api('/api/status')).ok, true);
  assert.equal(redirects.at(-1), undefined);
  assert.equal(redirects.length, 19);
});

// Load the command functions without parsing argv or reading any real configuration.
test('operator voice: CLI confirms only an actual send receipt and never follows a redirect', async () => {
  const cli = readFileSync(new URL('../tools/send-voice.mjs', import.meta.url), 'utf8').replaceAll('\r', '');
  let response, direct, dryRun;
  const log = [], requests = [];
  const env = {
    Outbox, console: { log: s => log.push(s) }, fail: (s, code) => { throw Object.assign(new Error(s), { code }); },
    has: k => k === 'direct' ? direct : k === 'dry-run' && dryRun,
    positional: ['send', 'sample.wav', key], voiceDir: '.', num: () => undefined,
    val: (k, v) => v, describeAudio: () => 'fixture', resolveAudioSource: () => ({ path: 'sample.wav' }),
    resolveTarget: async () => ({ kind: 'private', key, id: '1' }), isAllowedKey: () => true,
    inspectAudio: async () => ({ ok: true }), httpUrl: 'http://fixture.invalid', accessToken: '',
    consoleToken: '', consolePort: 1234,
    fetch: async (_, options) => {
      requests.push(options);
      if (response instanceof Error) throw response;
      return { ok: response.status === 200, ...response,
        json: async () => response.body, text: async () => JSON.stringify(response.body) };
    }
  };
  const cmd = new Function(...Object.keys(env), section('async function onebot(', 'function allowedSet(', cli)
    + section('async function cmdSend()', '\n}', cli) + '\n} return cmdSend')(...Object.values(env));
  for (direct of [false, true]) {
    const good = direct ? { status: 'ok', retcode: 0, data: { message_id: '-32' } } : { ok: true, messageId: '-32' };
    for (response of [
      { status: 200, body: direct ? { status: 'ok', retcode: 0 } : { ok: true } },
      { status: 200, body: direct ? { status: 'failed', retcode: 7, data: good.data } : { ...good, deliveryPending: true } },
      { status: 200, body: direct ? { ...good, data: { message_id: 0 } } : { ...good, dryRun: true } },
      { status: 307, body: good }, { status: 503 }, new Error('timeout')
    ]) {
      log.length = requests.length = 0;
      await assert.rejects(cmd(), /待核对/);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].redirect, 'manual');
      assert.ok(!log.some(x => x.includes('已作为语音发出')));
    }
    response = direct ? { status: 200, body: { status: 'failed', retcode: 7 } }
      : { status: 422, body: { ok: false, failed: 1, error: 'explicit rejection' } };
    await assert.rejects(cmd(), e => !e.message.includes('待核对') && /拒绝|explicit rejection/.test(e.message));
    response = { status: 200, body: good };
    await cmd();
    assert.ok(log.some(x => x.includes('messageId=-32')));
  }
  direct = false;
  dryRun = true;
  response = { status: 200, body: { ok: true, dryRun: true } };
  log.length = 0;
  await cmd();
  assert.ok(log.some(x => x.includes('经桥接校验')));
  response = { status: 403, body: { ok: false, error: 'preview denied' } };
  await assert.rejects(cmd(), /preview denied/);
  response = { status: 200, body: { ok: true, messageId: 99 } };
  await assert.rejects(cmd(), /预览/);
  log.length = 0;
  response = new Error('offline');
  await cmd();
  assert.ok(log.some(x => x.includes('本地校验')));
  assert.ok(!log.some(x => x.includes('已作为语音发出')));
});

test('operator voice: console distinguishes uncertain, rejected, validated and sent', async () => {
  const page = readFileSync(new URL('../web/deck.html', import.meta.url), 'utf8').replaceAll('\r', '');
  let response;
  const requests = [];
  const fields = { voiceMsg: {}, voiceSendBtn: {}, voiceSendTarget: { value: key }, voiceSendDryRun: { checked: false } };
  const env = {
    voiceEntries: [{ name: 'sample.wav' }], localStorage: { getItem: () => '', setItem() {} }, prompt: () => 'fixture',
    document: { getElementById: id => fields[id], querySelector: () => ({ value: '0' }) },
    fetch: async (_, options) => {
      requests.push(options);
      if (response instanceof Error) throw response;
      return { ok: response.status === 200, ...response, json: async () => response.body };
    }
  };
  const send = new Function(...Object.keys(env), section('async function api(path, method', '\n}', page)
    + '\n}\n' + section('async function sendVoiceFromConsole()', '\n}', page)
    + '\n} return sendVoiceFromConsole')(...Object.values(env));
  const ok = { ok: true, messageId: -8 };
  for (response of [{ status: 200, body: { ok: true } }, { status: 200, body: { ...ok, messageId: [8] } },
    { status: 307, body: ok }, { status: 500, body: ok }, { status: 200, body: { ...ok, dryRun: true } },
    { status: 409, body: { ok: false, deliveryPending: true } }, new Error('timeout')]) {
    requests.length = 0;
    await send();
    assert.match(fields.voiceMsg.textContent, /待核对/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].redirect, 'manual');
  }
  response = { status: 422, body: { ok: false, failed: 1, error: 'explicit rejection' } };
  await send();
  assert.match(fields.voiceMsg.textContent, /explicit rejection/);
  requests.length = 0;
  response = { status: 401, body: { ok: false } };
  await send();
  assert.equal(requests.length, 1, 'refreshing credentials must not replay a send');
  assert.match(fields.voiceMsg.textContent, /未通过认证/);
  requests.length = 0;
  response = { status: 200, body: ok };
  await Promise.all([send(), send()]);
  assert.equal(requests.length, 1, 'double click must not start a second send');
  assert.equal(fields.voiceSendBtn.disabled, false);
  assert.match(fields.voiceMsg.textContent, /messageId=-8/);
  fields.voiceSendDryRun.checked = true;
  await send();
  assert.doesNotMatch(fields.voiceMsg.textContent, /已发出|校验通过/);
  response = { status: 200, body: { ok: true, dryRun: true } };
  await send();
  assert.match(fields.voiceMsg.textContent, /校验通过/);
});

test('inbox reconnect respects the pinned owner without consuming unrelated queued rows', async t => {
  let principal = '1';
  const calls = [];
  const route = createPrivateRoute('1', () => principal);
  const worker = inboxWorker(t, async (kind, id, event) => {
    calls.push([kind, String(id), event.message_id]);
  }, undefined, route);
  const event = { message_id: 71, message_type: 'private', user_id: 1, sender: { user_id: 1 }, raw_message: 'sample' };
  worker.record(event);
  principal = '2';
  await worker.replay();
  assert.deepEqual(calls, []);
  assert.equal(worker.inbox.stats().unprocessed, 1);
  principal = '1';
  await worker.replay();
  await worker.replay();
  assert.deepEqual(calls, [['private', '1', 71]]);
  assert.equal(worker.inbox.stats().unprocessed, 0);
  worker.record({ ...event, message_id: 72, message_type: 'group', group_id: 4 });
  await worker.replay();
  assert.equal(worker.inbox.stats().unprocessed, 1);
  assert.equal(calls.length, 1);
});
