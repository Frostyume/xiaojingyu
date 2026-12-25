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

const snapshot = (modern = false) => ({ ok: true, value: {
  state: 'snapshot', at: Date.now(), remainingMs: 30000, taskAccess: true, appAccess: true, writable: true,
  delegations: { enabled: true }, ...(modern ? { bridgeSession: 'a'.repeat(32) } : {}),
} });
const reply = value => ({ ok: true, value });
const busy = reply({ state: 'busy' });
const denied = reply({ state: 'denied' });
const pending = reply({ state: 'pending', code: '123456abcdef', until: Date.now() + 60000, remainingMs: 60000 });
const ready = reply({ state: 'ready', until: Date.now() + 180000, remainingMs: 180000,
  dialog: { model: 'ready', revision: 'e'.repeat(32), messages: [
    { role: 'user', text: '来自 QQ · 继续讨论', cards: [] },
    { role: 'assistant', text: '上一句回复', cards: [], shareId: 'b'.repeat(32) },
  ] } });
const resume = '授权对话接回 123456abcdef';
const ordinary = '授权对话 123456abcdef';
const rpcRequests = list => list.filter(r => r.method !== 'consoleImage');
const assertMountImages = list => {
  const images = list.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const operations = ui => ui.requests.filter(r => r.method === 'tasks').map(r => r.body.request);

async function occupied(t, modern = false) {
  const ui = mounted(t);
  await ui.answer(snapshot(modern));
  assert.equal(ui.find('接回本次对话'), undefined);
  ui.press('连接对话');
  await ui.answer(busy);
  return ui;
}

test('resume panel: request a fresh view, retain handoff intent after navigation and only read after an explicit check', async t => {
  const ui = await occupied(t, true);
  const trigger = ui.find('接回本次对话');
  trigger.onclick();
  trigger.onclick();
  assertMountImages(ui.requests);
  const nonImage = rpcRequests(ui.requests);
  const first = nonImage[1].body, second = nonImage[2].body;
  assert.match(second.view, /^[0-9a-f]{32}$/);
  assert.notEqual(first.view, second.view);
  assert.equal(first.bridgeSession, second.bridgeSession);
  assert.deepEqual(operations(ui), [{ op: 'dialogConnect' }, { op: 'dialogConnect', resume: true }]);
  await ui.answer(pending);
  assert.ok(ui.find(resume));
  assert.equal(ui.find(ordinary), undefined);
  assert.equal(ui.root.querySelector('textarea'), undefined);
  ui.press('今日概览');
  assert.equal(ui.find(resume), undefined);
  ui.press('与我对话');
  assert.equal(operations(ui).length, 2);
  ui.press('检查授权');
  await ui.answer(pending);
  assert.ok(ui.find(resume));
  assert.equal(ui.find('上一句回复'), undefined);
  ui.press('检查授权');
  await ui.answer(ready);
  assert.ok(ui.find('来自 QQ · 继续讨论'));
  assert.ok(ui.find('上一句回复'));
  assert.equal(ui.root.querySelector('textarea').value, '');
  assert.equal(ui.find(resume), undefined);
  const text = ui.root.walk().map(el => el.textContent).join(' ');
  assert.match(text, /已接回本次对话，旧窗口已失效/);
  assert.ok(text.includes(new Date(ready.value.until).toLocaleString('zh-CN', { hour12: false })));
  const afterResume = rpcRequests(ui.requests).slice(2);
  // Visiting the overview reads one public summary and must not replay the grant.
  assert.deepEqual(afterResume.map(r => r.method), ['tasks', 'snapshot', 'tasks', 'tasks']);
  const summary = afterResume[1];
  assert.deepEqual(summary.body, {});
  assert.ok(summary.signal.aborted);
  assert.ok(afterResume.filter(r => r.method === 'tasks').every(r => r.body.view === second.view));
  assert.deepEqual(operations(ui).slice(2), [{ op: 'dialogRead' }, { op: 'dialogRead' }]);
  const input = ui.root.querySelector('textarea');
  input.value = resume;
  ui.root.querySelector('form').onsubmit({ preventDefault() {} });
  assert.equal(input.value, '');
  assert.equal(operations(ui).length, 4);
  assert.doesNotMatch(JSON.stringify(operations(ui)), /123456abcdef|上一句回复/);
  ui.press('刷新对话');
  await ui.answer(reply({ ...ready.value, until: ready.value.until + 1 }));
  assert.equal(ui.find('上一句回复'), undefined);
  assert.ok(ui.find('连接对话'));
});

test('resume panel: ordinary authorization, history and a busy transport never start a handoff', async t => {
  const history = mounted(t);
  await history.answer(reply({ ...snapshot().value, historyAccess: true }));
  assert.equal(history.find('接回本次对话'), undefined);
  assert.equal(history.find('连接对话'), undefined);
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer({ ok: false, error: { code: 'busy' } });
  assert.equal(ui.find('接回本次对话'), undefined);
  ui.press('连接对话');
  await ui.answer(pending);
  assert.ok(ui.find(ordinary));
  assert.equal(ui.find(resume), undefined);
  assert.deepEqual(operations(ui), [{ op: 'dialogConnect' }, { op: 'dialogConnect' }]);
});

test('resume panel: refusal, expiry, cancellation and busy replies allow a manual fallback without replay', async t => {
  const ui = await occupied(t);
  ui.press('接回本次对话');
  await ui.answer(busy);
  assert.ok(ui.find('连接对话'));
  ui.press('接回本次对话');
  await ui.answer(pending);
  const stale = ui.find('检查授权');
  ui.advance(0, 60001);
  ui.event('focus');
  stale.onclick();
  assert.equal(operations(ui).length, 3);
  assert.equal(ui.find(resume), undefined);
  ui.press('检查授权');
  await ui.answer(denied);
  assert.equal(ui.find('检查授权'), undefined);
  ui.press('连接对话');
  await ui.answer(busy);
  ui.press('接回本次对话');
  await ui.answer(pending);
  ui.press('放弃申请');
  assert.deepEqual(operations(ui).at(-1), { op: 'dialogClose' });
  await ui.answer(reply({ state: 'closed' }));
  ui.press('连接对话');
  await ui.answer(pending);
  assert.ok(ui.find(ordinary));
  assert.equal(ui.find(resume), undefined);
  assert.deepEqual(operations(ui).at(-1), { op: 'dialogConnect' });
});

test('resume panel: no history on initial request and no transferred cards, active sharing or model polls', async t => {
  const changed = extra => reply({ ...ready.value, dialog: { ...ready.value.dialog, ...extra } });
  for (const invalid of [null, changed({ shared: 'b'.repeat(32) }), changed({ model: 'busy' }),
    changed({ messages: [{ role: 'assistant', text: '上一句回复',
      cards: [{ kind: 'task', title: '旧授权卡片', detail: '不应接回' }] }] })]) {
    const ui = await occupied(t);
    ui.press('接回本次对话');
    if (invalid) { await ui.answer(pending); ui.press('检查授权'); }
    await ui.answer(invalid || ready);
    ui.advance(3000);
    assert.equal(ui.find('上一句回复'), undefined);
    assert.equal(ui.find('旧授权卡片'), undefined);
    assert.equal(ui.root.querySelector('textarea'), undefined);
    assert.equal(operations(ui).length, invalid ? 3 : 2);
  }
});

test('resume panel: hidden handoff, dialog and mail drop replies arriving before visibilitychange', async t => {
  const ui = await occupied(t);
  ui.press('接回本次对话');
  ui.root.ownerDocument.hidden = true;
  await ui.answer(pending);
  assert.equal(ui.find(resume), undefined);
  ui.event('visibilitychange', false);
  ui.press('检查授权');
  await ui.answer(pending);
  assert.ok(ui.find(resume));
  ui.press('检查授权');
  ui.root.ownerDocument.hidden = true;
  await ui.answer(ready);
  assert.equal(ui.find('上一句回复'), undefined);
  ui.event('visibilitychange', false);
  ui.press('检查授权');
  await ui.answer(ready);
  assert.ok(ui.find('上一句回复'));
  ui.press('临时邮件');
  ui.press('连接邮件');
  ui.root.ownerDocument.hidden = true;
  await ui.answer(reply({ state: 'ready', remainingMs: 30000, until: ready.value.until,
    mail: { accounts: [{ alias: 'personal', provider: 'qq' }], alias: 'personal', more: false,
      status: 'headers', items: [{ id: 'm_123456abcdef', from: null, replyTo: null, subject: '不应展示的主题', at: Date.now() }] } }));
  ui.event('visibilitychange', false);
  assert.equal(ui.find('不应展示的主题'), undefined);
  assert.equal(ui.root.querySelector('select'), undefined);
  assert.ok(ui.find('重新读取邮件'));
  assert.deepEqual(operations(ui).slice(-2), [{ op: 'dialogRead' }, { op: 'mailConnect' }]);
});

async function screen(t) {
  const ui = await openWorkspace(t, client);
  const { page, button, calls, errors } = ui;
  const requests = [];
  let response;
  await page.exposeFunction('runTask', body => { requests.push(body); return response; });
  await page.setViewportSize({ width: 320, height: 740 });
  const fits = async () => assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  const finish = async () => {
    await page.evaluate(() => window.dispose());
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
  };
  response = busy;
  await button('连接对话').click();
  await button('接回本次对话').waitFor();
  return { ...ui, requests, fits, finish, set(value) { response = value; } };
}

if (process.env.WHALE_TEST_REACT_DIR) test('resume panel: 320px keyboard handoff survives switching to QQ; only explicit checks can retrieve messages', async t => {
  const { page, visible, button, requests, fits, finish, set } = await screen(t);
  const panel = page.locator('.wh-dialog');
  await visible('另一个窗口已有对话授权或申请。');
  assert.match(await panel.innerText(), /保留原到期时间.*操作卡片、共享和草稿不会转移/);
  assert.ok(await button('接回本次对话').evaluate(el => el === document.activeElement));
  await fits();
  set(pending);
  await button('接回本次对话').press('Enter');
  await visible(resume);
  assert.equal(await panel.locator('textarea').count(), 0);
  assert.equal(await panel.locator('code').textContent(), resume);
  assert.notEqual(requests[1].view, requests[0].view);
  await fits();
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  assert.equal(await panel.locator('code').count(), 0);
  assert.equal(requests.length, 2);
  await button('检查授权').press('Enter');
  await visible(resume);
  assert.doesNotMatch(await panel.textContent(), /上一句回复|来自 QQ · 继续讨论/);
  set(ready);
  await button('检查授权').press('Enter');
  await visible('上一句回复');
  assert.match(await panel.innerText(), /已接回本次对话，旧窗口已失效/);
  assert.equal(await page.getByLabel('给小鲸鱼的消息').inputValue(), '');
  assert.equal(await panel.locator('.wh-dialog-card,.wh-dialog-shared').count(), 0);
  assert.equal(await button('共享到 QQ').count(), 1);
  assert.deepEqual(requests.map(r => r.request), [
    { op: 'dialogConnect' }, { op: 'dialogConnect', resume: true }, { op: 'dialogRead' }, { op: 'dialogRead' },
  ]);
  assert.equal(new Set(requests.slice(1).map(r => r.view)).size, 1);
  await fits();
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('resume panel: 320px abandoned handoff can use a new normal application without the old code', async t => {
  const { page, visible, button, requests, fits, finish, set } = await screen(t);
  set(busy);
  await button('接回本次对话').click();
  await visible('暂时无法接回。请等原窗口回复结束或核对已有申请，再试一次。');
  await page.getByText('无法接回时怎么办', { exact: true }).click();
  await visible('撤销后无法再接回本次对话。');
  await fits();
  set(pending);
  await button('接回本次对话').click();
  await visible(resume);
  set(reply({ state: 'closed' }));
  await button('放弃申请').click();
  await visible('已关闭本页的接回申请或对话连接。请在原窗口核对授权状态。');
  const fresh = reply({ ...pending.value, code: 'abcdefabcdef' });
  set(fresh);
  await button('连接对话').click();
  await visible('授权对话 abcdefabcdef');
  assert.doesNotMatch(await page.locator('.wh-dialog').innerText(), /接回|123456abcdef/);
  assert.deepEqual(requests.map(r => r.request), [
    { op: 'dialogConnect' }, { op: 'dialogConnect', resume: true },
    { op: 'dialogConnect', resume: true }, { op: 'dialogClose' }, { op: 'dialogConnect' },
  ]);
  assert.equal(requests[2].view, requests[3].view);
  assert.notEqual(requests[3].view, requests[4].view);
  await finish();
});
