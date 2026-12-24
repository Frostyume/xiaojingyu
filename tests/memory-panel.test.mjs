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
  const requests = [], downloads = [], urls = new Map(), revoked = [];
  let serial = 0;
  const blobUrls = {
    createObjectURL(blob) { const id = 'blob:test-' + (++serial); urls.set(id, blob); return id; },
    revokeObjectURL(id) { revoked.push(id); urls.delete(id); },
  };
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
    click() {
      if (this.tag !== 'a' || !urls.has(this.href) || doc.blockDownload) throw new Error('blocked');
      downloads.push({ name: this.download, blob: urls.get(this.href) });
    }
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
  vm.runInNewContext(client, { window: win, Blob, URL: blobUrls, AbortController, TextEncoder, Date: class extends Date { static now() { return time; } },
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
  return { root, find, press, answer, requests, downloads, urls, revoked, advance, event, dispose, selected: () => selected };
}

const snapshot = (modern = false) => ({ ok: true, value: {
  state: 'snapshot', at: Date.now(), remainingMs: 30000, taskAccess: true, appAccess: true, writable: true,
  delegations: { enabled: true }, ...(modern ? { bridgeSession: 'a'.repeat(32) } : {}),
} });
const receipt = value => ({ ok: true, value });
const now = Date.now(), day = 86400000;
const revision = 'b'.repeat(32), changed = 'c'.repeat(32), code = '012345abcdef';
const pending = (parts = {}) => receipt({ state: 'pending', code, until: now + 120000, remainingMs: 120000, ...parts });
const record = { id: '1'.repeat(32), kind: 'event', sensitivity: 'private', text: '周末模拟安排 <img>',
  createdAt: now, updatedAt: now, expiresAt: now + day * 7 };
const another = { ...record, id: '2'.repeat(32), text: '另一条合成材料' };
const ready = (items = [record, another], parts = {}) => receipt({ state: 'ready', revision,
  until: now + 900000, remainingMs: 30000, outcome: 'current', items, ...parts });
const reply = (parts = {}) => receipt({ state: 'answer', text: '单次答复\n<script>纯文本</script>', remainingMs: 5000, ...parts });
const ops = ui => ui.requests.filter(r => r.method === 'tasks').map(r => r.body.request);
const taskRequests = target => target.filter(r => r.method === 'tasks');
const area = ui => ui.root.querySelector('.wh-memory');
const field = ui => area(ui).querySelector('textarea');
const text = ui => area(ui).walk().map(el => el.textContent).join(' ');
const rows = ui => area(ui).walk().filter(el => el.className === 'wh-memory-row');
async function enter(t, modern = false) {
  const ui = mounted(t);
  await ui.answer(snapshot(modern));
  ui.press('记忆管理');
  assert.deepEqual(ops(ui), []);
  ui.press('连接私人记忆');
  return ui;
}
async function opened(t, frame = ready(), modern = false) {
  const ui = await enter(t, modern);
  await ui.answer(pending());
  ui.press('检查记忆授权');
  await ui.answer(frame);
  return ui;
}
function ask(ui, index = 0) {
  rows(ui)[index].walk().find(el => el.textContent === '单次提问').onclick();
  field(ui).value = '  如何安排？  ';
  ui.press('核对提问');
  ui.press('确认提问');
}

test('memory panel: independent views and explicit grant, no automatic read or cross-link to preferences and bookmarks', async t => {
  const ui = await enter(t, true);
  const { press, requests, answer } = ui;
  const mountImages = requests.filter(r => r.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
  await answer(pending());
  assert.ok(ui.find('授权记忆 ' + code));
  const view = requests.at(-1).body.view;
  assert.match(view, /^[a-f0-9]{32}$/);
  press('连接对话偏好');
  await answer(pending({ code: 'aaaabbbbcccc' }));
  press('连接阅读清单');
  await answer(pending({ code: 'ddddeeeeffff' }));
  assert.equal(new Set(taskRequests(requests).map(r => r.body.view)).size, 3);
  assert.doesNotMatch(text(ui), /aaaabbbbcccc|ddddeeeeffff/);
  press('检查记忆授权');
  assert.equal(requests.at(-1).body.view, view);
  await answer(ready());
  assert.match(text(ui), /主人在 DSH 确认保存/);
  assert.equal(area(ui).querySelector('.wh-memory-status').textContent, '请勿录入密码或密钥。 2 / 8 条');
  assert.match(text(ui), /到期（本机时间）/);
  assert.ok(ui.find(record.text));
  assert.equal(rows(ui).length, 2);
  assert.equal(area(ui).querySelector('img'), undefined);
  assert.ok(ui.find('授权偏好 aaaabbbbcccc'));
  assert.ok(ui.find('授权阅读清单 ddddeeeeffff'));
  press('断开记忆');
  await answer(receipt({ state: 'closed' }));
  assert.equal(rows(ui).length, 0);
  assert.ok(ui.find('授权偏好 aaaabbbbcccc'));
  assert.ok(ui.find('授权阅读清单 ddddeeeeffff'));
  assert.deepEqual(ops(ui), [{ op: 'memoryConnect' }, { op: 'preferenceConnect' }, { op: 'readingConnect' },
    { op: 'memoryRead' }, { op: 'memoryClose' }]);
  assert.ok(taskRequests(requests).every(r => r.body.bridgeSession === 'a'.repeat(32)));
  assert.doesNotMatch(JSON.stringify(requests), /模拟安排|合成材料|aaaabbbbcccc|012345abcdef/);
});

test('memory panel: save, edit and forget only after review, scoped to the correct id, revision and single-use turn', async t => {
  const ui = await opened(t, ready([]));
  const { press, answer, requests } = ui;
  const turns = new Set();
  const confirmed = (label, expected) => {
    const count = requests.length;
    const submit = ui.find(label);
    submit.onclick();
    submit.onclick();
    assert.equal(requests.length, count + 1);
    const { turn, ...body } = ops(ui).at(-1);
    assert.deepEqual(body, expected);
    assert.match(turn, /^[0-9a-f]{32}$/);
    assert.ok(!turns.has(turn));
    turns.add(turn);
    assert.equal(requests.at(-1).body.view, taskRequests(requests)[0].body.view);
    assert.doesNotMatch(text(ui), /模拟安排|新的内容/);
  };
  press('新建记忆');
  const [kind, level, days] = area(ui).querySelectorAll('select');
  assert.equal(kind.value, 'fact');
  assert.equal(level.value, 'private');
  assert.equal(days.value, '7');
  kind.value = 'event';
  const original = field(ui);
  original.value = '  ' + record.text + '  ';
  press('核对保存');
  assert.equal(original.value, '');
  assert.equal(ops(ui).length, 2);
  assert.ok(area(ui).querySelector('.wh-memory-review'));
  press('返回修改');
  assert.equal(field(ui).value, record.text);
  press('核对保存');
  confirmed('确认保存', { op: 'memorySave', revision, text: record.text, id: '', kind: 'event', sensitivity: 'private', days: 7 });
  await answer(ready([record], { outcome: 'saved', revision: changed }));
  assert.match(text(ui), /私人记忆已保存/);
  press('编辑');
  assert.equal(field(ui).value, record.text);
  assert.match(text(ui), /重新计算有效期/);
  const edit = area(ui).querySelectorAll('select');
  assert.deepEqual(edit.map(el => el.value), ['event', 'private', '7']);
  edit[0].value = 'fact';
  edit[2].value = '90';
  field(ui).value = '新的内容';
  press('核对保存');
  assert.match(text(ui), /覆盖原记忆/);
  confirmed('确认保存', { op: 'memorySave', revision: changed, text: '新的内容', id: record.id, kind: 'fact', sensitivity: 'private', days: 90 });
  await answer(ready([{ ...record, kind: 'fact', text: '新的内容', expiresAt: now + day * 90 }], { outcome: 'saved' }));
  press('忘记');
  press('取消');
  assert.equal(ops(ui).length, 4);
  press('忘记');
  confirmed('确认忘记', { op: 'memoryForget', revision, id: record.id });
  await answer(ready([], { outcome: 'forgotten', revision: changed }));
  assert.match(text(ui), /已忘记/);
  assert.ok(ui.find('还没有私人记忆。'));
});

test('memory panel: ask binds only the selected record, does not send other memories or keep a model thread', async t => {
  const ui = await opened(t);
  ui.advance(0, 8000);
  rows(ui)[1].walk().find(el => el.textContent === '单次提问').onclick();
  assert.doesNotMatch(text(ui), /模拟安排/);
  assert.match(text(ui), /首次只发送问题.*失败不自动重试/);
  field(ui).value = ' 如何安排？ ';
  ui.press('核对提问');
  assert.ok(ui.find(another.text));
  assert.ok(ui.find('如何安排？'));
  assert.match(text(ui), /仅此次.*DSH 模型.*费用.*不写入对话/);
  assert.match(text(ui), /最多向 DSH 模型发送两次请求.*首次只发送问题/);
  assert.match(text(ui), /仅当模型请求记忆时.*核对授权.*选中的这一条私人记忆.*第二次请求/);
  assert.match(text(ui), /不提供其他记忆或对话历史.*失败不自动重试/);
  assert.equal(ops(ui).length, 2);
  const send = ui.find('确认提问');
  send.onclick();
  send.onclick();
  assert.equal(ops(ui).length, 3);
  const { turn, ...request } = ops(ui).at(-1);
  assert.match(turn, /^[a-f0-9]{32}$/);
  assert.deepEqual(request, { op: 'memoryAsk', access: 'selected-v1', id: another.id, revision, text: '如何安排？' });
  assert.doesNotMatch(JSON.stringify(ui.requests), /模拟安排|合成材料/);
  assert.doesNotMatch(text(ui), /合成材料|如何安排/);
  ui.advance(0, 18000);
  await ui.answer(reply());
  assert.equal(area(ui).querySelector('.wh-memory-answer').textContent, reply().value.text);
  assert.equal(area(ui).querySelector('script'), undefined);
  assert.equal(rows(ui).length, 0);
  ui.advance(0, 4000);
  ui.event('focus');
  assert.equal(area(ui).querySelector('.wh-memory-answer'), undefined);
  assert.ok(ui.find('重新读取记忆'));
  assert.equal(ops(ui).length, 3);
});

test('memory panel: an older host cannot downgrade selected access or cause a retry', async t => {
  const ui = await opened(t);
  ask(ui);
  const rejected = ops(ui).at(-1);
  assert.equal(rejected.access, 'selected-v1');
  await ui.answer({ ok: false, error: { code: 'bad-request', message: 'bad-request', details: {} } });
  assert.match(text(ui), /核对 DSH 插件版本.*不会自动重试/);
  assert.doesNotMatch(text(ui), /模拟安排|合成材料|如何安排/);
  assert.equal(ui.find('确认提问'), undefined);
  ui.advance(10000);
  ui.event('focus');
  assert.deepEqual(ops(ui).map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryAsk']);
  ui.press('重新读取记忆');
  assert.deepEqual(ops(ui).at(-1), { op: 'memoryRead' });
  await ui.answer(ready([{ ...record, sensitivity: 'local' }], { revision: changed }));
  assert.equal(ui.find('单次提问'), undefined);
  assert.equal(ops(ui).length, 4);
});

test('memory panel: content, duration, size, state and output contracts reject malformed or unexpected data', async t => {
  for (const changes of [{ taskAccess: false }, { historyAccess: true }]) {
    const ui = mounted(t);
    await ui.answer(receipt({ ...snapshot().value, ...changes }));
    ui.press('记忆管理');
    assert.equal(area(ui), undefined);
    assert.deepEqual(ops(ui), []);
  }
  for (const bad of [pending({ remainingMs: 120001 }), pending({ code: 'test' }), pending({ extra: 'bad' }),
    ready([], { outcome: 'saved' }), ready([], { outcome: 'stale' })]) {
    const ui = await enter(t);
    await ui.answer(bad);
    assert.equal(rows(ui).length, 0);
    assert.equal(area(ui).querySelector('.wh-memory-code'), undefined);
  }
  // v232 免授权直连：非 collect 的 memoryConnect 直接返回 ready/current 是合法帧，应正常进入列表。
  {
    const empty = await enter(t);
    await empty.answer(ready([], { outcome: 'current' }));
    assert.equal(rows(empty).length, 0);
    assert.ok(empty.find('新建记忆'));
    assert.equal(area(empty).querySelector('.wh-memory-code'), undefined);
    const full = await enter(t);
    await full.answer(ready());
    assert.equal(rows(full).length, 2);
    assert.ok(full.find(record.text));
    assert.ok(full.find(another.text));
    assert.equal(area(full).querySelector('.wh-memory-code'), undefined);
    assert.doesNotMatch(text(full), /暂时无法核对私人记忆/);
  }
  // collect: 'draft-v1' 的 memoryConnect 仍只允许 pending；直接返回 ready() 必须被拒绝。
  {
    const ui = mounted(t);
    await ui.answer(snapshot());
    ui.press('记忆管理');
    area(ui).querySelector('.wh-memory-collect').checked = true;
    ui.press('连接私人记忆');
    assert.deepEqual(ops(ui).at(-1), { op: 'memoryConnect', collect: 'draft-v1' });
    await ui.answer(ready());
    assert.equal(rows(ui).length, 0);
    assert.equal(area(ui).querySelector('.wh-memory-code'), undefined);
    assert.match(text(ui), /暂时无法核对私人记忆/);
  }
  for (const bad of [ready([record, record]), ready([null]), ready(Array(9).fill(record)), ready([record], { extra: 'unsafe' }),
    ready([record], { revision: [] }), ready([record], { outcome: 'saved' }), ready([record], { remainingMs: 30001 }),
    ...[{ text: 'x'.repeat(241) }, { text: 'one\ntwo' }, { kind: 'constructor' }, { id: 'x'.repeat(32) },
      { sensitivity: 'unsafe' }, { sensitivity: undefined }, { sensitivity: 'toString' },
      { updatedAt: 0 }, { expiresAt: now + 3 * day }, { source: 'unsafe' }].map(change => ready([{ ...record, ...change }]))]) {
    const ui = await opened(t, bad);
    assert.doesNotMatch(text(ui), /unsafe|模拟安排|合成材料/);
    assert.equal(rows(ui).length, 0);
    assert.equal(ui.find('新建记忆'), undefined);
  }
  const ui = await opened(t, ready(Array.from({ length: 8 }, (_, i) => ({ ...record, id: String(i).repeat(32) }))));
  assert.equal(rows(ui).length, 8);
  assert.equal(ui.find('新建记忆'), undefined);
  for (const [label, next, size] of [['编辑', '核对保存', 240], ['单次提问', '核对提问', 160]]) {
    ui.press(label);
    for (const v of ['', '  ', 'x\ty', 'x\n', 'x\u2028y', '\ud800', '无\u200b效', 'a'.repeat(size + 1)]) {
      field(ui).value = v;
      ui.press(next);
      assert.equal(area(ui).querySelector('.wh-memory-review'), undefined);
    }
    field(ui).value = 'a'.repeat(size);
    ui.press(next);
    assert.ok(area(ui).querySelector('.wh-memory-review'));
    ui.press('取消');
  }
  assert.equal(ops(ui).length, 2);
});

test('memory panel: revoked links reconnect explicitly while busy and stale never replay or acknowledge an action', async t => {
  for (const failure of [{ ok: false, error: { code: 'denied' } }, receipt({ state: 'denied' }), receipt({ state: 'unconfigured' })]) {
    for (const label of ['断开记忆', '刷新记忆', '确认忘记']) {
      const ui = await opened(t);
      const original = taskRequests(ui.requests)[0].body.view;
      if (label === '确认忘记') ui.press('忘记');
      ui.press(label);
      await ui.answer(failure);
      assert.equal(rows(ui).length, 0);
      assert.equal(ui.find('重新读取记忆'), undefined);
      assert.equal(ops(ui).length, 3);
      ui.press('连接私人记忆');
      assert.notEqual(ui.requests.at(-1).body.view, original);
      await ui.answer(pending());
      ui.press('检查记忆授权');
      await ui.answer(ready([another]));
      assert.equal(ui.find(record.text), undefined);
      assert.ok(ui.find(another.text));
    }
  }
  const denied = await opened(t);
  denied.advance(900001);
  denied.press('重新读取记忆');
  await denied.answer({ ok: false, error: { code: 'denied' } });
  denied.press('刷新记忆入口');
  await denied.answer(snapshot());
  denied.press('连接私人记忆');
  assert.notEqual(denied.requests.at(-1).body.view, taskRequests(denied.requests)[0].body.view);
  const ui = await opened(t);
  ui.press('刷新记忆');
  await ui.answer({ ok: false, error: { code: 'busy' } });
  assert.equal(ui.find('连接私人记忆'), undefined);
  ui.press('重新读取记忆');
  assert.equal(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
  await ui.answer(ready());
  ui.press('忘记');
  ui.press('确认忘记');
  await ui.answer(ready([another], { revision: changed, outcome: 'stale' }));
  assert.match(text(ui), /记忆已变化/);
  assert.ok(ui.find(another.text));
  assert.equal(ui.find(record.text), undefined);
  assert.equal(ops(ui).filter(r => r.op === 'memoryForget').length, 1);
});

test('memory panel: unconfigured storage and model failures show no content and never auto-retry', async t => {
  const blocked = await enter(t);
  await blocked.answer(receipt({ state: 'unconfigured' }));
  assert.match(text(blocked), /WHALE_MEMORY_KEY_FILE/);
  assert.ok(blocked.find('连接私人记忆'));
  assert.equal(field(blocked), undefined);
  for (const response of [
    receipt({ state: 'offline' }), receipt({ state: 'unavailable' }), receipt({ state: 'invalid' }),
    reply({ text: 'x'.repeat(1201) }), reply({ text: '' }), reply({ text: 'bad\u202e' }),
    reply({ extra: 'unsafe' }), reply({ remainingMs: 30001 }), reply({ remainingMs: 0 }),
    receipt({ state: 'reference', text: 'unsafe' }),
  ]) {
    const ui = await opened(t);
    ask(ui);
    await ui.answer(response);
    assert.doesNotMatch(text(ui), /模拟安排|合成材料|如何安排|unsafe|单次答复/);
    assert.equal(area(ui).querySelector('.wh-memory-answer'), undefined);
    assert.ok(ui.find('重新读取记忆'));
    assert.equal(ops(ui).length, 3);
  }
  const ui = await opened(t);
  ask(ui);
  ui.advance(30000);
  await ui.answer(reply());
  assert.match(text(ui), /可能已产生费用/);
  assert.doesNotMatch(text(ui), /单次答复/);
  assert.equal(ops(ui).length, 3);
});

test('memory panel: hidden, expired, disconnected and replaced views discard drafts, late replies and old controls', async t => {
  for (const mode of ['hidden', 'pagehide', 'expired', 'navigate', 'restart', 'dispose']) {
    const ui = await opened(t, ready(), mode === 'restart');
    ui.press('编辑');
    const input = field(ui);
    input.value = '临时草稿';
    if (mode === 'navigate') ui.press('我的日程');
    if (mode === 'expired') { ui.advance(0, 30000); ui.event('pageshow'); }
    if (mode === 'pagehide') ui.event('pagehide');
    if (mode === 'hidden') ui.event('visibilitychange', true);
    if (mode === 'restart') ui.event('offline');
    if (mode === 'dispose') ui.dispose();
    assert.equal(input.value, '');
    assert.equal(ui.root.querySelector('.wh-memory-editor'), undefined);
    assert.equal(ui.find(record.text), undefined);
    assert.equal(ops(ui).length, 2);
    if (mode === 'restart') assert.ok(ui.find('重新连接工作空间'));
  }
  for (const mode of ['hidden', 'navigate', 'expiry', 'restart']) {
    const ui = await opened(t, ready(), mode === 'restart');
    ui.press('忘记');
    const confirm = ui.find('确认忘记');
    confirm.onclick();
    const call = ui.requests.at(-1);
    if (mode === 'hidden') ui.root.ownerDocument.hidden = true;
    if (mode === 'navigate') ui.press('与我对话');
    if (mode === 'expiry') ui.advance(10001);
    if (mode === 'restart') ui.event('offline');
    await ui.answer(ready([another], { outcome: 'forgotten', revision: changed }));
    assert.ok(call.signal.aborted);
    confirm.onclick();
    assert.equal(ui.find(another.text), undefined);
    assert.equal(ops(ui).length, 3);
    if (mode === 'restart') continue;
    if (mode === 'navigate') ui.press('记忆管理');
    ui.event('pageshow');
    assert.match(text(ui), /核实操作结果/);
    ui.press('重新读取记忆');
    assert.equal(ui.requests.at(-1).body.view, taskRequests(ui.requests)[0].body.view);
    assert.equal(ops(ui).filter(r => r.op === 'memoryForget').length, 1);
  }
  const ui = await opened(t);
  ask(ui);
  ui.event('pagehide');
  await ui.answer(reply());
  ui.event('pageshow');
  assert.doesNotMatch(text(ui), /单次答复|模拟安排|合成材料/);
  assert.equal(ops(ui).length, 3);
});

test('memory panel: accidental grant and revoke commands are intercepted before normal chat', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(receipt({ state: 'ready', until: now + 300000, remainingMs: 300000, dialog: { model: 'ready', messages: [] } }));
  const form = ui.root.querySelector('form'), input = ui.root.querySelector('textarea');
  for (const command of ['授权记忆 012345abcdef', '撤销记忆', '授权　记忆 012345abcdef', '授权记忆草稿 012345abcdef', '授权记\u200b忆 草稿 012345abcdef']) {
    input.value = command;
    input.oninput();
    form.onsubmit({ preventDefault() {} });
    assert.equal(input.value, '');
    assert.ok(ui.find('请仅在 QQ 主人私聊中发送记忆管理指令。'));
  }
  assert.deepEqual(ops(ui), [{ op: 'dialogConnect' }]);
});

const exported = (item = record, changes = {}) => receipt({ state: 'export', revision, until: now + 900000,
  remainingMs: 20000, item, ...changes });
const exportedJson = ({ kind, sensitivity, text, createdAt, updatedAt, expiresAt }) => ({
  schema: 'whale.memory.v1', source: 'dsh-owner', kind, sensitivity, text, createdAt, updatedAt, expiresAt,
});
const restricted = { ...another, id: '3'.repeat(32), sensitivity: 'local', kind: 'relationship' };

const mobile = { id: 'd'.repeat(32), text: '周末怎么安排？', remainingMs: 90000 };
const qqDraft = { text: '我喜欢柠檬茶', remainingMs: 20000 };
const draftFrame = (draft = qqDraft, parts = {}) => ready([], { revision: changed, remainingMs: draft.remainingMs, draft, ...parts });

const draftRequest = { op: 'memoryConnect', collect: 'draft-v1' };
const draftPending = (extra = {}) => pending({ collect: 'draft-v1', ...extra });
async function collectEarlier(t, collect = true) {
  const ui = mounted(t);
  await ui.answer(snapshot(true));
  ui.press('记忆管理');
  const check = area(ui).querySelector('.wh-memory-collect');
  assert.equal(check.checked, false);
  check.checked = collect;
  check.onchange();
  assert.deepEqual(ops(ui), []);
  ui.press('连接私人记忆');
  assert.deepEqual(ops(ui), [collect ? draftRequest : { op: 'memoryConnect' }]);
  return ui;
}

test('memory panel: earlier QQ draft requires explicit opt-in and a second manual claim after authorization', async t => {
  const ui = await collectEarlier(t);
  await ui.answer(draftPending());
  const view = ui.requests.at(-1).body.view;
  assert.ok(ui.find('授权记忆草稿 ' + code) && !ui.find('授权记忆 ' + code));
  assert.ok(!ui.find('取 QQ 草稿'));
  ui.event('pagehide');
  ui.event('pageshow');
  assert.ok(!text(ui).includes(code));
  ui.press('重新读取记忆');
  assert.equal(ui.requests.at(-1).body.view, view);
  await ui.answer(draftPending({ remainingMs: 100000 }));
  assert.ok(ui.find('授权记忆草稿 ' + code));
  ui.press('检查记忆授权');
  await ui.answer(ready([]));
  assert.match(text(ui), /原有效期内.*授权后 2 分钟内/);
  assert.doesNotMatch(text(ui), /已找到|已收到|012345abcdef/);
  assert.ok(!field(ui));
  assert.deepEqual(ops(ui), [draftRequest, { op: 'memoryRead' }, { op: 'memoryRead' }]);
  ui.press('取 QQ 草稿');
  await ui.answer(draftFrame({ text: '我喜欢薄荷茶', remainingMs: 2500 }));
  assert.equal(field(ui).value, '我喜欢薄荷茶');
  assert.deepEqual(area(ui).querySelectorAll('select').map(el => el.value), ['preference', 'local', '7']);
  ui.advance(2500);
  assert.ok(!field(ui));
  assert.doesNotMatch(text(ui), /薄荷茶|012345abcdef/);
  assert.deepEqual(ops(ui).slice(3), [{ op: 'memoryDraftInbox' }]);
});

test('memory panel: earlier QQ draft and ordinary pending frames never mix, change code, extend or auto-fallback', async t => {
  for (const collect of [true, false]) {
    const accepted = collect ? draftPending : pending;
    const wrong = collect ? pending : draftPending;
    for (const [read, bad] of [[false, wrong()], [false, pending({ collect: true })], [true, wrong()],
      [true, accepted({ code: 'abcdef123456' })], [true, accepted({ until: now + 140000 })],
      [true, accepted({ draft: qqDraft })]]) {
      const ui = await collectEarlier(t, collect);
      if (read) {
        await ui.answer(accepted());
        ui.press('检查记忆授权');
      }
      await ui.answer(bad);
      assert.ok(!area(ui).querySelector('.wh-memory-code'));
      assert.doesNotMatch(text(ui), /012345abcdef|abcdef123456|柠檬茶/);
      assert.equal(ops(ui).length, read ? 2 : 1);
      assert.equal(area(ui).querySelector('.wh-memory-collect').checked, false);
    }
  }
  const old = await collectEarlier(t);
  await old.answer({ ok: false, error: { code: 'bad-request' } });
  assert.deepEqual(ops(old), [draftRequest]);
  assert.match(text(old), /检查桥接版本/);
  old.press('连接私人记忆');
  assert.deepEqual(ops(old).at(-1), { op: 'memoryConnect' });
  assert.notEqual(old.requests.at(-1).body.view, taskRequests(old.requests)[0].body.view);
  await old.answer(pending());
  assert.ok(old.find('授权记忆 ' + code));
  const stale = await collectEarlier(t);
  await stale.answer(draftPending());
  stale.press('检查记忆授权');
  await stale.answer(ready([], { collect: 'draft-v1' }));
  assert.ok(!stale.find('取 QQ 草稿') && !stale.find('新建记忆'));
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: earlier QQ draft at 320px in both themes, memory page only', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = draftPending();
  await page.exposeFunction('runTask', body => { requests.push(body.request); return next; });
  await page.setViewportSize({ width: 320, height: 680 });
  await button('记忆管理').click();
  const panel = page.getByRole('region', { name: '私人记忆', exact: true });
  const collect = panel.getByRole('checkbox', { name: '接收先前草稿', exact: true });
  const hint = panel.locator('.wh-memory-collect-hint');
  const warning = panel.locator('.wh-memory-collect-warning');
  const fits = () => panel.evaluate(el => el.scrollWidth <= el.clientWidth);
  assert.equal(await collect.isChecked(), false);
  assert.ok(!await hint.isVisible());
  assert.ok(await warning.isVisible());
  assert.match(await warning.innerText(), /申请普通连接会清除先前暂存/);
  await collect.press('Space');
  assert.ok(!await warning.isVisible());
  assert.match(await hint.innerText(), /记住我喜欢薄荷茶，回电脑确认.*暂存 1 条.*不会自动保存.*10 分钟.*重启.*授权后 2 分钟/);
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.body.toggleAttribute('data-ds-dark-theme', dark), dark);
    assert.ok(await hint.isVisible() && await fits());
    assert.ok(await collect.evaluate(el => el.getBoundingClientRect().width >= 16));
  }
  assert.deepEqual(requests, []);
  await button('连接私人记忆').press('Enter');
  await visible('授权记忆草稿 ' + code);
  assert.equal(await panel.locator('input').count(), 0);
  assert.ok(await fits());
  next = ready([]);
  await button('检查记忆授权').click();
  await panel.locator('.wh-memory-collect-note').waitFor();
  assert.deepEqual(requests, [draftRequest, { op: 'memoryRead' }]);
  assert.equal(await panel.locator('.wh-memory-example').isVisible(), false);
  await panel.getByText('QQ 私聊用法', { exact: true }).press('Enter');
  assert.ok(await panel.locator('.wh-memory-example').isVisible() && await fits());
  next = ready([]);
  await button('取 QQ 草稿').click();
  await panel.getByText(/没有可领取的 QQ 草稿/).waitFor();
  assert.deepEqual(requests.slice(2), [{ op: 'memoryDraftInbox' }]);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: pending earlier QQ draft never shows its grant code in temporary chat', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  await page.exposeFunction('runDesktop', () => receipt({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) }));
  await page.exposeFunction('runTask', body => { requests.push(body.request); return draftPending(); });
  await button('记忆管理').click();
  await page.locator('.wh-memory-collect').check();
  await button('连接私人记忆').click();
  await visible('授权记忆草稿 ' + code);
  await button('与我对话').click();
  const input = page.locator('.wh-desktop-form textarea');
  await input.fill('记住我喜欢桂花茶');
  await input.press('Enter');
  const chat = page.locator('.wh-memory-session');
  await chat.waitFor();
  assert.equal(await chat.locator('.wh-memory-collect,.wh-memory-code').count(), 0);
  assert.doesNotMatch(await chat.textContent(), /012345abcdef|授权记忆草稿|桂花茶/);
  assert.deepEqual(requests, [draftRequest]);
  await button('前往记忆管理').click();
  await button('重新读取记忆').click();
  await visible('授权记忆草稿 ' + code);
  assert.deepEqual(requests, [draftRequest, { op: 'memoryRead' }]);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('memory panel: QQ draft is manually claimed once and saved only as a reviewed new record', async t => {
  const ui = await enter(t, true);
  await ui.answer(pending());
  assert.ok(!ui.find('取 QQ 草稿'));
  ui.press('检查记忆授权');
  await ui.answer(ready());
  const grant = ui.requests.at(-1).body;
  assert.match(text(ui), /本页授权后.*记住我喜欢.*2 分钟内可取一次/);
  const pick = ui.find('取 QQ 草稿');
  pick.onclick();
  pick.onclick();
  assert.deepEqual(ui.requests.at(-1).body, { ...grant, request: { op: 'memoryDraftInbox' } });
  await ui.answer(draftFrame());
  assert.ok(!ui.find('取 QQ 草稿') && !ui.find('单次提问') && !ui.find('导出'));
  assert.equal(field(ui).value, qqDraft.text);
  assert.deepEqual(area(ui).querySelectorAll('select').map(el => el.value), ['preference', 'local', '7']);
  assert.match(text(ui), /尚未保存.*禁止单次提问与导出.*20 秒核对/);
  const edited = '我喜欢温热的柠檬茶';
  field(ui).value = edited;
  ui.press('核对保存');
  assert.match(text(ui), /偏好 · 受限 · 从本次保存起 7 天.*温热/);
  const old = ui.find('确认保存');
  ui.press('返回修改');
  old.onclick();
  assert.equal(field(ui).value, edited);
  assert.match(text(ui), /QQ 草稿/);
  ui.press('核对保存');
  assert.deepEqual(ops(ui).map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryDraftInbox']);
  const confirm = ui.find('确认保存');
  confirm.onclick();
  confirm.onclick();
  const save = ops(ui).at(-1);
  assert.equal(ops(ui).length, 4);
  assert.match(save.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(save, { op: 'memorySave', turn: save.turn, revision: changed, id: '', text: edited, kind: 'preference', sensitivity: 'local', days: 7 });
  await ui.answer(ready([{ ...record, text: edited, kind: 'preference', sensitivity: 'local' }], { outcome: 'saved' }));
  assert.match(text(ui), /已保存.*主人在 DSH 确认保存/);
  assert.ok(!ui.find('单次提问') && !ui.find('导出'));
  assert.equal(ui.downloads.length, 0);
});

test('memory panel: QQ draft never replaces edits and cannot return after cancel, hiding, leaving or expiry', async t => {
  for (const mode of ['cancel', 'hide', 'late', 'exit', 'expiry', 'rollback']) {
    const ui = await opened(t);
    const take = ui.find('取 QQ 草稿');
    ui.press('新建记忆');
    field(ui).value = '我正在编辑';
    take.onclick();
    assert.equal(field(ui).value, '我正在编辑');
    assert.equal(ops(ui).length, 2);
    ui.press('取消');
    ui.press('取 QQ 草稿');
    if (mode === 'late') ui.event('pagehide');
    ui.advance(300);
    await ui.answer(draftFrame({ ...qqDraft, remainingMs: 3900 }));
    if (mode !== 'late') {
      const input = field(ui);
      assert.equal(input.value, qqDraft.text);
      if (mode === 'hide') ui.event('visibilitychange', true);
      if (mode === 'exit') ui.press('任务中心');
      if (mode === 'expiry') ui.advance(3600);
      if (mode === 'rollback') ui.advance(3600, -1000);
      if (mode === 'cancel') {
        ui.press('核对保存');
        const back = ui.find('返回修改'), save = ui.find('确认保存');
        ui.press('取消');
        back.onclick();
        save.onclick();
        assert.match(text(ui), /草稿未保存/);
      }
      assert.equal(input.value, '');
    }
    if (mode === 'exit') ui.press('记忆管理');
    ui.event('pageshow');
    assert.ok(!field(ui) && !text(ui).includes(qqDraft.text));
    assert.equal(ops(ui).length, 3);
  }
});

test('memory panel: QQ draft rejects wrong operation, malformed or mixed frames and full lists without retry', async t => {
  const full = Array.from({ length: 8 }, (_, i) => ({ ...record, id: String(i).repeat(32) }));
  for (const initial of [ready(full), draftFrame()]) {
    const ui = await opened(t, initial);
    assert.ok(!ui.find('取 QQ 草稿') && !field(ui));
  }
  for (const frame of [draftFrame({ ...qqDraft, id: code }), draftFrame({ ...qqDraft, remainingMs: 30001 }),
    draftFrame(qqDraft, { remainingMs: 20001 }), draftFrame(qqDraft, { mobile }), draftFrame(qqDraft, { outcome: 'stale' }),
    draftFrame(qqDraft, { items: full }), draftFrame(qqDraft, { until: now + 400000 }),
    ...['a'.repeat(241), ' 不能有前导空格', 'a\nb', 'a\u200bb', '授权记忆 ' + code, '[CQ:at,qq=all]'].map(text => draftFrame({ ...qqDraft, text })),
    { ok: false, error: { code: 'bad-request' } }, ready([])]) {
    const ui = await opened(t);
    ui.press('取 QQ 草稿');
    await ui.answer(frame);
    assert.ok(!field(ui) && !ui.find('核对保存') && !ui.find('选这条回答'));
    assert.match(text(ui), /未能核对 QQ 草稿|记忆已满|没有可领取的 QQ 草稿/);
    assert.deepEqual(ops(ui).map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryDraftInbox']);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: QQ draft fits 320px, opens by keyboard and only saves on confirmation', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending();
  await page.exposeFunction('runTask', body => { requests.push(body.request); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('记忆管理').click();
  const panel = page.getByRole('region', { name: '私人记忆', exact: true });
  const fits = () => panel.evaluate(el => el.scrollWidth <= el.clientWidth);
  await button('连接私人记忆').click();
  await visible('授权记忆 ' + code);
  next = ready([]);
  await button('检查记忆授权').click();
  await panel.locator('.wh-memory-draft').waitFor();
  assert.ok(await fits());
  const draft = { ...qqDraft, text: '<img>' + 'x'.repeat(235) };
  next = draftFrame(draft);
  await button('取 QQ 草稿').press('Enter');
  const input = panel.getByLabel('记忆内容', { exact: true });
  assert.equal(await input.inputValue(), draft.text);
  assert.ok(await input.evaluate(el => el.ownerDocument.activeElement === el));
  assert.deepEqual(await panel.locator('select').evaluateAll(all => all.map(s => s.value)), ['preference', 'local', '7']);
  assert.ok(await fits());
  await button('核对保存').press('Enter');
  assert.equal(await panel.locator('.wh-memory-review .wh-memory-text').textContent(), draft.text);
  assert.equal(await panel.locator('img').count(), 0);
  assert.ok(await fits());
  assert.deepEqual(requests.map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryDraftInbox']);
  next = ready([{ ...record, kind: 'preference', sensitivity: 'local', text: draft.text }], { outcome: 'saved' });
  await button('确认保存').press('Enter');
  await panel.locator('.wh-memory-row').waitFor();
  assert.equal(requests.length, 4);
  assert.equal(requests[3].op, 'memorySave');
  assert.ok(await fits());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

async function inbox(t, question = mobile, items = [record, restricted], modern = false) {
  const ui = await opened(t, ready(items), modern);
  ui.press('查看 QQ 提问');
  assert.deepEqual(ops(ui).at(-1), { op: 'memoryInbox' });
  await ui.answer(ready(items, { revision: changed, mobile: question }));
  return ui;
}
async function mobilePreview(t, parts = {}, q = mobile, modern = false) {
  const ui = await inbox(t, q, [record], modern);
  ui.press('选这条回答');
  ui.press('确认提问');
  await ui.answer(reply(parts));
  return ui;
}

test('memory panel: mobile inbox is manual and the original question and exact answer require separate confirmations', async t => {
  const ui = await inbox(t);
  assert.equal(rows(ui).length, 1);
  assert.ok(ui.find(mobile.text));
  assert.ok(!text(ui).includes(restricted.text));
  assert.ok(!field(ui) && !ui.find('导出') && !ui.find('单次提问'));
  ui.press('选这条回答');
  assert.ok(ui.find(record.text) && ui.find(mobile.text));
  assert.ok(!field(ui) && !ui.find('返回修改'));
  assert.match(text(ui), /可能收费|可能产生费用/);
  const canceled = ui.find('确认提问');
  ui.press('取消');
  canceled.onclick();
  assert.equal(ops(ui).length, 3);
  ui.press('选这条回答');
  const confirm = ui.find('确认提问');
  confirm.onclick();
  confirm.onclick();
  const question = ops(ui).at(-1);
  assert.match(question.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(question, { op: 'memoryAsk', id: record.id, access: 'selected-v1', mobile: mobile.id,
    revision: changed, turn: question.turn, text: mobile.text });
  await ui.answer(reply());
  const full = reply().value.text;
  assert.ok(ui.find(full) && !ui.find('确认发到主人 QQ'));
  assert.doesNotMatch(text(ui), /周末怎么安排|周末模拟安排/);
  ui.press('核对发回 QQ');
  assert.ok(ui.find(full));
  assert.match(text(ui), /可能包含私人记忆原文/);
  const old = ui.find('确认发到主人 QQ');
  ui.press('返回回答');
  old.onclick();
  assert.equal(ops(ui).length, 4);
  ui.press('核对发回 QQ');
  const send = ui.find('确认发到主人 QQ');
  send.onclick();
  send.onclick();
  assert.equal(ops(ui).length, 5);
  const request = ops(ui).at(-1);
  assert.match(request.turn, /^[0-9a-f]{32}$/);
  assert.notEqual(request.turn, question.turn);
  assert.deepEqual(request, { op: 'memoryReply', id: record.id, mobile: mobile.id, revision: changed,
    ask: question.turn, turn: request.turn, text: full });
  assert.ok(!ui.find(full));
  await ui.answer(receipt({ state: 'accepted' }));
  assert.match(text(ui), /已提交到 QQ 主人私聊。请在 QQ 核对是否送达/);
  assert.doesNotMatch(text(ui), /已送达|周末|单次答复/);
  send.onclick();
  assert.deepEqual(ops(ui).map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryInbox', 'memoryAsk', 'memoryReply']);
});

test('memory panel: mobile inbox validates scope, deadlines and read-only questions, excludes restricted records', async t => {
  const idle = await opened(t);
  assert.match(text(idle), /QQ 主人私聊.*用私人记忆回答 周末怎么安排？.*120 秒/);
  assert.deepEqual(ops(idle).map(r => r.op), ['memoryConnect', 'memoryRead']);
  idle.press('查看 QQ 提问');
  await idle.answer(ready());
  assert.match(text(idle), /没有可用的 QQ 提问。.*用私人记忆回答 周末怎么安排？.*120 秒/);
  assert.ok(!idle.find('选这条回答'));
  ask(idle);
  assert.ok(!Object.hasOwn(ops(idle).at(-1), 'mobile'));
  await idle.answer(reply());
  assert.ok(!idle.find('核对发回 QQ'));
  const unexpected = await opened(t, ready([record], { mobile }));
  assert.ok(!unexpected.find(mobile.text) && !unexpected.find('选这条回答'));
  const local = await inbox(t, mobile, [restricted]);
  assert.ok(local.find(mobile.text) && !local.find('选这条回答') && !local.find(restricted.text));
  assert.match(text(local), /均为受限.*返回记忆列表.*新建记忆/);
  assert.doesNotMatch(text(local), /还没有保存的记忆/);
  for (const changes of [{ id: 'bad' }, { remainingMs: 0 }, { remainingMs: 120001 }, { text: '有\n换行' },
    { text: '隐\u200b藏' }, { text: '问'.repeat(161) }, { text: '授权记忆 ' + code }, { alias: 'other' }]) {
    const ui = await inbox(t, { ...mobile, ...changes });
    assert.ok(!ui.find('选这条回答') && !ui.find(record.text), JSON.stringify(changes));
    assert.equal(ops(ui).length, 3);
  }
});

test('memory panel: mobile answers never truncate, alter or resend protected, changed or rejected text', async t => {
  const edge = await mobilePreview(t, { text: '答'.repeat(740) }, { ...mobile, text: '问'.repeat(160) });
  edge.press('核对发回 QQ');
  area(edge).querySelector('.wh-memory-answer').textContent = '不同的回答';
  edge.press('确认发到主人 QQ');
  assert.equal(ops(edge).length, 4);
  for (const answer of ['答'.repeat(741), '答'.repeat(1200), '不能\r发送', '含\u200b隐藏', '[CQ:at,qq=all]', '授权记忆 ' + code]) {
    const ui = await mobilePreview(t, { text: answer });
    if (answer.length > 740) assert.ok(ui.find(answer));
    assert.ok(!ui.find('核对发回 QQ'), answer.slice(0, 30));
    assert.equal(ops(ui).length, 4);
  }
  for (const result of [{ state: 'denied' }, { state: 'invalid' }, { state: 'accepted', ignored: true }]) {
    const ui = await mobilePreview(t);
    ui.press('核对发回 QQ');
    const confirm = ui.find('确认发到主人 QQ');
    confirm.onclick();
    await ui.answer(receipt(result));
    confirm.onclick();
    assert.doesNotMatch(text(ui), /已提交到 QQ|单次答复/);
    assert.equal(ops(ui).length, 5);
    assert.ok(!ui.find('确认发到主人 QQ'));
  }
});

test('memory panel: mobile reply deadlines, hiding, refresh and disconnect invalidate old controls and late callbacks', async t => {
  for (const leave of ['answer', 'question', 'hide', 'refresh', 'page']) {
    const ui = await mobilePreview(t, { remainingMs: 5000 },
      { ...mobile, remainingMs: leave === 'question' ? 2000 : 10000 }, leave === 'refresh');
    ui.press('核对发回 QQ');
    const button = ui.find('确认发到主人 QQ');
    if (leave === 'answer') ui.advance(0, 5001);
    if (leave === 'question') ui.advance(0, 2001);
    if (leave === 'hide') ui.event('visibilitychange', true);
    if (leave === 'refresh') ui.press('刷新');
    if (leave === 'page') ui.press('任务中心');
    button.onclick();
    assert.ok(!ui.find(reply().value.text) && !ui.find('确认发到主人 QQ'), leave);
    assert.ok(!ops(ui).some(r => r.op === 'memoryReply'), leave);
  }
  for (const step of ['memoryInbox', 'memoryAsk', 'memoryReply']) {
    const ui = await opened(t, ready([record]));
    ui.press('查看 QQ 提问');
    if (step !== 'memoryInbox') {
      await ui.answer(ready([record], { mobile }));
      ui.press('选这条回答');
      ui.press('确认提问');
      if (step === 'memoryReply') {
        await ui.answer(reply());
        ui.press('核对发回 QQ');
        ui.press('确认发到主人 QQ');
      }
    }
    const last = ui.requests.at(-1);
    assert.equal(last.body.request.op, step);
    ui.event('pagehide');
    assert.equal(last.signal.aborted, true);
    await ui.answer(step === 'memoryAsk' ? reply() : step === 'memoryInbox' ? ready([record], { mobile }) : receipt({ state: 'accepted' }));
    assert.doesNotMatch(text(ui), /周末怎么安排|已提交到 QQ|单次答复|周末模拟安排/);
  }
  const late = await mobilePreview(t, { remainingMs: 20000 });
  late.press('核对发回 QQ');
  late.press('确认发到主人 QQ');
  late.advance(10001);
  await late.answer(receipt({ state: 'accepted' }));
  assert.match(text(late), /无法核实提交结果/);
  assert.equal(ops(late).length, 5);
});

const continueQuestion = '继续 QQ 的记忆问题';
const mobileCommands = ['转发「用 私\u200b人、记\u2060忆 回答：' + mobile.text + '」', '用私人记忆回答 密码 abc123', '按我的偏好，' + '好'.repeat(161),
  '转发「继续 Q\u200bQ 的记忆问题」', continueQuestion + ' ' + mobile.text];
const recallQuestion = '周末喝什么？';
const recallPrefixes = ['按我的偏好，', '根据我的偏好，', '按我的私人记忆，', '用我的私人记忆，', '用私人记忆回答 '];
const excludedRecall = { ...restricted, text: '禁止读取的受限记忆' };

async function pairedRecall(t, command, items = [excludedRecall, record, another]) {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(receipt({ state: 'ready', until: now + 300000, remainingMs: 300000, dialog: { model: 'ready', messages: [] } }));
  const form = ui.root.querySelector('form'), input = form.querySelector('textarea');
  input.value = command;
  input.oninput();
  form.onsubmit({ preventDefault() {} });
  assert.equal(input.value, '');
  assert.ok(ui.root.querySelector('.wh-memory-session'), command);
  assert.doesNotMatch(text(ui), /周末喝什么|周末模拟安排|合成材料/);
  assert.deepEqual(ops(ui), [{ op: 'dialogConnect' }]);
  ui.press('连接私人记忆');
  await ui.answer(pending());
  ui.press('检查记忆授权');
  assert.deepEqual(ops(ui).slice(1), [{ op: 'memoryConnect' }, { op: 'memoryRead' }]);
  assert.notEqual(taskRequests(ui.requests)[0].body.view, ui.requests.at(-1).body.view);
  await ui.answer(ready(items));
  return ui;
}

test('memory panel: empty and restricted-only chat selections explain the right management route without disclosing rows', async t => {
  for (const viaQQ of [true, false]) {
    for (const items of [[], [excludedRecall]]) {
      const ui = await pairedRecall(t, viaQQ ? continueQuestion : recallPrefixes[0] + recallQuestion, items);
      if (viaQQ) {
        ui.press('查看 QQ 提问');
        await ui.answer(ready(items, { mobile }));
      }
      const help = area(ui).querySelector('.wh-memory-empty-help').textContent;
      assert.match(help, items.length ? /均为受限/ : /还没有保存的记忆/);
      assert.doesNotMatch(help, items.length ? /还没有保存的记忆/ : /均为受限/);
      assert.match(help, /查看记忆管理.*重新读取记忆.*新建记忆.*私人/);
      assert.match(help, viaQQ ? /有效期内.*查看 QQ 提问/ : /重新提问/);
      assert.ok(!ui.find('选这条回答') && !ui.find('确认提问') && !ui.find(excludedRecall.text));
      const previous = ops(ui).length, view = ui.requests.at(-1).body.view;
      ui.press('查看记忆管理');
      assert.equal(ops(ui).length, previous);
      assert.ok(!ui.find(recallQuestion) && !ui.find(mobile.text));
      ui.press('重新读取记忆');
      assert.equal(ui.requests.at(-1).body.view, view);
      await ui.answer(ready(items));
      ui.press('新建记忆');
      assert.ok(field(ui));
      assert.deepEqual(ops(ui).slice(previous), [{ op: 'memoryRead' }]);
    }
  }
});

test('memory panel: empty inbox respects the original mobile deadline and does not ask without a row', async t => {
  const ui = await inbox(t, { ...mobile, remainingMs: 1500 }, []);
  assert.match(text(ui), /还没有保存的记忆.*返回记忆列表.*新建记忆/);
  assert.doesNotMatch(text(ui), /受限|选择并核对/);
  assert.ok(!ui.find('选这条回答') && !ui.find('确认提问'));
  ui.advance(1499);
  assert.ok(ui.find(mobile.text));
  ui.advance(1);
  assert.ok(!ui.find(mobile.text) && !ui.find('返回记忆列表'));
  assert.deepEqual(ops(ui).map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryInbox']);
});

test('memory panel: chat QQ inbox requires an explicit lookup and exact review, never allows sending back', async t => {
  const ui = await pairedRecall(t, continueQuestion);
  assert.equal(rows(ui).length, 0);
  assert.doesNotMatch(text(ui), /周末怎么安排|模拟安排|禁止读取/);
  assert.ok(!ui.find('新建记忆') && !ui.find('取 QQ 草稿') && !ui.find('选这条回答'));
  const take = ui.find('查看 QQ 提问');
  take.onclick();
  take.onclick();
  assert.deepEqual(ops(ui).slice(3), [{ op: 'memoryInbox' }]);
  await ui.answer(ready([record, excludedRecall]));
  assert.match(text(ui), /没有可用的 QQ 提问/);
  assert.equal(rows(ui).length, 0);
  ui.press('查看 QQ 提问');
  await ui.answer(ready([record, excludedRecall], { mobile, revision: changed }));
  assert.equal(area(ui).querySelector('.wh-memory-question').textContent, mobile.text);
  assert.equal(rows(ui).length, 1);
  assert.ok(!ui.find(excludedRecall.text) && !ui.find('返回记忆列表') && !field(ui));
  ui.press('选这条回答');
  assert.ok(ui.find(record.text) && ui.find(mobile.text) && !ui.find('返回修改'));
  assert.match(text(ui), /两次请求.*费用.*不发到 QQ/);
  assert.doesNotMatch(text(ui), /发到 QQ 主人私聊前/);
  const retired = ui.find('确认提问');
  ui.press('取消');
  retired.onclick();
  assert.equal(ops(ui).length, 5);
  ui.press('选这条回答');
  const ask = ui.find('确认提问');
  ask.onclick();
  ask.onclick();
  const request = ops(ui).at(-1);
  assert.equal(ops(ui).length, 6);
  assert.match(request.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(request, { op: 'memoryAsk', id: record.id, text: mobile.text, mobile: mobile.id,
    revision: changed, access: 'selected-local-v1', turn: request.turn });
  await ui.answer(reply());
  assert.ok(ui.find(reply().value.text));
  assert.ok(!ui.find('核对发回 QQ') && !ui.find('确认发到主人 QQ') && !ui.find('查看 QQ 提问'));
  assert.doesNotMatch(text(ui), /周末怎么安排|模拟安排|尚未发到 QQ/);
  ui.advance(5000);
  assert.doesNotMatch(text(ui), /周末怎么安排|模拟安排|单次答复/);
  assert.equal(ops(ui).length, 6);
});

test('memory panel: chat QQ inbox never downgrades a rejected local-only request', async t => {
  const ui = await pairedRecall(t, continueQuestion);
  ui.press('查看 QQ 提问');
  await ui.answer(ready([record], { mobile }));
  ui.press('选这条回答');
  ui.press('确认提问');
  await ui.answer({ ok: false, error: { code: 'bad-request' } });
  ui.advance(16000);
  ui.event('focus');
  assert.match(text(ui), /核对 DSH 插件版本.*不会自动重试/);
  assert.doesNotMatch(text(ui), /周末怎么安排|模拟安排|确认提问|核对发回 QQ/);
  assert.deepEqual(ops(ui).slice(4).map(r => [r.op, r.access]), [['memoryAsk', 'selected-local-v1']]);
});

test('memory panel: chat QQ inbox drops missing grants, restricted rows, expired reviews and late replies', async t => {
  for (const state of ['denied', 'restricted', 'expired', 'refresh', 'hidden', 'close', 'timeout']) {
    const ui = await pairedRecall(t, continueQuestion);
    ui.press('查看 QQ 提问');
    if (state === 'denied') {
      await ui.answer(receipt({ state: 'denied' }));
      assert.ok(ui.find('连接私人记忆') && !ui.find('查看 QQ 提问'));
    } else {
      const items = state === 'restricted' ? [excludedRecall] : [record, excludedRecall];
      await ui.answer(ready(items, { mobile: { ...mobile, remainingMs: 1600 } }));
      if (state === 'restricted') {
        assert.ok(!ui.find('选这条回答') && !ui.find(excludedRecall.text));
        ui.advance(1600);
      } else {
        ui.press('选这条回答');
        const confirm = ui.find('确认提问');
        if (state === 'expired') ui.advance(1600);
        if (state === 'refresh') ui.press('刷新');
        confirm.onclick();
        if (state === 'hidden') ui.event('pagehide');
        if (state === 'close') ui.press('收起记忆');
        if (state === 'timeout') ui.advance(1600);
        if (['hidden', 'close', 'timeout'].includes(state)) await ui.answer(reply());
        confirm.onclick();
      }
    }
    assert.doesNotMatch(ui.root.walk().map(n => n.textContent + n.value).join(''), /单次答复|周末怎么安排|模拟安排|禁止读取/);
    assert.equal(ops(ui).filter(r => r.op === 'memoryAsk').length, ['hidden', 'close', 'timeout'].includes(state) ? 1 : 0);
    assert.ok(!ops(ui).some(r => /dialogSend|memoryReply|memorySave|memoryDraftInbox/.test(r.op)));
  }
});

test('memory panel: chat recall is independent from paired chat and always needs one private choice and explicit review', async t => {
  for (const prefix of recallPrefixes) {
    const ui = await pairedRecall(t, prefix + recallQuestion);
    assert.equal(area(ui).querySelector('.wh-memory-question').textContent, recallQuestion);
    assert.equal(rows(ui).length, 2);
    assert.ok(!ui.find(excludedRecall.text) && !ui.find('新建记忆') && !ui.find('导出') && !ui.find('取 QQ 草稿'));
    assert.ok(!field(ui) && !ui.find('确认提问'));
    ui.press('选这条回答');
    assert.ok(ui.find(record.text) && ui.find(recallQuestion));
    assert.ok(!ui.find('返回修改') && !field(ui));
    assert.match(text(ui), /最多向 DSH 模型发送两次请求.*费用.*不提供其他记忆或对话历史.*不发到 QQ/);
    const retired = ui.find('确认提问');
    ui.press('取消');
    retired.onclick();
    assert.equal(ops(ui).length, 3);
    rows(ui)[1].querySelector('.wh-memory-pick').onclick();
    assert.ok(ui.find(another.text) && !ui.find(record.text) && !ui.find(excludedRecall.text));
    const confirm = ui.find('确认提问');
    confirm.onclick();
    confirm.onclick();
    const query = ops(ui).at(-1);
    assert.match(query.turn, /^[0-9a-f]{32}$/);
    assert.deepEqual(query, { op: 'memoryAsk', id: another.id, text: recallQuestion, access: 'selected-v1', turn: query.turn, revision });
    assert.equal(ops(ui).length, 4);
    assert.doesNotMatch(JSON.stringify(ops(ui)), /模拟安排|合成材料|薄荷茶/);
    await ui.answer(reply());
    assert.ok(ui.find(reply().value.text) && !ui.find(recallQuestion) && !ui.find(another.text));
    assert.ok(!ui.find('核对发回 QQ') && !ui.find('确认发到主人 QQ') && !ui.find('重新读取记忆'));
    ui.advance(5000);
    assert.doesNotMatch(text(ui), /单次答复|周末喝什么|合成材料/);
    assert.equal(ops(ui).length, 4);
  }
});

test('memory panel: chat recall excludes restricted and stale rows, drops hidden, expired and late results without any retry', async t => {
  const locked = await pairedRecall(t, recallPrefixes[0] + recallQuestion, [restricted]);
  assert.ok(!locked.find('选这条回答') && !locked.find('确认提问') && !locked.find(restricted.text));
  assert.match(text(locked), /暂无可选的私人记忆/);
  assert.equal(ops(locked).length, 3);
  for (const state of ['expire', 'hidden', 'leave', 'stale', 'offline', 'denied']) {
    const ui = await pairedRecall(t, recallPrefixes[0] + recallQuestion);
    ui.press('选这条回答');
    const confirm = ui.find('确认提问');
    if (state === 'expire') ui.advance(30000);
    confirm.onclick();
    if (state === 'hidden') ui.event('visibilitychange', true);
    if (state === 'leave') ui.press('收起记忆');
    if (state === 'stale') await ui.answer(ready([another], { outcome: 'stale', revision: changed }));
    else if (['offline', 'denied'].includes(state)) await ui.answer(receipt({ state }));
    else if (state !== 'expire') await ui.answer(reply());
    confirm.onclick();
    assert.ok(!ui.find('选这条回答') && !ui.find('确认提问'));
    assert.doesNotMatch(ui.root.walk().map(n => n.textContent + n.value).join(''), /单次答复|周末喝什么|合成材料|模拟安排/);
    assert.equal(ops(ui).filter(r => r.op === 'memoryAsk').length, state === 'expire' ? 0 : 1);
    assert.ok(!ops(ui).some(r => /dialogSend|memoryReply|memorySave/.test(r.op)));
  }
});

test('memory panel: a paired direct preference draft stays local until a separate memory grant and confirmation', async t => {
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(receipt({ state: 'ready', until: now + 300000, remainingMs: 300000, dialog: { model: 'ready', messages: [] } }));
  const form = ui.root.querySelector('form'), input = form.querySelector('textarea');
  const submit = value => {
    input.value = value;
    input.oninput();
    form.onsubmit({ preventDefault() {} });
  };
  const draft = '我喜欢蓝色书签';
  let warning = '';
  input.setCustomValidity = text => { if (text) warning = text; };
  input.reportValidity = () => {};
  submit('记住我以后更喜欢简短一点的回答');
  assert.match(warning, /偏好/);
  assert.equal(ui.root.querySelector('.wh-memory-session'), undefined);
  submit('记住' + draft);
  const panel = () => ui.root.querySelector('.wh-memory-session');
  assert.ok(panel());
  assert.equal(input.value, '');
  assert.deepEqual(ops(ui), [{ op: 'dialogConnect' }]);
  assert.doesNotMatch(panel().walk().map(el => el.textContent).join(''), /蓝色书签/);
  ui.press('连接私人记忆');
  await ui.answer(pending());
  ui.press('检查记忆授权');
  await ui.answer(ready());
  assert.equal(panel().querySelector('textarea').value, draft);
  assert.deepEqual(panel().querySelectorAll('select').slice(-2).map(node => node.value), ['local', '7']);
  ui.press('核对保存');
  assert.deepEqual(ops(ui).map(body => body.op), ['dialogConnect', 'memoryConnect', 'memoryRead']);
  assert.doesNotMatch(JSON.stringify(ui.requests), /蓝色书签|简短一点/);
  assert.doesNotMatch(panel().walk().map(el => el.textContent).join(''), /模拟安排|合成材料/);
  ui.press('收起记忆');
  assert.doesNotMatch(ui.root.walk().map(el => el.textContent + el.value).join(''), /蓝色书签/);
});

test('memory panel: mobile commands cannot leave via paired input or ordinary archive text', async t => {
  let plugin;
  const win = { __ModuleLoader__: { load(value) { plugin = value; } } };
  const source = client.replace('    function archiveCheck(valid) {', '    window.check = archiveText;\n$&');
  vm.runInNewContext(source, { window: win, TextEncoder });
  plugin.factory(() => ({}));
  assert.doesNotThrow(() => win.check('普通对话', 8192));
  assert.doesNotThrow(() => win.check('我喜欢蓝色书签', 8192));
  for (const text of ['记住我喜欢蓝色书签', '请记住我不吃辣', '引用：“记住我最喜欢蓝色书签”',
    continueQuestion, '用私人记忆回答 ' + mobile.text, ...recallPrefixes.map(prefix => prefix + recallQuestion)]) {
    assert.throws(() => win.check(text, 8192), /无效的对话归档/);
  }
  const ui = mounted(t);
  await ui.answer(snapshot());
  ui.press('连接对话');
  await ui.answer(receipt({ state: 'ready', until: now + 300000, remainingMs: 300000, dialog: { model: 'ready', messages: [] } }));
  const form = ui.root.querySelector('form'), input = ui.root.querySelector('textarea');
  for (const command of mobileCommands) {
    assert.throws(() => win.check(command, 8192), /无效的对话归档/);
    input.value = command;
    input.oninput();
    form.onsubmit({ preventDefault() {} });
    assert.equal(input.value, '');
  }
  assert.deepEqual(ops(ui), [{ op: 'dialogConnect' }]);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: mobile 320px desktop paste protection, read-only review and explicit exact reply', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const desktop = [], requests = [];
  let next = pending();
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return receipt({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await page.exposeFunction('runTask', body => { requests.push(body.request); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  const input = page.locator('.wh-desktop-form textarea');
  for (const command of mobileCommands) {
    await input.fill(command);
    await input.press('Enter');
    assert.equal(await input.inputValue(), '');
  }
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.deepEqual(requests, []);
  await button('记忆管理').click();
  const panel = page.getByRole('region', { name: '私人记忆', exact: true });
  const fits = () => panel.evaluate(el => el.scrollWidth <= el.clientWidth);
  await button('连接私人记忆').click();
  await visible('授权记忆 ' + code);
  next = ready([restricted, record]);
  await button('检查记忆授权').click();
  await button('查看 QQ 提问').waitFor();
  assert.equal(requests.length, 2);
  const question = { ...mobile, text: 'q'.repeat(155) + '<img>' };
  next = ready([restricted, record], { revision: changed, mobile: question });
  await button('查看 QQ 提问').press('Enter');
  const original = panel.locator('.wh-memory-question');
  assert.equal(await original.textContent(), question.text);
  assert.equal(await panel.locator('img,textarea,.wh-memory-row .wh-danger').count(), 0);
  assert.equal(await panel.locator('.wh-memory-pick').count(), 1);
  assert.ok(await fits());
  await button('选这条回答').press('Enter');
  assert.equal(await panel.locator('textarea,input').count(), 0);
  assert.ok((await panel.textContent()).includes(question.text));
  assert.equal(requests.length, 3);
  const exact = '<script>仅文字</script>\n' + 'z'.repeat(700);
  next = reply({ text: exact, remainingMs: 25000 });
  await button('确认提问').press('Enter');
  assert.equal(await panel.locator('.wh-memory-answer').textContent(), exact);
  assert.equal(requests.at(-1).text, question.text);
  await button('核对发回 QQ').press('Enter');
  assert.equal(await panel.locator('.wh-memory-reply-review .wh-memory-answer').textContent(), exact);
  assert.equal(await panel.locator('script,textarea,input').count(), 0);
  assert.ok(await fits());
  assert.equal(requests.length, 4);
  next = receipt({ state: 'accepted' });
  await button('确认发到主人 QQ').press('Enter');
  await visible('已提交到 QQ 主人私聊。请在 QQ 核对是否送达。');
  assert.deepEqual(requests.map(r => r.op), ['memoryConnect', 'memoryRead', 'memoryInbox', 'memoryAsk', 'memoryReply']);
  assert.equal(requests.at(-1).text, exact);
  assert.equal(requests.at(-1).ask, requests[3].turn);
  assert.ok(!JSON.stringify(requests).includes(record.text));
  // A submission receipt has no rows. Only an explicit read can restore management.
  next = ready([record], { revision: changed });
  await button('重新读取记忆').click();
  await panel.locator('.wh-memory-row').getByRole('button', { name: '编辑', exact: true }).click();
  const updated = { ...record, text: '已核对的周末安排' };
  await panel.getByLabel('记忆内容', { exact: true }).fill(updated.text);
  await button('核对保存').click();
  next = ready([updated], { revision, outcome: 'saved' });
  await button('确认保存').click();
  await visible(updated.text);
  await button('忘记').click();
  next = ready([], { revision: changed, outcome: 'forgotten' });
  await button('确认忘记').click();
  await visible('还没有私人记忆。');
  const followup = { ...mobile, id: 'e'.repeat(32), text: '明天去哪里散步？' };
  next = ready([], { revision: changed, mobile: followup });
  await button('查看 QQ 提问').click();
  await visible(followup.text);
  assert.match(await panel.locator('.wh-memory-empty-help').textContent(), /还没有保存的记忆.*返回记忆列表.*新建记忆.*私人/);
  assert.equal(await panel.locator('.wh-memory-pick,.wh-memory-reply').count(), 0);
  assert.ok(await fits());
  next = ready([], { revision: changed });
  await button('返回记忆列表').click();
  await button('新建记忆').click();
  assert.equal(await panel.getByLabel('敏感度', { exact: true }).inputValue(), 'private');
  assert.deepEqual(requests.slice(5).map(r => r.op), ['memoryRead', 'memorySave', 'memoryForget', 'memoryInbox', 'memoryRead']);
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('memory panel: seven categories, restricted actions, and explicit confirmation before expanding access', async t => {
  const kinds = ['fact', 'identity', 'preference', 'relationship', 'project', 'event', 'task'];
  const all = kinds.map((kind, i) => ({ ...record, kind, id: String(i).repeat(32), sensitivity: 'local' }));
  const ui = await opened(t, ready(all));
  assert.equal(rows(ui).length, kinds.length);
  for (const label of ['事实', '身份', '偏好', '关系', '项目', '事件', '任务']) assert.ok(ui.find(label + ' · 7 天'));
  assert.equal(ui.find('单次提问'), undefined);
  assert.equal(ui.find('导出'), undefined);
  assert.match(text(ui), /可查看和编辑，禁止单次提问与导出/);
  ui.press('编辑');
  const [kind, level] = area(ui).querySelectorAll('select');
  assert.deepEqual(kind.children.map(opt => opt.value), kinds);
  assert.equal(level.value, 'local');
  level.value = 'private';
  level.onchange();
  assert.match(text(ui), /受限.*私人.*DSH 模型单次提问.*导出明文/);
  ui.press('核对保存');
  assert.match(area(ui).querySelector('.wh-memory-warning').textContent, /受限.*私人.*单次提问.*导出明文/);
  assert.equal(ops(ui).length, 2);
  ui.press('取消');
  assert.equal(ui.find('导出'), undefined);
  ui.press('编辑');
  area(ui).querySelectorAll('select')[1].value = 'private';
  ui.press('核对保存');
  ui.press('确认保存');
  assert.equal(ops(ui).at(-1).sensitivity, 'private');
  await ui.answer(ready([{ ...all[0], sensitivity: 'private' }, ...all.slice(1)], { revision: changed, outcome: 'saved' }));
  assert.equal(rows(ui)[0].querySelector('.wh-memory-sensitivity').textContent, '私人');
  assert.equal(rows(ui)[1].querySelector('.wh-memory-sensitivity').textContent, '受限');
  const old = ui.find('导出');
  const oldAsk = ui.find('单次提问');
  ui.press('编辑');
  area(ui).querySelectorAll('select')[1].value = 'local';
  ui.press('核对保存');
  ui.press('确认保存');
  assert.equal(ops(ui).at(-1).sensitivity, 'local');
  await ui.answer(ready(all, { outcome: 'saved' }));
  old.onclick();
  oldAsk.onclick();
  assert.equal(field(ui), undefined);
  assert.equal(ui.find('确认下载 JSON'), undefined);
  assert.equal(ui.find('单次提问'), undefined);
  assert.equal(ops(ui).length, 4);
  assert.equal(ui.downloads.length, 0);
});

test('memory panel: exporting one confirmed private record creates only the allowlisted JSON and revokes the URL', async t => {
  const ui = await opened(t, ready([record, restricted, another]));
  const choose = () => rows(ui)[2].walk().find(el => el.textContent === '导出').onclick();
  choose();
  assert.ok(area(ui).querySelector('.wh-memory-export'));
  assert.match(text(ui), /主人在 DSH 确认保存.*另一条合成材料.*创建.*更新.*到期.*明文.*仍会保留/);
  assert.doesNotMatch(text(ui), /模拟安排/);
  const cancelled = ui.find('确认下载 JSON');
  ui.press('取消');
  cancelled.onclick();
  assert.equal(ops(ui).length, 2);
  choose();
  assert.equal(ui.downloads.length, 0);
  const confirm = ui.find('确认下载 JSON');
  confirm.onclick();
  confirm.onclick();
  const { turn, ...body } = ops(ui).at(-1);
  assert.match(turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(body, { op: 'memoryExport', revision, id: another.id });
  assert.equal(ops(ui).length, 3);
  assert.equal(ui.downloads.length, 0);
  await ui.answer(exported(another));
  assert.equal(ui.downloads.length, 1);
  assert.equal(ui.downloads[0].name, 'whale-memory.json');
  assert.equal(ui.downloads[0].blob.type, 'application/json');
  assert.deepEqual(JSON.parse(await ui.downloads[0].blob.text()), exportedJson(another));
  assert.deepEqual(ui.revoked, ['blob:test-1']);
  assert.equal(ui.urls.size, 0);
  assert.match(text(ui), /已请求下载/);
  assert.doesNotMatch(text(ui), /另一条合成材料|模拟安排|已保存/);
  assert.equal(ops(ui).length, 3);
});

test('memory panel: malformed, mismatched, rejected and late exports never trigger a download', async t => {
  for (const response of [
    exported(another), exported(null), exported(restricted),
    ...[{ text: '替换' }, { sensitivity: 'local' }, { id: another.id }, { kind: 'fact' },
      { createdAt: now - 1 }, { updatedAt: now - 1 }, { expiresAt: now + day }, { more: true }].map(c => exported({ ...record, ...c })),
    exported(record, { remainingMs: 30001 }), exported(record, { remainingMs: 0 }), exported(record, { revision: changed }),
    exported(record, { until: now + 600000 }), exported(record, { extra: 1 }), receipt({ state: 'invalid' }),
    receipt({ state: 'denied' }), ready(), reply(), { ok: false, error: { code: 'denied' } },
  ]) {
    const ui = await opened(t);
    ui.press('导出');
    ui.press('确认下载 JSON');
    await ui.answer(response);
    assert.equal(ui.downloads.length, 0);
    assert.equal(ui.urls.size, 0);
    assert.equal(ops(ui).length, 3);
    assert.doesNotMatch(text(ui), /已请求下载|模拟安排|替换|另一条合成材料/);
  }
  for (const event of ['hidden', 'pagehide', 'deadline', 'navigation', 'expiry', 'dispose']) {
    const ui = await opened(t, ready([record], { remainingMs: 1000 }));
    ui.press('导出');
    ui.press('确认下载 JSON');
    if (event === 'hidden') ui.root.ownerDocument.hidden = true;
    if (event === 'pagehide') ui.event('pagehide');
    if (event === 'deadline') ui.advance(0, 1000);
    if (event === 'navigation') ui.press('与我对话');
    if (event === 'expiry') ui.advance(1001);
    if (event === 'dispose') ui.dispose();
    await ui.answer(exported());
    assert.equal(ui.downloads.length, 0);
    assert.equal(ui.urls.size, 0);
    assert.equal(ops(ui).length, 3);
  }
  const blocked = await opened(t);
  blocked.press('导出');
  blocked.press('确认下载 JSON');
  blocked.root.ownerDocument.blockDownload = true;
  await blocked.answer(exported());
  assert.equal(blocked.downloads.length, 0);
  assert.deepEqual(blocked.revoked, ['blob:test-1']);
  assert.doesNotMatch(text(blocked), /已请求下载/);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: desktop chat QQ inbox manually rechecks a retained view and displays answers only locally at 320px', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const tasks = [], desktop = [];
  const answer = '周末可以练习手绘。';
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return receipt({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await page.exposeFunction('runTask', body => {
    tasks.push(body);
    if (body.request.op === 'memoryConnect') return pending();
    if (body.request.op === 'memoryRead') return ready([record, excludedRecall]);
    if (body.request.op === 'memoryInbox') return ready([record, excludedRecall], { mobile, revision: changed });
    if (body.request.op === 'memoryAsk') return reply({ text: answer, remainingMs: 15000 });
    return receipt({ state: 'denied' });
  });
  await page.setViewportSize({ width: 320, height: 700 });
  await button('记忆管理').click();
  await button('连接私人记忆').click();
  await visible('授权记忆 ' + code);
  await button('检查记忆授权').click();
  await button('查看 QQ 提问').waitFor();
  await button('与我对话').click();
  const input = page.locator('.wh-desktop-form textarea');
  const panel = page.locator('.wh-memory-session');
  const fits = () => panel.evaluate(el => el.scrollWidth <= el.clientWidth);
  const contents = () => page.locator('.wh-workspace').evaluate(el =>
    [el.textContent, ...Array.from(el.querySelectorAll('textarea,input'), node => node.value)].join('\n'));
  await input.fill(continueQuestion);
  await input.press('Enter');
  await panel.waitFor();
  assert.deepEqual(tasks.map(r => r.request), [{ op: 'memoryConnect' }, { op: 'memoryRead' }]);
  assert.doesNotMatch(await contents(), /周末怎么安排|模拟安排|禁止读取/);
  assert.ok(await fits());
  await button('查看 QQ 提问').press('Enter');
  assert.equal(await panel.locator('.wh-memory-question').textContent(), mobile.text);
  assert.equal(tasks[0].view, tasks[2].view);
  assert.deepEqual(tasks[2].request, { op: 'memoryInbox' });
  assert.equal(await panel.locator('.wh-memory-pick').count(), 1);
  assert.ok(await fits());
  await button('选这条回答').click();
  assert.deepEqual(await panel.locator('.wh-memory-review .wh-memory-text').allTextContents(), [record.text, mobile.text]);
  assert.doesNotMatch(await contents(), /禁止读取|发到 QQ 主人私聊前/);
  assert.equal(await panel.locator('textarea,input,img').count(), 0);
  assert.ok(await fits());
  assert.equal(tasks.length, 3);
  await button('确认提问').press('Enter');
  assert.equal(await panel.locator('.wh-memory-answer').textContent(), answer);
  assert.equal(tasks[3].request.access, 'selected-local-v1');
  assert.equal(tasks[3].request.mobile, mobile.id);
  assert.equal(await panel.locator('.wh-memory-reply,.wh-memory-reply-confirm').count(), 0);
  assert.ok(await fits());
  await button('收起记忆').click();
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  assert.doesNotMatch(await contents(), /周末怎么安排|手绘|模拟安排|禁止读取/);
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.equal(tasks.length, 4);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: chat recall at 320px uses one explicit question, returns to desktop without restoring private text', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const tasks = [], desktop = [];
  const answer = '可以泡一杯淡茶。';
  const epoch = '7'.repeat(32);
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return receipt({ state: 'ready', turn: '', epoch, messages: body.op === 'send' ?
      [{ role: 'user', text: body.text }, { role: 'assistant', text: '普通对话回复' }] : [] });
  });
  await page.exposeFunction('runTask', body => {
    tasks.push(body);
    if (body.request.op === 'memoryConnect') return pending();
    if (body.request.op === 'memoryRead') return ready([excludedRecall, record]);
    if (body.request.op === 'memoryAsk') return reply({ text: answer, remainingMs: 15000 });
    return receipt({ state: 'denied' });
  });
  await page.setViewportSize({ width: 320, height: 720 });
  const input = page.locator('.wh-desktop-form textarea');
  const panel = page.locator('.wh-memory-session');
  const fits = () => panel.evaluate(el => el.scrollWidth <= el.clientWidth);
  const contents = () => page.locator('.wh-workspace').evaluate(el =>
    [el.textContent, ...Array.from(el.querySelectorAll('textarea,input'), node => node.value)].join('\n'));
  await input.fill('用私人记忆回答 ' + recallQuestion);
  await input.press('Enter');
  await panel.waitFor();
  assert.deepEqual(tasks, []);
  assert.doesNotMatch(await contents(), /周末喝什么|模拟安排|禁止读取/);
  await button('连接私人记忆').click();
  await visible('授权记忆 ' + code);
  await button('检查记忆授权').click();
  assert.equal(await panel.locator('.wh-memory-question').textContent(), recallQuestion);
  assert.equal(await panel.locator('.wh-memory-pick').count(), 1);
  assert.doesNotMatch(await contents(), /禁止读取/);
  assert.ok(await fits());
  await button('选这条回答').press('Enter');
  assert.deepEqual(await panel.locator('.wh-memory-review .wh-memory-text').allTextContents(), [record.text, recallQuestion]);
  assert.equal(await panel.locator('textarea,input,img').count(), 0);
  assert.deepEqual(tasks.map(r => r.request), [{ op: 'memoryConnect' }, { op: 'memoryRead' }]);
  assert.ok(await fits());
  await button('确认提问').press('Enter');
  assert.equal(await panel.locator('.wh-memory-answer').textContent(), answer);
  assert.equal(await panel.locator('.wh-memory-reply').count(), 0);
  assert.ok(await fits());
  await button('收起记忆').click();
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  assert.doesNotMatch(await contents(), /周末喝什么|淡茶|模拟安排|禁止读取/);
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.equal(tasks.length, 3);
  assert.equal(tasks[2].request.text, recallQuestion);
  await input.fill('普通问题');
  await input.press('Enter');
  await visible('普通对话回复');
  assert.deepEqual(desktop.filter(r => r.op === 'send').map(r => r.text), ['普通问题']);
  assert.doesNotMatch(JSON.stringify(desktop), /周末喝什么|淡茶|模拟安排|禁止读取/);
  assert.equal(tasks.length, 3);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: chat recall reuses authorized draft-v1 view only after explicit read and never collects a draft', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const tasks = [], desktop = [];
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return receipt({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await page.exposeFunction('runTask', body => {
    tasks.push(body);
    return body.request.op === 'memoryConnect' ? draftPending() : ready([record, excludedRecall]);
  });
  await button('记忆管理').click();
  await page.locator('.wh-memory-collect').check();
  await button('连接私人记忆').click();
  await visible('授权记忆草稿 ' + code);
  await button('检查记忆授权').click();
  await button('取 QQ 草稿').waitFor();
  await button('与我对话').click();
  const field = page.locator('.wh-desktop-form textarea');
  await field.fill('按我的偏好，' + recallQuestion);
  await field.press('Enter');
  const panel = page.locator('.wh-memory-session');
  await panel.waitFor();
  assert.deepEqual(tasks.map(r => r.request), [draftRequest, { op: 'memoryRead' }]);
  assert.doesNotMatch(await panel.textContent(), /周末喝什么|模拟安排|授权记忆草稿/);
  await button('重新读取记忆').click();
  await button('选这条回答').click();
  assert.equal(tasks[2].view, tasks[0].view);
  assert.equal(tasks[2].request.op, 'memoryRead');
  assert.match(await panel.textContent(), /周末喝什么/);
  assert.doesNotMatch(await panel.textContent(), /禁止读取|取 QQ 草稿/);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await panel.waitFor({ state: 'detached' });
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /周末喝什么|模拟安排|禁止读取/);
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.equal(tasks.length, 3);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

async function openMemoryDraft(t, prefix = '帮我记住：', exit = '') {
  const ui = await openWorkspace(t, client);
  const { page, button, visible } = ui;
  const draft = '我偏好下午阅读';
  const tasks = [], desktop = [];
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return receipt({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await page.exposeFunction('runTask', body => {
    tasks.push(body);
    const request = body.request;
    if (request.op === 'memoryConnect') return pending();
    if (request.op === 'memoryClose') return receipt({ state: 'closed' });
    if (request.op === 'memoryRead' && exit === 'denied' && tasks.length === 2) return receipt({ state: 'denied' });
    if (request.op === 'memoryRead') return ready();
    if (request.op === 'memorySave') {
      const saved = { ...record, id: '3'.repeat(32), text: draft, kind: request.kind, sensitivity: 'local' };
      return ready([saved, record, another], { outcome: 'saved', revision: changed });
    }
    return receipt({ state: 'denied' });
  });
  const field = page.locator('.wh-desktop-form textarea');
  const panel = page.locator('.wh-memory-session');
  const editor = panel.locator('.wh-memory-editor textarea');
  const contents = () => page.locator('.wh-workspace').evaluate(el =>
    [el.textContent, ...Array.from(el.querySelectorAll('textarea,input'), node => node.value)].join('\n'));
  const checkLocal = () => {
    assert.ok(desktop.every(request => request.op === 'read'));
    assert.doesNotMatch(JSON.stringify([desktop, tasks]), /我偏好下午阅读|模拟安排|合成材料|012345abcdef/);
  };
  await field.fill(prefix + draft);
  await field.press('Enter');
  await panel.waitFor();
  assert.deepEqual(tasks, []);
  assert.equal(await panel.locator('.wh-memory-collect,.wh-memory-collect-hint').count(), 0);
  checkLocal();
  assert.doesNotMatch(await contents(), /我偏好下午阅读/);
  await button('连接私人记忆').click();
  await visible('授权记忆 ' + code);
  assert.doesNotMatch(await contents(), /我偏好下午阅读/);
  assert.deepEqual(tasks.map(r => r.request), [{ op: 'memoryConnect' }]);
  if (exit) return { ...ui, field, panel, editor, tasks, contents, checkLocal };
  await button('检查记忆授权').click();
  await editor.waitFor();
  assert.equal(await editor.inputValue(), draft);
  assert.equal(await panel.getByLabel('敏感度', { exact: true }).inputValue(), 'local');
  assert.equal(await panel.getByLabel('有效期', { exact: true }).inputValue(), '7');
  assert.doesNotMatch(await contents(), /模拟安排|合成材料|012345abcdef/);
  assert.deepEqual(tasks.map(r => r.request), [{ op: 'memoryConnect' }, { op: 'memoryRead' }]);
  checkLocal();
  return { ...ui, field, panel, editor, tasks, desktop, contents, draft, checkLocal };
}

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: desktop request stays local through review, then saves only the confirmed restricted draft', async t => {
  const { button, field, panel, tasks, desktop, contents, draft, checkLocal, calls, errors } = await openMemoryDraft(t);
  const kind = await panel.getByLabel('记忆类型', { exact: true }).inputValue();
  await button('核对保存').press('Enter');
  const review = panel.locator('.wh-memory-review');
  assert.equal(await review.locator('.wh-memory-text').textContent(), draft);
  assert.match(await review.innerText(), /受限.*7 天/);
  assert.doesNotMatch(await contents(), /模拟安排|合成材料/);
  assert.equal(tasks.length, 2);
  checkLocal();
  await button('确认保存').click();
  await panel.getByText(/已保存/).first().waitFor();
  assert.equal(tasks.length, 3);
  assert.ok(tasks.every(r => r.view === tasks[0].view));
  const { turn, ...request } = tasks[2].request;
  assert.match(turn, /^[a-f0-9]{32}$/);
  assert.deepEqual(request, { op: 'memorySave', revision, id: '', kind, text: draft, sensitivity: 'local', days: 7 });
  assert.doesNotMatch(await contents(), /模拟安排|合成材料/);
  await button('收起记忆').click();
  await field.waitFor();
  assert.equal(await field.inputValue(), '');
  assert.doesNotMatch(await contents(), /我偏好下午阅读|模拟安排|合成材料/);
  assert.equal(tasks.length, 3);
  assert.ok(desktop.every(request => request.op === 'read'));
  assert.doesNotMatch(JSON.stringify(desktop), /我偏好下午阅读/);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: hiding an unsaved desktop draft clears the input, with no model call or write', async t => {
  const { editor, page, tasks, contents, checkLocal, calls, errors } = await openMemoryDraft(t, '请帮我记住');
  assert.equal(await editor.evaluate(input => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    return input.value;
  }), '');
  assert.doesNotMatch(await contents(), /我偏好下午阅读|模拟安排|合成材料/);
  assert.equal(await page.locator('.wh-memory-editor textarea').count(), 0);
  assert.equal(tasks.length, 2);
  checkLocal();
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) for (const exit of ['abandon', 'denied']) {
  test('memory panel: ' + exit + ' discards the candidate before a new desktop grant', async t => {
    const { button, visible, panel, editor, field, tasks, contents, checkLocal, calls, errors } =
      await openMemoryDraft(t, '帮我记住：', exit);
    const abandon = exit === 'abandon';
    await button(abandon ? '放弃记忆申请' : '检查记忆授权').click();
    await panel.locator('.wh-memory-status').filter({ hasNotText: /正在核对|请在两分钟/ }).waitFor();
    assert.deepEqual(tasks.map(r => r.request), [{ op: 'memoryConnect' }, { op: abandon ? 'memoryClose' : 'memoryRead' }]);
    assert.equal(await panel.getByRole('button', { name: /连接私人记忆|重新读取记忆|检查记忆授权/ }).count(), 0);
    assert.equal(await editor.count(), 0);
    assert.doesNotMatch(await contents(), /我偏好下午阅读|012345abcdef/);
    checkLocal();
    await button('收起记忆').click();
    await field.waitFor();
    assert.equal(await field.inputValue(), '');
    assert.equal(tasks.length, 2);

    const next = '我习惯早晨散步';
    await field.fill('帮我记住：' + next);
    await field.press('Enter');
    await button('连接私人记忆').click();
    await visible('授权记忆 ' + code);
    assert.doesNotMatch(await contents(), /我偏好下午阅读|我习惯早晨散步/);
    await button('检查记忆授权').click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), next);
    assert.notEqual(tasks[2].view, tasks[0].view);
    assert.deepEqual(tasks.slice(2).map(r => r.request), [{ op: 'memoryConnect' }, { op: 'memoryRead' }]);
    assert.doesNotMatch(await contents(), /我偏好下午阅读|模拟安排|合成材料/);
    checkLocal();
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
  });
}

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: 320px restricted row, clear permission change and one real JSON download', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending();
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('记忆管理').click();
  await button('连接私人记忆').click();
  await visible('授权记忆 ' + code);
  const chosen = { ...record, text: 'x'.repeat(240), kind: 'project' };
  next = ready([restricted, chosen]);
  await button('检查记忆授权').click();
  const locked = page.locator('.wh-memory-row').first();
  await locked.getByText('受限', { exact: true }).waitFor();
  assert.equal(await locked.getByRole('button', { name: /导出|单次提问/ }).count(), 0);
  await locked.getByRole('button', { name: '编辑' }).click();
  await page.getByLabel('敏感度', { exact: true }).selectOption('private');
  await button('核对保存').press('Enter');
  assert.match(await page.locator('.wh-memory-warning').innerText(), /单次提问.*导出明文/);
  await button('取消').click();
  let downloads = 0;
  page.on('download', () => { downloads++; });
  await button('导出').press('Enter');
  const review = page.locator('.wh-memory-export');
  assert.match(await review.innerText(), /明文/);
  assert.equal(await review.locator('.wh-memory-text').textContent(), chosen.text);
  assert.ok(await review.evaluate(el => el.scrollWidth <= el.clientWidth && document.activeElement === el));
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(downloads, 0);
  assert.equal(requests.length, 2);
  next = exported(chosen);
  const download = page.waitForEvent('download');
  await button('确认下载 JSON').press('Enter');
  const file = await download;
  assert.equal(file.suggestedFilename(), 'whale-memory.json');
  const stream = await file.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), exportedJson(chosen));
  await file.delete();
  assert.equal(downloads, 1);
  await visible('已请求下载单条记忆的 JSON 文件。请在下载列表中核对。');
  assert.deepEqual(requests.map(r => r.request.op), ['memoryConnect', 'memoryRead', 'memoryExport']);
  assert.equal(requests[2].request.id, chosen.id);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

if (process.env.WHALE_TEST_REACT_DIR) test('memory panel: keyboard creation, one explicit question, pagehide and deletion at 320px', async t => {
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  const requests = [];
  let next = pending();
  await page.exposeFunction('runTask', body => { requests.push(body); return next; });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('记忆管理').click();
  const panel = page.getByRole('region', { name: '私人记忆', exact: true });
  await button('连接私人记忆').press('Enter');
  await visible('授权记忆 ' + code);
  next = ready([]);
  await button('检查记忆授权').click();
  await button('新建记忆').press('Enter');
  await page.getByLabel('记忆类型', { exact: true }).selectOption('event');
  await page.getByLabel('记忆内容', { exact: true }).fill(record.text);
  await button('核对保存').press('Enter');
  assert.equal(requests.length, 2);
  const review = panel.locator('.wh-memory-review');
  assert.ok(await review.evaluate(el => el === document.activeElement));
  next = ready([record], { outcome: 'saved', revision: changed });
  await button('确认保存').press('Enter');
  await visible(record.text);
  assert.equal(await panel.locator('img,script,a,iframe').count(), 0);
  await button('单次提问').click();
  await page.getByLabel('提问内容', { exact: true }).fill('如何安排？');
  await button('核对提问').press('Enter');
  assert.equal(requests.length, 3);
  assert.match(await review.innerText(), /DSH 模型发送两次请求.*费用.*首次只发送问题.*选中的这一条私人记忆.*失败不自动重试/);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  next = reply({ text: 'x'.repeat(1200), remainingMs: 25000 });
  await button('确认提问').press('Enter');
  await panel.locator('.wh-memory-answer').waitFor();
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  await button('重新读取记忆').waitFor();
  assert.doesNotMatch(await panel.textContent(), /周末模拟安排|如何安排|xxxx/);
  next = ready([record], { revision: changed });
  await button('重新读取记忆').click();
  await button('忘记').click();
  assert.equal(requests.length, 5);
  next = ready([], { revision, outcome: 'forgotten' });
  await button('确认忘记').press('Enter');
  await visible('还没有私人记忆。');
  assert.deepEqual(requests.map(v => v.request.op), [
    'memoryConnect', 'memoryRead', 'memorySave', 'memoryAsk', 'memoryRead', 'memoryForget',
  ]);
  assert.ok(requests.every(r => r.view === requests[0].view));
  assert.deepEqual(requests.filter(r => Object.hasOwn(r.request, 'access')).map(r => [r.request.op, r.request.access]),
    [['memoryAsk', 'selected-v1']]);
  assert.doesNotMatch(JSON.stringify(requests[3]), /周末模拟安排/);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});
