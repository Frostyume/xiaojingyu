import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { createPreferenceWorkspace, preferenceGrantReply, preferenceRevokeReply } from '../runtime/kernel/workspace-preference.js';

const connect = { op: 'preferenceConnect' };
const read = { op: 'preferenceRead' };
const close = { op: 'preferenceClose' };
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };
const command = pending => '授权偏好 ' + pending.code;
const revision = /^[a-f0-9]{32}$/;
const receipt = /^[a-f0-9]{64}$/;

function fixture(t, db) {
  if (!db) {
    db = openDatabase({ file: ':memory:' });
    t.after(() => db.close());
  }
  const f = { db, at: 1800000000346, principal: 'owner:12345', session: 'private:12345', allowed: true, lock: true };
  let seq = 0;
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.meta = () => db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-preference*' ORDER BY key");
  f.api = createPreferenceWorkspace({
    db, now: () => f.at, owner: () => f.principal, target: () => f.session, allowed: () => f.allowed,
  });
  f.rpc = (body, peer = 'desk') => f.api.execute(peer, body, f.at + 8000, () => f.lock);
  f.save = (view, style, turn = f.turn()) => f.rpc({ op: 'preferenceSave', revision: view.revision, style, turn });
  f.start = () => {
    const p = f.rpc(connect);
    assert.equal(p.state, 'pending');
    const consent = f.api.consent(command(p), f.at);
    assert.equal(consent.text, preferenceGrantReply);
    consent.committed();
    f.id = consent.id;
    return f.rpc(read);
  };
  return f;
}

test('one owner peer and one exact private command, with no grant before commit', t => {
  const f = fixture(t);
  const p = f.rpc(connect);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000 });
  assert.match(p.code, /^[0-9a-f]{12}$/);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'other'), denied);
  assert.deepEqual(f.rpc(close, 'other'), { state: 'closed' });
  for (const input of ['授权对话 ' + p.code, '授权偏好  ' + p.code, '授权偏好 A' + p.code.slice(1),
    '授权偏好\t' + p.code, command(p) + '\n', ' ' + command(p), '请' + command(p)]) {
    assert.equal(f.api.consent(input, f.at).id, undefined);
  }
  for (const stamp of [0, f.at + 1, f.at - 1000, f.at - 120000, NaN]) {
    assert.equal(f.api.consent(command(p), stamp).committed, undefined);
  }
  const grant = f.api.consent(command(p), Math.floor(f.at / 1000) * 1000);
  assert.match(grant.id, receipt);
  assert.match(grant.text, /自动用于.+DSH.+授权结束后偏好仍保留.+删除偏好/);
  assert.equal(f.api.active(grant.id), false);
  assert.deepEqual(f.rpc(read), p);
  assert.deepEqual(f.rpc(connect), p);
  grant.committed();
  assert.equal(f.api.active(grant.id), true);
  assert.deepEqual(f.save({ revision: f.turn() }, 'brief'), denied);
  const view = f.rpc(read);
  assert.deepEqual(view, { state: 'ready', until: f.at + 900000, style: 'default',
    revision: view.revision, updatedAt: 0, outcome: 'current' });
  assert.match(view.revision, revision);
  f.at += 9000;
  grant.committed();
  assert.deepEqual(f.rpc(connect), view);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'other'), denied);
  assert.deepEqual(f.meta(), []);
});

test('only fixed styles persist, same-style saves rotate, deletion leaves just an opaque generation', t => {
  const f = fixture(t);
  assert.equal(f.api.currentStyle(), 'default');
  let view = f.start();
  const until = view.until;
  const empty = f.save(view, 'default');
  assert.equal(empty.outcome, 'deleted');
  assert.notEqual(empty.revision, view.revision);
  assert.deepEqual(f.meta(), []);
  view = empty;
  for (const style of ['brief', 'brief', 'conclusion', 'steps']) {
    const saved = f.save(view, style);
    assert.deepEqual(saved, { state: 'ready', style, until, outcome: 'saved', updatedAt: f.at, revision: saved.revision });
    assert.notEqual(saved.revision, view.revision);
    assert.equal(f.api.currentStyle(), style);
    view = f.rpc(read);
    assert.deepEqual(view, { ...saved, outcome: 'current' });
    assert.equal(f.meta().length, 2);
  }
  assert.doesNotMatch(JSON.stringify(f.meta()), /owner:|private:|desk/);
  assert.equal(f.db.get('SELECT count(*) AS n FROM memory_facts').n, 0);
  assert.deepEqual(f.rpc(close), { state: 'closed' });
  const restarted = fixture(t, f.db);
  assert.equal(restarted.api.active(f.id), false);
  assert.deepEqual(restarted.rpc(read), denied);
  assert.equal(restarted.api.currentStyle(), 'steps');
  const fresh = restarted.start();
  assert.notEqual(fresh.revision, view.revision);
  const refreshed = restarted.save(view, 'brief');
  assert.equal(refreshed.outcome, 'stale');
  assert.notEqual(refreshed.revision, fresh.revision);
  const deleted = restarted.save(refreshed, 'default');
  assert.deepEqual(deleted, { state: 'ready', until: fresh.until, style: 'default', updatedAt: 0,
    revision: deleted.revision, outcome: 'deleted' });
  assert.equal(f.meta().length, 1);
  assert.match(f.meta()[0].key, /^whale-preference-generation:[a-f0-9]{64}$/);
  assert.match(f.meta()[0].value, revision);
  assert.equal(f.api.currentStyle(), 'default');
});

