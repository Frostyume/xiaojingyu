import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { openDatabase } from '../runtime/kernel/db.js';

const id = () => randomBytes(16).toString('hex');
const owner = (signal = new AbortController().signal) => ({ signal, principal: { kind: 'owner' } });
const read = { op: 'dialogRead' };
const watch = revision => ({ op: 'dialogWatch', revision });
const changed = (until, changed) => ({ state: 'watch', until, changed });
const error = (reply, code) => assert.equal(reply.error?.code, code, JSON.stringify(reply));

// Actual plugin RPC handling and encrypted kernel IPC. The caller supplies
// only an admission signal, synthetic QQ identity and an in-memory model double.
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-return-'));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  const file = name => path.join(dir, name);
  const db = openDatabase({ file: ':memory:' });
  const f = { principal: 'owner:12345', instance: randomUUID(), model: false, checks: 0, streams: 0,
    window: id(), desk: id(), connection: new AbortController(), posts: 0 };
  f.peer = owner(f.connection.signal);
  t.after(() => {
    f.connection.abort();
    f.dispose?.();
    db.close();
    for (const name of ['bridge.lock', 'runtime-health.json', requestFile, answerFile, 'workspace-dialog-live.json']) {
      fs.rmSync(file(name), { force: true });
    }
    fs.rmdirSync(dir);
    fs.rmdirSync(root);
  });
  const bridge = () => createTaskWorkspace({
    db, now: () => Date.now(), allowed: () => true, owner: () => f.principal,
    target: () => 'private:' + f.principal.slice(6), mine: () => true, tasks: { list: () => [] },
    persona: () => '小鲸鱼', formatTime: () => '2026-11-10 09:00', requireAuthorization: true,
  });
  f.workspace = bridge();
  const generation = Date.now() - 5000;
  function publish() {
    fs.writeFileSync(file('bridge.lock'), '5001');
    fs.writeFileSync(file('runtime-health.json'), JSON.stringify({
      protocol: 2, startedAt: generation, at: Date.now(), pid: 5001, instance: f.instance,
      workspacePublic: f.workspace.publicKey(), workspaceTasks: true, storage: true, stateWritable: true,
      policyReady: true, delegations: { enabled: true, active: 0, awaiting: 0, blocked: 0, paused: 0, completedToday: 0 },
    }));
  }
  const entry = { options: { id: 'ref', name: '@deepseek-ai/dsh-llm-deepseek-account' },
    fiber: { state: 2, ctx: { fiber: {} } } };
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    loader: { entries: () => [entry] },
    credentials: { async describeRecord() { f.checks++; return { configured: f.model, kind: 'grant' }; } },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }],
      listConfigurableProviders: () => [{ provider: 'deepseek-account', settingsNs: 'ref', settingsPath: [] }],
      async prepareCall(config) {
        return { config, async *stream(options) {
          f.streams++;
          assert.deepEqual(options.tools.map(tool => tool.name), ['whale_time']);
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '模拟回答' } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        } };
      }
    }
  };
  f.reload = () => {
    f.dispose?.();
    apply({
      connection: { rpc: { handle(name, handler) {
        assert.equal(name, '/whale-workspace');
        f.handler = handler;
      } } },
      get: key => services[key], effect(fn) { f.dispose = fn(); }
    }, { bridgeRoot: root, consolePort: 0 });
  };
  f.reload();
  const invoke = (endpoint, payload, peer = f.peer) => f.handler(endpoint, payload, new AbortController().signal, peer);
  f.snapshot = async () => { publish(); return (await invoke('snapshot', {})).value.bridgeSession; };
  f.epoch = async (peer = f.peer) => (await invoke('desktop', { op: 'read', view: f.desk }, peer)).value.epoch;
  f.rpc = async (request, { view = f.window, peer = f.peer, marker = f.marker, afterPoll } = {}) => {
    publish();
    const reply = invoke('tasks', { view, request, bridgeSession: marker }, peer);
    await tick(); // model configuration, when requested, resolves locally
    if (fs.existsSync(file(requestFile))) {
      f.posts++;
      f.workspace.poll(dir, () => true);
      assert.equal(fs.existsSync(file(requestFile)), false);
      assert.doesNotMatch(fs.readFileSync(file(answerFile), 'utf8'), /模拟回答|接续内容|来自 QQ|主人私聊/);
      afterPoll?.();
    }
    return reply;
  };
  f.contend = async mode => {
    publish();
    const slot = file(requestFile), control = new AbortController();
    fs.writeFileSync(slot, 'prior', { flag: 'wx' });
    const request = { op: 'dialogSend', revision: f.revision, turn: id(), text: '新的提问' };
    const pending = f.handler('tasks', { view: f.window, request, bridgeSession: f.marker }, control.signal, f.peer);
    await tick();
    assert.equal(fs.readFileSync(slot, 'utf8'), 'prior');
    if (mode === 'abort') control.abort();
    if (mode === 'restart') f.restart();
    fs.unlinkSync(slot);
    if (mode === 'release') {
      for (let n = 0; n < 80 && !fs.existsSync(slot); n++) await new Promise(resolve => setTimeout(resolve, 15));
      assert(fs.existsSync(slot));
      f.workspace.poll(dir, () => true);
    }
    const result = await pending;
    assert(!fs.existsSync(slot));
    return result;
  };
  f.whileOccupied = async () => {
    publish();
    const slot = file(requestFile);
    fs.writeFileSync(slot, 'occupied', { flag: 'wx' });
    try {
      const pending = invoke('tasks', { view: f.window, request: read, bridgeSession: f.marker });
      const result = await pending;
      assert.equal(fs.readFileSync(slot, 'utf8'), 'occupied');
      return result;
    } finally { fs.unlinkSync(slot); }
  };
  f.restart = () => { f.workspace = bridge(); f.instance = randomUUID(); publish(); };
  f.qq = text => f.workspace.dialogConsent(text, Date.now());
  f.marker = await f.snapshot();
  f.login = await f.epoch();
  assert.match(f.marker, /^[a-f0-9]{32}$/);
  assert.match(f.login, /^[a-f0-9]{32}$/);
  const pending = (await f.rpc({ op: 'dialogConnect' })).value;
  assert.equal(pending.state, 'pending');
  const consent = f.qq('授权对话 ' + pending.code);
  consent.committed();
  f.id = consent.id;
  const initial = (await f.rpc(read)).value;
  assert.equal(initial.state, 'ready');
  f.until = initial.until;
  f.revision = initial.dialog.revision;
  return f;
}

