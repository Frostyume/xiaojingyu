import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
// Exercise the registered component's effect in Node. No RPC resolves on its own.
function mounted(t, generation) {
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
    connection: { generation, rpc: { call: (channel, method, data, signal) => new Promise(resolve => {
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

const oldSession = 'a'.repeat(32);
const newSession = '0'.repeat(32);
const snapshot = (bridgeSession = oldSession) => ({ ok: true, value: {
  state: 'snapshot', at: Date.now(), remainingMs: 30000, taskAccess: true, appAccess: true, writable: true,
  delegations: { enabled: true }, ...(bridgeSession === null ? {} : { bridgeSession }),
} });
const receipt = { ok: true, value: { state: 'pending', code: '012345abcdef', until: Date.now() + 90000, remainingMs: 90000 } };
const dialog = { ok: true, value: { state: 'ready', until: Date.now() + 60000, remainingMs: 12000,
  dialog: { model: 'ready', messages: [{ role: 'assistant', text: '私有对话内容', cards: [] }] } } };
const notice = '桥接连接已变化，本页旧连接和私有内容已清除。';
const rpcRequests = list => list.filter(r => r.method !== 'consoleImage');
const assertMountImages = list => {
  const images = list.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const privateOps = ui => ui.requests.filter(r => r.method === 'tasks').map(r => r.body.request.op);
const settle = async (request, reply) => { request.resolve(reply); await new Promise(done => setImmediate(done)); };
async function chatting(t, marker = oldSession) {
  const ui = mounted(t);
  await ui.answer(snapshot(marker));
  ui.press('连接对话');
  await ui.answer(dialog);
  return ui;
}

function summary(bridge, reminders = 17, history = false) {
  const next = snapshot(bridge);
  const day = { events: 2, reminders, overlaps: 1 };
  next.value.delegations = { enabled: !history, active: 0, awaiting: 0, paused: reminders, blocked: 0,
    completedToday: 0, agenda: { at: next.value.at, today: day, tomorrow: day } };
  if (history) next.value.historyAccess = true;
  return next;
}

test('restart panel: unauthorised summaries disappear immediately on offline, including legacy sessions', async t => {
  for (const [route, old] of [['今日概览', '17'], ['我的日程', '日历 2 项 · 提醒 17 项'],
    ['任务中心', '17'], ['系统设置', '可写']]) {
    const ui = mounted(t);
    await ui.answer(summary(route === '任务中心' ? null : oldSession, 17, route === '任务中心'));
    ui.press(route);
    assert.ok(ui.find(old), route);
    const late = rpcRequests(ui.requests)[1];
    ui.event('offline');
    assert.ok(!ui.find(old), route);
    assert.ok(ui.find('重新连接工作空间'), route);
    if (late) {
      assert.equal(late.signal.aborted, true);
      await settle(late, summary(oldSession));
    }
    ui.event('focus');
    ui.advance(6000);
    assert.ok(!ui.find(old), route);
    assert.equal(rpcRequests(ui.requests).length, late ? 2 : 1);
    ui.press('重新连接工作空间');
    await ui.answer(summary(newSession, 23, route === '任务中心'));
    assert.ok(ui.find(route === '我的日程' ? '日历 2 项 · 提醒 23 项' : route === '系统设置' ? '可写' : '23'), route);
    assertMountImages(ui.requests);
    assert.ok(rpcRequests(ui.requests).every(r => r.method === 'snapshot'));
  }
});

test('restart panel: connection replacement aborts initial and explicit summary reads before they can restore old counts', async t => {
  for (const mode of ['initial', 'refresh', 'visible']) {
    let id = 1, notify;
    const ui = mounted(t, {
      getSnapshot: () => id === undefined ? undefined : { id },
      subscribe(fn) { notify = fn; return () => { notify = undefined; }; },
    });
    if (mode !== 'initial') await ui.answer(summary(oldSession, 17, true));
    ui.press('任务中心');
    if (mode === 'refresh') ui.press('刷新');
    if (mode === 'visible') assert.ok(ui.find('17'));
    const last = rpcRequests(ui.requests).at(-1);
    id = mode === 'refresh' ? undefined : 2;
    notify();
    assert.ok(ui.find('重新连接工作空间'));
    if (mode !== 'visible') {
      assert.ok(last.signal.aborted);
      await settle(last, summary(oldSession, 17, true));
    }
    assert.ok(!ui.find('17') && !ui.find('连接我的委托'));
    id = 3;
    notify();
    assert.equal(rpcRequests(ui.requests).at(-1), last);
    ui.press('重新连接工作空间');
    await ui.answer(summary(newSession, 23, true));
    assert.ok(ui.find('23') && !ui.find('17'));
    assert.deepEqual(privateOps(ui), []);
  }
});

test('restart panel: an explicit offline or stale host response supersedes a still-timely summary', async t => {
  for (const state of ['offline', 'invalid', 'stale', 'unconfigured']) {
    const ui = mounted(t);
    await ui.answer(summary(oldSession));
    ui.press('我的日程');
    ui.press('刷新');
    const reads = ui.requests.length;
    await ui.answer({ ok: true, value: { state } });
    assert.ok(ui.find('重新连接工作空间'));
    assert.ok(!ui.find('日历 2 项 · 提醒 17 项'));
    ui.advance(6000);
    assert.equal(ui.requests.length, reads);
    assert.deepEqual(privateOps(ui), []);
  }
});

test('restart panel: QQ ingress can go offline independently of the DSH interface and pairing grant', async t => {
  const ingress = (qq, receive, remainingMs = 30000) => {
    const result = snapshot();
    Object.assign(result.value, { qq, dsh: true, receive, remainingMs });
    return result;
  };
  for (const route of ['今日概览', '系统设置']) {
    const ui = mounted(t);
    await ui.answer(ingress(false, 'ok'));
    ui.press(route);
    const values = ui.root.walk().filter(n => n.className === 'wh-card').map(n => n.children.map(c => c.textContent));
    assert.ok(values.some(([title, state]) => title === 'QQ 接收' && state === '离线'));
    assert.ok(values.some(([title, state]) => title === 'DSH 接口' && state === '已就绪'));
    assert.ok(!ui.find('QQ 至 DSH'));
    assert.deepEqual(privateOps(ui), []);
  }
  const ui = mounted(t);
  const warning = () => ui.root.querySelector('.wh-qq-warning');
  await ui.answer(ingress(true, 'disconnected'));
  ui.press('连接对话');
  await ui.answer(receipt);
  assert.match(warning().textContent, /QQ 接收已断开/);
  assert.ok(ui.find('授权对话 ' + receipt.value.code));
  ui.press('检查授权');
  await ui.answer(dialog);
  const field = ui.root.querySelector('textarea');
  field.value = '草稿未发送';
  ui.advance(5000);
  assert.equal(ui.requests.at(-1).method, 'snapshot');
  await ui.answer(ingress(true, 'ok'));
  assert.ok(warning().hidden);
  assert.equal(warning().textContent, '');
  ui.press('刷新');
  await ui.answer(ingress(true, 'degraded', 1300));
  assert.match(warning().textContent, /QQ 接收降级/);
  assert.ok(ui.find('已核对桥接连接，授权时限不变。'));
  ui.advance(1300);
  assert.ok(warning().hidden);
  assert.equal(warning().textContent, '');
  assert.equal(ui.root.querySelector('textarea'), field);
  assert.equal(field.value, '草稿未发送');
  assert.ok(ui.find('私有对话内容'));
  assert.deepEqual(privateOps(ui), ['dialogConnect', 'dialogRead']);
  ui.advance(5700);
  assert.equal(field.value, '');
  assert.ok(!ui.find('私有对话内容'));
});

test('restart panel: checks are single-flight snapshots, preserve input and never renew a private deadline', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.advance(5000);
  ui.event('focus');
  assert.equal(rpcRequests(ui.requests).length, 1);
  ui.press('连接对话');
  await ui.answer(dialog);
  const field = ui.root.querySelector('textarea');
  field.value = '未发送的输入';
  ui.advance(4999);
  assert.equal(rpcRequests(ui.requests).length, 2);
  ui.advance(1);
  ui.event('focus');
  ui.event('pageshow');
  assert.equal(rpcRequests(ui.requests).length, 3);
  assert.equal(ui.requests.at(-1).method, 'snapshot');
  assert.deepEqual(ui.requests.at(-1).body, {});
  await ui.answer(snapshot());
  ui.press('刷新');
  await ui.answer(snapshot());
  assert.ok(ui.find('已核对桥接连接，授权时限不变。'));
  assert.equal(ui.root.querySelector('textarea'), field);
  assert.equal(field.value, '未发送的输入');
  ui.advance(5000);
  await ui.answer(snapshot());
  ui.advance(2000);
  assert.equal(ui.root.querySelector('textarea'), undefined);
  assert.equal(field.value, '');
  assert.equal(ui.find('私有对话内容'), undefined);
  assert.deepEqual(privateOps(ui), ['dialogConnect']);
  assert.doesNotMatch(JSON.stringify(ui.requests), /未发送的输入|私有对话内容/);
});

test('restart panel: the first connection is bound to the observed session and never retries against a replacement', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  const first = ui.requests.at(-1);
  assert.deepEqual(first.body, { view: first.body.view, request: { op: 'dialogConnect' }, bridgeSession: oldSession });
  await ui.answer({ ok: false, error: { code: 'bridge-changed' } });
  assert.ok(first.signal.aborted);
  assert.ok(ui.find(notice));
  assert.equal(ui.root.querySelector('code'), undefined);
  ui.advance(30000);
  assert.equal(rpcRequests(ui.requests).length, 2);
  ui.press('重新连接工作空间');
  await ui.answer(snapshot(newSession));
  assert.deepEqual(privateOps(ui), ['dialogConnect']);
  ui.press('连接对话');
  const next = ui.requests.at(-1);
  assert.equal(next.body.bridgeSession, newSession);
  assert.notEqual(next.body.view, first.body.view);
  await ui.answer(receipt);
  assert.ok(ui.find('授权对话 012345abcdef'));
  ui.press('检查授权');
  const late = ui.requests.at(-1);
  ui.press('任务中心');
  assert.ok(late.signal.aborted);
  await settle(late, { ok: false, error: { code: 'bridge-changed' } });
  assert.equal(ui.find(notice), undefined);
  assert.ok(ui.find('连接我的委托'));
});

test('restart panel: explicit refresh clears all six identities across routes, including a stale approval button', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  const routes = [
    ['与我对话', '连接对话', '重新读取对话'], ['邮件中心', '连接邮件', '重新读取邮件'],
    ['任务中心', '连接我的委托', '重新读取委托'], ['应用中心', '连接应用台', '重新读取应用'],
    ['记忆管理', '连接阅读清单', '重新读取清单'], ['与我对话', '申请单次审批', '重新读取审批'],
  ];
  const enter = async marker => {
    const views = [];
    for (const [route, connect, read] of routes) {
      ui.press(route);
      if (connect === '申请单次审批') {
        ui.press('返回桌面对话');
        ui.press('每日审批');
      }
      assert.equal(ui.find(read), undefined);
      ui.press(connect);
      assert.equal(ui.requests.at(-1).body.bridgeSession, marker);
      views.push(ui.requests.at(-1).body.view);
      await ui.answer(receipt);
      assert.match(ui.root.querySelector('code').textContent, /012345abcdef/);
    }
    assert.equal(new Set(views).size, routes.length);
    return views;
  };
  const first = await enter(oldSession);
  const stale = ui.find('检查审批授权');
  ui.press('刷新');
  assert.equal(ui.requests.at(-1).method, 'snapshot');
  await ui.answer(snapshot(newSession));
  assert.ok(ui.find(notice));
  assert.equal(ui.root.querySelector('code'), undefined);
  assert.ok(ui.root.querySelector('.wh-reconnect'));
  ui.press('重新连接工作空间');
  await ui.answer(snapshot(newSession));
  assert.equal(ui.find(notice), undefined);
  assert.equal(privateOps(ui).length, 6);
  const second = await enter(newSession);
  stale.onclick();
  assert.equal(privateOps(ui).length, 12);
  assert.equal(new Set(first.concat(second)).size, 12);
});

test('restart panel: a lost channel aborts the original call, and a late receipt cannot restore its state', async t => {
  const ui = await chatting(t);
  ui.root.querySelector('textarea').value = '未决操作';
  ui.root.querySelector('form').onsubmit({ preventDefault() {} });
  const original = ui.requests.at(-1);
  assert.equal(original.body.request.op, 'dialogSend');
  ui.advance(5000);
  await ui.answer(snapshot(null));
  assert.ok(original.signal.aborted);
  assert.ok(ui.find(notice));
  assert.ok(ui.find('断线不等于撤销授权。如果刚提交过操作，请先在 QQ 主人私聊或对应列表核对结果，避免重复操作。'));
  await settle(original, dialog);
  ui.advance(120000);
  assert.deepEqual(privateOps(ui), ['dialogConnect', 'dialogSend']);
  assert.equal(ui.find('私有对话内容'), undefined);
  assert.equal(ui.root.querySelector('textarea'), undefined);
  assert.equal(rpcRequests(ui.requests).length, 4);
});

test('restart panel: activity remains navigable when the first reconnect has no task access', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('任务中心');
  ui.press('连接我的委托');
  const original = ui.requests.at(-1).body;
  await ui.answer(receipt);
  ui.press('我已授权，查看委托');
  const grant = { state: 'ready', readOnly: false, until: Date.now() + 900000, remainingMs: 30000 };
  await ui.answer({ ok: true, value: { ...grant, items: [], page: 0, total: 0 } });
  ui.press('活动记录');
  ui.press('读取委托动态');
  const event = { id: 'c_' + '1'.repeat(16), time: '2026-12-15 08:30', kind: 'created', goal: '原授权的委托记录' };
  await ui.answer({ ok: true, value: { ...grant, events: [event] } });
  assert.ok(ui.find(event.goal));
  const stale = ui.find('刷新动态');
  ui.event('offline');
  assert.ok(ui.find(notice));
  assert.ok(!ui.find(event.goal));
  ui.press('重新连接工作空间');
  const booting = snapshot(null);
  delete booting.value.taskAccess;
  delete booting.value.appAccess;
  await ui.answer(booting);
  assert.ok(ui.find('前往任务中心'));
  assert.ok(ui.find('重新连接工作空间'));
  assert.ok(!ui.find(event.goal) && !ui.find('读取委托动态'));
  stale.onclick();
  const reconnect = ui.find('重新连接工作空间');
  reconnect.onclick();
  reconnect.onclick();
  assert.deepEqual(ui.requests.slice(-2).map(r => r.method), ['snapshot', 'snapshot']);
  await ui.answer(snapshot(newSession));
  assert.ok(!ui.find('读取委托动态') && !ui.find('重新连接工作空间'));
  stale.onclick();
  ui.press('前往任务中心');
  assert.ok(!ui.find('重新读取委托'));
  assert.deepEqual(privateOps(ui), ['connect', 'list', 'activity']);
  ui.press('连接我的委托');
  const next = ui.requests.at(-1).body;
  assert.notEqual(next.view, original.view);
  assert.equal(next.bridgeSession, newSession);
  assert.deepEqual(next.request, { op: 'connect' });
});

test('restart panel: an idle memory page drops stale controls and retries only the workspace check', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('记忆管理');
  const first = ui.find('连接私人记忆');
  ui.event('offline');
  assert.ok(ui.find(notice));
  first.onclick();
  assert.equal(rpcRequests(ui.requests).length, 1);
  const reconnect = ui.find('重新连接工作空间');
  reconnect.onclick();
  reconnect.onclick();
  assert.equal(rpcRequests(ui.requests).length, 2);
  const starting = snapshot(null);
  Object.assign(starting.value, { taskAccess: false, appAccess: false });
  await ui.answer(starting);
  assert.equal(ui.find('连接私人记忆'), undefined);
  assert.ok(ui.find('重新连接工作空间'));
  reconnect.onclick();
  assert.equal(rpcRequests(ui.requests).length, 2);
  ui.press('重新连接工作空间');
  await ui.answer(snapshot(newSession));
  assert.deepEqual(rpcRequests(ui.requests).map(r => r.method), ['snapshot', 'snapshot', 'snapshot']);
  ui.press('连接私人记忆');
  const before = ui.requests.at(-1);
  assert.equal(before.body.bridgeSession, newSession);
  await ui.answer(receipt);
  const check = ui.find('检查记忆授权');
  ui.event('offline');
  assert.equal(ui.root.querySelector('code'), undefined);
  ui.press('重新连接工作空间');
  await ui.answer(snapshot(oldSession));
  check.onclick();
  assert.deepEqual(privateOps(ui), ['memoryConnect']);
  assert.equal(ui.find('重新读取记忆'), undefined);
  ui.press('连接私人记忆');
  assert.equal(ui.requests.at(-1).body.bridgeSession, oldSession);
  assert.notEqual(ui.requests.at(-1).body.view, before.body.view);
});

test('restart panel: a live owner refusal invalidates sibling cards but a single denied grant does not', async t => {
  for (const code of ['denied', 'forbidden']) {
    const ui = mounted(t);
    await ui.answer(snapshot());
    ui.press('记忆管理');
    ui.press('连接私人记忆');
    await ui.answer(receipt);
    const old = ui.find('检查记忆授权');
    assert.ok(old);
    ui.press('连接对话偏好');
    await ui.answer({ ok: false, error: { code } });
    if (code === 'denied') {
      assert.ok(ui.find('检查记忆授权'));
      assert.ok(!ui.find(notice));
      continue;
    }
    assert.ok(ui.find(notice));
    assert.ok(!ui.root.querySelector('code') && !ui.find('检查记忆授权'));
    old.onclick();
    ui.press('重新连接工作空间');
    await ui.answer(snapshot());
    assert.ok(ui.find('连接私人记忆') && !ui.find('重新读取记忆'));
    assert.deepEqual(privateOps(ui), ['memoryConnect', 'preferenceConnect']);
  }
});

test('restart panel: a late refusal from a timed-out or disconnected operation cannot clear a new grant', async t => {
  for (const timeout of [false, true]) {
    const ui = mounted(t);
    await ui.answer(snapshot());
    ui.press('记忆管理');
    ui.press('连接对话偏好');
    const stale = ui.requests.at(-1);
    if (timeout) {
      ui.event('blur');
      ui.advance(11000);
    } else {
      ui.event('offline');
      ui.press('重新连接工作空间');
      await ui.answer(snapshot());
    }
    assert.ok(stale.signal.aborted);
    ui.press('连接私人记忆');
    await ui.answer(receipt);
    await settle(stale, { ok: false, error: { code: 'forbidden' } });
    assert.ok(ui.find('检查记忆授权') && !ui.find(notice));
    assert.deepEqual(privateOps(ui), ['preferenceConnect', 'memoryConnect']);
  }
});

test('restart panel: a backwards clock never extends a pairing code or private dialog display', async t => {
  for (const frame of [receipt, dialog]) {
    const ui = mounted(t);
    await ui.answer(snapshot(null));
    ui.press('连接对话');
    await ui.answer({ ok: true, value: { ...frame.value, remainingMs: 8000 } });
    const sensitive = frame === receipt ? '授权对话 012345abcdef' : '私有对话内容';
    assert.ok(ui.find(sensitive));
    ui.advance(8000, -1000);
    assert.ok(!ui.find(sensitive) && !ui.root.querySelector('textarea'));
    assert.ok(ui.find('重新读取对话'));
    assert.deepEqual(privateOps(ui), ['dialogConnect']);
  }
  const ui = await chatting(t, null);
  ui.advance(1000, -60000);
  ui.event('focus');
  assert.ok(!ui.find('私有对话内容') && !ui.root.querySelector('textarea'));
  assert.deepEqual(privateOps(ui), ['dialogConnect']);
});

test('restart panel: a disconnected memory write cannot leak its late receipt or repeat on recovery', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('记忆管理');
  ui.press('连接私人记忆');
  await ui.answer(receipt);
  ui.press('检查记忆授权');
  const now = Date.now();
  const current = { state: 'ready', revision: 'd'.repeat(32), items: [], outcome: 'current', until: now + 60000, remainingMs: 30000 };
  await ui.answer({ ok: true, value: current });
  ui.press('新建记忆');
  const text = '尚未核对的记忆';
  ui.root.querySelector('textarea').value = text;
  ui.press('核对保存');
  const save = ui.find('确认保存');
  save.onclick();
  const write = ui.requests.at(-1);
  ui.event('offline');
  assert.ok(write.signal.aborted);
  assert.ok(ui.find(notice));
  ui.press('重新连接工作空间');
  await ui.answer(snapshot(newSession));
  save.onclick();
  const item = { id: 'b'.repeat(32), text, sensitivity: 'private', kind: 'fact',
    createdAt: now, updatedAt: now, expiresAt: now + 7 * 86400000 };
  await settle(write, { ok: true, value: { ...current, items: [item], outcome: 'saved', revision: 'e'.repeat(32) } });
  assert.equal(ui.find(text), undefined);
  assert.equal(ui.find('重新读取记忆'), undefined);
  assert.ok(ui.find('连接私人记忆'));
  assert.deepEqual(privateOps(ui), ['memoryConnect', 'memoryRead', 'memorySave']);
});

