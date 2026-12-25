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
  const doc = { createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) };
  class Node {
    constructor(tag) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.style = {}; this.value = ''; }
    get isConnected() { return root.walk().includes(this); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    walk() { return [this, ...this.children.flatMap(item => item.walk())]; }
    focus() { doc.activeElement = this; }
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
  return { root, find, press, answer, requests, advance, selected: () => selected };
}

const snapshot = { ok: true, value: { state: 'snapshot', at: Date.now(), taskAccess: true, remainingMs: 30000 } };

const rpcRequests = list => list.filter(r => r.method !== 'consoleImage');
const assertMountImages = list => {
  const images = list.filter(r => r.method === 'consoleImage');
  assert.equal(images.length, 6);
  assert.ok(images.every(r => /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/.test(r.body.path)));
};
const hex = /^[a-f0-9]{32}$/;
const until = Date.now() + 60000;
const row = { id: 'e'.repeat(32), goal: '整理会议记录  <img src="invalid">', count: 3,
  first: '2032-11-23 09:30', expiresAt: until + 30000 };
const taskId = 'c_12345678abcdabcd';
const reply = value => ({ ok: true, value });
const pending = reply({ state: 'pending', code: '012345abcdef', until, remainingMs: 60000 });
const ready = (rows = [row], changes = {}) => reply({
  state: 'ready', until, remainingMs: 30000, proposal: { rows }, ...changes,
});
const decided = accept => reply({ state: 'decided', id: row.id, accept, taskId: accept ? taskId : null });
const dialog = reply({ state: 'ready', until, remainingMs: 60000,
  dialog: { model: 'ready', messages: [{ role: 'assistant', text: '此前对话', cards: [] }] } });
const briefDialog = reply({ state: 'ready', until, remainingMs: 60000, dialog: { model: 'ready', messages: [
  { role: 'user', text: '今日简报', cards: [] },
  { role: 'assistant', text: '今日简报 · 2032-11-23\n待办共 2 项。', cards: [] },
] } });

async function reviewing(t, accept = true) {
  const ui = mounted(t);
  await ui.answer(snapshot);
  ui.press('每日审批');
  ui.press('申请单次审批');
  await ui.answer(ready());
  ui.press('核对计划');
  ui.press(accept ? '批准这项计划' : '拒绝这项计划');
  return ui;
}

test('proposal panel: isolated grant, full plan review and one explicit decision', async t => {
  const { requests, press, find, root, answer, advance } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(dialog);
  press('每日审批');
  assert.equal(find('此前对话'), undefined);
  assert.equal(find('临时邮件'), undefined);
  assertMountImages(requests);
  assert.equal(rpcRequests(requests).length, 2);
  press('申请单次审批');
  await answer(pending);
  assert.ok(find('授权单次审批 012345abcdef'));
  press('检查审批授权');
  await answer(ready());
  assert.ok(find(row.goal));
  assert.equal(root.querySelector('.wh-proposal-session').querySelector('img'), undefined);
  assert.equal(find('授权单次审批 012345abcdef'), undefined);
  press('核对计划');
  const review = root.querySelector('.wh-proposal-review');
  const details = () => review.walk().map(node => node.textContent).join(' ');
  assert.ok(details().includes(row.goal));
  assert.match(details(), /2032-11-23 09:30.*共 3 次/);
  press('拒绝这项计划');
  const stale = find('确认拒绝');
  press('取消');
  stale.onclick();
  press('核对计划');
  press('批准这项计划');
  assert.equal(rpcRequests(requests).length, 4);
  assert.equal(root.walk().filter(node => node.textContent === row.goal).length, 2);
  const final = find('确认批准');
  final.onclick();
  final.onclick();
  assert.equal(find(row.goal), undefined);
  const last = requests.at(-1).body.request;
  assert.match(last.turn, hex);
  assert.deepEqual(last, { op: 'proposalDecide', id: row.id, turn: last.turn, accept: true });
  const submitted = rpcRequests(requests).slice(2).map(r => r.body);
  assert.deepEqual(submitted.map(b => b.request), [{ op: 'proposalConnect' }, { op: 'proposalRead' }, last]);
  assert.match(submitted[0].view, hex);
  assert.notEqual(submitted[0].view, rpcRequests(requests)[1].body.view);
  assert.equal(new Set(submitted.map(b => b.view)).size, 1);
  assert.doesNotMatch(JSON.stringify(submitted), /整理会议记录|012345abcdef|此前对话/);
  await answer(decided(true));
  assert.ok(find('已批准，委托编号 ' + taskId + '。本次授权已结束。'));
  const open = find('查看新委托');
  assert.equal(open, root.querySelector('.wh-proposal-task'));
  assert.ok(open.className.includes('wh-primary'));
  assert.ok(find('申请单次审批'));
  assert.equal(rpcRequests(requests).length, 5);
  assert.equal(find('断开审批'), undefined);
  advance(30000);
  assert.equal(find('已批准，委托编号 ' + taskId + '。本次授权已结束。'), undefined);
  assert.equal(find('查看新委托'), undefined);
  open.onclick();
  assert.equal(rpcRequests(requests).length, 5);
});

