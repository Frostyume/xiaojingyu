import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answerFile, createIdentity, postRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { bindOwnerCommitments } from '../runtime/kernel/owner-commitments.js';
import { bridgeHarness } from './bridge-harness.mjs';

const owner = 'private:123';
const sessions = { [owner]: 'old-owner', 'group:456': 'old-group', 'private:999': 'old-other' };
const policy = JSON.stringify(['chat', 'qq-chat', null]);
const savedState = { sessions, sessionPolicies: { [owner]: policy, 'group:456': 'obsolete', 'private:999': 'obsolete' } };

async function fixture(t, managed = false, clock = Date) {
  const h = await bridgeHarness({
    config: { ownerPrivateTarget: 123, allow: { private: ['123'], groups: [] }, agentPreset: 'qq-chat' },
    savedState,
    globals: managed ? {
      Date: clock,
      process: { pid: process.pid, platform: process.platform, env: { WHALE_MANAGED_WEB: '1' }, uptime: () => 1 }
    } : {}
  });
  t.after(() => h.close());
  h.setMode('chat');
  return h;
}

test('fixed private route preserves foreign mappings without following, using or retiring them', async t => {
  const h = await fixture(t);
  await h.checkDsh();
  assert.equal(h.isDshReady(), true);
  for (const key of Object.keys(sessions)) {
    h.retireSession(key);
    assert.throws(() => h.disposeConversation(key, { scope: 'reset' }), /固定私聊/);
  }
  assert.deepEqual({ ...h.state.sessions }, sessions);
  assert.deepEqual({ ...h.state.sessionPolicies }, savedState.sessionPolicies);
  assert.deepEqual(h.calls.follows, []);
  await assert.rejects(h.ensureSession('group:456'));
  await assert.rejects(h.ensureSession('private:999'));
  const id = await h.ensureSession(owner);
  assert.equal(id, 'fixture-1');
  assert.equal(await h.ensureSession(owner), id);
  assert.deepEqual({ ...h.state.sessions }, { ...sessions, [owner]: id });
  assert.deepEqual(h.calls.follows, [id]);
  assert.ok(h.calls.models.every(call => call.sessionId === id));
  assert.deepEqual(h.calls.cancelled, []);
  assert.deepEqual(h.calls.archived, []);
  h.retireSession(owner);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.calls.cancelled, [id]);
  assert.deepEqual(h.calls.archived, [id]);
  assert.equal(h.state.sessions['group:456'], sessions['group:456']);
});

test('managed reconnect retains the live owner, child exit invalidates delivery and stale frames', async t => {
  const h = await fixture(t, true);
  let child = null;
  h.api.childLifetime = () => child?.signal ?? null;
  await assert.rejects(h.ensureSession(owner));
  assert.equal(h.calls.created.length, 0);
  child = new AbortController();
  const first = await h.ensureSession(owner);
  const guard = h.captureSendGuard(owner);
  const mux = async () => {
    let seen;
    h.api.events.mux = async function* (options, config, opened) {
      opened(new AbortController().signal);
      await h.checkDsh();
      seen = await h.ensureSession(owner);
      for (const sessionId of Object.values(sessions).concat(first)) {
        if (sessionId !== seen) yield { payload: { type: 'approval/requested', sessionId, eventId: 'stale', reason: 'old' } };
      }
    };
    await h.runMuxFixture();
    return seen;
  };
  assert.equal(await mux(), first);
  assert.equal(await mux(), first);
  guard();
  const forgotten = [];
  h.api.events.forget = id => forgotten.push(id);
  child.abort();
  assert.deepEqual(forgotten, [first]);
  assert.throws(guard);
  assert.equal(h.state.sessions[owner], first);
  child = new AbortController();
  assert.equal(await mux(), 'fixture-2');
  assert.deepEqual(h.calls.follows, [first, 'fixture-2']);
  assert.deepEqual(h.calls.cancelled, []);
  assert.deepEqual(h.calls.archived, []);
  assert.deepEqual(h.calls.sent, []);
  assert.deepEqual({ ...h.state.sessions }, { ...sessions, [owner]: 'fixture-2' });
});

