import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { mounted } from './whale-dialog-fixture.mjs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const grant = Date.now() + 900000;
const ready = (messages = [], model = 'ready', until = grant) => ({ ok: true, value: {
  state: 'ready', until, remainingMs: 900000, dialog: { messages, model },
} });
const pending = { ok: true, value: { state: 'pending', until: Date.now() + 120000,
  code: '12ab34cd56ef', remainingMs: 120000 } };
const assistant = (text, cards = []) => ({ role: 'assistant', text, cards });
const card = { kind: 'reminder', title: '整理材料', detail: '明天 10:00，确认后新建 QQ 提醒',
  ticket: 'd'.repeat(32), expires: Date.now() + 60000, expiresInMs: 60000 };
const hex = /^[a-f0-9]{32}$/;

const snapshot = { ok: true, value: { state: 'snapshot', at: Date.now(), taskAccess: true, remainingMs: 30000 } };
const rpcRequests = target => target.filter(r => r.method !== 'consoleImage');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;

test('dialog panel: the DSH view reads nothing private before consent and drops late answers on exit', async t => {
  const { press, find, answer, requests, selected } = mounted(t);
  await answer(snapshot);
  const mountImages = requests.filter(r => r.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(r => themeArtPath.test(r.body.path)));
  assert.deepEqual(rpcRequests(requests).map(r => r.method), ['snapshot']);
  press('连接对话');
  const { view } = requests.at(-1).body;
  assert.match(view, hex);
  await answer(pending);
  assert.ok(find('授权对话 12ab34cd56ef'));
  assert.equal(rpcRequests(requests).length, 2);
  press('检查授权');
  await answer(ready([assistant('核对本次会话')]));
  assert.ok(find('核对本次会话'));
  press('刷新对话');
  press('我的日程');
  assert.equal(requests.at(-1).signal.aborted, true);
  await answer(ready([assistant('迟到的答复')]));
  press('与我对话');
  assert.equal(find('迟到的答复'), undefined);
  assert.equal(find('核对本次会话'), undefined);
  assert.deepEqual(rpcRequests(requests).slice(1).map(r => [r.channel, r.method, r.body]),
    ['dialogConnect', 'dialogRead', 'dialogRead'].map(op => ['/whale-workspace', 'tasks', { view, request: { op } }]));
  press('重新读取对话');
  await answer(ready([assistant('核对本次会话')]));
  press('切回开发空间');
  assert.equal(selected(), null);
  assert.equal(find('核对本次会话'), undefined);
  assert.equal(find('重新读取对话'), undefined);
});

test('dialog panel: only the latest live reminder is actionable, foreign fields and a changed grant fail closed', async t => {
  const { press, find, answer, requests, root } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(ready([assistant('旧卡', [card]), assistant('已过期', [{ ...card, expiresInMs: 0 }])]));
  assert.equal(find('确认提醒'), undefined);
  press('刷新对话');
  await answer(ready([assistant('请核对', [card])], 'offline'));
  const original = find('确认提醒');
  press('确认提醒');
  original.onclick();
  assert.equal(rpcRequests(requests).length, 4);
  const { turn } = requests.at(-1).body.request;
  assert.match(turn, hex);
  assert.deepEqual(requests.at(-1).body.request, { op: 'dialogDecide', ticket: card.ticket, turn, accept: true });
  for (const bad of [
    assistant('不可见', [{ ...card, expiresInMs: 300001 }]), assistant('不可见', [{ ...card, kind: 'calendar' }]),
    assistant('不可见', [{ ...card, ticket: 'bad' }]), assistant('不可见', [{ ...card, credential: 'hidden' }]),
    assistant('不可见', [{ ...card, id: 'wrong' }]), { ...assistant('不可见', [card]), role: 'user' },
  ]) {
    await answer(ready([bad]));
    assert.equal(find('不可见'), undefined);
    assert.equal(root.querySelector('textarea'), undefined);
    press('重新读取对话');
  }
  await answer(ready([assistant('另一个窗口')], 'ready', grant - 1));
  assert.equal(find('另一个窗口'), undefined);
  assert.equal(find('重新读取对话'), undefined);
  press('刷新');
  await answer({ ok: true, value: { ...snapshot.value, historyAccess: true } });
  assert.equal(find('连接对话'), undefined);
});

