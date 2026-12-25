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
const snapshot = changes => reply({ state: 'snapshot', at, remainingMs: 30000, taskReady: true, taskAccess: true, appAccess: true,
  writable: true, delegations: { enabled: true }, ...changes });
const ready = (blocked = null, changes) => reply({ state: 'ready', revision, blocked, until, remainingMs: 30000,
  outcome: 'current', updatedAt: blocked === null ? 0 : at, ...changes });
const ops = ui => ui.requests.filter(call => call.method === 'tasks').map(call => call.body.request);
const taskRequests = target => target.filter(call => call.method === 'tasks');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;
const panel = ui => ui.root.querySelector('.wh-companion');
const text = node => node.walk().filter(el => el.tag !== 'style' && el.textContent).map(el => el.textContent).join(' ');
const enter = async (t, changes) => {
  const ui = mounted(t);
  await ui.answer(snapshot(changes));
  ui.press('社交陪伴');
  assert.deepEqual(ops(ui), []);
  return ui;
};
async function grant(t, data = ready(), changes) {
  const ui = await enter(t, changes);
  ui.press('连接私聊陪伴');
  await ui.answer(pending);
  assert.ok(ui.find('授权陪伴 012345abcdef'));
  ui.press('检查陪伴授权');
  await ui.answer(data);
  return ui;
}
const otherRevision = 'b'.repeat(32);
const saved = (blocked, id = 'b') => ready(blocked, { outcome: blocked === null ? 'deleted' : 'saved', revision: id.repeat(32) });
const apps = reply({ state: 'ready', until, remainingMs: 30000, apps: { boards: [
  { label: '群运营', items: [{ label: '已授权社交开关', enabled: true, missing: [] }] },
  { label: '其他内容', items: [{ label: '不属于社交页', enabled: false, missing: [] }] },
] } });
const choices = ui => panel(ui).querySelectorAll('input');
const select = (ui, blocked) => {
  const [topic, followup] = choices(ui);
  assert.equal(topic.type, 'checkbox');
  assert.equal(topic['aria-label'], '暂停主动搭话');
  assert.equal(followup['aria-label'], '暂停自动追问');
  topic.checked = blocked === 'topic' || blocked === 'both';
  followup.checked = blocked === 'followup' || blocked === 'both';
  followup.onchange();
};

test('companion panel: application access neither implies nor requires private companion access', async t => {
  for (const changes of [{ taskReady: false }, { taskReady: 1 }, { taskAccess: false }, { historyAccess: true }]) {
    const ui = await enter(t, changes);
    assert.equal(panel(ui), undefined);
    assert.ok(ui.find('连接应用台'));
  }
  const privateOnly = await grant(t, ready('topic'), { appAccess: false });
  assert.equal(privateOnly.find('连接应用台'), undefined);
  assert.deepEqual(choices(privateOnly).map(c => c.checked), [true, false]);
  const ui = await enter(t);
  const mountImages = ui.requests.filter(call => call.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(call => themeArtPath.test(call.body.path)));
  assert.ok(ui.find('连接应用台'));
  assert.match(text(panel(ui)), /主人私聊.*主动搭话.*自动追问.*群聊.*明确的私聊回复.*日程提醒.*其他通知/);
  assert.equal(choices(ui).length, 0);
  ui.press('连接应用台');
  const appView = ui.requests.at(-1).body.view;
  await ui.answer(reply({ ...pending.value, code: '3'.repeat(12) }));
  ui.press('连接私聊陪伴');
  const companionView = ui.requests.at(-1).body.view;
  assert.notEqual(appView, companionView);
  assert.match(companionView, /^[0-9a-f]{32}$/);
  await ui.answer(pending);
  assert.match(text(panel(ui)), /两分钟.*15 分钟.*授权陪伴 012345abcdef.*撤销陪伴/);
  assert.ok(ui.find('授权应用台 ' + '3'.repeat(12)));
  ui.press('检查陪伴授权');
  await ui.answer(ready());
  select(ui, 'topic');
  ui.press('我已授权，查看应用');
  assert.equal(ui.requests.at(-1).body.view, appView);
  await ui.answer(apps);
  assert.deepEqual(choices(ui).map(c => c.checked), [true, false]);
  assert.ok(ui.find('已授权社交开关'));
  assert.equal(ui.find('不属于社交页'), undefined);
  ui.press('断开陪伴管理');
  await ui.answer(reply({ state: 'closed' }));
  assert.match(text(panel(ui)), /已断开陪伴管理.*不变/);
  assert.ok(ui.find('已授权社交开关'));
  assert.equal(choices(ui).length, 0);
  assert.deepEqual(ops(ui), ['appConnect', 'companionConnect', 'companionRead', 'appRead', 'companionClose'].map(op => ({ op })));
  ui.press('系统设置');
  assert.equal(panel(ui), undefined);
  ui.press('社交陪伴');
  assert.ok(ui.find('连接私聊陪伴'));
  assert.equal(ui.find('已授权社交开关'), undefined);
});

