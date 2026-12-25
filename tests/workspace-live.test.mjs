import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { makeLiveFixture } from './live-ui-fixture.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');

// 页面只在离线浏览器里渲染：React 用最小替身，宿主 RPC 由本测试回答，不触碰真实桥接。
async function openLive(t) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(live => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const reply = { ok: true, value: {
      state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(), remainingMs: 30000, receive: 'ok', dsh: false,
      writable: true, storage: true, consolePort: 18080, volatileResult: true,
      delegations: { enabled: true, active: 2, awaiting: 0, paused: 0, blocked: 0, completedToday: 1,
        agenda: { at: Date.now(), today: { events: 2, reminders: 1, overlaps: 1 },
          tomorrow: { events: 0, reminders: 1, overlaps: 0 } } },
    } };
    window.paths = [];
    const rpc = { call: (_, method, body) => {
      if (method === 'console') {
        const target = String(body?.path || '');
        window.paths.push(target);
        if (target.startsWith('/api/live/snapshot')) return Promise.resolve({ ok: true, value: { status: 200, json: live } });
        return Promise.resolve({ ok: true, value: { status: 200, json: { ok: true } } });
      }
      if (method === 'consoleImage') return Promise.resolve({ ok: true, value: { status: 200, dataUrl: '' } });
      if (method === 'desktop') return Promise.resolve({ ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) } });
      return Promise.resolve(reply);
    } };
    const entry = window.loaded.get('whale-workspace');
    const api = entry.factory(() => ({
      useRef: () => ({ current: rootEl }),
      createElement: () => null,
      useEffect: fn => { window.dispose = fn(); return window.dispose; },
    }));
    api.apply({
      slots: { inject: (_, fn) => fn(), register: (record, component) => modules.set(record.name, [record, component]) },
      connection: { isLoopback: true, generation: 1, rpc },
      layout: { selectPanel() {} },
    });
    const [record, component] = modules.get('main');
    component(record.inject());
  }, makeLiveFixture());
  const open = async name => {
    const target = page.locator('button[aria-label="' + name + '"]');
    if (!(await target.isVisible())) await page.locator('.wh-pop summary').first().click();
    await target.click();
  };
  return { page, open, errors };
}

test('live page polls on its own and renders the fixture without a manual refresh', async t => {
  const live = await openLive(t);
  if (!live) return t.skip('需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
  const { page, open, errors } = live;
  await open('实时状态');
  await page.locator('.wh-live .wh-panel').first().waitFor({ state: 'visible' });
  assert.match(await page.locator('.wh-live-status').first().innerText(), /^实时状态 · \d{2}:\d{2}:\d{2} · 每 1\.5 秒刷新$/);
  assert.ok(await page.locator('.wh-live .wh-panel').count() >= 10);
  const text = await page.locator('.wh-live').innerText();
  for (const expected of ['小鲸鱼', '开心', 'DSH · 就绪', '夜间静默 23:30–08:00']) assert.ok(text.includes(expected), expected);
  const before = await page.evaluate(() => window.paths.length);
  await page.waitForFunction(count => window.paths.length > count, before);
  const paths = await page.evaluate(() => window.paths);
  assert.ok(paths.length > 0 && paths.every(item => item.startsWith('/api/')), paths.join(' '));
  assert.deepEqual(errors, []);
});

test('center page renders on first navigation and keeps its thirteen views', async t => {
  const live = await openLive(t);
  if (!live) return t.skip('需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
  const { page, open, errors } = live;
  await open('运行中心');
  await page.locator('.wh-center .wh-panel').first().waitFor({ state: 'visible' });
  assert.match(await page.locator('.wh-center .wh-live-status').first().innerText(), /^运行总览 · /);
  assert.deepEqual(await page.locator('.wh-center > .wh-chips > button').allInnerTexts(),
    ['运行总览', '功能控制', '会话与审批', '人格与角色', '群聊剧场', '群聊洞察', '资源库', '黑话词库',
      '令牌与花费', '访问与安全', '调试与运维', '可靠性与配置', '工具参考']);
  for (const label of ['可靠性与配置', '访问与安全', '调试与运维', '令牌与花费']) {
    await page.locator('.wh-center > .wh-chips > button', { hasText: label }).click();
    await page.locator('.wh-center .wh-panel').first().waitFor({ state: 'visible' });
    assert.match(await page.locator('.wh-center .wh-live-status').first().innerText(), new RegExp('^' + label + ' · '));
  }
  assert.deepEqual(errors, []);
});

// ---- 以下回归断言不依赖 Playwright，在 Node 中用 vm 直接执行 client.js ----

const vmImageDataUrl = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';

function matchCompound(node, comp) {
  let rest = comp;
  const nots = [];
  rest = rest.replace(/:not\(([^()]*)\)/g, (_, inner) => { nots.push(inner); return ''; });
  for (const inner of nots) if (matchCompound(node, inner)) return false;
  rest = rest.replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, '');
  if (!rest) return true;
  const tagMatch = /^([a-zA-Z][\w-]*|\*)/.exec(rest);
  if (tagMatch) {
    const tag = tagMatch[1].toLowerCase();
    if (tag !== '*' && String(node.tag).toLowerCase() !== tag) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const attrRe = /\[([^\]]+)\]/g;
  let m;
  while ((m = attrRe.exec(rest))) {
    const body = m[1].trim();
    const eq = body.indexOf('=');
    if (eq < 0) {
      if (body === 'hidden') { if (!(node.hidden === true || node.attributes.hidden !== undefined)) return false; }
      else if (body === 'open') { if (!(node.open === true || node.attributes.open !== undefined)) return false; }
      else if (body === 'tabindex') { if (!(node.tabIndex !== undefined || node.attributes.tabindex !== undefined)) return false; }
      else if (node.getAttribute(body) === null) return false;
    } else {
      const attr = body.slice(0, eq).trim();
      let val = body.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (node.getAttribute(attr) !== val) return false;
    }
  }
  rest = rest.replace(/\[[^\]]+\]/g, '');
  const classes = String(node.className || '').split(/\s+/);
  const clsRe = /\.([\w-]+)/g;
  while ((m = clsRe.exec(rest))) if (!classes.includes(m[1])) return false;
  return true;
}

