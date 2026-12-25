import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
// Based on the handoff-panel fixture. A panel unmount destroys its DOM and effect,
// but the host keeps this one apply() instance for the same window.
function mounted(t, sidebar = false) {
  let plugin, panel, workspace, dispose, selected, navigation;
  const win = { crypto: globalThis.crypto, __ModuleLoader__: { load(value) { plugin = value; } } };
  const requests = [];
  const listeners = new Map();
  const events = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
  };
  const event = (name, hidden = false) => { doc.hidden = hidden; listeners.get(name)?.(); };
  if (sidebar) win.ResizeObserver = events.ResizeObserver = class { observe() {} disconnect() {} };
  const doc = { ...events, defaultView: events, createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) };
  class Node {
    constructor(tag) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.style = {}; this.dataset = {}; this.value = ''; }
    get isConnected() { return root.walk().includes(this); }
    getBoundingClientRect() { return { width: 240 }; }
    addEventListener() {}
    removeEventListener() {}
    append(...items) {
      for (const item of items) {
        if (typeof item !== 'string') this.children.push(item);
        else { const text = new Node('#text'); text.textContent = item; this.children.push(text); }
      }
    }
    replaceChildren(...items) { this.children = items; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    walk() { return [this, ...this.children.flatMap(item => item.walk())]; }
    focus() { doc.activeElement = this; }
    remove() {
      const parent = root.walk().find(item => item.children.includes(this));
      if (parent) parent.children.splice(parent.children.indexOf(this), 1);
    }
    setCustomValidity(text) { this.validation = text; }
    reportValidity() { this.reported = this.validation; return !this.validation; }
    querySelectorAll(tag) { return this.walk().filter(node => tag.split(',').includes(node.tag)); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    querySelector(selector) {
      return this.walk().find(item => selector.startsWith('.') ?
        item.className?.split(' ').includes(selector.slice(1)) : item.tag === selector);
    }
  }
  let root = new Node('root');
  let time = Date.now(), sequence = 0;
  const timers = new Map();
  const remount = (elapsed = 0) => {
    dispose();
    assert.equal(root.children.length, 0);
    root = new Node('root');
    selected = undefined;
    time += elapsed;
    panel(workspace);
  };
  vm.runInNewContext(client, { window: win, AbortController, TextEncoder, Date: class extends Date { static now() { return time; } },
    setTimeout(run, ms) { timers.set(++sequence, { at: time + ms, run }); return sequence; },
    clearTimeout(id) { timers.delete(id); },
  });
  plugin.factory(() => ({
    useRef: () => ({ current: root }), createElement() {}, useEffect(fn) { dispose = fn(); },
  })).apply({
    layout: { panelInfo: sidebar, selectPanel: key => { selected = key; } },
    slots: { inject: (_, register) => register(), register(def, component) {
      if (def.name === 'main') { panel = component; workspace = def.inject(); }
      if (def.name === 'sidebar.footer.action') navigation = def.inject().navigation;
    } },
    connection: { isLoopback: true, rpc: { call: (channel, method, data, signal) => new Promise(resolve => {
      requests.push({ channel, method, body: structuredClone(data), signal, resolve });
    }) } },
  });
  panel(workspace);
  t.after(() => dispose());
  const shown = node => node.hidden || (node.tag === 'dialog' && !node.open)
    ? [] : [node, ...node.children.flatMap(shown)];
  const find = (name, parent = root) => shown(parent).find(node =>
    node.tag === 'button' && !node.hidden && (node.textContent === name || node['aria-label'] === name));
  const press = (name, parent) => {
    const button = find(name, parent);
    assert.ok(button?.onclick && !button.disabled, name);
    button.onclick();
    return button;
  };
  const answer = async (value, request = requests.at(-1)) => {
    request.resolve(value);
    await new Promise(done => setImmediate(done));
  };
  return {
    requests, answer, find, press, event, remount,
    advance(ms) {
      time += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= time && timers.delete(id)) timer.run();
      }
    },
    attachSidebar() {
      const host = new Node('aside');
      root.append(host);
      const detach = navigation.attach(host);
      t.after(detach);
      return name => {
        const button = host.walk().find(el => el.tag === 'button' && el.children.some(item => item.textContent === name));
        assert.ok(button?.isConnected, name);
        button.onclick();
      };
    },
    get root() { return root; }, get now() { return time; }, get selected() { return selected; },
    get tasks() { return requests.filter(r => r.method === 'tasks').map(r => r.body); },
    get active() { return root.walk().find(el => el.tag === 'dialog' && el.open); },
    get field() { return root.querySelector('.wh-paired')?.querySelector('textarea'); },
    get visible() { return root.walk().filter(el => el.tag !== 'style').map(el => el.textContent || el.value).join(' '); },
  };
}