test('restart panel: on resume malformed, stale and disconnected checks clear immediately, timeouts abort and clear after bounded retries', async t => {
  for (const reply of [snapshot('malformed'), { ok: true, value: { state: 'offline' } },
    { ok: false, error: { code: 'forbidden' } }, null]) {
    const ui = await chatting(t);
    ui.event('blur');
    ui.advance(5100);
    assert.equal(rpcRequests(ui.requests).length, 2);
    ui.event('focus');
    assert.equal(rpcRequests(ui.requests).length, 3);
    if (reply) {
      await ui.answer(reply);
      assert.ok(ui.find(notice));
      assert.equal(ui.find('私有对话内容'), undefined);
      ui.advance(60000);
      assert.equal(rpcRequests(ui.requests).length, 3);
    } else {
      // Commit 19af62f: probeSession retries transient timeouts twice (300ms / 800ms backoff)
      // before bridgeChanged(), while aborting every timed-out attempt and ignoring late replies.
      ui.advance(5000);
      const first = ui.requests.at(-1);
      assert.equal(first.signal.aborted, true);
      await settle(first, snapshot());
      assert.equal(ui.find(notice), undefined);
      ui.advance(299);
      assert.equal(rpcRequests(ui.requests).length, 3);
      ui.advance(1);
      assert.equal(rpcRequests(ui.requests).length, 4);
      const second = ui.requests.at(-1);
      assert.equal(second.method, 'snapshot');
      assert.equal(second.signal.aborted, false);
      ui.advance(5000);
      assert.equal(second.signal.aborted, true);
      await settle(second, snapshot());
      assert.equal(ui.find('私有对话内容'), undefined);
      assert.equal(ui.find(notice), undefined);
      ui.advance(799);
      assert.equal(rpcRequests(ui.requests).length, 4);
      ui.advance(1);
      assert.equal(rpcRequests(ui.requests).length, 5);
      const third = ui.requests.at(-1);
      assert.equal(third.method, 'snapshot');
      assert.equal(third.signal.aborted, false);
      ui.advance(5000);
      assert.equal(third.signal.aborted, true);
      await settle(third, snapshot());
      assert.ok(ui.find(notice));
      assert.equal(ui.find('私有对话内容'), undefined);
      ui.advance(60000);
      assert.equal(rpcRequests(ui.requests).length, 5);
    }
  }
  const hidden = await chatting(t);
  hidden.event('visibilitychange', true);
  hidden.advance(6000);
  assert.equal(rpcRequests(hidden.requests).length, 2);
  hidden.event('visibilitychange', false);
  await hidden.answer(snapshot(newSession));
  assert.ok(hidden.find(notice));
});

