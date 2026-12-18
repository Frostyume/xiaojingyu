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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-trust-'));
  t.after(() => {
    for (const name of [requestFile, answerFile]) fs.rmSync(path.join(dir, name), { force: true });
    fs.rmdirSync(dir);
  });
  const workspace = createTaskWorkspace({ ...f.options, historyAllowed: () => true, ...options });
  const page = createIdentity();
  let sequence = 0;
  f.workspace = workspace;
  f.rpc = body => {
    const remote = workspace.publicKey(), nonce = (++sequence).toString(16).padStart(32, '0');
    const request = page.seal(remote, { body, at: f.at, nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(request), { flag: 'wx' });
    workspace.poll(dir, () => true);
    const response = page.open(JSON.parse(fs.readFileSync(path.join(dir, answerFile), 'utf8')));
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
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