// The bridge and renderer use separate clocks. Move only the renderer and
// deliver one pulse after a long period on the same paired page.
async function latePhonePreview(t, lifetime) {
  const epoch = Date.now();
  let at = epoch;
  const run = vm.runInNewContext;
  t.mock.method(vm, 'runInNewContext', (source, context, options) => run(source, {
    ...context, Date: class extends Date { static now() { return at; } },
  }, options));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ui = mounted(t);
  const { press, answer, requests } = ui;
  const clock = elapsed => { at += elapsed; t.mock.timers.tick(elapsed); };
  const frame = (revision, messages, sync) => ({ ok: true, value: {
    state: 'ready', until: epoch + 900000, remainingMs: epoch + 900000 - at,
    dialog: { revision: revision.repeat(32), messages, model: 'ready', ...(sync && { sync }) },
  } });
  const active = () => ({ state: 'active', remaining: 8, until: epoch + 600000, remainingMs: epoch + 600000 - at });
  await answer({ ok: true, value: { ...snapshot.value, at, bridgeSession: 'a'.repeat(32) } });
  press('连接对话');
  await answer(frame('1', []));
  press('申请双端对话');
  await answer(frame('2', [], { ...pending.value, until: at + 120000 }));
  press('检查双端授权');
  await answer(frame('3', [], active()));
  at += 70000;
  t.mock.timers.tick(2200);
  assert.equal(requests.at(-1).body.request.op, 'dialogPulse');
  const preview = { ...card, action: 'cancel', detail: '确认后不再发送这次 QQ 私聊提醒。',
    expires: at + lifetime, expiresInMs: lifetime };
  const result = frame('4', [assistant('来自 QQ 的更改请求 · 要取消这条提醒吗？', [preview])], active());
  clock(1200); // Simulated response latency is part of the ticket lifetime.
  await answer(result);
  return { ...ui, clock, frame: (revision, messages) => frame(revision, messages, active()) };
}

test('dialog panel: a late QQ preview can still be confirmed once from the active paired page', async t => {
  const { requests, find, press } = await latePhonePreview(t, 45000);
  const confirm = find('确认取消提醒');
  assert.ok(confirm);
  press('确认取消提醒');
  confirm.onclick();
  const decisions = requests.map(entry => entry.body?.request).filter(req => req?.op === 'dialogDecide');
  assert.equal(decisions.length, 1);
  assert.match(decisions[0].turn, hex);
  assert.deepEqual(decisions[0], { op: 'dialogDecide', turn: decisions[0].turn, ticket: card.ticket, accept: true });
});

test('dialog panel: a new pulse deducts transport time and cannot extend the original screen grant', async t => {
  const { clock, find, requests } = await latePhonePreview(t, 45000);
  const confirm = find('确认取消提醒');
  assert.ok(confirm);
  clock(43799);
  assert.equal(find('确认取消提醒'), confirm);
  clock(1);
  assert.equal(find('确认取消提醒'), undefined);
  confirm.onclick();
  assert.ok(find('这次更改已过期，请重新核对原提醒。'));
  clock(5000);
  assert.equal(find('来自 QQ 的更改请求 · 要取消这条提醒吗？'), undefined);
  assert.equal(find('结束双端对话'), undefined);
  assert.ok(requests.every(entry => entry.body?.request?.op !== 'dialogDecide'));
});

test('dialog panel: an obsolete click displays the current task and same-revision pulses keep it fresh', async t => {
  const { clock, find, press, requests, answer, frame } = await latePhonePreview(t, 45000);
  press('确认取消提醒');
  const id = 'c_' + 'f'.repeat(16);
  const rows = detail => [assistant('已改期，本机时间 2026-12-17 16:00。将通过 QQ 私聊提醒你。编号 ' + id + '。',
    [{ kind: 'task', id, title: '整理材料', detail }])];
  const status = '当前状态 · 进行中 · 计划提醒 2026-12-17 16:00 旧预览已失效，本次未执行。请重新核对。';
  await answer(frame('5', rows(status)));
  assert.ok(find(status));
  assert.equal(find('确认取消提醒'), undefined);
  const manage = find('管理委托');
  assert.ok(manage);
  clock(2200);
  assert.equal(requests.at(-1).body.request.op, 'dialogPulse');
  const final = '当前状态 · 已取消 · 历史记录，已停止后续提醒';
  await answer(frame('5', rows(final)));
  assert.ok(find(final));
  assert.equal(find('管理委托'), manage);
  assert.equal(find(status), undefined);
  assert.equal(requests.filter(r => r.body?.request?.op === 'dialogDecide').length, 1);
});