test('an original in-memory view can recheck a mount without copying history or obtaining a new grant', async t => {
  const f = await fixture(t);
  const same = owner(f.peer.signal);
  assert.equal(await f.epoch(same), f.login);
  assert.equal(await f.snapshot(), f.marker);
  const original = watch(f.revision);
  assert.deepEqual((await f.rpc(original, { peer: same })).value, changed(f.until, false));
  f.qq('接续对话 接续内容').committed();
  const checks = f.checks;
  assert.deepEqual((await f.rpc(original, { peer: same })).value, changed(f.until, true));
  assert.equal(f.checks, checks);
  assert.equal(f.streams, 0);
  assert.equal(f.workspace.dialogActive(f.id), true);
  const latest = (await f.rpc(read, { peer: same })).value;
  assert.equal(latest.until, f.until);
  assert.notEqual(latest.dialog.revision, f.revision);
  assert.match(latest.dialog.messages[0].text, /接续内容/);
  assert.deepEqual((await f.rpc(watch(latest.dialog.revision))).value, changed(f.until, false));
});

test('watch does not settle a finished host job; an explicit read commits the answer once', async t => {
  const f = await fixture(t);
  f.model = true;
  const sent = (await f.rpc({ op: 'dialogSend', text: '合成问题', revision: f.revision, turn: id() })).value;
  assert.equal(sent.dialog.model, 'busy');
  await tick();
  assert.equal(f.streams, 1);
  const checks = f.checks;
  const marker = watch(sent.dialog.revision);
  assert.deepEqual((await f.rpc(marker)).value, changed(f.until, false));
  assert.equal(f.checks, checks);
  const settled = (await f.rpc(read)).value;
  assert.equal(settled.dialog.messages.length, 2);
  assert.equal(settled.dialog.messages.at(-1).text, '模拟回答');
  assert.deepEqual((await f.rpc(marker)).value, changed(f.until, true));
  assert.deepEqual((await f.rpc(read)).value.dialog, settled.dialog);
  assert.equal(f.streams, 1);
});