function matchChain(node, chain) {
  const parts = chain.trim().split(/\s+/).filter(Boolean);
  if (!parts.length || !matchCompound(node, parts[parts.length - 1])) return false;
  let cursor = node.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cursor && !matchCompound(cursor, parts[i])) cursor = cursor.parentNode;
    if (!cursor) return false;
    cursor = cursor.parentNode;
  }
  return true;
}

function matchesSelector(node, selector) {
  if (!node || node.tag === '#text') return false;
  return String(selector).split(',').some(part => part.trim() && matchChain(node, part));
}

function makeVmEmitter() {
  const map = new Map();
  return {
    addEventListener(name, fn) { (map.get(name) || map.set(name, new Set()).get(name)).add(fn); },
    removeEventListener(name, fn) { map.get(name)?.delete(fn); },
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : event;
      evt.target ||= this;
      for (const fn of [...(map.get(evt.type) || [])]) fn.call(this, evt);
      return true;
    },
  };
}

function mountVm(t, options = {}) {
  let plugin, panel, workspace, dispose;
  const requests = [];
  const docEmitter = makeVmEmitter(), winEmitter = makeVmEmitter();
  const doc = {
    ...docEmitter,
    hidden: false,
    activeElement: null,
    defaultView: null,
    createElement: tag => new Node(tag),
    createElementNS: (_, tag) => new Node(tag),
    createTextNode(text) { const node = new Node('#text'); node.textContent = String(text); return node; },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
  };
  const win = {
    ...winEmitter,
    document: doc,
    crypto: globalThis.crypto,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: fn => setTimeout(fn, 16),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    __ModuleLoader__: { load(value) { plugin = value; } },
  };
  doc.defaultView = win;
  let root;

  function normalizeNode(item) {
    if (item instanceof Node) return item;
    const node = new Node('#text');
    node.textContent = String(item ?? '');
    return node;
  }

  function Node(tag) {
    this.tag = String(tag);
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.dataset = {};
    this.attributes = {};
    this.className = '';
    this.value = '';
    this.textContent = '';
    this.disabled = false;
    this.hidden = false;
    this.checked = false;
    this._listeners = new Map();
  }
  Node.prototype = {
    get isConnected() { return root.walk().includes(this); },
    get firstChild() { return this.children[0] || null; },
    get childNodes() { return this.children; },
    get options() { return this.tag === 'select' ? this.walk().filter(n => n !== this && n.tag === 'option') : undefined; },
    append(...items) {
      for (const item of items) {
        const node = normalizeNode(item);
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
      }
    },
    prepend(...items) {
      const nodes = items.map(normalizeNode);
      for (const node of nodes) if (node.parentNode) node.parentNode.removeChild(node);
      for (const node of nodes.reverse()) this.children.unshift(node), node.parentNode = this;
    },
    replaceChildren(...items) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...items);
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) { this.children.splice(index, 1); child.parentNode = null; }
      return child;
    },
    replaceWith(...items) {
      const parent = this.parentNode;
      if (!parent) return;
      const index = parent.children.indexOf(this);
      const nodes = items.map(normalizeNode);
      for (const node of nodes) if (node.parentNode) node.parentNode.removeChild(node);
      parent.children.splice(index, 1, ...nodes);
      for (const node of nodes) node.parentNode = parent;
      this.parentNode = null;
    },
    remove() { this.parentNode?.removeChild(this); },
    contains(target) { return this.walk().includes(target); },
    setAttribute(name, value) {
      const str = String(value);
      this.attributes[name] = str;
      if (name === 'class') { this.className = str; return; }
      if (name === 'style') return;
      if (name.startsWith('data-')) {
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = str;
        return;
      }
      this[name] = str;
      if (name === 'hidden') this.hidden = true;
      if (name === 'open') this.open = true;
    },
    getAttribute(name) {
      if (name === 'class') return this.className || this.attributes.class || null;
      if (this.attributes[name] !== undefined) return this.attributes[name];
      if (name === 'tabindex' && this.tabIndex !== undefined) return String(this.tabIndex);
      if (name === 'open' && this.open === true) return '';
      if (name === 'hidden' && this.hidden === true) return '';
      return null;
    },
    hasAttribute(name) { return this.getAttribute(name) !== null; },
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === 'class') this.className = '';
      if (name === 'hidden') this.hidden = false;
      if (name === 'open') this.open = false;
      else if (name !== 'style') delete this[name];
    },
    toggleAttribute(name, force) {
      const on = force === undefined ? this.getAttribute(name) === null : !!force;
      if (on) this.setAttribute(name, ''); else this.removeAttribute(name);
      return on;
    },
    addEventListener(name, fn) {
      if (!this._listeners.has(name)) this._listeners.set(name, new Set());
      this._listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { this._listeners.get(name)?.delete(fn); },
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : event;
      evt.target ||= this;
      evt.currentTarget = this;
      for (const fn of [...(this._listeners.get(evt.type) || [])]) fn.call(this, evt);
      return true;
    },
    click() { this.onclick?.({ preventDefault() {}, target: this }); },
    focus() { doc.activeElement = this; },
    blur() { if (doc.activeElement === this) doc.activeElement = null; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    scrollIntoView() {},
    select() {},
    setSelectionRange() {},
    getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30 }; },
    walk() { return [this, ...this.children.flatMap(item => item.walk())]; },
    querySelectorAll(selector) { return this.walk().filter(node => matchesSelector(node, selector)); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
  root = new Node('root');

  const defaultSnapshot = () => ({ ok: true, value: {
    state: 'snapshot', at: Date.now(), remainingMs: 30000, taskAccess: true, appAccess: true, writable: true,
    consolePort: 18080, receive: 'ok', storage: true, volatileResult: true, delegations: { enabled: true },
  } });

  const defaultReply = call => {
    if (call.method === 'snapshot') {
      call.resolve(typeof options.snapshotValue === 'function' ? options.snapshotValue(call) : (options.snapshotValue || defaultSnapshot()));
      return;
    }
    if (call.method === 'console') { call.resolve({ ok: true, value: { status: 200, json: { ok: true } } }); return; }
    if (call.method === 'consoleImage') { call.resolve({ ok: true, value: { status: 200, dataUrl: vmImageDataUrl } }); return; }
    if (call.method === 'desktop') { call.resolve({ ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) } }); return; }
    if (call.method === 'tasks') { call.resolve({ ok: true, value: { state: 'idle' } }); return; }
    call.resolve({ ok: true, value: {} });
  };

  const rpc = {
    call: (channel, method, data, signal) => new Promise((resolve, reject) => {
      const call = { channel, method, body: data, signal, done: false,
        resolve(value) { if (!call.done) { call.done = true; resolve(value); } },
        reject(error) { if (!call.done) { call.done = true; reject(error); } },
      };
      requests.push(call);
      if (method === 'tasks' && options.manualTasks) return;
      const custom = method === 'tasks' ? options.onTasks : method === 'console' ? options.onConsole : options.onRpc;
      if (custom) {
        const out = custom(call, defaultReply);
        if (out !== undefined) Promise.resolve(out).then(call.resolve, call.reject);
        return;
      }
      defaultReply(call);
    }),
  };

  vm.runInNewContext(client, {
    window: win, document: doc, AbortController, TextEncoder, TextDecoder, URL, URLSearchParams, Blob,
    crypto: globalThis.crypto, btoa: globalThis.btoa, atob: globalThis.atob, Uint8Array, Uint8ClampedArray, Int8Array, ArrayBuffer, DataView, Date,
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  });
  plugin.factory(() => ({
    useRef: () => ({ current: root }),
    createElement() { return null; },
    useEffect(fn) { dispose = fn(); },
  })).apply({
    standalone: options.standalone === true,
    layout: { selectPanel() {} },
    slots: {
      inject: (_, register) => register(),
      register(def, component) { if (def.name === 'main') { panel = component; workspace = def.inject(); } },
    },
    connection: { isLoopback: options.isLoopback !== false, generation: 1, rpc },
  });
  panel(workspace);
  t.after(() => { try { dispose?.(); } catch {} });

  const tick = async (times = 8) => {
    for (let i = 0; i < times; i++) await new Promise(done => setImmediate(done));
  };
  const textOf = node => (node ? node.walk()
    .filter(n => n.tag !== 'style' && n.tag !== 'script')
    .map(n => (typeof n.textContent === 'string' ? n.textContent : ''))
    .join(' ') : '');
  const waitFor = async (fn, timeout = 4000, label = '') => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const value = fn();
      if (value) return value;
      await new Promise(done => setTimeout(done, 25));
    }
    throw new Error('waitFor timeout ' + label + ' text=' + textOf(root).slice(0, 500));
  };
  const findBtn = pred => root.walk().find(node => node.tag === 'button' &&
    (typeof pred === 'function' ? pred(node) : node.textContent === pred));
  const press = text => {
    const btn = findBtn(text);
    assert.ok(btn?.onclick, '按钮不存在: ' + text + ' 页面文本: ' + textOf(root).slice(0, 300));
    btn.onclick({ preventDefault() {} });
  };
  const nav = label => {
    const btn = root.walk().find(node => node.tag === 'button' &&
      String(node.className || '').split(' ').includes('wh-tab') && node.getAttribute('aria-label') === label) ||
      root.walk().find(node => node.tag === 'button' && node.getAttribute('aria-label') === label);
    assert.ok(btn?.onclick, '导航不存在: ' + label);
    btn.onclick({ preventDefault() {} });
  };
  const openTasks = op => requests.filter(r => r.method === 'tasks' && !r.done &&
    (op === undefined || r.body?.request?.op === op));
  const answerOp = async (op, value) => {
    const list = openTasks(op);
    assert.ok(list.length, '没有待回答的 tasks 请求: ' + op);
    list.at(-1).resolve(value);
    await tick(10);
  };
  return { root, doc, win, requests, tick, textOf, waitFor, findBtn, press, nav, openTasks, answerOp };
}

