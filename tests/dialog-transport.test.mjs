import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { dialogTransport } from '../integrations/dsh/whale-workspace/lib/dialog-transport.js';
import { answerFile, requestFile, createIdentity, liveDialogTurn, pairedTaskQuestion, validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createWorkspaceDialog } from '../runtime/kernel/workspace-dialog.js';

const revision = 'a'.repeat(32), id = 'b'.repeat(32);
const watch = { op: 'dialogWatch', revision };
const send = { op: 'dialogSend', turn: id, text: '普通提问', revision };
const read = { op: 'dialogRead' };
const denied = { state: 'denied' }, stale = { state: 'stale' };
const invalid = /invalid private dialog/;

test('paired dialog: only an exact watch and an optional 32-hex send revision cross the two boundaries', () => {
  for (const internal of [true, false]) {
    assert.equal(validRequest(watch, internal), true);
    assert.equal(validRequest({ ...watch, tasks: 'displayed-v1' }, internal), true);
    assert.equal(validRequest({ ...watch, tasks: 'counts-v1' }, internal), false);
    assert.equal(validRequest({ ...watch, tasks: 'displayed-v1', id }, internal), false);
    const approved = internal ? { ...send, model: false } : send;
    const { revision: unused, ...legacy } = approved;
    assert.equal(validRequest(approved, internal), true);
    assert.equal(validRequest(legacy, internal), true);
    for (const body of [
      { op: 'dialogWatch' }, { ...watch, model: false }, { ...watch, turn: id }, { ...watch, text: '内容' },
      { ...watch, draftBytes: 1 }, { ...watch, changed: false }, { ...watch, url: 'link' },
      { ...approved, text: '字'.repeat(481) }, { ...approved, code: '不得携带' },
      internal ? send : { ...send, model: true }, { ...read, revision },
    ]) assert.equal(validRequest(body, internal), false);
    for (const bad of [null, undefined, false, 1, '', [], {}, revision.slice(1), revision + 'a', revision.toUpperCase()]) {
      assert.equal(validRequest({ ...watch, revision: bad }, internal), false);
      assert.equal(validRequest({ ...approved, revision: bad }, internal), false);
    }
  }
});

function fixture() {
  const now = Date.now(), until = now + 60000;
  const job = { turn: id, finished: true, text: '仅原读取可提交', controller: new AbortController(), until };
  const link = { authorized: true, until, job };
  let calls = 0;
  const transport = dialogTransport({ get() { calls++; throw Error('unexpected model call'); } });
  return { now, until, link, job, transport, get calls() { return calls; },
    receive: (reply, body = watch, at = now, peer = link) => transport.receive(reply, body, peer, at, true, () => true) };
}

test('paired dialog: watch has no contents, never renews the grant, and preserves a completed reply until a read', () => {
  const f = fixture();
  for (const changed of [true, false]) {
    const reply = { state: 'watch', until: f.until, changed };
    assert.deepEqual(f.transport.request(f.link, watch, true), watch);
    const visible = { ...watch, tasks: 'displayed-v1' };
    assert.deepEqual(f.transport.request(f.link, visible, true), visible);
    assert.deepEqual(f.receive(reply), reply);
    assert.equal(f.calls, 0);
    assert.equal(f.link.until, f.until);
    assert.equal(f.link.job, f.job);
    assert.equal(f.job.controller.signal.aborted, false);
    for (const extra of ['text', 'url', 'link', 'auth', 'code', 'revision', 'dialog', 'history', 'notificationPolicy', 'remainingMs', 'inference']) {
      assert.throws(() => f.receive({ ...reply, [extra]: 'private' }), invalid);
    }
    for (const bad of [null, {}, [], { state: 'closed' }, { state: 'busy' }, { state: 'pending' },
      { state: 'ready', until: f.until, dialog: { messages: [], model: 'idle' } }, stale,
      { state: 'denied', detail: 'private' }, { ...reply, until: f.until - 1 }, { ...reply, until: f.until + 1 },
      { ...reply, until: String(f.until) }, { state: 'watch', until: f.until }, { ...reply, changed: 0 },
      { ...reply, changed: null }, { ...reply, changed: 'true' }]) assert.throws(() => f.receive(bad), invalid);
    assert.throws(() => f.receive(reply, read), invalid);
    assert.throws(() => f.receive(reply, watch, f.until), invalid);
    assert.throws(() => f.receive(reply, watch, f.until - 900001), invalid);
    for (const peer of [{}, { ...f.link, authorized: 1 }, { ...f.link, authorized: false }, { ...f.link, until: f.now - 1 }]) {
      assert.throws(() => f.transport.request(peer, watch, true), invalid);
      assert.throws(() => f.receive(reply, watch, f.now, peer), invalid);
    }
  }
  assert.deepEqual(f.transport.request(f.link, read, false), { op: 'dialogFinish', turn: id, text: '仅原读取可提交' });
  assert.equal(f.link.job, f.job);
  f.transport.forget(f.link); // successful mailbox publication
  assert.equal(f.link.job, null);
  assert.deepEqual(f.transport.request(f.link, read, false), read);
  const other = fixture();
  assert.deepEqual(other.receive(denied), denied);
  assert.equal(other.job.controller.signal.aborted, true);
  assert.equal(other.job.text, '');
});