test('companion panel: direct topic and followup choices, review and exact one-time restores', async t => {
  const ui = await grant(t);
  assert.deepEqual(choices(ui).map(c => c.checked), [false, false]);
  assert.equal(ui.find('核对更改').disabled, true);
  assert.equal(ui.find('恢复原规则'), undefined);
  select(ui, 'topic');
  ui.press('核对更改');
  const old = ui.find('确认保存');
  ui.press('取消');
  old.onclick();
  assert.equal(ops(ui).length, 2);
  assert.deepEqual(choices(ui).map(c => c.checked), [false, false]);
  let expected = revision;
  const turns = new Set();
  for (const [index, blocked] of ['topic', 'followup', 'both', null].entries()) {
    const count = ops(ui).length;
    select(ui, blocked);
    assert.equal(ui.find('核对更改').disabled, false);
    ui.press('核对更改');
    const result = panel(ui).querySelector('.wh-companion-result').textContent;
    const expectedChecks = [blocked === 'topic' || blocked === 'both', blocked === 'followup' || blocked === 'both'];
    assert.equal(result.includes('主动搭话 · 已暂停'), expectedChecks[0]);
    assert.equal(result.includes('自动追问 · 已暂停'), expectedChecks[1]);
    assert.match(text(panel(ui)), /群聊.*私聊回复.*日程提醒.*其他通知.*原开关.*时段.*概率/);
    ui.press('返回修改');
    assert.deepEqual(choices(ui).map(c => c.checked), expectedChecks);
    ui.press('核对更改');
    assert.equal(ops(ui).length, count);
    const confirm = ui.find(blocked === null ? '确认恢复' : '确认保存');
    confirm.onclick();
    confirm.onclick();
    assert.equal(ops(ui).length, count + 1);
    const request = ops(ui).at(-1);
    assert.deepEqual(request, { op: 'companionSave', blocked, revision: expected, turn: request.turn });
    assert.match(request.turn, /^[a-f0-9]{32}$/);
    turns.add(request.turn);
    const value = saved(blocked, 'bcde'[index]);
    expected = value.value.revision;
    await ui.answer(value);
    assert.deepEqual(choices(ui).map(c => c.checked), expectedChecks);
    assert.equal(panel(ui).querySelector('.wh-companion-current').textContent, result);
  }
  assert.equal(turns.size, 4);
  assert.ok(ui.find('两项均已恢复原规则。'));
  assert.ok(taskRequests(ui.requests).every(call => call.body.view === taskRequests(ui.requests)[0].body.view));
});

