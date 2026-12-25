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
    connection: { isLoopback: true, generation, rpc: { call: (channel, method, data, signal) => new Promise(resolve => {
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
const rpcRequests = target => target.filter(r => r.method !== 'consoleImage');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;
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

test('desktop panel: no QQ or running bridge required, manual drafts, 8192 bound and safe streamed markup', async t => {
  const ui = await enter(t, reply({ state: 'unconfigured' }));
  const mountImages = ui.requests.filter(r => r.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(r => themeArtPath.test(r.body.path)));
  assert.ok(find(ui, 'wh-welcome'));
  assert.ok(find(ui, 'wh-desktop'));
  ui.press('理清思路');
  const field = find(ui, 'wh-desktop-form').querySelector('textarea');
  assert.match(field.value, /理清思路/);
  assert.equal(field.maxLength, 8192);
  const composing = { key: 'Enter', isComposing: true };
  field.onkeydown(composing);
  field.onkeydown({ key: 'Enter', shiftKey: true });
  send(ui, '文'.repeat(8193));
  assert.equal(rpcRequests(ui.requests).length, 2);
  const original = '你可以读长消息吗？' + '行'.repeat(610);
  send(ui, '  ' + original + '  ');
  const { view, turn } = ui.requests.at(-1).body;
  assert.match(turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(ui.requests.at(-1).body, { op: 'send', view, turn, text: original, epoch: ownerEpoch, network: 'public-v2' });
  const question = user(original);
  await ui.answer(frame('streaming', [question], turn));
  assert.equal(field.value, '');
  assert.equal(find(ui, 'wh-welcome'), undefined);
  assert.equal(find(ui, 'wh-stop').hidden, false);
  write(ui, '第二个问题');
  ui.advance(160);
  assert.deepEqual(ui.requests.at(-1).body, { view, op: 'read' });
  await ui.answer(frame('streaming', [question, model('可以。')], turn));
  assert.ok(ui.find('可以。'));
  ui.advance(160);
  await ui.answer(frame('ready', [question, model('**可以。**\n\n|列|值|\n|---|---|\n|甲|乙|\n\n<img src=x onerror=alert(1)>')]));
  assert.equal(field.value, '第二个问题');
  const log = find(ui, 'wh-desk-log');
  assert.ok(log.querySelector('table'));
  assert.equal(log.querySelector('img'), undefined);
  assert.match(words(log), /<img src=x/);
  assert.equal(find(ui, 'wh-stop').hidden, true);
  assert.ok(rpcRequests(ui.requests).slice(1).every(r => r.method === 'desktop' && r.body.view === view));
});

test('desktop panel: stop interrupts only the active read, no stale message or automatic retry', async t => {
  const ui = await enter(t);
  send(ui, '先聊一会儿');
  const { view, turn } = ui.requests.at(-1).body;
  const messages = [user('先聊一会儿'), model('收到')];
  await ui.answer(frame('streaming', messages, turn));
  ui.advance(160);
  const delayed = ui.requests.at(-1);
  ui.press('停止生成');
  assert.equal(delayed.signal.aborted, true);
  assert.deepEqual(ui.requests.at(-1).body, { op: 'stop', view, turn, epoch: ownerEpoch });
  delayed.resolve(frame('ready', [model('不应显示的旧消息')]));
  await ui.answer(frame('stopped', messages));
  assert.equal(ui.find('不应显示的旧消息'), undefined);
  assert.ok(ui.find('已停止生成，可以继续提问。'));
  ui.advance(600);
  assert.equal(rpcRequests(ui.requests).length, 5);
  ui.press('清空桌面对话');
  assert.ok(find(ui, 'wh-dialog-review').open);
  ui.press('确认清空');
  assert.deepEqual(ui.requests.at(-1).body, { op: 'clear', view, epoch: ownerEpoch });
  await ui.answer(frame());
  assert.equal(ui.find('先聊一会儿'), undefined);
  assert.ok(find(ui, 'wh-welcome'));
});

test('desktop panel: protected commands, timeout, malformed response and model failure never replay text', async t => {
  const ui = await enter(t);
  send(ui, '授权\u200d对话 012345abcdef');
  send(ui, '我的委托');
  assert.equal(rpcRequests(ui.requests).length, 2);
  const original = send(ui, '帮我解释这段文字');
  ui.advance(10000);
  assert.equal(ui.requests.at(-1).signal.aborted, true);
  assert.match(words(find(ui, 'wh-desk-notice')), /重新读取/);
  assert.equal(find(ui, 'wh-send').disabled, true);
  ui.press('重新读取');
  await ui.answer(frame('streaming', [user('坏数据')], 'bad'));
  assert.equal(ui.find('坏数据'), undefined);
  ui.press('重新读取');
  await ui.answer(frame('offline'));
  assert.equal(original.value, '帮我解释这段文字');
  assert.equal(ui.requests.filter(r => r.body.op === 'send').length, 1);
  send(ui, '明确第二次发送');
  await ui.answer(frame('error', [user('明确第二次发送')]));
  assert.match(words(find(ui, 'wh-desk-notice')), /可能已计费/);
  ui.advance(1000);
  assert.equal(ui.requests.filter(r => r.body.op === 'send').length, 2);
});

test('desktop panel: paired dialogue never inherits desktop history or sends as the current model', async t => {
  const ui = await enter(t, snap, frame('ready', [user('仅桌面可见'), model('独立回答')]));
  const desktop = rpcRequests(ui.requests)[1].body.view;
  write(ui, '草稿');
  ui.press('连接对话');
  assert.equal(rpcRequests(ui.requests).length, 2);
  write(ui, '');
  ui.press('连接对话');
  const task = ui.requests.at(-1);
  assert.equal(task.method, 'tasks');
  assert.deepEqual(task.body.request, { op: 'dialogConnect' });
  assert.notEqual(task.body.view, desktop);
  await ui.answer(reply({ state: 'pending', until: at + 120000, remainingMs: 120000, code: '012345abcdef' }));
  assert.ok(ui.find('授权对话 012345abcdef'));
  assert.doesNotMatch(words(ui.root), /仅桌面可见|独立回答/);
  ui.press('检查授权');
  await ui.answer(reply({ state: 'ready', until: at + 900000, remainingMs: 900000, dialog: {
    model: 'ready', messages: [{ role: 'assistant', text: '授权回答', cards: [{ kind: 'task', title: '需要核对', detail: '委托详情' }] }],
  } }));
  assert.ok(find(ui, 'wh-dialog-card'));
  assert.equal(find(ui, 'wh-compose').querySelector('textarea').maxLength, 480);
  ui.press('返回桌面对话');
  assert.equal(ui.requests.at(-1).method, 'desktop');
  assert.deepEqual(ui.requests.at(-1).body, { op: 'read', view: desktop });
  await ui.answer(frame());
  assert.doesNotMatch(words(ui.root), /授权回答|需要核对/);
});

test('desktop panel: page changes clear active contents and reject late replies', async t => {
  for (const mode of ['hidden', 'route', 'dispose']) {
    const ui = await enter(t);
    const field = send(ui, '仅此页面');
    const job = ui.requests.at(-1);
    if (mode === 'hidden') ui.event('pagehide', true);
    else if (mode === 'route') ui.press('任务中心');
    else ui.dispose();
    assert.equal(job.signal.aborted, true);
    assert.equal(field.value, '');
    job.resolve(frame('ready', [user('仅此页面'), model('不可再显示')]));
    await new Promise(done => setImmediate(done));
    assert.doesNotMatch(words(ui.root), /仅此页面|不可再显示/);
  }
});

test('desktop panel: only a fresh read proving the same owner epoch restores an unsent draft', async t => {
  const epoch = 'a'.repeat(32);
  const ui = await enter(t, snap, reply({ ...frame().value, epoch }));
  const original = write(ui, '留在桌面的草稿');
  ui.press('任务中心');
  assert.equal(original.value, '');
  assert.doesNotMatch(words(ui.root), /留在桌面的草稿/);
  ui.press('与我对话');
  assert.equal(ui.requests.at(-1).body.op, 'read');
  assert.equal(find(ui, 'wh-desktop-form').querySelector('textarea').value, '');
  await ui.answer(reply({ ...frame().value, epoch }));
  assert.equal(find(ui, 'wh-desktop-form').querySelector('textarea').value, '留在桌面的草稿');
  ui.event('pagehide', true);
  assert.equal(find(ui, 'wh-desktop-form'), undefined);
  ui.event('pageshow');
  await ui.answer(reply({ ...frame().value, epoch: 'f'.repeat(32) }));
  assert.equal(find(ui, 'wh-desktop-form').querySelector('textarea').value, '');
  assert.equal(ui.requests.some(r => r.body.op === 'send'), false);
});

test('desktop panel: offline clears the focused chat and only a manual same-owner read restores the draft', async t => {
  for (const epoch of [ownerEpoch, 'f'.repeat(32)]) {
    const ui = await enter(t, snap, frame('ready', [user('私有问题'), model('私有答复')]));
    const field = write(ui, '未发送的草稿');
    const desktopOps = () => ui.requests.filter(r => r.method === 'desktop').map(r => r.body.op);
    ui.event('offline');
    assert.equal(field.value, '');
    assert.doesNotMatch(words(ui.root), /私有问题|私有答复|未发送的草稿/);
    assert.match(words(ui.root), /断开|断线|中断|离线|连接已丢失/);
    assert.ok(ui.find('重新读取桌面对话'));
    ui.event('online');
    ui.advance(1000);
    assert.deepEqual(desktopOps(), ['read']);
    ui.press('重新读取桌面对话');
    if (ui.requests.at(-1).method === 'snapshot') await ui.answer(snap);
    assert.deepEqual(desktopOps(), ['read', 'read']);
    assert.equal(ui.root.querySelector('textarea')?.value || '', '');
    await ui.answer(reply({ ...frame().value, epoch }));
    assert.equal(find(ui, 'wh-desktop-form').querySelector('textarea').value,
      epoch === ownerEpoch ? '未发送的草稿' : '');
    assert.doesNotMatch(words(ui.root), /私有问题|私有答复/);
    assert.deepEqual(desktopOps(), ['read', 'read']);
  }
});

test('desktop panel: DSH generation loss or replacement clears a live chat without a browser offline event', async t => {
  for (const next of [undefined, 2]) {
    const listeners = new Set();
    let snapshot;
    const publish = id => {
      snapshot = id === undefined ? undefined : { id };
      for (const listener of listeners) listener();
    };
    const ui = mounted(t, {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    assert.ok(listeners.size);
    await ui.answer(snap);
    await ui.answer(frame('ready', [user('私有问题'), model('上一轮回答')]));
    const field = write(ui, '尚未提交的草稿');
    publish(1);
    publish(1);
    assert.equal(field.value, '尚未提交的草稿');
    assert.match(words(ui.root), /上一轮回答/);
    publish(next);
    assert.equal(field.value, '');
    assert.doesNotMatch(words(ui.root), /私有问题|上一轮回答|尚未提交的草稿/);
    assert.ok(ui.find('重新读取桌面对话'));
    if (next === undefined) publish(2);
    ui.advance(1000);
    assert.deepEqual(ui.requests.filter(r => r.method === 'desktop').map(r => r.body.op), ['read']);
    assert.ok(ui.find('重新读取桌面对话'));
    ui.dispose();
    assert.equal(listeners.size, 0);
  }
});

test('desktop panel: an offline interruption never replays an in-flight send or accepts its late answer', async t => {
  const ui = await enter(t);
  const input = send(ui, '仍在提交的提问');
  const pending = ui.requests.at(-1);
  assert.equal(pending.body.op, 'send');
  ui.event('offline');
  assert.equal(pending.signal.aborted, true);
  assert.equal(input.value, '');
  pending.resolve(frame('ready', [user('仍在提交的提问'), model('迟到的回复')]));
  await new Promise(done => setImmediate(done));
  ui.event('online');
  assert.doesNotMatch(words(ui.root), /仍在提交的提问|迟到的回复/);
  ui.press('重新读取桌面对话');
  if (ui.requests.at(-1).method === 'snapshot') await ui.answer(snap);
  assert.equal(ui.requests.at(-1).body.op, 'read');
  await ui.answer(frame());
  ui.advance(500);
  assert.equal(find(ui, 'wh-desktop-form').querySelector('textarea').value, '');
  assert.deepEqual(ui.requests.filter(r => r.method === 'desktop').map(r => r.body.op), ['read', 'send', 'read']);
});

test('desktop panel: no mutation until an owner-bound read has completed', async t => {
  const ui = mounted(t);
  await ui.answer(snap);
  const field = send(ui, '过早提交');
  assert.equal(rpcRequests(ui.requests).length, 2);
  await ui.answer(reply({ state: 'ready', messages: [user('不可信')], turn: '' }));
  assert.equal(field.disabled, true);
  assert.equal(field.value, '');
  assert.doesNotMatch(words(ui.root), /不可信/);
  assert.match(words(find(ui, 'wh-desk-notice')), /桌面连接已变化/);
  send(ui, '禁止提交');
  assert.equal(rpcRequests(ui.requests).length, 2);
});

test('desktop panel: a change of owner discards both histories and the draft without replay', async t => {
  for (const mode of ['send', 'stop', 'clear', 'read', 'poll', 'mismatch', 'denied']) {
    const ui = await enter(t, snap, frame('ready', [user('上一账户发言'), model('旧答复')]));
    const field = write(ui, '旧草稿');
    const { view } = ui.requests.at(-1).body;
    if (mode === 'read') ui.press('重新读取桌面对话');
    else if (mode === 'clear') {
      ui.press('清空桌面对话');
      ui.press('确认清空');
    } else {
      send(ui, '旧提问');
      if (mode === 'stop' || mode === 'poll') {
        await ui.answer(frame('streaming', [user('旧提问')], ui.requests.at(-1).body.turn));
        write(ui, '旧草稿');
        if (mode === 'stop') ui.press('停止生成');
        else ui.advance(160);
      }
    }
    const payload = ui.requests.at(-1).body;
    if (mode === 'read' || mode === 'poll') assert.deepEqual(payload, { op: 'read', view });
    else assert.equal(payload.epoch, ownerEpoch);
    const count = ui.requests.length;
    const next = 'f'.repeat(32);
    if (['read', 'poll', 'mismatch'].includes(mode)) {
      await ui.answer(reply({ ...frame('ready', [model('新主人消息')]).value, epoch: next }));
    } else await ui.answer({ ok: false, error: { code: mode === 'denied' ? 'denied' : 'session-changed' } });
    ui.advance(500);
    assert.equal(ui.requests.length, count);
    assert.equal(field.disabled, true);
    assert.equal(field.value, '');
    assert.doesNotMatch(words(ui.root), /上一账户发言|旧答复|旧提问|新主人消息/);
    assert.match(words(find(ui, 'wh-desk-notice')), mode === 'denied' ? /主人身份/ : /桌面连接已变化/);
    ui.press('重新读取');
    assert.deepEqual(ui.requests.at(-1).body, { op: 'read', view });
    await ui.answer(reply({ ...frame().value, epoch: next }));
    assert.equal(field.value, '');
    send(ui, '新草稿');
    assert.equal(ui.requests.at(-1).body.text, '新草稿');
    assert.equal(ui.requests.at(-1).body.epoch, next);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('desktop panel: 320px offline recovery works without refocusing or carrying a draft to another owner', async t => {
  const { page, button, calls, errors } = await openWorkspace(t, client);
  const workspace = page.locator('.wh-workspace');
  const field = page.locator('.wh-desktop-form textarea');
  const reload = page.getByRole('button', { name: '重新读取桌面对话', exact: true });
  const epoch = '7'.repeat(32);
  let next = reply({ ...frame('ready', [user('上次的问题'), model('上次的回复')]).value, epoch });
  const requests = [];
  await page.exposeFunction('runDesktop', request => { requests.push(request); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('刷新').click();
  await page.getByText('上次的回复', { exact: true }).waitFor();
  for (const owner of [epoch, 'f'.repeat(32)]) {
    const draft = owner === epoch ? '保留这段草稿' : '不能带给下一位主人';
    await field.fill(draft);
    const count = requests.length;
    const removed = await field.evaluate(input => {
      window.dispatchEvent(new Event('offline'));
      return input.value === '' && !/上次的回复|本次回复/.test(document.querySelector('.wh-workspace').innerText);
    });
    assert.equal(removed, true);
    assert.match(await workspace.innerText(), /断开|断线|中断|离线|连接已丢失/);
    await reload.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    assert.equal(await reload.isVisible(), true);
    assert.equal(requests.length, count);
    assert.ok(await workspace.evaluate(el => el.scrollWidth <= el.clientWidth));
    next = reply({ ...frame('ready', [model(owner === epoch ? '本次回复' : '新会话回复')]).value, epoch: owner });
    await reload.press('Enter');
    if (owner === epoch) await page.getByText('本次回复', { exact: true }).waitFor();
    else await page.getByText(/新会话回复|桌面连接已变化/).first().waitFor();
    assert.equal(await field.inputValue(), owner === epoch ? draft : '');
    assert.doesNotMatch(await workspace.innerText(), /上次的问题|上次的回复|不能带给下一位主人/);
  }
  assert.ok(requests.every(request => request.op === 'read'));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('desktop panel: native light and dark views at desktop and 320px, keyboard menus and responsive streaming', async t => {
  const { page, button, calls, errors } = await openWorkspace(t, client);
  const requests = [], epoch = '7'.repeat(32);
  const response = (state, messages, turn) => reply({ ...frame(state, messages, turn).value, epoch });
  let live;
  await page.exposeFunction('runDesktop', payload => {
    requests.push(payload);
    if (payload.op === 'send') {
      live = response('streaming', [user(payload.text)], payload.turn);
      return live;
    }
    if (payload.op === 'stop') live = response('stopped', [live.value.messages[0], model('阅读测试段落。\n\n'.repeat(32) + '| 天数 | 时间 |\n| --- | --- |\n| 周三 | 十分钟 |\n\n已接收一段文字')]);
    return live || response('ready', []);
  });
  await button('刷新').click();
  const field = page.locator('.wh-desktop-form textarea');
  const workspace = page.locator('.wh-workspace');
  const fits = async () => {
    assert.ok(await workspace.evaluate(el => el.clientWidth >= el.scrollWidth));
    assert.ok(await page.locator('.wh-dock').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1;
    }));
  };
  await page.setViewportSize({ width: 1220, height: 800 });
  await button('理清思路').press('Enter');
  assert.match(await field.inputValue(), /理清思路/);
  assert.equal(requests.filter(r => r.op === 'send').length, 0);
  await fits();
  const light = await workspace.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''));
  assert.notEqual(await workspace.evaluate(el => getComputedStyle(el).backgroundColor), light);
  await page.setViewportSize({ width: 320, height: 740 });
  await fits();
  await field.fill('请一段一段写');
  await field.press('Shift+Enter');
  assert.match(await field.inputValue(), /\n/);
  await field.press('Enter');
  await button('停止生成').waitFor();
  await field.fill('下一条草稿');
  await button('停止生成').click();
  await page.getByText('已接收一段文字', { exact: true }).waitFor();
  assert.ok(await page.locator('.wh-desk-log table td').first().evaluate(el =>
    getComputedStyle(el).color === getComputedStyle(el.closest('.wh-markdown')).color));
  const log = page.locator('.wh-desk-log');
  const atEnd = () => page.waitForFunction(() => {
    const el = document.querySelector('.wh-desk-log');
    return el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop < 2;
  });
  await atEnd();
  await page.setViewportSize({ width: 320, height: 590 });
  await atEnd();
  await log.evaluate(el => new Promise(resolve => {
    el.addEventListener('scroll', () => requestAnimationFrame(() => resolve(true)), { once: true });
    el.scrollTop = 0;
  }));
  await page.setViewportSize({ width: 320, height: 740 });
  await log.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  assert.equal(await log.evaluate(el => el.scrollTop), 0);
  await fits();
  assert.equal(await field.inputValue(), '下一条草稿');
  await page.locator('.wh-more>summary').press('Enter');
  await button('记忆管理').press('Enter');
  assert.equal(await page.locator('.wh-more[open]').count(), 0);
  await button('与我对话').press('Enter');
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea')?.value === '下一条草稿');
  await fits();
  assert.equal(requests.filter(r => r.op === 'send').length, 1);
  assert.equal(requests.filter(r => r.op === 'stop').length, 1);
  assert.ok(requests.every(req => req.op === 'read' ? !Object.hasOwn(req, 'epoch') : req.epoch === epoch));
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