const vmReadyMemory = (items, extra = {}) => ({ ok: true, value: {
  state: 'ready', revision: 'b'.repeat(32), until: Date.now() + 900000, remainingMs: 30000,
  outcome: 'current', items, ...extra,
} });
const vmPendingMemory = () => ({ ok: true, value: {
  state: 'pending', code: '012345abcdef', until: Date.now() + 120000, remainingMs: 120000,
} });

test('vm: consoleReady 在 standalone 且快照过期时可渲染中心页，非回环非 standalone 仍被拦截', async t => {
  const standaloneVm = mountVm(t, {
    standalone: true,
    isLoopback: false,
    snapshotValue: () => ({ ok: true, value: { state: 'expired', at: Date.now(), remainingMs: 1000 } }),
  });
  await standaloneVm.tick(12);
  standaloneVm.nav('运行中心');
  await standaloneVm.waitFor(() => {
    const line = standaloneVm.root.querySelector('.wh-center .wh-live-status');
    return line && line.textContent.startsWith('运行总览 · ');
  }, 4000, 'standalone center');
  assert.ok(standaloneVm.root.querySelector('.wh-center'));
  assert.ok(!(standaloneVm.root.querySelector('.wh-initial')));
  assert.ok(!standaloneVm.textOf(standaloneVm.root).includes('仅本机回环可用'));

  const remoteVm = mountVm(t, {
    standalone: false,
    isLoopback: false,
    snapshotValue: () => ({ ok: true, value: { state: 'expired', at: Date.now(), remainingMs: 1000 } }),
  });
  await remoteVm.tick(12);
  remoteVm.nav('运行中心');
  await remoteVm.tick(12);
  assert.ok(!(remoteVm.root.querySelector('.wh-center')));
  assert.ok(remoteVm.textOf(remoteVm.root).includes('本机控制台只接受本机回环连接（仅本机回环可用）。'));
});