test('proposal panel: exact refusal, pre-dispatch failure and ambiguous outcomes never replay a decision', async t => {
  for (const [response, expected] of [
    [decided(false), /已拒绝/],
    [{ ok: false, error: { code: 'busy' } }, /未送达/],
    [{ ok: false, error: { code: 'denied' } }, /未送达/],
    [reply({ state: 'denied' }), /结果未知/],
    [reply({ state: 'closed' }), /结果未知/],
    [decided(true), /结果未知/],
    [reply({ ...decided(false).value, id: 'b'.repeat(32) }), /结果未知/],
    [reply({ ...decided(false).value, taskId }), /结果未知/],
    [reply({ ...decided(false).value, code: '123456' }), /结果未知/],
    [null, /结果未知/],
  ]) {
    const { press, root, answer, requests, advance } = await reviewing(t, false);
    press('确认拒绝');
    assert.equal(requests.at(-1).body.request.accept, false);
    if (!response) advance(10000);
    await answer(response || decided(false));
    const note = root.querySelector('.wh-proposal-note').textContent;
    assert.match(note, expected);
    assert.doesNotMatch(note, /已批准|123456/);
    assert.equal(root.querySelector('.wh-proposal-task'), undefined);
    advance(60000);
    assert.equal(rpcRequests(requests).length, 3);
  }
});

test('proposal panel: malformed frames, history access, expired display and detached actions fail closed', async t => {
  const history = mounted(t);
  await history.answer(reply({ ...snapshot.value, historyAccess: true }));
  assert.equal(history.find('每日审批'), undefined);
  for (const data of [
    ready([]), ready([row, row]), ready([row], { remainingMs: 30001 }), ready([row], { remainingMs: 0 }),
    ready([row], { extra: 'leak' }), ready(Array.from({ length: 9 }, (_, i) => ({ ...row, id: String(i).repeat(32) }))),
    ...[{ id: 'guess' }, { count: 1 }, { count: 32 }, { goal: '\n目标' }, { goal: '委托\u202E目标' },
      { goal: '申请 １２３ ４５６' }, { goal: '确认委托' }, { goal: '长'.repeat(201) }, { expiresAt: until - 1 },
      { first: '2032-02-31 10:00' }, { first: '2032-11-23 25:01' }, { code: '123456' }]
      .map(change => ready([{ ...row, ...change }])),
  ]) {
    const ui = mounted(t);
    await ui.answer(snapshot);
    ui.press('每日审批');
    ui.press('申请单次审批');
    await ui.answer(data);
    assert.equal(ui.find('核对计划'), undefined);
    assert.equal(ui.find(row.goal), undefined);
  }
  const { press, requests, find, answer, advance } = await reviewing(t);
  const final = find('确认批准');
  advance(30000, -5000); // Timer expiry must still hide a plan after a wall-clock rollback.
  assert.equal(find(row.goal), undefined);
  final.onclick();
  assert.equal(rpcRequests(requests).length, 2);
  press('重新读取审批');
  await answer(ready());
  press('断开审批');
  assert.equal(find(row.goal), undefined);
  await answer(reply({ state: 'closed' }));
  assert.deepEqual(rpcRequests(requests).slice(1).map(r => r.body.request), [
    { op: 'proposalConnect' }, { op: 'proposalRead' }, { op: 'proposalClose' },
  ]);
});