test('invalid fields, arbitrary strings and cross-peer attempts cannot mutate a preference', t => {
  const f = fixture(t);
  const view = f.start();
  const save = { op: 'preferenceSave', revision: view.revision, turn: f.turn(), style: 'brief' };
  for (const body of [
    { ...save, style: 'delete' }, { ...save, style: ' brief' }, { ...save, style: ['brief'] },
    { ...save, style: '请长期保留这段话' }, { ...save, turn: 'A'.repeat(32) },
    { ...save, revision: 'x' }, { ...save, owner: f.principal }, { ...read, turn: f.turn() },
    { ...save, goal: 'private' }, { ...connect, resume: true }, { op: 'preferenceRemove' },
  ]) assert.deepEqual(f.rpc(body), denied);
  assert.deepEqual(f.rpc(save, 'other'), denied);
  assert.deepEqual(f.rpc(read), view);
  assert.deepEqual(f.meta(), []);
});

test('turn replay and ABA via another writer cannot reuse a stale view even in one millisecond', t => {
  const a = fixture(t), b = fixture(t, a.db);
  const original = a.start(), before = b.start();
  const first = b.save(before, 'brief');
  const older = b.save(first, 'default');
  assert.equal(older.style, 'default');
  const turn = a.turn();
  const stale = a.save(original, 'steps', turn);
  assert.equal(stale.outcome, 'stale');
  assert.equal(stale.style, 'default');
  assert.notEqual(stale.revision, original.revision);
  const replay = a.save(stale, 'steps', turn);
  assert.equal(replay.outcome, 'stale');
  assert.notEqual(replay.revision, stale.revision);
  assert.equal(a.api.currentStyle(), 'default');
  const current = a.save(replay, 'steps');
  assert.equal(current.outcome, 'saved');
  const back = b.save(older, 'brief');
  assert.equal(back.outcome, 'stale');
  assert.equal(back.style, 'steps');
  const repeated = b.save(b.save(back, 'brief'), 'steps');
  assert.equal(repeated.updatedAt, current.updatedAt);
  assert.equal(a.save(current, 'default').outcome, 'stale');
  assert.equal(a.api.currentStyle(), 'steps');
});

test('management revocation is immediate and the short-lived receipt grants no read or write', t => {
  const f = fixture(t);
  const view = f.save(f.start(), 'brief');
  assert.equal(f.api.consent('撤销偏好', f.at - 1000).id, undefined);
  assert.equal(f.api.active(f.id), true);
  f.at += 1000;
  const revoke = f.api.consent('撤销偏好', f.at);
  assert.deepEqual(revoke, { text: preferenceRevokeReply, id: revoke.id });
  assert.match(revoke.id, receipt);
  assert.equal(f.api.active(f.id), false);
  assert.equal(f.api.active(revoke.id), true);
  assert.deepEqual(f.rpc(read), denied);
  assert.deepEqual(f.save(view, 'default'), denied);
  assert.equal(f.api.currentStyle(), 'brief');
  const second = f.api.consent('撤销偏好', f.at);
  assert.notEqual(second.id, revoke.id);
  assert.equal(f.api.active(revoke.id), false);
  const p = f.rpc(connect);
  assert.equal(f.api.active(second.id), false);
  const delayed = f.api.consent(command(p), f.at);
  const last = f.api.consent('撤销偏好', f.at);
  delayed.committed();
  assert.equal(f.api.active(delayed.id), false);
  assert.equal(f.api.active(last.id), true);
  f.at += 120000;
  assert.equal(f.api.active(last.id), false);
  assert.equal(f.api.currentStyle(), 'brief');
});