test('vm: createCenterPage 同步连点切页中止旧请求且迟到响应不串页', async t => {
  const pendingCalls = [];
  const vmPage = mountVm(t, {
    onConsole(call) {
      const path = String(call.body?.path || '');
      const replyJson = json => call.resolve({ ok: true, value: { status: 200, json } });
      if (path.startsWith('/api/services/status')) return replyJson({ ok: true });
      if (path.startsWith('/api/stickers')) return replyJson({ ok: true, stickers: [], total: 0, matched: 0 });
      if (path.startsWith('/api/library/images')) {
        return replyJson({ ok: true, entries: [], total: 0, offset: 0, limit: 200, hasMore: false });
      }
      if (path.startsWith('/api/sticker-library')) {
        return replyJson({ ok: true, pixel: { count: 0, stickers: [] }, anime: { count: 0, stickers: [] },
          scenePixel: { count: 0, stickers: [] }, sceneAnime: { count: 0, stickers: [] } });
      }
      pendingCalls.push(call);
      return undefined;
    },
  });
  await vmPage.tick(10);
  vmPage.nav('运行中心');
  await vmPage.waitFor(() => vmPage.root.querySelector('.wh-center') && pendingCalls.length > 0, 4000, 'initial center');
  await vmPage.tick(4);

  const clickChip = label => {
    const center = vmPage.root.querySelector('.wh-center');
    const chips = center?.querySelector('.wh-chips');
    assert.ok(chips, 'chips 容器存在');
    const chip = chips.querySelectorAll('button').find(node => node.textContent === label);
    assert.ok(chip?.onclick, 'chip 按钮存在: ' + label);
    chip.onclick({ preventDefault() {} });
  };
  clickChip('功能控制');
  clickChip('访问与安全');
  clickChip('资源库');

  assert.ok(pendingCalls.length >= 2, '旧视图确实发出了多个挂起请求: ' + pendingCalls.length);
  assert.ok(pendingCalls.every(call => call.signal?.aborted === true), '被切走的视图请求均应已 abort');
  await vmPage.waitFor(() => {
    const line = vmPage.root.querySelector('.wh-center .wh-live-status');
    return line && line.textContent.startsWith('资源库 · ');
  }, 4000, 'library status');
  const centerText = () => vmPage.textOf(vmPage.root.querySelector('.wh-center'));
  assert.ok(centerText().includes('图片库'));

  for (const call of pendingCalls) {
    call.resolve({ ok: true, value: { status: 200, json: { ok: true, entries: [], whitelist: ['迟到数据不应出现'] } } });
  }
  await vmPage.tick(16);
  const lineAfter = vmPage.root.querySelector('.wh-center .wh-live-status');
  assert.ok(lineAfter.textContent.startsWith('资源库 · '), '迟到响应未改状态行: ' + lineAfter.textContent);
  assert.ok(centerText().includes('图片库'));
  assert.ok(!centerText().includes('白名单与管理员'), '迟到响应未渲染访问与安全面板');
});

