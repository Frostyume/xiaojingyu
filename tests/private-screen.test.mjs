import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
// Exercise the registered component's effect in Node. No RPC resolves on its own.
function mounted(t) {
  let plugin, panel, workspace, dispose, selected;
  const win = { crypto: globalThis.crypto, __ModuleLoader__: { load(value) { plugin = value; } } };
  const requests = [];
  const listeners = new Map();
  const events = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
  };
  const event = (name, hidden = false) => { doc.hidden = hidden; listeners.get(name)?.(); };
  const doc = { ...events, defaultView: events, createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) };
  class Node {
    constructor(tag) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.style = {}; this.dataset = {}; this.value = ''; }
    get isConnected() { return root.walk().includes(this); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    addEventListener() {}
    removeEventListener() {}
    walk() { return [this, ...this.children.flatMap(item => item.walk())]; }
    focus() {}
    querySelectorAll(tag) { return this.walk().filter(node => node.tag === tag); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    querySelector(selector) {
      return this.walk().find(item => selector.startsWith('.') ?
        item.className?.split(' ').includes(selector.slice(1)) : item.tag === selector);
    }
  }
  const root = new Node('root');
  let time = Date.now(), sequence = 0;
  const timers = new Map();
  const advance = (elapsed, wallChange = 0) => {
    const due = time + elapsed;
    time = due + wallChange;
    for (const [id, task] of timers) {
      if (task.at <= due) { timers.delete(id); task.run(); }
    }
  };
  vm.runInNewContext(client, { window: win, AbortController, Date: class extends Date { static now() { return time; } },
    setTimeout(run, ms) { timers.set(++sequence, { at: time + ms, run }); return sequence; },
    clearTimeout(id) { timers.delete(id); },
  });
  plugin.factory(() => ({
    useRef: () => ({ current: root }), createElement() {}, useEffect(fn) { dispose = fn(); },
  })).apply({
    layout: { selectPanel: key => { selected = key; } },
    slots: { inject: (_, register) => register(), register(def, component) {
      if (def.name === 'main') { panel = component; workspace = def.inject(); }
    } },
    connection: { rpc: { call: (channel, method, data, signal) => new Promise(resolve => {
      requests.push({ channel, method, body: structuredClone(data), signal, resolve });
    }) } },
  });
  panel(workspace);
  t.after(() => dispose());
  const find = text => root.walk().find(node => node.tag === 'button' && node.textContent === text) ||
    root.walk().find(node => node.textContent === text);
  const press = text => { const button = find(text); assert.ok(button?.onclick, text); button.onclick(); };
  const answer = async value => { requests.at(-1).resolve(value); await new Promise(done => setImmediate(done)); };
  return { root, find, press, answer, requests, advance, event, dispose, selected: () => selected };
}