test('companion panel: invalid frames, mismatches and delayed writes never claim success or trigger a retry', async t => {
  for (const data of [
    ready(1), ready(true), ready('all'), ready(''), ready('topic', { extra: 'unexpected' }),
    ready('topic', { updatedAt: 0 }), ready(null, { updatedAt: at }), ready('both', { remainingMs: 30001 }),
    ready('followup', { until: 0 }), ready('followup', { revision: 'bad' }), saved(null), saved('topic'),
  ]) {
    const ui = await grant(t, data);
    assert.doesNotMatch(text(panel(ui)), /已暂停|unexpected|已保存私聊陪伴设置。/);
    assert.equal(choices(ui).length, 0);
    assert.ok(ui.find('重新读取陪伴设置'));
  }
  const ui = await grant(t, ready('both'));
  ui.press('恢复原规则');
  assert.equal(ops(ui).length, 2);
  ui.press('确认恢复');
  await ui.answer(ready('followup', { outcome: 'stale', revision: otherRevision }));
  assert.match(text(panel(ui)), /设置已变化.*核对最新陪伴设置/);
  assert.deepEqual(choices(ui).map(c => c.checked), [false, true]);
  select(ui, 'topic');
  ui.press('核对更改');
  ui.press('确认保存');
  await ui.answer(saved('both', 'c'));
  assert.match(text(panel(ui)), /未能核实更改结果/);
  ui.press('重新读取陪伴设置');
  await ui.answer(ready('both'));
  ui.press('恢复原规则');
  ui.press('确认恢复');
  const request = ui.requests.at(-1);
  ui.advance(10000);
  assert.ok(request.signal.aborted);
  await ui.answer(saved(null));
  assert.match(text(panel(ui)), /未能核实更改结果/);
  assert.equal(ops(ui).filter(item => item.op === 'companionSave').length, 3);
  ui.press('重新读取陪伴设置');
  await ui.answer({ ok: false, error: { code: 'busy' } });
  assert.equal(ui.find('连接私聊陪伴'), undefined);
  ui.press('重新读取陪伴设置');
  await ui.answer({ ok: false, error: { code: 'denied' } });
  assert.ok(ui.find('连接私聊陪伴'));
  // v232 ready-on-Connect: non-current or malformed frames on companionConnect must fail closed.
  for (const bad of [ready('both', { outcome: 'saved' }), ready('both', { outcome: 'stale' }),
    ready('both', { extra: 'unexpected' })]) {
    const fresh = await enter(t);
    fresh.press('连接私聊陪伴');
    await fresh.answer(bad);
    assert.equal(choices(fresh).length, 0);
    assert.equal(panel(fresh).querySelector('.wh-companion-code'), undefined);
    assert.doesNotMatch(text(panel(fresh)), /已暂停|unexpected|已保存私聊陪伴设置。/);
  }
  ui.press('连接私聊陪伴');
  assert.notEqual(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
  await ui.answer(ready('both'));
  assert.deepEqual(choices(ui).map(c => c.checked), [true, true]);
  assert.equal(panel(ui).querySelector('.wh-companion-code'), undefined);
});

test('companion panel: suspension, navigation, restart and stale replies destroy confirmation without releasing unrelated settings', async t => {
  for (const mode of ['hidden', 'switch', 'rollback', 'resume', 'expiry', 'late', 'restart', 'dispose']) {
    const ui = await grant(t, ready('both', { remainingMs: 1000 }));
    const old = panel(ui);
    ui.press('恢复原规则');
    const submit = ui.find('确认恢复');
    if (mode === 'hidden') { ui.event('visibilitychange', true); ui.event('visibilitychange'); }
    if (mode === 'switch') { ui.press('与我对话'); ui.press('社交陪伴'); }
    if (mode === 'rollback') { ui.advance(0, -1); ui.event('focus'); }
    if (mode === 'resume') { ui.advance(0, 1000); ui.event('pageshow'); }
    if (mode === 'expiry') ui.advance(1000);
    if (mode === 'late') {
      submit.onclick();
      ui.event('pagehide', true);
      await ui.answer(saved(null));
      ui.event('pageshow');
      assert.match(text(panel(ui)), /未能核实更改结果/);
    }
    if (mode === 'restart') {
      ui.press('取消');
      ui.press('刷新陪伴设置');
      await ui.answer({ ok: false, error: { code: 'bridge-changed' } });
      assert.match(text(ui.root), /桥接连接已变化/);
    }
    if (mode === 'dispose') ui.dispose();
    submit.onclick();
    assert.doesNotMatch(text(old) + text(ui.root), /确认恢复|已恢复原规则|已暂停/, mode);
    assert.equal(ops(ui).filter(r => r.op === 'companionSave').length, mode === 'late' ? 1 : 0);
    if (!['restart', 'dispose'].includes(mode)) {
      ui.press('重新读取陪伴设置');
      assert.equal(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
      await ui.answer(ready('both'));
      assert.ok(ui.find('恢复原规则'));
    }
  }
});

test('companion panel: commands and hidden-code variants never go to chat, memory or a model', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(pending);
  ui.press('检查授权');
  await ui.answer(reply({ state: 'ready', until, remainingMs: 900000, dialog: { model: 'ready', messages: [] } }));
  const commands = ['授权陪伴 012345abcdef', '撤销陪伴', '授\u200b权　陪\ufe0f伴 01\u200d2345abcdef', '撤 销—陪\u2060伴', '01234\u200b5abcdef'];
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

test('companion panel: independent companion and application display windows scrub their own controls', async t => {
  const ui = await grant(t, ready('both', { remainingMs: 1500 }), { remainingMs: 500 });
  ui.press('连接应用台');
  await ui.answer(apps);
  const inputs = choices(ui);
  assert.ok(inputs.every(el => el.checked));
  ui.advance(500);
  assert.equal(inputs[0].isConnected, true);
  assert.ok(ui.find('已授权社交开关'));
  ui.advance(1000);
  assert.ok(inputs.every(el => !el.checked && !el.isConnected));
  assert.ok(ui.find('重新读取陪伴设置'));
  assert.ok(ui.find('已授权社交开关'));
  ui.press('重新读取陪伴设置');
  await ui.answer(ready('followup'));
  ui.event('pagehide', true);
  assert.equal(ui.find('已授权社交开关'), undefined);
  assert.equal(choices(ui).length, 0);
  ui.event('pageshow');
  assert.ok(ui.find('重新读取应用'));
  assert.ok(ui.find('重新读取陪伴设置'));
  assert.deepEqual(ops(ui).map(r => r.op), ['companionConnect', 'companionRead', 'appConnect', 'companionRead']);
});

if (process.env.WHALE_TEST_REACT_DIR) test('companion panel: 320px keyboard choices and independent social board, hide and restore', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending;
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.evaluate(() => { window.reply.value.taskReady = true; });
  await button('刷新').click();
  await button('社交陪伴').click();
  const area = page.getByRole('region', { name: '主人私聊陪伴', exact: true });
  const review = area.locator('.wh-companion-review');
  const topic = area.getByRole('checkbox', { name: '暂停主动搭话', exact: true });
  const followup = area.getByRole('checkbox', { name: '暂停自动追问', exact: true });
  const fits = async () => {
    assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  };
  await area.waitFor();
  await fits();
  assert.equal(requests.length, 0);
  await button('连接私聊陪伴').press('Enter');
  await visible('授权陪伴 012345abcdef');
  next = ready();
  await button('检查陪伴授权').press('Enter');
  await topic.press('Space');
  assert.ok(await topic.isChecked());
  assert.equal(await followup.isChecked(), false);
  next = apps;
  await button('连接应用台').press('Enter');
  await visible('已授权社交开关');
  assert.notEqual(requests[0].view, requests[2].view);
  assert.ok(await topic.isChecked());
  await followup.press('Space');
  await button('核对更改').press('Enter');
  assert.match(await review.locator('.wh-companion-result').innerText(), /主动搭话 · 已暂停\s+自动追问 · 已暂停/);
  assert.ok(await review.evaluate(el => document.activeElement === el));
  await fits();
  await button('返回修改').press('Enter');
  assert.ok(await followup.isChecked());
  await followup.press('Space');
  await button('核对更改').press('Enter');
  assert.equal(requests.length, 3);
  next = saved('topic');
  await button('确认保存').press('Enter');
  await visible('已保存私聊陪伴设置。');
  assert.equal(requests.at(-1).request.blocked, 'topic');
  assert.equal(await followup.isChecked(), false);
  await fits();
  await button('恢复原规则').press('Enter');
  assert.match(await review.innerText(), /原开关.*时段.*概率/);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  await button('重新读取陪伴设置').waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(await topic.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /已授权社交开关|已暂停|012345abcdef/);
  assert.equal(requests.length, 4);
  next = ready('topic', { revision: otherRevision });
  await button('重新读取陪伴设置').press('Enter');
  await button('恢复原规则').press('Enter');
  next = saved(null, 'c');
  await button('确认恢复').press('Enter');
  await visible('两项均已恢复原规则。');
  assert.equal(await topic.isChecked(), false);
  await fits();
  assert.deepEqual(requests.map(v => v.request.op), [
    'companionConnect', 'companionRead', 'appConnect', 'companionSave', 'companionRead', 'companionSave',
  ]);
  assert.ok(requests.every(v => v.request.op === 'appConnect' || v.view === requests[0].view));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
