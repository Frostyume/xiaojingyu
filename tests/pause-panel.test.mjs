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
const ready = (paused = null, changes) => reply({ state: 'ready', revision, paused, until, remainingMs: 30000,
  outcome: 'current', updatedAt: paused === null ? 0 : at, ...changes });
const ops = ui => ui.requests.filter(call => call.method === 'tasks').map(call => call.body.request);
const taskRequests = target => target.filter(call => call.method === 'tasks');
const assertMountImages = target => {
  const images = target.filter(call => call.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const panel = ui => ui.root.querySelector('.wh-pause');
const text = node => node.walk().filter(el => el.tag !== 'style' && el.textContent).map(el => el.textContent).join(' ');
const enter = async (t, changes) => {
  const ui = mounted(t);
  await ui.answer(snapshot(changes));
  ui.press('系统设置');
  assert.deepEqual(ops(ui), []);
  return ui;
};
async function grant(t, data = ready(), changes) {
  const ui = await enter(t, changes);
  ui.press('连接主动通知');
  await ui.answer(pending);
  assert.ok(ui.find('授权主动通知 012345abcdef'));
  ui.press('检查主动通知授权');
  await ui.answer(data);
  return ui;
}
const activeRevision = 'b'.repeat(32);
const pausedReply = ready(true, { outcome: 'saved', revision: activeRevision });
const resumedReply = ready(null, { outcome: 'deleted', revision: 'c'.repeat(32) });

test('pause panel: first notification control, explicit owner scope and no grant inherited from quiet, quota or tasks', async t => {
  for (const changes of [{ taskReady: false }, { taskReady: 1 }, { historyAccess: true }, { taskAccess: false }]) {
    const ui = await enter(t, changes);
    assert.equal(panel(ui), undefined);
  }
  const ui = await enter(t);
  assertMountImages(ui.requests);
  const area = ui.root.querySelector('.wh-notifications');
  assert.equal(area.querySelector('.wh-notification-editor'), panel(ui));
  assert.match(text(panel(ui)), /每日待办订阅.*项目关注委托.*可选关怀.*生活管家推送.*显式提醒.*手动查询.*其他社交/);
  assert.equal(ui.find('暂停主动通知'), undefined);
  assert.equal(ui.find('恢复主动通知'), undefined);
  ui.press('连接私人安静时段');
  await ui.answer(reply({ ...pending.value, code: '3'.repeat(12) }));
  ui.press('连接每日打扰预算');
  await ui.answer(reply({ ...pending.value, code: '4'.repeat(12) }));
  ui.press('连接主动通知');
  await ui.answer(pending);
  assert.equal(new Set(taskRequests(ui.requests).map(r => r.body.view)).size, 3);
  assert.match(text(panel(ui)), /两分钟.*15 分钟.*授权主动通知 012345abcdef.*撤销主动通知/);
  ui.press('检查主动通知授权');
  await ui.answer(ready(true));
  assert.ok(ui.find('已暂停主动通知'));
  assert.ok(ui.find('授权静默 ' + '3'.repeat(12)));
  assert.ok(ui.find('授权打扰预算 ' + '4'.repeat(12)));
  ui.press('断开主动通知管理');
  await ui.answer(reply({ state: 'closed' }));
  assert.match(text(panel(ui)), /已断开主动通知管理.*不变/);
  assert.equal(ui.find('已暂停主动通知'), undefined);
  assert.ok(ui.find('连接主动通知'));
  assert.deepEqual(ops(ui), ['quietConnect', 'quotaConnect', 'pauseConnect', 'pauseRead', 'pauseClose'].map(op => ({ op })));
  ui.press('管理每日待办订阅');
  ui.press('连接我的委托');
  assert.notEqual(ui.requests.at(-1).body.view, taskRequests(ui.requests)[2].body.view);
  ui.press('系统设置');
  assert.doesNotMatch(text(area), /已暂停主动通知|012345abcdef/);
  assert.ok(ui.find('连接主动通知'));
});

test('pause panel: one toggle opens full confirmation and each accepted pause or resume writes once', async t => {
  const ui = await grant(t);
  assert.ok(ui.find('未设置暂停'));
  assert.equal(ui.find('恢复主动通知'), undefined);
  ui.press('暂停主动通知');
  assert.match(text(panel(ui)), /每日待办订阅.*项目关注委托.*可选关怀.*早晚简报.*论文.*GitHub.*日历.*RSS.*周报/);
  assert.match(text(panel(ui)), /显式提醒.*手动查询.*其他社交.*开关.*静默.*预算.*不保证补发/);
  const cancel = ui.find('确认暂停');
  ui.press('取消');
  cancel.onclick();
  assert.equal(ops(ui).length, 2);
  ui.press('暂停主动通知');
  const submit = ui.find('确认暂停');
  submit.onclick();
  submit.onclick();
  assert.equal(ops(ui).length, 3);
  const pause = ops(ui).at(-1);
  assert.match(pause.turn, /^[a-f0-9]{32}$/);
  assert.deepEqual(pause, { op: 'pauseSave', paused: true, revision, turn: pause.turn });
  await ui.answer(pausedReply);
  assert.ok(ui.find('已暂停主动通知'));
  assert.equal(ui.find('暂停主动通知'), undefined);
  ui.press('恢复主动通知');
  assert.match(text(panel(ui)), /恢复主动通知.*恢复后仍遵循原有开关、静默和预算限制/);
  assert.equal(ops(ui).length, 3);
  ui.press('确认恢复');
  const resume = ops(ui).at(-1);
  assert.notEqual(pause.turn, resume.turn);
  assert.deepEqual(resume, { op: 'pauseSave', paused: null, revision: activeRevision, turn: resume.turn });
  await ui.answer(resumedReply);
  assert.match(text(panel(ui)), /已解除暂停.*原有限制仍然有效.*未设置暂停/);
  assert.ok(ui.find('暂停主动通知'));
  assert.equal(ops(ui).length, 4);
  assert.ok(taskRequests(ui.requests).every(r => r.body.view === taskRequests(ui.requests)[0].body.view));
});

test('pause panel: unknown and malformed states never represent active service or replay writes', async t => {
  for (const data of [
    ready(false), ready(1), ready('true'), ready(null, { updatedAt: at }), ready(true, { updatedAt: 0 }),
    ready(true, { extra: 'unexpected' }), ready(true, { usage: null }), ready(true, { revision: 'bad' }),
    ready(true, { remainingMs: 30001 }), ready(null, { until: 0 }), pausedReply, resumedReply,
  ]) {
    const ui = await grant(t, data);
    assert.doesNotMatch(text(panel(ui)), /已暂停主动通知|未设置暂停|unexpected|已解除暂停/);
    assert.ok(ui.find('重新读取状态'));
  }
  const ui = await grant(t);
  ui.press('暂停主动通知');
  ui.press('确认暂停');
  await ui.answer(ready(null, { outcome: 'stale', revision: activeRevision }));
  assert.match(text(panel(ui)), /设置已变化.*核对最新状态.*未设置暂停/);
  ui.press('暂停主动通知');
  ui.press('确认暂停');
  await ui.answer(resumedReply);
  assert.match(text(panel(ui)), /未能核实更改结果/);
  ui.press('重新读取状态');
  await ui.answer(ready(true));
  ui.press('恢复主动通知');
  ui.press('确认恢复');
  const sent = ui.requests.at(-1);
  ui.advance(10000);
  assert.ok(sent.signal.aborted);
  await ui.answer(resumedReply);
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.equal(ops(ui).filter(r => r.op === 'pauseSave').length, 3);
  ui.press('重新读取状态');
  await ui.answer({ ok: false, error: { code: 'busy' } });
  assert.equal(ui.find('连接主动通知'), undefined);
  ui.press('重新读取状态');
  await ui.answer({ ok: false, error: { code: 'denied' } });
  assert.ok(ui.find('连接主动通知'));
  ui.press('连接主动通知');
  assert.notEqual(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
  await ui.answer(ready(true, { outcome: 'saved' }));
  assert.equal(ui.find('已暂停主动通知'), undefined);
  // ready-on-Connect: current outcome opens the panel directly.
  const direct = await enter(t);
  direct.press('连接主动通知');
  await direct.answer(ready(true));
  assert.ok(direct.find('已暂停主动通知'));
  assert.ok(direct.find('恢复主动通知'));
});

test('pause panel: suspension, navigation, restart and stale replies destroy confirmation without releasing unrelated settings', async t => {
  for (const mode of ['hidden', 'switch', 'rollback', 'resume', 'expiry', 'late', 'restart', 'dispose']) {
    const ui = await grant(t, ready(true, { remainingMs: 1000 }));
    const old = panel(ui);
    ui.press('恢复主动通知');
    const submit = ui.find('确认恢复');
    if (mode === 'hidden') { ui.event('visibilitychange', true); ui.event('visibilitychange'); }
    if (mode === 'switch') { ui.press('与我对话'); ui.press('系统设置'); }
    if (mode === 'rollback') { ui.advance(0, -1); ui.event('focus'); }
    if (mode === 'resume') { ui.advance(0, 1000); ui.event('pageshow'); }
    if (mode === 'expiry') ui.advance(1000);
    if (mode === 'late') {
      submit.onclick();
      ui.event('pagehide', true);
      await ui.answer(resumedReply);
      ui.event('pageshow');
      assert.match(text(panel(ui)), /未能核实更改结果/);
    }
    if (mode === 'restart') {
      ui.press('取消');
      ui.press('刷新状态');
      await ui.answer({ ok: false, error: { code: 'bridge-changed' } });
      assert.match(text(ui.root), /桥接连接已变化/);
    }
    if (mode === 'dispose') ui.dispose();
    submit.onclick();
    assert.doesNotMatch(text(old) + text(ui.root), /确认恢复|已解除暂停|未设置暂停|已暂停主动通知/, mode);
    assert.equal(ops(ui).filter(r => r.op === 'pauseSave').length, mode === 'late' ? 1 : 0);
    if (!['restart', 'dispose'].includes(mode)) {
      ui.press('重新读取状态');
      assert.equal(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
      await ui.answer(ready(true));
      assert.ok(ui.find('恢复主动通知'));
    }
  }
});

test('pause panel: commands and hidden-code variants never go to chat, memory or a model', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(pending);
  ui.press('检查授权');
  await ui.answer(reply({ state: 'ready', until, remainingMs: 900000, dialog: { model: 'ready', messages: [] } }));
  const commands = ['授权主动通知 012345abcdef', '撤销主动通知', '授\u200b权　主\ufe0f动通\u2060知 01\u200d2345abcdef', '撤 销—主\u2060动通知', '01234\u200b5abcdef'];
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

if (process.env.WHALE_TEST_REACT_DIR) test('pause panel: 320px keyboard flow, explicit confirmation, hide and independent resume', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending;
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.evaluate(() => { window.reply.value.taskReady = true; });
  await button('刷新').click();
  await button('系统设置').click();
  const area = page.getByRole('region', { name: '主动通知', exact: true });
  const review = area.locator('.wh-pause-review');
  const fits = async () => {
    assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  };
  await area.waitFor();
  await area.locator('summary').press('Enter');
  assert.match(await area.innerText(), /显式提醒.*手动查询.*其他社交/);
  await fits();
  assert.equal(requests.length, 0);
  await button('连接主动通知').press('Enter');
  await visible('授权主动通知 012345abcdef');
  await fits();
  next = ready();
  await button('检查主动通知授权').press('Enter');
  await visible('未设置暂停');
  await button('暂停主动通知').press('Enter');
  assert.match(await review.innerText(), /早晚简报.*论文.*GitHub.*日历.*RSS.*周报/);
  assert.ok(await review.evaluate(el => document.activeElement === el));
  await fits();
  await page.keyboard.press('Escape');
  await button('暂停主动通知').press('Enter');
  assert.equal(requests.length, 2);
  next = pausedReply;
  await button('确认暂停').press('Enter');
  await visible('已暂停主动通知');
  await button('恢复主动通知').press('Enter');
  assert.match(await review.innerText(), /静默和预算限制.*不保证补发/);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  await button('重新读取状态').waitFor();
  assert.equal(await review.count(), 0);
  assert.doesNotMatch(await area.textContent(), /确认恢复|已暂停主动通知|012345abcdef/);
  assert.equal(requests.length, 3);
  next = ready(true, { revision: activeRevision });
  await button('重新读取状态').press('Enter');
  await button('恢复主动通知').press('Enter');
  next = resumedReply;
  await button('确认恢复').press('Enter');
  await visible('已解除暂停，原有限制仍然有效。');
  await fits();
  assert.deepEqual(requests.map(v => v.request.op), ['pauseConnect', 'pauseRead', 'pauseSave', 'pauseRead', 'pauseSave']);
  assert.ok(requests.every(v => v.view === requests[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