test('paired dialog: stale only applies to guarded sends and cannot carry content or discard a queued job', () => {
  const f = fixture();
  const body = f.transport.request(f.link, send, false);
  assert.deepEqual(body, { ...send, model: false });
  assert.deepEqual(f.receive(stale, body), stale);
  for (const field of ['until', 'messages', 'revision', 'model', 'inference', 'url']) {
    assert.throws(() => f.receive({ ...stale, [field]: 'extra' }, body), invalid);
  }
  const { revision: unused, ...legacy } = body;
  assert.throws(() => f.receive(stale, legacy), invalid);
  assert.throws(() => f.receive(stale, body, f.until), invalid);
  assert.throws(() => f.receive(stale, { ...body, revision: 'invalid' }), invalid);
  assert.throws(() => f.transport.request({}, send, false), invalid);
  assert.throws(() => f.receive({ state: 'ready', until: f.until, dialog: { model: 'idle', messages: [] } }, body), invalid);
  assert.equal(f.link.job, f.job);
  assert.equal(f.calls, 0);
});

// Exercise the real RPC registration and encrypted mailbox without starting a service.
test('paired dialog: encrypted owner watch detects a QQ update, blocks stale sends, rejects extra fields and loses access on revocation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-watch-unit-'));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  t.after(() => {
    for (const file of [requestFile, answerFile, 'runtime-health.json', 'bridge.lock']) {
      fs.rmSync(path.join(dir, file), { force: true });
    }
    fs.rmdirSync(dir);
    fs.rmdirSync(root);
  });
  const bridge = createIdentity(), start = Date.now();
  fs.writeFileSync(path.join(dir, 'bridge.lock'), '4567');
  fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify({
    protocol: 2, instance: randomUUID(), pid: 4567, startedAt: start, at: start,
    workspacePublic: bridge.publicKey, storage: true, stateWritable: true, workspaceTasks: true,
    delegations: { enabled: true, active: 0, paused: 0, awaiting: 0, blocked: 0, completedToday: 0 },
  }));
  let handle, configChecks = 0;
  apply({
    connection: { rpc: { handle(_name, handler) { handle = handler; } } },
    get() { configChecks++; return null; },
  }, { bridgeRoot: root, consolePort: 0 });
  const peer = { signal: new AbortController().signal, principal: { kind: 'owner' } };
  const chat = createWorkspaceDialog({
    owner: () => 'owner:12345', target: () => 'private:12345', now: Date.now, allowed: () => true,
    mine: () => true, tasks: { list: () => [] }, formatTime: () => '', parseTime: () => null,
  });
  const ask = (request, view = id, who = peer) =>
    handle('tasks', { request, view }, new AbortController().signal, who);
  async function exchange(request, transform = reply => reply) {
    const waiting = ask(request);
    await turn();
    const filename = path.join(dir, requestFile);
    const envelope = JSON.parse(fs.readFileSync(filename, 'utf8'));
    fs.unlinkSync(filename);
    const { body, nonce } = bridge.open(envelope);
    assert.equal(validRequest(body, true), true);
    assert.deepEqual(body, request.op === 'dialogSend' ? { ...request, model: false } : request);
    const reply = chat.execute(envelope.from, body, Date.now() + 8000, () => true);
    const packet = bridge.seal(envelope.from, { nonce, at: Date.now(), reply: transform(reply) });
    fs.writeFileSync(path.join(dir, answerFile), JSON.stringify(packet));
    return waiting;
  }
  assert.equal((await ask(watch)).error.code, 'need-connect');
  assert.equal((await ask({ op: 'dialogConnect', dual: true })).error.code, 'denied');
  assert.equal(fs.existsSync(path.join(dir, requestFile)), false);
  const pending = await exchange({ op: 'dialogConnect' });
  assert.equal(pending.value.state, 'pending');
  const before = configChecks;
  assert.equal((await ask(watch)).error.code, 'denied');
  assert.equal((await ask(send)).error.code, 'denied');
  assert.equal(configChecks, before);
  assert.equal(fs.existsSync(path.join(dir, requestFile)), false);
  chat.consent('授权对话 ' + pending.value.code, Date.now()).committed();
  const current = (await exchange(read)).value;
  assert.equal(current.state, 'ready');
  const initial = current.dialog.revision;
  const probe = { op: 'dialogWatch', revision: initial };
  assert.deepEqual((await exchange({ ...probe, tasks: 'displayed-v1' })).value,
    { state: 'watch', until: current.until, changed: false });
  const calls = configChecks;
  assert.ok(calls > 0);
  assert.equal((await ask(probe, 'c'.repeat(32))).error.code, 'need-connect');
  assert.equal((await ask(probe, id, { ...peer, signal: new AbortController().signal })).error.code, 'need-connect');
  assert.equal((await ask({ ...probe, turn: id })).error.code, 'bad-request');
  assert.deepEqual((await exchange(probe)).value, { state: 'watch', until: current.until, changed: false });
  chat.consent('接续对话 请继续上一个话题', Date.now()).committed();
  assert.deepEqual((await exchange(probe)).value, { state: 'watch', until: current.until, changed: true });
  assert.equal((await exchange(probe, value => ({ ...value, notificationPolicy: {} }))).error.code, 'unavailable');
  assert.equal(configChecks, calls);
  const guarded = { ...send, revision: initial };
  assert.deepEqual((await exchange(guarded)).value, stale);
  const next = (await exchange(read)).value.dialog;
  assert.equal(next.messages.length, 1);
  assert.match(next.messages[0].text, /请继续上一个话题/);
  assert.notEqual(next.revision, initial);
  const sent = (await exchange({ ...guarded, revision: next.revision })).value.dialog;
  assert.equal(sent.messages.at(-2).text, send.text);
  const oldClient = (await exchange({ op: 'dialogSend', turn: 'c'.repeat(32), text: '旧页面问题' })).value.dialog;
  assert.equal(oldClient.messages.at(-2).text, '旧页面问题');
  chat.consent('撤销对话', Date.now());
  const latest = { op: 'dialogWatch', revision: oldClient.revision };
  assert.deepEqual((await exchange(latest)).value, denied);
  assert.equal((await ask(latest)).error.code, 'need-connect');
  assert.equal(fs.existsSync(path.join(dir, requestFile)), false);
});