test('dialog panel: a newer preview survives an old click, and revocation discards both controls', async t => {
  const { find, press, requests, answer, frame } = await latePhonePreview(t, 45000);
  const original = find('确认取消提醒');
  press('确认取消提醒');
  const next = { ...card, action: 'reschedule', ticket: 'e'.repeat(32), expiresInMs: 18000 };
  await answer(frame('5', [assistant('旧预览已失效，本次未执行。请重新核对。\n来自 QQ 的更改请求 · 改到四点吗？', [next])]));
  assert.equal(find('确认取消提醒'), undefined);
  original.onclick();
  const changed = find('确认改期');
  assert.ok(changed);
  press('确认改期');
  await answer({ ok: true, value: { state: 'denied' } });
  original.onclick();
  changed.onclick();
  assert.equal(find('确认改期'), undefined);
  assert.equal(find('放弃更改'), undefined);
  assert.equal(find('重新读取对话'), undefined);
  assert.deepEqual(requests.filter(r => r.body?.request?.op === 'dialogDecide').map(r => r.body.request.ticket),
    [card.ticket, next.ticket]);
});

test('dialog panel: an obsolete click keeps the completion question without the internal number', async t => {
  const { find, press, root, answer, frame } = await latePhonePreview(t, 45000);
  press('确认取消提醒');
  const id = 'c_' + '4'.repeat(16);
  const next = { ...card, action: 'complete', ticket: 'e'.repeat(32), expiresInMs: 18000,
    title: '完成提醒 · 取书', detail: '确认后标记为已完成，不再发送这次 QQ 私聊提醒。' };
  const prompt = '旧预览已失效，本次未执行。请重新核对。 来自 QQ 的更改请求 · 要把提醒“取书”标记为已完成吗？';
  await answer(frame('5', [assistant(prompt + '编号 ' + id + '。请核对后点击“确认完成提醒”。确认前原提醒仍然有效。', [next])]));
  assert.ok(find(prompt));
  assert.ok(find('确认完成提醒'));
  assert.ok(root.walk().every(node => !node.textContent?.includes(id)));
});

test('dialog panel: close clears a pending read immediately even when the bridge is busy', async t => {
  const { press, find, answer, requests } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(ready([assistant('短期消息')]));
  press('刷新对话');
  const reading = requests.at(-1);
  press('断开对话');
  assert.equal(reading.signal.aborted, true);
  assert.equal(find('短期消息'), undefined);
  assert.deepEqual(requests.at(-1).body, { view: reading.body.view, request: { op: 'dialogClose' } });
  reading.resolve(ready([assistant('旧授权数据')]));
  await answer({ ok: false, error: { code: 'busy' } });
  assert.equal(find('旧授权数据'), undefined);
  assert.equal(find('重新读取对话'), undefined);
  assert.ok(find('本页已清空，暂时无法核实断开结果。请在 QQ 主人私聊发送“撤销对话”。'));
  press('连接对话');
  assert.notEqual(requests.at(-1).body.view, reading.body.view);
  await answer({ ok: false, error: { code: 'busy' } });
  assert.ok(find('桥接正在处理其他请求，请稍后再试。'));
  press('连接对话');
  await answer({ ok: true, value: { state: 'busy' } });
  assert.ok(find('已有对话授权或申请。请回到原窗口，或在 QQ 主人私聊发送“撤销对话”后重新连接。'));
});

const revision = 'b'.repeat(32), newer = 'c'.repeat(32);
const first = { role: 'user', text: '整理今天的笔记\n第二行保留', cards: [], shareId: 'a'.repeat(32) };
const second = { ...assistant('之前选中的回复'), shareId: 'f'.repeat(32) };
const sharedFrame = (messages, changes = {}, model = 'ready') => {
  const result = ready(messages, model);
  Object.assign(result.value.dialog, { revision, ...changes });
  return result;
};

test('dialog panel: QQ access requires an explicit revision-bound choice, not a locally predicted result', async t => {
  const { press, find, answer, requests, root } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(sharedFrame([first, second], { shared: second.shareId }));
  press('共享到 QQ');
  const review = root.querySelector('.wh-dialog-review');
  assert.equal(review.open, true);
  assert.equal(review.querySelector('.wh-share-text').textContent, first.text);
  assert.equal(review.querySelector('.wh-share-previous').textContent, second.text);
  const old = find('确认替换');
  press('取消');
  old.onclick();
  assert.equal(review.open, false);
  assert.equal(rpcRequests(requests).length, 2);
  press('共享到 QQ');
  press('确认替换');
  const { turn } = requests.at(-1).body.request;
  assert.match(turn, hex);
  assert.deepEqual(requests.at(-1).body.request, { op: 'dialogShare', turn, revision, id: first.shareId });
  await answer(sharedFrame([first, second], { shared: second.shareId, revision: newer }));
  assert.ok(find('对话已变化，未能核实本次操作。请核对当前内容。'));
  assert.ok(root.querySelector('.wh-shared').walk().includes(find(second.text)));
  press('撤回共享');
  const request = requests.at(-1).body.request;
  assert.match(request.turn, hex);
  assert.notEqual(request.turn, turn);
  assert.deepEqual(request, { op: 'dialogUnshare', turn: request.turn, revision: newer });
  await answer(sharedFrame([first, second]));
  assert.equal(find('当前共享'), undefined);
  assert.equal(find('撤回共享'), undefined);
  assert.equal(rpcRequests(requests).length, 4);
});