test('a conflicting ID, late creation or change of owner cannot overwrite history or archive a foreign session', async t => {
  const h = await fixture(t, true);
  let child = new AbortController();
  h.api.childLifetime = () => child.signal;
  const receipt = sessionId => ({ result: { ok: true, value: { sessionId } } });
  for (const id of Object.values(sessions)) {
    h.api.sessions.create = async () => receipt(id);
    await assert.rejects(h.ensureSession(owner), /冲突/);
  }
  h.api.sessions.create = async () => {
    child.abort();
    child = new AbortController();
    return receipt('late');
  };
  await assert.rejects(h.ensureSession(owner));
  h.api.sessions.create = async () => {
    h.cfg.ownerQQ = 999;
    return receipt('revoked');
  };
  await assert.rejects(h.ensureSession(owner));
  assert.deepEqual({ ...h.state.sessions }, sessions);
  assert.deepEqual(h.calls.follows, []);
  assert.deepEqual(h.calls.cancelled, []);
  assert.deepEqual(h.calls.archived, []);
});

test('a stop receipt from an exited child cannot trigger archive on its successor', async t => {
  const h = await fixture(t, true);
  let child = new AbortController();
  h.api.childLifetime = () => child.signal;
  const id = await h.ensureSession(owner);
  h.api.stopSessionWork = async sessionId => {
    h.calls.cancelled.push(sessionId);
    child.abort();
    child = new AbortController();
  };
  h.retireSession(owner);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.calls.cancelled, [id]);
  assert.deepEqual(h.calls.archived, []);
});

function ownerMessage(id) {
  return { user_id: 123, self_id: 444, post_type: 'message', message_type: 'private', message_id: id,
    time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: 'synthetic question' } }] };
}

async function receive(h, event) {
  const record = h.recordInbound('private', 123, event);
  await h.processInbound('private', 123, event, record);
  return h.getInbox().get(record.id);
}

function expectBusy(h) {
  const refusal = {};
  assert.equal(h.supervisorStatus().promptWorkBusy, true);
  assert.equal(h.prepareGuardedRestart(refusal), false);
  assert.equal(refusal.reason, 'busy');
}

test('fixed owner reply prevents restart before turn/start and across stream loss, but resolves once on reconnect', async t => {
  const h = await fixture(t, true);
  const child = new AbortController();
  h.api.childLifetime = () => child.signal;
  const event = ownerMessage(7001);
  const row = await receive(h, event);
  assert.ok(row.processedAt && !row.error);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.supervisorStatus().queued, 0);
  expectBusy(h);
  const sessionId = h.state.sessions[owner];
  const start = { type: 'turn/start', data: { turn: 3 } };
  const text = { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'sample answer' }] } } };
  const end = { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } };
  const snapshot = (...records) => ({ type: 'session/snapshot', sessionId, snapshot: { records } });
  const stream = async (...frames) => {
    let drained = false;
    h.api.events.mux = async function* (_opts, _config, opened) {
      opened(new AbortController().signal);
      await h.checkDsh();
      for (const frame of frames) yield { payload: frame.type === 'session/snapshot' ? frame :
        { type: 'session/event', sessionId, event: frame } };
      drained = true;
    };
    await h.runMuxFixture();
    assert.equal(drained, true);
  };
  await stream(start);
  assert.equal(h.isDshReady(), false);
  expectBusy(h);
  await receive(h, event);
  await stream(snapshot(start, text), end);
  assert.equal(h.prepareGuardedRestart(), true);
  await stream(snapshot(start, text, end));
  await h.replayInbox();
  assert.equal(h.calls.prompts.length, 1);
  assert.deepEqual(h.calls.follows, [sessionId]);
  assert.deepEqual(h.calls.sent.filter(row => row.text === 'sample answer'), [{ kind: 'private', id: 123, text: 'sample answer' }]);
});