test('paired tasks: access must match the revision, question, caller, grant and isolated sample', () => {
  const now = Date.now(), until = now + 180000;
  const scope = { ...send, taskAccess: true };
  const body = { ...scope, model: true };
  const link = { authorized: true, until };
  const transport = dialogTransport({ get() { return null; } });
  assert.equal(validRequest(scope), true);
  assert.equal(validRequest(body, true), true);
  assert.throws(() => transport.request(link, scope, false), invalid);
  for (const bad of [{ ...scope, taskAccess: false }, { ...scope, revision: undefined },
    { ...scope, taskStats: {} }, { ...read, taskAccess: true }, body]) assert.equal(validRequest(bad), false);
  assert.equal(validRequest({ ...body, model: false }, true), false);
  const taskStats = { openTasks: 2, scheduledReminders: 1, sampledAt: now };
  const inference = { history: [], text: send.text, persona: '小鲸鱼', turn: send.turn, until: now + 25000, taskStats };
  const dialog = { revision: 'f'.repeat(32), model: 'busy', messages: [{ role: 'user', text: send.text, cards: [] }] };
  const receive = (part, request = body, page = dialog) => transport.receive({
    state: 'ready', dialog: page, inference: part, until
  }, request, link, now, true, () => true);
  for (const bad of [undefined, { ...taskStats, title: 'forbidden' }, { ...taskStats, sampledAt: now + 1 },
    { ...taskStats, sampledAt: now - 6000 }, { ...taskStats, openTasks: -1 },
    { ...taskStats, scheduledReminders: 3 }, { ...taskStats, scheduledReminders: 0.5 }, { ...taskStats, openTasks: 1000001 }]) {
    assert.throws(() => receive({ ...inference, taskStats: bad }), invalid);
  }
  assert.throws(() => receive(inference, { ...send, model: true }), invalid);
  assert.throws(() => receive({ ...inference, history: [{ role: 'user', text: 'other' }] }), invalid);
  assert.throws(() => receive({ ...inference, text: 'other' }), invalid);
  assert.throws(() => receive(inference, body, { ...dialog, sync: { state: 'active', remaining: 5, until } }), invalid);
  assert.throws(() => receive(inference, body, { ...dialog, messages: [{ ...dialog.messages[0], shareId: id }] }), invalid);
  assert.equal(link.job, undefined);
});

test('weather opt-in is bound to one local request, one encrypted page and one active lifetime', () => {
  const now = Date.now(), until = now + 800000;
  const weather = 'city-v1', weatherGrant = 'e'.repeat(32);
  const request = { op: 'dialogSync', turn: weatherGrant, revision, weather };
  const regular = { op: 'dialogSync', turn: weatherGrant, revision };
  const waiting = { state: 'pending', weather, weatherGrant, until: now + 100000, code: 'abcdef123456' };
  const active = { state: 'active', weather, weatherGrant, until: now + 560000, remaining: 8 };
  const transport = dialogTransport({ get() { return null; } });
  const link = { authorized: true, until };
  const receive = (sync, body = read, peer = link, inference) => {
    const mobile = body.op === 'dialogPulse';
    const dialog = { model: inference ? 'busy' : 'idle', revision,
      messages: inference ? [{ role: 'user', text: (mobile ? '来自 QQ · ' : '') + send.text, cards: [] }] : [],
      ...(sync && { sync: { ...sync } }) };
    return transport.receive({ state: 'ready', dialog, until, ...(inference && { inference }) },
      body, peer, now, true, () => true);
  };
  for (const internal of [false, true]) {
    for (const exact of [regular, request]) assert.equal(validRequest(exact, internal), true);
    for (const bad of [{ ...request, weather: true }, { ...request, weather: 'public-v2' },
      { ...request, weatherGrant }, { ...request, op: 'dialogSyncOff' }, { ...send, weather },
      { ...read, weather }, { op: 'dialogPulse', weather, model: true }]) {
      assert.equal(validRequest(bad, internal), false);
    }
  }
  assert.throws(() => receive(active), invalid);
  assert.throws(() => receive(waiting, regular), invalid);
  assert.throws(() => receive({ ...waiting, weatherGrant: id }, request), invalid);
  assert.throws(() => receive({ state: 'pending', until: waiting.until, code: waiting.code }, request), invalid);
  // 免授权连接：dialogSync 可当场返回 active，仍须回显本次请求的授权轮次。
  const direct = { authorized: true, until };
  const opened = receive(active, request, direct).dialog.sync;
  assert.equal(opened.state, 'active');
  assert.equal(opened.weather, weather);
  assert.ok(!Object.hasOwn(opened, 'weatherGrant'));
  assert.equal(receive(active, read, direct).dialog.sync.state, 'active');
  assert.throws(() => receive({ ...active, weatherGrant: id }, request, { authorized: true, until }), invalid);
  const pending = receive(waiting, request).dialog.sync;
  assert.equal(pending.weather, weather);
  assert.ok(!Object.hasOwn(pending, 'weatherGrant'));
  assert.throws(() => receive({ ...waiting, code: '0'.repeat(12) }), invalid);
  assert.throws(() => receive(active, read, { ...link }), invalid);
  assert.throws(() => receive({ ...active, weatherGrant: id }), invalid);
  assert.throws(() => receive({ state: 'active', remaining: 4, until: active.until }), invalid);
  const scope = receive(active).dialog.sync;
  assert.equal(scope.weather, weather);
  assert.ok(!Object.hasOwn(scope, 'weatherGrant'));
  assert.throws(() => receive(waiting), invalid);
  assert.throws(() => receive({ ...active, until: active.until + 1 }), invalid);
  const inference = { turn: id, history: [], persona: '小鲸鱼', text: send.text, until: now + 30000 };
  for (const body of [{ ...send, model: true }, { op: 'dialogPulse', model: true }]) {
    for (const bad of [inference, { ...inference, weather: 'public-v2' }, { ...inference, weather, weatherGrant },
      { ...inference, weather, network: true }, { ...inference, weather, taskStats: {} }]) {
      assert.throws(() => receive(active, body, link, bad), invalid);
    }
  }
  assert.equal(link.job, undefined);
  const sending = { ...send, model: true };
  receive(active, sending, link, { ...inference, weather });
  const job = link.job;
  assert.equal(job.turn, id);
  transport.request(link, { ...regular, op: 'dialogSyncOff' }, false);
  assert.ok(job.controller.signal.aborted);
  assert.throws(() => receive(active), invalid);
  assert.throws(() => receive(null, sending, link, { ...inference, weather }), invalid);
  assert.equal(link.job, null);
});