test('proposal panel: navigation clears pending actions and ignores late results', async t => {
  const { press, find, requests, answer, root } = await reviewing(t);
  const stale = find('确认批准');
  press('任务中心');
  stale.onclick();
  assert.equal(rpcRequests(requests).length, 2);
  assert.equal(find(row.goal), undefined);
  press('与我对话');
  press('每日审批');
  press('重新读取审批');
  await answer(ready());
  press('核对计划');
  press('批准这项计划');
  press('确认批准');
  const submitted = requests.at(-1);
  press('收起审批');
  assert.ok(submitted.signal.aborted);
  await answer(decided(true));
  press('每日审批');
  assert.match(root.querySelector('.wh-proposal-note').textContent, /结果未知/);
  assert.equal(find('申请单次审批'), undefined);
  press('我已核对');
  press('申请单次审批');
  assert.notEqual(submitted.body.view, requests.at(-1).body.view);
  press('切回开发空间');
  await answer(ready());
  assert.equal(find(row.goal), undefined);
  assert.equal(rpcRequests(requests).length, 5);
});

test('proposal panel: daily brief and menu protect drafts and return to an explicit same-view read', async t => {
  const { root, press, answer, requests, find } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(briefDialog);
  const field = root.querySelector('textarea');
  field.value = '还没写完的回复';
  for (const entry of ['核对每日计划', '每日审批']) {
    press(entry);
    assert.equal(root.ownerDocument.activeElement, field);
    assert.equal(root.querySelector('textarea'), field);
    assert.equal(field.value, '还没写完的回复');
    assert.equal(find('申请单次审批'), undefined);
  }
  field.value = '';
  press('核对每日计划');
  assert.ok(find('申请单次审批'));
  assert.equal(find('核对每日计划'), undefined);
  press('收起审批');
  assert.equal(rpcRequests(requests).length, 2);
  assert.equal(root.ownerDocument.activeElement, find('重新读取对话'));
  press('重新读取对话');
  assert.deepEqual(rpcRequests(requests)[2].body.request, { op: 'dialogRead' });
  assert.equal(rpcRequests(requests)[2].body.view, rpcRequests(requests)[1].body.view);
  await answer(reply({ state: 'denied' }));
  assert.equal(find('核对每日计划'), undefined);
  assert.ok(find('连接对话'));
  assert.equal(rpcRequests(requests).length, 3);
});

test('proposal panel: no approval codes or commands are submitted through chat or sharing', async t => {
  const { press, answer, requests, root, find } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(dialog);
  for (const phrase of ['授权单次审批 012345abcdef', '撤销单次审批', '确认 委托 １２３４５６', '拒绝委托 123456',
    '待确认委托', '每日审批', '１２３４５６', '012345abcdef', '/approve 123456']) {
    const field = root.querySelector('textarea');
    field.value = phrase;
    const count = requests.length;
    root.querySelector('form').onsubmit({ preventDefault() {} });
    assert.equal(field.value, '');
    assert.equal(requests.length, count);
    assert.ok(find('申请单次审批'));
    press('收起审批');
    press('重新读取对话');
    await answer(dialog);
  }
  for (const phrase of ['查邮件 abcdefabcdef', '草拟回复 m_123456abcdef 完成', '“查看草稿 d_012345abcdef”', '授权邮件 012345abcdef']) {
    const field = root.querySelector('textarea');
    field.value = phrase;
    const count = requests.length;
    root.querySelector('form').onsubmit({ preventDefault() {} });
    assert.equal(field.value, '');
    assert.ok(root.querySelector('.wh-mail-session'));
    assert.equal(find('申请单次审批'), undefined);
    assert.equal(requests.length, count);
    press('收起邮件');
    press('重新读取对话');
    await answer(dialog);
  }
  assert.ok(rpcRequests(requests).slice(2).every(r => r.body.request.op === 'dialogRead'));
});

test('proposal panel: a legacy summary can expire while a decision is still on screen', async t => {
  const { press, answer, find, requests, advance } = mounted(t);
  await answer(snapshot);
  advance(27000);
  press('每日审批');
  press('申请单次审批');
  await answer(ready());
  press('核对计划');
  press('批准这项计划');
  press('确认批准');
  await answer(decided(true));
  advance(3100);
  press('查看新委托');
  assert.ok(find('运行状态已过期。请刷新后在任务中心按编号查看。'));
  assert.equal(find('查看新委托'), undefined);
  assert.ok(find('申请单次审批'));
  assert.equal(rpcRequests(requests).length, 3);
});

