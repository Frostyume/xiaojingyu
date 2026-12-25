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

const reply = value => ({ ok: true, value });
const at = Date.UTC(2025, 4, 1, 17), until = at + 900000;
const revision = '2'.repeat(32);
const pending = reply({ state: 'pending', until: at + 120000, remainingMs: 120000, code: '012345abcdef' });
const snapshot = changes => reply({ state: 'snapshot', at, remainingMs: 30000, taskReady: true, taskAccess: true,
  writable: true, delegations: { enabled: true }, ...changes });
const night = { start: '23:20', end: '07:15' };
const allDay = { start: '12:45', end: '12:45' };
const ready = (rule = night, changes) => reply({ state: 'ready', revision, rule, until, remainingMs: 30000,
  outcome: 'current', updatedAt: rule ? at : 0, ...changes });
const ops = ui => ui.requests.filter(call => call.method === 'tasks').map(call => call.body.request);
const taskRequests = target => target.filter(call => call.method === 'tasks');
const assertMountImages = target => {
  const images = target.filter(call => call.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const panel = ui => ui.root.querySelector('.wh-quiet');
const text = node => node.walk().filter(el => el.tag !== 'style').map(el => el.textContent).join(' ');
const enter = async (t, changes) => {
  const ui = mounted(t);
  await ui.answer(snapshot(changes));
  ui.press('系统设置');
  assert.deepEqual(ops(ui), []);
  return ui;
};
async function grant(t, data = ready(), changes) {
  const ui = await enter(t, changes);
  ui.press('连接私人安静时段');
  await ui.answer(pending);
  assert.ok(ui.find('授权静默 012345abcdef'));
  ui.press('检查静默授权');
  await ui.answer(data);
  return ui;
}
function fill(ui, rule) {
  const [start, end] = panel(ui).querySelectorAll('input');
  assert.equal(start['aria-label'], '开始时间');
  assert.equal(end['aria-label'], '结束时间');
  start.value = rule.start;
  end.value = rule.end;
  end.oninput();
  ui.press('核对时段');
}

test('quiet panel: separate management access, pending scope and explicit close do not affect task grants', async t => {
  for (const settings of [{ taskReady: undefined }, { taskReady: 1 }, { historyAccess: true }, { taskAccess: false }]) {
    const ui = await enter(t, settings);
    assert.equal(panel(ui), undefined);
  }
  const ui = await enter(t);
  assertMountImages(ui.requests);
  assert.match(text(panel(ui)), /每日待办订阅.*项目关注委托.*可选关怀.*手动查询.*群聊.*生活管家推送/);
  ui.press('连接私人安静时段');
  await ui.answer(pending);
  assert.match(text(panel(ui)), /两分钟.*15 分钟.*授权静默 012345abcdef.*撤销静默/);
  ui.press('检查静默授权');
  await ui.answer(pending);
  assert.doesNotMatch(text(panel(ui)), /23:20|未设置|设置时段/);
  ui.press('放弃静默申请');
  await ui.answer(reply({ state: 'closed' }));
  assert.ok(ui.find('连接私人安静时段'));
  assert.deepEqual(ops(ui), [{ op: 'quietConnect' }, { op: 'quietRead' }, { op: 'quietClose' }]);
  ui.press('连接私人安静时段');
  const view = ui.requests.at(-1).body.view;
  assert.match(view, /^[a-f0-9]{32}$/);
  assert.notEqual(view, taskRequests(ui.requests)[0].body.view);
  await ui.answer(pending);
  ui.press('管理每日待办订阅');
  ui.press('连接我的委托');
  assert.notEqual(ui.requests.at(-1).body.view, view);
  ui.press('系统设置');
  assert.ok(ui.find('重新读取时段'));
  assert.doesNotMatch(text(ui.root), /012345abcdef/);
  ui.press('重新读取时段');
  assert.equal(ui.requests.at(-1).body.view, view);
  await ui.answer(ready());
  ui.press('断开静默管理');
  await ui.answer(reply({ state: 'closed' }));
  assert.match(text(panel(ui)), /已断开静默管理.*已保存的时段不变/);
  assert.doesNotMatch(text(ui.root), /23:20|07:15/);
  assert.equal(ops(ui).some(r => r.op === 'quietSave'), false);
});

test('quiet panel: validate clock, review overnight and full day, confirm once and clear only the private rule', async t => {
  const ui = await grant(t, ready(null));
  assert.ok(ui.find('未设置'));
  assert.equal(ui.find('清除时段'), undefined);
  ui.press('设置时段');
  for (const start of ['', '24:00', '9:00', '12:60', '12:45:00']) {
    fill(ui, { start, end: '12:45' });
    assert.equal(ui.find('确认保存'), undefined);
  }
  fill(ui, night);
  assert.match(text(panel(ui)), /23:20 至次日 07:15.*叠加.*过日不补发/);
  const detached = ui.find('确认保存');
  ui.press('取消');
  detached.onclick();
  assert.equal(ops(ui).length, 2);
  ui.press('设置时段');
  fill(ui, night);
  const save = ui.find('确认保存');
  save.onclick();
  save.onclick();
  assert.equal(ops(ui).length, 3);
  const request = ops(ui).at(-1);
  assert.match(request.turn, /^[a-f0-9]{32}$/);
  assert.deepEqual(request, { op: 'quietSave', revision, rule: night, turn: request.turn });
  const next = 'b'.repeat(32);
  await ui.answer(ready(night, { revision: next, outcome: 'saved' }));
  assert.match(text(panel(ui)), /已保存.*23:20 至次日 07:15/);
  ui.press('修改时段');
  fill(ui, allDay);
  assert.match(text(panel(ui)), /全天安静.*12:45.*原时段.*23:20/);
  ui.press('返回修改');
  assert.deepEqual(panel(ui).querySelectorAll('input').map(input => input.value), ['12:45', '12:45']);
  ui.press('核对时段');
  ui.press('确认保存');
  const update = ops(ui).at(-1);
  assert.notEqual(update.turn, request.turn);
  assert.deepEqual(update, { op: 'quietSave', rule: allDay, turn: update.turn, revision: next });
  const final = '3'.repeat(32);
  await ui.answer(ready(allDay, { revision: final, outcome: 'saved' }));
  ui.press('清除时段');
  assert.match(text(panel(ui)), /原有静默规则仍然有效/);
  assert.equal(ops(ui).length, 4);
  ui.press('确认清除');
  assert.deepEqual(ops(ui).at(-1), { op: 'quietSave', rule: null, turn: ops(ui).at(-1).turn, revision: final });
  await ui.answer(ready(null, { revision: '4'.repeat(32), outcome: 'deleted' }));
  assert.match(text(panel(ui)), /已清除.*原有静默规则仍然有效.*未设置/);
  assert.equal(ops(ui).length, 5);
  assert.ok(taskRequests(ui.requests).every(r => r.body.view === taskRequests(ui.requests)[0].body.view));
});

test('quiet panel: malformed, expired and denied responses never expose or silently renew a private setting', async t => {
  for (const data of [
    ready(night, { extra: 'unsafe' }), ready(night, { revision: 'abc' }), ready(night, { updatedAt: 0 }),
    ready(night, { remainingMs: 30001 }), ready(night, { remainingMs: 0 }), ready(night, { outcome: 'saved' }),
    ready({ ...night, end: '9:15' }), ready({ ...night, start: '24:00' }), ready({ ...night, flag: true }),
    ready(null, { updatedAt: at }), ready(night, { until: 0 }),
  ]) {
    const ui = await grant(t, data);
    assert.doesNotMatch(text(panel(ui)), /23:20|07:15|unsafe|未设置/);
    assert.ok(ui.find('重新读取时段'));
  }
  const ui = await grant(t);
  ui.press('刷新时段');
  await ui.answer(ready(night, { until: until + 1 }));
  assert.doesNotMatch(text(panel(ui)), /23:20|07:15/);
  ui.press('重新读取时段');
  await ui.answer({ ok: false, error: { code: 'busy' } });
  assert.equal(ui.find('连接私人安静时段'), undefined);
  ui.press('重新读取时段');
  await ui.answer({ ok: false, error: { code: 'denied' } });
  assert.ok(ui.find('连接私人安静时段'));
  ui.press('连接私人安静时段');
  await ui.answer(ready(night, { outcome: 'saved' }));
  assert.doesNotMatch(text(panel(ui)), /23:20|07:15/);
  ui.press('重新读取时段');
  await ui.answer(reply({ state: 'denied' }));
  assert.ok(ui.find('连接私人安静时段'));
  // ready-on-Connect: current outcome opens the panel directly.
  const direct = await enter(t);
  direct.press('连接私人安静时段');
  await direct.answer(ready());
  assert.match(text(panel(direct)), /23:20 至次日 07:15/);
  assert.ok(direct.find('修改时段'));
});

test('quiet panel: stale, mismatched or lost writes require review and never auto-retry', async t => {
  const ui = await grant(t);
  ui.press('清除时段');
  ui.press('确认清除');
  await ui.answer(ready(allDay, { outcome: 'stale', revision: '4'.repeat(32) }));
  assert.match(text(panel(ui)), /设置已变化.*全天安静/);
  ui.press('修改时段');
  fill(ui, night);
  ui.press('确认保存');
  await ui.answer(ready(allDay, { outcome: 'saved', revision: '5'.repeat(32) }));
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.doesNotMatch(text(panel(ui)), /已保存私人安静时段|12:45|23:20/);
  ui.press('重新读取时段');
  await ui.answer(ready());
  ui.press('清除时段');
  ui.press('确认清除');
  const lost = ui.requests.at(-1);
  ui.advance(10000);
  assert.equal(lost.signal.aborted, true);
  await ui.answer(ready(null, { outcome: 'deleted', revision: '6'.repeat(32) }));
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.equal(ops(ui).filter(item => item.op === 'quietSave').length, 3);
  ui.press('重新读取时段');
  await ui.answer(ready());
  assert.ok(ui.find('修改时段'));
});

test('quiet panel: transit, background, clock jumps, restart and page changes scrub the view and old controls', async t => {
  for (const mode of ['timer', 'resume', 'hidden', 'rollback', 'navigate', 'dispose', 'restarted', 'late']) {
    const ui = await grant(t);
    const old = panel(ui);
    ui.press('修改时段');
    const fields = old.querySelectorAll('input');
    assert.equal(fields[0].value, night.start);
    const next = ui.find('核对时段');
    if (mode === 'timer') ui.advance(30000);
    if (mode === 'resume') { ui.advance(0, 30000); ui.event('pageshow'); }
    if (mode === 'rollback') { ui.advance(0, -1); ui.event('focus'); }
    if (mode === 'hidden') { ui.event('pagehide', true); ui.event('pageshow'); }
    if (mode === 'navigate') { ui.press('与我对话'); ui.press('系统设置'); }
    if (mode === 'dispose') ui.dispose();
    if (mode === 'restarted' || mode === 'late') {
      ui.press('取消');
      ui.press('刷新时段');
      if (mode === 'restarted') await ui.answer({ ok: false, error: { code: 'bridge-changed' } });
      else { ui.advance(0, 400); await ui.answer(ready(night, { remainingMs: 400 })); }
    }
    next.onclick();
    assert.equal(fields.every(field => field.value === ''), true, mode);
    assert.doesNotMatch(text(old) + text(ui.root), /23:20|07:15|确认保存/, mode);
    assert.equal(ops(ui).some(item => item.op === 'quietSave'), false, mode);
    if (mode === 'restarted') assert.match(text(ui.root), /桥接连接已变化/);
    else if (mode !== 'dispose') {
      ui.press('重新读取时段');
      assert.equal(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
      await ui.answer(ready());
      assert.ok(ui.find('修改时段'));
    }
  }
});

test('quiet panel: a grant remains separate from the expiring dashboard, with no hidden or late result restored', async t => {
  const ui = await enter(t, { remainingMs: 1000 });
  ui.press('连接私人安静时段');
  await ui.answer(pending);
  ui.advance(1000);
  assert.ok(ui.find('授权静默 012345abcdef'));
  ui.press('检查静默授权');
  ui.event('visibilitychange', true);
  await ui.answer(ready());
  ui.event('visibilitychange');
  assert.doesNotMatch(text(ui.root), /012345abcdef|23:20|07:15/);
  assert.equal(ops(ui).length, 2);
  ui.press('重新读取时段');
  await ui.answer(ready());
  ui.press('清除时段');
  ui.press('确认清除');
  ui.event('pagehide', true);
  await ui.answer(ready(null, { outcome: 'deleted', revision: 'f'.repeat(32) }));
  ui.event('pageshow');
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.equal(ops(ui).length, 4);
});

test('quiet panel: commands and hidden-code variants never go to chat, memory or a model', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(pending);
  ui.press('检查授权');
  await ui.answer(reply({ state: 'ready', until, remainingMs: 900000, dialog: { model: 'ready', messages: [] } }));
  const commands = ['授权静默 012345abcdef', '撤销静默', '授\u200b权　静\ufe0f默 01\u200d2345abcdef', '撤 销—静\u2060默', '01234\u200b5abcdef'];
  for (const value of commands) {
    const form = ui.root.querySelector('.wh-compose');
    const input = form.querySelector('textarea');
    input.value = value;
    input.oninput();
    form.onsubmit({ preventDefault() {} });
    assert.deepEqual(ops(ui).map(r => r.op), ['dialogConnect', 'dialogRead']);
    assert.ok(!input.isConnected || input.value === '');
  }
  ui.press('记忆管理');
  ui.press('连接私人记忆');
  await ui.answer(pending);
  ui.press('检查记忆授权');
  await ui.answer(reply({ state: 'ready', items: [], revision, outcome: 'current', until, remainingMs: 30000 }));
  ui.press('新建记忆');
  for (const value of commands) {
    ui.root.querySelector('textarea').value = value;
    ui.press('核对保存');
    assert.match(ui.root.querySelector('.wh-memory-feedback').textContent, /授权码/);
    assert.equal(ops(ui).length, 4);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('quiet panel: 320px keyboard management, overnight and all-day review, hidden clear', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending;
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.evaluate(() => { window.reply.value.taskReady = true; });
  await button('刷新').click();
  await button('系统设置').click();
  const area = page.getByRole('region', { name: '私人安静时段', exact: true });
  const review = area.locator('.wh-quiet-review');
  const fits = async () => {
    assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  };
  await area.waitFor();
  await fits();
  assert.equal(requests.length, 0);
  await button('连接私人安静时段').press('Enter');
  await visible('授权静默 012345abcdef');
  await fits();
  next = ready(null);
  await button('检查静默授权').press('Enter');
  await button('设置时段').press('Enter');
  const start = area.getByLabel('开始时间', { exact: true });
  const end = area.getByLabel('结束时间', { exact: true });
  assert.ok(await start.evaluate(el => el === document.activeElement));
  await start.fill(night.start);
  await end.fill(night.end);
  await fits();
  await button('核对时段').press('Enter');
  assert.match(await review.innerText(), /23:20 至次日 07:15/);
  assert.ok(await review.evaluate(el => document.activeElement === el));
  await fits();
  assert.equal(requests.length, 2);
  next = ready(night, { revision: '7'.repeat(32), outcome: 'saved' });
  await button('确认保存').press('Enter');
  await visible('已保存私人安静时段。');
  await button('修改时段').press('Enter');
  await end.fill(night.start);
  await button('核对时段').press('Enter');
  assert.match(await review.innerText(), /全天安静/);
  await page.keyboard.press('Escape');
  await button('清除时段').press('Enter');
  assert.match(await review.innerText(), /原有静默规则仍然有效/);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  await button('重新读取时段').waitFor();
  assert.equal(await review.count(), 0);
  assert.doesNotMatch(await area.textContent(), /23:20|07:15|012345abcdef/);
  assert.equal(requests.length, 3);
  next = ready(night, { revision: '8'.repeat(32) });
  await button('重新读取时段').press('Enter');
  await button('清除时段').press('Enter');
  next = ready(null, { revision: '9'.repeat(32), outcome: 'deleted' });
  await button('确认清除').press('Enter');
  await visible('已清除私人安静时段，原有静默规则仍然有效。');
  await fits();
  assert.deepEqual(requests.map(v => v.request.op), ['quietConnect', 'quietRead', 'quietSave', 'quietRead', 'quietSave']);
  assert.ok(requests.every(v => v.view === requests[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