test('web opt-in is bound to one local request, one encrypted page and one active lifetime', () => {
  const now = Date.now(), until = now + 800000;
  const web = 'query-v1', webGrant = 'e'.repeat(32);
  const request = { op: 'dialogSync', turn: webGrant, revision, web };
  const regular = { op: 'dialogSync', turn: webGrant, revision };
  const waiting = { state: 'pending', web, webGrant, until: now + 100000, code: 'abcdef123456' };
  const active = { state: 'active', web, webGrant, until: now + 560000, remaining: 8 };
  const transport = dialogTransport({ get() { return null; } });
  const link = { authorized: true, until };
  const receive = (sync, body = read, peer = link, inference) => {
    const mobile = body.op === 'dialogPulse';
    const dialog = { model: inference ? 'busy' : 'idle', revision,
      messages: inference ? [{ role: 'user', text: (mobile ? '来自 QQ · ' : '') + send.text, cards: [] }] : [],
      ...(sync && { sync: { ...sync } }) };
    return transport.receive({ state: 'ready', dialog, until, ...(inference && { inference }) },
      body, peer, now, true, () => true);
  };
  for (const internal of [false, true]) {
    for (const exact of [regular, request]) assert.equal(validRequest(exact, internal), true);
    for (const bad of [{ ...request, web: true }, { ...request, web: 'public-v2' },
      { ...request, webGrant }, { ...request, op: 'dialogSyncOff' }, { ...send, web },
      { ...read, web }, { op: 'dialogPulse', web, model: true }]) {
      assert.equal(validRequest(bad, internal), false);
    }
  }
  assert.throws(() => receive(active), invalid);
  assert.throws(() => receive({ ...waiting, weather: 'city-v1', weatherGrant: webGrant }, request), invalid);
  assert.throws(() => receive(waiting, regular), invalid);
  assert.throws(() => receive({ ...waiting, webGrant: id }, request), invalid);
  assert.throws(() => receive({ state: 'pending', until: waiting.until, code: waiting.code }, request), invalid);
  // 免授权连接：dialogSync 可当场返回 active，仍须回显本次请求的授权轮次。
  const direct = { authorized: true, until };
  const opened = receive(active, request, direct).dialog.sync;
  assert.equal(opened.state, 'active');
  assert.equal(opened.web, web);
  assert.ok(!Object.hasOwn(opened, 'webGrant'));
  assert.equal(receive(active, read, direct).dialog.sync.state, 'active');
  assert.throws(() => receive({ ...active, webGrant: id }, request, { authorized: true, until }), invalid);
  const pending = receive(waiting, request).dialog.sync;
  assert.equal(pending.web, web);
  assert.ok(!Object.hasOwn(pending, 'webGrant'));
  assert.throws(() => receive({ ...waiting, code: '0'.repeat(12) }), invalid);
  assert.throws(() => receive(active, read, { ...link }), invalid);
  assert.throws(() => receive({ ...active, webGrant: id }), invalid);
  assert.throws(() => receive({ state: 'active', remaining: 4, until: active.until }), invalid);
  const scope = receive(active).dialog.sync;
  assert.equal(scope.web, web);
  assert.ok(!Object.hasOwn(scope, 'webGrant'));
  assert.throws(() => receive(waiting), invalid);
  assert.throws(() => receive({ ...active, until: active.until + 1 }), invalid);
  const inference = { turn: id, history: [], persona: '小鲸鱼', text: send.text, until: now + 30000 };
  for (const body of [{ ...send, model: true }, { op: 'dialogPulse', model: true }]) {
    for (const bad of [inference, { ...inference, web: 'public-v2' }, { ...inference, web, webGrant },
      { ...inference, web, network: true }, { ...inference, web, taskStats: {} }]) {
      assert.throws(() => receive(active, body, link, bad), invalid);
    }
  }
  assert.equal(link.job, undefined);
  const sending = { ...send, model: true };
  receive(active, sending, link, { ...inference, web });
  const job = link.job;
  assert.equal(job.turn, id);
  transport.request(link, { ...regular, op: 'dialogSyncOff' }, false);
  assert.ok(job.controller.signal.aborted);
  assert.throws(() => receive(active), invalid);
  assert.throws(() => receive(null, sending, link, { ...inference, web }), invalid);
  assert.equal(link.job, null);
});