test('grant deadlines, clock rollback, permission, account and private target changes are final', t => {
  const db = fixture(t).db;
  for (const mutate of [
    f => { f.at--; }, f => { f.allowed = false; }, f => { f.session = 'private:99999'; },
    f => { f.principal = 'owner:22222'; f.session = 'private:22222'; }, f => f.api.observeOwner('owner:22222'),
    f => f.api.reset(), f => { f.at += 900000; },
  ]) {
    const f = fixture(t, db);
    f.start();
    const at = f.at;
    mutate(f);
    f.api.expire();
    Object.assign(f, { at, allowed: true, principal: 'owner:12345', session: 'private:12345' });
    assert.deepEqual(f.rpc(read), denied);
    assert.equal(f.api.active(f.id), false);
  }
  const f = fixture(t, db);
  const p = f.rpc(connect);
  const late = f.api.consent(command(p), f.at);
  f.at = p.until;
  late.committed();
  assert.deepEqual(f.rpc(read), denied);
  const view = f.save(f.start(), 'steps');
  f.at = view.until;
  assert.deepEqual(f.rpc(read), denied);
  assert.equal(f.api.currentStyle(), 'steps');
});

test('owner-bound storage, including a swapped record or malformed generation, fails safely', t => {
  const f = fixture(t);
  f.save(f.start(), 'conclusion');
  const source = f.meta().find(row => row.key.startsWith('whale-preference:'));
  const second = fixture(t, f.db);
  second.principal = 'owner:99999';
  assert.equal(second.api.currentStyle(), 'default');
  assert.deepEqual(second.rpc(connect), denied);
  second.session = 'private:99999';
  assert.equal(second.api.currentStyle(), 'default');
  second.save(second.start(), 'steps');
  assert.equal(f.api.currentStyle(), 'conclusion');
  const target = f.meta().find(row => row.key.startsWith('whale-preference:') && row.key !== source.key);
  f.db.run('UPDATE meta SET value=? WHERE key=?', source.value, target.key);
  assert.equal(second.api.currentStyle(), 'default');
  assert.deepEqual(second.rpc(read), unavailable);
  assert.equal(f.api.currentStyle(), 'conclusion');
  f.db.run("UPDATE meta SET value='broken' WHERE key GLOB 'whale-preference-generation:*'");
  assert.deepEqual(f.rpc(read), unavailable);
  assert.equal(f.api.currentStyle(), 'default');
  assert.deepEqual(f.rpc(connect), unavailable);
});

test('transaction rechecks the deadline and lease after waiting and rolls back after a mid-write change', t => {
  const f = fixture(t);
  const original = f.start();
  const transaction = f.db.transaction.bind(f.db);
  f.db.transaction = fn => transaction(() => { f.wait?.(); return fn(); });
  f.wait = () => { f.at += 8000; };
  assert.deepEqual(f.save(original, 'steps'), denied);
  f.wait = () => { f.lock = false; };
  assert.deepEqual(f.save(original, 'brief'), denied);
  assert.deepEqual(f.meta(), []);
  f.lock = true;
  f.wait = null;
  const run = f.db.run.bind(f.db);
  f.db.run = (...args) => {
    const result = run(...args);
    f.allowed = false;
    return result;
  };
  assert.deepEqual(f.save(original, 'brief'), denied);
  assert.deepEqual(f.meta(), []);
  f.allowed = true;
  assert.equal(f.api.active(f.id), false);
});

test('a 30-second view is checked under lock and through the write, without extending the grant', t => {
  const f = fixture(t);
  const original = f.start();
  f.at += 30000;
  const reread = f.rpc(read);
  assert.notEqual(reread.revision, original.revision);
  const transaction = f.db.transaction.bind(f.db);
  f.at += 29999;
  f.db.transaction = fn => transaction(() => { f.at++; return fn(); });
  const waited = f.save(reread, 'brief');
  assert.equal(waited.outcome, 'stale');
  assert.notEqual(waited.revision, reread.revision);
  assert.deepEqual(f.meta(), []);
  f.db.transaction = transaction;
  const run = f.db.run.bind(f.db);
  f.db.run = (...args) => { const result = run(...args); f.at++; return result; };
  f.at += 29999;
  const rolledBack = f.save(waited, 'steps');
  assert.equal(rolledBack.outcome, 'stale');
  assert.equal(rolledBack.style, 'default');
  assert.notEqual(rolledBack.revision, waited.revision);
  assert.deepEqual(f.meta(), []);
  f.db.run = run;
  const confirmed = f.save(rolledBack, 'steps');
  assert.equal(confirmed.outcome, 'saved');
  assert.equal(confirmed.until, original.until);
});

test('a failed write does not leave a new generation or leak SQL details', t => {
  const f = fixture(t);
  const saved = f.save(f.start(), 'brief');
  const before = f.meta();
  f.db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON meta BEGIN SELECT RAISE(ABORT, 'do-not-print'); END");
  assert.deepEqual(f.save(saved, 'default'), unavailable);
  assert.deepEqual(f.meta(), before);
  assert.equal(f.api.currentStyle(), 'brief');
  assert.equal(f.api.active(f.id), false);
});
