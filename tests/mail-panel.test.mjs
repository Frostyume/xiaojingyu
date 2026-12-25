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
  const advance = elapsed => {
    time += elapsed;
    for (const [id, task] of timers) {
      if (task.at <= time) { timers.delete(id); task.run(); }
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
  const find = text => root.walk().find(node => node.textContent === text);
  const press = text => { const button = find(text); assert.ok(button?.onclick, text); button.onclick(); };
  const answer = async value => { requests.at(-1).resolve(value); await new Promise(done => setImmediate(done)); };
  return { root, find, press, answer, requests, advance, selected: () => selected };
}

const snapshot = { ok: true, value: { state: 'snapshot', at: Date.now(), taskAccess: true, remainingMs: 30000 } };

const grant = Date.now() + 900000;
const accounts = [{ alias: 'home', provider: 'qq' }, { alias: 'work', provider: 'outlook' }];
const pending = { ok: true, value: { state: 'pending', until: Date.now() + 120000, remainingMs: 120000, code: '123456abcdef' } };
const dialog = { ok: true, value: { state: 'ready', until: grant, remainingMs: 900000,
  dialog: { model: 'ready', messages: [{ role: 'assistant', text: '此前对话', cards: [] }] } } };
const sender = 'author@example.test', recipient = 'office@example.test';
const header = { id: 'm_0123456789ab', from: sender, replyTo: recipient, subject: '<img src="invalid"> 讨论会议', at: Date.now() };
const draft = { id: 'd_abcdef012345', from: sender, replyTo: recipient, address: 'me@example.test',
  subject: 'Re: ' + header.subject, body: '请确认会议时间。' };
const ready = (status = 'idle', items = [], changes = {}, until = grant) => ({ ok: true,
  value: { state: 'ready', remainingMs: 30000, until,
    mail: { status, accounts, items, alias: status === 'idle' ? '' : 'work', more: false, ...changes } } });
const setAccount = (root, name) => {
  const choice = root.querySelector('select');
  choice.value = name;
  choice.onchange();
};
const hex = /^[0-9a-f]{32}$/;
const rpcRequests = target => target.filter(r => r.method !== 'consoleImage');
const taskRequests = target => target.filter(r => r.method === 'tasks');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;

test('mail panel: independent grant, explicit fetch, local save and confirmed deletion with fresh turns', async t => {
  const { press, find, root, requests, answer, advance } = mounted(t);
  await answer(snapshot);
  press('邮件中心');
  const mountImages = requests.filter(r => r.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(r => themeArtPath.test(r.body.path)));
  assert.equal(rpcRequests(requests).length, 1);
  press('连接邮件');
  await answer(pending);
  assert.ok(find('授权邮件 123456abcdef'));
  press('检查邮件授权');
  await answer(ready());
  assert.equal(find('查未读').disabled, true);
  setAccount(root, 'work');
  assert.equal(rpcRequests(requests).length, 3);
  press('查未读');
  await answer(ready('loading'));
  advance(1999);
  assert.equal(rpcRequests(requests).length, 4);
  advance(1);
  assert.deepEqual(requests.at(-1).body.request, { op: 'mailRead' });
  await answer(ready('headers', [header], {}, grant - 1000));
  assert.ok(root.querySelector('.wh-mail-mismatch'));
  press('草拟回复');
  const input = root.querySelector('input'), save = find('保存本地草稿');
  for (const invalid of ['', ' ', 'a\nb', '[数据]', '两个  空格', 'a\u200bb', 'x'.repeat(401)]) {
    input.value = invalid;
    input.oninput();
    assert.equal(save.disabled, true);
    save.onclick();
  }
  assert.equal(rpcRequests(requests).length, 5);
  input.value = draft.body;
  input.oninput();
  save.onclick();
  save.onclick();
  assert.equal(input.value, '');
  await answer(ready('saved', [draft], {}, grant - 1000));
  assert.equal(find(draft.body), undefined);
  press('查看草稿');
  assert.ok(find(draft.body));
  press('删除草稿');
  assert.equal(rpcRequests(requests).length, 6);
  press('取消');
  press('查看草稿');
  press('删除草稿');
  press('确认删除');
  await answer(ready('deleted', [], {}, grant - 1000));
  assert.equal(find(draft.body), undefined);
  press('断开邮件');
  await answer({ ok: true, value: { state: 'closed' } });
  assert.equal(root.querySelector('select'), undefined);
  assert.equal(find('重新读取邮件'), undefined);
  const views = taskRequests(requests).map(x => x.body.view);
  assert.equal(new Set(views).size, 1);
  assert.match(views[0], hex);
  const actions = taskRequests(requests).map(x => x.body.request);
  const turns = actions.filter(x => x.turn).map(x => x.turn);
  assert.equal(new Set(turns).size, 3);
  for (const turn of turns) assert.match(turn, hex);
  assert.deepEqual(actions, [{ op: 'mailConnect' }, { op: 'mailRead' },
    { op: 'mailFetch', alias: 'work', turn: turns[0] }, { op: 'mailRead' },
    { op: 'mailSave', id: header.id, body: draft.body, turn: turns[1] },
    { op: 'mailDelete', id: draft.id, turn: turns[2] }, { op: 'mailClose' }]);
});

test('mail panel: chat opens a private card locally, outgoing text and expired forms are never replayed', async t => {
  const { press, find, root, answer, requests, advance } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(dialog);
  for (const command of ['我的邮箱', '查邮件 work', '未读邮件 work', '我的草稿 work', '草拟回复 ' + header.id + ' ' + draft.body]) {
    const prior = requests.length;
    root.querySelector('textarea').value = command;
    root.querySelector('form').onsubmit({ preventDefault() {} });
    assert.ok(root.querySelector('.wh-mail-session'));
    assert.equal(find('此前对话'), undefined);
    assert.equal(requests.length, prior);
    press('收起邮件');
    press('重新读取对话');
    await answer(dialog);
  }
  press('临时邮件');
  press('连接邮件');
  await answer(ready('headers', [header]));
  const mailView = requests.at(-1).body.view;
  assert.notEqual(mailView, taskRequests(requests)[0].body.view);
  press('草拟回复');
  const input = root.querySelector('input'), save = find('保存本地草稿');
  input.value = draft.body;
  input.oninput();
  advance(30000);
  assert.equal(input.value, '');
  save.onclick();
  assert.equal(find(header.subject), undefined);
  press('邮件中心');
  if (requests.at(-1).method === 'snapshot') await answer(snapshot);
  press('重新读取邮件');
  const reload = requests.at(-1);
  assert.equal(reload.body.view, mailView);
  press('切回开发空间');
  assert.equal(reload.signal.aborted, true);
  await answer(ready('drafts', [draft]));
  assert.equal(find(draft.subject), undefined);
  assert.doesNotMatch(JSON.stringify(requests), /dialogSend|dialogShare|mailSave|m_012345|请确认会议/);
});

test('mail panel: grant and address failures do not leave account or draft metadata on screen', async t => {
  const { press, find, root, answer } = mounted(t);
  await answer(snapshot);
  press('邮件中心');
  press('连接邮件');
  await answer(ready());
  setAccount(root, 'work');
  press('我的草稿');
  for (const invalid of [
    ready('drafts', [draft, draft]), ready('drafts', [{ ...draft, body: '正文  未核实' }]),
    ready('drafts', [{ ...draft, token: 'never-render' }]), ready('drafts', [{ ...draft, subject: '长'.repeat(125) }]),
    ready('drafts', [draft], { accounts: [accounts[1], accounts[1]] }),
    ready('drafts', [draft], { accounts: Array(33).fill(accounts[1]) }),
    ready('headers', [{ ...header, from: 'invalid' }]), ready('headers', [{ ...header, from: null }]),
    ready('headers', [{ ...header, at: 0 }]), ready('error', [draft]),
  ]) {
    await answer(invalid);
    assert.equal(root.querySelector('select'), undefined);
    assert.equal(find(draft.subject), undefined);
    assert.equal(find(header.subject), undefined);
    press('重新读取邮件');
  }
  await answer(ready('headers', [{ ...header, replyTo: null }]));
  assert.equal(find('草拟回复'), undefined);
  setAccount(root, 'home');
  assert.equal(find(header.subject), undefined);
  press('查未读');
  await answer(ready('headers', [header]));
  assert.equal(find(header.subject), undefined);
  assert.equal(find('重新读取邮件'), undefined);
  press('连接邮件');
  await answer(ready('drafts', [draft]));
  press('我的草稿');
  await answer(ready('drafts', [draft], {}, grant + 1));
  assert.equal(find(draft.subject), undefined);
  assert.equal(find('重新读取邮件'), undefined);
});

test('mail panel: reloading drafts cannot announce an earlier write as a fresh success', async t => {
  const { press, find, answer, requests } = mounted(t);
  await answer(snapshot);
  press('临时邮件');
  press('连接邮件');
  await answer(ready('saved', [draft]));
  assert.equal(find('已保存本地草稿，未发送。'), undefined);
  press('收起邮件');
  press('邮件中心');
  press('重新读取邮件');
  await answer(ready('deleted'));
  assert.equal(find('已删除本地草稿。已查看的 QQ 消息仍保留。'), undefined);
  assert.deepEqual(taskRequests(requests).map(r => r.body.request), [{ op: 'mailConnect' }, { op: 'mailRead' }]);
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
  await button('临时邮件').waitFor();
  assert.deepEqual(received, []);
  const panel = page.locator('.wh-mail-session');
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

if (process.env.WHALE_TEST_REACT_DIR) test('mail panel: 320px keyboard flow, alias and local drafts stay out of chat', async t => {
  const { page, panel, button, visible, fits, finish, set, received } = await browser(t);
  set(dialog);
  await button('连接对话').click();
  const chat = page.getByLabel('给小鲸鱼的消息');
  await chat.fill('查邮件 work');
  await chat.press('Enter');
  await button('连接邮件').waitFor();
  assert.equal(await page.locator('.wh-dialog-log, .wh-compose, .wh-share').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /此前对话|work/);
  assert.deepEqual(received.map(b => b.request.op), ['dialogConnect']);
  set(pending);
  await button('连接邮件').click();
  await visible('授权邮件 123456abcdef');
  await fits();
  set(ready());
  await button('检查邮件授权').press('Enter');
  const account = page.getByLabel('邮箱账户');
  await account.waitFor();
  assert.equal(await account.inputValue(), 'work');
  assert.equal(received.length, 3);
  await fits();
  set(ready('loading'));
  await button('查未读').click();
  await visible('正在只读查询未读邮件。最多等待 30 秒，期间只检查查询状态。');
  set(ready('headers', [header, { ...header, id: 'm_123456abcdef', from: null, replyTo: null, subject: '地址缺失' }]));
  const row = panel.locator('.wh-mail-header').first();
  await row.waitFor({ timeout: 8000 });
  assert.ok((await row.innerText()).includes(header.subject));
  assert.equal(await panel.locator('img,iframe,a').count(), 0);
  assert.equal(await button('草拟回复').count(), 1);
  assert.equal(await row.locator('.wh-mail-mismatch').count(), 1);
  await button('草拟回复').press('Enter');
  const body = page.getByLabel('回复正文');
  await body.waitFor();
  assert.equal(await body.evaluate(el => el === document.activeElement), true);
  await body.fill('不应  保存');
  assert.equal(await button('保存本地草稿').isDisabled(), true);
  await body.fill(draft.body);
  await fits();
  set(ready('saved', [draft]));
  await button('保存本地草稿').click();
  await visible('已保存本地草稿，未发送。');
  assert.equal(await body.count(), 0);
  assert.ok(!(await panel.textContent()).includes(draft.body));
  await button('查看草稿').click();
  await visible(draft.body);
  assert.ok((await panel.locator('.wh-mail-modal').innerText()).includes('查看草稿 ' + draft.id));
  await fits();
  await page.keyboard.press('Escape');
  await button('邮件中心').click();
  assert.doesNotMatch(await panel.innerText(), /讨论会议|请确认会议时间/);
  set(ready('drafts', [draft]));
  await button('重新读取邮件').click();
  await button('我的草稿').click();
  await button('查看草稿').click();
  await button('删除草稿').click();
  assert.equal(received.at(-1).request.op, 'mailDrafts');
  set(ready('deleted'));
  await button('确认删除').press('Enter');
  await visible('已删除本地草稿。已查看的 QQ 消息仍保留。');
  set({ ok: true, value: { state: 'closed' } });
  await button('断开邮件').click();
  await visible('邮件授权已断开。本机保存的草稿仍保留。');
  assert.equal(await account.count(), 0);
  assert.equal(new Set(received.slice(1).map(b => b.view)).size, 1);
  assert.notEqual(received[0].view, received[1].view);
  assert.deepEqual(received.map(b => b.request.op), ['dialogConnect', 'mailConnect', 'mailRead', 'mailFetch',
    'mailRead', 'mailSave', 'mailRead', 'mailDrafts', 'mailDelete', 'mailClose']);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('mail panel: expiry, hiding, rejected grants and late data cannot restore a mailbox', async t => {
  const { page, panel, button, set, received, finish } = await browser(t);
  await button('临时邮件').click();
  set(ready('headers', [header]));
  await page.evaluate(() => {
    let time = Date.now();
    Date.now = () => time;
    window.hideMail = (type, delay) => {
      const old = document.querySelector('.wh-mail-modal .wh-primary');
      const input = document.querySelector('.wh-mail-modal input');
      time += delay;
      window.dispatchEvent(new Event(type));
      old.click();
      return input.value;
    };
  });
  for (const [action, event, delay] of [['连接邮件', 'focus', 30000], ['重新读取邮件', 'pagehide', 0]]) {
    await button(action).click();
    await button('草拟回复').click();
    await page.getByLabel('回复正文').fill(draft.body);
    const count = received.length;
    assert.equal(await page.evaluate(([type, ms]) => window.hideMail(type, ms), [event, delay]), '');
    await button('重新读取邮件').waitFor();
    assert.equal(received.length, count);
    assert.doesNotMatch(await panel.textContent(), /讨论会议|请确认会议时间|work|example\.test/);
  }
  let release;
  set(new Promise(resolve => { release = resolve; }));
  await button('重新读取邮件').click();
  await button('收起邮件').click();
  release(ready('drafts', [draft]));
  await button('邮件中心').click();
  await button('重新读取邮件').waitFor();
  assert.doesNotMatch(await panel.innerText(), /讨论会议|请确认会议时间/);
  set({ ok: true, value: { state: 'denied' } });
  await button('重新读取邮件').click();
  await button('连接邮件').waitFor();
  assert.equal(await button('重新读取邮件').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /讨论会议|请确认会议时间|work|example\.test/);
  await finish();
});
