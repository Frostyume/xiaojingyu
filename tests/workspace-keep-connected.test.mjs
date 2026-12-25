import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { openDatabase } from '../runtime/kernel/db.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const clientSource = fs.readFileSync(
  new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url),
  'utf8',
);
const MINUTE = 60_000;
const EXPIRED_JUMP = 16 * MINUTE;
const formatTime = at => {
  const d = new Date(at);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// ---------- Backend fixture (real createTaskWorkspace + sealed IPC) ----------

function backendFixture(t, options = {}) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-keepconn-'));
  const dir = path.join(base, 'synthetic', 'state');
  fs.mkdirSync(dir, { recursive: true });
  const keyDir = path.join(base, 'keys');
  fs.mkdirSync(keyDir, { recursive: true });
  const keyFile = path.join(keyDir, 'memory.key');
  fs.writeFileSync(keyFile, Buffer.alloc(32, 9));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const f = {
    db,
    dir,
    principal: 'owner:12345',
    session: 'private:12345',
    at: Date.UTC(2026, 5, 1, 12),
    allowed: true,
    history: false,
    cfg: { ownerQQ: '12345', simulation: { lifeButler: { enabled: false, modules: {} } } },
  };
  const tasks = {
    list: () => [],
    get: () => null,
  };
  const workspace = createTaskWorkspace({
    persona: () => '小鲸鱼',
    db,
    tasks,
    owner: () => f.principal,
    target: () => f.session,
    cfg: f.cfg,
    appOptions: {
      writer: () => ({}),
      life: () => null,
      resync: () => {},
    },
    appsAllowed: () => f.allowed,
    memoryOptions: { stateDir: dir, keyFile, checkKey: () => true },
    allowed: () => f.allowed,
    historyAllowed: () => f.history,
    mine: row => row?.owner === f.principal && row?.target_session === f.session,
    now: () => f.at,
    formatTime,
    runCommand: fn => fn(),
    invalidate: () => {},
    ...options,
  });
  const peer = createIdentity();
  let seq = 0;
  f.workspace = workspace;
  f.peer = peer;
  f.rpcAs = (identity, body) => {
    const remote = workspace.publicKey();
    const nonce = (++seq).toString(16).padStart(32, '0');
    const packet = identity.seal(remote, { body, at: f.at, nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(packet), { flag: 'wx' });
    workspace.poll(dir, () => true);
    const ans = path.join(dir, answerFile);
    const reply = identity.open(JSON.parse(fs.readFileSync(ans, 'utf8')));
    fs.unlinkSync(ans);
    assert.equal(reply.nonce, nonce);
    return reply.reply;
  };
  f.rpc = body => f.rpcAs(peer, body);
  return f;
}

const READ_CASES = [
  ['list', { op: 'connect' }, { op: 'list', page: 0 }, 'disconnect'],
  ['today', { op: 'connect' }, { op: 'today' }, 'disconnect'],
  ['appRead', { op: 'appConnect' }, { op: 'appRead' }, 'appClose'],
  ['readingList', { op: 'readingConnect' }, { op: 'readingList', page: 0 }, 'readingClose'],
  ['memoryRead', { op: 'memoryConnect' }, { op: 'memoryRead' }, 'memoryClose'],
  ['preferenceRead', { op: 'preferenceConnect' }, { op: 'preferenceRead' }, 'preferenceClose'],
  ['quietRead', { op: 'quietConnect' }, { op: 'quietRead' }, 'quietClose'],
  ['quotaRead', { op: 'quotaConnect' }, { op: 'quotaRead' }, 'quotaClose'],
  ['pauseRead', { op: 'pauseConnect' }, { op: 'pauseRead' }, 'pauseClose'],
  ['companionRead', { op: 'companionConnect' }, { op: 'companionRead' }, 'companionClose'],
];

test('backend: requireAuthorization=false transparently renews expired grants after 16m for read ops', t => {
  const f = backendFixture(t, { requireAuthorization: false });
  for (const [label, connectBody, readBody] of READ_CASES) {
    const initial = f.rpc(connectBody);
    assert.equal(initial.state, 'ready', `${label} initial connect`);
    assert.ok(Number.isSafeInteger(initial.until), `${label} initial until`);

    f.at += EXPIRED_JUMP;
    const renewed = f.rpc(readBody);
    assert.equal(renewed.state, 'ready', `${label} should auto-renew after 16m`);
    assert.ok(
      Number.isSafeInteger(renewed.until) && renewed.until > initial.until,
      `${label} renewed until (${renewed.until}) must exceed initial (${initial.until})`,
    );
  }
});

test('backend: explicit disconnect / *Close returns closed without auto-renewal', t => {
  const f = backendFixture(t, { requireAuthorization: false });
  for (const [label, connectBody, , closeOp] of READ_CASES) {
    const initial = f.rpc(connectBody);
    assert.equal(initial.state, 'ready', `${label} initial connect`);
    const closed = f.rpc({ op: closeOp });
    assert.deepEqual(closed, { state: 'closed' }, `${label} ${closeOp} must return closed`);
  }
});

test('backend: requireAuthorization=true strictly returns denied after 16m expiry (zero auto-renewal)', t => {
  const f = backendFixture(t, { requireAuthorization: true });
  const grantByCommand = (label, connectBody, consentFn, commandPrefix, needsRef = false) => {
    const pending = f.rpc(connectBody);
    assert.equal(pending.state, 'pending', `${label} pending`);
    const res = needsRef
      ? consentFn(`${commandPrefix} ${pending.code}`, f.at, `ref-${label}-${pending.code}`)
      : consentFn(`${commandPrefix} ${pending.code}`, f.at);
    assert.equal(typeof res?.committed, 'function', `${label} consent must commit`);
    res.committed();
  };

  const w = f.workspace;
  grantByCommand('tasks', { op: 'connect' }, w.consent, '授权任务台', true);
  grantByCommand('app', { op: 'appConnect' }, w.appConsent, '授权应用台', true);
  grantByCommand('reading', { op: 'readingConnect' }, w.readingConsent, '授权阅读清单', true);
  grantByCommand('memory', { op: 'memoryConnect' }, w.memoryConsent, '授权记忆');
  grantByCommand('preference', { op: 'preferenceConnect' }, w.preferenceConsent, '授权偏好');
  grantByCommand('quiet', { op: 'quietConnect' }, w.quietConsent, '授权静默');
  grantByCommand('quota', { op: 'quotaConnect' }, w.quotaConsent, '授权打扰预算');
  grantByCommand('pause', { op: 'pauseConnect' }, w.pauseConsent, '授权主动通知');
  grantByCommand('companion', { op: 'companionConnect' }, w.companionConsent, '授权陪伴');

  // Verify all grants are currently live before jumping time.
  for (const [label, , readBody] of READ_CASES) {
    assert.equal(f.rpc(readBody).state, 'ready', `${label} ready before expiry`);
  }

  f.at += EXPIRED_JUMP;
  for (const [label, , readBody] of READ_CASES) {
    assert.deepEqual(f.rpc(readBody), { state: 'denied' }, `${label} must stay denied when requireAuthorization=true`);
  }
});

test('backend boundary: readOnly mode calling tomorrow/slots/approvals does not churn existing task grant', t => {
  const f = backendFixture(t, { requireAuthorization: false });
  f.allowed = false;
  f.history = true;
  const initial = f.rpc({ op: 'connect' });
  assert.equal(initial.state, 'ready');
  assert.equal(initial.readOnly, true);

  f.at += 5000;
  for (const body of [{ op: 'tomorrow' }, { op: 'slots', day: 'today', minutes: 30 }, { op: 'approvals' }]) {
    const reply = f.rpc(body);
    assert.deepEqual(reply, { state: 'denied' }, `${body.op} must remain denied in readOnly mode`);
  }
  const after = f.rpc({ op: 'list', page: 0 });
  assert.equal(after.state, 'ready');
  assert.equal(after.until, initial.until, 'readOnly denied reads must not reset/rotate grant.until');
});

test('backend boundary: dialogRead with stale peer grant or dual pending without resetConnectState(dialogConnect)', t => {
  const f = backendFixture(t, { requireAuthorization: false });
  const peerA = createIdentity();
  const peerB = createIdentity();
  const first = f.rpcAs(peerA, { op: 'dialogConnect' });
  assert.equal(first.state, 'ready');
  // Another peer tries dialogRead while peerA holds dialog grant (not expired).
  const second = f.rpcAs(peerB, { op: 'dialogRead' });
  assert.equal(second.state, 'denied', 'second peer cannot hijack active dialog grant without reset');
  // Advance past 16 minutes so peerA grant expires naturally; peerB should connect cleanly.
  f.at += EXPIRED_JUMP;
  const recovered = f.rpcAs(peerB, { op: 'dialogRead' });
  assert.equal(recovered.state, 'ready', 'expired dialogRead must transparently renew');
});

// ---------- Plugin index.js snapshot passthrough ----------

function pluginFixture(t, healthPatch = {}) {
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-keepconn-idx-'));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const key = createIdentity();
  const pid = 6789;
  const health = {
    protocol: 2,
    at: Date.now(),
    startedAt: Date.now() - 60_000,
    pid,
    instance: randomUUID(),
    workspacePublic: key.publicKey,
    workspaceTasks: true,
    workspaceApps: true,
    stateWritable: true,
    storage: true,
    delegations: { enabled: true, active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 },
    policyReady: true,
    ...healthPatch,
  };
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(pid));
  fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify(health));
  let call;
  apply({
    connection: {
      rpc: {
        handle(channel, callback) {
          assert.equal(channel, '/whale-workspace');
          call = callback;
        },
      },
    },
  }, { bridgeRoot });
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  return () => call('snapshot', {}, new AbortController().signal, owner);
}