test('dialog panel: clear while waiting is separately confirmed, stale controls and invalid shares stay inert', async t => {
  const { press, find, answer, requests, root } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(ready([assistant('旧版本')]));
  assert.equal(find('清空对话'), undefined);
  assert.equal(find('共享到 QQ'), undefined);
  press('刷新对话');
  await answer(sharedFrame([first], { shared: first.shareId }, 'busy'));
  press('清空对话');
  assert.ok(find('正在等待的回复也将中止。'));
  assert.equal(rpcRequests(requests).length, 3);
  const old = find('确认清空');
  press('确认清空');
  old.onclick();
  const { turn } = requests.at(-1).body.request;
  assert.match(turn, hex);
  assert.deepEqual(requests.at(-1).body.request, { op: 'dialogClear', revision, turn });
  await answer(sharedFrame([], { revision: newer }));
  assert.equal(rpcRequests(requests).length, 4);
  assert.equal(find(first.text), undefined);
  assert.equal(find('当前共享'), undefined);
  assert.ok(root.querySelector('textarea'));
  press('刷新对话');
  for (const invalid of [
    ready([first]), sharedFrame([first], { revision: 'bad' }), sharedFrame([first, first]),
    sharedFrame([first], { shared: second.shareId }), sharedFrame([first], { shared: null }),
    sharedFrame([{ ...first, shareId: 'bad' }]), sharedFrame([{ ...second, text: 'x'.repeat(481) }]),
    sharedFrame([{ ...second, cards: [card] }]),
  ]) {
    await answer(invalid);
    assert.equal(root.querySelector('.wh-dialog-log'), undefined);
    assert.equal(find('共享到 QQ'), undefined);
    assert.equal(find('清空对话'), undefined);
    press('重新读取对话');
  }
  await answer(sharedFrame([first]));
  press('共享到 QQ');
  const confirm = find('确认共享');
  const count = requests.length;
  press('切回开发空间');
  confirm.onclick();
  assert.equal(requests.length, count);
  assert.equal(find(first.text), undefined);
});

const slotExpiry = Date.now() + 300000;
const candidate = (index = 0) => ({ kind: 'calendar', title: '明天 ' + (10 + index) + ':00', detail: '可用空档，未预约。',
  slot: String(index + 1).repeat(32), expires: slotExpiry, expiresInMs: 300000 });
const candidates = () => sharedFrame([assistant('候选空档', [candidate(0), candidate(1), candidate(2)])]);

test('dialog panel: calendar only fills a question and a slot needs a preview followed by separate approval', async t => {
  const { press, find, answer, requests, root } = mounted(t);
  await answer(snapshot);
  press('我的日程');
  const old = find('明天日程');
  press('填入空档查询');
  old.onclick();
  assert.equal(rpcRequests(requests).length, 1);
  press('连接对话');
  await answer(pending);
  press('检查授权');
  await answer(sharedFrame([]));
  const field = root.querySelector('textarea');
  assert.equal(field.value, '帮我找今天 30 分钟空档');
  assert.equal(rpcRequests(requests).length, 3);
  root.querySelector('form').onsubmit({ preventDefault() {} });
  assert.equal(requests.at(-1).body.request.text, '帮我找今天 30 分钟空档');
  await answer(candidates());
  assert.equal(root.walk().filter(x => x.className === 'wh-slot-choice').length, 3);
  press('在起点提醒我');
  const input = root.querySelector('input');
  const preview = find('预览提醒');
  for (const bad of ['', '   ', 'x'.repeat(201), 'a\nb', 'a\u200bb', 'a\u2028b', 'a\u2029b', 'a\ud800b']) {
    input.value = bad;
    input.oninput();
    assert.equal(preview.disabled, true);
    preview.onclick();
    assert.equal(rpcRequests(requests).length, 4);
  }
  input.value = '  整理复盘材料  ';
  input.oninput();
  assert.equal(preview.disabled, false);
  preview.onclick();
  preview.onclick();
  assert.equal(input.value, '');
  const request = requests.at(-1).body.request;
  assert.match(request.turn, hex);
  assert.deepEqual(request, { op: 'dialogSlot', turn: request.turn, slot: candidate().slot, goal: '整理复盘材料' });
  assert.equal(rpcRequests(requests).length, 5);
  await answer(sharedFrame([assistant('请确认起点提醒', [card])]));
  assert.equal(find('在起点提醒我'), undefined);
  assert.equal(rpcRequests(requests).length, 5);
  press('确认提醒');
  assert.equal(requests.at(-1).body.request.op, 'dialogDecide');
  assert.equal(requests.at(-1).body.request.accept, true);
  assert.notEqual(requests.at(-1).body.request.turn, request.turn);
});

