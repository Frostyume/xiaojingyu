import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../runtime/kernel/db.js';
import { createPauseWorkspace, pauseGrantReply, pauseRevokeReply, readPrivatePause, readPauseState } from '../runtime/kernel/workspace-pause.js';
import { createQuietWorkspace, readPrivateQuiet } from '../runtime/kernel/workspace-quiet.js';
import { createQuotaWorkspace, readPrivateQuota } from '../runtime/kernel/workspace-quota.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const connect = { op: 'pauseConnect' };
const read = { op: 'pauseRead' };
const close = { op: 'pauseClose' };
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };
const command = p => '授权主动通知 ' + p.code;
const meta = db => db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-pause*' ORDER BY key");

function fixture(t, db) {
  if (!db) {
    db = openDatabase({ file: ':memory:' });
    t.after(() => db.close());
  }
  const f = { db, principal: 'owner:12345', session: 'private:12345', at: new Date(2026, 4, 4, 23, 59, 57, 250).getTime(),
    lock: true, allowed: true };
  let seq = 0;
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.options = { db, owner: () => f.principal, target: () => f.session, now: () => f.at, allowed: () => f.allowed };
  f.api = createPauseWorkspace(f.options);
  f.current = () => readPrivatePause(db, f.principal, f.session);
  f.state = () => readPauseState(db, f.principal, f.session);
  f.rpc = (body, peer = 'desk') => f.api.execute(peer, body, f.at + 8000, () => f.lock);
  f.save = (view, paused, turn = f.turn()) => f.rpc({ op: 'pauseSave', revision: view.revision, turn, paused });
  f.start = () => {
    const p = f.rpc(connect);
    const grant = f.api.consent(command(p), f.at);
    f.id = grant.id;
    grant.committed();
    return f.rpc(read);
  };
  return f;
}

test('only the exact active-notification consent activates one peer, after commit', t => {
  const f = fixture(t);
  const p = f.rpc(connect);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000 });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  assert.deepEqual(f.rpc(connect, 'other'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'other'), denied);
  assert.deepEqual(f.rpc(close, 'other'), { state: 'closed' });
  for (const text of ['授权静默 ' + p.code, '授权打扰预算 ' + p.code, '授权主动通知  ' + p.code,
    '授权主动通知 A' + p.code.slice(1), '授权主动通知\t' + p.code, command(p) + '\n', '暂停主动通知']) {
    assert.equal(f.api.consent(text, f.at).id, undefined);
  }
  for (const stamp of [0, f.at + 1, f.at - 1000, f.at - 120000, NaN]) {
    assert.equal(f.api.consent(command(p), stamp).committed, undefined);
  }
  const grant = f.api.consent(command(p), Math.floor(f.at / 1000) * 1000);
  assert.match(grant.id, /^[a-f0-9]{64}$/);
  assert.equal(grant.text, pauseGrantReply);
  assert.match(grant.text, /每日待办订阅、项目关注委托、可选关怀和生活管家.*七类推送.*显式提醒和手动查询.*授权结束后暂停状态仍保留/);
  assert.equal(f.api.active(grant.id), false);
  assert.deepEqual(f.rpc(read), p);
  grant.committed();
  assert.deepEqual(f.save({ revision: f.turn() }, true), denied);
  const view = f.rpc(read);
  assert.deepEqual(view, { state: 'ready', until: f.at + 900000, revision: view.revision, paused: null,
    updatedAt: 0, outcome: 'current' });
  assert.match(view.revision, /^[a-f0-9]{32}$/);
  assert.equal(f.api.active(grant.id), true);
  assert.deepEqual(meta(f.db), []);
});

test('strict boolean true or explicit null, no legacy one-task op, no arbitrary text', t => {
  const f = fixture(t);
  const view = f.start();
  const save = { op: 'pauseSave', paused: true, revision: view.revision, turn: f.turn() };
  for (const paused of [undefined, false, 0, 1, 'true', 'null', [], {}, 'secret']) {
    assert.deepEqual(f.rpc({ ...save, paused }), denied);
  }
  for (const input of [{ ...save, turn: 'A'.repeat(32) }, { ...save, revision: 'x' }, { ...save, resumedAt: 1 },
    { ...save, op: 'pause' }, { ...read, paused: true }, { ...connect, owner: f.principal }, { op: 'pauseResume' }]) {
    assert.deepEqual(f.rpc(input), denied);
  }
  assert.deepEqual(f.rpc(save, 'other'), denied);
  assert.deepEqual(f.rpc(read), view);
  assert.equal(f.current(), null);
  assert.deepEqual(meta(f.db), []);
});