const marker = 'a'.repeat(32), epoch = 'b'.repeat(32), revision = 'c'.repeat(32);
const oldMessage = '仅原配对页显示', draft = '配对页未发送文字', fresh = '已重新核验的内容';
const ok = value => ({ ok: true, value });
const rpcRequests = target => target.filter(r => r.method !== 'consoleImage');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;
const failure = code => ({ ok: false, error: { code } });
const snapshot = (ui, bridgeSession = marker) => ok({ state: 'snapshot', taskAccess: true, taskReady: true,
  appAccess: true, delegations: { enabled: true }, bridgeSession, at: ui.now, remainingMs: 30000 });
const desktop = (identity = epoch) => ok({ state: 'ready', messages: [], epoch: identity, turn: '' });
const ready = (ui, text, version = revision, until = ui.until) => ok({
  state: 'ready', until, remainingMs: until - ui.now,
  dialog: { revision: version, model: 'ready', messages: [{ role: 'assistant', text, cards: [] }] },
});
const watch = (ui, changed = false) => ok({ state: 'watch', until: ui.until, changed });
function clean(ui) {
  assert.doesNotMatch(ui.visible, /仅原配对页显示|配对页未发送文字|已重新核验的内容|123abc456def/);
  assert.doesNotMatch(JSON.stringify(ui.requests.map(r => r.body)), /配对页未发送文字|仅原配对页显示|123abc456def/);
}

async function paired(t) {
  const ui = mounted(t);
  ui.until = ui.now + 600000;
  await ui.answer(snapshot(ui));
  assert.equal(ui.requests.at(-1).method, 'desktop');
  assert.equal(ui.requests.at(-1).body.op, 'read');
  await ui.answer(desktop());
  ui.press('连接对话');
  ui.view = ui.tasks.at(-1).view;
  assert.match(ui.view, /^[a-f0-9]{32}$/);
  assert.equal(ui.tasks.at(-1).bridgeSession, marker);
  await ui.answer(ok({ state: 'pending', code: '123abc456def', until: ui.now + 120000, remainingMs: 120000 }));
  ui.press('检查授权');
  await ui.answer(ready(ui, oldMessage));
  assert.match(ui.visible, /仅原配对页显示/);
  ui.field.value = draft;
  ui.field.oninput?.();
  assert.deepEqual(ui.tasks.map(r => r.request.op), ['dialogConnect', 'dialogRead']);
  ui.press('切回开发空间');
  assert.equal(ui.selected, undefined);
  for (const name of ['保留连接并切换', '直接切换', '取消']) assert.ok(ui.find(name, ui.active), name);
  return ui;
}

function retain(ui) {
  ui.press('保留连接并切换', ui.active);
  assert.equal(ui.selected, null);
  clean(ui);
  assert.equal(ui.tasks.length, 2);
}

async function back(ui, { bridge, identity, elapsed } = {}) {
  const count = ui.tasks.length;
  ui.remount(elapsed);
  assert.equal(ui.requests.at(-1).method, 'snapshot');
  assert.equal(ui.find('继续上次对话'), undefined);
  clean(ui);
  await ui.answer(snapshot(ui, bridge));
  assert.equal(ui.requests.at(-1).method, 'desktop');
  assert.equal(ui.requests.at(-1).body.op, 'read');
  assert.equal(ui.find('继续上次对话'), undefined);
  await ui.answer(desktop(identity));
  clean(ui);
  assert.equal(ui.tasks.length, count);
}

function recheck(ui) {
  assert.ok(ui.find('忘记'));
  const count = ui.requests.length;
  const button = ui.press('继续上次对话');
  button.onclick();
  assert.equal(ui.requests.length, count + 1);
  assert.equal(ui.requests.at(-1).method, 'desktop');
  assert.equal(ui.requests.at(-1).body.op, 'read');
  assert.equal(ui.tasks.length, 2);
}

async function start(ui) {
  recheck(ui);
  await ui.answer(desktop());
  assert.deepEqual(ui.tasks.slice(2), [{ bridgeSession: marker, view: ui.view, request: { op: 'dialogWatch', revision } }]);
  clean(ui);
}