test('restart panel: legacy hosts do not poll, idle checks end and departing views ignore late snapshots', async t => {
  const legacy = await chatting(t, null);
  assert.deepEqual(Object.keys(legacy.requests.at(-1).body).sort(), ['request', 'view']);
  legacy.advance(6000);
  legacy.event('focus');
  assert.equal(rpcRequests(legacy.requests).length, 2);
  assert.ok(legacy.find('私有对话内容'));
  const idle = mounted(t);
  await idle.answer(snapshot());
  idle.press('每日审批');
  idle.press('申请单次审批');
  await idle.answer(receipt);
  idle.press('收起审批');
  idle.advance(120000);
  idle.event('focus');
  assert.equal(rpcRequests(idle.requests).length, 2);
  for (const exit of ['dispose', '切回开发空间']) {
    const ui = await chatting(t);
    ui.advance(5000);
    const late = ui.requests.at(-1);
    if (exit === 'dispose') ui.dispose();
    else ui.press(exit);
    assert.ok(late.signal.aborted);
    await settle(late, snapshot(newSession));
    ui.event('focus');
    ui.advance(30000);
    assert.equal(rpcRequests(ui.requests).length, 3);
    assert.equal(ui.find('私有对话内容'), undefined);
    assert.equal(ui.find(notice), undefined);
  }
});