test('a short mailbox conflict permits one publication only while the original request and bridge are live', async t => {
  for (const mode of ['release', 'abort', 'restart']) {
    const f = await fixture(t);
    f.model = true;
    const result = await f.contend(mode);
    if (mode === 'release') {
      assert.equal(result.value?.dialog?.model, 'busy');
      await tick();
      assert.equal(f.streams, 1);
      assert.equal((await f.rpc(read)).value.dialog.messages.at(-1).text, '模拟回答');
      assert.equal(f.streams, 1);
    } else {
      assert.equal(result.ok, false);
      assert.equal(f.streams, 0);
    }
  }
});

test('a result that never reached the occupied mailbox survives for a later explicit read', async t => {
  const f = await fixture(t);
  f.model = true;
  const sent = await f.rpc({ op: 'dialogSend', text: '合成问题', revision: f.revision, turn: id() });
  assert.equal(sent.value.dialog.model, 'busy');
  await tick();
  assert.equal(f.streams, 1);
  const before = f.posts;
  const blocked = await f.whileOccupied();
  assert.equal(blocked.error?.code, 'busy');
  assert.equal(f.posts, before);
  const recovered = (await f.rpc(read)).value;
  assert.equal(recovered.dialog.model, 'ready');
  assert.equal(recovered.dialog.messages.at(-1).text, '模拟回答');
  assert.equal(f.streams, 1);
  assert.deepEqual((await f.rpc(read)).value.dialog, recovered.dialog);
});

test('neither a different window nor another owner connection can inherit a mount', async t => {
  const f = await fixture(t);
  const second = owner(), view = id();
  const before = f.posts;
  assert.notEqual(await f.epoch(second), f.login);
  for (const request of [read, watch(f.revision)]) {
    error(await f.rpc(request, { view }), 'need-connect');
    error(await f.rpc(request, { peer: second }), 'need-connect');
    error(await f.rpc(request, { marker: id() }), 'bridge-changed');
  }
  assert.equal(f.posts, before);
  const guest = { ...f.peer, principal: { kind: 'guest' } };
  error(await f.rpc(watch(f.revision), { peer: guest }), 'forbidden');
  assert.notEqual(await f.epoch(), f.login);
  error(await f.rpc(watch(f.revision)), 'need-connect');
  error(await f.rpc(read), 'need-connect');
  assert.equal(f.posts, before);
});

test('QQ revoke and owner rotation invalidate a remembered view even if the old owner returns', async t => {
  const f = await fixture(t);
  f.qq('撤销对话');
  assert.deepEqual((await f.rpc(watch(f.revision))).value, { state: 'denied' });
  assert.equal(f.workspace.dialogActive(f.id), false);
  error(await f.rpc(read), 'need-connect');
  const other = await fixture(t);
  other.principal = 'owner:67890';
  assert.notEqual(await other.snapshot(), other.marker);
  other.principal = 'owner:12345';
  const marker = await other.snapshot();
  assert.notEqual(marker, other.marker);
  error(await other.rpc(read), 'bridge-changed');
  error(await other.rpc(watch(other.revision), { marker }), 'denied');
  assert.equal(other.workspace.dialogActive(other.id), false);
});

test('an expired grant cannot return by rolling back the clock or retaining its original view', async t => {
  const f = await fixture(t);
  const original = Date.now;
  t.mock.method(Date, 'now', () => f.until);
  error(await f.rpc(watch(f.revision)), 'need-connect');
  assert.equal(f.workspace.dialogActive(f.id), false);
  t.mock.restoreAll();
  assert.equal(Date.now, original);
  error(await f.rpc(read), 'bridge-changed');
  error(await f.rpc(watch(f.revision), { marker: await f.snapshot() }), 'need-connect');
});

test('a host reload or a bridge generation change cannot return or publish a late private frame', async t => {
  const f = await fixture(t);
  f.reload();
  assert.notEqual(await f.epoch(), f.login);
  const marker = await f.snapshot();
  assert.notEqual(marker, f.marker);
  error(await f.rpc(watch(f.revision)), 'bridge-changed');
  error(await f.rpc(read, { marker }), 'need-connect');
  const other = await fixture(t);
  other.qq('接续对话 接续内容').committed();
  const pending = await other.rpc(read, { afterPoll() { other.restart(); } });
  assert.equal(pending.ok, false);
  assert.doesNotMatch(JSON.stringify(pending), /接续内容/);
  const fresh = await other.snapshot();
  assert.notEqual(fresh, other.marker);
  error(await other.rpc(watch(other.revision), { marker: fresh }), 'denied');
});