test('proposal panel: an approval after summary expiry offers lookup only on a session-bound bridge', async t => {
  for (const marker of [null, 'b'.repeat(32)]) {
    const { press, answer, find, requests, advance } = mounted(t);
    await answer(reply({ ...snapshot.value, ...(marker && { bridgeSession: marker }) }));
    advance(29000);
    press('每日审批');
    press('申请单次审批');
    await answer(ready());
    advance(1500);
    press('核对计划');
    press('批准这项计划');
    press('确认批准');
    await answer(decided(true));
    assert.ok(find('已批准，委托编号 ' + taskId + '。本次授权已结束。'));
    assert.equal(!!find('查看新委托'), !!marker);
    assert.ok(find('申请单次审批'));
    assert.equal(rpcRequests(requests).length, 3);
  }
});

test('proposal panel: a second plan always needs a new explicit application, even after summary expiry', async t => {
  const { press, answer, requests, advance, find } = mounted(t);
  await answer(snapshot);
  advance(29000);
  press('每日审批');
  press('申请单次审批');
  await answer(ready());
  advance(1500);
  press('核对计划');
  press('拒绝这项计划');
  press('确认拒绝');
  await answer(decided(false));
  assert.ok(find('已拒绝，未创建委托。本次授权已结束。'));
  assert.equal(find('查看新委托'), undefined);
  assert.equal(rpcRequests(requests).length, 3);
  press('申请单次审批');
  assert.deepEqual(requests.at(-1).body.request, { op: 'proposalConnect' });
  assert.notEqual(requests.at(-1).body.view, rpcRequests(requests)[1].body.view);
});

