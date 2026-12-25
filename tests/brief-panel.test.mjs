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

const brief = {
  at: Date.UTC(2025, 8, 10, 21), date: '2025-09-11', until: Date.UTC(2025, 8, 10, 21, 3),
  total: 7, waiting: 2, overdue: 1, scheduled: 4, events: 3, reminders: 5, overlaps: 2,
};
const agenda = { at: brief.at, today: { events: 12, reminders: 30, overlaps: 4 },
  tomorrow: { events: 2, reminders: 4, overlaps: 0 } };
const counts = { enabled: true, active: 8, awaiting: 1, paused: 2, blocked: 1, completedToday: 3, agenda };
const reply = value => ({ ok: true, value });
const snapshot = (summary, changes = {}) => reply({
  state: 'snapshot', at: brief.at, remainingMs: 30000, taskAccess: true,
  qq: true, receive: 'ok', dsh: false, storage: true, writable: true, volatileResult: true,
  delegations: { ...counts, ...(summary ? { brief: summary } : {}) }, ...changes,
});
const pending = reply({ state: 'pending', code: 'abcdef123456', until: Date.now() + 120000, remainingMs: 120000 });
const dialogue = reply({ state: 'ready', until: Date.now() + 300000, remainingMs: 300000, dialog: {
  model: 'offline', messages: [{ role: 'user', text: '既有合成消息', cards: [] }],
} });
const ops = ui => ui.requests.filter(item => item.method === 'tasks').map(item => item.body.request);
const mountImages = requests => requests.filter(r => r.method === 'consoleImage');
const nonImageRequests = requests => requests.filter(r => r.method !== 'consoleImage');
const assertMountImages = requests => {
  const images = mountImages(requests);
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const text = node => node.walk().filter(el => el.tag !== 'style').map(el => el.textContent).join(' ');
const panel = ui => ui.root.querySelector('.wh-brief');

async function home(t, response = snapshot(brief)) {
  const ui = mounted(t);
  await ui.answer(response);
  assertMountImages(ui.requests);
  assert.equal(ui.find('与我对话')['aria-current'], 'page');
  ui.press('今日概览');
  assert.equal(nonImageRequests(ui.requests).length, 1);
  return ui;
}

test('brief panel: prioritizes real summary data, retains operational status and avoids duplicate calendar counts', async t => {
  const ui = await home(t);
  const area = panel(ui);
  assert.equal(area['aria-label'], '今日简报');
  const homeText = text(ui.root);
  assert.ok(homeText.indexOf('今日简报') < homeText.indexOf('QQ 接收'));
  assert.ok(ui.find(brief.date));
  assert.match(text(area.querySelector('.wh-brief-total')), /7 项待办/);
  assert.match(text(area.querySelector('.wh-brief-focus')), /2 待你处理.*1 已逾期.*4 今日待提醒/);
  assert.match(text(area.querySelector('.wh-brief-plan')), /计划提醒 5 项.*日历忙段 3 个.*与日历冲突 2 项/);
  assert.match(homeText, /等你确认 1.*今日完成 3/);
  assert.match(homeText, /DSH 连接诊断/);
  assert.match(homeText, /有任务结果尚未持久化/);
  assert.doesNotMatch(homeText, /今日安排|日历 12 项|提醒 30 项/);
  assert.deepEqual(ops(ui), []);
  const empty = await home(t, snapshot({ ...brief, total: 0, waiting: 0, overdue: 0, scheduled: 0,
    events: 0, overlaps: 0, reminders: 1 }));
  assert.ok(empty.find('今天暂无待办委托。'));
  assert.match(text(panel(empty)), /计划提醒 1 项.*日历忙段 0 个.*与日历冲突 0 项/);
});

test('brief panel: calendar unavailable keeps reminders, never reports zero conflicts or contradicts the calendar screen', async t => {
  const ui = await home(t, snapshot({ ...brief, events: null, overlaps: null }));
  const plan = text(panel(ui).querySelector('.wh-brief-plan'));
  assert.match(plan, /计划提醒 5 项.*日历未核实，暂无法判断冲突/);
  assert.doesNotMatch(plan, /日历忙段 0|冲突 0|提醒 30/);
  ui.press('查看日程');
  assert.match(text(ui.root), /今天.*计划提醒 5 项.*日历未核实.*明天.*日历 2 项/);
  assert.doesNotMatch(text(ui.root), /日历 12 项|提醒 30 项/);
  assert.ok(ui.find('查日程与空档'));
  assert.deepEqual(ops(ui), []);
});

test('brief panel: old, restricted and malformed snapshots do not fabricate a brief or reveal unexpected fields', async t => {
  for (const value of [
    snapshot(), snapshot(brief, { taskAccess: false }), snapshot(brief, { historyAccess: true }),
    snapshot(brief, { delegations: { ...counts, enabled: false, brief } }),
    ...[{ date: '2025-02-30' }, { events: null }, { overlaps: null }, { reminders: 1 }, { events: 0 },
      { at: -1 }, { until: brief.at }, { total: 0 }, { scheduled: 3.5 }, { reminders: -1 },
      { total: Number.MAX_SAFE_INTEGER + 1 }, { title: '不应显示的标题' }].map(delta => snapshot({ ...brief, ...delta })),
  ]) {
    const ui = await home(t, value);
    assert.equal(panel(ui), undefined);
    assert.equal(ui.find('在对话中查看'), undefined);
    assert.ok(ui.find('今日简报暂不可用。'));
    assert.ok(ui.find('今日完成'));
    assert.ok(ui.find('今日安排'));
    assert.doesNotMatch(text(ui.root), /不应显示的标题|0 项待办|undefined/);
  }
});

test('brief panel: navigation to tasks, calendar and daily approvals never requests grants or private documents', async t => {
  const ui = await home(t);
  for (const [control, expected] of [
    ['查看任务', '连接我的委托'], ['查看日程', '查日程与空档'], ['每日审批', '申请单次审批'],
  ]) {
    ui.press(control);
    assert.ok(ui.find(expected));
    assert.equal(panel(ui), undefined);
    assert.deepEqual(ops(ui), []);
    ui.press('今日概览');
  }
  assert.equal(nonImageRequests(ui.requests).length, 1);
});

test('brief panel: explicit chat navigation prefills only after a grant and a shortcut will not overwrite an existing draft', async t => {
  const ui = await home(t);
  ui.press('在对话中查看');
  assert.equal(ui.find('与我对话')['aria-current'], 'page');
  assert.match(text(ui.root), /待填入“今日简报”/);
  assert.deepEqual(ops(ui), []);
  ui.press('连接对话');
  await ui.answer(pending);
  assert.match(text(ui.root), /待填入“今日简报”/);
  ui.press('检查授权');
  await ui.answer(dialogue);
  const field = ui.root.querySelector('textarea');
  assert.equal(field.value, '今日简报');
  field.value = '保留我的输入';
  field.oninput();
  ui.press('今日简报');
  assert.equal(field.value, '保留我的输入');
  assert.match(field.reported, /请先发送或清空/);
  field.value = '';
  field.oninput();
  ui.press('今日简报');
  assert.equal(field.value, '今日简报');
  assert.deepEqual(ops(ui), [{ op: 'dialogConnect' }, { op: 'dialogRead' }]);
  ui.root.querySelector('form').onsubmit({ preventDefault() {} });
  const { op, text: prompt, turn } = ops(ui).at(-1);
  assert.equal(op, 'dialogSend');
  assert.match(turn, /^[a-f0-9]{32}$/);
  assert.equal(prompt, '今日简报');
  assert.equal(ops(ui).length, 3);
  assert.doesNotMatch(JSON.stringify(ui.requests), /2025-09-11|既有合成消息/);
});

test('brief panel: elapsed snapshot lifetime, resumed page and detached controls cannot reuse an outdated summary', async t => {
  for (const mode of ['scheduled', 'resume', 'late click']) {
    const ui = await home(t, snapshot({ ...brief, until: brief.at + 1200 }));
    const old = ui.find('在对话中查看');
    if (mode === 'scheduled') ui.advance(1200);
    else {
      ui.advance(0, 1200);
      if (mode === 'resume') ui.event('pageshow');
      else old.onclick();
    }
    assert.equal(panel(ui), undefined);
    assert.ok(ui.find('状态已过期，请刷新。'));
    old.onclick();
    assert.equal(ui.find('今日概览')['aria-current'], 'page');
    assert.equal(nonImageRequests(ui.requests).length, 1);
    ui.press('刷新');
    await ui.answer(snapshot(brief));
    assert.ok(panel(ui));
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('brief panel: 320px keyboard shortcuts, ordinary consent and draft preservation with no implicit RPC', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending;
  await page.exposeFunction('runTask', request => { requests.push(request); return next; });
  await page.setViewportSize({ width: 320, height: 760 });
  await page.evaluate(data => { window.reply = data; }, snapshot(brief));
  await button('刷新').click();
  await button('今日概览').click();
  const section = page.getByRole('region', { name: '今日简报', exact: true });
  await section.waitFor();
  assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.match(await section.innerText(), /与日历冲突 2 项/);
  assert.equal(await page.getByText('今日安排', { exact: true }).count(), 0);
  await button('每日审批').press('Enter');
  await button('申请单次审批').waitFor();
  await button('今日概览').click();
  await button('查看日程').press('Enter');
  await visible('查日程与空档');
  await button('今日概览').click();
  await button('在对话中查看').press('Enter');
  await page.getByText(/待填入“今日简报”/).waitFor();
  assert.deepEqual(requests, []);
  await button('连接对话').click();
  await button('检查授权').waitFor();
  next = dialogue;
  await button('检查授权').click();
  const input = page.getByLabel('给小鲸鱼的消息');
  await input.waitFor();
  assert.equal(await input.inputValue(), '今日简报');
  await input.fill('我的草稿');
  await button('今日简报').click();
  assert.equal(await input.inputValue(), '我的草稿');
  await input.fill('');
  await page.setViewportSize({ width: 1100, height: 800 });
  await button('今日简报').press('Enter');
  assert.equal(await input.inputValue(), '今日简报');
  assert.deepEqual(requests.map(row => row.request.op), ['dialogConnect', 'dialogRead']);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
