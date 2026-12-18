import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { createQuietWorkspace, quietGrantReply, quietRevokeReply, readPrivateQuiet } from '../runtime/kernel/workspace-quiet.js';

const connect = { op: 'quietConnect' };
const read = { op: 'quietRead' };
const close = { op: 'quietClose' };
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };
const night = Object.freeze({ start: '23:30', end: '08:30' });
const allDay = Object.freeze({ start: '09:00', end: '09:00' });
const day = Object.freeze({ start: '09:00', end: '17:45' });
const command = p => '授权静默 ' + p.code;
const receipt = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{32}$/;
const meta = db => db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-quiet*' ORDER BY key");

function fixture(t, db) {
  if (!db) {
    db = openDatabase({ file: ':memory:' });
    t.after(() => db.close());
  }
  let seq = 0;
  const f = { db, principal: 'owner:12345', session: 'private:12345', at: 1800000000346, allowed: true, lock: true };
  f.api = createQuietWorkspace({ db, owner: () => f.principal, target: () => f.session,
    now: () => f.at, allowed: () => f.allowed });
  f.rpc = (body, peer = 'desk') => f.api.execute(peer, body, f.at + 8000, () => f.lock);
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.save = (view, rule, turn = f.turn()) => f.rpc({ op: 'quietSave', rule, revision: view.revision, turn });
  f.current = () => readPrivateQuiet(db, f.principal, f.session);
  f.start = () => {
    const pending = f.rpc(connect);
    assert.equal(pending.state, 'pending');
    const approval = f.api.consent(command(pending), f.at);
    assert.equal(approval.text, quietGrantReply);
    f.id = approval.id;
    approval.committed();
    const view = f.rpc(read);
    assert.equal(view.state, 'ready');
    return view;
  };
  return f;
}

test('a single peer and an exact owner consent, activated only after commit', t => {
  const f = fixture(t);
  assert.equal(f.current(), null);
  const p = f.rpc(connect);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000 });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'other'), denied);
  assert.deepEqual(f.rpc(close, 'other'), { state: 'closed' });
  for (const input of ['授权偏好 ' + p.code, '授权静默  ' + p.code, '授权静默\t' + p.code,
    '授权静默 A' + p.code.slice(1), command(p) + '\n', ' ' + command(p), '请' + command(p)]) {
    assert.equal(f.api.consent(input, f.at).id, undefined);
  }
  for (const stamp of [0, f.at + 1, f.at - 1000, f.at - 120000, NaN]) {
    assert.equal(f.api.consent(command(p), stamp).committed, undefined);
  }
  const approval = f.api.consent(command(p), Math.floor(f.at / 1000) * 1000);
  assert.match(approval.id, receipt);
  assert.match(approval.text, /每日待办订阅、项目关注委托和可选关怀.*显式提醒.*手动查询.*授权结束后规则仍保留/);
  assert.equal(f.api.active(approval.id), false);
  assert.deepEqual(f.rpc(read), p);
  approval.committed();
  assert.equal(f.api.active(approval.id), true);
  assert.deepEqual(f.save({ revision: f.turn() }, night), denied);
  const ready = f.rpc(read);
  assert.deepEqual(ready, { state: 'ready', until: f.at + 900000, revision: ready.revision,
    rule: null, updatedAt: 0, outcome: 'current' });
  assert.match(ready.revision, revision);
  f.at += 100;
  approval.committed();
  assert.deepEqual(f.rpc(connect), ready);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'other'), denied);
  assert.deepEqual(meta(f.db), []);
});

test('only strict complete HH:mm pairs or an explicit null can be written', t => {
  const f = fixture(t);
  const view = f.start();
  const save = { op: 'quietSave', rule: night, revision: view.revision, turn: f.turn() };
  for (const rule of [undefined, false, {}, [], '', { ...night, enabled: true }, { start: '09:00' },
    { ...night, start: '9:00' }, { ...night, start: ['09:00'] }, { ...night, end: '24:00' },
    { ...night, end: '23:60' }, { ...night, start: ' 09:00' }, { ...night, end: '01:00\n' },
    { ...night, end: '００:００' }, { ...night, start: 'secret' }]) {
    assert.deepEqual(f.rpc({ ...save, rule }), denied);
  }
  for (const body of [{ ...save, revision: '' }, { ...save, owner: f.principal },
    { ...save, turn: 'A'.repeat(32) }, { ...connect, resume: true }, { op: 'quietRemove' },
    { ...close, rule: night }, { ...read, turn: f.turn() }, { op: 'preferenceRead' }]) {
    assert.deepEqual(f.rpc(body), denied);
  }
  assert.deepEqual(f.rpc(save, 'other'), denied);
  assert.deepEqual(f.rpc(read), view);
  assert.deepEqual(meta(f.db), []);
});

