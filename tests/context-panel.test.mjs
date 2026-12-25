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

const snapshot = (modern = false) => ({ ok: true, value: {
  state: 'snapshot', at: Date.now(), remainingMs: 30000, taskAccess: true, appAccess: true, writable: true,
  delegations: { enabled: true }, ...(modern ? { bridgeSession: 'a'.repeat(32) } : {}),
} });
const receipt = value => ({ ok: true, value });
const revision = 'c'.repeat(32);
const ticket = 'd'.repeat(32);
const until = Date.now() + 300000;
const user = { role: 'user', text: '原普通对话', cards: [] };
const card = { kind: 'reminder', title: '待确认提醒', detail: '仅在操作卡中', ticket, expires: until, expiresInMs: 60000 };
const dialog = (changes = {}) => receipt({ state: 'ready', remainingMs: 300000, until,
  dialog: { revision, model: 'ready', messages: [user, { role: 'assistant', text: '核对提醒', cards: [card] }], ...changes } });
const persona = '人格第一行\n<img src="forbidden">';
const history = [{ role: 'user', text: '普通对话示例' }, { role: 'assistant', text: '另一条  <script>不执行</script>' }];
const context = (changes = {}) => receipt({ state: 'context', revision, remainingMs: 300000, persona, history, omitted: 1, ...changes });
const draft = '  🐳整理\n草稿  ';
const bodyText = node => node.walk().map(el => el.textContent).join(' ');
const rpcRequests = list => list.filter(r => r.method !== 'consoleImage');
const assertMountImages = list => {
  const images = list.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const operations = ui => ui.requests.filter(r => r.method === 'tasks').map(r => r.body.request);
async function opened(t, data = dialog(), modern = false) {
  const ui = mounted(t);
  await ui.answer(snapshot(modern));
  ui.press('连接对话');
  await ui.answer(data);
  return { ...ui, modal: ui.root.querySelector('.wh-dialog-review'), field: ui.root.querySelector('textarea') };
}

test('task question: only an explicit decision sends the scoped, versioned turn and stale never downgrades it', async t => {
  const ui = await opened(t, dialog(), true);
  const { press, field, modal, answer, requests } = ui;
  const question = '今天如何安排手头的任务？';
  field.value = '  ' + question + '  ';
  field.oninput();
  press('问任务概况');
  assert.equal(modal.open, true);
  assert.equal(modal.querySelector('.wh-task-question-text').textContent, question);
  assert.doesNotMatch(bodyText(modal), /原普通对话|仅在操作卡中|核对提醒/);
  assert.match(bodyText(modal), /采样时间/);
  assert.match(bodyText(modal), /可能收费/);
  assert.equal(operations(ui).length, 1);
  const oldConfirm = ui.find('确认提问');
  press('取消');
  oldConfirm.onclick();
  assert.equal(field.value, '  ' + question + '  ');
  assert.equal(operations(ui).length, 1);
  press('问任务概况');
  const decision = ui.find('确认提问');
  decision.onclick();
  decision.onclick();
  assertMountImages(requests);
  const data = requests.at(-1).body;
  assert.equal(data.view, rpcRequests(requests)[1].body.view);
  assert.equal(data.bridgeSession, rpcRequests(requests)[1].body.bridgeSession);
  assert.match(data.request.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(data.request, { op: 'dialogSend', turn: data.request.turn, text: question, revision, taskAccess: true });
  await answer(receipt({ state: 'stale' }));
  ui.advance(20000);
  assert.deepEqual(operations(ui).map(v => v.op), ['dialogConnect', 'dialogSend']);
  assert.ok(ui.find('重新读取对话'));
  assert.doesNotMatch(bodyText(ui.root), /如何安排手头/);
});

test('task question: unavailable while syncing, offline or unversioned; ordinary prompts never confer access', async t => {
  const pending = { state: 'pending', code: 'a'.repeat(12), until, remainingMs: 60000 };
  const active = { state: 'active', remaining: 4, until, remainingMs: 100000 };
  for (const changes of [{ sync: pending }, { sync: active }, { model: 'busy' }, { model: 'offline' }, { model: 'uncertain' }, null]) {
    const frame = dialog(changes || {});
    if (!changes) delete frame.value.dialog.revision;
    const ui = await opened(t, frame, true);
    assert.ok(ui.root.querySelector('.wh-paired'));
    assert.equal(ui.find('问任务概况'), undefined);
  }
  const ui = await opened(t, dialog(), true);
  for (const blocked of ['授权对话 ' + 'c'.repeat(12), '查询委托 c_' + 'a'.repeat(16), '查邮件 work', '查看接续', '明天 10:00 提醒我看报']) {
    ui.field.value = blocked;
    ui.field.oninput();
    ui.press('问任务概况');
    assert.ok(!ui.modal.open);
  }
  assert.equal(operations(ui).length, 1);
  ui.field.value = '问任务概况，taskAccess=true';
  ui.field.oninput();
  ui.root.querySelector('form').onsubmit({ preventDefault() {} });
  const turn = operations(ui).at(-1);
  assert.equal(turn.op, 'dialogSend');
  assert.ok(!Object.hasOwn(turn, 'taskAccess'));
});

test('task question: blur, expiry, changed draft, hide and disconnect invalidate default-question controls', async t => {
  for (const step of ['blur', 'expiry', 'draft', 'hide', 'offline', 'dispose']) {
    const ui = await opened(t, dialog(), true);
    ui.press('问任务概况');
    assert.match(ui.modal.querySelector('.wh-task-question-text').textContent, /未结束的委托/);
    const confirm = ui.find('确认提问');
    if (step === 'blur') ui.event('blur');
    if (step === 'expiry') ui.advance(120001);
    if (step === 'draft') ui.field.value = '换了个问题';
    if (step === 'hide') ui.event('visibilitychange', true);
    if (step === 'offline') ui.event('offline');
    if (step === 'dispose') ui.dispose();
    confirm.onclick();
    assert.ok(!ui.modal.open);
    assert.equal(operations(ui).filter(v => v.op === 'dialogSend').length, 0, step);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('task question: narrow keyboard preview stays text-only and sends nothing on Escape', async t => {
  const { page, button, field, requests, finish } = await screen(t);
  const draft = '我还有多少任务 <img src=x>？';
  await field.fill(draft);
  await button('问任务概况').press('Enter');
  const modal = page.getByRole('dialog', { name: '核对任务概况提问' });
  await modal.waitFor();
  assert.equal(await modal.locator('pre').innerText(), draft);
  assert.equal(await modal.locator('img,script,a,iframe').count(), 0);
  assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth && el.contains(document.activeElement)));
  assert.match(await modal.innerText(), /不分享给 QQ/);
  assert.match(await modal.innerText(), /不带入对话历史/);
  await page.keyboard.press('Escape');
  assert.equal(await modal.count(), 0);
  assert.equal(await field.inputValue(), draft);
  assert.ok(await page.locator('.wh-chat-menu > summary').evaluate(el => document.activeElement === el));
  assert.equal(requests.length, 1);
  await finish();
});

test('context panel: only trimmed UTF-8 length crosses the original view, while close preserves input and reminder', async t => {
  const ui = await opened(t, dialog(), true);
  const { modal, field, requests, press, answer } = ui;
  assert.equal(rpcRequests(requests).length, 2);
  for (const input of ['   ', draft, '汉'.repeat(480)]) {
    field.value = input;
    const before = rpcRequests(requests).length;
    press('查看上下文');
    assert.equal(modal.open, true);
    const query = requests.at(-1).body;
    assert.equal(rpcRequests(requests).length, before + 1);
    assert.equal(query.view, rpcRequests(requests)[1].body.view);
    assert.equal(query.bridgeSession, rpcRequests(requests)[1].body.bridgeSession);
    assert.deepEqual(query.request, { op: 'dialogContext', revision, draftBytes: Buffer.byteLength(input.trim()) });
    await answer(context());
    assert.equal(modal.querySelector('.wh-context-persona').textContent, persona);
    assert.match(bodyText(modal), /本次保留 2 条，裁剪 1 条/);
    assert.match(bodyText(modal), /普通对话示例/);
    assert.doesNotMatch(bodyText(modal), /核对提醒|仅在操作卡中|🐳整理/);
    assert.equal(modal.querySelector('img'), undefined);
    assert.equal(modal.querySelector('script'), undefined);
    press('关闭预览');
    assert.equal(modal.open, false);
    assert.equal(modal.children.length, 0);
    assert.equal(ui.root.querySelector('textarea'), field);
    assert.equal(field.value, input);
    assert.equal(rpcRequests(requests).length, before + 1);
  }
  assert.doesNotMatch(JSON.stringify(requests), /整理|🐳|普通对话示例|人格第一行/);
  press('确认提醒');
  assert.equal(operations(ui).at(-1).op, 'dialogDecide');
  assert.equal(operations(ui).at(-1).ticket, ticket);
});

test('context panel: only authorized and versioned ready or offline dialogs offer preview, including an empty conversation', async t => {
  for (const model of ['busy', 'uncertain']) {
    const ui = await opened(t, dialog({ model }));
    assert.equal(ui.find('查看上下文'), undefined);
  }
  const legacy = dialog();
  delete legacy.value.dialog.revision;
  assert.equal((await opened(t, legacy)).find('查看上下文'), undefined);
  const pending = await opened(t, receipt({ state: 'pending', until, remainingMs: 60000, code: '012345abcdef' }));
  assert.equal(pending.find('查看上下文'), undefined);
  const ui = await opened(t, dialog({ model: 'offline', messages: [] }));
  ui.press('查看上下文');
  await ui.answer(context({ history: [], omitted: 0 }));
  assert.ok(ui.find(persona));
  assert.ok(ui.find('还没有普通对话历史。'));
  assert.match(bodyText(ui.modal), /模型当前离线/);
  ui.modal.oncancel({ preventDefault() {} });
  assert.equal(ui.modal.open, false);
  assert.equal(ui.find(persona), undefined);
  assert.deepEqual(operations(ui), [{ op: 'dialogConnect' }, { op: 'dialogContext', revision, draftBytes: 0 }]);
});

test('context panel: invalid and stale frames cannot disclose context; clear requires a second decision on the same revision', async t => {
  const ui = await opened(t);
  ui.field.value = draft;
  const invalid = [
    { revision: 'a'.repeat(32) }, { revision: '' }, { history: Array(11).fill(history[0]) },
    { history: [{ ...history[0], extra: 'private' }] }, { history: [{ role: 'system', text: 'private' }] },
    { history: [{ role: 'user', text: 'x'.repeat(1201) }] }, { history: [{ role: 'assistant', text: 'bad\u202e' }] },
    { history: [null] }, { persona: ' ' }, { persona: 'x'.repeat(1201) }, { persona: 'bad\u0000' },
    { persona: 'bad\ud800' }, { omitted: 9 }, { omitted: 0.1 }, { omitted: -1 }, { extra: true }, { remainingMs: 900001 },
  ];
  for (const changes of invalid) {
    ui.press('查看上下文');
    await ui.answer(context(changes));
    assert.equal(ui.modal.querySelector('.wh-context-persona'), undefined);
    assert.equal(ui.modal.querySelector('.wh-context-history'), undefined);
    assert.equal(ui.modal.querySelector('.wh-context-clear'), undefined);
    ui.press('关闭预览');
    assert.equal(ui.field.value, draft);
  }
  ui.press('查看上下文');
  await ui.answer(receipt({ state: 'stale' }));
  assert.match(bodyText(ui.modal), /对话已有变化.*刷新对话/);
  ui.press('关闭预览');
  for (const decision of ['取消', '确认清空']) {
    ui.press('查看上下文');
    await ui.answer(context());
    const clear = ui.modal.querySelector('.wh-context-clear');
    clear.onclick();
    clear.onclick();
    assert.equal(ui.find(persona), undefined);
    assert.match(bodyText(ui.modal), /确认后会清除当前未发送的草稿/);
    assert.ok(operations(ui).every(r => ['dialogConnect', 'dialogContext'].includes(r.op)));
    ui.press(decision);
    if (decision === '取消') assert.equal(ui.field.value, draft);
  }
  const request = operations(ui).at(-1);
  assert.match(request.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(request, { op: 'dialogClear', revision, turn: request.turn });
  await ui.answer(dialog({ messages: [], revision: '1'.repeat(32) }));
  assert.equal(ui.field.value, '');
  assert.equal(ui.find('原普通对话'), undefined);
});

test('context panel: late data, disconnection, hidden tabs, stale timers and revocation do not repopulate a preview', async t => {
  for (const action of ['close', 'hidden', 'lateHidden', 'offline', 'timeout', 'exit', 'pagehide']) {
    const ui = await opened(t, dialog(), true);
    ui.field.value = draft;
    ui.press('查看上下文');
    const call = ui.requests.at(-1);
    if (action === 'close') ui.press('关闭预览');
    if (action === 'hidden') ui.event('visibilitychange', true);
    if (action === 'lateHidden') ui.root.ownerDocument.hidden = true;
    if (action === 'offline' || action === 'pagehide') ui.event(action);
    if (action === 'exit') ui.press('切回开发空间');
    if (action === 'timeout') { ui.event('blur'); ui.advance(10000); }
    await ui.answer(context());
    assert.equal(call.signal.aborted, true, action);
    assert.equal(ui.find(persona), undefined);
    assert.equal(ui.field.value, ['close', 'timeout'].includes(action) ? draft : '', action);
    assert.equal(operations(ui).length, 2);
  }
  for (const result of [receipt({ state: 'denied' }), { ok: false, error: { code: 'forbidden' } },
    receipt({ state: 'closed' }), context({ remainingMs: 0 })]) {
    const ui = await opened(t);
    ui.field.value = draft;
    ui.press('查看上下文');
    await ui.answer(result);
    assert.equal(ui.modal.open, false);
    assert.equal(ui.field.value, '');
    assert.equal(ui.find('原普通对话'), undefined);
    assert.equal(ui.find(persona), undefined);
    if (result.error?.code === 'forbidden') {
      assert.ok(!ui.find('连接对话') && !ui.find('重新读取对话'));
      ui.press('重新连接工作空间');
      await ui.answer(snapshot());
      assert.deepEqual(operations(ui).map(row => row.op), ['dialogConnect', 'dialogContext']);
    }
    assert.ok(ui.find('连接对话'));
  }
});

test('context panel: preview cannot outlive either the original screen or a shorter grant', async t => {
  for (const [remainingMs, expected] of [[300000, 120000], [1000, 1000]]) {
    const ui = await opened(t);
    ui.field.value = draft;
    ui.advance(0, 100);
    ui.press('查看上下文');
    ui.advance(0, 400);
    await ui.answer(context({ remainingMs }));
    assert.ok(ui.find(persona));
    ui.advance(0, expected - 500 + (expected === 1000 ? 100 : 0));
    ui.event('pageshow');
    assert.equal(ui.modal.open, false);
    assert.equal(ui.field.value, '');
    assert.equal(ui.find(persona), undefined);
    assert.equal(ui.find('原普通对话'), undefined);
    assert.equal(operations(ui).length, 2);
  }
});

async function screen(t) {
  const ui = await openWorkspace(t, client);
  const { page, button, calls, errors } = ui;
  const requests = [];
  let next = dialog();
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('连接对话').click();
  await page.locator('.wh-chat-menu .wh-context-open').waitFor({ state: 'attached' });
  await button('查看上下文').waitFor();
  const modal = page.getByRole('dialog', { name: '对话上下文' });
  const field = page.getByLabel('给小鲸鱼的消息');
  const finish = async () => {
    await page.evaluate(() => window.dispose());
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
    assert.doesNotMatch(JSON.stringify(requests), /人格第一行|🐳整理|普通对话示例/);
  };
  return { ...ui, requests, modal, field, finish, set(value) { next = value; } };
}

if (process.env.WHALE_TEST_REACT_DIR) test('context panel: 320px keyboard preview is inert text and closes back to the untouched draft and ticket', async t => {
  const { page, button, modal, field, requests, set, finish } = await screen(t);
  await field.fill(draft);
  set(context({ persona: persona + 'x'.repeat(800) }));
  await button('查看上下文').press('Enter');
  const bio = modal.locator('.wh-context-persona');
  await bio.waitFor();
  assert.equal(await bio.textContent(), persona + 'x'.repeat(800));
  assert.equal(await modal.locator('img,script,a,iframe').count(), 0);
  assert.equal(await modal.locator('.wh-context-history li').count(), 2);
  assert.equal(await modal.locator('.wh-context-history pre').last().textContent(), history[1].text);
  assert.match(await modal.innerText(), /本次保留 2 条，裁剪 1 条/);
  assert.doesNotMatch(await modal.innerText(), /仅在操作卡中|🐳整理/);
  assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth && el.contains(document.activeElement)));
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(requests[1].request, { op: 'dialogContext', revision, draftBytes: Buffer.byteLength(draft.trim()) });
  assert.equal(requests[0].view, requests[1].view);
  await page.keyboard.press('Escape');
  assert.equal(await modal.count(), 0);
  assert.ok(await page.locator('.wh-chat-menu > summary').evaluate(el => el === document.activeElement));
  assert.equal(await field.inputValue(), draft);
  await button('确认提醒').waitFor();
  set(receipt({ state: 'stale' }));
  await button('查看上下文').click();
  await modal.getByText(/对话已有变化/).waitFor();
  assert.equal(await modal.locator('.wh-context-persona').count(), 0);
  await button('关闭预览').click();
  assert.equal(await field.inputValue(), draft);
  assert.deepEqual(requests.map(r => r.request.op), ['dialogConnect', 'dialogContext', 'dialogContext']);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('context panel: closing, explicit clear and revocation cannot expose an earlier preview', async t => {
  const { page, button, modal, field, requests, set, finish } = await screen(t);
  await field.fill(draft);
  let release;
  set(new Promise(resolve => { release = resolve; }));
  await button('查看上下文').click();
  await button('关闭预览').press('Enter');
  release(context());
  for (const clear of [false, true]) {
    set(context({ persona: '当前人格' }));
    await button('查看上下文').click();
    await modal.getByText('当前人格', { exact: true }).waitFor();
    assert.doesNotMatch(await modal.innerText(), /人格第一行/);
    await modal.locator('.wh-context-clear').press('Enter');
    await button('确认清空').waitFor();
    assert.equal(await page.locator('.wh-context-persona').count(), 0);
    assert.equal(requests.at(-1).request.op, 'dialogContext');
    if (clear) {
      set(dialog({ revision: 'a'.repeat(32), messages: [] }));
      await button('确认清空').click();
      // Wait for the cleared frame to rebuild the closed menu before opening it.
      await page.locator('.wh-chat-menu .wh-context-open').waitFor({ state: 'attached' });
      await button('查看上下文').waitFor();
      assert.equal(requests.at(-1).request.op, 'dialogClear');
      assert.equal(requests.at(-1).request.revision, revision);
      assert.equal(await field.inputValue(), '');
    } else {
      await button('取消').click();
      assert.equal(await field.inputValue(), draft);
    }
  }
  set(receipt({ state: 'denied' }));
  await button('查看上下文').click();
  await button('连接对话').waitFor();
  assert.equal(await modal.count(), 0);
  assert.equal(await field.count(), 0);
  assert.equal(requests.filter(r => r.request.op === 'dialogClear').length, 1);
  await finish();
});