test('tasks opt-in is bound to one local request, one encrypted page and one active lifetime', () => {
  const send = { op: 'dialogSend', turn: id, revision, text: '根据我的任务和提醒数量，帮我安排一下今天的工作节奏？' };
  const now = Date.now(), until = now + 800000;
  const tasks = 'counts-v1', tasksGrant = 'e'.repeat(32);
  const request = { op: 'dialogSync', turn: tasksGrant, revision, tasks };
  const regular = { op: 'dialogSync', turn: tasksGrant, revision };
  const waiting = { state: 'pending', tasks, tasksGrant, until: now + 100000, code: 'abcdef123456' };
  const active = { state: 'active', tasks, tasksGrant, until: now + 560000, remaining: 8 };
  const transport = dialogTransport({ get() { return null; } });
  const link = { authorized: true, until };
  const receive = (sync, body = read, peer = link, inference) => {
    const mobile = body.op === 'dialogPulse';
    const dialog = { model: inference ? 'busy' : 'idle', revision,
      messages: inference ? [{ role: 'user', text: (mobile ? '来自 QQ · ' : '') + send.text, cards: [] }] : [],
      ...(sync && { sync: { ...sync } }) };
    return transport.receive({ state: 'ready', dialog, until, ...(inference && { inference }) },
      body, peer, now, true, () => true);
  };
  for (const internal of [false, true]) {
    for (const exact of [regular, request]) assert.equal(validRequest(exact, internal), true);
    for (const bad of [{ ...request, weather: 'city-v1' }, { ...request, web: 'query-v1' }, { ...request, tasks: true }, { ...request, tasks: 'public-v2' },
      { ...request, tasksGrant }, { ...request, op: 'dialogSyncOff' }, { ...send, tasks },
      { ...read, tasks }, { op: 'dialogPulse', tasks, model: true }]) {
      assert.equal(validRequest(bad, internal), false);
    }
  }
  assert.throws(() => receive(active), invalid);
  assert.throws(() => receive(waiting, regular), invalid);
  assert.throws(() => receive({ ...waiting, tasksGrant: id }, request), invalid);
  assert.throws(() => receive({ state: 'pending', until: waiting.until, code: waiting.code }, request), invalid);
  // 免授权连接：dialogSync 可当场返回 active，仍须回显本次请求的授权轮次。
  const direct = { authorized: true, until };
  const opened = receive(active, request, direct).dialog.sync;
  assert.equal(opened.state, 'active');
  assert.equal(opened.tasks, tasks);
  assert.ok(!Object.hasOwn(opened, 'tasksGrant'));
  assert.equal(receive(active, read, direct).dialog.sync.state, 'active');
  assert.throws(() => receive({ ...active, tasksGrant: id }, request, { authorized: true, until }), invalid);
  const pending = receive(waiting, request).dialog.sync;
  assert.equal(pending.tasks, tasks);
  assert.ok(!Object.hasOwn(pending, 'tasksGrant'));
  assert.throws(() => receive({ ...waiting, code: '0'.repeat(12) }), invalid);
  assert.throws(() => receive(active, read, { ...link }), invalid);
  assert.throws(() => receive({ ...active, tasksGrant: id }), invalid);
  assert.throws(() => receive({ state: 'active', remaining: 4, until: active.until }), invalid);
  const scope = receive(active).dialog.sync;
  assert.equal(scope.tasks, tasks);
  assert.ok(!Object.hasOwn(scope, 'tasksGrant'));
  assert.throws(() => receive(waiting), invalid);
  assert.throws(() => receive({ ...active, until: active.until + 1 }), invalid);
  const taskStats = { openTasks: 2, scheduledReminders: 1, sampledAt: now };
  const inference = { turn: id, history: [], persona: '小鲸鱼', text: send.text, until: now + 30000 };
  assert.equal(pairedTaskQuestion(send.text), true);
  assert.equal(pairedTaskQuestion('根据我的任务概况，给我一些安排建议。'), true);
  for (const other of ['还有几项任务？', send.text + '转发给别人', '不要' + send.text, '根据邮件给我安排建议', send.text + '\n']) {
    assert.equal(pairedTaskQuestion(other), false);
  }
  const good = { ...inference, taskStats };
  const stop = { ...regular, op: 'dialogSyncOff' };
  for (const body of [{ ...send, model: true }, { op: 'dialogPulse', model: true }]) {
    for (const bad of [inference, { ...good, tasks }, { ...good, web: 'query-v1' },
      { ...good, history: [{ role: 'user', text: '私事' }] }, { ...good, taskStats: { ...taskStats, title: '私事' } },
      { ...good, taskStats: { ...taskStats, sampledAt: now - 1 } }]) {
      assert.throws(() => receive(active, body, link, bad), invalid);
    }
    const original = send.text;
    send.text = '普通提问';
    assert.throws(() => receive(active, body.op === 'dialogPulse' ? body : { ...body, text: send.text },
      link, { ...good, text: send.text }), invalid);
    send.text = original;
    receive(active, body, link, good);
    const job = link.job;
    assert.equal(job.turn, id);
    transport.request(link, stop, false);
    assert.ok(job.controller.signal.aborted);
    assert.throws(() => receive(active), invalid);
    assert.throws(() => receive(null, body, link, good), invalid);
    receive(waiting, request);
  }
});

