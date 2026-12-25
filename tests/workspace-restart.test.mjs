import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, readWorkspace } from '../integrations/dsh/whale-workspace/lib/index.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const tab = 'a'.repeat(32);
const list = { op: 'list', page: 0 };
const connect = { op: 'connect' };
const ready = () => ({ state: 'ready', until: Date.now() + 300000, readOnly: false, items: [] });
const peer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });

function fixture(t) {
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-synthetic-restart-'));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const file = name => path.join(dir, name);
  t.after(() => {
    for (const name of ['bridge.lock', 'runtime-health.json', requestFile, answerFile]) fs.rmSync(file(name), { force: true });
    fs.rmdirSync(dir);
    fs.rmdirSync(bridgeRoot);
  });
  const key = createIdentity();
  const config = { bridgeRoot };
  const counts = { enabled: true, active: 1, awaiting: 0, blocked: 0, paused: 0, completedToday: 0 };
  const health = { protocol: 2, startedAt: Date.now() - 120000, pid: 5678, instance: randomUUID(),
    workspacePublic: key.publicKey, workspaceTasks: true, workspaceApps: true, stateWritable: true,
    storage: true, delegations: counts, policyReady: true };
  function publish(patch = {}) {
    const data = { ...health, at: Date.now(), ...patch };
    fs.writeFileSync(file('bridge.lock'), String(data.pid));
    fs.writeFileSync(file('runtime-health.json'), JSON.stringify(data));
  }
  publish();
  const owner = peer();
  let call;
  function reload() {
    apply({ connection: { rpc: { handle(channel, callback) {
      assert.equal(channel, '/whale-workspace');
      call = callback;
    } } } }, config);
  }
  reload();
  const snapshot = (p = owner) => call('snapshot', {}, new AbortController().signal, p);
  const request = (request, view = tab, p = owner, signal = new AbortController().signal) =>
    call('tasks', { request, view }, signal, p);
  function take() {
    const envelope = JSON.parse(fs.readFileSync(file(requestFile), 'utf8'));
    fs.unlinkSync(file(requestFile));
    return { from: envelope.from, ...key.open(envelope) };
  }
  function answer({ from, nonce }, reply) {
    fs.writeFileSync(file(answerFile), JSON.stringify(key.seal(from, { nonce, at: Date.now(), reply })));
  }
  async function send(body = connect, reply = ready(), view = tab) {
    const wait = request(body, view);
    const item = take();
    assert.deepEqual(item.body, body);
    answer(item, reply);
    const result = await wait;
    assert.equal(result.ok, true);
    return result.value;
  }
  return { config, health, counts, owner, key, publish, reload, snapshot, request, take, answer, send,
    invoke: payload => call('tasks', payload, new AbortController().signal, owner),
    noPost: () => assert.equal(fs.existsSync(file(requestFile)), false) };
}

test('only the owner RPC sees a random session. Ordinary counters, heartbeat and diagnostics preserve it', async t => {
  const f = fixture(t);
  const keys = [];
  const value = readWorkspace(f.config, Date.now(), (...args) => keys.push(args));
  assert.deepEqual(keys, [[f.key.publicKey]]);
  assert.equal(Object.hasOwn(value, 'bridgeSession'), false);
  const initial = (await f.snapshot()).value;
  assert.match(initial.bridgeSession, /^[a-f0-9]{32}$/);
  const actual = JSON.stringify(initial);
  assert.ok(!actual.includes(f.health.instance) && !actual.includes(f.key.publicKey));
  assert.doesNotMatch(actual, /instance|pid|workspacePublic|startedAt|bridgeRoot|signature/);
  f.publish({ delegations: { ...f.counts, active: 2 }, dsh: false, dshIssue: 'missing', receive: 'degraded' });
  const update = (await f.snapshot()).value;
  assert.equal(update.delegations.active, 2);
  assert.equal(update.bridgeSession, initial.bridgeSession);
  f.reload();
  assert.notEqual((await f.snapshot()).value.bridgeSession, initial.bridgeSession);
});

test('instances, process locks, key rotation and access changes retire the previous session permanently', async t => {
  const f = fixture(t);
  let previous = (await f.snapshot()).value.bridgeSession;
  for (const change of [
    { instance: randomUUID() }, { pid: 8888 }, { workspacePublic: createIdentity().publicKey },
    { workspaceApps: false }, { workspaceTasks: false }, { workspaceTasks: undefined },
    { workspaceTaskHistory: true, delegations: { ...f.counts, enabled: false } }, { policyReady: false },
  ]) {
    f.publish(change);
    const next = (await f.snapshot()).value.bridgeSession;
    assert.match(next, /^[a-f0-9]{32}$/);
    assert.notEqual(next, previous);
    f.publish();
    const restored = (await f.snapshot()).value.bridgeSession;
    assert.notEqual(restored, previous);
    assert.notEqual(restored, next);
    previous = restored;
  }
});

