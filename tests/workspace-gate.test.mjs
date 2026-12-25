import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { createIdentity, requestFile, answerFile, maxAge } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const list = { op: 'list', page: 0 };
const connect = { op: 'connect' };
const memoryConnect = { op: 'memoryConnect' };
const ready = () => ({ state: 'ready', until: Date.now() + 300000, readOnly: false, items: [] });
const pending = () => ({ state: 'pending', until: Date.now() + 120000, code: randomBytes(6).toString('hex') });
const memoryReady = () => ({
  state: 'ready', until: Date.now() + 300000, items: [], revision: randomBytes(16).toString('hex'), outcome: 'current',
});
const viewId = n => n.toString(16).padStart(32, '0');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-synthetic-gate-'));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const file = name => path.join(dir, name);
  t.after(() => {
    fs.rmSync(bridgeRoot, { recursive: true, force: true });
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
  const ownerController = new AbortController();
  const owner = { principal: { kind: 'owner' }, signal: ownerController.signal };
  let call;
  apply({ connection: { rpc: { handle(channel, callback) {
    assert.equal(channel, '/whale-workspace');
    call = callback;
  } } } }, config);
  const request = (body, view = viewId(1), signal = new AbortController().signal, payloadExtra = {}) =>
    call('tasks', { request: body, view, ...payloadExtra }, signal, owner);
  const exists = () => fs.existsSync(file(requestFile));
  const noPost = () => assert.equal(exists(), false);
  const snapshot = () => call('snapshot', {}, new AbortController().signal, owner);
  function take() {
    const envelope = JSON.parse(fs.readFileSync(file(requestFile), 'utf8'));
    fs.unlinkSync(file(requestFile));
    return { from: envelope.from, ...key.open(envelope) };
  }
  function answer(item, reply) {
    fs.writeFileSync(file(answerFile), JSON.stringify(key.seal(item.from, { nonce: item.nonce, at: Date.now(), reply })));
  }
  async function nextPosted(timeoutMs = 3000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (exists()) return take();
      await sleep(20);
    }
    throw new Error('expected a posted bridge request');
  }
  async function roundTrip(body, reply, view = viewId(1), signal) {
    const w = request(body, view, signal);
    const item = await nextPosted();
    assert.deepEqual(item.body, body);
    answer(item, reply);
    const result = await w;
    assert.equal(result.ok, true, JSON.stringify(result));
    return { item, value: result.value };
  }
  return { bridgeRoot, dir, file, request, exists, noPost, take, answer, nextPosted, roundTrip, publish, ownerController, snapshot };
}

test('gate serializes postings into one slot, and a queued abort leaves immediately without posting or holding the slot', async t => {
  const f = fixture(t);
  const a = f.request(connect, viewId(1));
  const itemA = await f.nextPosted();

  const b = f.request(connect, viewId(2));
  const controllerC = new AbortController();
  const c = f.request(connect, viewId(3), controllerC.signal);

  await sleep(300);
  f.noPost();
  controllerC.abort();
  const cResult = await c;
  assert.equal(cResult.ok, false);
  assert.equal(cResult.error.code, 'forbidden');
  await sleep(100);
  f.noPost();

  f.answer(itemA, ready());
  assert.equal((await a).value.state, 'ready');
  const itemB = await f.nextPosted();
  assert.notEqual(itemB.nonce, itemA.nonce);
  f.answer(itemB, ready());
  assert.equal((await b).value.state, 'ready');

  await f.roundTrip(list, ready(), viewId(1));
  f.noPost();
});

test('queued connect times out after the short window with busy and never posts a packet', async t => {
  const f = fixture(t);
  const a = f.request(connect, viewId(1));
  const itemA = await f.nextPosted();
  const started = Date.now();
  const b = f.request(connect, viewId(2));
  await sleep(200);
  f.noPost();

  const bResult = await b;
  const elapsed = Date.now() - started;
  assert.equal(bResult.ok, false);
  assert.equal(bResult.error.code, 'busy');
  assert.ok(elapsed >= 3800 && elapsed < 7000, `queue wait ${elapsed}ms`);
  f.noPost();

  f.answer(itemA, ready());
  assert.equal((await a).value.state, 'ready');
  await f.roundTrip(connect, ready(), viewId(2));
});

test('non-connect ops without a live link return need-connect and never post', async t => {
  const f = fixture(t);
  for (const [body, view] of [[list, viewId(1)], [{ op: 'mailRead' }, viewId(2)], [{ op: 'mailFetch', alias: 'work', turn: viewId(3) }, viewId(3)]]) {
    const result = await f.request(body, view);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'need-connect');
    f.noPost();
  }
});