const rpcRequests = list => list.filter(r => r.method !== 'consoleImage');
const assertMountImages = list => {
  const images = list.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const snapshot = (modern = false) => ({ ok: true, value: {
  state: 'snapshot', at: Date.now(), remainingMs: 30000, taskAccess: true, appAccess: true, writable: true,
  delegations: { enabled: true }, ...(modern ? { bridgeSession: 'a'.repeat(32) } : {}),
} });
const until = Date.now() + 60000;
const pending = { ok: true, value: { state: 'pending', code: '012345abcdef', until, remainingMs: 60000 } };
const ready = fields => ({ ok: true, value: { state: 'ready', remainingMs: 30000, until, ...fields } });
const task = ready({ readOnly: false, total: 1, page: 0, items: [
  { id: 'c_0123456789abcdef', goal: '核对委托原文', status: 'active', actions: ['pause'], revision: 'b'.repeat(64) },
] });
const reading = ready({ total: 1, page: 0, rows: [
  { id: 'p_0123456789abcdef', title: '仅阅读清单可见', link: 'https://github.com/owner/project', at: Date.now() },
] });
const app = ready({ apps: { master: true, rows: [{ id: 'paper', label: '私有推送选项', enabled: false, status: 'off' }],
  boards: [{ label: '聊天与社交', items: [{ label: '私有社交选项', enabled: false }] }],
  mail: { state: 'paired', gmail: 1, outlook: 0, until } } });
const review = ready({ apps: { ...app.value.apps, review: {
  enabled: true, id: 'paper', ticket: 'd'.repeat(32), approved: true, until,
} } });
const routes = [
  ['任务中心', '连接我的委托', '重新读取委托', 'list', task, '核对委托原文'],
  ['记忆管理', '连接阅读清单', '重新读取清单', 'readingList', reading, '仅阅读清单可见'],
  ['应用中心', '连接应用台', '重新读取应用', 'appRead', app, '私有推送选项'],
  ['邮件中心', '连接应用台', '重新读取应用', 'appRead', app, '邮箱 · 已在本机绑定'],
  ['社交陪伴', '连接应用台', '重新读取应用', 'appRead', app, '私有社交选项'],
];
async function opened(t, route, value, modern) {
  const ui = mounted(t);
  await ui.answer(snapshot(modern));
  ui.press(route[0]);
  ui.press(route[1]);
  if (value) await ui.answer(value);
  return ui;
}

test('private screen: pagehide removes all pending codes without dropping their view or replaying a grant', async t => {
  for (const route of routes) {
    const ui = await opened(t, route, pending);
    const first = ui.requests.at(-1).body;
    assert.match(ui.root.querySelector('code').textContent, /012345abcdef/);
    const stale = ui.find('放弃申请');
    ui.event('pagehide');
    assert.equal(!!ui.root.querySelector('code'), false, route[0]);
    ui.event('pageshow');
    stale.onclick();
    assertMountImages(ui.requests);
    assert.equal(rpcRequests(ui.requests).length, 2);
    ui.press(route[2]);
    assert.equal(ui.requests.at(-1).body.view, first.view);
    assert.equal(ui.requests.at(-1).body.request.op, route[3]);
  }
});

test('private screen: visibility clears ready tasks, reading and application details including mail without clearing on blur', async t => {
  for (const route of routes) {
    const ui = await opened(t, route, route[4], true);
    assert.ok(ui.find(route[5]), route[0]);
    const input = ui.root.querySelector('input');
    if (input) input.value = '已粘贴的编号';
    ui.event('blur');
    assert.ok(ui.find(route[5]));
    if (input) assert.equal(input.value, '已粘贴的编号');
    ui.event('visibilitychange', true);
    assert.equal(!!ui.find(route[5]), false, route[0]);
    if (input) assert.equal(input.value, '');
    ui.event('visibilitychange', false);
    assert.equal(ui.requests.at(-1).method, 'snapshot');
    await ui.answer(snapshot(true));
    assert.equal(!!ui.find(route[5]), false);
    assert.equal(ui.requests.filter(r => r.method === 'tasks').length, 1);
    ui.press(route[2]);
    assert.equal(ui.requests.at(-1).body.view, rpcRequests(ui.requests)[1].body.view);
    await ui.answer(route[4]);
    assert.ok(ui.find(route[5]));
  }
});

test('private screen: hidden reads and in-flight changes cannot repopulate stale screens or replay a write', async t => {
  for (const route of routes) {
    const ui = await opened(t, route, pending);
    const check = ui.root.walk().find(node => node.tag === 'button' && node.textContent?.startsWith('我已授权'));
    check.onclick();
    const call = ui.requests.at(-1);
    ui.event('pagehide');
    assert.equal(call.signal.aborted, true, route[0]);
    ui.event('pageshow');
    await ui.answer(route[4]);
    assert.equal(ui.find(route[5]), undefined);
    assert.equal(rpcRequests(ui.requests).length, 3);
  }
  const ui = await opened(t, routes[2], review);
  ui.press('应用本次变更');
  const write = ui.requests.at(-1);
  assert.equal(write.body.request.op, 'appApply');
  ui.event('visibilitychange', true);
  assert.equal(write.signal.aborted, true);
  await ui.answer(app);
  ui.event('visibilitychange', false);
  assert.match(ui.root.querySelector('.wh-task-notice').textContent, /核对结果/);
  ui.press('重新读取应用');
  assert.deepEqual(rpcRequests(ui.requests).slice(1).map(r => r.body.request.op), ['appConnect', 'appApply', 'appRead']);
});

test('private screen: suspended timers cannot expose expired activities, application review or approval codes', async t => {
  for (const route of routes) {
    for (const frame of [route[4], pending]) {
      const ui = await opened(t, route, frame);
      ui.advance(0, frame.value.remainingMs);
      ui.event('pageshow');
      assert.equal(!!ui.find(route[5]), false, route[0]);
      assert.equal(!!ui.root.querySelector('code'), false, route[0]);
      assert.equal(rpcRequests(ui.requests).length, 2);
    }
  }
  const ui = await opened(t, routes[0], task);
  ui.press('活动记录');
  ui.press('读取委托动态');
  await ui.answer(ready({ events: [{ goal: '核对动态原文', id: 'c_0123456789abcdef', kind: 'created', time: '2032-01-23 14:00' }] }));
  assert.ok(ui.find('核对动态原文'));
  ui.advance(0, 31000);
  ui.event('focus');
  assert.equal(ui.find('核对动态原文'), undefined);
  assert.ok(ui.find('读取委托动态'));
  const apps = await opened(t, routes[2], review);
  apps.advance(0, 31000);
  apps.press('应用本次变更');
  assert.equal(rpcRequests(apps.requests).length, 2);
  assert.equal(apps.find('应用本次变更'), undefined);
});

test('private screen: returning after summary expiry permits only a manual read through the original view', async t => {
  for (const route of routes) {
    const ui = await opened(t, route, route[4]);
    const first = ui.requests.at(-1);
    ui.event('pagehide');
    ui.advance(31000);
    ui.event('pageshow');
    assert.equal(ui.find(route[5]), undefined, route[0]);
    assert.equal(ui.find(route[1]), undefined);
    assert.equal(rpcRequests(ui.requests).length, 2);
    ui.press(route[2]);
    const read = ui.requests.at(-1);
    assert.equal(read.body.view, first.body.view);
    assert.equal(read.body.request.op, route[3]);
    await ui.answer(route[4]);
    assert.ok(ui.find(route[5]));
  }
});

test('private screen: a response arriving before the visibility event is dropped if the document is already hidden', async t => {
  for (const route of routes) {
    const ui = await opened(t, route);
    ui.root.ownerDocument.hidden = true;
    await ui.answer(route[4]);
    ui.event('visibilitychange', false);
    assert.equal(ui.find(route[5]), undefined);
    assert.ok(ui.find(route[2]));
    assert.equal(rpcRequests(ui.requests).length, 2);
  }
});

async function screen(t) {
  const ui = await openWorkspace(t, client);
  const { page, button, calls, errors } = ui;
  const seen = [];
  let reply;
  await page.setViewportSize({ width: 320, height: 740 });
  await page.exposeFunction('runTask', body => { seen.push(body); return reply; });
  await button('任务中心').waitFor();
  const hide = async () => page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const finish = async () => {
    assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.evaluate(() => window.dispose());
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
  };
  return { ...ui, seen, hide, finish, set(value) { reply = value; } };
}

if (process.env.WHALE_TEST_REACT_DIR) test('private screen: 320px hides task confirmation and reading commands while retaining manual access', async t => {
  const { page, button, visible, seen, hide, finish, set } = await screen(t);
  set(task);
  await button('任务中心').click();
  await button('连接我的委托').click();
  await visible('核对委托原文');
  await page.locator('.wh-task-line').press('Enter');
  await button('暂停').click();
  const stale = button('确认暂停');
  await stale.waitFor();
  assert.equal(await stale.evaluate(control => {
    window.dispatchEvent(new Event('blur'));
    if (!control.isConnected) return false;
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    control.click();
    return !control.isConnected;
  }), true);
  await visible('本页内容已隐藏。重新读取时会核对授权。');
  assert.equal(seen.length, 1);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /核对委托原文|确认暂停|0123456789abcdef/);
  await button('重新读取委托').press('Enter');
  await visible('核对委托原文');
  assert.equal(seen[0].view, seen[1].view);
  assert.deepEqual(seen[1].request, { op: 'list', page: 0 });
  set(reading);
  await button('记忆管理').click();
  await button('连接阅读清单').click();
  await page.locator('.wh-reading-preview summary').click();
  await visible('读网页 https://github.com/owner/project');
  await hide();
  await button('重新读取清单').waitFor();
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /仅阅读清单可见|owner\/project|p_012345/);
  assert.equal(seen.length, 3);
  await button('重新读取清单').click();
  await visible('仅阅读清单可见');
  assert.equal(seen[2].view, seen[3].view);
  assert.deepEqual(seen.map(r => r.request.op), ['connect', 'list', 'readingConnect', 'readingList']);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('private screen: 320px ignores a delayed application write and hides the mail page inventory', async t => {
  const { page, button, visible, seen, hide, finish, set } = await screen(t);
  set(review);
  await button('应用中心').click();
  await button('连接应用台').click();
  await button('应用本次变更').waitFor();
  let release;
  set(new Promise(resolve => { release = resolve; }));
  await button('应用本次变更').click();
  await visible('正在和桥接核对开关…');
  await hide();
  release(app);
  await visible('本页内容已隐藏。如刚提交过操作，请先核对结果，避免重复提交。');
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /私有推送选项|已在本机绑定|应用本次变更/);
  set(app);
  await button('邮件中心').click();
  await button('重新读取应用').click();
  await visible('邮箱 · 已在本机绑定');
  await hide();
  await button('重新读取应用').waitFor();
  assert.equal(await page.locator('.wh-mail-accounts').count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /已在本机绑定|Gmail 1 个/);
  assert.deepEqual(seen.map(r => r.request.op), ['appConnect', 'appApply', 'appRead']);
  assert.equal(new Set(seen.map(r => r.view)).size, 1);
  await finish();
});
