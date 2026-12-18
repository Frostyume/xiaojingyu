import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../runtime/kernel/db.js';
import { createCompanionWorkspace, readPrivateCompanion, readCompanionState,
  companionGrantReply, companionRevokeReply } from '../runtime/kernel/workspace-companion.js';
import { createPauseWorkspace, readPrivatePause } from '../runtime/kernel/workspace-pause.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const connect = { op: 'companionConnect' }, read = { op: 'companionRead' };
const denied = { state: 'denied' };
const command = p => '授权陪伴 ' + p.code;
const meta = db => db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-companion*' ORDER BY key");

function fixture(t, db) {
  if (!db) {
    db = openDatabase({ file: ':memory:' });
    t.after(() => db.close());
  }
  const f = { db, principal: 'owner:12345', session: 'private:12345', at: Date.UTC(2026, 5, 1, 12), allowed: true, lock: true };
  let seq = 0;
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.options = { db, owner: () => f.principal, target: () => f.session, now: () => f.at, allowed: () => f.allowed };
  f.api = createCompanionWorkspace(f.options);
  f.current = () => readPrivateCompanion(db, f.principal, f.session);
  f.state = () => readCompanionState(db, f.principal, f.session);
  f.rpc = (body, peer = 'desk') => f.api.execute(peer, body, f.at + 8000, () => f.lock);
  f.save = (view, blocked, turn = f.turn()) => f.rpc({ op: 'companionSave', revision: view.revision, turn, blocked });
  f.start = () => {
    const grant = f.api.consent(command(f.rpc(connect)), f.at);
    f.id = grant.id;
    grant.committed();
    return f.rpc(read);
  };
  return f;
}

test('companion requires its own exact consent and a committed grant for the requesting peer', t => {
  const f = fixture(t);
  const p = f.rpc(connect);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000 });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  for (const text of ['授权主动通知 ' + p.code, '授权陪伴  ' + p.code, '授权陪伴 A' + p.code.slice(1),
    command(p) + '\n', '暂停陪伴']) assert.equal(f.api.consent(text, f.at).id, undefined);
  const grant = f.api.consent(command(p), f.at);
  assert.equal(grant.text, companionGrantReply);
  assert.match(grant.text, /主动搭话和自动追问.*原规则.*授权结束后设置仍保留/);
  assert.match(grant.id, /^[a-f0-9]{64}$/);
  assert.equal(f.api.active(grant.id), false);
  assert.deepEqual(f.rpc(read), p);
  grant.committed();
  assert.equal(f.api.active(grant.id), true);
  assert.deepEqual(f.rpc(read, 'other'), denied);
  const view = f.rpc(read);
  assert.deepEqual(view, { state: 'ready', until: f.at + 900000, revision: view.revision, blocked: null,
    updatedAt: 0, outcome: 'current' });
  assert.deepEqual(f.rpc({ op: 'companionClose' }), { state: 'closed' });
  assert.equal(f.api.active(grant.id), false);
  assert.deepEqual(meta(f.db), []);
});

test('only the three named blocks and explicit null are accepted', t => {
  const f = fixture(t);
  const view = f.start();
  const save = { op: 'companionSave', blocked: 'topic', revision: view.revision, turn: f.turn() };
  for (const blocked of [undefined, true, false, 0, 1, 'TOPIC', 'followUp', 'all', 'null', ['topic'], {}]) {
    assert.deepEqual(f.rpc({ ...save, blocked }), denied);
  }
  for (const input of [{ ...save, turn: 'A'.repeat(32) }, { ...save, revision: 'x' }, { ...save, paused: true },
    { ...save, op: 'pauseSave' }, { ...read, blocked: null }, { ...connect, owner: f.principal }]) {
    assert.deepEqual(f.rpc(input), denied);
  }
  assert.deepEqual(f.rpc(save, 'other'), denied);
  assert.deepEqual(f.rpc(read), view);
  assert.equal(f.current(), null);
  assert.deepEqual(meta(f.db), []);
});

