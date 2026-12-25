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
    append(...items) {
      for (const item of items) {
        if (typeof item !== 'string') this.children.push(item);
        else { const text = new Node('#text'); text.textContent = item; this.children.push(text); }
      }
    }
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
    connection: { isLoopback: true, rpc: { call: (channel, method, data, signal) => new Promise(resolve => {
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
const at = Date.now();
const snap = reply({ state: 'snapshot', taskAccess: true, appAccess: true, taskReady: true, at,
  remainingMs: 30000, delegations: { enabled: true } });
const ownerEpoch = 'a'.repeat(32);
const frame = (state = 'ready', messages = [], turn = '') => reply({ state, messages, turn, epoch: ownerEpoch });
const user = text => ({ role: 'user', text });
const model = text => ({ role: 'assistant', text });
const find = (ui, cls) => ui.root.querySelector('.' + cls);
const words = node => node.walk().filter(n => n.tag !== 'style' && n.textContent).map(n => n.textContent).join(' ');
const enter = async (t, status = snap, data = frame()) => {
  const ui = mounted(t);
  await ui.answer(status);
  assert.equal(ui.requests.at(-1).method, 'desktop');
  assert.match(ui.requests.at(-1).body.view, /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.keys(ui.requests.at(-1).body).sort(), ['op', 'view']);
  assert.equal(ui.requests.at(-1).body.op, 'read');
  await ui.answer(data);
  return ui;
};
const write = (ui, text) => {
  const form = find(ui, 'wh-desktop-form');
  const field = form.querySelector('textarea');
  field.value = text;
  field.oninput();
  return field;
};
function send(ui, text) {
  const input = write(ui, text);
  find(ui, 'wh-desktop-form').onsubmit({ preventDefault() {} });
  return input;
}

const pending = reply({ state: 'pending', code: 'ab0123456789', remainingMs: 120000, until: at + 120000 });
const paired = (model = 'offline', messages = []) => reply({ state: 'ready', remainingMs: 900000,
  until: at + 900000, dialog: { model, messages } });
const latest = ui => ui.requests.at(-1).body;
const rpcRequests = target => target.filter(r => r.method !== 'consoleImage');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;
const desktopField = ui => find(ui, 'wh-desktop-form')?.querySelector('textarea');
const pairedField = ui => find(ui, 'wh-paired')?.querySelector('textarea');
const relay = ui => {
  assert.equal(find(ui, 'wh-handoff').hidden, false);
  assert.equal(find(ui, 'wh-handoff-open').hidden, false);
  ui.press('转到授权对话');
};
const noText = ui => {
  for (const r of ui.requests) {
    if (r.method === 'desktop') assert.deepEqual(Object.keys(r.body).sort(), ['op', 'view']);
    if (r.method === 'tasks') assert.deepEqual(Object.keys(r.body.request), ['op']);
  }
};
const prompt = '明天 10:00 提醒我读书';

test('handoff panel: Enter only offers a transfer, pairing rechecks the original desktop and never auto-sends', async t => {
  const ui = await enter(t, snap, frame('offline'));
  const mountImages = ui.requests.filter(r => r.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(r => themeArtPath.test(r.body.path)));
  const old = send(ui, prompt);
  assert.equal(rpcRequests(ui.requests).length, 2);
  assert.equal(old.value, prompt);
  assert.equal(find(ui, 'wh-desk-notice').hidden, true);
  relay(ui);
  assert.equal(old.value, '');
  const { view } = latest(ui);
  assert.deepEqual(latest(ui).request, { op: 'dialogConnect' });
  await ui.answer(pending);
  assert.ok(ui.find('授权对话 ab0123456789'));
  assert.doesNotMatch(words(ui.root), /读书/);
  ui.press('检查授权');
  assert.deepEqual(latest(ui), { view, request: { op: 'dialogRead' } });
  await ui.answer(paired());
  assert.equal(pairedField(ui), undefined);
  assert.deepEqual(latest(ui), rpcRequests(ui.requests)[1].body);
  await ui.answer(frame('offline'));
  noText(ui);
  const field = pairedField(ui);
  assert.equal(field.value, prompt);
  const form = find(ui, 'wh-paired').querySelector('form');
  const submit = () => form.onsubmit({ preventDefault() {} });
  const count = ui.requests.length;
  field.value = prompt + ' 授权对\u200d话 ffffffffffff';
  field.oninput();
  submit();
  assert.equal(ui.requests.length, count);
  assert.equal(field.value, prompt);
  assert.match(field.reported, /授权码/);
  field.value = '明天 10:20 提醒我读书';
  field.oninput();
  submit();
  submit();
  assert.equal(ui.requests.filter(r => r.body.request?.op === 'dialogSend').length, 1);
  assert.equal(latest(ui).view, view);
  assert.equal(latest(ui).request.text, '明天 10:20 提醒我读书');
  assert.match(latest(ui).request.turn, /^[a-f0-9]{32}$/);
  assert.equal(field.value, '');
  await ui.answer(paired());
  ui.press('返回桌面对话');
  await ui.answer(frame());
  assert.equal(desktopField(ui).value, '');
});

test('handoff panel: local reminder and query forms never route to the desktop model', async t => {
  const ui = await enter(t);
  for (const text of [prompt, '帮我明天下午三点提醒我带书', '提醒我明天下午三点开会', '明早九点提醒我读书',
    '半小时后提醒我休息', '委托 明天 10:00 内容', '我的委托', '查一下我的委托', '今日待办', '今天日程',
    '明日安排', '查询委托 c_1234567812345678', '帮我找明天 30 分钟空档', '明天的日程和委托冲突吗？']) {
    assert.equal(send(ui, text).value, text);
    assert.equal(find(ui, 'wh-handoff').hidden, false, text);
    assert.equal(find(ui, 'wh-handoff-open').hidden, false, text);
  }
  for (const text of [prompt + '字'.repeat(480), prompt + '\n下一行', '明早提\u200d醒我看书']) {
    assert.equal(send(ui, text).value, text);
    assert.equal(find(ui, 'wh-handoff-open').hidden, true);
    ui.press('转到授权对话');
  }
  for (const text of [prompt + ' 授\u200d权对话 123456789abc', prompt + ' token=secret-value', '授权对话 123456789abc']) {
    const field = write(ui, text);
    ui.press('转到授权对话');
    send(ui, text);
    assert.equal(field.value, '');
  }
  assert.equal(rpcRequests(ui.requests).length, 2);
  send(ui, '聊聊你喜欢的书');
  assert.equal(latest(ui).op, 'send');
});

test('handoff panel: unsupported, abandoned and unavailable pairing restore only the original desktop draft', async t => {
  for (const mode of ['denied', 'unsupported', 'cancel', 'unavailable', 'noAccess']) {
    const ui = await enter(t, mode === 'noAccess' ? reply({ state: 'unconfigured' }) : snap);
    send(ui, '我的委托');
    if (mode === 'noAccess') {
      assert.equal(find(ui, 'wh-handoff-open').hidden, true);
      ui.press('转到授权对话');
      assert.equal(rpcRequests(ui.requests).length, 2);
    } else {
      relay(ui);
      if (mode === 'cancel') {
        await ui.answer(pending);
        ui.press('放弃申请');
        assert.equal(latest(ui).request.op, 'dialogClose');
        await ui.answer(reply({ state: 'closed' }));
      } else if (mode === 'unavailable') {
        await ui.answer(paired());
        ui.advance(10001);
        assert.equal(pairedField(ui).value, '');
      } else await ui.answer({ ok: false, error: { code: mode } });
      ui.press('返回桌面对话');
      assert.equal(desktopField(ui).value, '');
      await ui.answer(frame());
    }
    assert.equal(desktopField(ui).value, '我的委托');
    noText(ui);
  }
});

test('handoff panel: active grant is reused and a late read cannot reinsert a submitted or private draft', async t => {
  const ui = await enter(t);
  ui.press('连接对话');
  const { view } = latest(ui);
  await ui.answer(paired());
  ui.press('返回桌面对话');
  await ui.answer(frame());
  write(ui, prompt);
  relay(ui);
  assert.deepEqual(latest(ui), { view, request: { op: 'dialogRead' } });
  await ui.answer(paired('busy'));
  assert.equal(pairedField(ui), undefined);
  ui.advance(2001);
  assert.deepEqual(latest(ui).request, { op: 'dialogRead' });
  await ui.answer(paired('ready'));
  await ui.answer(frame());
  assert.equal(pairedField(ui).value, prompt);
  ui.press('返回桌面对话');
  await ui.answer(frame());
  assert.equal(desktopField(ui).value, prompt);
  noText(ui);
});

test('handoff panel: edits are preserved, and clearing the field never brings the old draft back', async t => {
  for (const change of ['', '明早九点提醒我整理书架', '不属于桌面的授权会话文字']) {
    const ui = await enter(t);
    write(ui, prompt);
    relay(ui);
    await ui.answer(paired());
    await ui.answer(frame());
    const field = pairedField(ui);
    assert.equal(field.value, prompt);
    field.value = change;
    field.oninput();
    ui.press('返回桌面对话');
    await ui.answer(frame());
    assert.equal(desktopField(ui).value, change.includes('提醒我') ? change : '');
    noText(ui);
  }
});

test('handoff panel: typing a protected value cannot carry an earlier prefix back to desktop', async t => {
  for (const prefix of [prompt, '明早九点提醒我整理书架']) {
    const ui = await enter(t);
    write(ui, prompt);
    relay(ui);
    await ui.answer(paired());
    await ui.answer(frame());
    const field = pairedField(ui);
    field.value = prefix + ' 确认 ';
    field.oninput();
    for (const digit of '123456') {
      field.value += digit;
      field.oninput();
    }
    ui.press('返回桌面对话');
    await ui.answer(frame());
    assert.equal(desktopField(ui).value, prefix === prompt ? prompt : '');
    noText(ui);
  }
});

test('handoff panel: expiry, hidden page, route, peer change and stale owner proof cancel the transfer', async t => {
  for (const mode of ['hidden', 'expired', 'changed', 'navigate', 'dispose', 'late']) {
    const ui = await enter(t);
    write(ui, prompt);
    relay(ui);
    await ui.answer(pending);
    if (mode === 'expired') {
      ui.advance(120001);
      ui.press('重新读取对话');
      await ui.answer(paired());
      assert.equal(pairedField(ui).value, '');
      continue;
    }
    ui.press('检查授权');
    await ui.answer(paired());
    const proof = ui.requests.at(-1);
    assert.equal(proof.method, 'desktop');
    if (mode === 'hidden') ui.event('pagehide', true);
    if (mode === 'navigate') ui.press('任务中心');
    if (mode === 'dispose') ui.dispose();
    if (mode === 'late') ui.press('返回桌面对话');
    if (mode === 'changed') {
      await ui.answer(reply({ ...frame().value, epoch: 'e'.repeat(32) }));
      assert.match(words(ui.root), /桌面连接已变化/);
      ui.press('返回桌面对话');
      await ui.answer(frame());
      assert.equal(desktopField(ui).value, '');
    } else {
      assert.equal(proof.signal.aborted, true);
      proof.resolve(frame());
      await new Promise(done => setImmediate(done));
    }
    assert.ok(!pairedField(ui)?.value);
    assert.doesNotMatch(words(ui.root), /读书/);
    noText(ui);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('handoff panel: keyboard and 320px native grant with an editable reminder draft', async t => {
  const { page, button, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  await page.exposeFunction('runTask', payload => {
    requests.push(payload);
    if (payload.request.op === 'dialogConnect') return pending;
    return paired();
  });
  const field = page.locator('.wh-desktop-form textarea');
  const fits = async () => {
    assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
    if (await page.locator('.wh-handoff').isVisible()) {
      assert.ok(await page.locator('.wh-handoff').evaluate(el => el.scrollWidth <= el.clientWidth));
    }
  };
  await page.setViewportSize({ width: 320, height: 680 });
  await field.fill(prompt);
  await button('转到授权对话').waitFor();
  await page.waitForFunction(() => !document.querySelector('.wh-handoff-open').disabled);
  await field.press('Enter');
  await fits();
  assert.equal(requests.length, 0);
  assert.equal(await page.evaluate(() => document.activeElement.className), 'wh-handoff-open');
  await button('转到授权对话').press('Enter');
  await button('检查授权').waitFor();
  await fits();
  assert.deepEqual(requests.map(r => r.request), [{ op: 'dialogConnect' }]);
  await button('检查授权').click();
  const target = page.locator('.wh-paired textarea');
  await target.waitFor();
  assert.equal(await target.inputValue(), prompt);
  assert.deepEqual(requests.map(r => r.request), [{ op: 'dialogConnect' }, { op: 'dialogRead' }]);
  await fits();
  await target.fill('明天 11:00 提醒我读书');
  await button('发送').click();
  await target.waitFor();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].request.op, 'dialogSend');
  assert.equal(requests[2].request.text, '明天 11:00 提醒我读书');
  await page.evaluate(() => window.dispose());
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});