test('new links that fail before grant are reclaimed as zombies on EEXIST, unavailable, timeout and bridge-changed', async t => {
  {
    const f = fixture(t);
    fs.writeFileSync(f.file(requestFile), 'occupied-by-another-packet');
    const r = await f.request(connect, viewId(11));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'busy');
    fs.unlinkSync(f.file(requestFile));
    assert.deepEqual(await f.request(list, viewId(11)), {
      ok: false, error: { code: 'need-connect', message: 'need-connect', details: {} },
    });
    f.noPost();
  }
  {
    const f = fixture(t);
    const w = f.request(connect, viewId(12));
    const item = await f.nextPosted();
    f.answer(item, { ...ready(), plan: { secret: true } });
    const r = await w;
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(r), /secret/);
    const after = await f.request(list, viewId(12));
    assert.equal(after.ok, false);
    assert.equal(after.error.code, 'need-connect');
    f.noPost();
  }
  {
    const f = fixture(t);
    const realNow = Date.now();
    let offset = 0;
    const mocked = t.mock.method(Date, 'now', () => realNow + offset);
    const w = f.request(connect, viewId(13));
    const item = await f.nextPosted();
    offset = maxAge + 1000;
    f.publish();
    const r = await w;
    mocked.mock.restore();
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'timeout');
    const after = await f.request(list, viewId(13));
    assert.equal(after.ok, false);
    assert.equal(after.error.code, 'need-connect');
    f.noPost();
  }
  {
    const f = fixture(t);
    const bridgeSession = (await f.snapshot()).value.bridgeSession;
    const w = f.request(connect, viewId(14), new AbortController().signal, { bridgeSession });
    const item = await f.nextPosted();
    f.publish({ instance: randomUUID() });
    f.answer(item, ready());
    const r = await w;
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'bridge-changed');
    const after = await f.request(list, viewId(14));
    assert.equal(after.ok, false);
    assert.equal(after.error.code, 'need-connect');
    f.noPost();
  }
});

test('same-view Connect with an existing valid grant reuses the link identity, while other views keep separate scopes', async t => {
  const f = fixture(t);
  const first = await f.roundTrip(connect, ready(), viewId(21));
  const publicFrom = first.item.from;

  const reused = await f.roundTrip(connect, ready(), viewId(21));
  assert.equal(reused.item.from, publicFrom);
  assert.deepEqual(reused.item.body, connect);
  assert.equal(reused.value.state, 'ready');

  const wOther = f.request(connect, viewId(22));
  const itemOther = await f.nextPosted();
  assert.notEqual(itemOther.from, publicFrom, 'a second window gets its own challenge identity, never a shared grant');
  f.answer(itemOther, pending());
  assert.equal((await wOther).value.state, 'pending');

  await f.roundTrip(list, ready(), viewId(21));
});

test('slot-full is returned when all 16 views hold authorized grants, and never evicts granted views', async t => {
  const f = fixture(t);

  for (let i = 0; i < 16; i++) {
    await f.roundTrip(connect, ready(), viewId(100 + i));
  }

  const extra = await f.request(connect, viewId(200));
  assert.equal(extra.ok, false);
  assert.equal(extra.error.code, 'slot-full');
  f.noPost();

  await f.roundTrip(list, ready(), viewId(100));
  await f.roundTrip(list, ready(), viewId(115));
});

test('LRU evicts the oldest un-authorized view first and preserves recently used pending views', async t => {
  const f = fixture(t);
  for (let i = 0; i < 16; i++) {
    const view = viewId(300 + i);
    const w = f.request(connect, view);
    const item = await f.nextPosted();
    f.answer(item, pending());
    const r = await w;
    assert.equal(r.ok, true);
    assert.equal(r.value.state, 'pending');
    await sleep(8);
  }
  await f.roundTrip(connect, pending(), viewId(300));

  const w17 = f.request(connect, viewId(399));
  const item17 = await f.nextPosted();
  f.answer(item17, pending());
  assert.equal((await w17).value.state, 'pending');

  const evicted = await f.request(list, viewId(301));
  assert.equal(evicted.ok, false);
  assert.equal(evicted.error.code, 'need-connect');
  f.noPost();

  await f.roundTrip(connect, pending(), viewId(300));
  await f.roundTrip(connect, pending(), viewId(399));
});

test('mailConnect setup, unpaired and denied bridge states pass through index.js unchanged and recycle the view', async t => {
  const f = fixture(t);
  for (const [reply, expected] of [
    [{ state: 'setup', code: 'mail-vault-unconfigured' }, { state: 'setup', code: 'mail-vault-unconfigured' }],
    [{ state: 'unpaired', code: 'mail-account-unpaired' }, { state: 'unpaired', code: 'mail-account-unpaired' }],
    [{ state: 'denied' }, { state: 'denied' }],
  ]) {
    const view = viewId(400 + reply.state.length);
    const w = f.request({ op: 'mailConnect' }, view);
    const item = await f.nextPosted();
    assert.deepEqual(item.body, { op: 'mailConnect' });
    f.answer(item, reply);
    const result = await w;
    assert.deepEqual(result, { ok: true, value: expected });

    const read = await f.request({ op: 'mailRead' }, view);
    assert.equal(read.ok, false);
    assert.equal(read.error.code, 'need-connect');
    f.noPost();
  }
});

test('pinned requests whose bridgeSession no longer matches fail before posting and leave no zombie link', async t => {
  const f = fixture(t);
  const session = f.request(connect, viewId(500), new AbortController().signal, { bridgeSession: 'b'.repeat(32) });
  const r = await session;
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'bridge-changed');
  f.noPost();
  const after = await f.request(list, viewId(500));
  assert.equal(after.error.code, 'need-connect');
  await tick();
});