test('repeat saves, overnight, daytime and all-day rules rotate revisions and survive a restart', t => {
  const f = fixture(t);
  let view = f.start();
  const until = view.until;
  let next = f.save(view, null);
  assert.equal(next.outcome, 'deleted');
  assert.notEqual(next.revision, view.revision);
  assert.deepEqual(meta(f.db), []);
  for (const rule of [night, night, day, allDay]) {
    view = next;
    f.at++;
    next = f.save(view, rule);
    assert.deepEqual(next, { state: 'ready', until, revision: next.revision, rule, updatedAt: f.at, outcome: 'saved' });
    assert.notEqual(next.revision, view.revision);
    assert.deepEqual(f.current(), rule);
    assert.deepEqual(f.rpc(read), { ...next, outcome: 'current' });
    assert.equal(meta(f.db).length, 2);
  }
  assert.doesNotMatch(JSON.stringify(meta(f.db)), /owner:|private:|desk|授权/);
  assert.deepEqual(f.rpc(close), { state: 'closed' });
  const restarted = fixture(t, f.db);
  restarted.at = f.at + 100;
  assert.equal(restarted.api.active(f.id), false);
  assert.deepEqual(restarted.rpc(read), denied);
  assert.deepEqual(restarted.current(), allDay);
  const fresh = restarted.start();
  const stale = restarted.save(next, day);
  assert.equal(stale.outcome, 'stale');
  assert.notEqual(stale.revision, fresh.revision);
  assert.deepEqual(stale.rule, allDay);
  const cleared = restarted.save(stale, null);
  assert.deepEqual(cleared, { state: 'ready', until: fresh.until, rule: null, updatedAt: 0,
    revision: cleared.revision, outcome: 'deleted' });
  assert.equal(restarted.current(), null);
  const records = meta(f.db);
  assert.equal(records.length, 1);
  assert.match(records[0].key, /^whale-quiet-generation:[a-f0-9]{64}$/);
  assert.match(records[0].value, /^[a-f0-9]{96}$/);
});

test('another writer cannot perform an undetected ABA even at one timestamp, including after clear', t => {
  const a = fixture(t), b = fixture(t, a.db);
  const original = a.start(), other = b.start();
  const before = b.save(b.save(other, night), null);
  const turn = a.turn();
  const stale = a.save(original, day, turn);
  assert.equal(stale.outcome, 'stale');
  assert.equal(stale.rule, null);
  const replay = a.save(stale, day, turn);
  assert.equal(replay.outcome, 'stale');
  assert.notEqual(replay.revision, stale.revision);
  assert.equal(a.current(), null);
  const current = a.save(replay, day);
  const back = b.save(before, night);
  assert.equal(back.outcome, 'stale');
  assert.deepEqual(back.rule, day);
  const repeated = b.save(b.save(back, night), day);
  assert.equal(current.updatedAt, repeated.updatedAt);
  assert.equal(a.save(current, null).outcome, 'stale');
  assert.deepEqual(a.current(), day);
});

test('revocation takes effect immediately, never cancels a saved rule and invalidates late approvals', t => {
  const f = fixture(t);
  const saved = f.save(f.start(), night);
  assert.equal(f.api.consent('撤销静默', f.at - 1000).id, undefined);
  assert.equal(f.api.active(f.id), true);
  f.at += 1000;
  const revoke = f.api.consent('撤销静默', f.at);
  assert.deepEqual(revoke, { text: quietRevokeReply, id: revoke.id });
  assert.match(revoke.id, receipt);
  assert.equal(f.api.active(f.id), false);
  assert.equal(f.api.active(revoke.id), true);
  assert.deepEqual(f.rpc(read), denied);
  assert.deepEqual(f.save(saved, null), denied);
  assert.deepEqual(f.current(), night);
  const p = f.rpc(connect);
  assert.equal(f.api.active(revoke.id), false);
  const delayed = f.api.consent(command(p), f.at);
  const last = f.api.consent('撤销静默', f.at);
  delayed.committed();
  assert.equal(f.api.active(delayed.id), false);
  assert.equal(f.api.active(last.id), true);
  f.at += 120000;
  assert.equal(f.api.active(last.id), false);
  assert.deepEqual(f.current(), night);
});

test('grant expiry, rollback, lost permission, owner or private session changes never revive access', t => {
  const db = fixture(t).db;
  for (const change of [
    f => { --f.at; }, f => { f.allowed = false; }, f => { f.session = 'private:99999'; },
    f => { f.principal = 'owner:99999'; f.session = 'private:99999'; },
    f => f.api.observeOwner('owner:99999'), f => f.api.reset(), f => { f.at += 900000; },
  ]) {
    const f = fixture(t, db);
    const view = f.start();
    change(f);
    f.api.expire();
    Object.assign(f, { at: view.until - 900000, allowed: true, principal: 'owner:12345', session: 'private:12345' });
    assert.deepEqual(f.rpc(read), denied);
    assert.equal(f.api.active(f.id), false);
  }
  const f = fixture(t, db);
  const pending = f.rpc(connect);
  const grant = f.api.consent(command(pending), f.at);
  f.at = pending.until;
  grant.committed();
  assert.deepEqual(f.rpc(read), denied);
  const saved = f.save(f.start(), allDay);
  f.at = saved.until;
  assert.deepEqual(f.rpc(read), denied);
  assert.deepEqual(f.current(), allDay);
});