test('vm: busy 不清记忆列表、不清 memoryView 且不触发 writeUnknown', async t => {
  const record = { id: '1'.repeat(32), kind: 'event', sensitivity: 'private', text: '周末模拟安排备忘',
    createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 7 * 86400000 };
  const another = { ...record, id: '2'.repeat(32), text: '另一条合成材料' };
  const areaText = vmPage => vmPage.textOf(vmPage.root.querySelector('.wh-memory'));

  // 写操作 memorySave 遇到 host busy：保留原列表、提示稍后重试、不触发 writeUnknown、不重发写请求。
  const writeVm = mountVm(t, { manualTasks: true });
  await writeVm.tick(12);
  writeVm.nav('记忆管理');
  writeVm.press('连接私人记忆');
  await writeVm.answerOp('memoryConnect', vmPendingMemory());
  writeVm.press('检查记忆授权');
  await writeVm.answerOp('memoryRead', vmReadyMemory([record, another]));
  assert.ok(areaText(writeVm).includes(record.text));

  writeVm.press('新建记忆');
  const field = writeVm.root.querySelector('.wh-memory')?.querySelector('textarea');
  assert.ok(field, '记忆输入框存在');
  field.value = '尚未提交的新记忆草稿';
  writeVm.press('核对保存');
  writeVm.press('确认保存');
  await writeVm.answerOp('memorySave', { ok: false, error: { code: 'busy' } });

  const afterSaveBusy = areaText(writeVm);
  assert.ok(afterSaveBusy.includes(record.text), 'busy 后原记忆列表仍保留');
  assert.ok(afterSaveBusy.includes(another.text), 'busy 后其余记忆仍保留');
  assert.ok(afterSaveBusy.includes('系统正忙，本次未提交，请稍后重试'), 'busy 提示文案: ' + afterSaveBusy.slice(0, 300));
  assert.ok(!afterSaveBusy.includes('未能核实操作结果'), '写 busy 未触发 writeUnknown');
  assert.equal(writeVm.requests.filter(r => r.body?.request?.op === 'memorySave').length, 1);

  // 连接 memoryConnect 遇到 host busy：自动退避重试，view token（memoryView）保持不变。
  const connectVm = mountVm(t, { manualTasks: true });
  await connectVm.tick(12);
  connectVm.nav('记忆管理');
  connectVm.press('连接私人记忆');
  await connectVm.tick(6);
  const connectCalls = () => connectVm.requests.filter(r => r.body?.request?.op === 'memoryConnect');
  assert.equal(connectCalls().length, 1);
  const firstCall = connectCalls()[0];
  const viewToken = firstCall.body.view;
  assert.ok(typeof viewToken === 'string' && viewToken.length > 0, 'memoryView token 已生成');
  firstCall.resolve({ ok: false, error: { code: 'busy' } });
  await connectVm.tick(6);
  assert.equal(connectCalls().length, 1, 'busy 后未立即同步重发，而是走退避重试');
  assert.ok(areaText(connectVm).includes('连接正忙'), '连接 busy 提示: ' + areaText(connectVm).slice(0, 300));
  assert.ok(!areaText(connectVm).includes('未能核实操作结果'));

  await connectVm.waitFor(() => connectCalls().length >= 2, 2500, 'memoryConnect auto retry');
  assert.equal(connectCalls()[1].body.view, viewToken, '自动重试沿用同一 memoryView token');
  connectCalls()[1].resolve(vmPendingMemory());
  await connectVm.tick(10);
  assert.ok(areaText(connectVm).includes('012345abcdef'), '重试成功后进入待授权状态');
});