async function nativePanel(t) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  const requests = [];
  let reply;
  await page.setViewportSize({ width: 320, height: 740 });
  await page.exposeFunction('runTask', body => { requests.push(body); return reply; });
  await button('连接对话').waitFor();
  await page.evaluate(marker => { window.reply.value.bridgeSession = marker; }, oldSession);
  await button('刷新').click();
  await button('连接对话').waitFor();
  return { ...ui, requests, respond(data) { reply = data; } };
}

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: retry survives bridge startup without losing the independent desktop or renewing paired views', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client, null, 'personal');
  const tasks = [], desktop = [];
  const messages = [{ role: 'user', text: '独立桌面的问题' }, { role: 'assistant', text: '独立桌面的回答' }];
  let epoch = '7'.repeat(32);
  let result = { ok: false, error: { code: 'bridge-changed', message: 'bridge-changed', details: {} } };
  await page.exposeFunction('runTask', body => { tasks.push(body); return result; });
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return { ok: true, value: { state: 'ready', messages: epoch.startsWith('7') ? messages : [], turn: '', epoch } };
  });
  const host = response => page.evaluate(reply => { window.reply = reply; }, response);
  const offline = () => page.evaluate(() => window.dispatchEvent(new Event('offline')));
  const field = page.locator('.wh-desktop-form textarea:enabled');
  const checkDesktop = async draft => {
    await field.waitFor();
    assert.equal(await field.inputValue(), draft);
    for (const row of messages) await visible(row.text);
    assert.doesNotMatch(await page.locator('.wh-body').innerText(), /私有对话内容|配对草稿|012345abcdef/);
  };
  await page.setViewportSize({ width: 320, height: 740 });
  await button('打开个人空间').click();
  await checkDesktop('');
  await field.fill('独立桌面未发送');
  await button('记忆管理').click();
  // A bridge-only restart can happen without a browser offline event.
  await button('连接私人记忆').click();
  await visible(notice);
  const booting = snapshot(null);
  Object.assign(booting.value, { taskAccess: false, appAccess: false });
  await host(booting);
  await button('重新连接工作空间').click();
  await visible('私人记忆、对话偏好与阅读清单暂不可用，请核对主人委托和私聊权限。');
  await button('重新连接工作空间').waitFor();
  await button('与我对话').click();
  await checkDesktop('独立桌面未发送');
  assert.ok(await button('重新连接工作空间').isVisible());
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  await host(snapshot(oldSession));
  await button('重新连接工作空间').click();
  await button('连接对话').waitFor();
  await checkDesktop('独立桌面未发送');
  assert.deepEqual(tasks.map(r => r.request.op), ['memoryConnect']);
  await field.fill('');
  result = dialog;
  await button('连接对话').click();
  await page.locator('.wh-paired textarea').fill('配对草稿');
  await offline();
  await visible(notice);
  await host({ ok: true, value: { state: 'offline' } });
  await button('重新连接工作空间').click();
  await checkDesktop('');
  await field.fill('新写下的桌面草稿');
  await host(snapshot(newSession));
  await button('重新连接工作空间').click();
  await button('连接对话').waitFor();
  await checkDesktop('新写下的桌面草稿');
  assert.equal(await button('重新读取对话').count(), 0);
  assert.deepEqual(tasks.map(r => r.request.op), ['memoryConnect', 'dialogConnect']);
  await field.fill('');
  result = receipt;
  await button('连接对话').click();
  await visible('授权对话 012345abcdef');
  assert.notEqual(tasks[1].view, tasks[2].view);
  assert.deepEqual(tasks.slice(1).map(r => r.bridgeSession), [oldSession, newSession]);
  await offline();
  await visible(notice);
  await button('重新连接工作空间').click();
  await checkDesktop('');
  await field.fill('仅原身份可恢复的草稿');
  await button('记忆管理').click();
  await offline();
  await visible(notice);
  epoch = '8'.repeat(32);
  await button('重新连接工作空间').click();
  await button('连接私人记忆').waitFor();
  await button('与我对话').click();
  await field.waitFor();
  assert.equal(await field.inputValue(), '');
  assert.doesNotMatch(await page.locator('.wh-body').innerText(), /独立桌面|私有对话内容|配对草稿|012345abcdef/);
  assert.deepEqual(tasks.map(r => r.request.op), ['memoryConnect', 'dialogConnect', 'dialogConnect']);
  assert.ok(desktop.every(r => r.op === 'read' && r.view === desktop[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: calendar summary clears before a 320px explicit reconnect and refresh', async t => {
  const { page, button, visible, calls, errors, requests } = await nativePanel(t);
  const host = value => page.evaluate(frame => { window.reply = frame; }, value);
  await host(summary(oldSession));
  await button('刷新').click();
  await button('连接对话').waitFor();
  await button('我的日程').click();
  const panel = page.locator('.wh-body');
  const count = n => panel.getByText('日历 2 项 · 提醒 ' + n + ' 项', { exact: true });
  await count(17).first().waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await button('重新连接工作空间').waitFor();
  assert.equal(await count(17).count(), 0);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  await host(summary(newSession, 23));
  await button('重新连接工作空间').click();
  await count(23).first().waitFor();
  assert.equal(await count(17).count(), 0);
  await host({ ok: true, value: { state: 'offline' } });
  await button('刷新').click();
  await button('重新连接工作空间').waitFor();
  assert.equal(await count(23).count(), 0);
  assert.deepEqual(requests, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: activity at 320px survives a bridge with no task channel and opens a fresh grant', async t => {
  const { page, button, visible, calls, errors, requests, respond } = await nativePanel(t);
  const tap = name => button(name).evaluate(el => el.click());
  const host = value => page.evaluate(frame => { window.reply = frame; }, value);
  await host(snapshot());
  await button('刷新').click();
  await button('连接对话').waitFor();
  await tap('任务中心');
  respond(receipt);
  await tap('连接我的委托');
  await visible('授权任务台 012345abcdef');
  await tap('活动记录');
  await button('读取委托动态').waitFor();
  const booting = snapshot(null);
  Object.assign(booting.value, { taskAccess: false, appAccess: false });
  await host(booting);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await visible(notice);
  await tap('重新连接工作空间');
  await visible('暂时无法查看活动记录。请核对 QQ 桥接连接和任务中心权限。');
  assert.ok(await button('前往任务中心').isVisible());
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.doesNotMatch(await page.locator('.wh-body').innerText(), /012345abcdef|读取委托动态|断开授权/);
  await host(snapshot(newSession));
  await tap('重新连接工作空间');
  await visible('先在任务中心通过 QQ 主人私聊授权，再回到这里查看。');
  await tap('前往任务中心');
  await button('连接我的委托').waitFor();
  assert.deepEqual(requests.map(r => r.request.op), ['connect']);
  respond({ ok: true, value: { ...receipt.value, code: 'abcdef012345' } });
  await tap('连接我的委托');
  await visible('授权任务台 abcdef012345');
  assert.deepEqual(requests.map(r => r.bridgeSession), [oldSession, newSession]);
  assert.notEqual(requests[0].view, requests[1].view);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: 320px host refusal clears private memory and rollback blocks a pending send', async t => {
  const { page, button, visible, calls, errors, requests, respond } = await nativePanel(t);
  await button('记忆管理').click();
  respond(receipt);
  await button('连接私人记忆').click();
  const now = Date.now();
  const text = '仅此连接可见的私人记忆';
  respond({ ok: true, value: { state: 'ready', revision: 'd'.repeat(32), outcome: 'current',
    until: now + 60000, remainingMs: 30000, items: [{ id: 'b'.repeat(32), text, kind: 'fact', sensitivity: 'private',
      createdAt: now, updatedAt: now, expiresAt: now + 86400000 }] } });
  await button('检查记忆授权').click();
  await visible(text);
  respond({ ok: false, error: { code: 'forbidden' } });
  await button('连接对话偏好').click();
  await visible(notice);
  assert.ok(!(await page.locator('.wh-workspace').textContent()).includes(text));
  await button('重新连接工作空间').click();
  await button('连接私人记忆').waitFor();
  assert.equal(await button('重新读取记忆').count(), 0);
  await button('与我对话').click();
  respond(dialog);
  await button('连接对话').click();
  const field = page.getByLabel('给小鲸鱼的消息');
  await field.fill('不应发送的临时草稿');
  await page.evaluate(() => {
    const original = Date.now;
    Date.now = () => original() - 60000;
    try {
      document.querySelector('.wh-paired textarea').form.requestSubmit();
    } finally { Date.now = original; }
  });
  await button('重新读取对话').waitFor();
  assert.equal(await field.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /临时草稿|私有对话内容/);
  assert.deepEqual(requests.map(r => r.request.op), ['memoryConnect', 'memoryRead', 'preferenceConnect', 'dialogConnect']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: a QQ outage leaves the active dual scope, input and cursor in place at 320px', async t => {
  const { page, button, visible, calls, errors, requests, respond } = await nativePanel(t);
  const at = Date.now();
  const ready = sync => ({ ok: true, value: {
    state: 'ready', until: at + 800000, remainingMs: 800000,
    dialog: { revision: 'b'.repeat(32), model: 'ready', messages: [], ...(sync ? { sync } : {}) },
  } });
  respond(ready());
  await button('连接对话').click();
  await page.locator('.wh-dual-off summary').evaluate(el => el.click());
  respond(ready({ state: 'pending', code: 'b'.repeat(12), until: at + 90000, remainingMs: 90000 }));
  await button('申请双端对话').click();
  await button('检查双端授权').waitFor();
  respond(ready({ state: 'active', remaining: 7, until: at + 500000, remainingMs: 500000 }));
  await button('检查双端授权').click();
  await visible('双端对话 · 剩余 7 轮');
  const field = page.locator('.wh-paired textarea');
  await field.fill('我正在编辑，暂不发送。');
  await field.evaluate(el => {
    el.setSelectionRange(1, 4);
    window.qqEditor = el;
    window.qqFocus = document.activeElement;
  });
  const warning = page.locator('.wh-paired .wh-qq-warning');
  const probe = (qq, receive) => page.evaluate(({ qq, receive }) => {
    Object.assign(window.reply.value, { qq, receive, dsh: true, at: Date.now() });
    window.dispatchEvent(new Event('focus'));
  }, { qq, receive });
  await probe(false, 'ok');
  await warning.waitFor();
  assert.match(await warning.innerText(), /QQ 接收已断开/);
  assert.ok(await warning.evaluate(el => el.scrollWidth <= el.clientWidth));
  await visible('双端对话 · 剩余 7 轮');
  await probe(true, 'ok');
  await warning.waitFor({ state: 'hidden' });
  assert.equal(await warning.textContent(), '');
  assert.equal(await field.inputValue(), '我正在编辑，暂不发送。');
  assert.ok(await field.evaluate(el => el === window.qqEditor && document.activeElement === window.qqFocus &&
    el.selectionStart === 1 && el.selectionEnd === 4));
  assert.deepEqual(requests.map(r => r.request.op).filter(op => op !== 'dialogPulse'), ['dialogConnect', 'dialogSync', 'dialogRead']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: native chat preserves the draft only while the session matches', async t => {
  const { page, button, visible, calls, errors, requests, respond } = await nativePanel(t);
  respond(dialog);
  await button('连接对话').click();
  const field = page.getByLabel('给小鲸鱼的消息');
  await field.fill('临时草稿');
  await button('刷新').click();
  await page.locator('.wh-options > summary').click();
  await visible('已核对桥接连接，授权时限不变。');
  await page.locator('.wh-options > summary').click();
  assert.equal(await field.inputValue(), '临时草稿');
  await page.evaluate(marker => {
    window.reply.value.bridgeSession = marker;
    window.dispatchEvent(new Event('focus'));
  }, newSession);
  await visible(notice);
  assert.equal(await field.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /临时草稿|私有对话内容/);
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('重新连接工作空间').press('Enter');
  await button('连接对话').waitFor();
  assert.equal(await button('重新读取对话').count(), 0);
  assert.equal(requests.length, 1);
  respond(receipt);
  await button('连接对话').click();
  await visible('授权对话 012345abcdef');
  assert.notEqual(requests[0].view, requests[1].view);
  assert.deepEqual(requests.map(r => r.bridgeSession), [oldSession, newSession]);
  assert.deepEqual(requests.map(r => r.request.op), ['dialogConnect', 'dialogConnect']);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('restart panel: native approval confirmation vanishes on disconnect without a decision', async t => {
  const { page, button, visible, calls, errors, requests, respond } = await nativePanel(t);
  const until = Date.now() + 60000;
  respond({ ok: true, value: { state: 'ready', until, remainingMs: 30000,
    proposal: { rows: [{ id: 'c'.repeat(32), goal: '单次核对示例', count: 3, first: '2032-11-23 09:30', expiresAt: until }] } } });
  await button('每日审批').click();
  await button('申请单次审批').click();
  await button('核对计划').click();
  await button('批准这项计划').click();
  await button('确认批准').waitFor();
  await page.evaluate(() => {
    const stale = document.querySelector('.wh-proposal-review .wh-primary');
    window.dispatchEvent(new Event('offline'));
    stale.click();
  });
  await visible(notice);
  assert.equal(await page.locator('dialog').count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /单次核对示例/);
  assert.deepEqual(requests.map(r => r.request.op), ['proposalConnect']);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
