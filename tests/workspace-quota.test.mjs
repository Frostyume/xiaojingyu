import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { createQuotaWorkspace, quotaGrantReply, quotaRevokeReply, readPrivateQuota } from '../runtime/kernel/workspace-quota.js';
import { createQuietWorkspace, readPrivateQuiet } from '../runtime/kernel/workspace-quiet.js';

const connect = { op: 'quotaConnect' };
const read = { op: 'quotaRead' };
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };
const command = p => '授权打扰预算 ' + p.code;
const receipt = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{32}$/;
const midnight = new Date(2026, 4, 5).getTime();
const meta = db => db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-quota*' ORDER BY key");

function fixture(t, db) {
  if (!db) {
    db = openDatabase({ file: ':memory:' });
    t.after(() => db.close());
  }
  const f = { db, principal: 'owner:12345', session: 'private:12345', at: new Date(2026, 4, 4, 10, 0, 0, 256).getTime(),
    lock: true, allowed: true };
  let seq = 0;
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.options = { db, owner: () => f.principal, target: () => f.session, now: () => f.at, allowed: () => f.allowed };
  f.api = createQuotaWorkspace(f.options);
  f.current = () => readPrivateQuota(db, f.principal, f.session);
  f.rpc = (body, peer = 'desk') => f.api.execute(peer, body, f.at + 8000, () => f.lock);
  f.save = (view, limit, turn = f.turn()) => f.rpc({ op: 'quotaSave', revision: view.revision, turn, limit });
  f.start = () => {
    const request = f.rpc(connect);
    assert.equal(request.state, 'pending');
    const grant = f.api.consent(command(request), f.at);
    f.id = grant.id;
    grant.committed();
    const result = f.rpc(read);
    assert.equal(result.state, 'ready');
    return result;
  };
  f.delivery = (kind, state, message = '749', at = f.at) => {
    const id = 'c_' + f.turn().slice(-16);
    const marker = 'commitment:' + id + ':notify:v1';
    const payload = { type: 'commitment_notification', kind, owner: f.principal, target_session: f.session,
      commitment_id: id, dedupe_key: marker, text: 'privateText' };
    db.run("INSERT INTO outbox(key,kind,payload_json,dedupe_key,state,result_json,created_at,updated_at,sent_at) " +
      "VALUES (?,'commitment',?,?,?,?,?,?,?)", f.session, JSON.stringify(payload), marker, state,
      state === 'sent' ? JSON.stringify({ message_id: message }) : null, at, at, state === 'sent' ? at : null);
  };
  return f;
}

test('one peer and one literal owner command, independent from the quiet grant', t => {
  const f = fixture(t);
  const quiet = createQuietWorkspace(f.options);
  const q = quiet.execute('desk', { op: 'quietConnect' }, f.at + 8000, () => true);
  const p = f.rpc(connect);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000 });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  assert.equal(quiet.consent(command(p), f.at).id, undefined);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'other'), denied);
  assert.deepEqual(f.rpc({ op: 'quotaClose' }, 'other'), { state: 'closed' });
  for (const input of ['授权静默 ' + q.code, '授权打扰预算  ' + p.code, '授权打扰预算 A' + p.code.slice(1),
    '授权打扰预算\t' + p.code, command(p) + '\n', ' ' + command(p), '请' + command(p)]) {
    assert.equal(f.api.consent(input, f.at).id, undefined);
  }
  for (const stamp of [0, f.at + 1, f.at - 1000, f.at - 120000, NaN]) {
    assert.equal(f.api.consent(command(p), stamp).committed, undefined);
  }
  const grant = f.api.consent(command(p), Math.floor(f.at / 1000) * 1000);
  assert.match(grant.id, receipt);
  assert.equal(grant.text, quotaGrantReply);
  assert.match(grant.text, /每日待办订阅、项目关注委托和可选关怀.*待确认.*显式提醒.*手动查询.*授权结束后预算仍保留/);
  assert.equal(f.api.active(grant.id), false);
  assert.deepEqual(f.rpc(read), p);
  grant.committed();
  assert.deepEqual(f.save({ revision: f.turn() }, 2), denied);
  const view = f.rpc(read);
  assert.deepEqual(view, { state: 'ready', until: f.at + 900000, revision: view.revision, limit: null, updatedAt: 0,
    outcome: 'current', usage: { day: '2026-05-04', used: 0, reserved: 0, at: f.at, until: midnight } });
  assert.match(view.revision, revision);
  assert.equal(quiet.active(grant.id), false);
  assert.equal(f.api.active(grant.id), true);
  assert.deepEqual(meta(f.db), []);
  const other = quiet.consent('授权静默 ' + q.code, f.at);
  other.committed();
  assert.equal(f.api.active(other.id), false);
  quiet.consent('撤销静默', f.at);
  assert.deepEqual(f.rpc(read), view);
});