test('fixed private restart wait ends on child exit, loss of ownership or lease expiry without resubmission', async t => {
  for (const reason of ['child', 'owner', 'timeout']) {
    let now = Date.now();
    const h = await fixture(t, true, class extends Date { static now() { return now; } });
    const child = new AbortController();
    h.api.childLifetime = () => child.signal;
    await receive(h, ownerMessage(7002));
    expectBusy(h);
    if (reason === 'child') child.abort();
    if (reason === 'owner') h.cfg.ownerQQ = 999;
    if (reason === 'timeout') {
      now += 5 * 60000 - 1;
      expectBusy(h);
      now++;
    }
    assert.equal(h.supervisorStatus().promptWorkBusy, false, reason);
    assert.equal(h.prepareGuardedRestart(), true, reason);
    await h.replayInbox();
    assert.equal(h.calls.prompts.length, 1);
  }
});

for (const endpoint of ['workspace', 'sessions']) {
  for (const fault of ['connection refused', 'timeout', 'invalid receipt']) {
    test('fixed owner reconnect: ' + endpoint + '.create ' + fault, async t => {
      const h = await fixture(t, true);
      const child = new AbortController();
      h.api.childLifetime = () => child.signal;
      h.setReady(false);
      const event = ownerMessage(7031), original = await receive(h, event);
      assert.match(original.error, /^inbox:prompt:policy:/);
      assert.equal(h.calls.prompts.length, 0);

      // Readiness succeeded, but the first control call on the new session
      // fails before a conversation prompt can be submitted.
      const api = h.api[endpoint], create = api.create;
      let failures = 0;
      api.create = async () => {
        failures++;
        if (fault === 'invalid receipt') return { result: { ok: true, value: {} } };
        const code = fault === 'connection refused' ? 'ECONNREFUSED' : 'ETIMEDOUT';
        throw new TypeError('synthetic fetch failure', { cause: Object.assign(new Error(), { code }) });
      };
      h.setReady(true);
      try { await h.replayInbox(); } finally { api.create = create; }
      assert.equal(failures, 1);
      assert.equal(h.calls.prompts.length, 0);
      const first = h.getInbox().get(original.id);
      const retry = fault === 'connection refused';
      assert.equal(first.error, retry ? original.error : 'inbox:uncertain');
      assert.equal(first.processedAt == null, retry);
      assert.equal(first.createdAt, original.createdAt);

      h.setReady(false);
      h.setReady(true);
      await h.replayInbox();
      await h.replayInbox();
      const duplicate = ownerMessage(event.message_id);
      duplicate.message[0].data.text = 'changed on reconnect';
      const final = await receive(h, duplicate);
      assert.equal(final.id, original.id);
      assert.ok(final.processedAt);
      assert.equal(final.error, retry ? null : 'inbox:uncertain');
      assert.equal(h.calls.created.length, retry ? 1 : 0);
      assert.equal(h.calls.prompts.length, retry ? 1 : 0);
      if (retry) {
        assert.match(JSON.stringify(h.calls.prompts[0]), /synthetic question/);
        assert.doesNotMatch(JSON.stringify(h.calls.prompts[0]), /changed on reconnect/);
      }
    });
  }
}

test('only current fixed-session durable prompts fence restart; SQL failure cannot extend the replay window', async t => {
  let now = Date.now();
  const h = await fixture(t, true, class extends Date { static now() { return now; } });
  h.getInbox().now = () => now;
  const child = new AbortController();
  h.api.childLifetime = () => child.signal;
  await h.ensureSession(owner);
  h.setReady(false);
  const event = ownerMessage(7011), parked = await receive(h, event);
  assert.match(parked.error, /^inbox:prompt:session:/);
  assert.equal(h.supervisorStatus().queued, 0);
  expectBusy(h);
  await receive(h, event);
  assert.equal(h.calls.prompts.length, 0);
  const db = h.getTestDatabase(), get = db.get;
  let probes = 0;
  db.get = function (sql, ...args) {
    if (sql.includes('SELECT 1 FROM events WHERE id=?') && args[0] === parked.id) {
      probes++;
      throw Error('synthetic read unavailable');
    }
    return get.call(this, sql, ...args);
  };
  try {
    expectBusy(h);
    assert.ok(probes > 0 && probes <= 2);
    now += (h.cfg.storage.inboxReplayMaxAgeMs || 120000) + 1;
    assert.equal(h.supervisorStatus().promptWorkBusy, false);
    assert.equal(h.prepareGuardedRestart(), true);
  } finally { db.get = get; }
  h.setReady(true);
  await h.replayInbox();
  assert.equal(h.getInbox().get(parked.id).error, 'inbox:expired');
  assert.equal(h.calls.prompts.length, 0);
});