test('vm: library 二次元折叠区初始不挂载 img 且图片库支持加载更多', async t => {
  const makeEntries = (from, to) => Array.from({ length: to - from }, (_, i) => {
    const id = from + i;
    return { id: 'img-' + id, name: '图片' + id, url: '/api/library/images/img-' + id,
      width: 100, height: 80, bytes: 1024 };
  });
  const imageOffsets = [];
  const vmPage = mountVm(t, {
    onConsole(call) {
      const path = String(call.body?.path || '');
      const replyJson = json => call.resolve({ ok: true, value: { status: 200, json } });
      if (path.startsWith('/api/stickers')) return replyJson({ ok: true, stickers: [], total: 0, matched: 0 });
      if (path.startsWith('/api/library/images?')) {
        const offset = Number(new URL('http://localhost' + path).searchParams.get('offset') || 0);
        imageOffsets.push(offset);
        if (offset >= 200) return replyJson({ ok: true, entries: makeEntries(200, 260), total: 260, offset: 200, limit: 200, hasMore: false });
        return replyJson({ ok: true, entries: makeEntries(0, 200), total: 260, offset: 0, limit: 200, hasMore: true });
      }
      if (path.startsWith('/api/library/images/')) return undefined;
      if (path.startsWith('/api/sticker-library')) {
        return replyJson({ ok: true,
          pixel: { count: 1, style: 'pixel', stickers: [{ file: 'p1.png', mood: '开心' }] },
          anime: { count: 2, style: 'anime', stickers: [{ file: 'a1.png', mood: '开心' }, { file: 'a2.png', mood: '专注' }] },
          scenePixel: { count: 1, style: 'pixel', stickers: [{ file: 'sp1.png', scene: 'reading', label: '阅读' }] },
          sceneAnime: { count: 3, style: 'anime', stickers: [{ file: 'sa1.png', scene: 'reading', label: '阅读' },
            { file: 'sa2.png', scene: 'work', label: '工作' }, { file: 'sa3.png', scene: 'meal', label: '吃饭' }] },
        });
      }
      return replyJson({ ok: true });
    },
  });
  await vmPage.tick(10);
  vmPage.nav('运行中心');
  await vmPage.waitFor(() => vmPage.root.querySelector('.wh-center .wh-live-status')?.textContent.startsWith('运行总览 · '),
    4000, 'overview before library');
  const center = vmPage.root.querySelector('.wh-center');
  const libraryChip = center.querySelector('.wh-chips').querySelectorAll('button').find(node => node.textContent === '资源库');
  assert.ok(libraryChip?.onclick);
  libraryChip.onclick({ preventDefault() {} });
  await vmPage.waitFor(() => vmPage.root.querySelector('.wh-center .wh-live-status')?.textContent.startsWith('资源库 · '),
    4000, 'library view status');

  const folds = vmPage.root.walk().filter(node => node.tag === 'details');
  const moodFold = folds.find(node => node.querySelector('summary')?.textContent.startsWith('心情（二次元'));
  const sceneFold = folds.find(node => node.querySelector('summary')?.textContent.startsWith('场景（二次元'));
  assert.ok(moodFold && sceneFold, '两个二次元折叠区均存在');
  assert.ok(!moodFold.open && !sceneFold.open, '折叠区初始收起');
  assert.equal(moodFold.querySelectorAll('img').length, 0, '心情折叠区初始未挂载 img');
  assert.equal(sceneFold.querySelectorAll('img').length, 0, '场景折叠区初始未挂载 img');

  moodFold.open = true;
  moodFold.dispatchEvent({ type: 'toggle' });
  await vmPage.tick(4);
  assert.equal(moodFold.querySelectorAll('img').length, 2, '心情折叠展开后挂载 2 张二次元贴纸');
  assert.equal(sceneFold.querySelectorAll('img').length, 0, '场景折叠仍未挂载');
  moodFold.open = false;
  moodFold.dispatchEvent({ type: 'toggle' });
  moodFold.open = true;
  moodFold.dispatchEvent({ type: 'toggle' });
  assert.equal(moodFold.querySelectorAll('img').length, 2, '重复展开不重复挂载');

  sceneFold.open = true;
  sceneFold.dispatchEvent({ type: 'toggle' });
  assert.equal(sceneFold.querySelectorAll('img').length, 3, '场景折叠展开后挂载 3 张场景贴纸');

  const imageDesc = vmPage.root.walk().find(node => node.tag === 'p' &&
    typeof node.textContent === 'string' && node.textContent.startsWith('通用图片库（网图'));
  assert.ok(imageDesc?.parentNode, '图片库面板定位成功');
  const imagePanel = imageDesc.parentNode;
  const metaNode = () => imagePanel.querySelectorAll('p').find(node => node.textContent.includes('已显示 '));
  assert.equal(imagePanel.querySelectorAll('img').length, 200, '图片库首屏挂载 200 张');
  assert.ok(metaNode()?.textContent.includes('已显示 200 / 共 260 张'), '首屏计数文案: ' + metaNode()?.textContent);
  const moreBtn = imagePanel.querySelectorAll('button').find(node => node.textContent.startsWith('加载更多（剩余 '));
  assert.ok(moreBtn, '加载更多按钮存在');
  assert.equal(moreBtn.textContent, '加载更多（剩余 60 张）');

  moreBtn.onclick({ preventDefault() {} });
  await vmPage.waitFor(() => imagePanel.querySelectorAll('img').length === 260, 4000, 'load more 260');
  assert.ok(imageOffsets.includes(200), '请求了 offset=200 分页: ' + imageOffsets.join(','));
  assert.ok(metaNode().textContent.includes('已显示 260 / 共 260 张'), '加载后计数文案: ' + metaNode().textContent);
  assert.equal(imagePanel.querySelectorAll('button').filter(node => node.textContent.startsWith('加载更多（')).length, 0,
    '全部加载完成后不再显示加载更多按钮');
});

