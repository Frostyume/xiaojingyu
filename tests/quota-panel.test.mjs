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
const usage = { day: '2025-05-02', at, until: at + 23 * 3600000, used: 4, reserved: 2 };
const ready = (limit = 11, changes) => reply({ state: 'ready', revision, limit, until, remainingMs: 30000,
  outcome: 'current', updatedAt: limit === null ? 0 : at, usage, ...changes });
const ops = ui => ui.requests.filter(call => call.method === 'tasks').map(call => call.body.request);
const taskRequests = target => target.filter(call => call.method === 'tasks');
const assertMountImages = target => {
  const images = target.filter(call => call.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const panel = ui => ui.root.querySelector('.wh-quota');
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
  ui.press('连接每日打扰预算');
  await ui.answer(pending);
  assert.ok(ui.find('授权打扰预算 012345abcdef'));
  ui.press('检查预算授权');
  await ui.answer(data);
  return ui;
}
function fill(ui, value) {
  const input = panel(ui).querySelector('input');
  assert.equal(input['aria-label'], '每日上限');
  input.value = value;
  input.oninput();
  ui.press('核对预算');
}

test('quota panel: explicit access and independent views, revisions, clocks and consent codes for both editors', async t => {
  for (const changes of [{ taskReady: 1 }, { taskReady: false }, { taskAccess: false }, { historyAccess: true }]) {
    const ui = await enter(t, changes);
    assert.equal(panel(ui), undefined);
  }
  const ui = await enter(t);
  assertMountImages(ui.requests);
  assert.match(text(panel(ui)), /每日待办订阅.*项目关注委托.*可选关怀.*设为 0.*手动查询/);
  assert.equal(ui.find('设置上限'), undefined);
  ui.press('连接每日打扰预算');
  await ui.answer(pending);
  const quotaView = ui.requests.at(-1).body.view;
  assert.match(quotaView, /^[a-f0-9]{32}$/);
  ui.press('连接私人安静时段');
  await ui.answer(reply({ ...pending.value, code: 'abcde1234567' }));
  const quietView = ui.requests.at(-1).body.view;
  assert.notEqual(quietView, quotaView);
  assert.ok(ui.find('授权打扰预算 012345abcdef'));
  assert.ok(ui.find('授权静默 abcde1234567'));
  assert.match(text(panel(ui)), /两分钟.*15 分钟.*撤销打扰预算/);
  ui.press('检查静默授权');
  await ui.answer(reply({ state: 'ready', revision: '3'.repeat(32), rule: { start: '23:20', end: '07:15' },
    until, remainingMs: 30000, outcome: 'current', updatedAt: at }));
  assert.ok(ui.find('23:20 至次日 07:15'));
  assert.doesNotMatch(text(panel(ui)), /23:20|07:15|abcde1234567/);
  ui.press('修改时段');
  const quiet = ui.root.querySelector('.wh-quiet');
  const start = quiet.querySelector('input');
  start.value = '21:30';
  ui.press('检查预算授权');
  await ui.answer(ready(11, { remainingMs: 1000 }));
  assert.match(text(panel(ui)), /每日上限 11 次.*2025-05-02.*已送 4 待确认 2 剩余 5/);
  ui.advance(1000);
  assert.doesNotMatch(text(panel(ui)), /11 次|2025-05-02/);
  assert.equal(start.value, '21:30');
  assert.ok(start.isConnected);
  ui.press('核对时段');
  assert.match(text(quiet), /21:30 至次日 07:15/);
  ui.press('确认保存');
  const write = ui.requests.at(-1).body;
  assert.equal(write.view, quietView);
  assert.deepEqual(write.request, { op: 'quietSave', turn: write.request.turn, revision: '3'.repeat(32),
    rule: { start: '21:30', end: '07:15' } });
  await ui.answer(reply({ state: 'ready', revision: '4'.repeat(32), rule: write.request.rule, until,
    remainingMs: 30000, updatedAt: at, outcome: 'saved' }));
  ui.press('重新读取预算');
  assert.equal(ui.requests.at(-1).body.view, quotaView);
  await ui.answer(ready());
  ui.press('断开预算管理');
  await ui.answer(reply({ state: 'closed' }));
  assert.match(text(quiet), /已保存私人安静时段.*21:30/);
  assert.ok(ui.find('连接每日打扰预算'));
  assert.deepEqual(ops(ui).map(r => r.op), ['quotaConnect', 'quietConnect', 'quietRead', 'quotaRead', 'quietSave', 'quotaRead', 'quotaClose']);
});

test('quota panel: no limit, lower than reservations, zero pause and removal require exact confirmed saves', async t => {
  const ui = await grant(t, ready(null));
  assert.match(text(panel(ui)), /未设每日上限.*已送 4 待确认 2 剩余 未设上限/);
  assert.equal(ui.find('取消上限'), undefined);
  ui.press('设置上限');
  for (const input of ['', '1.5', '1e1', '+3', '-1', '100', '10 ', 'abc']) {
    fill(ui, input);
    assert.equal(ui.find('确认保存'), undefined);
  }
  fill(ui, '99');
  const cancelled = ui.find('确认保存');
  ui.press('取消');
  cancelled.onclick();
  assert.equal(ops(ui).length, 2);
  ui.press('设置上限');
  fill(ui, '5');
  const save = ui.find('确认保存');
  save.onclick();
  save.onclick();
  assert.equal(ops(ui).length, 3);
  const first = ops(ui).at(-1);
  assert.match(first.turn, /^[a-f0-9]{32}$/);
  assert.deepEqual(first, { op: 'quotaSave', limit: 5, turn: first.turn, revision });
  await ui.answer(ready(5, { outcome: 'saved', revision: 'b'.repeat(32) }));
  assert.match(text(panel(ui)), /已保存每日打扰预算.*已送 4 待确认 2 剩余 0/);
  ui.press('修改上限');
  fill(ui, '0');
  assert.match(text(panel(ui)), /每日 0 次.*暂停三类主动推送.*明确要求的提醒.*手动查询/);
  ui.press('返回修改');
  assert.equal(panel(ui).querySelector('input').value, '0');
  ui.press('核对预算');
  ui.press('确认保存');
  const pause = ops(ui).at(-1);
  assert.notEqual(first.turn, pause.turn);
  assert.deepEqual(pause, { op: 'quotaSave', revision: 'b'.repeat(32), turn: pause.turn, limit: 0 });
  await ui.answer(ready(0, { outcome: 'saved', revision: 'c'.repeat(32) }));
  assert.match(text(panel(ui)), /每日 0 次.*暂停三类主动推送/);
  ui.press('取消上限');
  assert.match(text(panel(ui)), /原有静默和其他限制仍然有效/);
  assert.equal(ops(ui).length, 4);
  ui.press('确认取消上限');
  const remove = ops(ui).at(-1);
  assert.deepEqual(remove, { op: 'quotaSave', revision: 'c'.repeat(32), turn: remove.turn, limit: null });
  await ui.answer(ready(null, { outcome: 'deleted', revision: 'd'.repeat(32) }));
  assert.match(text(panel(ui)), /已取消每日上限.*原有限制仍然有效.*已送 4 待确认 2/);
  assert.ok(taskRequests(ui.requests).every(call => call.body.view === taskRequests(ui.requests)[0].body.view));
});

test('quota panel: unknown usage stays editable, stale and mismatched responses cannot claim success', async t => {
  const ui = await grant(t, ready(11, { usage: null }));
  assert.match(text(panel(ui)), /当日用量暂不可用.*仍可修改上限/);
  assert.doesNotMatch(text(panel(ui)), /已送 0|剩余 11/);
  ui.press('修改上限');
  fill(ui, '3');
  assert.match(text(panel(ui)), /当日用量暂不可用/);
  ui.press('确认保存');
  await ui.answer(ready(7, { outcome: 'stale', revision: '4'.repeat(32) }));
  assert.match(text(panel(ui)), /设置已变化.*每日上限 7 次.*剩余 1/);
  ui.press('修改上限');
  fill(ui, '7');
  ui.press('确认保存');
  await ui.answer(ready(0, { outcome: 'saved', revision: '5'.repeat(32) }));
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.doesNotMatch(text(panel(ui)), /已保存每日打扰预算|每日 0 次|2025-05-02/);
  ui.press('重新读取预算');
  await ui.answer(ready());
  ui.press('取消上限');
  ui.press('确认取消上限');
  const lost = ui.requests.at(-1);
  ui.advance(10000);
  assert.equal(lost.signal.aborted, true);
  await ui.answer(ready(null, { outcome: 'deleted', revision: '6'.repeat(32) }));
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.equal(ops(ui).filter(r => r.op === 'quotaSave').length, 3);
});

test('quota panel: reject malformed data, unbound grants and host denial without leaking counts', async t => {
  const invalid = [
    ready(100), ready(-1), ready('2'), ready(0.5), ready(null, { updatedAt: at }), ready(0, { updatedAt: 0 }),
    ready(3, { extra: 'unexpected' }), ready(3, { usage: undefined }), ready(3, { remainingMs: 30001 }),
    ...[{ day: '2026-02-30' }, { day: '2026-02-2' }, { used: -1 }, { used: 0.5 }, { used: Number.MAX_SAFE_INTEGER },
      { reserved: -1 }, { reserved: '3' }, { at: 0 }, { until: at }, { extra: 'unexpected' }]
      .map(data => ready(3, { usage: { ...usage, ...data } })),
  ];
  for (const data of invalid) {
    const ui = await grant(t, data);
    assert.doesNotMatch(text(panel(ui)), /unexpected|2025-05-02|已送 4|修改上限/);
    assert.ok(ui.find('重新读取预算'));
  }
  const ui = await grant(t);
  ui.press('刷新预算');
  await ui.answer(ready(11, { until: until + 1 }));
  assert.doesNotMatch(text(panel(ui)), /已送 4|修改上限/);
  ui.press('重新读取预算');
  await ui.answer({ ok: false, error: { code: 'busy' } });
  assert.equal(ui.find('连接每日打扰预算'), undefined);
  ui.press('重新读取预算');
  await ui.answer({ ok: false, error: { code: 'denied' } });
  assert.ok(ui.find('连接每日打扰预算'));
  ui.press('连接每日打扰预算');
  await ui.answer(ready(11, { outcome: 'saved' }));
  assert.doesNotMatch(text(panel(ui)), /已送 4|修改上限/);
  // ready-on-Connect: current outcome opens the panel directly.
  const direct = await enter(t);
  direct.press('连接每日打扰预算');
  await direct.answer(ready());
  assert.match(text(panel(direct)), /每日上限 11 次.*已送 4 待确认 2 剩余 5/);
  assert.ok(direct.find('修改上限'));
});

test('quota panel: dashboard expiry, midnight, hides and late writes do not restore or replay a stale budget', async t => {
  for (const mode of ['midnight', 'late', 'pagehide', 'navigate', 'restart', 'rollback', 'late-write', 'dispose']) {
    const ui = await grant(t, ready(11, { usage: { ...usage, until: at + 1000 } }), { remainingMs: 500 });
    const old = panel(ui);
    ui.press('修改上限');
    const input = old.querySelector('input');
    assert.equal(input.value, '11');
    ui.advance(500);
    assert.ok(input.isConnected);
    if (mode === 'midnight') { ui.advance(0, 500); ui.event('pageshow'); }
    if (mode === 'rollback') { ui.event('focus'); ui.advance(0, -1); ui.event('focus'); }
    if (mode === 'pagehide') { ui.event('pagehide', true); ui.event('pageshow'); }
    if (mode === 'navigate') {
      ui.press('与我对话');
      assert.equal(ui.requests.at(-1).method, 'snapshot');
      await ui.answer(snapshot());
      ui.press('系统设置');
    }
    if (mode === 'dispose') ui.dispose();
    if (mode === 'restart' || mode === 'late') {
      ui.press('取消');
      ui.press('刷新预算');
      if (mode === 'restart') await ui.answer({ ok: false, error: { code: 'bridge-changed' } });
      else { ui.advance(0, 400); await ui.answer(ready(3, { remainingMs: 400 })); }
    }
    if (mode === 'late-write') {
      fill(ui, '3');
      ui.press('确认保存');
      ui.event('visibilitychange', true);
      await ui.answer(ready(3, { revision: '7'.repeat(32), outcome: 'saved' }));
      ui.event('visibilitychange');
      assert.match(text(panel(ui)), /未能核实更改结果/);
    }
    assert.equal(input.value, '', mode);
    assert.doesNotMatch(text(old) + text(ui.root), /每日上限 11 次|2025-05-02|已送 4|已保存每日打扰预算/, mode);
    assert.equal(ops(ui).filter(r => r.op === 'quotaSave').length, mode === 'late-write' ? 1 : 0);
    if (mode === 'restart') assert.match(text(ui.root), /桥接连接已变化/);
    else if (mode !== 'dispose') {
      ui.press('重新读取预算');
      assert.equal(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
      await ui.answer(ready());
      assert.ok(ui.find('修改上限'));
    }
  }
});

test('quota panel: commands and hidden-code variants never go to chat, memory or a model', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(pending);
  ui.press('检查授权');
  await ui.answer(reply({ state: 'ready', until, remainingMs: 900000, dialog: { model: 'ready', messages: [] } }));
  const commands = ['授权打扰预算 012345abcdef', '撤销打扰预算', '授\u200b权　打\ufe0f扰预\u2060算 01\u200d2345abcdef', '撤 销—打\u2060扰预算', '01234\u200b5abcdef'];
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

if (process.env.WHALE_TEST_REACT_DIR) test('quota panel: 320px keyboard pause, expired counts and deliberate removal', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending;
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.evaluate(() => { window.reply.value.taskReady = true; });
  await button('刷新').click();
  await button('系统设置').click();
  const area = page.getByRole('region', { name: '每日打扰预算', exact: true });
  const review = area.locator('.wh-quota-review');
  const fits = async () => {
    assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  };
  await area.waitFor();
  await fits();
  assert.equal(requests.length, 0);
  await button('连接每日打扰预算').press('Enter');
  await visible('授权打扰预算 012345abcdef');
  next = ready(null);
  await button('检查预算授权').press('Enter');
  await area.locator('.wh-quota-usage').waitFor();
  assert.match(await area.innerText(), /已送\s+4\s+待确认\s+2/);
  await fits();
  await button('设置上限').press('Enter');
  const input = area.getByLabel('每日上限', { exact: true });
  assert.ok(await input.evaluate(el => el === document.activeElement));
  await input.fill('0');
  await button('核对预算').press('Enter');
  assert.match(await review.innerText(), /暂停三类主动推送/);
  assert.ok(await review.evaluate(el => document.activeElement === el));
  await fits();
  assert.equal(requests.length, 2);
  next = ready(0, { revision: '7'.repeat(32), outcome: 'saved' });
  await button('确认保存').press('Enter');
  await visible('已保存每日打扰预算。');
  await button('修改上限').press('Enter');
  assert.equal(await input.inputValue(), '0');
  await page.keyboard.press('Escape');
  await button('取消上限').press('Enter');
  assert.match(await review.innerText(), /原有静默和其他限制仍然有效/);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  await button('重新读取预算').waitFor();
  assert.equal(await review.count(), 0);
  assert.doesNotMatch(await area.textContent(), /2025-05-02|每日 0 次|012345abcdef/);
  assert.equal(requests.length, 3);
  next = ready(0, { revision: '8'.repeat(32) });
  await button('重新读取预算').press('Enter');
  await button('取消上限').press('Enter');
  next = ready(null, { revision: '9'.repeat(32), outcome: 'deleted' });
  await button('确认取消上限').press('Enter');
  await visible('已取消每日上限，原有限制仍然有效。');
  await fits();
  assert.deepEqual(requests.map(v => v.request.op), ['quotaConnect', 'quotaRead', 'quotaSave', 'quotaRead', 'quotaSave']);
  assert.ok(requests.every(v => v.view === requests[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
