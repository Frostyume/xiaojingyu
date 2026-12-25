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
  vm.runInNewContext(client, { window: win, AbortController, TextEncoder, Date: class extends Date { static now() { return time; } },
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
const receipt = value => ({ ok: true, value });
const until = Date.now() + 600000;
const revision = 'c'.repeat(32);
const changed = 'b'.repeat(32);
const pending = (changes = {}) => receipt({ state: 'pending', code: '012345abcdef', until: Date.now() + 120000,
  remainingMs: 120000, ...changes });
const ready = (style = 'default', changes = {}) => receipt({ state: 'ready', remainingMs: 30000, until,
  style, revision, updatedAt: style === 'default' ? 0 : Date.now(), outcome: 'current', ...changes });
const reading = receipt({ state: 'ready', until, remainingMs: 30000, page: 0, total: 1,
  rows: [{ id: 'p_0123456789abcdef', title: '独立授权收藏', at: Date.now(), link: 'https://github.com/owner/example' }] });
const text = ui => ui.root.querySelector('.wh-preference').walk().map(el => el.textContent).join(' ');
const rpcRequests = list => list.filter(r => r.method !== 'consoleImage');
const assertMountImages = list => {
  const images = list.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const operations = ui => ui.requests.filter(r => r.method === 'tasks').map(r => r.body.request);
async function memory(t, modern = false) {
  const ui = mounted(t);
  await ui.answer(snapshot(modern));
  ui.press('记忆管理');
  assert.deepEqual(operations(ui), []);
  return ui;
}
async function connected(t, frame = ready(), modern = false) {
  const ui = await memory(t, modern);
  ui.press('连接对话偏好');
  if (frame.value?.state === 'ready') {
    await ui.answer(pending());
    ui.press('检查授权');
  }
  await ui.answer(frame);
  return ui;
}

test('preference panel: grant, list, and dialogue are separate; no implicit requests or saved prompt text', async t => {
  const ui = await connected(t, pending(), true);
  const { press, answer, requests } = ui;
  assert.ok(ui.find('授权偏好 012345abcdef'));
  assertMountImages(requests);
  const view = rpcRequests(requests)[1].body.view;
  assert.match(view, /^[a-f0-9]{32}$/);
  press('连接阅读清单');
  await answer(reading);
  assert.notEqual(requests.at(-1).body.view, view);
  assert.ok(ui.find('独立授权收藏'));
  assert.ok(ui.find('授权偏好 012345abcdef'));
  press('检查授权');
  await answer(ready());
  assert.equal(requests.at(-1).body.view, view);
  assert.ok(ui.find('当前偏好 · 跟随角色'));
  assert.equal(ui.root.querySelector('.wh-preference-origin'), undefined);
  assert.doesNotMatch(text(ui), /012345abcdef|独立授权收藏/);
  assert.ok(ui.find('独立授权收藏'));
  press('断开偏好');
  await answer(receipt({ state: 'closed' }));
  assert.ok(ui.find('独立授权收藏'));
  assert.equal(ui.root.querySelector('.wh-preference-current'), undefined);
  assert.deepEqual(operations(ui), [
    { op: 'preferenceConnect' }, { op: 'readingConnect' }, { op: 'preferenceRead' }, { op: 'preferenceClose' },
  ]);
  press('与我对话');
  press('连接对话');
  assert.notEqual(requests.at(-1).body.view, view);
  assert.ok(rpcRequests(requests).slice(1).every(item => item.body.bridgeSession === 'a'.repeat(32)));
  assert.doesNotMatch(JSON.stringify(requests), /简短回答|独立授权收藏|授权偏好|当前偏好/);
});

const scope = /已配对的 DSH 普通对话.*已授权的双端对话.*独立桌面对话、群聊和开发空间均不读取/;
test('preference panel: QQ choices are separate, cancellation and page switches never repeat stale receipts', async t => {
  const ui = await memory(t);
  assert.match(text(ui), scope);
  assert.match(text(ui), /重启后保留/);
  assert.doesNotMatch(text(ui), /查看回答偏好|记住我喜欢|撤销偏好|授权偏好|确认偏好|取消偏好|[a-f0-9]{12}/);
  ui.press('连接对话偏好');
  await ui.answer(pending());
  assert.doesNotMatch(text(ui), /查看回答偏好|记住我喜欢|确认偏好|取消偏好/);
  ui.press('检查授权');
  await ui.answer(ready());
  assert.match(text(ui), scope);
  assert.match(text(ui), /QQ 主人私聊.*查看回答偏好.*记住我喜欢简短回答.*按回执确认.*刷新偏好/);
  ui.press('简短回答');
  const old = ui.find('确认保存');
  old.onclick();
  await ui.answer(ready('brief', { outcome: 'saved', revision: changed }));
  assert.ok(ui.find('已保存对话偏好。'));
  ui.press('分步说明');
  ui.press('取消');
  assert.doesNotMatch(text(ui), /已保存对话偏好/);
  assert.match(text(ui), /按回执确认.*刷新偏好/);
  ui.press('我的日程');
  ui.press('记忆管理');
  assert.match(text(ui), /偏好已隐藏.*重新读取/);
  assert.doesNotMatch(text(ui), /查看回答偏好|已保存对话偏好|当前偏好|简短回答|012345abcdef/);
  assert.equal(operations(ui).length, 3);
  ui.press('重新读取偏好');
  await ui.answer(ready('steps', { revision: 'd'.repeat(32) }));
  assert.ok(ui.find('当前偏好 · 分步说明'));
  ui.press('先说结论');
  old.onclick();
  assert.equal(operations(ui).length, 4);
  assert.ok(ui.find('确认更改'));
});

test('preference panel: selection requires a fresh second decision for save, change and deletion', async t => {
  const ui = await connected(t);
  const { press, answer, requests } = ui;
  const [first] = operations(ui);
  assert.deepEqual(first, { op: 'preferenceConnect' });
  press('分步说明');
  press('取消');
  assert.deepEqual(operations(ui), [{ op: 'preferenceConnect' }, { op: 'preferenceRead' }]);
  const turns = new Set();
  let last = revision;
  for (const [label, confirm, style, next] of [
    ['先说结论', '确认保存', 'conclusion', changed], ['简短回答', '确认更改', 'brief', 'f'.repeat(32)],
    ['删除偏好', '确认删除', 'default', 'd'.repeat(32)],
  ]) {
    const before = requests.length;
    press(label);
    assert.ok(ui.root.querySelector('.wh-preference-review'));
    assert.match(text(ui), scope);
    assert.doesNotMatch(text(ui), /查看回答偏好|确认偏好|取消偏好|[a-f0-9]{12}/);
    assert.equal(requests.length, before);
    const submit = ui.find(confirm);
    submit.onclick();
    submit.onclick();
    assert.equal(requests.length, before + 1);
    const { turn, ...rest } = requests.at(-1).body.request;
    assert.match(turn, /^[0-9a-f]{32}$/);
    assert.ok(!turns.has(turn));
    turns.add(turn);
    assert.equal(requests.at(-1).body.view, rpcRequests(requests)[1].body.view);
    assert.deepEqual(rest, { op: 'preferenceSave', style, revision: last });
    const updatedAt = style === 'default' ? 0 : new Date(2026, 0, 3, 7, 4).getTime();
    await answer(ready(style, { outcome: style === 'default' ? 'deleted' : 'saved', revision: next, updatedAt }));
    assert.equal(ui.root.querySelector('.wh-preference-origin')?.textContent,
      style === 'default' ? undefined : '主人设置 · 最近保存 2026-01-03 07:04（本机时间）');
    assert.ok(ui.find('当前偏好 · ' + (style === 'default' ? '跟随角色' : label)));
    assert.ok(ui.find(style === 'default' ? '已删除对话偏好，已恢复跟随角色。' : '已保存对话偏好。'));
    assert.equal(ui.root.querySelector('.wh-preference-review'), undefined);
    last = next;
  }
  assert.equal(ui.find('删除偏好'), undefined);
});

test('preference panel: stale revisions show current settings, mismatched acknowledgements require re-reading, never replay', async t => {
  const ui = await connected(t, ready('brief'));
  ui.press('分步说明');
  ui.press('确认更改');
  await ui.answer(ready('conclusion', { revision: changed, outcome: 'stale' }));
  assert.match(text(ui), /已有变化/);
  assert.ok(ui.find('当前偏好 · 先说结论'));
  assert.equal(ui.find('已保存对话偏好。'), undefined);
  for (const wrong of [
    ready('brief', { outcome: 'saved', revision: changed }),
    ready('conclusion', { outcome: 'stale', revision: changed }),
    ready('steps', { outcome: 'saved' }),
    ready('brief', { outcome: 'saved', until: until + 1 }),
    ready('brief'), receipt({ state: 'unavailable' }),
  ]) {
    ui.press('简短回答');
    ui.press('确认更改');
    const request = ui.requests.at(-1).body.request;
    assert.equal(request.revision, changed);
    await ui.answer(wrong);
    assert.match(text(ui), /未能核实更改结果/);
    assert.equal(ui.root.querySelector('.wh-preference-current'), undefined);
    ui.press('重新读取偏好');
    assert.deepEqual(operations(ui).at(-1), { op: 'preferenceRead' });
    await ui.answer(ready('conclusion', { revision: changed }));
  }
  assert.equal(operations(ui).filter(r => r.op === 'preferenceSave').length, 7);
});

test('preference panel: private access, strict response shape and bounded timers fail closed', async t => {
  for (const access of [{ taskAccess: false }, { historyAccess: true }]) {
    const ui = mounted(t);
    await ui.answer(receipt({ ...snapshot().value, ...access }));
    ui.press('记忆管理');
    assert.equal(ui.find('连接对话偏好'), undefined);
    assert.deepEqual(operations(ui), []);
  }
  for (const bad of [
    pending({ code: 'ABC012345678' }), pending({ remainingMs: 120001 }), pending({ extra: 'unsafe' }),
    ready('constructor'), ready('unsafe'), ready('brief', { updatedAt: 0 }), ready('default', { updatedAt: 50 }),
    ready('steps', { updatedAt: -1 }), ready('steps', { updatedAt: 9007199254740991 }), ready('brief', { updatedAt: 1.25 }),
    ready('brief', { remainingMs: 30001 }), ready('brief', { until: 0 }), ready('steps', { remainingMs: 0 }),
    ready('steps', { revision: 'a'.repeat(31) }), ready('brief', { outcome: 'saved' }), ready('brief', { text: 'unsafe' }),
    ready('brief', { outcome: 'deleted' }), receipt({ state: 'busy', code: 'unsafe' }), { ok: false, value: ready().value },
  ]) {
    const ui = await connected(t, bad);
    assert.equal(ui.root.querySelector('.wh-preference-current'), undefined);
    assert.equal(ui.root.querySelector('.wh-preference-code'), undefined);
    assert.doesNotMatch(text(ui), /查看回答偏好|unsafe|012345abcdef|当前偏好|记住我喜欢|撤销偏好/);
  }
  for (const response of [{ ok: false, error: { code: 'bad-request' } }, receipt({ state: 'busy' })]) {
    const unsupported = await connected(t, response);
    assert.doesNotMatch(text(unsupported), /查看回答偏好|记住我喜欢|撤销偏好|授权偏好|确认偏好|取消偏好/);
    assert.deepEqual(operations(unsupported), [{ op: 'preferenceConnect' }]);
  }
  const ui = await connected(t, pending());
  ui.advance(120000);
  assert.equal(ui.find('授权偏好 012345abcdef'), undefined);
  assert.ok(ui.find('重新读取偏好'));
  assert.deepEqual(operations(ui), [{ op: 'preferenceConnect' }]);
});

test('preference panel: a hidden page, navigation or a timeout cancels confirmation and ignores delayed results', async t => {
  for (const mode of ['pagehide', 'hidden', 'navigate', 'timeout', 'dispose']) {
    const ui = await connected(t, ready('brief'));
    const { press, requests, answer, event } = ui;
    press('跟随角色');
    press('确认删除');
    const call = requests.at(-1);
    if (mode === 'hidden') ui.root.ownerDocument.hidden = true;
    if (mode === 'pagehide') event('pagehide');
    if (mode === 'navigate') press('我的日程');
    if (mode === 'timeout') ui.advance(10001);
    if (mode === 'dispose') ui.dispose();
    await answer(ready('default', { revision: changed, outcome: 'deleted' }));
    assert.ok(call.signal.aborted);
    assert.equal(ui.root.querySelector('.wh-preference-current'), undefined);
    assert.equal(ui.find('确认删除'), undefined);
    assert.equal(operations(ui).length, 3);
    if (mode === 'dispose') continue;
    if (mode === 'navigate') press('记忆管理');
    event('pageshow');
    assert.match(text(ui), /未能核实更改结果/);
    press('重新读取偏好');
    assert.equal(requests.at(-1).body.view, rpcRequests(requests)[1].body.view);
    await answer(ready('default', { revision: changed }));
    assert.ok(ui.find('当前偏好 · 跟随角色'));
    assert.doesNotMatch(text(ui), /已删除对话偏好/);
    assert.equal(operations(ui).filter(r => r.op === 'preferenceSave').length, 1);
  }
});

test('preference panel: expiry, restart and stale controls release private material without recycling grants', async t => {
  const ui = await connected(t);
  ui.press('简短回答');
  const stale = ui.find('确认保存');
  ui.advance(0, 30000);
  ui.event('focus');
  assert.equal(ui.root.querySelector('.wh-preference-review'), undefined);
  stale.onclick();
  assert.deepEqual(operations(ui), [{ op: 'preferenceConnect' }, { op: 'preferenceRead' }]);
  ui.press('重新读取偏好');
  await ui.answer(ready('brief'));
  ui.event('pagehide');
  assert.equal(ui.root.querySelector('.wh-preference-current'), undefined);
  assert.ok(ui.find('重新读取偏好'));
  const restart = await connected(t, ready('brief'), true);
  restart.press('分步说明');
  const old = restart.find('确认更改');
  restart.event('focus');
  await restart.answer(receipt({ ...snapshot(true).value, bridgeSession: 'f'.repeat(32) }));
  assert.ok(restart.find('重新连接工作空间'));
  assert.equal(restart.root.querySelector('.wh-preference'), undefined);
  old.onclick();
  restart.press('重新连接工作空间');
  await restart.answer(receipt({ ...snapshot(true).value, bridgeSession: 'f'.repeat(32) }));
  restart.press('连接对话偏好');
  assert.notEqual(restart.requests.at(-1).body.view, rpcRequests(restart.requests)[1].body.view);
  assert.equal(restart.requests.at(-1).body.bridgeSession, 'f'.repeat(32));
  assert.deepEqual(operations(restart), [{ op: 'preferenceConnect' }, { op: 'preferenceRead' }, { op: 'preferenceConnect' }]);
});

test('preference panel: a missing host link releases the view on read or close, busy keeps it without retrying', async t => {
  const failure = code => ({ ok: false, error: { code } });
  for (const action of ['刷新偏好', '断开偏好']) {
    const ui = await connected(t, ready('steps'));
    const prior = ui.requests.at(-1).body.view;
    ui.press(action);
    await ui.answer(failure('denied'));
    assert.equal(ui.find('断开偏好'), undefined);
    assert.equal(ui.find('重新读取偏好'), undefined);
    assert.equal(ui.root.querySelector('.wh-preference-current'), undefined);
    assert.equal(operations(ui).length, 3);
    ui.press('连接对话偏好');
    assert.notEqual(ui.requests.at(-1).body.view, prior);
    await ui.answer(pending());
    assert.ok(ui.find('授权偏好 012345abcdef'));
  }
  const ui = await connected(t, ready('brief'));
  const view = ui.requests.at(-1).body.view;
  ui.press('断开偏好');
  await ui.answer(failure('busy'));
  assert.equal(ui.find('连接对话偏好'), undefined);
  assert.equal(operations(ui).length, 3);
  ui.press('重新读取偏好');
  assert.equal(ui.requests.at(-1).body.view, view);
  await ui.answer(ready('brief'));
  ui.press('分步说明');
  ui.press('确认更改');
  await ui.answer(failure('denied'));
  assert.match(text(ui), /重新连接并查看当前偏好/);
  assert.equal(operations(ui).filter(r => r.op === 'preferenceSave').length, 1);
  ui.press('连接对话偏好');
  assert.notEqual(ui.requests.at(-1).body.view, view);
  await ui.answer(failure('busy'));
  assert.ok(ui.find('连接对话偏好'));
  assert.equal(operations(ui).length, 6);
});

test('preference panel: ready/current connects directly, invalid ready outcome is rejected, expired grants stay reconnectable', async t => {
  // v2.3.2 ready-on-Connect (commit 2673ab9): preferenceConnect accepts ready/current directly
  // while still rejecting non-current outcomes such as saved.
  const rejected = await memory(t);
  rejected.press('连接对话偏好');
  await rejected.answer(ready('brief', { outcome: 'saved' }));
  assert.equal(rejected.root.querySelector('.wh-preference-current'), undefined);
  const ui = await memory(t);
  ui.press('连接对话偏好');
  await ui.answer(ready('brief'));
  assert.ok(ui.root.querySelector('.wh-preference-current'));
  ui.press('刷新偏好');
  await ui.answer(receipt({ state: 'denied' }));
  ui.press('连接对话偏好');
  await ui.answer(pending());
  ui.press('检查授权');
  await ui.answer(ready('brief'));
  ui.advance(900001);
  ui.press('重新读取偏好');
  const previous = ui.requests.at(-1).body.view;
  await ui.answer({ ok: false, error: { code: 'denied' } });
  assert.equal(ui.find('重新读取偏好'), undefined);
  ui.press('刷新偏好入口');
  await ui.answer(snapshot());
  ui.press('连接对话偏好');
  assert.notEqual(ui.requests.at(-1).body.view, previous);
});

test('preference panel: a revoked view, unsupported method or clock rollback never leaves an editable stale choice', async t => {
  for (const response of [receipt({ state: 'denied' }), { ok: false, error: { code: 'bad-request' } }]) {
    const ui = await connected(t, ready('brief'));
    const original = ui.requests.at(-1).body.view;
    ui.press('刷新偏好');
    await ui.answer(response);
    assert.doesNotMatch(text(ui), /当前偏好|查看回答偏好|记住我喜欢|主人设置/);
    assert.equal(ui.find('重新读取偏好'), undefined);
    ui.press('连接对话偏好');
    assert.notEqual(ui.requests.at(-1).body.view, original);
    assert.deepEqual(operations(ui).map(r => r.op), ['preferenceConnect', 'preferenceRead', 'preferenceRead', 'preferenceConnect']);
  }
  for (const [elapsed, shift] of [[0, -2000], [30000, -15000]]) {
    const ui = await connected(t, ready('brief'));
    ui.press('分步说明');
    const old = ui.find('确认更改');
    ui.advance(elapsed, shift);
    ui.event('focus');
    old.onclick();
    assert.ok(ui.find('重新读取偏好'));
    assert.doesNotMatch(text(ui), /当前偏好|查看回答偏好|简短回答|确认更改/);
    assert.equal(operations(ui).length, 2);
  }
});

test('preference panel: a concurrent QQ change replaces the old choice and needs a new explicit confirmation', async t => {
  const ui = await connected(t, ready('steps'));
  ui.press('简短回答');
  const first = ui.find('确认更改');
  first.onclick();
  await ui.answer(ready('conclusion', { revision: changed, outcome: 'stale' }));
  assert.match(text(ui), /已有变化.*重新选择/);
  assert.ok(ui.find('当前偏好 · 先说结论'));
  assert.doesNotMatch(text(ui), /确认更改|已保存对话偏好/);
  ui.press('简短回答');
  first.onclick();
  assert.equal(operations(ui).filter(r => r.op === 'preferenceSave').length, 1);
  ui.press('确认更改');
  const save = operations(ui).at(-1);
  assert.equal(save.revision, changed);
  assert.notEqual(save.turn, operations(ui).at(-2).turn);
  await ui.answer(receipt({ state: 'denied' }));
  assert.match(text(ui), /重新连接并查看当前偏好/);
  assert.doesNotMatch(text(ui), /当前偏好 · |查看回答偏好|主人设置|已保存对话偏好/);
  assert.ok(ui.find('连接对话偏好'));
});

const qqQueries = ['查看回答偏好', '查询我当前的回答风格', '看看我现在的回复偏好', '请问我的回复风格呢？',
  '查一下现在的回复偏好', '看一下当前的回答风格', '回答偏好是什么？', '回复风格是怎样的',
  '转发 · 查\u200b看回\uE000答偏好'];
const qqReceipt = '当前回答偏好 · 简短回答。用于已配对的 DSH 普通对话和已授权的双端对话。';

test('preference panel: even old shareable messages cannot pass a QQ preference query or receipt to sharing', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  const entries = [...qqQueries, qqReceipt, '这次回答请先说结论'];
  const messages = entries.map((text, index) => ({
    role: text === qqReceipt ? 'assistant' : 'user', text, cards: [], shareId: index.toString(16).repeat(32),
  }));
  await ui.answer(receipt({ state: 'ready', until, remainingMs: 300000, dialog: { model: 'ready', revision, messages } }));
  assert.equal(ui.root.walk().filter(node => node.tag === 'button' && node.textContent === '共享到 QQ').length, 1);
  ui.press('共享到 QQ');
  assert.equal(ui.root.querySelector('.wh-share-text').textContent, entries.at(-1));
  ui.press('确认共享');
  assert.equal(operations(ui).at(-1).id, messages.at(-1).shareId);
  assert.equal(operations(ui).length, 2);
});

const reminderCodes = ['确认更改 012345abcdef', '放弃更改 012345abcdef',
  '提醒改期\n请发送“放\u200b弃 更改 ０１２３-４５ａｂｃｄｅｆ”', '引用：确-认更\n改 012345abcdef'];

test('preference panel: misplaced QQ management and reminder change codes stay out of paired chat', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(receipt({ state: 'ready', until, remainingMs: 300000, dialog: { model: 'ready', messages: [] } }));
  const form = ui.root.querySelector('form'), field = ui.root.querySelector('textarea');
  field.setCustomValidity = () => {};
  field.reportValidity = () => false;
  for (const command of qqQueries) {
    field.value = command;
    field.oninput();
    form.onsubmit({ preventDefault() {} });
    assert.equal(field.value, command);
  }
  field.value = qqReceipt;
  field.oninput();
  form.onsubmit({ preventDefault() {} });
  assert.equal(field.value, '');
  assert.ok(ui.find('回答偏好回执仅供本人核对，已从输入框移除。'));
  for (const command of ['授权偏好 012345abcdef', '撤销偏好', '授权　偏好 012345abcdef',
    '确认偏好 012345abcdef', '核对回答偏好\n请单独发送“确\u200b认偏好 012345abcdef”']) {
    field.value = command;
    field.oninput();
    form.onsubmit({ preventDefault() {} });
    assert.equal(field.value, '');
    assert.ok(ui.find('请仅在 QQ 主人私聊中发送偏好管理指令。'));
  }
  for (const command of reminderCodes) {
    field.value = command;
    field.oninput();
    form.onsubmit({ preventDefault() {} });
    assert.equal(field.value, '');
    assert.ok(ui.find('提醒更改口令仅在 QQ 主人私聊中使用，已从输入框移除。'));
    assert.doesNotMatch(ui.root.walk().map(node => node.textContent).join(' '), /012345abcdef|０１２３/);
  }
  assert.deepEqual(operations(ui), [{ op: 'dialogConnect' }]);
});

if (process.env.WHALE_TEST_REACT_DIR) test('preference panel: desktop clears QQ confirmation codes but preserves style drafts and accepts one-off requests', async t => {
  const { page, button, errors, calls } = await openWorkspace(t, client, null, 'personal');
  const sent = [];
  await page.exposeFunction('runDesktop', body => {
    const messages = [];
    if (body.op === 'send') {
      sent.push(body.text);
      messages.push({ role: 'user', text: body.text }, { role: 'assistant', text: '本次先说结论。' });
    }
    return { ok: true, value: { state: 'ready', messages, turn: '', epoch: '5'.repeat(32) } };
  });
  await button('打开个人空间').evaluate(node => node.click());
  const field = page.locator('.wh-desktop-form textarea:enabled');
  const submit = input => field.evaluate((node, value) => {
    node.value = value;
    node.dispatchEvent(new Event('input'));
    node.form.requestSubmit();
  }, input);
  await field.waitFor();
  for (const command of [...qqQueries, '记住我喜欢简短回答', '以后回答请先说结论', '今后的回复请都分步说明',
    '当前回答偏好 · 简短回答，如何临时覆盖？']) {
    await submit(command);
    assert.equal(await field.inputValue(), command);
  }
  await submit(qqReceipt);
  assert.equal(await field.inputValue(), '');
  assert.match(await page.locator('.wh-desk-notice').innerText(), /回答偏好回执仅供本人核对/);
  await submit('核对回答偏好\n请发送“确\u200b认偏好 012345abcdef”');
  assert.equal(await field.inputValue(), '');
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /012345abcdef/);
  for (const command of reminderCodes) {
    await submit(command);
    assert.equal(await field.inputValue(), '');
    assert.match(await page.locator('.wh-desk-notice').innerText(), /提醒更改口令仅在 QQ 主人私聊中使用/);
    assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /012345abcdef|０１２３/);
  }
  assert.deepEqual(sent, []);
  await submit('这次回答请先说结论');
  await page.getByText('本次先说结论。', { exact: true }).waitFor();
  assert.deepEqual(sent, ['这次回答请先说结论']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('preference panel: private query and receipt attachments never reach the composer or model', async t => {
  const { page, button, calls, errors } = await openWorkspace(t, client, null, 'personal');
  const operations = [];
  await page.exposeFunction('runDesktop', request => {
    operations.push(request.op);
    return receipt({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await button('打开个人空间').evaluate(el => el.click());
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  const file = page.locator('input[type=file][aria-label="选择图片或文本"]');
  for (const [name, content] of [['note.txt', '备注\n查看回答偏好'], ['note.txt', qqReceipt], ['查看回答偏好.txt', '普通文字']]) {
    await file.evaluate((input, [name, content]) => {
      const data = new DataTransfer();
      data.items.add(new File([content], name, { type: 'text/plain' }));
      input.files = data.files;
      input.dispatchEvent(new Event('change'));
    }, [name, content]);
    await page.locator('.wh-file-tray:not([hidden])').waitFor({ state: 'detached' });
    assert.match(await page.locator('.wh-desk-notice').innerText(), /私人指令|文件名/);
    assert.equal(await page.locator('.wh-file-dialog').count(), 0);
  }
  assert.deepEqual(operations, ['read']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('preference panel: 320px keyboard confirmation, separate list and hidden-page re-read', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending();
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('记忆管理').click();
  const area = page.getByRole('region', { name: '对话偏好', exact: true });
  assert.match(await area.innerText(), scope);
  assert.doesNotMatch(await area.innerText(), /查看回答偏好|记住我喜欢|撤销偏好|授权偏好/);
  assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('连接对话偏好').press('Enter');
  await visible('授权偏好 012345abcdef');
  assert.doesNotMatch(await area.innerText(), /查看回答偏好|记住我喜欢|确认偏好|取消偏好/);
  next = ready();
  await button('检查授权').click();
  await visible('当前偏好 · 跟随角色');
  assert.match(await area.innerText(), /QQ 主人私聊.*查看回答偏好.*记住我喜欢简短回答.*按回执确认/);
  assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
  next = reading;
  await button('连接阅读清单').click();
  await visible('独立授权收藏');
  assert.notEqual(requests[0].view, requests[2].view);
  await button('先说结论').press('Enter');
  const review = area.locator('.wh-preference-review');
  await review.waitFor();
  assert.ok(await review.evaluate(el => document.activeElement === el));
  assert.match(await review.innerText(), scope);
  assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.keyboard.press('Escape');
  assert.ok(await button('先说结论').evaluate(el => document.activeElement === el));
  await button('先说结论').press('Enter');
  assert.equal(requests.length, 3);
  next = ready('conclusion', { outcome: 'saved', revision: changed });
  await button('确认保存').press('Enter');
  await visible('已保存对话偏好。');
  assert.match(await area.locator('.wh-preference-origin').innerText(), /^主人设置 · 最近保存 \d{4}-\d\d-\d\d \d\d:\d\d（本机时间）$/);
  assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  await visible('独立授权收藏');
  await button('删除偏好').click();
  await button('确认删除').waitFor();
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  await button('重新读取偏好').waitFor();
  assert.equal(await area.locator('.wh-preference-current,.wh-preference-review').count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /查看回答偏好|独立授权收藏|先说结论|012345abcdef/);
  next = ready('conclusion', { revision: changed });
  await button('重新读取偏好').click();
  await visible('当前偏好 · 先说结论');
  next = ready('default', { revision: 'e'.repeat(32), outcome: 'deleted' });
  await button('删除偏好').click();
  await button('确认删除').click();
  await visible('已删除对话偏好，已恢复跟随角色。');
  assert.equal(await area.locator('.wh-preference-origin').count(), 0);
  assert.deepEqual(requests.map(v => v.request.op), [
    'preferenceConnect', 'preferenceRead', 'readingConnect', 'preferenceSave', 'preferenceRead', 'preferenceSave',
  ]);
  assert.ok(requests.every(r => r.request.op === 'readingConnect' || r.view === requests[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});