test('owner and session binding isolate simultaneous rules and reject exchanged storage', t => {
  const a = fixture(t), b = fixture(t, a.db);
  a.save(a.start(), allDay);
  const source = meta(a.db).find(r => r.key.startsWith('whale-quiet:'));
  b.principal = 'owner:99999';
  assert.throws(() => b.current(), /无法核对私人静默规则/);
  assert.deepEqual(b.rpc(connect), denied);
  b.session = 'private:99999';
  assert.equal(b.current(), null);
  b.save(b.start(), day);
  assert.deepEqual(a.current(), allDay);
  assert.deepEqual(b.current(), day);
  const dest = meta(a.db).find(r => r.key.startsWith('whale-quiet:') && r.key !== source.key);
  a.db.run('UPDATE meta SET value=? WHERE key=?', source.value, dest.key);
  assert.throws(() => b.current(), /无法核对私人静默规则/);
  assert.deepEqual(b.rpc(read), unavailable);
  assert.deepEqual(a.current(), allDay);
  for (const [owner, target] of [['owner:0', 'private:0'], ['owner:001', 'private:001'],
    ['owner:12345', 'group:12345'], ['', 'private:'], [null, null]]) {
    assert.throws(() => readPrivateQuiet(a.db, owner, target), /无法核对私人静默规则/);
  }
});

test('a damaged or missing member of the storage pair never becomes a clear rule or gets overwritten', t => {
  for (const key of ['whale-quiet:*', 'whale-quiet-generation:*']) {
    for (const sql of ['DELETE FROM meta WHERE key GLOB ?', "UPDATE meta SET value='secret' WHERE key GLOB ?"]) {
      const f = fixture(t);
      const saved = f.save(f.start(), day);
      assert.equal(f.db.run(sql, key).changes, 1);
      const before = meta(f.db);
      assert.throws(() => f.current(), { message: '无法核对私人静默规则' });
      assert.deepEqual(f.save(saved, night), unavailable);
      assert.deepEqual(f.rpc(connect), unavailable);
      assert.deepEqual(meta(f.db), before);
    }
  }
  const broken = { get() { throw Error('secret'); } };
  assert.throws(() => readPrivateQuiet(broken, 'owner:1', 'private:1'), { message: '无法核对私人静默规则' });
});

test('view expiry is checked before writing and again before commit, never extending grant lifetime', t => {
  const f = fixture(t);
  const first = f.start();
  f.at += 30000;
  const fresh = f.rpc(read);
  assert.notEqual(fresh.revision, first.revision);
  const transaction = f.db.transaction.bind(f.db);
  f.at += 29999;
  f.db.transaction = fn => transaction(() => { ++f.at; return fn(); });
  const waited = f.save(fresh, night);
  assert.equal(waited.outcome, 'stale');
  assert.notEqual(waited.revision, fresh.revision);
  assert.deepEqual(meta(f.db), []);
  f.db.transaction = transaction;
  const run = f.db.run.bind(f.db);
  f.at += 29999;
  f.db.run = (...args) => { const result = run(...args); ++f.at; return result; };
  const rolledBack = f.save(waited, day);
  assert.equal(rolledBack.outcome, 'stale');
  assert.equal(rolledBack.rule, null);
  assert.deepEqual(meta(f.db), []);
  f.db.run = run;
  const saved = f.save(rolledBack, day);
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.until, first.until);
});

test('expired RPC, lock loss or withdrawal inside a transaction cannot leave either row behind', t => {
  for (const change of [
    f => { f.lock = false; }, f => { f.at += 8000; }, f => { f.allowed = false; },
    f => { f.api.consent('撤销静默', f.at); }, f => { f.api.observeOwner('owner:99999'); },
  ]) {
    for (const afterWrite of [false, true]) {
      const f = fixture(t);
      const view = f.start();
      if (afterWrite) {
        const run = f.db.run.bind(f.db);
        f.db.run = (...args) => { const result = run(...args); change(f); return result; };
      } else {
        const transaction = f.db.transaction.bind(f.db);
        f.db.transaction = fn => transaction(() => { change(f); return fn(); });
      }
      assert.deepEqual(f.save(view, night), denied);
      assert.deepEqual(meta(f.db), []);
    }
  }
});

test('an aborted delete preserves the previous rule and returns no database details', t => {
  const f = fixture(t);
  const saved = f.save(f.start(), night);
  const before = meta(f.db);
  f.db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON meta BEGIN SELECT RAISE(ABORT, 'secret'); END");
  assert.deepEqual(f.save(saved, null), unavailable);
  assert.deepEqual(meta(f.db), before);
  assert.deepEqual(f.current(), night);
  assert.equal(f.api.active(f.id), false);
});