test('dialog panel: slots are unique live calendar choices, never older messages or task and ticket cards', async t => {
  const { press, find, answer, requests, root } = mounted(t);
  await answer(snapshot);
  press('连接对话');
  await answer(sharedFrame([]));
  press('刷新对话');
  const msg = (...cards) => assistant('候选', cards);
  const first = candidate();
  const invalid = [
    ready([msg(first)]), sharedFrame([msg(first), assistant('后续内容')]),
    sharedFrame([msg(first, first)]), sharedFrame([msg(first, { ...candidate(1), expires: first.expires - 1 })]),
    sharedFrame([msg(first, card)]), sharedFrame([msg(first, { kind: 'calendar', title: '日历', detail: '已同步' })]),
    ...[{ slot: 'bad' }, { expiresInMs: -1 }, { expiresInMs: 300001 }, { expires: null },
      { id: 'c_' + 'a'.repeat(16) }, { kind: 'task' }, { ticket: card.ticket }].map(fields =>
      sharedFrame([msg({ ...first, ...fields })])),
  ];
  for (const result of invalid) {
    await answer(result);
    assert.equal(root.querySelector('.wh-dialog-log'), undefined);
    press('重新读取对话');
  }
  await answer(sharedFrame([msg({ ...first, expiresInMs: 0 })]));
  assert.equal(find('在起点提醒我'), undefined);
  press('刷新对话');
  await answer(candidates());
  press('在起点提醒我');
  const input = root.querySelector('input');
  input.value = '离开后应清除';
  const old = find('预览提醒');
  const count = requests.length;
  press('今日概览');
  assert.equal(input.value, '');
  old.onclick();
  assert.equal(requests.length, count);
  assert.equal(root.querySelector('input'), undefined);
});

