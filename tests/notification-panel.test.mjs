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

const at = Date.UTC(2025, 9, 29, 16);
const until = at + 900000;
const id = 'c_0123456789abcdef';
const revision = '3'.repeat(64);
const reply = value => ({ ok: true, value });
const snapshot = (changes = {}) => reply({ state: 'snapshot', taskAccess: true, appAccess: true, writable: true,
  at, remainingMs: 30000, delegations: { enabled: true }, ...changes });
const pending = reply({ state: 'pending', readOnly: false, remainingMs: 120000, until: at + 120000, code: '012345abcdef' });
const subscription = { time: '08:30', endDate: '2025-11-02' };
const digest = (status = 'active') => ({ id, status, revision, cadence: 'today_digest',
  goal: '每日待办总数', digest: subscription, actions: status === 'active' ? ['pause', 'cancel'] : ['resume', 'cancel'] });
const ready = data => reply({ state: 'ready', until, readOnly: false, remainingMs: 30000, ...data });
const list = (item, changes = {}) => ready({ page: 0, total: item ? 1 : 0, items: item ? [item] : [], ...changes });
const rule = { enabled: true, start: '23:30', end: '08:30', active: true, allDay: false };
const policy = { at, until: at + 15000, commitments: rule, life: { ...rule, start: '10:00', end: '13:00', active: false } };
const today = (settings, changes = {}) => ready({
  today: { date: '2025-10-30', total: 0, more: 0, items: [] },
  todayDigest: { state: 'subscribed', id, status: 'active', ...subscription },
  ...(settings ? { notificationPolicy: settings } : {}), ...changes,
});
const ops = ui => ui.requests.filter(r => r.method === 'tasks').map(r => r.body.request);
const taskRequests = target => target.filter(r => r.method === 'tasks');
const nonImageRequests = target => target.filter(r => r.method !== 'consoleImage');
const assertMountImages = target => {
  const images = target.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const text = node => node.walk().filter(el => el.tag !== 'style').map(el => el.textContent).join(' ');
const rules = ui => ui.root.querySelector('.wh-notification-policy');
const summary = ui => ui.root.querySelector('.wh-today-digest');
async function enter(t, data = snapshot()) {
  const ui = mounted(t);
  await ui.answer(data);
  ui.press('系统设置');
  assert.deepEqual(ops(ui), []);
  assert.equal(rules(ui), undefined);
  return ui;
}
async function connected(t) {
  const ui = await enter(t);
  ui.press('管理每日待办订阅');
  ui.press('连接我的委托');
  await ui.answer(list(digest()));
  return ui;
}
async function settings(t, data = today(policy)) {
  const ui = await connected(t);
  ui.press('通知设置');
  await ui.answer(data);
  return ui;
}

test('notification panel: settings links do not request data, authorize applications, or bypass QQ consent', async t => {
  const ui = await enter(t);
  assert.match(text(ui.root.querySelector('.wh-notifications')), /暂停每日待办只影响这份订阅.*已授权对话中问“静默时段”/);
  ui.press('管理应用通知');
  assert.ok(ui.find('连接应用台'));
  ui.press('系统设置');
  ui.press('管理每日待办订阅');
  assertMountImages(ui.requests);
  assert.equal(nonImageRequests(ui.requests).length, 1);
  assert.equal(ui.find('通知设置'), undefined);
  ui.press('连接我的委托');
  await ui.answer(pending);
  assert.ok(ui.find('授权任务台 012345abcdef'));
  assert.doesNotMatch(text(ui.root), /23:30|10:00|08:30/);
  ui.press('我已授权，查看委托');
  await ui.answer(list(digest(), { notificationPolicy: policy }));
  assert.deepEqual(ops(ui), [{ op: 'connect' }, { op: 'list', page: 0 }]);
  assert.equal(rules(ui), undefined);
  assert.doesNotMatch(text(ui.root), /23:30|10:00/);
  ui.press('今日待办');
  await ui.answer(today(policy));
  assert.equal(summary(ui).open, true);
  assert.equal(rules(ui).open, true);
  assert.match(text(rules(ui)), /桥接本机时间.*委托提醒.*23:30–08:30.*静默中.*顺延.*生活管家通知.*10:00–13:00.*当前不在静默时段.*跳过或延后/);
  assert.deepEqual(ops(ui).at(-1), { op: 'today' });
  assert.equal(ops(ui).length, 3);
  assert.equal(new Set(taskRequests(ui.requests).map(r => r.body.view)).size, 1);
});

test('notification panel: subscription pause and resume use only locate and one versioned confirmation apiece', async t => {
  const ui = await settings(t);
  assert.deepEqual(ops(ui), [{ op: 'connect' }, { op: 'today' }]);
  ui.press('查看订阅详情');
  assert.equal(rules(ui), undefined);
  await ui.answer(list(digest()));
  assert.deepEqual(ops(ui).at(-1), { op: 'locate', id });
  assert.equal(ui.find('改期'), undefined);
  assert.equal(ui.find('确认完成'), undefined);
  ui.press('暂停');
  assert.ok(ui.find('暂停期间不发待办摘要，截止日期保持不变。'));
  const save = ui.find('确认暂停');
  ui.press('返回');
  save.onclick();
  assert.equal(ops(ui).length, 3);
  ui.press('暂停');
  const submit = ui.find('确认暂停');
  submit.onclick();
  submit.onclick();
  assert.deepEqual(ops(ui).at(-1), { op: 'pause', page: 0, id, revision });
  const newer = '7'.repeat(64);
  await ui.answer(list({ ...digest('paused'), revision: newer }, { result: 'saved' }));
  ui.press('恢复');
  assert.ok(ui.find('从原期限内下一个计划时间恢复，不补发错过的摘要。'));
  assert.equal(ui.root.querySelector('input')?.type === 'datetime-local', false);
  ui.press('确认恢复');
  assert.deepEqual(ops(ui).at(-1), { op: 'resume', page: 0, id, revision: newer });
  await ui.answer(list(digest(), { result: 'saved' }));
  assert.deepEqual(ops(ui).map(r => r.op), ['connect', 'today', 'locate', 'pause', 'resume']);
});

test('notification panel: known, unknown, disabled, all-day and legacy rules keep their distinct meanings', async t => {
  const ui = await settings(t, today({ ...policy, commitments: null, life: { enabled: false } }));
  assert.match(text(rules(ui)), /委托提醒 暂未核实.*生活管家通知 未开启静默/);
  ui.press('刷新待办');
  await ui.answer(today({ ...policy, commitments: { ...rule, end: rule.start, allDay: true }, life: null }));
  assert.match(text(rules(ui)), /全天静默.*生活管家通知 暂未核实/);
  assert.doesNotMatch(text(rules(ui)), /恢复|23:30–23:30/);
  ui.press('刷新待办');
  await ui.answer(today());
  assert.equal(rules(ui), undefined);
  assert.ok(ui.find('查看订阅详情'));
  assert.equal(summary(ui).open, true);
  ui.press('全部委托');
  await ui.answer(list());
  ui.press('通知设置');
  await ui.answer(today(policy, { todayDigest: { state: 'available' } }));
  assert.ok(ui.find('订阅待办 08:30 共 5 天'));
  assert.equal(ui.find('查看订阅详情'), undefined);
  const regular = mounted(t);
  await regular.answer(snapshot());
  regular.press('任务中心');
  regular.press('连接我的委托');
  await regular.answer(list());
  regular.press('今日待办');
  await regular.answer(today(policy));
  assert.equal(summary(regular).open, false);
  assert.equal(rules(regular).open, false);
});

test('notification panel: malformed rules never reveal fields, and read-only history cannot show a notification policy', async t => {
  for (const delta of [
    { extra: 'unsafe' }, { at: 0 }, { until: at }, { until: at + 30001 },
    { life: { enabled: false, start: 'unsafe' } }, { life: { ...rule, active: 1 } }, { life: [] },
    { commitments: { ...rule, start: '24:00' } }, { commitments: { ...rule, allDay: true } },
    { life: { ...rule, end: rule.start, active: false, allDay: true } }, { life: { ...rule, end: '8:00' } },
  ]) {
    const ui = await settings(t, today({ ...policy, ...delta }));
    assert.equal(rules(ui), undefined);
    assert.doesNotMatch(text(ui.root), /unsafe|23:30|10:00/);
    assert.ok(ui.find('查看订阅详情'));
  }
  const history = await enter(t, snapshot({ historyAccess: true, appAccess: false, delegations: { enabled: false } }));
  assert.equal(history.find('管理每日待办订阅'), undefined);
  assert.equal(history.find('管理应用通知'), undefined);
  history.press('任务中心');
  history.press('连接我的委托');
  await history.answer(list(null, { readOnly: true }));
  assert.equal(history.find('通知设置'), undefined);
  history.press('今日待办');
  await history.answer(today(policy, { readOnly: true }));
  assert.equal(rules(history), undefined);
  assert.doesNotMatch(text(history.root), /23:30|10:00/);
  const blocked = await enter(t, snapshot({ taskAccess: false }));
  assert.equal(blocked.find('管理每日待办订阅'), undefined);
  assert.ok(blocked.find('管理应用通知'));
});

test('notification panel: shorter policy TTL includes transit, resume and clock rollback without shortening task authorization', async t => {
  for (const event of ['focus', 'pageshow', 'visibilitychange', 'timer', 'rollback', 'late']) {
    const ui = await connected(t);
    ui.press('通知设置');
    ui.advance(0, event === 'late' ? 1000 : 100);
    await ui.answer(today({ ...policy, until: at + 1000 }));
    if (event !== 'late') {
      ui.advance(0, 899);
      const previous = rules(ui);
      assert.ok(previous);
      if (event === 'timer') ui.advance(1);
      else {
        ui.event('focus');
        assert.ok(rules(ui));
        ui.advance(0, event === 'rollback' ? -1 : 1);
        ui.event(event === 'rollback' ? 'pageshow' : event);
      }
      assert.doesNotMatch(text(previous), /23:30|10:00/);
    }
    assert.equal(rules(ui), undefined);
    assert.ok(ui.find('查看订阅详情'));
    assert.equal(ops(ui).length, 2);
    ui.press('查看订阅详情');
    assert.deepEqual(ops(ui).at(-1), { op: 'locate', id });
  }
});

test('notification panel: losing the grant, hiding, switching pages and stale responses clear both private rules', async t => {
  for (const mode of ['hidden', 'disconnected', 'navigate', 'revoke', 'dispose', 'delayed']) {
    const ui = await settings(t);
    const previous = rules(ui);
    if (mode === 'hidden') ui.event('visibilitychange', true);
    if (mode === 'navigate') ui.press('系统设置');
    if (mode === 'disconnected') { ui.press('断开授权'); await ui.answer(reply({ state: 'closed' })); }
    if (mode === 'revoke') { ui.press('刷新待办'); await ui.answer(today(policy, { until: until - 1 })); }
    if (mode === 'dispose') ui.dispose();
    if (mode === 'delayed') {
      ui.press('刷新待办');
      ui.press('系统设置');
      await ui.answer(today(policy));
    }
    assert.equal(rules(ui), undefined);
    assert.doesNotMatch(text(previous), /23:30|10:00/);
    assert.doesNotMatch(text(ui.root), /23:30|10:00|08:30/);
    assert.ok(ops(ui).every(r => ['connect', 'today', 'disconnect'].includes(r.op)));
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('notification panel: 320px private rules, independent expiry and deliberate keyboard pause and resume', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending;
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 810 });
  const fits = async () => assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('系统设置').click();
  await page.locator('.wh-notifications').waitFor();
  await fits();
  await button('管理应用通知').press('Enter');
  await button('连接应用台').waitFor();
  await button('系统设置').click();
  await button('管理每日待办订阅').press('Enter');
  assert.deepEqual(requests, []);
  await button('连接我的委托').click();
  await visible('授权任务台 012345abcdef');
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /23:30|10:00/);
  next = list(digest());
  await button('我已授权，查看委托').click();
  await button('通知设置').waitFor();
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list']);
  await page.evaluate(() => {
    const now = Date.now();
    Date.now = () => now;
    window.expireRules = () => { Date.now = () => now + 15000; window.dispatchEvent(new Event('pageshow')); };
  });
  next = today(policy);
  await button('通知设置').press('Enter');
  const rulesPanel = page.locator('.wh-notification-policy[open]');
  await rulesPanel.waitFor();
  assert.equal(await rulesPanel.locator('.wh-notification-rule').count(), 2);
  await page.locator('.wh-today-digest[open]').waitFor();
  assert.match(await rulesPanel.innerText(), /23:30–08:30/);
  await fits();
  await page.evaluate(() => window.expireRules());
  assert.equal(await rulesPanel.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /23:30|10:00/);
  assert.equal(requests.length, 3);
  next = list(digest());
  await button('查看订阅详情').press('Enter');
  await button('暂停').press('Enter');
  await visible('暂停期间不发待办摘要，截止日期保持不变。');
  assert.equal(requests.length, 4);
  next = list(digest('paused'), { result: 'saved' });
  await button('确认暂停').press('Enter');
  await button('恢复').press('Enter');
  await visible('从原期限内下一个计划时间恢复，不补发错过的摘要。');
  assert.equal(requests.length, 5);
  next = list(digest(), { result: 'saved' });
  await button('确认恢复').press('Enter');
  await button('暂停').waitFor();
  await fits();
  assert.deepEqual(requests.map(r => r.request.op), ['connect', 'list', 'today', 'locate', 'pause', 'resume']);
  assert.ok(requests.every(r => r.view === requests[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