test('fixed prompt restarts release on session loss, never deliver twice, and do not block unbound durable rows', async t => {
  for (const path of ['first', 'replay', 'replace', 'owner']) {
    const h = await fixture(t, true);
    const child = new AbortController();
    h.api.childLifetime = () => child.signal;
    if (path !== 'first') await h.ensureSession(owner);
    h.setReady(false);
    const event = ownerMessage(7012), row = await receive(h, event);
    if (path === 'first') {
      assert.match(row.error, /^inbox:prompt:policy:/);
      assert.equal(h.prepareGuardedRestart(), true);
      continue;
    }
    expectBusy(h);
    if (path === 'replace') child.abort();
    if (path === 'owner') h.cfg.ownerQQ = 999;
    h.setReady(true);
    if (path !== 'replay') assert.equal(h.prepareGuardedRestart(), true);
    await h.replayInbox();
    await receive(h, event);
    assert.equal(h.calls.prompts.length, path === 'replay' ? 1 : 0);
    if (path === 'replay') expectBusy(h); // the accepted prompt now owns the restart fence
    if (path === 'replace') assert.equal(h.getInbox().get(row.id).error, 'inbox:cancelled');
  }
});

async function ownerWorkspace(t, memoryOptions) {
  const clock = { at: Date.now() };
  const now = () => clock.at;
  const h = await bridgeHarness({
    config: { ownerPrivateTarget: 123, simulation: { commitments: { enabled: true }, reminders: { enabled: true } } },
    globals: { Date: class extends Date { static now() { return now(); } },
      bindOwnerCommitments: options => bindOwnerCommitments({ ...options, now, memoryOptions, requireAuthorization: true }) },
  });
  const ws = h.getTestOwnerService().workspace, peer = createIdentity();
  t.after(() => { ws.dialogEndSync(); return h.close(); });
  h.setMode('simulation');
  h.setReady(false);
  const outbox = h.getOutbox();
  outbox.now = now;
  const dir = h.temp;
  let serial = 0;
  const rpc = body => {
    const nonce = (++serial).toString(16).padStart(32, '0');
    postRequest(dir, peer.seal(ws.publicKey(), { at: now(), nonce, body }));
    ws.poll(dir, () => true);
    const file = dir + '/' + answerFile;
    const response = peer.open(JSON.parse(fs.readFileSync(file, 'utf8')));
    fs.unlinkSync(file);
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  return { h, ws, clock, now, outbox, rpc };
}

async function paired(t) {
  const { h, ws, clock, now, outbox, rpc } = await ownerWorkspace(t);
  const p = rpc({ op: 'dialogConnect', dual: true });
  assert.equal(p.state, 'pending');
  ws.dialogConsent('授权对话双端 ' + p.code, now()).committed();
  assert.equal(rpc({ op: 'dialogRead' }).dialog.sync.state, 'active');
  assert.equal(h.prepareGuardedRestart(), true, 'an idle dual grant alone must not block restart');
  clock.at += 2000;
  const event = { ...ownerMessage(7013), time: Math.floor(now() / 1000) };
  const incoming = await receive(h, event);
  assert.ok(incoming.processedAt && !incoming.error);
  return { h, ws, clock, outbox, event, rpc };
}

test('paired QQ restart fence covers the desktop wait, in-flight inference and the durable placeholder until delivery', async t => {
  const { h, rpc, outbox, event } = await paired(t);
  expectBusy(h);
  const { inference } = rpc({ op: 'dialogPulse', model: true });
  assert.equal(inference.text, event.message[0].data.text);
  expectBusy(h);
  outbox.isReady = () => false;
  rpc({ op: 'dialogFinish', turn: inference.turn, text: 'synthetic private answer' });
  await outbox.chain;
  const row = h.getTestDatabase().get('SELECT state,payload_json FROM outbox ORDER BY id DESC LIMIT 1');
  assert.equal(row.state, 'pending');
  assert.doesNotMatch(row.payload_json, /synthetic/);
  expectBusy(h);
  outbox.isReady = () => true;
  await outbox.drain(10);
  assert.equal(h.calls.sent.filter(r => r.text === 'synthetic private answer').length, 1);
  assert.equal(h.supervisorStatus().promptWorkBusy, false);
  assert.equal(h.prepareGuardedRestart(), true);
  await receive(h, event);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(rpc({ op: 'dialogPulse', model: true }).inference, undefined);
});

test('paired QQ restart fence releases on timeout, revocation, loss of permission or expiry of the reply', async t => {
  for (const state of ['waiting', 'running', 'revoked', 'permission', 'expired']) {
    const { h, ws, rpc, outbox, clock } = await paired(t);
    expectBusy(h);
    const job = state !== 'waiting' && rpc({ op: 'dialogPulse', model: true }).inference;
    if (state === 'waiting' || state === 'running') {
      clock.at += state === 'waiting' ? 7000 : 35000;
      ws.publicKey(); // normal heartbeat produces a local timeout receipt
      await outbox.chain;
    } else {
      outbox.isReady = () => false;
      rpc({ op: 'dialogFinish', turn: job.turn, text: 'unsent private answer' });
      await outbox.chain;
      expectBusy(h);
      if (state === 'revoked') ws.dialogConsent('撤销双端对话', clock.at);
      if (state === 'permission') h.setMode('chat');
      if (state === 'expired') clock.at += 120000;
    }
    assert.equal(h.supervisorStatus().promptWorkBusy, false, state);
    assert.equal(h.prepareGuardedRestart(), true, state);
    outbox.isReady = () => true;
    await outbox.drain(10);
    assert.equal(h.calls.sent.some(row => row.text === 'unsent private answer'), false);
    assert.equal(h.calls.prompts.length, 0);
  }
});

for (const outcome of ['delivered', 'expired', 'revoked']) {
  test('owner memory restart fence protects only the approved pending answer until ' + outcome, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'whale-private-restart-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'repo', 'state'), keyFile = path.join(root, 'keys', 'memory.key');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.dirname(keyFile));
    fs.writeFileSync(keyFile, Buffer.alloc(32, 0x6a), { mode: 0o600 });
    const { h, ws, clock, now, outbox, rpc } = await ownerWorkspace(t, { stateDir, keyFile, checkKey: () => true });
    const request = rpc({ op: 'memoryConnect' });
    assert.equal(request.state, 'pending');
    ws.memoryConsent('授权记忆 ' + request.code, now()).committed();
    const saved = rpc({ op: 'memorySave', turn: 'a'.repeat(32), revision: rpc({ op: 'memoryRead' }).revision,
      id: '', text: '演练时喜欢薄荷茶', days: 7, kind: 'fact', sensitivity: 'private' });
    assert.equal(saved.outcome, 'saved');
    clock.at += 2000;
    const question = '周末喝什么？', answer = '可以试试薄荷茶。';
    const event = { ...ownerMessage(7014), time: Math.floor(now() / 1000),
      message: [{ type: 'text', data: { text: '用私人记忆回答 ' + question } }] };
    assert.equal(h.getTestOwnerService().captureMemoryQuestion({
      kind: 'private', key: owner, messageId: String(event.message_id), event }), true);
    const view = rpc({ op: 'memoryInbox' });
    assert.equal(view.mobile?.text, question);
    const selection = { revision: view.revision, mobile: view.mobile.id, id: saved.items[0].id };
    const ask = 'b'.repeat(32);
    assert.equal(rpc({ op: 'memoryAsk', ...selection, turn: ask, text: question }).state, 'reference');
    outbox.isReady = () => false;
    assert.equal(h.prepareGuardedRestart(), true, 'an unapproved answer must not block restart');
    assert.equal(rpc({ op: 'memoryReply', ...selection, ask, turn: 'c'.repeat(32), text: answer }).state, 'accepted');
    await outbox.chain;
    const row = h.getTestDatabase().get('SELECT state,payload_json FROM outbox ORDER BY id DESC LIMIT 1');
    assert.equal(row.state, 'pending');
    assert.match(row.payload_json, /"memoryAnswer":/);
    assert.doesNotMatch(row.payload_json, /周末喝什么|薄荷茶/);
    assert.equal(outbox.sending, false);
    expectBusy(h);
    if (outcome === 'expired') clock.at += 30000;
    if (outcome === 'revoked') ws.memoryConsent('撤销记忆', now());
    if (outcome !== 'delivered') assert.equal(h.prepareGuardedRestart(), true);
    outbox.isReady = () => true;
    await outbox.drain(10);
    assert.deepEqual(h.calls.sent.map(row => row.text), outcome === 'delivered' ? [answer] : []);
    assert.equal(h.calls.prompts.length, 0);
    assert.equal(h.supervisorStatus().promptWorkBusy, false);
    assert.equal(h.prepareGuardedRestart(), true);
  });
}