async function browser(t) {
  const ui = await openWorkspace(t, client);
  const { page, button, calls, errors } = ui;
  await page.setViewportSize({ width: 320, height: 740 });
  const received = [];
  let reply = pending;
  await page.exposeFunction('runTask', body => {
    received.push(body);
    return reply;
  });
  const panel = page.locator('.wh-dialog');
  const field = page.getByRole('textbox', { name: '给小鲸鱼的消息' });
  const fits = async () => assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await button('连接对话').waitFor();
  assert.deepEqual(received, []);
  const finish = async () => {
    await page.evaluate(() => window.dispose());
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
    assert.equal(await panel.count(), 0);
  };
  return { ...ui, set: value => { reply = value; }, received, panel, field, fits, finish };
}

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: keyboard, narrow navigation, explicit sends and reminder confirmation', async t => {
  const { page, button, visible, received, panel, field, fits, set, finish } = await browser(t);
  assert.deepEqual(await page.locator('nav button').allTextContents(),
    ['与我对话', '今日概览', '任务中心', '我的日程', '邮件中心', '记忆管理', '应用中心', '社交陪伴', '系统设置']);
  assert.equal(await page.locator('nav button[aria-current]').textContent(), '与我对话');
  assert.equal(await page.locator('iframe,a').count(), 0);
  assert.equal(await page.locator('textarea').count(), 1);
  assert.equal(await field.getAttribute('maxlength'), '8192');
  assert.equal(await field.inputValue(), '');
  await button('连接对话').press('Enter');
  await visible('授权对话 12ab34cd56ef');
  await fits();
  assert.equal(await field.count(), 0);
  set(ready([], 'offline'));
  await button('检查授权').click();
  await field.waitFor();
  assert.equal(await field.evaluate(el => document.activeElement === el), true);
  await field.fill('输入\t制表符');
  assert.equal(await button('发送').isDisabled(), true);
  await field.fill('   ');
  assert.equal(await button('发送').isDisabled(), true);
  await field.fill('');
  const text = '明天 10:00 提醒我整理材料';
  await button(text).click();
  assert.equal(await field.inputValue(), text);
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await field.press('Shift+Enter');
  assert.equal(received.length, 2);
  const raw = '<img src="invalid" onerror="window.leaked=1">';
  const history = [{ role: 'user', text, cards: [] }, assistant(raw, [card])];
  set(ready(history, 'offline'));
  await field.press('Enter');
  await button('确认提醒').waitFor();
  assert.equal(await field.evaluate(el => document.activeElement === el), true);
  assert.equal(await panel.locator('img,iframe,a').count(), 0);
  assert.ok((await panel.innerText()).includes(raw));
  assert.ok(!(await panel.innerText()).includes(card.ticket));
  await fits();
  const sent = received.at(-1).request;
  assert.match(sent.turn, hex);
  assert.deepEqual(sent, { op: 'dialogSend', text, turn: sent.turn });
  const id = 'c_' + 'a'.repeat(16);
  set(ready([...history, assistant('已建立提醒', [{ kind: 'task', id, title: '整理材料', detail: '明天 10:00' }])]));
  await button('确认提醒').press('Enter');
  await visible('已建立提醒');
  assert.equal(await button('确认提醒').count(), 0);
  const accepted = received.at(-1).request;
  assert.match(accepted.turn, hex);
  assert.notEqual(accepted.turn, sent.turn);
  assert.deepEqual(accepted, { op: 'dialogDecide', ticket: card.ticket, turn: accepted.turn, accept: true });
  await button('填入查询').click();
  assert.equal(await field.inputValue(), '查询委托 ' + id);
  assert.equal(received.length, 4);
  await fits();
  set({ ok: true, value: { state: 'closed' } });
  await button('断开对话').click();
  await button('连接对话').waitFor();
  assert.equal(await field.count(), 0);
  assert.doesNotMatch(await panel.innerText(), /整理材料|已建立提醒/);
  assert.equal(new Set(received.map(b => b.view)).size, 1);
  assert.match(received[0].view, hex);
  assert.deepEqual(received.map(b => b.request.op), ['dialogConnect', 'dialogRead', 'dialogSend', 'dialogDecide', 'dialogClose']);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: background, expiry, stale response, busy reads and revocation', async t => {
  const { page, button, visible, panel, received, field, set, finish } = await browser(t);
  const fresh = ready([assistant('限时私有消息', [card])]);
  set(fresh);
  await page.evaluate(() => {
    let at = Date.now();
    Date.now = () => at;
    window.advance = elapsed => { at += elapsed; window.dispatchEvent(new Event('focus')); };
  });
  await button('连接对话').click();
  await button('取消提醒').waitFor();
  await field.fill('未发送的草稿');
  await page.evaluate(() => window.advance(60000));
  assert.equal(await button('取消提醒').count(), 0);
  assert.equal(await field.inputValue(), '未发送的草稿');
  await page.evaluate(() => window.advance(60000));
  await button('重新读取对话').waitFor();
  assert.equal(await field.count(), 0);
  assert.doesNotMatch(await panel.innerText(), /限时私有消息|未发送的草稿/);
  assert.equal(received.length, 1);
  await button('重新读取对话').click();
  await field.waitFor();
  await field.fill('未发送的草稿');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  assert.equal(await field.count(), 0);
  assert.doesNotMatch(await panel.innerText(), /限时私有消息|未发送的草稿/);
  await button('重新读取对话').click();
  await button('取消提醒').waitFor();
  set(ready([assistant('已放弃这项提醒')]));
  await button('取消提醒').click();
  await visible('已放弃这项提醒');
  assert.equal(received.at(-1).request.accept, false);
  let resolve;
  set(new Promise(done => { resolve = done; }));
  await button('刷新对话').click();
  await visible('正在核对对话…');
  await button('任务中心').click();
  resolve(ready([assistant('跨页旧数据')]));
  await button('与我对话').click();
  await button('重新读取对话').waitFor();
  assert.doesNotMatch(await panel.innerText(), /跨页旧数据|限时私有消息/);
  set(ready([], 'busy'));
  await button('重新读取对话').click();
  await visible('正在等待回复。若长时间没有结果，请刷新对话核对。');
  const count = received.length;
  set(ready([assistant('等待已结束')], 'uncertain'));
  await visible('等待已结束');
  assert.deepEqual(received.slice(count).map(b => b.request), [{ op: 'dialogRead' }]);
  set({ ok: true, value: { state: 'denied' } });
  await button('刷新对话').click();
  await button('连接对话').waitFor();
  assert.doesNotMatch(await panel.innerText(), /等待已结束/);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: mail and social inspect only their application sections with a separate view', async t => {
  const { button, visible, received, page, set, fits, finish } = await browser(t);
  set(ready([assistant('本次对话内容')]));
  await button('连接对话').click();
  await visible('本次对话内容');
  await button('邮件中心').click();
  assert.equal(received.length, 1);
  assert.equal(await page.locator('.wh-dialog').count(), 0);
  set({ ok: true, value: { state: 'ready', until: grant, remainingMs: 30000, apps: {
    master: true, rows: [], mail: { state: 'setup' }, boards: [
      { label: '群聊剧场', items: [{ label: '允许群聊', enabled: true, missing: [] }] },
      { label: '其他分组', items: [{ label: '其他内容', enabled: true, missing: [] }] },
    ],
  } } });
  await button('连接应用台').click();
  await visible('邮箱 · 待本机绑定');
  assert.notEqual(received[0].view, received[1].view);
  await fits();
  await button('社交陪伴').click();
  await button('重新读取应用').click();
  await visible('允许群聊');
  assert.doesNotMatch(await page.locator('.wh-body').innerText(), /本次对话内容|邮箱 ·|其他内容/);
  assert.deepEqual(received.slice(1).map(b => b.request.op), ['appConnect', 'appRead']);
  await fits();
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: native share review, replacement, withdrawal and clearing at 320px', async t => {
  const { page, button, visible, received, panel, field, fits, set, finish } = await browser(t);
  const privateText = '<img src="invalid">\n' + '长'.repeat(440);
  const selected = { ...first, text: privateText };
  const rows = [selected, second];
  set(sharedFrame(rows));
  await button('连接对话').click();
  const choices = panel.locator('.wh-dialog-message .wh-share');
  const review = panel.locator('dialog[open]');
  await choices.first().press('Enter');
  await review.waitFor();
  assert.equal(await review.locator('.wh-share-text').textContent(), privateText);
  assert.equal(await panel.locator('img,iframe,a').count(), 0);
  assert.equal(await review.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.keyboard.press('Escape');
  assert.equal(await review.count(), 0);
  assert.equal(await choices.first().evaluate(el => el === document.activeElement), true);
  assert.equal(received.length, 1);
  await choices.first().click();
  set(sharedFrame(rows, { revision: newer, shared: selected.shareId }));
  await button('确认共享').click();
  await visible('当前共享');
  const request = received.at(-1).request;
  assert.match(request.turn, hex);
  assert.deepEqual(request, { op: 'dialogShare', id: selected.shareId, revision, turn: request.turn });
  assert.match(await panel.locator('.wh-dialog-shared').innerText(), /主人 QQ 私聊发送“查看接续”/);
  await button('查看原文').click();
  assert.equal(await panel.locator('.wh-shared').evaluate(el => el === document.activeElement), true);
  await fits();
  await choices.click();
  assert.equal(await review.locator('.wh-share-previous').textContent(), privateText);
  assert.equal(await review.locator('.wh-share-text').textContent(), second.text);
  set(sharedFrame(rows, { shared: second.shareId }));
  await button('确认替换').click();
  await panel.locator('.wh-shared').filter({ hasText: second.text }).waitFor();
  assert.equal(received.at(-1).request.id, second.shareId);
  assert.equal(received.at(-1).request.revision, newer);
  set(sharedFrame(rows, { revision: newer }));
  await button('撤回共享').click();
  await visible('当前未共享消息。已查看的 QQ 消息仍保留。');
  assert.equal(await panel.locator('.wh-shared').count(), 0);
  await button('清空对话').click();
  assert.match(await review.innerText(), /不会删除已有的 QQ 消息或真实任务/);
  await button('取消').click();
  assert.equal(received.length, 4);
  set(sharedFrame([]));
  await button('清空对话').click();
  await button('确认清空').click();
  await visible('当前对话已清空，授权仍有效。');
  await field.waitFor();
  assert.equal(await panel.locator('.wh-dialog-message').count(), 0);
  assert.equal(new Set(received.slice(1).map(b => b.request.turn)).size, 4);
  assert.deepEqual(received.map(b => b.request.op), ['dialogConnect', 'dialogShare', 'dialogShare', 'dialogUnshare', 'dialogClear']);
  await fits();
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: expired and suspended share reviews cannot apply or replay prior text', async t => {
  const { page, button, panel, received, set, finish } = await browser(t);
  await page.setViewportSize({ width: 1100, height: 720 });
  set(sharedFrame([first]));
  await button('连接对话').click();
  await button('共享到 QQ').click();
  await page.evaluate(() => {
    window.oldDecision = document.querySelector('.wh-dialog-review .wh-primary');
    const now = Date.now() + 120000;
    Date.now = () => now;
    window.dispatchEvent(new Event('focus'));
    window.oldDecision.click();
  });
  await button('重新读取对话').waitFor();
  assert.equal(await panel.locator('dialog').count(), 0);
  assert.ok(!(await panel.textContent()).includes(first.text));
  await button('重新读取对话').click();
  await button('共享到 QQ').click();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  assert.equal(await panel.locator('dialog').count(), 0);
  assert.ok(!(await panel.textContent()).includes(first.text));
  assert.deepEqual(received.map(b => b.request), [{ op: 'dialogConnect' }, { op: 'dialogRead' }]);
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: native calendar shortcuts, 320px slot picker and QQ reminder preview', async t => {
  const { page, button, field, panel, set, fits, finish, received } = await browser(t);
  await button('我的日程').click();
  const pick = page.locator('.wh-calendar-queries');
  const date = pick.getByLabel('查询日期'), minutes = pick.getByLabel('空档时长');
  await date.selectOption('tomorrow');
  await minutes.selectOption('60');
  await fits();
  await button('填入空档查询').press('Enter');
  assert.equal(received.length, 0);
  await button('连接对话').click();
  await button('检查授权').waitFor();
  set(sharedFrame([]));
  await button('检查授权').click();
  await field.waitFor();
  assert.equal(await field.inputValue(), '帮我找明天 60 分钟空档');
  assert.deepEqual(received.map(b => b.request.op), ['dialogConnect', 'dialogRead']);
  set(candidates());
  await button('发送').click();
  const choices = panel.locator('.wh-slot-choice');
  await choices.nth(1).press('Enter');
  const input = page.getByLabel('提醒内容', { exact: true });
  const preview = button('预览提醒');
  await input.waitFor();
  assert.equal(await input.evaluate(el => document.activeElement === el), true);
  assert.equal(await preview.isDisabled(), true);
  await input.fill('核对记录');
  await page.keyboard.press('Escape');
  assert.equal(await input.count(), 0);
  assert.equal(received.length, 3);
  await choices.nth(1).click();
  assert.equal(await input.inputValue(), '');
  assert.match(await panel.locator('.wh-slot-preview').innerText(), /明天 11:00[\s\S]*不预约/);
  assert.equal(await panel.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await input.fill('整理笔记');
  assert.equal(received.length, 3);
  set(sharedFrame([assistant('请核对空档起点的提醒', [card])]));
  await preview.press('Enter');
  await button('取消提醒').waitFor();
  const selected = received.at(-1).request;
  assert.deepEqual(selected, { op: 'dialogSlot', turn: selected.turn, slot: candidate(1).slot, goal: '整理笔记' });
  assert.equal(received.length, 4);
  await fits();
  set(sharedFrame([assistant('已取消')]));
  await button('取消提醒').click();
  await field.waitFor();
  assert.equal(received.at(-1).request.accept, false);
  await panel.locator('.wh-calendar-details summary').click();
  await button('今天日程').click();
  assert.equal(await field.inputValue(), '今天日程');
  assert.equal(received.length, 5);
  await fits();
  await finish();
});

