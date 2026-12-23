import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const retiredTrustKey = 'workspace-trust-v1';

function pageFixture(t, options = {}) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, principal: 'owner:12345', session: 'private:12345', at: Date.UTC(2026, 5, 1, 12), allowed: true };
  f.options = { db, owner: () => f.principal, target: () => f.session, now: () => f.at, allowed: () => f.allowed };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-trust-'));
  const dir = path.join(base, 'synthetic', 'state');
  fs.mkdirSync(dir, { recursive: true });
  const keyDir = path.join(base, 'keys');
  fs.mkdirSync(keyDir, { recursive: true });
  const keyFile = path.join(keyDir, 'memory.key');
  fs.writeFileSync(keyFile, Buffer.alloc(32, 7));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const memoryOptions = { stateDir: dir, keyFile, checkKey: () => true };
  const workspace = createTaskWorkspace({ ...f.options, historyAllowed: () => true, memoryOptions, ...options });
  const page = createIdentity();
  let sequence = 0;
  f.workspace = workspace;
  f.rpcAs = (identity, body) => {
    const remote = workspace.publicKey(), nonce = (++sequence).toString(16).padStart(32, '0');
    const request = identity.seal(remote, { body, at: f.at, nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(request), { flag: 'wx' });
    workspace.poll(dir, () => true);
    const response = identity.open(JSON.parse(fs.readFileSync(path.join(dir, answerFile), 'utf8')));
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  f.rpc = body => f.rpcAs(page, body);
  return f;
}

test('every page connects directly, without any authorization code', t => {
  const f = pageFixture(t);
  for (const op of ['companionConnect', 'quietConnect', 'quotaConnect', 'pauseConnect', 'preferenceConnect']) {
    const view = f.rpc({ op });
    assert.equal(view.state, 'ready', op);
    assert.equal(view.code, undefined, op);
  }
});

test('resetAccess does not bring the authorization code flow back', t => {
  const f = pageFixture(t);
  assert.equal(f.rpc({ op: 'companionConnect' }).state, 'ready');
  f.workspace.resetAccess();
  assert.equal(f.rpc({ op: 'companionConnect' }).state, 'ready');
});

test('requireAuthorization restores the QQ code flow', t => {
  const f = pageFixture(t, { requireAuthorization: true });
  const pending = f.rpc({ op: 'companionConnect' });
  assert.equal(pending.state, 'pending');
  assert.match(pending.code, /^[a-f0-9]{12}$/);
});

test('unauthorized pages connect directly to ready for memory/preference/companion/pause/quiet/quota', t => {
  const ops = ['memoryConnect', 'preferenceConnect', 'companionConnect', 'pauseConnect', 'quietConnect', 'quotaConnect'];
  for (const op of ops) {
    const f = pageFixture(t);
    const view = f.rpc({ op });
    assert.equal(f.workspace.taskAccess, true, op);
    assert.equal(f.workspace.historyAccess, false, op);
    assert.equal(view.state, 'ready', op);
    assert.equal(view.outcome, 'current', op);
    assert.equal(view.code, undefined, op);
  }
  // requireAuthorization: true 时同一批 Connect 仍走未知授权码流程，严格路径未被弱化。
  for (const op of ['memoryConnect', 'preferenceConnect', 'quietConnect', 'quotaConnect', 'pauseConnect', 'companionConnect']) {
    const strict = pageFixture(t, { requireAuthorization: true });
    const pending = strict.rpc({ op });
    assert.equal(pending.state, 'pending', 'strict ' + op);
    assert.match(pending.code, /^[a-f0-9]{12}$/, 'strict ' + op);
  }
});

test('a second peer reconnects without a 15-minute busy self-lock across memory/preference/companion/pause/quiet/quota', t => {
  for (const op of ['memoryConnect', 'preferenceConnect', 'companionConnect', 'pauseConnect', 'quietConnect', 'quotaConnect']) {
    const f = pageFixture(t);
    const peerA = createIdentity();
    const peerB = createIdentity();
    const first = f.rpcAs(peerA, { op });
    assert.equal(first.state, 'ready', op + ' peer A first');
    // 另一 peer 命中 busy 后只重置该子模块并重放，不会落入 15 分钟授权窗口自锁。
    const second = f.rpcAs(peerB, { op });
    assert.equal(second.state, 'ready', op + ' peer B recovery');
    assert.equal(second.outcome, 'current', op + ' peer B outcome');
    assert.equal(second.code, undefined, op + ' peer B code');
    // 原 peer A 被单模块让位后同样可立即重新连接（无残留 busy）。
    const again = f.rpcAs(peerA, { op });
    assert.equal(again.state, 'ready', op + ' peer A reconnect');
    // 时间推过 15 分钟窗口界限并未被用到：同一毫秒时间点内即完成全部恢复。
    assert.equal(f.at, Date.UTC(2026, 5, 1, 12), op + ' 不依赖时间流逝');
  }
});

function commandFixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const cfg = { ownerQQ: '10001', simulation: { commitments: { enabled: true } } };
  const f = { db, cfg, time: new Date(2026, 11, 1, 10).getTime(), enabled: true, online: true, sent: [] };
  const now = () => f.time;
  f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
    f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
    return { message_id: String(f.sent.length) };
  } });
  f.service = bindOwnerCommitments({ cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox,
    available: () => f.enabled, quietDelay: () => 0, now });
  let sequence = 0;
  f.send = (text, event = {}) => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++sequence),
    event: { user_id: '10001', message_type: 'private', post_type: 'message', time: Math.floor(f.time / 1000),
      message: [{ type: 'text', data: { text } }], ...event } });
  f.trust = () => f.db.get('SELECT value FROM meta WHERE key=?', retiredTrustKey)?.value ?? null;
  return f;
}

test('the retired 信任此设备 / 撤销信任 phrases are no longer intercepted as commands', async t => {
  const f = commandFixture(t);
  for (const text of ['信任此设备', '撤销信任']) {
    assert.equal(await f.send(text), false, text);
    await f.outbox.drain(10);
    assert.equal(f.trust(), null, text);
    assert.deepEqual(f.sent, [], text);
  }
});