test('zero is an active limit; repeated saves rotate and clearing removes only the content', t => {
  const f = fixture(t);
  let view = f.start();
  const until = view.until;
  const empty = f.save(view, null);
  assert.equal(empty.outcome, 'deleted');
  assert.deepEqual(meta(f.db), []);
  view = empty;
  for (const limit of [99, 1, 0, 0]) {
    f.at++;
    const result = f.save(view, limit);
    assert.deepEqual(result, { state: 'ready', limit, revision: result.revision, until, updatedAt: f.at, outcome: 'saved',
      usage: { day: '2026-05-04', used: 0, reserved: 0, at: f.at, until: midnight } });
    assert.notEqual(result.revision, view.revision);
    assert.equal(f.current(), limit);
    assert.equal(meta(f.db).length, 2);
    view = result;
  }
  assert.deepEqual(f.rpc({ op: 'quotaClose' }), { state: 'closed' });
  const next = fixture(t, f.db);
  next.at = f.at + 1;
  assert.deepEqual(next.rpc(read), denied);
  assert.equal(next.current(), 0);
  const fresh = next.start();
  assert.equal(fresh.limit, 0);
  const stale = next.save(view, 9);
  assert.equal(stale.outcome, 'stale');
  const cleared = next.save(stale, null);
  assert.equal(cleared.updatedAt, 0);
  assert.equal(cleared.limit, null);
  assert.equal(cleared.outcome, 'deleted');
  assert.equal(next.current(), null);
  assert.equal(meta(f.db).length, 1);
  assert.match(meta(f.db)[0].key, /^whale-quota-generation:[a-f0-9]{64}$/);
  assert.match(meta(f.db)[0].value, /^[a-f0-9]{96}$/);
});

test('malformed limit, extra fields, wrong operation and wrong peer cannot change a rule', t => {
  const f = fixture(t);
  const original = f.start();
  const save = { op: 'quotaSave', limit: 1, revision: original.revision, turn: f.turn() };
  for (const limit of [undefined, '', '1', false, [], {}, -1, 100, 0.5, Infinity, NaN]) {
    assert.deepEqual(f.rpc({ ...save, limit }), denied);
  }
  for (const input of [{ ...save, turn: 'A'.repeat(32) }, { ...save, revision: 'x' }, { ...save, usage: {} },
    { ...save, op: 'quietSave' }, { ...read, limit: 1 }, { ...connect, owner: f.principal }, { op: 'quotaDelete' }]) {
    assert.deepEqual(f.rpc(input), denied);
  }
  assert.deepEqual(f.rpc(save, 'other'), denied);
  assert.deepEqual(f.rpc(read), original);
  assert.equal(f.current(), null);
});

test('actual usage counts, unsettled reservations and private details stay separate from the limit', t => {
  const f = fixture(t);
  const original = f.start();
  f.delivery('today_digest', 'sent');
  f.delivery('github_watch', 'sent');
  f.delivery('optional_followup', 'uncertain');
  f.delivery('optional_followup', 'sending');
  f.delivery('github_watch', 'sent', '0');
  f.delivery('explicit_reminder', 'sent');
  f.delivery('github_watch', 'pending');
  f.delivery('optional_followup', 'sent', 234, new Date(2026, 4, 3, 22).getTime());
  const view = f.rpc(read);
  assert.deepEqual(view.usage, { day: '2026-05-04', used: 2, reserved: 3, at: f.at, until: midnight });
  assert.doesNotMatch(JSON.stringify(view), /privateText|owner:|private:|message_id/);
  assert.equal(view.revision, original.revision);
  const lower = f.save(view, 1);
  assert.deepEqual(lower.usage, view.usage);
  assert.deepEqual(f.save(lower, null).usage, view.usage);
  const other = fixture(t, f.db);
  other.principal = 'owner:45678';
  other.session = 'private:45678';
  assert.equal(other.start().usage.used, 0);
  assert.equal(other.rpc(read).usage.reserved, 0);
});

test('usage unavailable does not disable editing or imply a zero count', t => {
  const f = fixture(t);
  f.db.all = () => { throw Error('private failure'); };
  const view = f.start();
  assert.equal(view.usage, null);
  const saved = f.save(view, 0);
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.usage, null);
  assert.equal(f.current(), 0);
});

test('midnight expires the old view and resets daily counts without removing the limit', t => {
  const f = fixture(t);
  f.at = midnight - 5;
  f.delivery('optional_followup', 'sent');
  const view = f.save(f.start(), 3);
  assert.equal(view.usage.used, 1);
  assert.equal(view.usage.until, midnight);
  f.at = midnight;
  const next = f.save(view, null);
  assert.equal(next.outcome, 'stale');
  assert.notEqual(next.revision, view.revision);
  assert.equal(next.limit, 3);
  assert.equal(next.until, view.until);
  assert.deepEqual(next.usage, { day: '2026-05-05', used: 0, reserved: 0, at: f.at,
    until: new Date(2026, 4, 6).getTime() });
  assert.equal(f.current(), 3);
});