test('stable owner-scoped scheduler revisions survive restart and distinguish same-ms edits and resumes', t => {
  const f = fixture(t);
  const initial = f.state();
  assert.deepEqual(initial, { blocked: null, revision: initial.revision });
  assert.match(initial.revision, /^[a-f0-9]{32}$/);
  assert.notEqual(initial.revision, readCompanionState(f.db, 'owner:22222', 'private:22222').revision);
  let view = f.save(f.start(), null);
  assert.equal(view.outcome, 'deleted');
  assert.deepEqual(meta(f.db), []);
  assert.deepEqual(initial, f.state());
  const seen = new Set([initial.revision]);
  for (const blocked of ['topic', 'followup', 'both', 'both', null, 'topic', null]) {
    const next = f.save(view, blocked);
    assert.deepEqual(next, { state: 'ready', until: view.until, revision: next.revision, blocked,
      updatedAt: blocked === null ? 0 : f.at, outcome: blocked === null ? 'deleted' : 'saved' });
    assert.notEqual(next.revision, view.revision);
    assert.equal(f.current(), blocked);
    const state = f.state();
    assert.deepEqual(state, { blocked, revision: state.revision });
    assert.match(state.revision, /^[a-f0-9]{32}$/);
    assert.equal(seen.has(state.revision), false);
    assert.notEqual(state.revision, next.revision);
    seen.add(state.revision);
    const other = fixture(t, f.db);
    assert.deepEqual(other.state(), state);
    assert.equal(other.api.active(f.id), false);
    assert.deepEqual(other.rpc(read), denied);
    view = next;
  }
  const stamp = meta(f.db);
  assert.equal(stamp.length, 1);
  assert.match(stamp[0].key, /^whale-companion-generation:/);
  assert.doesNotMatch(JSON.stringify(stamp), /topic|both|followup|owner:|private:/);
  const resumed = f.state();
  assert.equal(f.save(view, null).outcome, 'deleted');
  assert.deepEqual(f.state(), resumed);
});

test('changes to proactive notifications do not grant companion access or invalidate its generation', t => {
  const f = fixture(t);
  const pause = createPauseWorkspace(f.options);
  const rpc = body => pause.execute('desk', body, f.at + 8000, () => true);
  const p = rpc({ op: 'pauseConnect' });
  const approval = pause.consent('授权主动通知 ' + p.code, f.at);
  approval.committed();
  assert.deepEqual(f.rpc(read), denied);
  assert.equal(f.api.active(approval.id), false);
  const save = f.save(f.start(), 'topic');
  const state = f.state();
  const page = rpc({ op: 'pauseRead' });
  assert.equal(rpc({ op: 'pauseSave', paused: true, revision: page.revision, turn: f.turn() }).outcome, 'saved');
  assert.deepEqual(f.state(), state);
  assert.equal(f.save(save, null).outcome, 'deleted');
  assert.equal(readPrivatePause(f.db, f.principal, f.session), true);
  assert.equal(pause.active(approval.id), true);
});

test('revocation, time rollback, permission loss and observed owner changes preserve the block', t => {
  const f = fixture(t);
  const view = f.save(f.start(), 'followup');
  const original = f.state();
  const revoke = f.api.consent('撤销陪伴', f.at);
  assert.deepEqual(revoke, { text: companionRevokeReply, id: revoke.id });
  assert.equal(f.api.active(f.id), false);
  assert.equal(f.api.active(revoke.id), true);
  assert.deepEqual(f.save(view, null), denied);
  const late = f.api.consent(command(f.rpc(connect)), f.at);
  assert.equal(f.api.active(revoke.id), false);
  f.at += 120000;
  late.committed();
  assert.deepEqual(f.rpc(read), denied);
  for (const change of [
    g => { g.at--; }, g => { g.allowed = false; }, g => { g.at += 900000; },
    g => g.api.observeOwner('owner:23456'), g => { g.session = 'private:23456'; },
  ]) {
    const g = fixture(t, f.db);
    const current = g.start();
    assert.equal(current.blocked, 'followup');
    change(g);
    g.api.expire();
    Object.assign(g, { allowed: true, session: 'private:12345', at: current.until - 900000 });
    assert.deepEqual(g.rpc(read), denied);
    assert.deepEqual(g.state(), original);
  }
});