test('plugin index.js: workspaceAutoConnect=true passes autoConnect=true; omitted keeps exact legacy keys', async t => {
  const snapLegacy = await pluginFixture(t)();
  const snapFalse = await pluginFixture(t, { workspaceAutoConnect: false })();
  const snapTrue = await pluginFixture(t, { workspaceAutoConnect: true })();

  assert.equal(snapLegacy.ok, true);
  assert.equal(snapFalse.ok, true);
  assert.equal(snapTrue.ok, true);
  assert.equal(Object.hasOwn(snapLegacy.value, 'autoConnect'), false);
  assert.equal(Object.hasOwn(snapFalse.value, 'autoConnect'), false);
  assert.deepEqual(Object.keys(snapFalse.value).sort(), Object.keys(snapLegacy.value).sort());
  assert.equal(snapTrue.value.autoConnect, true);
  assert.deepEqual(
    Object.keys(snapTrue.value).sort(),
    [...Object.keys(snapLegacy.value), 'autoConnect'].sort(),
  );
});

// ---------- Frontend client.js VM harness ----------

function mountClient(t, { standalone = true } = {}) {
  let plugin, panel, workspace, dispose;
  const win = { crypto: globalThis.crypto, __ModuleLoader__: { load(value) { plugin = value; } } };
  const listeners = new Map();
  const events = {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
  };
  const doc = {
    hidden: false,
    ...events,
    defaultView: events,
    createElement: tag => new FakeNode(tag),
    createElementNS: (_, tag) => new FakeNode(tag),
  };
  class FakeNode {
    constructor(tag) {
      this.tag = tag;
      this.ownerDocument = doc;
      this.children = [];
      this.style = {};
      this.dataset = {};
      this.value = '';
      this.className = '';
      this.classList = {
        add: () => {},
        remove: () => {},
        contains: c => (this.className || '').split(/\s+/).includes(c),
        toggle: () => {},
      };
    }
    get isConnected() { return root.walk().includes(this); }
    append(...items) { this.children.push(...items); }
    prepend(...items) { this.children.unshift(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(name, value) { this[name] = value; }
    getAttribute(name) { return this[name] ?? null; }
    removeAttribute(name) { delete this[name]; }
    hasAttribute(name) { return Object.hasOwn(this, name); }
    addEventListener() {}
    removeEventListener() {}
    walk() { return [this, ...this.children.flatMap(item => item && typeof item.walk === 'function' ? item.walk() : [])]; }
    focus() {}
    click() { this.onclick?.(); }
    querySelectorAll(sel) { return this.walk().filter(node => matches(node, sel)); }
    querySelector(sel) { return this.walk().find(node => matches(node, sel)); }
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  const matches = (node, sel) => sel.split(',').some(part => {
    const s = part.trim();
    if (!s) return false;
    if (s.startsWith('.')) return (node.className || '').split(/\s+/).includes(s.slice(1));
    return node.tag === s;
  });
  const root = new FakeNode('root');
  let time = Date.UTC(2026, 5, 1, 12, 0, 0);
  let seq = 0;
  const timers = new Map();
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const rpcCalls = [];

  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  };

  vm.runInNewContext(clientSource, {
    window: win,
    Blob,
    URL,
    AbortController,
    TextEncoder,
    Date: FakeDate,
    setTimeout(run, ms) {
      const id = ++seq;
      timers.set(id, { at: time + Math.max(0, Number(ms) || 0), run });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  });

  const rpc = {
    call: (channel, method, data, signal) => new Promise(resolve => {
      const entry = { channel, method, body: structuredClone(data), signal, settled: false };
      if (method === 'tasks') {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        rpcCalls.push(entry);
      }
      entry.resolve = value => {
        if (!entry.settled) {
          entry.settled = true;
          if (method === 'tasks') inFlight -= 1;
          resolve(value);
        }
      };
      requests.push(entry);
    }),
  };
  if (standalone) rpc.standalone = true;

  plugin.factory(() => ({
    useRef: () => ({ current: root }),
    createElement() {},
    useEffect(fn) { dispose = fn(); },
  })).apply({
    layout: { selectPanel() {} },
    slots: {
      inject: (_, register) => register(),
      register(def, component) {
        if (def.name === 'main') { panel = component; workspace = def.inject(); }
      },
    },
    connection: { rpc },
  });
  panel(workspace);
  t.after(() => dispose?.());

  const flush = async (turns = 6) => {
    for (let i = 0; i < turns; i++) await new Promise(done => setImmediate(done));
  };
  const allText = () => root.walk().filter(n => n.tag !== 'style').map(n => n.textContent || '').join(' ');
  const findBtn = label => root.walk().find(n => n.tag === 'button' && (n.textContent === label || n['aria-label'] === label));
  const press = label => {
    const btn = findBtn(label);
    assert.ok(btn?.onclick, `button not found: ${label}`);
    btn.onclick();
  };
  const makeSnapshot = (extra = {}) => ({
    ok: true,
    value: {
      state: 'snapshot',
      at: time,
      remainingMs: 30_000,
      taskAccess: true,
      appAccess: true,
      writable: true,
      taskReady: true,
      autoConnect: true,
      bridgeSession: 'a'.repeat(32),
      delegations: { enabled: true },
      ...extra,
    },
  });
  const makeReply = op => {
    const until = time + 15 * MINUTE;
    const rev = 'b'.repeat(32);
    if (op === 'connect' || op === 'list') {
      return { ok: true, value: { state: 'ready', readOnly: false, until, remainingMs: 30_000, page: 0, total: 0, items: [] } };
    }
    if (op === 'disconnect' || op.endsWith('Close')) {
      return { ok: true, value: { state: 'closed' } };
    }
    if (op === 'appConnect' || op === 'appRead') {
      return { ok: true, value: { state: 'ready', until, remainingMs: 30_000, apps: [], services: [] } };
    }
    if (op === 'memoryConnect' || op === 'memoryRead') {
      return { ok: true, value: { state: 'ready', revision: rev, items: [], outcome: 'current', until, remainingMs: 30_000 } };
    }
    if (op === 'preferenceConnect' || op === 'preferenceRead') {
      return { ok: true, value: { state: 'ready', style: 'default', revision: rev, updatedAt: 0, outcome: 'current', until, remainingMs: 30_000 } };
    }
    if (op === 'readingConnect' || op === 'readingList') {
      return { ok: true, value: { state: 'ready', until, remainingMs: 30_000, page: 0, total: 0, rows: [] } };
    }
    if (op === 'companionConnect' || op === 'companionRead') {
      return { ok: true, value: { state: 'ready', blocked: null, revision: rev, updatedAt: 0, outcome: 'current', until, remainingMs: 30_000 } };
    }
    if (op === 'pauseConnect' || op === 'pauseRead') {
      return { ok: true, value: { state: 'ready', paused: null, revision: rev, updatedAt: 0, outcome: 'current', until, remainingMs: 30_000 } };
    }
    if (op === 'quietConnect' || op === 'quietRead') {
      return { ok: true, value: { state: 'ready', quiet: null, revision: rev, updatedAt: 0, outcome: 'current', until, remainingMs: 30_000 } };
    }
    if (op === 'quotaConnect' || op === 'quotaRead') {
      return { ok: true, value: { state: 'ready', quota: null, revision: rev, updatedAt: 0, outcome: 'current', until, remainingMs: 30_000,
        usage: { at: time, until: time + 30_000, used: 0, remaining: 10, limit: 10 } } };
    }
    return { ok: true, value: { state: 'closed' } };
  };
  const drainRequests = async () => {
    let handled = 0;
    for (let round = 0; round < 30; round++) {
      await flush(4);
      let progressed = false;
      const dueNow = [...timers.entries()].filter(([, task]) => task.at <= time).sort((a, b) => a[1].at - b[1].at);
      for (const [id, task] of dueNow) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        task.run();
        progressed = true;
      }
      await flush(4);
      const pending = requests.filter(r => !r.settled && !r.signal?.aborted);
      for (const req of pending) {
        if (req.method === 'snapshot') req.resolve(makeSnapshot());
        else if (req.method === 'tasks') req.resolve(makeReply(req.body?.request?.op || ''));
        else if (req.method === 'consoleImage') req.resolve({ ok: false, error: { code: 'missing' } });
        else req.resolve({ ok: true, value: {} });
        handled += 1;
        progressed = true;
      }
      if (!progressed) break;
    }
    await flush(4);
    return handled;
  };
  const advance = async ms => {
    const target = time + ms;
    for (let guard = 0; guard < 120; guard++) {
      const due = [...timers.entries()].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, task] = due[0];
      timers.delete(id);
      time = Math.max(time, task.at);
      task.run();
      await drainRequests();
    }
    time = target;
    await drainRequests();
  };
  const emitVisibility = hidden => {
    doc.hidden = hidden;
    for (const fn of [...(listeners.get('visibilitychange') || [])]) fn();
  };

  return {
    root, requests, rpcCalls, press, findBtn, allText, drainRequests, advance, emitVisibility, flush,
    maxInFlight: () => maxInFlight,
    ops: () => rpcCalls.map(r => r.body?.request?.op),
    resetOps: () => { rpcCalls.length = 0; maxInFlight = 0; },
    now: () => time,
  };
}

test('frontend: autoConnect=true serially auto-connects tasks, memory, apps, social, system (maxInFlight<=1)', async t => {
  const ui = mountClient(t, { standalone: true });
  await ui.drainRequests();

  const cases = [
    ['任务中心', ['connect']],
    ['记忆管理', ['memoryConnect', 'preferenceConnect', 'readingConnect']],
    ['应用中心', ['appConnect']],
    ['社交陪伴', ['appConnect', 'companionConnect']],
    ['系统设置', ['pauseConnect', 'quietConnect', 'quotaConnect']],
  ];
  for (const [label, expectedOps] of cases) {
    ui.resetOps();
    ui.press(label);
    await ui.drainRequests();
    assert.ok(ui.maxInFlight() <= 1, `${label} maxInFlight must be <= 1, got ${ui.maxInFlight()}`);
    assert.deepEqual(ui.ops(), expectedOps, `${label} auto-connect ops mismatch`);
  }
});

test('frontend: silent keep-alive > 30s never shows expired/reconnect prompt and accepts renewed until', async t => {
  const ui = mountClient(t, { standalone: true });
  await ui.drainRequests();
  ui.press('任务中心');
  await ui.drainRequests();
  assert.ok(ui.ops().includes('connect'));

  const initialCount = ui.rpcCalls.length;
  await ui.advance(40_000);
  assert.ok(ui.rpcCalls.length > initialCount, 'keep-alive must renew task read past 30s');
  const text = ui.allText();
  assert.doesNotMatch(text, /重新连接工作空间|本页内容已过期|状态已过期/);
});

test('frontend: visibilitychange hidden->false preserves connected task state within keep-alive window', async t => {
  const ui = mountClient(t, { standalone: true });
  await ui.drainRequests();
  ui.press('任务中心');
  await ui.drainRequests();
  ui.resetOps();

  ui.emitVisibility(true);
  await ui.advance(5_000);
  ui.emitVisibility(false);
  await ui.drainRequests();
  const text = ui.allText();
  assert.doesNotMatch(text, /重新连接工作空间|本页内容已过期/);
  assert.equal(ui.ops().includes('connect'), false, 'returning from short hide must not wipe and reconnect');
});

test('frontend: visibilitychange hidden > 30s does not wipe connected state via expiry timer', async t => {
  const ui = mountClient(t, { standalone: true });
  await ui.drainRequests();
  ui.press('任务中心');
  await ui.drainRequests();
  assert.ok(ui.findBtn('断开授权'), 'task center should start connected with 断开授权');
  ui.resetOps();

  ui.emitVisibility(true);
  await ui.advance(35_000);
  // While still hidden after 35s, taskExpiry should NOT have wiped the screen to expired or 重新读取委托.
  assert.doesNotMatch(ui.allText(), /本页内容已过期|重新连接工作空间|重新读取委托/, 'taskExpiry must not wipe connected state while hidden');
  ui.emitVisibility(false);
  await ui.drainRequests();
  assert.doesNotMatch(ui.allText(), /本页内容已过期|重新连接工作空间|重新读取委托/, 'returning after >30s hidden must stay connected');
  assert.ok(ui.findBtn('断开授权'), '断开授权 button must remain after returning from >30s hidden');
});

test('frontend: page switch preserves connected state without dropping to 重新读取委托', async t => {
  const ui = mountClient(t, { standalone: true });
  await ui.drainRequests();
  ui.press('任务中心');
  await ui.drainRequests();
  assert.ok(ui.findBtn('断开授权'), 'task center should start connected with 断开授权');
  ui.resetOps();

  ui.press('今日概览');
  await ui.drainRequests();
  ui.press('任务中心');
  await ui.drainRequests();
  assert.doesNotMatch(ui.allText(), /重新读取委托/, 'switching pages must not drop tasks back to 重新读取委托');
  assert.ok(ui.findBtn('断开授权'), '断开授权 button must remain visible after switching away and back');
});

test('frontend: manual disconnect stops auto-reconnect on that section', async t => {
  const ui = mountClient(t, { standalone: true });
  await ui.drainRequests();
  ui.press('记忆管理');
  await ui.drainRequests();
  assert.ok(ui.ops().includes('memoryConnect'));

  ui.press('断开记忆');
  await ui.drainRequests();
  ui.resetOps();

  // Trigger visibility cycle and navigate away & back; memory must NOT auto-reconnect.
  ui.press('今日概览');
  await ui.drainRequests();
  ui.press('记忆管理');
  await ui.drainRequests();
  assert.equal(ui.ops().includes('memoryConnect'), false, 'manually disconnected memory must not auto-reconnect');
  assert.ok(ui.ops().includes('preferenceConnect'), 'other non-disconnected sections still auto-connect');
});