test('same-time ABA, duplicate turn and a 30-second-old view cannot overwrite current state', t => {
  const a = fixture(t), b = fixture(t, a.db);
  const view = a.start();
  const other = b.save(b.save(b.start(), 0), null);
  const turn = a.turn();
  const stale = a.save(view, 2, turn);
  assert.equal(stale.outcome, 'stale');
  const replay = a.save(stale, 2, turn);
  assert.equal(replay.outcome, 'stale');
  assert.notEqual(stale.revision, replay.revision);
  const first = a.save(replay, 0);
  const later = b.save(other, 3);
  assert.equal(later.outcome, 'stale');
  b.save(b.save(later, 3), 0);
  assert.equal(a.save(first, null).outcome, 'stale');
  const current = a.rpc(read);
  a.at += 30000;
  assert.equal(a.save(current, 9).outcome, 'stale');
  assert.equal(a.current(), 0);
});

test('owner isolation, damaged data and receipt loss do not imply permission to overwrite', t => {
  const f = fixture(t);
  const saved = f.save(f.start(), 0);
  const next = fixture(t, f.db);
  next.principal = 'owner:22222';
  assert.throws(() => next.current(), /无法核对每日打扰预算/);
  next.session = 'private:22222';
  assert.equal(next.current(), null);
  next.save(next.start(), 9);
  assert.equal(f.current(), 0);
  const first = meta(f.db).find(row => row.value.includes('"limit":0'));
  f.db.run('DELETE FROM meta WHERE key=?', first.key);
  const before = meta(f.db);
  assert.throws(() => f.current(), /无法核对每日打扰预算/);
  assert.deepEqual(f.save(saved, 1), unavailable);
  assert.deepEqual(f.rpc(connect), unavailable);
  assert.deepEqual(meta(f.db), before);
  assert.equal(next.current(), 9);
});

test('the editing grant ends independently from the saved rule and revocation receipt', t => {
  const f = fixture(t);
  const saved = f.save(f.start(), 1);
  assert.equal(f.api.consent('撤销打扰预算', f.at - 1000).id, undefined);
  const revoke = f.api.consent('撤销打扰预算', f.at);
  assert.deepEqual(revoke, { text: quotaRevokeReply, id: revoke.id });
  assert.match(revoke.id, receipt);
  assert.equal(f.api.active(f.id), false);
  assert.equal(f.api.active(revoke.id), true);
  assert.deepEqual(f.save(saved, 99), denied);
  const p = f.rpc(connect);
  assert.equal(f.api.active(revoke.id), false);
  const delayed = f.api.consent(command(p), f.at);
  f.at = p.until;
  delayed.committed();
  assert.deepEqual(f.rpc(read), denied);
  assert.equal(f.current(), 1);
  for (const change of [
    g => { g.at--; }, g => { g.allowed = false; }, g => { g.at += 900000; },
    g => g.api.observeOwner('owner:23456'), g => { g.session = 'private:23456'; },
  ]) {
    const g = fixture(t, f.db);
    const view = g.start();
    change(g);
    g.api.expire();
    Object.assign(g, { allowed: true, session: 'private:12345', at: view.until - 900000 });
    assert.deepEqual(g.rpc(read), denied);
    assert.equal(g.current(), 1);
  }
});

test('authorization and lease loss inside the transaction roll back the entire setting', t => {
  for (const change of [
    f => { f.allowed = false; }, f => { f.lock = false; }, f => { f.at += 8000; },
    f => f.api.consent('撤销打扰预算', f.at),
  ]) {
    const f = fixture(t);
    const view = f.save(f.start(), 2);
    const before = meta(f.db);
    const run = f.db.run.bind(f.db);
    f.db.run = (...args) => { const result = run(...args); change(f); return result; };
    assert.deepEqual(f.save(view, 0), denied);
    assert.deepEqual(meta(f.db), before);
    assert.equal(f.current(), 2);
  }
});

test('the original quiet v1 storage and grants remain independent after the shared storage refactor', t => {
  const f = fixture(t);
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const tag = hash(['private-quiet-v1', f.principal, f.session]);
  const key = 'whale-quiet:' + tag;
  const rule = { start: '23:30', end: '08:30' };
  const raw = JSON.stringify({ ...rule, updatedAt: f.at });
  const epoch = 'a'.repeat(32);
  f.db.run('INSERT INTO meta(key,value) VALUES (?,?)', key, raw);
  f.db.run('INSERT INTO meta(key,value) VALUES (?,?)', 'whale-quiet-generation:' + tag, epoch + hash([key, epoch, raw]));
  assert.deepEqual(readPrivateQuiet(f.db, f.principal, f.session), rule);
  assert.equal(f.current(), null);
  f.save(f.start(), 0);
  assert.deepEqual(readPrivateQuiet(f.db, f.principal, f.session), rule);
  assert.equal(f.db.get('SELECT value FROM meta WHERE key=?', key).value, raw);
  assert.equal(f.current(), 0);
});