if (process.env.WHALE_TEST_REACT_DIR) test('dialog panel: slot expiry keeps chat, page hiding removes the draft and late actions', async t => {
  const { page, button, field, received, set, finish } = await browser(t);
  await page.evaluate(() => {
    let now = Date.now();
    Date.now = () => now;
    window.loseSlot = event => {
      const input = document.querySelector('.wh-slot-preview input');
      const old = document.querySelector('.wh-slot-preview .wh-primary');
      if (event === 'focus') now += 2000;
      window.dispatchEvent(new Event(event));
      old.click();
      return input.value;
    };
  });
  set(sharedFrame([assistant('限时空档', [{ ...candidate(), expiresInMs: 2000 }])]));
  await button('连接对话').click();
  await field.fill('普通聊天草稿');
  await button('在起点提醒我').click();
  await page.getByLabel('提醒内容').fill('未提交的提醒');
  assert.equal(await page.evaluate(() => window.loseSlot('focus')), '');
  assert.equal(await button('在起点提醒我').count(), 0);
  assert.equal(await field.inputValue(), '普通聊天草稿');
  set(sharedFrame([assistant('另一时段', [candidate()])]));
  await button('刷新对话').click();
  await button('在起点提醒我').click();
  await page.getByLabel('提醒内容').fill('将清除');
  assert.equal(await page.evaluate(() => window.loseSlot('pagehide')), '');
  assert.equal(await field.count(), 0);
  assert.deepEqual(received.map(b => b.request), [{ op: 'dialogConnect' }, { op: 'dialogRead' }]);
  await finish();
});