test('real resume preserves the private cutoff across midnight and restart, never exposed to the client', t => {
  const f = fixture(t);
  const view = f.start();
  assert.deepEqual(f.state(), { paused: null, resumedAt: 0 });
  const unchanged = f.save(view, null);
  assert.equal(unchanged.outcome, 'deleted');
  assert.deepEqual(meta(f.db), []);
  const paused = f.save(unchanged, true);
  assert.deepEqual(paused, { state: 'ready', until: view.until, revision: paused.revision, paused: true,
    updatedAt: f.at, outcome: 'saved' });
  assert.deepEqual(f.state(), { paused: true, resumedAt: 0 });
  assert.equal(f.current(), true);
  f.at += 5000;
  const resumed = f.save(paused, null);
  assert.deepEqual(resumed, { state: 'ready', until: view.until, revision: resumed.revision, paused: null,
    updatedAt: 0, outcome: 'deleted' });
  const actual = f.at;
  assert.deepEqual(f.state(), { paused: null, resumedAt: actual });
  assert.equal(f.current(), null);
  const before = meta(f.db);
  assert.equal(before.length, 2);
  assert.doesNotMatch(JSON.stringify(before), /owner:|private:|desk|授权/);
  f.at += 2000;
  const again = f.save(resumed, null);
  assert.equal(again.updatedAt, 0);
  assert.notEqual(again.revision, resumed.revision);
  assert.deepEqual(meta(f.db), before);
  assert.deepEqual(f.rpc(close), { state: 'closed' });
  const restart = fixture(t, f.db);
  restart.at = f.at + 1;
  assert.equal(restart.api.active(f.id), false);
  assert.deepEqual(restart.rpc(read), denied);
  assert.deepEqual(restart.state(), { paused: null, resumedAt: actual });
  const fresh = restart.start();
  assert.equal(fresh.updatedAt, 0);
  assert.equal(Object.hasOwn(fresh, 'resumedAt'), false);
  const pausedAgain = restart.save(fresh, true);
  assert.deepEqual(restart.state(), { paused: true, resumedAt: 0 });
  restart.at += 1000;
  restart.save(pausedAgain, null);
  assert.deepEqual(restart.state(), { paused: null, resumedAt: restart.at });
});

test('pause and resume leave other settings and their authorization untouched', t => {
  const f = fixture(t);
  const start = (api, name, label, data) => {
    const rpc = body => api.execute('desk', body, f.at + 8000, () => true);
    const p = rpc({ op: name + 'Connect' });
    const consent = api.consent('授权' + label + ' ' + p.code, f.at);
    consent.committed();
    const view = rpc({ op: name + 'Read' });
    const saved = rpc({ op: name + 'Save', turn: f.turn(), revision: view.revision, ...data });
    assert.equal(saved.outcome, 'saved');
    return consent.id;
  };
  const rule = { start: '23:00', end: '08:30' };
  const quiet = createQuietWorkspace(f.options), quota = createQuotaWorkspace(f.options);
  const a = start(quiet, 'quiet', '静默', { rule });
  const b = start(quota, 'quota', '打扰预算', { limit: 0 });
  assert.deepEqual(f.rpc(read), denied);
  const saved = f.save(f.start(), true);
  assert.equal(f.api.active(a) || f.api.active(b), false);
  assert.equal(f.save(saved, null).outcome, 'deleted');
  assert.equal(quiet.active(a) && quota.active(b), true);
  assert.deepEqual(readPrivateQuiet(f.db, f.principal, f.session), rule);
  assert.equal(readPrivateQuota(f.db, f.principal, f.session), 0);
});

test('revocation, timeout, rollback, owner changes and permission loss do not resume a paused owner', t => {
  const f = fixture(t);
  const view = f.save(f.start(), true);
  const revoke = f.api.consent('撤销主动通知', f.at);
  assert.deepEqual(revoke, { text: pauseRevokeReply, id: revoke.id });
  assert.equal(f.api.active(f.id), false);
  assert.equal(f.api.active(revoke.id), true);
  assert.deepEqual(f.save(view, null), denied);
  assert.equal(f.current(), true);
  const p = f.rpc(connect);
  assert.equal(f.api.active(revoke.id), false);
  const late = f.api.consent(command(p), f.at);
  f.at = p.until;
  late.committed();
  assert.deepEqual(f.rpc(read), denied);
  for (const change of [
    g => { g.at--; }, g => { g.allowed = false; }, g => { g.at += 900000; },
    g => g.api.observeOwner('owner:23456'), g => { g.session = 'private:23456'; },
  ]) {
    const g = fixture(t, f.db);
    const current = g.start();
    assert.equal(current.paused, true);
    change(g);
    g.api.expire();
    Object.assign(g, { allowed: true, session: 'private:12345', at: current.until - 900000 });
    assert.deepEqual(g.rpc(read), denied);
    assert.equal(g.current(), true);
  }
});

