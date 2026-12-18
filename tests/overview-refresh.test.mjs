import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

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
    setCustomValidity(text) { this.validation = text; }
    reportValidity() { this.reported = this.validation; return !this.validation; }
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
    connection: { isLoopback: true, rpc: { call: (channel, method, data, signal) => new Promise((resolve, reject) => {
      requests.push({ channel, method, body: structuredClone(data), signal, resolve, reject });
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

const session = 'b'.repeat(32);
const base = Date.UTC(2026, 11, 16, 3);
const snapshot = (tick, reminders, fields = {}) => ({ ok: true, value: {
  state: 'snapshot', at: base + tick, bridgeSession: session, remainingMs: 30000, taskAccess: true,
  writable: true, storage: true, qq: true, dsh: true, receive: 'ok',
  delegations: { enabled: true, active: reminders, paused: 0, blocked: 0, awaiting: 0, completedToday: 0,
    agenda: { at: base, today: { events: 1, reminders: 0, overlaps: 0 },
      tomorrow: { events: 0, reminders, overlaps: 0 } } }, ...fields,
} });
const turn = () => new Promise(done => setImmediate(done));
const reads = ui => ui.requests.filter(call => call.method === 'snapshot');
const label = n => '日历 0 项 · 提醒 ' + n + ' 项';
const select = (ui, name) => ui.root.walk().find(n => n.tag === 'select' && n['aria-label'] === name);

async function calendar(t, fields) {
  const ui = mounted(t);
  await ui.answer(snapshot(0, 0, fields));
  ui.press('我的日程');
  assert.ok(ui.find(label(0)));
  return ui;
}

test('overview refresh: post-creation heartbeat reaches the open calendar without disturbing selected controls', async t => {
  const ui = await calendar(t);
  assert.equal(reads(ui).length, 2);
  const day = select(ui, '查询日期'), duration = select(ui, '空档时长');
  day.value = 'tomorrow';
  duration.value = '60';
  await ui.answer(snapshot(0, 0));
  ui.advance(2500);
  assert.equal(reads(ui).length, 3);
  await ui.answer(snapshot(2100, 1));
  assert.ok(ui.find(label(1)));
  assert.equal(ui.find(label(0)), undefined);
  assert.equal(select(ui, '查询日期'), day);
  assert.equal(select(ui, '空档时长'), duration);
  assert.equal(day.value, 'tomorrow');
  assert.equal(duration.value, '60');
  ui.advance(12000);
  assert.equal(reads(ui).length, 3);
  assert.equal(ui.requests.some(r => r.method === 'tasks'), false);
});

test('overview refresh: opening after expiry also verifies the next heartbeat just once', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot(0, 0, { remainingMs: 1500 }));
  ui.advance(1500);
  ui.press('我的日程');
  await ui.answer(snapshot(1800, 0));
  assert.ok(ui.find(label(0)));
  ui.advance(2500);
  assert.equal(reads(ui).length, 3);
  await ui.answer(snapshot(3800, 1));
  assert.ok(ui.find(label(1)));
  ui.advance(10000);
  assert.equal(reads(ui).length, 3);
});

test('overview refresh: a late same-page reply and an older heartbeat cannot overwrite a later read', async t => {
  const ui = await calendar(t);
  const first = reads(ui).at(-1);
  ui.press('刷新');
  assert.equal(first.signal.aborted, true);
  await ui.answer(snapshot(2000, 2));
  first.resolve(snapshot(3000, 9));
  await turn();
  assert.ok(ui.find(label(2)));
  ui.advance(2500);
  await ui.answer(snapshot(1000, 1));
  assert.ok(ui.find(label(2)));
  assert.equal(ui.find(label(1)), undefined);
  assert.equal(ui.find(label(9)), undefined);
});

test('overview refresh: a failed read retries once and an expired original view never revives', async t => {
  const ui = await calendar(t, { remainingMs: 4500 });
  reads(ui).at(-1).reject(new Error('offline'));
  await turn();
  ui.advance(2500);
  assert.equal(reads(ui).length, 3);
  const delayed = reads(ui).at(-1);
  ui.advance(2000);
  assert.ok(delayed.signal.aborted);
  delayed.resolve(snapshot(4000, 1));
  await turn();
  assert.equal(ui.find(label(0)), undefined);
  assert.equal(ui.find(label(1)), undefined);
  ui.advance(30000);
  assert.equal(reads(ui).length, 3);
});

test('overview refresh: same timestamp does not extend TTL and timed out reads stop after one retry', async t => {
  const ui = await calendar(t, { remainingMs: 12000 });
  ui.advance(5000);
  assert.equal(reads(ui).at(-1).signal.aborted, true);
  ui.advance(2500);
  assert.equal(reads(ui).length, 3);
  await ui.answer(snapshot(0, 4));
  assert.equal(ui.find(label(4)), undefined);
  ui.advance(4500);
  assert.equal(ui.find(label(0)), undefined);
  assert.equal(reads(ui).length, 3);
});

test('overview refresh: home counts update, navigation and hiding invalidate outstanding calendar reads', async t => {
  const ui = await calendar(t);
  const initial = reads(ui).at(-1);
  ui.press('今日概览');
  assert.ok(initial.signal.aborted);
  await ui.answer(snapshot(3000, 17));
  assert.ok(ui.find('17'));
  initial.resolve(snapshot(5000, 22));
  await turn();
  assert.ok(ui.find('17'));
  assert.equal(ui.find('22'), undefined);
  ui.press('我的日程');
  const read = reads(ui).at(-1);
  ui.event('pagehide', true);
  assert.ok(read.signal.aborted);
  read.resolve(snapshot(6000, 24));
  await turn();
  assert.equal(ui.find(label(24)), undefined);
});

test('overview refresh: leaving the calendar never lets its response replace a new desktop draft', async t => {
  const ui = await calendar(t);
  const late = reads(ui).at(-1);
  ui.press('与我对话');
  assert.equal(ui.requests.at(-1).method, 'desktop');
  await ui.answer({ ok: true, value: { state: 'ready', messages: [], turn: '', epoch: 'a'.repeat(32) } });
  const field = ui.root.querySelector('.wh-desktop-form').querySelector('textarea');
  field.value = '继续整理资料，暂不发送';
  field.oninput();
  assert.ok(late.signal.aborted);
  late.resolve(snapshot(2100, 5));
  await turn();
  ui.advance(2600);
  assert.equal(field.isConnected, true);
  assert.equal(field.value, '继续整理资料，暂不发送');
  assert.equal(reads(ui).length, 2);
  assert.equal(ui.requests.some(r => r.body?.op === 'send'), false);
});

test('overview refresh: a replaced bridge closes old views without replaying a private action', async t => {
  const ui = await calendar(t);
  await ui.answer(snapshot(1000, 8, { bridgeSession: 'c'.repeat(32) }));
  assert.equal(ui.find(label(0)), undefined);
  assert.equal(ui.find(label(8)), undefined);
  assert.ok(ui.find('重新连接工作空间'));
  ui.advance(10000);
  assert.equal(reads(ui).length, 2);
  assert.equal(ui.requests.some(r => r.method === 'tasks'), false);
});