test('owner preference control text is sealed before journaling even without a paired dialog', async t => {
  const { h, clock } = await ownerWorkspace(t);
  const segment = text => ({ type: 'text', data: { text } });
  const command = '确认偏好 abcdef123456';
  let id = 7800;
  for (const extra of [
    { message: [segment(command)], raw_message: command },
    { message: [segment('查看回答偏好')] },
    { message: [segment('以后回答简短一点')] },
    { message: [segment('确认偏'), segment('好 abcdef123456')] },
    { message: [segment('普通问题')], quote: { message: [segment(command)] } },
    { message: [segment('普通问题')], forward: { messages: [{ content: command }] } },
  ]) {
    const event = { ...ownerMessage(++id), time: Math.floor(clock.at / 1000), ...extra };
    const entry = h.recordInbound('private', 123, event);
    const saved = h.getInbox().get(entry.id);
    assert.match(saved.payload.pairedInbox, /^approval\./);
    assert.doesNotMatch(JSON.stringify(saved), /abcdef123456|确认偏|查看回答偏好|以后回答简短一点/);
  }
  const plain = h.recordInbound('private', 123, ownerMessage(++id));
  assert.equal(h.getInbox().get(plain.id).payload.pairedInbox, undefined);
});

test('owner preference query keeps its in-memory reply during a gateway outage only until the original deadline', async t => {
  const { h, outbox, clock } = await ownerWorkspace(t);
  const event = { ...ownerMessage(7015), time: Math.floor(clock.at / 1000),
    message: [{ type: 'text', data: { text: '查看回答偏好' } }] };
  outbox.isReady = () => false;
  assert.equal(h.prepareGuardedRestart(), true);
  await receive(h, event);
  await outbox.chain;
  const row = h.getTestDatabase().get('SELECT state,payload_json FROM outbox ORDER BY id DESC LIMIT 1');
  assert.equal(row.state, 'pending');
  assert.match(row.payload_json, /"preferenceChoice":/);
  assert.doesNotMatch(row.payload_json, /查看回答偏好|当前回答偏好|跟随角色/);
  assert.equal(outbox.sending, false);
  expectBusy(h);
  clock.at = event.time * 1000 + 29999;
  expectBusy(h);
  clock.at++;
  assert.equal(h.supervisorStatus().promptWorkBusy, false);
  assert.equal(h.prepareGuardedRestart(), true);
  outbox.isReady = () => true;
  await outbox.drain(10);
  assert.deepEqual(h.calls.sent, []);
  assert.equal(h.calls.prompts.length, 0);
});

test('ordinary routes keep their existing follow and reuse behavior', async t => {
  const h = await bridgeHarness({ config: { agentPreset: 'qq-chat' }, savedState });
  t.after(() => h.close());
  h.setMode('chat');
  assert.deepEqual(h.calls.follows.sort(), Object.values(sessions).sort());
  assert.equal(await h.ensureSession(owner), sessions[owner]);
  assert.deepEqual(h.calls.created, []);
  await receive(h, ownerMessage(7003));
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.prepareGuardedRestart(), true);
});