test('broken storage and invalid session do not report a resumed state', t => {
  for (const key of ['whale-companion:*', 'whale-companion-generation:*']) {
    for (const sql of ['DELETE FROM meta WHERE key GLOB ?', "UPDATE meta SET value='bad' WHERE key GLOB ?"]) {
      const f = fixture(t);
      const view = f.save(f.start(), 'both');
      assert.equal(f.db.run(sql, key).changes, 1);
      const before = meta(f.db);
      assert.equal(f.current(), undefined);
      assert.equal(f.state(), undefined);
      assert.deepEqual(f.save(view, null), { state: 'unavailable' });
      assert.deepEqual(f.rpc(connect), { state: 'unavailable' });
      assert.deepEqual(meta(f.db), before);
    }
  }
  const f = fixture(t);
  assert.equal(readPrivateCompanion(f.db, 'owner:22222', f.session), undefined);
  assert.equal(readCompanionState(null, f.principal, f.session), undefined);
});

test('stale pages cannot undo a pause/resume round trip, replay turns or outlive the view', t => {
  const a = fixture(t), b = fixture(t, a.db);
  const original = a.start(), other = b.start();
  b.save(b.save(other, 'both'), null);
  const state = a.state(), turn = a.turn();
  const stale = a.save(original, 'both', turn);
  assert.equal(stale.outcome, 'stale');
  const replay = a.save(stale, 'topic', turn);
  assert.equal(replay.outcome, 'stale');
  assert.notEqual(replay.revision, stale.revision);
  a.at += 30000;
  assert.equal(a.save(replay, 'followup').outcome, 'stale');
  assert.deepEqual(a.state(), state);
});

test('loss of authority during a write rolls back both the setting and its generation', t => {
  for (const change of [
    f => { f.allowed = false; }, f => { f.lock = false; }, f => { f.at += 8000; },
    f => f.api.consent('撤销陪伴', f.at),
  ]) {
    const f = fixture(t);
    const view = f.save(f.start(), 'both');
    const before = f.state();
    const run = f.db.run.bind(f.db);
    f.db.run = (...args) => { const result = run(...args); change(f); return result; };
    assert.deepEqual(f.save(view, null), denied);
    assert.deepEqual(f.state(), before);
  }
});

test('private IPC requires its own peer and refuses a downgraded workspace', t => {
  const f = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-companion-'));
  t.after(() => {
    for (const name of [requestFile, answerFile]) fs.rmSync(path.join(dir, name), { force: true });
    fs.rmdirSync(dir);
  });
  const workspace = createTaskWorkspace({ ...f.options, historyAllowed: () => true, requireAuthorization: true });
  const page = createIdentity();
  const rpc = body => {
    const remote = workspace.publicKey(), nonce = f.turn();
    const request = page.seal(remote, { body, at: f.at, nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(request), { flag: 'wx' });
    workspace.poll(dir, () => true);
    const response = page.open(JSON.parse(fs.readFileSync(path.join(dir, answerFile), 'utf8')));
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  assert.deepEqual(rpc(read), denied);
  const p = rpc(connect);
  const approval = workspace.companionConsent(command(p), f.at);
  approval.committed();
  assert.equal(workspace.companionActive(approval.id), true);
  assert.deepEqual(rpc({ op: 'pauseRead' }), denied);
  const view = rpc(read);
  assert.equal(rpc({ op: 'companionSave', revision: view.revision, turn: f.turn(), blocked: 'topic' }).outcome, 'saved');
  assert.equal(f.current(), 'topic');
  workspace.companionObserveOwner('owner:54321');
  assert.deepEqual(rpc(read), denied);
  f.allowed = false;
  assert.deepEqual(rpc(connect), denied);
  assert.equal(f.current(), 'topic');
});