test('vm: mailConnect 区分 setup/unpaired/denied 并在请求中保持标题与禁用按钮', async t => {
  const vmPage = mountVm(t, { manualTasks: true });
  await vmPage.tick(12);
  vmPage.nav('邮件中心');
  await vmPage.waitFor(() => vmPage.root.querySelector('.wh-mail-session'), 3000, 'mail session');

  const cases = [
    {
      name: 'setup',
      reply: { ok: true, value: { state: 'setup', code: 'mail-vault-unconfigured' } },
      expect: ['尚未配置邮箱保险库', 'npm run mail -- init'],
      forbid: ['npm run mail -- connect', '已启用保险库但尚未绑定邮箱', '本机尚未配对邮箱账户'],
    },
    {
      name: 'unpaired',
      reply: { ok: true, value: { state: 'unpaired', code: 'mail-account-unpaired' } },
      expect: ['已启用保险库但尚未绑定邮箱', 'npm run mail -- connect'],
      forbid: ['npm run mail -- init 初始化', '尚未配置邮箱保险库', '本机尚未配对邮箱账户'],
    },
    {
      name: 'denied',
      reply: { ok: true, value: { state: 'denied', code: 'mail-account-unpaired' } },
      expect: ['本机尚未配对邮箱账户，或邮件连接被拒绝'],
      forbid: ['npm run mail -- init', 'npm run mail -- connect', '尚未配置邮箱保险库', '已启用保险库但尚未绑定邮箱'],
    },
  ];

  for (const item of cases) {
    const before = vmPage.root.querySelector('.wh-mail-session');
    const connectBtn = before.querySelectorAll('button').find(node => node.textContent === '连接邮件');
    assert.ok(connectBtn?.onclick, item.name + ' 前存在连接邮件按钮');
    const heading = before.querySelector('strong')?.textContent;
    assert.ok(heading, '邮件面板标题存在');

    connectBtn.onclick({ preventDefault() {} });
    await vmPage.tick(4);

    const pendingCall = vmPage.requests.filter(r => r.method === 'tasks' && !r.done && r.body?.request?.op === 'mailConnect').at(-1);
    assert.ok(pendingCall, item.name + ' 发出 mailConnect RPC');
    const busySection = vmPage.root.querySelector('.wh-mail-session');
    assert.equal(busySection.getAttribute('aria-busy'), 'true', item.name + ' 请求中 aria-busy');
    assert.equal(busySection.querySelector('strong')?.textContent, heading, item.name + ' 请求中标题保留');
    const busyButtons = busySection.querySelectorAll('button');
    assert.ok(busyButtons.length > 0 && busyButtons.every(node => node.disabled === true), item.name + ' 请求中按钮全部禁用');

    pendingCall.resolve(item.reply);
    await vmPage.tick(12);

    const after = vmPage.root.querySelector('.wh-mail-session');
    const text = vmPage.textOf(after);
    for (const expected of item.expect) assert.ok(text.includes(expected), item.name + ' 包含提示「' + expected + '」，实际: ' + text.slice(0, 400));
    for (const forbidden of item.forbid) assert.ok(!text.includes(forbidden), item.name + ' 不应包含「' + forbidden + '」');

    const statusNote = after.querySelectorAll('p').find(node =>
      node.getAttribute('role') === 'status' && node.textContent.includes(item.expect[0]));
    assert.ok(statusNote, item.name + ' 状态提示节点存在');
    assert.equal(statusNote.getAttribute('aria-live'), 'polite');
    assert.equal(statusNote.tabIndex, -1);
    assert.ok(vmPage.doc.activeElement === statusNote, item.name + ' 焦点落到状态提示');
    assert.equal(after.getAttribute('aria-busy'), null);
    assert.equal(after.querySelectorAll('a').length, 0, item.name + ' 不渲染跳转链接');
    assert.ok(after.querySelectorAll('button').every(node => !node.textContent.includes('配置向导')), item.name + ' 无配置向导按钮');
    assert.ok(after.querySelectorAll('button').some(node => node.textContent === '连接邮件'), item.name + ' 失败后可重新点击连接邮件');
  }
});