test('completion preview is a distinct latest reminder decision, never a task id or a second approval', () => {
  const now = Date.now(), until = now + 600000;
  const transport = dialogTransport({ get() { return null; } });
  const card = { kind: 'reminder', action: 'complete', title: '交报告', detail: '提前完成',
    ticket: id, expires: now + 60000 };
  const line = cards => ({ role: 'assistant', text: '请确认', cards });
  const receive = (cards, extra = []) => transport.receive({ state: 'ready', until,
    dialog: { revision, model: 'idle', messages: [line(cards), ...extra] } },
    read, { authorized: true, until }, now, false, () => true);
  const shown = receive([{ ...card }]).dialog.messages[0].cards[0];
  assert.equal(shown.action, 'complete');
  assert.equal(shown.expiresInMs, 60000);
  assert.equal(validRequest({ op: 'dialogDecide', ticket: id, turn: revision, accept: true }), true);
  assert.equal(validRequest({ op: 'dialogDecide', ticket: id, turn: revision, accept: true, action: 'complete' }), false);
  for (const patch of [{ action: 'done' }, { kind: 'task' }, { ticket: '1234' },
    { id: 'c_' + '1'.repeat(16) }, { expires: now + 300001 }, { action: 'complete', accept: true }]) {
    assert.throws(() => receive([{ ...card, ...patch }]), invalid);
  }
  assert.throws(() => receive([{ ...card }, { ...card }]), invalid);
  assert.throws(() => receive([{ ...card }], [line([])]), invalid);
  const { ticket, expires, ...historical } = card;
  assert.equal(receive([historical], [line([])]).dialog.messages[0].cards[0].ticket, undefined);
});

test('one-step pairing requires an exact request, a pinned view and its own unchanged challenge', () => {
  const connect = { op: 'dialogConnect', dual: true };
  for (const internal of [false, true]) {
    assert.equal(validRequest(connect, internal), true);
    for (const bad of [{ ...connect, dual: false }, { ...connect, dual: 1 }, { ...connect, resume: true },
      { ...connect, tasks: 'counts-v1' }, { ...connect, op: 'dialogRead' }]) assert.equal(validRequest(bad, internal), false);
  }
  const now = Date.now();
  const api = dialogTransport({ get() { return null; } });
  const accept = (link, body, result, at = now) => api.receive(structuredClone(result), body, link, at, false, () => true);
  const challenge = { state: 'pending', dual: true, code: '123456789abc', until: now + 120000 };
  const sync = { state: 'active', remaining: 8, until: now + 600000 };
  const ready = { state: 'ready', until: now + 900000, dialog: { revision, model: 'idle', messages: [], sync } };
  const page = { dualRequested: true };
  assert.throws(() => accept({}, connect, challenge), invalid);
  assert.throws(() => accept(page, connect, ready), invalid);
  assert.throws(() => accept(page, read, ready), invalid);
  assert.throws(() => accept(page, connect, { ...challenge, dual: false }), invalid);
  assert.equal(accept(page, connect, challenge).dual, true);
  assert.equal(accept(page, read, challenge).code, challenge.code);
  for (const bad of [{ ...challenge, code: 'f'.repeat(12) }, { ...challenge, until: challenge.until - 5 },
    { ...challenge, dual: false }, { ...ready, until: ready.until - 1000 }]) {
    assert.throws(() => accept(page, read, bad), invalid);
  }
  const { sync: omit, ...ordinary } = ready.dialog;
  assert.throws(() => accept(page, read, { ...ready, dialog: ordinary }), invalid);
  for (const extra of [{ remaining: 0 }, { until: sync.until + 5 }, { tasks: 'counts-v1', tasksGrant: id },
    { web: 'query-v1', webGrant: id }, { weather: 'city-v1', weatherGrant: id }]) {
    assert.throws(() => accept(page, read, { ...ready, dialog: { ...ordinary, sync: { ...sync, ...extra } } }), invalid);
  }
  assert.throws(() => accept({ ...page }, read, ready), invalid);
  assert.equal(page.authorized, undefined);
  assert.equal(accept(page, read, ready).dialog.sync.remaining, 8);
  assert.equal(accept(page, read, { ...ready, dialog: ordinary }).state, 'ready');
});