test('uncertain, missing or owner-swapped storage cannot be read as an unpaused rule or overwritten', t => {
  for (const key of ['whale-pause:*', 'whale-pause-generation:*']) {
    for (const sql of ['DELETE FROM meta WHERE key GLOB ?', "UPDATE meta SET value='secret' WHERE key GLOB ?"]) {
      const f = fixture(t);
      const paused = f.save(f.start(), true);
      const saved = sql.startsWith('DELETE') ? f.save(paused, null) : paused;
      assert.equal(f.db.run(sql, key).changes, 1);
      const before = meta(f.db);
      assert.equal(f.current(), undefined);
      assert.equal(f.state(), undefined);
      assert.deepEqual(f.save(saved, null), unavailable);
      assert.deepEqual(f.rpc(connect), unavailable);
      assert.deepEqual(meta(f.db), before);
    }
  }
  const f = fixture(t);
  f.save(f.start(), true);
  assert.equal(readPrivatePause(f.db, 'owner:22222', f.session), undefined);
  assert.equal(readPrivatePause(f.db, 'owner:22222', 'private:22222'), null);
  assert.equal(readPauseState(null, f.principal, f.session), undefined);
});

test('replayed turns and stale revisions never restore an old pause or overwrite a newer resume', t => {
  const a = fixture(t), b = fixture(t, a.db);
  const original = a.start(), other = b.start();
  const current = b.save(b.save(other, true), null);
  const turn = a.turn();
  const stale = a.save(original, true, turn);
  assert.equal(stale.outcome, 'stale');
  const replay = a.save(stale, true, turn);
  assert.equal(replay.outcome, 'stale');
  assert.notEqual(replay.revision, stale.revision);
  assert.deepEqual(a.state(), { paused: null, resumedAt: a.at });
  a.at += 30000;
  assert.equal(a.save(replay, true).outcome, 'stale');
  assert.equal(b.save(current, true).outcome, 'saved');
  assert.equal(a.current(), true);
});

test('losing the lease or grant during resume rolls back both the pause and its cutoff', t => {
  for (const change of [
    f => { f.allowed = false; }, f => { f.lock = false; }, f => { f.at += 8000; },
    f => f.api.consent('撤销主动通知', f.at),
  ]) {
    const f = fixture(t);
    const view = f.save(f.start(), true);
    const before = meta(f.db);
    const run = f.db.run.bind(f.db);
    f.db.run = (...args) => { const result = run(...args); change(f); return result; };
    assert.deepEqual(f.save(view, null), denied);
    assert.deepEqual(meta(f.db), before);
    assert.deepEqual(f.state(), { paused: true, resumedAt: 0 });
  }
});

test('task workspace routes bare pause to one task and pauseSave to an independent grant', t => {
  const f = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-pause-'));
  t.after(() => {
    for (const name of [requestFile, answerFile]) fs.rmSync(path.join(dir, name), { force: true });
    fs.rmdirSync(dir);
  });
  let item = { id: 'c_1234567812345678', status: 'active', goal: 'synthetic', owner: f.principal,
    target_session: f.session, updated_at: f.at };
  const tasks = {
    get: id => id === item.id ? item : null, list: () => [item], goalStepView: () => null,
    deliveryInProgress: () => false, pause(id) {
      assert.equal(id, item.id);
      item = { ...item, status: 'paused' };
      return { ok: true, commitment: item };
    },
  };
  const workspace = createTaskWorkspace({ ...f.options, tasks, mine: task => task?.owner === f.principal,
    runCommand: fn => fn(), invalidate() {}, formatTime: () => '2026-05-04 23:59', requireAuthorization: true });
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
  const first = rpc({ op: 'connect' });
  workspace.consent('授权任务台 ' + first.code, f.at, '1').committed();
  const row = rpc({ op: 'list', page: 0 }).items[0];
  assert.deepEqual(rpc(read), denied);
  const p = rpc(connect);
  const approval = workspace.pauseConsent(command(p), f.at);
  approval.committed();
  assert.equal(workspace.pauseActive(approval.id), true);
  assert.equal(rpc({ op: 'pause', id: item.id, revision: row.revision, page: 0 }).result, 'saved');
  assert.equal(item.status, 'paused');
  assert.equal(f.current(), null);
  const view = rpc(read);
  assert.equal(rpc({ op: 'pauseSave', revision: view.revision, turn: f.turn(), paused: true }).outcome, 'saved');
  assert.equal(f.current(), true);
  workspace.pauseObserveOwner('owner:54321');
  assert.deepEqual(rpc(read), denied);
  assert.equal(f.current(), true);
});