test('return panel: a deliberate sidebar choice wins over late section restoration without carrying private views', async t => {
  for (const stage of ['automatic', 'before-snapshot', 'during-check', 'round-trip', 'other-owner']) {
    const ui = mounted(t, true);
    const page = () => ui.root.querySelector('.wh-body')['data-page'];
    await ui.answer(snapshot(ui));
    await ui.answer(desktop());
    const field = ui.root.querySelector('.wh-desktop').querySelector('textarea');
    field.value = '保留在桌面的普通草稿';
    field.oninput?.();
    ui.press('系统设置');
    assert.equal(page(), 'system');
    ui.press('切回开发空间');
    assert.equal(ui.selected, null);
    ui.remount();
    const choose = ui.attachSidebar();
    const start = ui.requests.length;
    if (stage === 'before-snapshot') choose('与我对话');
    await ui.answer(snapshot(ui));
    assert.equal(ui.requests.at(-1).method, 'desktop');
    const check = ui.requests.at(-1);
    if (stage === 'during-check') choose('与我对话');
    if (stage === 'round-trip') { choose('系统设置'); choose('与我对话'); }
    const identity = stage === 'other-owner' ? 'e'.repeat(32) : epoch;
    await ui.answer(desktop(identity), check);
    if (stage === 'automatic') {
      assert.equal(page(), 'system');
      choose('与我对话');
    }
    assert.equal(page(), 'chat', stage);
    assert.notEqual(ui.selected, null);
    if (stage !== 'before-snapshot') await ui.answer(desktop(identity));
    const restored = ui.root.querySelector('.wh-desktop').querySelector('textarea').value;
    assert.equal(restored, stage === 'other-owner' ? '' : '保留在桌面的普通草稿', stage);
    assert.equal(ui.tasks.length, 0);
    const remountImages = ui.requests.slice(start).filter(r => r.method === 'consoleImage');
    assert.equal(remountImages.length, 6);
    assert.ok(remountImages.every(r => themeArtPath.test(r.body.path)));
    assert.ok(rpcRequests(ui.requests.slice(start)).every(r => r.method === 'desktop' && r.body.op === 'read'));
    assert.ok(!JSON.stringify(ui.requests.map(r => r.body)).includes('保留在桌面的普通草稿'));
  }
});

test('return panel: direct switch, cancel and dismiss never retain a paired view on unmount', async t => {
  for (const action of ['直接切换', '取消', 'Esc']) {
    const ui = await paired(t);
    if (action === 'Esc') {
      const box = ui.active;
      box.oncancel?.({ preventDefault() {} });
      if (box.open) box.close();
    } else ui.press(action, ui.active);
    assert.equal(ui.selected, action === '直接切换' ? null : undefined);
    assert.equal(ui.tasks.length, 2);
    await back(ui);
    assert.equal(ui.find('继续上次对话'), undefined);
  }
});

test('return panel: a retained connection still requires an explicit watch then a read, with no draft or replay', async t => {
  for (const changed of [false, true]) {
    const ui = await paired(t);
    retain(ui);
    await back(ui);
    await start(ui);
    await ui.answer(watch(ui, changed));
    assert.deepEqual(ui.tasks.slice(3), [{ bridgeSession: marker, view: ui.view, request: { op: 'dialogRead' } }]);
    clean(ui);
    await ui.answer(ready(ui, fresh, changed ? 'd'.repeat(32) : revision));
    assert.match(ui.visible, /已重新核验的内容/);
    assert.doesNotMatch(ui.visible, /配对页未发送文字|仅原配对页显示/);
    assert.equal(ui.field.value, '');
    assert.equal(ui.tasks.length, 4);
    await back(ui);
    assert.equal(ui.find('继续上次对话'), undefined);
  }
});

test('return panel: overview expiry before or during a manual return must not consume a live grant', async t => {
  for (const when of ['idle', 'hidden', 'desktop', 'watch']) {
    const ui = await paired(t);
    retain(ui);
    await back(ui);
    const prior = ui.requests.length;
    if (when === 'desktop' || when === 'watch') ui.advance(25001);
    if (when === 'idle' || when === 'hidden') {
      if (when === 'hidden') ui.event('visibilitychange', true);
      ui.advance(30001);
      assert.equal(ui.requests.length, prior);
      if (when === 'hidden') {
        assert.equal(ui.root.querySelector('.wh-desktop'), undefined);
        ui.event('visibilitychange');
        assert.equal(ui.requests.length, prior + 1);
        assert.equal(ui.requests.at(-1).method, 'desktop');
        await ui.answer(desktop());
        assert.equal(ui.root.querySelector('.wh-desktop').querySelector('textarea').disabled, false);
      }
      assert.equal(ui.tasks.length, 2);
      clean(ui);
    }
    recheck(ui);
    if (when === 'desktop') ui.advance(5000);
    await ui.answer(desktop());
    assert.deepEqual(ui.tasks.slice(2), [{ bridgeSession: marker, view: ui.view, request: { op: 'dialogWatch', revision } }]);
    if (when === 'watch') ui.advance(5000);
    await ui.answer(watch(ui));
    assert.deepEqual(ui.tasks.slice(3), [{ bridgeSession: marker, view: ui.view, request: { op: 'dialogRead' } }]);
    await ui.answer(ready(ui, fresh));
    assert.match(ui.visible, /已重新核验的内容/);
    assert.equal(ui.field.value, '');
    assert.doesNotMatch(ui.visible, /仅原配对页显示|配对页未发送文字/);
  }
});