const enroll = { op: 'dialogConnect', dual: true, recover: 'once' };
const recover = { ...enroll, recover: 'return' };
test('one-use return: exact transport shape, fresh blank frame and no extra duration, turns or tools', () => {
  for (const internal of [true, false]) {
    for (const request of [enroll, recover]) assert.equal(validRequest(request, internal), true);
    for (const bad of [{ ...enroll, dual: false }, { ...enroll, recover: true }, { ...enroll, recover: 'auto' },
      { ...recover, resume: true }, { ...recover, op: 'dialogRead' }, { op: 'dialogConnect', recover: 'return' }]) {
      assert.equal(validRequest(bad, internal), false);
    }
  }
  const transport = dialogTransport({ get() { return null; } });
  const now = Date.now();
  const until = now + 450000;
  const link = { dualRequested: true, returning: { until, remaining: 4 } };
  const sync = { state: 'active', remaining: 3, until };
  const ready = { state: 'ready', until: until + 300000, dialog: { model: 'idle', messages: [], sync, revision } };
  const receive = (r, body = recover) => transport.receive(structuredClone(r), body, link, now, false, () => true);
  assert.throws(() => receive(ready, enroll), invalid);
  assert.throws(() => receive(ready, read), invalid);
  assert.throws(() => receive({ state: 'pending', code: '123456789abc', until: now + 40000, dual: true }), invalid);
  for (const patch of [{ remaining: 5 }, { remaining: 0 }, { until: until + 1 }, { tasks: 'counts-v1', tasksGrant: id }]) {
    const info = { ...sync, ...patch };
    assert.throws(() => receive({ ...ready, until: info.until + 300000, dialog: { ...ready.dialog, sync: info } }), invalid);
  }
  for (const patch of [{ messages: [{ role: 'user', text: '旧页' }] }, { model: 'busy' }, { model: 'uncertain' }]) {
    assert.throws(() => receive({ ...ready, dialog: { ...ready.dialog, ...patch } }), invalid);
  }
  assert.equal(link.authorized, undefined);
  assert.equal(receive(ready).dialog.sync.remaining, 3);
  assert.equal(receive(ready, read).state, 'ready');
});

for (const withContext of [false, true]) test('one-use return validates original view, peer and mode, context=' + withContext, async t => {
  const enroll = { op: 'dialogConnect', dual: true, recover: withContext ? 'context' : 'once' };
  const recover = { ...enroll, recover: withContext ? 'continue' : 'return' };
  let key;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-return-unit-'));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let handle, bridge, bridgeSession;
  const peer = { signal: new AbortController().signal, principal: { kind: 'owner' } };
  const signal = () => new AbortController().signal;
  apply({ connection: { rpc: { handle(_name, handler) { handle = handler; } } }, get: () => null },
    { bridgeRoot: root, consolePort: 0 });
  async function boot() {
    bridge = createIdentity();
    const at = Date.now();
    fs.writeFileSync(path.join(dir, 'bridge.lock'), '4567');
    fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify({
      protocol: 2, instance: randomUUID(), pid: 4567, startedAt: at, at,
      workspacePublic: bridge.publicKey, storage: true, stateWritable: true, workspaceTasks: true,
      delegations: { enabled: true, active: 0, paused: 0, awaiting: 0, blocked: 0, completedToday: 0 }
    }));
    bridgeSession = (await handle('snapshot', {}, signal(), peer)).value.bridgeSession;
    assert.match(bridgeSession, /^[a-f0-9]{32}$/);
  }
  let original;
  const ask = (request, view = id, host = peer) => handle('tasks', { view, request, bridgeSession }, signal(), host);
  async function exchange(request, reply) {
    const pending = ask(request);
    await turn();
    const file = path.join(dir, requestFile);
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
    original ??= envelope.from;
    assert.equal(envelope.from, original);
    const { body, nonce } = bridge.open(envelope);
    if (withContext && request.recover) {
      assert.match(body.historyKey, /^[a-f0-9]{64}$/);
      key ??= body.historyKey;
      assert.equal(body.historyKey, key);
      assert(!JSON.stringify(envelope).includes(key));
      delete body.historyKey;
    }
    assert.deepEqual(body, request);
    fs.writeFileSync(path.join(dir, answerFile), JSON.stringify(bridge.seal(original, { nonce, at: Date.now(), reply })));
    const result = (await pending).value;
    if (key) assert(!JSON.stringify([request, result]).includes(key));
    return result;
  }
  await boot();
  const at = Date.now();
  const challenge = { state: 'pending', code: '0123456789ab', until: at + 120000, dual: true, recover: enroll.recover };
  const reply = { state: 'ready', until: at + 900000, dialog: { model: 'idle', revision, messages: [],
    sync: { state: 'active', until: at + 600000, remaining: 8 } } };
  assert.equal((await exchange(enroll, challenge)).recover, enroll.recover);
  assert.equal((await exchange(read, reply)).state, 'ready');
  assert.equal((await ask(recover)).error.code, 'denied');
  await boot();
  assert.equal((await ask({ ...recover, recover: withContext ? 'return' : 'continue' })).error.code, 'denied');
  assert.equal((await ask(recover, revision)).error.code, 'denied');
  assert.equal((await ask(recover, id, { ...peer, signal: signal() })).error.code, 'denied');
  assert.equal((await handle('tasks', { view: id, request: recover }, signal(), peer)).error.code, 'denied');
  assert(!fs.existsSync(path.join(dir, requestFile)));
  assert.equal((await exchange(recover, reply)).state, 'ready');
  await boot();
  assert.equal((await ask(recover)).error.code, 'denied');
  assert(!fs.existsSync(path.join(dir, requestFile)));
});