async function browser(t) {
  const ui = await openWorkspace(t, client);
  const { page, button, calls, errors } = ui;
  const received = [];
  let reply;
  await page.exposeFunction('runTask', body => {
    received.push(body);
    return reply;
  });
  await page.setViewportSize({ width: 320, height: 740 });
  await button('每日审批').waitFor();
  assert.deepEqual(received, []);
  const panel = page.locator('.wh-proposal-session');
  const fits = async () => {
    assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const modal = panel.locator('dialog[open]');
    if (await modal.count()) assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  };
  const finish = async () => {
    await page.evaluate(() => window.dispose());
    assert.equal(await panel.count(), 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
  };
  return { ...ui, panel, fits, finish, received, set(value) { reply = value; } };
}

if (process.env.WHALE_TEST_REACT_DIR) test('proposal panel: 320px daily brief to approval preserves drafts and returns keyboard focus without reading', async t => {
  const { page, button, panel, fits, finish, received, set } = await browser(t);
  set(briefDialog);
  await button('连接对话').click();
  const input = page.getByLabel('给小鲸鱼的消息');
  await input.fill('留在这里的草稿');
  for (const entry of ['每日审批', '核对每日计划']) {
    await button(entry).press('Enter');
    assert.equal(await panel.count(), 0);
    assert.equal(await input.inputValue(), '留在这里的草稿');
    assert.equal(await input.evaluate(el => document.activeElement === el), true);
  }
  assert.equal(received.length, 1);
  await input.fill('');
  await button('核对每日计划').press('Enter');
  await panel.waitFor();
  assert.equal(await input.count(), 0);
  assert.equal(received.length, 1);
  set(pending);
  await button('申请单次审批').click();
  await button('检查审批授权').waitFor();
  set(ready());
  await button('检查审批授权').press('Enter');
  await button('核对计划').press('Enter');
  await button('批准这项计划').press('Enter');
  set(decided(true));
  await button('确认批准').press('Enter');
  await button('申请单次审批').waitFor();
  await button('收起审批').press('Enter');
  const resume = button('重新读取对话');
  await resume.waitFor();
  assert.equal(await resume.evaluate(el => document.activeElement === el), true);
  assert.deepEqual(received.map(item => item.request.op), ['dialogConnect', 'proposalConnect', 'proposalRead', 'proposalDecide']);
  assert.notEqual(received[0].view, received[1].view);
  assert.equal(await panel.count(), 0);
  await fits();
  set(briefDialog);
  await page.keyboard.press('Enter');
  await button('核对每日计划').waitFor();
  assert.equal(received.length, 5);
  assert.deepEqual(received.at(-1).request, { op: 'dialogRead' });
  assert.equal(received.at(-1).view, received[0].view);
  assert.equal(await input.inputValue(), '');
  assert.doesNotMatch(JSON.stringify(received), /留在这里的草稿/);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('proposal panel: 320px keyboard approval, cancellation and explicit next grant', async t => {
  const { page, button, panel, fits, finish, visible, received, set } = await browser(t);
  set(dialog);
  await button('连接对话').click();
  const input = page.getByLabel('给小鲸鱼的消息');
  await input.fill('授权单次审批 012345abcdef');
  await input.press('Enter');
  await panel.waitFor();
  assert.equal(await input.count(), 0);
  assert.equal(received.length, 1);
  set(pending);
  await button('申请单次审批').click();
  await visible('授权单次审批 012345abcdef');
  await fits();
  const second = { ...row, id: 'a'.repeat(32), count: 31, goal: 'a'.repeat(200) };
  set(ready([row, second]));
  await button('检查审批授权').press('Enter');
  const rows = panel.locator('.wh-proposal-row');
  await rows.last().waitFor();
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.first().locator('.wh-proposal-goal').textContent(), row.goal);
  assert.equal(await panel.locator('img,iframe,a').count(), 0);
  assert.doesNotMatch(await panel.textContent(), /012345abcdef|此前对话/);
  const review = panel.locator('.wh-proposal-review[open]');
  await rows.last().locator('button').press('Enter');
  assert.equal(await review.locator('.wh-proposal-goal').textContent(), second.goal);
  await fits();
  await button('拒绝这项计划').press('Enter');
  await fits();
  await page.keyboard.press('Escape');
  assert.equal(await review.count(), 0);
  assert.equal(await rows.last().locator('button').evaluate(el => el === document.activeElement), true);
  await rows.first().locator('button').press('Enter');
  await button('批准这项计划').press('Enter');
  assert.equal(await review.locator('.wh-proposal-goal').textContent(), row.goal);
  assert.equal(received.length, 3);
  await fits();
  set(decided(true));
  await button('确认批准').press('Enter');
  await visible('已批准，委托编号 ' + taskId + '。本次授权已结束。');
  assert.equal(await button('查看新委托').isVisible(), true);
  assert.equal(await button('申请单次审批').isVisible(), true);
  await fits();
  assert.equal(received.at(-1).request.id, row.id);
  assert.equal(await rows.count(), 0);
  assert.deepEqual(received.map(r => r.request.op), ['dialogConnect', 'proposalConnect', 'proposalRead', 'proposalDecide']);
  set(reply({ state: 'empty' }));
  await button('申请单次审批').click();
  await visible('没有可审批的每日计划。请在 QQ 主人私聊发送“待确认委托”核对申请和送达状态。');
  assert.equal(received.at(-1).request.op, 'proposalConnect');
  assert.notEqual(received[1].view, received.at(-1).view);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('proposal panel: sleep, hiding, stale controls and late responses cannot submit or expose a plan', async t => {
  const { page, button, panel, finish, received, set } = await browser(t);
  await button('每日审批').click();
  set(ready());
  await page.evaluate(() => {
    let time = Date.now();
    Date.now = () => time;
    window.hideProposal = (type, delay) => {
      const stale = document.querySelector('.wh-proposal-review .wh-primary');
      time += delay;
      window.dispatchEvent(new Event(type));
      stale.click();
    };
  });
  for (const [action, event, delay] of [['申请单次审批', 'focus', 30000], ['重新读取审批', 'pagehide', 0]]) {
    await button(action).click();
    await button('核对计划').click();
    await button('拒绝这项计划').click();
    await button('确认拒绝').waitFor();
    const count = received.length;
    await page.evaluate(([type, ms]) => window.hideProposal(type, ms), [event, delay]);
    await button('重新读取审批').waitFor();
    assert.equal(await panel.locator('dialog').count(), 0);
    assert.equal(received.length, count);
    assert.doesNotMatch(await panel.textContent(), /整理会议记录/);
  }
  let release;
  set(new Promise(resolve => { release = resolve; }));
  await button('重新读取审批').click();
  await button('收起审批').click();
  release(ready());
  await button('每日审批').click();
  await button('重新读取审批').waitFor();
  assert.doesNotMatch(await panel.textContent(), /整理会议记录/);
  set(reply({ state: 'denied' }));
  await button('重新读取审批').click();
  await button('申请单次审批').waitFor();
  assert.equal(await button('重新读取审批').count(), 0);
  await finish();
});