test('offline or non-private snapshots contain no session, even with the old key on recovery', async t => {
  const f = fixture(t);
  for (const patch of [{ workspaceApps: false, workspaceTasks: false }, { storage: false },
    { stateWritable: false }, { workspacePublic: 'bad' }]) {
    const original = (await f.snapshot()).value.bridgeSession;
    f.publish(patch);
    const { value } = await f.snapshot();
    assert.equal(Object.hasOwn(value, 'bridgeSession'), false);
    f.publish();
    assert.notEqual((await f.snapshot()).value.bridgeSession, original);
  }
  const prior = (await f.snapshot()).value.bridgeSession;
  fs.unlinkSync(path.join(f.config.bridgeRoot, 'state', 'bridge.lock'));
  assert.deepEqual((await f.snapshot()).value, { state: 'offline' });
  f.publish();
  assert.notEqual((await f.snapshot()).value.bridgeSession, prior);
});

test('brief invalid or stale heartbeats keep the session within the grace window, then reset cleanly', async t => {
  const f = fixture(t);
  const realNow = Date.now();
  let clock = realNow;
  t.mock.method(Date, 'now', () => clock);
  t.after(() => t.mock.restoreAll());

  // Single invalid read keeps bridgeSession, current reference and an in-flight request alive.
  f.publish({ at: clock });
  await f.send(connect);
  const first = (await f.snapshot()).value.bridgeSession;
  const pending = f.send(list);
  f.publish({ at: clock, instance: '' });
  assert.equal((await f.snapshot()).value.bridgeSession, first);
  f.publish({ at: clock });
  assert.equal((await pending).state, 'ready');
  assert.equal((await f.snapshot()).value.bridgeSession, first);

  // A single stale read also keeps the session while remaining TTL and failure count stay in bounds.
  f.publish({ at: clock - 30001 });
  assert.equal((await f.snapshot()).value.bridgeSession, first);
  f.publish({ at: clock });
  assert.equal((await f.snapshot()).value.bridgeSession, first);

  // Third consecutive failure exceeds failure budget and drops the session; recovery mints a new id.
  for (let i = 0; i < 3; i++) {
    clock += 1000;
    f.publish({ at: clock, instance: '' });
    const value = (await f.snapshot()).value;
    if (i < 2) assert.equal(value.bridgeSession, first);
    else {
      assert.equal(Object.hasOwn(value, 'bridgeSession'), false);
      assert.equal(value.state, 'invalid');
    }
  }
  f.publish({ at: clock });
  const afterFailures = (await f.snapshot()).value.bridgeSession;
  assert.notEqual(afterFailures, first);

  // Two failures separated by >=10s exceed the time budget on the second failure.
  clock += 1000;
  f.publish({ at: clock, instance: '' });
  assert.equal((await f.snapshot()).value.bridgeSession, afterFailures);
  clock += 10_000;
  f.publish({ at: clock, instance: '' });
  assert.equal(Object.hasOwn((await f.snapshot()).value, 'bridgeSession'), false);
  f.publish({ at: clock });
  const afterWindow = (await f.snapshot()).value.bridgeSession;
  assert.notEqual(afterWindow, afterFailures);

  // Remaining TTL <= 2s cannot be stretched by the grace cache.
  clock += 1000;
  f.publish({ at: clock });
  assert.equal((await f.snapshot()).value.bridgeSession, afterWindow);
  clock += 28_000;
  f.publish({ at: clock, instance: '' });
  assert.equal(Object.hasOwn((await f.snapshot()).value, 'bridgeSession'), false);
});

test('a stale screen cannot start its first challenge after restart, even with the same transport key', async t => {
  const f = fixture(t);
  const before = (await f.snapshot()).value.bridgeSession;
  f.publish({ instance: randomUUID() });
  for (const op of ['dialogConnect', 'mailConnect', 'proposalConnect', 'readingConnect', 'appConnect', 'connect']) {
    const result = await f.invoke({ view: tab, request: { op }, bridgeSession: before });
    assert.deepEqual(result, { ok: false, error: { code: 'bridge-changed', message: 'bridge-changed', details: {} } });
    f.noPost();
  }
  const after = (await f.snapshot()).value.bridgeSession;
  assert.notEqual(after, before);
  const pending = f.invoke({ view: tab, request: connect, bridgeSession: after });
  const packet = f.take();
  assert.deepEqual(packet.body, connect);
  assert.deepEqual(Object.keys(packet).sort(), ['at', 'body', 'from', 'nonce']);
  f.answer(packet, { state: 'pending', until: Date.now() + 120000, code: '0123456789ab' });
  assert.equal((await pending).value.state, 'pending');
});