test('context recovery accepts completed bounded pairs only on the separate one-use grant', () => {
  for (const mode of ['context', 'continue']) {
    const request = { ...enroll, recover: mode };
    const sealed = { ...request, historyKey: 'a'.repeat(64) };
    assert(validRequest(request));
    assert(!validRequest(request, true));
    assert(!validRequest(sealed));
    assert(validRequest(sealed, true));
    assert(!validRequest({ ...sealed, historyKey: 'A'.repeat(64) }, true));
    assert(!validRequest({ ...sealed, recover: 'return' }, true));
  }
  const t = dialogTransport({ get() { return null; } });
  const now = Date.now(), until = now + 420000;
  const link = { dualRequested: true, contextReturn: true, returning: { until, remaining: 7 } };
  const user = { role: 'user', text: '活动叫什么？', cards: [] };
  const answer = { role: 'assistant', text: '青桐', cards: [] };
  const pair = [user, answer];
  function resume(messages, remaining = 4, mode = 'continue') {
    const sync = { state: 'active', until, remaining };
    return t.receive({ state: 'ready', until: until + 300000, dialog: { messages, sync, revision, model: 'idle' } },
      { ...recover, recover: mode }, link, now, false, () => true);
  }
  assert.throws(() => resume([], 4, 'return'), invalid);
  assert.throws(() => resume([...pair, ...pair], 7), invalid);
  for (const messages of [[user], [answer, user], [...pair, ...pair, ...pair, ...pair],
    [{ ...user, shareId: id }, answer], [user, { ...answer, text: 'x'.repeat(741) }],
    [user, { ...answer, cards: [{ kind: 'task', title: '确认', detail: '任务' }] }]]) {
    assert.throws(() => resume(messages), invalid);
  }
  assert(!link.authorized);
  assert.equal(resume([...pair, ...pair, ...pair]).dialog.messages.length, 6);
});

test('paired inference: only a fresh sealed turn of the same peer remains usable without UI polling', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-live-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const host = createIdentity(), bridge = createIdentity(), file = path.join(dir, 'workspace-dialog-live.json');
  const at = Date.now(), until = at + 30000;
  const proof = { nonce: id, turn: revision, at, until };
  const check = () => liveDialogTurn(dir, host, bridge.publicKey, id, revision, until, at - 7000);
  const write = (patch = {}, source = bridge) => fs.writeFileSync(file, JSON.stringify(source.seal(host.publicKey, { ...proof, ...patch })));
  assert(!check()());
  for (const patch of [{ turn: id }, { nonce: revision }, { at: at + 10000 }, { at: at - 6000 },
    { until: until - 1 }, { more: true }]) {
    write(patch);
    assert(!check()());
  }
  write({}, createIdentity());
  assert(!check()());
  write();
  const live = check();
  assert(live());
  write({ at: at - 1 });
  assert(!live());
  write();
  assert(!live());
  const next = check();
  assert(next());
  fs.writeFileSync(file, '{}');
  assert(!next());
  write();
  assert(!next());
  fs.writeFileSync(file, 'x'.repeat(2049));
  assert(!check()());
});

test('page-duration pairing pins the exact challenge, expiration and non-increasing turn ceiling', () => {
  const duration = 'page-v1';
  const connect = { op: 'dialogConnect', dual: true, duration };
  for (const internal of [false, true]) {
    assert.equal(validRequest(connect, internal), true);
    for (const bad of [{ ...connect, dual: false }, { ...connect, duration: 900000 }, { ...connect, recover: 'once' },
      { ...connect, tasks: 'counts-v1' }, { ...connect, web: 'query-v1' }, { ...connect, op: 'dialogRead' }]) {
      assert.equal(validRequest(bad, internal), false);
    }
  }
  const now = Date.now(), until = now + 900000;
  const api = dialogTransport({ get() { return null; } });
  const accept = (link, body, result, at = now) => api.receive(structuredClone(result), body, link, at, false, () => true);
  const challenge = { state: 'pending', dual: true, duration, code: '123456789abc', until: now + 120000 };
  const frame = sync => ({ state: 'ready', until, dialog: { revision, model: 'idle', messages: [], ...(sync && { sync }) } });
  const full = { state: 'active', remaining: 16, until, duration };
  const basic = { state: 'active', remaining: 8, until: now + 600000 };
  const link = { dualRequested: true };
  const { duration: ignored, ...normal } = challenge;
  assert.throws(() => accept(link, { op: 'dialogConnect', dual: true }, challenge), invalid);
  assert.throws(() => accept(link, connect, normal), invalid);
  assert.equal(accept(link, connect, challenge).duration, duration);
  assert.throws(() => accept(link, read, normal), invalid);
  assert.equal(accept(link, read, challenge).duration, duration);
  assert.throws(() => accept({ ...link }, read, frame(full)), invalid);
  for (const sync of [basic, { ...full, remaining: 17 }, { ...full, until: until - 1 },
    { ...full, web: 'query-v1', webGrant: id }, { ...full, tasks: 'counts-v1', tasksGrant: id }]) {
    assert.throws(() => accept(link, read, frame(sync)), invalid);
  }
  assert.equal(accept(link, read, frame(full)).dialog.sync.remaining, 16);
  assert.equal(accept(link, read, frame({ ...full, remaining: 7 }), now + 610000).dialog.sync.remaining, 7);
  assert.throws(() => accept(link, read, frame({ ...full, remaining: 8 }), now + 620000), invalid);
  assert.throws(() => accept(link, read, frame({ ...full, remaining: 6 }), until), invalid);
  assert.equal(accept(link, read, frame(null), until - 1).state, 'ready');
  assert.throws(() => accept(link, read, frame({ ...full, remaining: 6 }), until - 1), invalid);
});