test('vm: delegations/create 提交后展示静默顺延时间与原请求时间', async t => {
  const requestedAt = Date.now() + 3600000;
  const shiftedAt = requestedAt + 3600000;
  const createBodies = [];
  const vmPage = mountVm(t, {
    onConsole(call, defaultReply) {
      if (call.body?.method === 'POST' && call.body?.path === '/api/delegations/create') {
        createBodies.push(call.body.body);
        call.resolve({ ok: true, value: { status: 200, json: {
          ok: true, goal: call.body.body.goal, nextCheckAt: shiftedAt, requestedNextCheckAt: requestedAt, warnings: [],
        } } });
        return undefined;
      }
      return defaultReply(call);
    },
  });
  await vmPage.tick(10);
  vmPage.nav('任务中心');
  await vmPage.tick(8);

  const toggle = vmPage.root.walk().find(node => node.tag === 'button' &&
    String(node.className || '').split(' ').includes('wh-task-create-toggle'));
  assert.ok(toggle?.onclick, '新建委托展开按钮存在');
  toggle.onclick({ preventDefault() {} });
  await vmPage.tick(6);

  const form = vmPage.root.walk().find(node => node.tag === 'form' &&
    String(node.className || '').split(' ').includes('wh-task-create-form'));
  assert.ok(form, '新建委托表单已展开');
  assert.ok(vmPage.textOf(form).includes('默认静默时段 23:30–08:30 顺延'), '表单静态提示静默顺延时段');

  const goalInput = form.walk().find(node => node.tag === 'input' && node.getAttribute('aria-label') === '委托内容');
  assert.ok(goalInput, '委托内容输入框存在');
  goalInput.value = '提醒我核对季度报表';
  assert.equal(typeof form.onsubmit, 'function', '表单绑定了 onsubmit');
  await form.onsubmit({ preventDefault() {} });
  await vmPage.tick(12);

  assert.equal(createBodies.length, 1, '发出一次 delegations/create');
  assert.equal(createBodies[0].goal, '提醒我核对季度报表');
  const doneNode = vmPage.root.walk().find(node => node.tag === 'p' &&
    String(node.className || '').includes('wh-task-create-done'));
  assert.ok(doneNode, '创建结果提示节点存在');
  const fmt = stamp => new Date(stamp).toLocaleString('zh-CN', { hour12: false });
  const expectedText = '已顺延至 ' + fmt(shiftedAt) + '（原 ' + fmt(requestedAt) + ' 落在静默时段）';
  assert.ok(doneNode.textContent.includes('已顺延至') && doneNode.textContent.includes('落在静默时段'),
    '顺延提示文案: ' + doneNode.textContent);
  assert.ok(doneNode.textContent.includes(expectedText), '顺延文案精确包含生效时间与原请求时间: ' + doneNode.textContent);
});