test('strict optional marker, no channel, restored channel and host replacement fail closed before posting', async t => {
  const f = fixture(t);
  const bridgeSession = (await f.snapshot()).value.bridgeSession;
  const payload = { view: tab, request: connect, bridgeSession };
  for (const invalid of [null, undefined, 'f'.repeat(31), 'A'.repeat(32), 1234]) {
    assert.equal((await f.invoke({ ...payload, bridgeSession: invalid })).error.code, 'bad-request');
  }
  assert.equal((await f.invoke({ ...payload, principal: 'owner' })).error.code, 'bad-request');
  f.noPost();
  f.publish({ storage: false });
  assert.equal((await f.invoke(payload)).error.code, 'bridge-changed');
  assert.equal((await f.request(connect)).error.code, 'unavailable');
  f.publish();
  assert.equal((await f.invoke(payload)).error.code, 'bridge-changed');
  const fresh = (await f.snapshot()).value.bridgeSession;
  f.reload();
  assert.equal((await f.invoke({ ...payload, bridgeSession: fresh })).error.code, 'bridge-changed');
  f.noPost();
});

test('a bound task rejects a correctly sealed late response with bridge-changed', async t => {
  const f = fixture(t);
  const bridgeSession = (await f.snapshot()).value.bridgeSession;
  const wait = f.invoke({ view: tab, request: connect, bridgeSession });
  const packet = f.take();
  f.publish({ instance: randomUUID() });
  f.answer(packet, ready());
  assert.equal((await wait).error.code, 'bridge-changed');
  assert.equal((await f.invoke({ view: tab, request: list, bridgeSession })).error.code, 'bridge-changed');
  f.noPost();
});

test('a valid task view works over fresh heartbeats, then rejects a changed instance even if the key was reused', async t => {
  const f = fixture(t);
  assert.equal((await f.send()).state, 'ready');
  f.publish({ delegations: { ...f.counts, active: 3 } });
  assert.equal((await f.send(list)).state, 'ready');
  f.publish({ instance: randomUUID() });
  assert.equal((await f.request(list)).error.code, 'denied');
  f.noPost();
  f.publish();
  assert.equal((await f.request(list)).error.code, 'need-connect');
  f.noPost();
  assert.equal((await f.send(connect, ready(), 'b'.repeat(32))).state, 'ready');
});

test('a transient permission change detected by snapshot does not re-authorize old views or re-post connect', async t => {
  const f = fixture(t);
  await f.send();
  f.publish({ workspaceApps: false });
  await f.snapshot();
  f.publish();
  await f.snapshot();
  assert.equal((await f.request(connect)).error.code, 'denied');
  f.noPost();
  assert.equal((await f.request(list)).error.code, 'need-connect');
  f.noPost();
});

test('a correctly encrypted late result is discarded on launch change or transient loss of the channel', async t => {
  const f = fixture(t);
  for (const transient of [false, true]) {
    const view = (transient ? 'b' : 'a').repeat(32);
    const wait = f.request(connect, view);
    const packet = f.take();
    if (transient) {
      f.publish({ storage: false });
      await f.snapshot();
      f.publish();
    } else f.publish({ instance: randomUUID() });
    f.answer(packet, { ...ready(), items: [{ goal: 'private test content' }] });
    const response = await wait;
    assert.equal(response.error.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(response), /private test content/);
    assert.equal((await f.request(list, view)).error.code, 'need-connect');
    f.noPost();
  }
});

test('lost owner privileges, replaced peers and host reload all require a new explicit connection', async t => {
  const f = fixture(t);
  await f.send();
  assert.equal((await f.request(list, tab, peer())).error.code, 'need-connect');
  f.owner.principal.kind = 'agent';
  assert.equal((await f.snapshot()).error.code, 'forbidden');
  f.owner.principal.kind = 'owner';
  assert.equal((await f.request(list)).error.code, 'need-connect');
  f.noPost();
  await f.send();
  f.reload();
  assert.equal((await f.request(list)).error.code, 'need-connect');
  const lost = { ...f.owner, signal: AbortSignal.abort() };
  assert.equal((await f.request(connect, tab, lost)).error.code, 'forbidden');
  f.noPost();
});

test('a late mailbox result cannot cross a loss and restoration of peer privilege', async t => {
  const f = fixture(t);
  const wait = f.request({ op: 'mailConnect' });
  const packet = f.take();
  f.owner.principal.kind = 'agent';
  await f.snapshot();
  f.owner.principal.kind = 'owner';
  f.answer(packet, { state: 'pending', until: Date.now() + 100000, code: 'abc123456789' });
  const result = await wait;
  assert.equal(result.error.code, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /abc123456789/);
  assert.equal((await f.request({ op: 'mailRead' })).error.code, 'need-connect');
  f.noPost();
});