test('return panel: stale overview must not authorize an expired grant or a different bridge', async t => {
  for (const when of ['expired', 'expired-during-watch', 'new-snapshot', 'changed-during-watch']) {
    const ui = await paired(t);
    retain(ui);
    await back(ui, { elapsed: 568000 });
    const button = ui.find('继续上次对话');
    ui.advance(30001);
    if (when.endsWith('-during-watch')) {
      await start(ui);
      if (when === 'expired-during-watch') {
        ui.advance(2100);
        await ui.answer(watch(ui));
      } else {
        await ui.answer(failure('bridge-changed'));
        ui.press('重新连接工作空间');
        await ui.answer(snapshot(ui, 'f'.repeat(32)));
        await ui.answer(desktop());
      }
      assert.equal(ui.tasks.length, 3);
    } else {
      if (when === 'expired') ui.advance(2100);
      else {
        ui.press('刷新');
        await ui.answer(snapshot(ui, 'f'.repeat(32)));
        await ui.answer(desktop());
      }
      button.onclick();
      assert.equal(ui.tasks.length, 2);
    }
    assert.equal(ui.find('继续上次对话'), undefined);
    assert.equal(ui.field, undefined);
    clean(ui);
  }
});

test('return panel: forgetting, a different bridge, a changed owner epoch or expired grant prevents even a watch', async t => {
  for (const options of [{ bridge: 'f'.repeat(32) }, { identity: 'e'.repeat(32) }, { elapsed: 600001 }, {}]) {
    const ui = await paired(t);
    retain(ui);
    await back(ui, options);
    if (!Object.keys(options).length) ui.press('忘记');
    assert.equal(ui.find('继续上次对话'), undefined);
    assert.equal(ui.tasks.length, 2);
    await back(ui);
    assert.equal(ui.find('继续上次对话'), undefined);
  }
});

test('return panel: losing the desktop owner after the prompt prevents any access to the paired page', async t => {
  for (const bad of [failure('forbidden'), desktop('d'.repeat(32)), failure('unavailable')]) {
    const ui = await paired(t);
    retain(ui);
    await back(ui);
    recheck(ui);
    await ui.answer(bad);
    assert.equal(ui.tasks.length, 2);
    clean(ui);
    await back(ui);
    assert.equal(ui.find('继续上次对话'), undefined);
  }
});

test('return panel: denial, failure, mixed fields, missing boolean or shifted deadline cannot release any messages', async t => {
  for (const bad of [
    () => ok({ state: 'denied' }), () => failure('forbidden'), () => failure('unavailable'),
    ui => ok({ ...watch(ui).value, until: ui.until + 1 }),
    ui => ok({ ...watch(ui).value, changed: 1 }), ui => ok({ state: 'watch', until: ui.until }),
    ui => ok({ ...watch(ui).value, dialog: { messages: [fresh] } }), ui => ready(ui, fresh),
  ]) {
    const ui = await paired(t);
    retain(ui);
    await back(ui);
    await start(ui);
    await ui.answer(bad(ui));
    assert.equal(ui.tasks.length, 3);
    clean(ui);
    assert.equal(ui.field, undefined);
  }
});

test('return panel: unmounting during a watch or receiving a different grant on read clears the old capability', async t => {
  for (const unmount of [true, false]) {
    const ui = await paired(t);
    retain(ui);
    await back(ui);
    await start(ui);
    if (unmount) {
      const pending = ui.requests.at(-1);
      await back(ui);
      assert.equal(pending.signal.aborted, true);
      await ui.answer(watch(ui), pending);
      assert.equal(ui.tasks.length, 3);
    } else {
      await ui.answer(watch(ui));
      assert.equal(ui.tasks.at(-1).request.op, 'dialogRead');
      await ui.answer(ready(ui, fresh, revision, ui.until + 1));
      assert.equal(ui.tasks.length, 4);
    }
    clean(ui);
    assert.equal(ui.find('继续上次对话'), undefined);
    assert.equal(ui.field, undefined);
  }
});
