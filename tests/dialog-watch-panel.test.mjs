import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const revision = 'b'.repeat(32);
const newer = 'c'.repeat(32);
const prompt = '帮我明天下午三点提醒我读二十分钟书';
const edited = '明天十点提醒我整理海边的照片';
const next = '我还想去看星星。';
const ok = value => ({ ok: true, value });

async function paired(t) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  const until = Date.now() + 900000;
  const frame = (rev = revision, messages = [], extra = {}) => ok({
    state: 'ready', remainingMs: 800000, until, dialog: { model: 'offline', revision: rev, messages }, ...extra,
  });
  const changed = yes => ok({ state: 'watch', until, changed: yes });
  const host = { serve: () => frame() };
  const requests = [];
  await page.exposeFunction('runTask', ({ request }) => {
    requests.push(request);
    if (request.op === 'dialogConnect') return ok({
      state: 'pending', code: 'ab0123456789', remainingMs: 120000, until: Date.now() + 120000,
    });
    return host.serve(request);
  });
  await page.locator('.wh-desktop-form textarea').fill(prompt);
  await button('转到授权对话').click();
  await button('检查授权').click();
  const field = page.locator('.wh-paired textarea');
  await field.waitFor();
  await field.fill(edited);
  const notice = button('刷新并保留草稿');
  assert.deepEqual(requests, [{ op: 'dialogConnect' }, { op: 'dialogRead' }]);
  const first = { role: 'user', text: next, cards: [] };
  return { ...ui, field, host, requests, until, frame, first, changed, notice };
}

async function dual(t) {
  const ui = await openWorkspace(t, client, null, 'personal');
  const { page, button } = ui;
  const issued = Date.now(), requests = [];
  const pending = { state: 'pending', code: 'b'.repeat(12), until: issued + 100000, remainingMs: 100000 };
  const active = remaining => ({ state: 'active', remaining, until: issued + 500000, remainingMs: 500000 });
  const frame = (sync, model = 'ready') => ok({
    state: 'ready', until: issued + 800000, remainingMs: 800000,
    dialog: { revision, model, messages: [], ...(sync && { sync }) },
  });
  const host = { serve: () => frame() };
  await page.exposeFunction('runTask', ({ request }) => {
    requests.push(request);
    if (request.op === 'dialogConnect') return ok({ ...pending, code: 'a'.repeat(12) });
    return host.serve(request);
  });
  await button('打开个人空间').click();
  await page.setViewportSize({ width: 320, height: 695 });
  await page.locator('.wh-desktop-form textarea:enabled').fill(prompt);
  await button('转到授权对话').click();
  await button('检查授权').click();
  const field = page.locator('.wh-paired textarea');
  await field.waitFor();
  const details = page.locator('.wh-dual-off summary');
  await details.click();
  return { ...ui, host, requests, frame, pending, active, field, details, apply: button('申请双端对话') };
}

native('paired updates: immediate sync after clearing the handoff draft, one grant per click and no automatic re-pair', async t => {
  const { page, button, host, requests, frame, pending, field, apply, active, errors } = await dual(t);
  assert.equal(await field.inputValue(), prompt);
  assert.equal(await apply.isDisabled(), true);
  assert.match(await page.locator('.wh-dual-hint').innerText(), /草稿/);
  await apply.evaluate(b => b.click());
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect', 'dialogRead']);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  host.serve = () => gate;
  await field.fill('');
  assert.equal(await apply.isEnabled(), true);
  await apply.click();
  await page.getByText('正在申请双端对话…', { exact: true }).waitFor();
  release(frame(pending));
  const code = page.locator('.wh-dual code');
  await code.waitFor();
  assert.equal(await code.innerText(), '授权双端对话 ' + pending.code);
  assert.equal(await field.count(), 0);
  assert.equal(requests.at(-1).op, 'dialogSync');
  assert.equal(requests.at(-1).revision, revision);
  assert.match(requests.at(-1).turn, /^[a-f0-9]{32}$/);
  assert.ok(await page.locator('.wh-dual').evaluate(el => el.scrollWidth <= el.clientWidth));
  host.serve = () => frame(pending);
  await button('检查双端授权').click();
  await page.getByText(/还没核实 QQ 授权/).waitFor();
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  await button('重新读取对话').waitFor();
  assert.ok(!(await page.locator('.wh-workspace').textContent()).includes(pending.code));
  assert.match(await page.locator('.wh-dialog-intro').innerText(), /原授权仍有效/);
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect', 'dialogRead', 'dialogSync', 'dialogRead']);
  host.serve = () => frame(active(2));
  await button('重新读取对话').click();
  await page.getByText('双端对话 · 剩余 2 轮', { exact: true }).waitFor();
  assert.equal(await code.count(), 0);
  assert.equal(await field.inputValue(), '');
  await field.fill('授权双\u200b端对话 ' + pending.code);
  await field.press('Enter');
  assert.equal(await field.inputValue(), '');
  host.serve = () => frame(active(0));
  await page.getByText(/两端共用的 8 轮已用完/).waitFor();
  assert.equal(await field.count(), 0);
  host.serve = () => frame();
  await button('结束双端对话').click();
  await page.getByText(/双端对话已关闭/).waitFor();
  assert.equal(requests.filter(r => r.op === 'dialogSync').length, 1);
  assert.equal(requests.filter(r => r.op === 'dialogSyncOff').length, 1);
  assert.equal(requests.filter(r => r.op === 'dialogSend').length, 0);
  assert.deepEqual(errors, []);
});

native('paired updates: stale or disconnected sync never repeats requests or displays a delayed approval code', async t => {
  const { page, button, host, requests, frame, pending, field, details, apply, errors } = await dual(t);
  await field.fill('');
  host.serve = () => ok({ state: 'stale' });
  await apply.press('Enter');
  await page.getByText(/配对对话已有变化/).waitFor();
  host.serve = () => frame(null, 'uncertain');
  await button('重新读取对话').click();
  await details.click();
  assert.equal(await apply.isDisabled(), true);
  host.serve = () => frame();
  await button('刷新对话').click();
  await details.click();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  host.serve = () => gate;
  await apply.click();
  await page.getByText('正在申请双端对话…', { exact: true }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await button('重新连接工作空间').waitFor();
  release(frame(pending));
  await page.waitForTimeout(80);
  assert.match(await page.locator('.wh-restart').innerText(), /断线不等于撤销授权/);
  assert.ok(!(await page.locator('.wh-workspace').textContent()).includes(pending.code));
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect', 'dialogRead', 'dialogSync', 'dialogRead', 'dialogRead', 'dialogSync']);
  assert.deepEqual(errors, []);
});

// Only synthetic frames and DOM events. No QQ account, model or desktop input device.
async function syncedPanel(t, rows = [], pendingMobile = false) {
  const ui = await openWorkspace(t, client, null, 'personal');
  const { page, button } = ui;
  const tap = name => button(name).evaluate(node => node.click());
  const at = Date.now(), requests = [];
  const pending = { state: 'pending', code: '4'.repeat(12), until: at + 90000, remainingMs: 90000 };
  const frame = (messages, remaining = 7, model = 'ready', rev = revision, sync = {
    state: 'active', remaining, until: at + 500000, remainingMs: 500000,
  }) => ok({ state: 'ready', until: at + 800000, remainingMs: 800000,
    dialog: { revision: rev, messages, model, ...(sync && { sync }) } });
  const host = { serve: request => frame(rows, 7, pendingMobile && request.op === 'dialogRead' ? 'busy' : 'ready') };
  await page.exposeFunction('runTask', ({ request }) => {
    requests.push(request);
    if (request.op === 'dialogConnect') return frame([], 0, 'ready', revision, null);
    if (request.op === 'dialogSync') return frame([], 0, 'ready', revision, pending);
    return host.serve(request);
  });
  await tap('打开个人空间');
  await page.setViewportSize({ width: 320, height: 720 });
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  await tap('连接对话');
  await page.locator('.wh-dual-off summary').evaluate(node => node.click());
  assert.match(await page.locator('.wh-dual-off').innerText(), /在 QQ 追问刚确认的提醒时，可在本页预览改期、取消或完成。点确认才生效。/);
  await tap('申请双端对话');
  if (pendingMobile) await page.evaluate(() => {
    // Hold only the regular poll interval, so an immediate pickup can be
    // distinguished from waiting for a timer even on a loaded machine.
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (run, ms, ...args) => schedule(run, ms === 2200 ? 60000 : ms, ...args);
  });
  await tap('检查双端授权');
  await page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
  const field = page.locator('.wh-paired textarea');
  const log = page.locator('.wh-paired .wh-dialog-log');
  return { ...ui, requests, host, frame, field, log, tap, at };
}

const taskId = 'c_' + '3'.repeat(16);
const scheduled = '当前状态 · 进行中 · 计划提醒 2026-12-17 15:00';
const cancelled = '当前状态 · 已取消 · 历史记录，已停止后续提醒';
const taskCard = detail => ({ kind: 'task', title: '去图书馆取书', id: taskId, detail });
const taskRows = card => [
  { role: 'assistant', text: '已创建一次性委托。明天 15:00 提醒，也可以在 QQ 发送“查询委托 ' + taskId + '”。', cards: [card] },
  ...Array.from({ length: 8 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', text: '随后的一段对话 ' + i + '。' + '海边散步。'.repeat(9), cards: [],
  })),
];

const scrollToRow = log => log.evaluate(node => {
  node.scrollTop += node.children[4].getBoundingClientRect().top - node.getBoundingClientRect().top + 10;
});
const rowOffset = log => log.evaluate(node => node.children[4].getBoundingClientRect().top - node.getBoundingClientRect().top);
const selection = field => field.evaluate(node => [node.value, node.selectionStart, node.selectionEnd,
  node.selectionDirection, document.activeElement === node]);

const finishPhrases = ['刚才那个提醒我已经办完了', '刚才那个提醒标记为完成', '这个提醒已完成'];
const finishCard = { kind: 'reminder', action: 'complete', title: '完成提醒 · 去图书馆取书',
  detail: '当前 2026-12-17 15:00。确认后标记为已完成，不再发送这次 QQ 私聊提醒。' };
const finishRows = card => [
  { role: 'user', text: '来自 QQ · ' + finishPhrases[0], cards: [] },
  { role: 'assistant', text: '来自 QQ 的更改请求 · 要把提醒“去图书馆取书”标记为已完成吗？编号 c_aaaaaaaaaaaaaaaa。请核对后点击“确认完成提醒”。确认前原提醒仍然有效。', cards: [card] },
];
const liveFinish = () => ({ ...finishCard, ticket: 'd'.repeat(32), expires: Date.now() + 60000, expiresInMs: 60000 });

async function holdPulse(t, ui, serve) {
  const reached = Promise.withResolvers(), held = Promise.withResolvers();
  const timeout = setTimeout(() => reached.reject(new Error('expected an active dialogPulse')), 6000);
  t.after(() => held.resolve(ok({ state: 'denied' })));
  ui.host.serve = request => {
    if (request.op !== 'dialogPulse') return serve(request);
    reached.resolve();
    return held.promise;
  };
  try { await reached.promise; }
  finally { clearTimeout(timeout); }
  return held.resolve;
}

native('paired pulse: first send waits for the checked frame and repeated Enter submits one original turn', async t => {
  const ui = await syncedPanel(t);
  const { frame, field, page, button, requests, errors, calls } = ui;
  const reply = { role: 'assistant', text: '核对后的回复', cards: [] };
  const release = await holdPulse(t, ui, () => frame([reply], 6, 'ready', newer));
  await field.fill(next);
  await field.evaluate(node => {
    for (let n = 0; n < 3; n++) node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await page.locator('.wh-dialog-await').waitFor();
  assert.equal(await button('发送').isDisabled(), true);
  assert.equal(await field.inputValue(), next);
  assert.equal(requests.at(-1).op, 'dialogPulse');
  release(frame([]));
  await page.getByText(reply.text, { exact: true }).waitFor();
  const sent = requests.filter(r => r.op === 'dialogSend');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].revision, revision);
  assert.equal(sent[0].text, next);
  assert.match(sent[0].turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('paired pulse: a newer QQ turn keeps the draft and never submits under either revision', async t => {
  const ui = await syncedPanel(t);
  const { host, frame, field, tap, page, button, requests, errors } = ui;
  const mobile = { role: 'user', text: '来自 QQ · 另一个问题', cards: [] };
  const release = await holdPulse(t, ui, () => ok({ state: 'stale' }));
  await field.fill(next);
  await tap('发送');
  host.serve = () => frame([mobile, { role: 'assistant', text: '手机的回答', cards: [] }], 6, 'ready', 'd'.repeat(32));
  release(frame([mobile], 6, 'busy', newer));
  await page.getByText(/本次没有提交/).waitFor();
  assert.equal(await field.inputValue(), next);
  assert.equal(await button('发送').isDisabled(), true);
  await page.getByText('手机的回答', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), next);
  assert.equal(await button('发送').isEnabled(), true);
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.deepEqual(errors, []);
});

native('paired pulse: editing a queued draft cancels submission even if the exact text is restored', async t => {
  const ui = await syncedPanel(t);
  const { frame, field, tap, page, requests, errors } = ui;
  const release = await holdPulse(t, ui, () => frame([]));
  await field.fill(next);
  await tap('发送');
  await field.fill(edited);
  await field.fill(next);
  release(frame([]));
  await page.getByText('内容已编辑，本次没有提交。', { exact: true }).waitFor();
  await page.locator('.wh-paired .wh-send:enabled').waitFor();
  assert.equal(await field.inputValue(), next);
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.deepEqual(errors, []);
});

native('paired pulse: stale followed by busy retains the draft without sending it twice', async t => {
  const { host, frame, field, tap, page, requests, errors } = await syncedPanel(t);
  const mobile = { role: 'user', text: '来自 QQ · 另一端的问题', cards: [] };
  host.serve = r => r.op === 'dialogSend' ? ok({ state: 'stale' }) : frame([mobile], 6, 'busy', newer);
  await field.fill(next);
  await tap('发送');
  await page.getByText(/问题没有发送/).waitFor();
  assert.equal(await field.inputValue(), next);
  assert.deepEqual(requests.slice(3).map(r => r.op), ['dialogSend', 'dialogRead']);
  assert.equal(requests[3].revision, revision);
  assert.deepEqual(errors, []);
});

native('paired pulse: the first granted read picks up a waiting QQ question without another user turn', async t => {
  const { field, requests, errors } = await syncedPanel(t, [], true);
  await field.waitFor();
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect', 'dialogSync', 'dialogRead', 'dialogPulse']);
  assert.deepEqual(errors, []);
});

native('paired pulse: a decision waits for an unchanged ticket and never replays a second click', async t => {
  const rows = finishRows(liveFinish());
  const ui = await syncedPanel(t, rows);
  const { frame, tap, page, requests, errors } = ui;
  const release = await holdPulse(t, ui, () => frame([{ role: 'assistant', text: '已核对完成', cards: [] }], 7, 'ready', newer));
  await tap('确认完成提醒');
  await tap('确认完成提醒');
  assert.equal(requests.at(-1).op, 'dialogPulse');
  release(frame(rows));
  await page.getByText('已核对完成', { exact: true }).waitFor();
  const decisions = requests.filter(r => r.op === 'dialogDecide');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].ticket, rows.at(-1).cards[0].ticket);
  assert.equal(decisions[0].accept, true);
  assert.deepEqual(errors, []);
});

native('paired pulse: a withdrawn reminder cannot be confirmed by an earlier click on the same revision', async t => {
  const ui = await syncedPanel(t, finishRows(liveFinish()));
  const { frame, tap, page, requests, errors } = ui;
  const release = await holdPulse(t, ui, () => frame([]));
  await tap('确认完成提醒');
  release(frame(finishRows(finishCard)));
  await page.getByText('对话有更新，请刷新后再核对提醒。', { exact: true }).waitFor();
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.deepEqual(errors, []);
});

native('paired pulse: slot withdrawal closes the review before an earlier preview click can submit', async t => {
  const summary = { kind: 'calendar', title: '明天 10:00–10:30', detail: '候选空档' };
  const rows = card => [{ role: 'assistant', text: '明天的空档', cards: [card] }];
  const ui = await syncedPanel(t, rows({ ...summary, slot: 'e'.repeat(32), expires: Date.now() + 60000, expiresInMs: 60000 }));
  const { frame, tap, page, requests, errors } = ui;
  const release = await holdPulse(t, ui, () => frame([]));
  await tap('在起点提醒我');
  await page.locator('.wh-slot-preview input').fill('测试核对事项');
  await tap('预览提醒');
  release(frame(rows(summary)));
  await page.getByText('对话已有更新，请重新核对空档。', { exact: true }).waitFor();
  assert.equal(await page.locator('.wh-slot-preview').count(), 0);
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.ok(!JSON.stringify(requests).includes('测试核对事项'));
  assert.deepEqual(errors, []);
});

native('paired pulse: a host busy result permits one same-view check but never queues the send for retry', async t => {
  const ui = await syncedPanel(t);
  const { host, field, tap, requests, page, errors } = ui;
  const busy = { ok: false, error: { code: 'busy' } };
  const release = await holdPulse(t, ui, () => busy);
  await field.fill(next);
  await tap('发送');
  host.serve = () => busy;
  release(busy);
  await page.getByText(/双端更新中断/).waitFor();
  assert.deepEqual(requests.slice(3), [{ op: 'dialogPulse' }, { op: 'dialogPulse' }]);
  assert.equal(await field.count(), 0);
  assert.deepEqual(errors, []);
});

native('paired pulse: changed grants and hidden screens invalidate a waiting send', async t => {
  for (const state of ['hidden', 'changed']) {
    const ui = await syncedPanel(t);
    const { frame, tap, field, page, requests, errors } = ui;
    const release = await holdPulse(t, ui, () => frame([]));
    await field.fill(next);
    await tap('发送');
    if (state === 'hidden') await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    const reply = frame([]);
    if (state === 'changed') reply.value.until--;
    release(reply);
    await field.waitFor({ state: 'detached' });
    assert.deepEqual(requests.slice(3), [{ op: 'dialogPulse' }]);
    assert.deepEqual(errors, []);
  }
});

native('paired reminders: explicit completion phrases go to the original paired draft, never the independent model', async t => {
  const { page, button, errors, calls } = await openWorkspace(t, client, null, 'personal');
  const desktop = [], paired = [];
  await page.exposeFunction('runDesktop', body => {
    desktop.push(body);
    return ok({ state: 'ready', messages: [], turn: '', epoch: 'e'.repeat(32) });
  });
  await page.exposeFunction('runTask', ({ request }) => {
    paired.push(request);
    return ok({ state: 'ready', until: Date.now() + 800000, remainingMs: 800000, dialog: { messages: [], revision, model: 'ready' } });
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await button('打开个人空间').evaluate(n => n.click());
  const draft = page.locator('.wh-desktop-form textarea:enabled');
  await draft.fill('请解释“这个提醒已完成”的意思。');
  assert.ok(await page.locator('.wh-handoff').isHidden());
  for (const text of finishPhrases) {
    await draft.fill(text);
    await draft.evaluate(n => n.form.requestSubmit());
    assert.equal(await draft.inputValue(), text);
    assert.match(await page.locator('.wh-handoff').innerText(), /原配对对话.*确认完成提醒/);
    assert.doesNotMatch(await page.locator('.wh-handoff').innerText(), /才会创建提醒/);
  }
  assert.deepEqual(paired, []);
  await button('转到授权对话').evaluate(n => n.click());
  assert.equal(await page.locator('.wh-paired textarea').inputValue(), finishPhrases.at(-1));
  assert.deepEqual(paired, [{ op: 'dialogConnect' }]);
  assert.deepEqual(desktop.map(r => r.op), ['read', 'read']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('paired reminders: only explicit approval marks the recent reminder done, then the preview is read only', async t => {
  const card = liveFinish();
  const { page, button, log, host, frame, requests, errors, calls } = await syncedPanel(t, finishRows(card));
  const approve = button('确认完成提醒');
  assert.match(await log.innerText(), /要把提醒“去图书馆取书”标记为已完成吗？/u);
  assert.doesNotMatch(await log.innerText(), /编号 c_aaaaaaaaaaaaaaaa|完成提醒 · 去图书馆取书/u);
  assert.equal(await button('确认改期').count(), 0);
  assert.equal(await button('确认提醒').count(), 0);
  assert.ok(await button('放弃更改').isVisible());
  assert.equal(requests.filter(r => r.op === 'dialogDecide').length, 0);
  assert.doesNotMatch(await log.innerText(), new RegExp(card.ticket));
  assert.match(await log.innerText(), /确认后标记为已完成，不再发送这次 QQ 私聊提醒/);
  assert.ok(await log.evaluate(node => node.scrollWidth <= node.clientWidth));
  const done = '当前状态 · 已完成 · 历史记录，已停止后续提醒';
  host.serve = () => frame([...finishRows(finishCard),
    { role: 'assistant', text: '已标记提醒完成 ' + taskId + '。', cards: [taskCard(done)] },
  ], 7, 'ready', newer);
  await approve.evaluate(node => { node.click(); node.click(); });
  await page.getByText(done, { exact: true }).waitFor();
  assert.match(await log.innerText(), /已标记提醒完成。/);
  assert.ok(!(await log.innerText()).includes(taskId));
  const history = log.locator('.wh-reminder-history');
  assert.match(await history.innerText(), /完成提醒 · 历史预览/);
  await history.locator('summary').evaluate(n => n.click());
  assert.equal(await approve.count(), 0);
  assert.equal(await button('放弃更改').count(), 0);
  const decisions = requests.filter(r => r.op === 'dialogDecide');
  assert.equal(decisions.length, 1);
  assert.match(decisions[0].turn, /^[a-f0-9]{32}$/);
  assert.deepEqual(decisions[0], { op: 'dialogDecide', ticket: card.ticket, turn: decisions[0].turn, accept: true });
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('paired reminders: invalid and expired completion previews cannot be used, a live one can be declined', async t => {
  const card = liveFinish();
  const { page, button, host, frame, requests, tap, errors } = await syncedPanel(t, finishRows({ ...card, expiresInMs: 0 }));
  assert.equal(await button('确认完成提醒').count(), 0);
  await page.getByText(/这次更改已失效/).waitFor();
  host.serve = () => frame(finishRows({ ...card, id: taskId }));
  await button('刷新对话').click();
  await button('重新读取对话').waitFor();
  assert.equal(await button('确认完成提醒').count(), 0);
  assert.equal(await page.locator('.wh-reminder-preview').count(), 0);
  host.serve = () => frame(finishRows(card), 0, 'ready', newer);
  await tap('重新读取对话');
  await button('确认完成提醒').waitFor();
  host.serve = () => frame(finishRows(finishCard), 0, 'ready', 'f'.repeat(32));
  await button('放弃更改').evaluate(node => { node.click(); node.click(); });
  await page.locator('.wh-reminder-history').waitFor();
  const decisions = requests.filter(r => r.op === 'dialogDecide');
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0], { op: 'dialogDecide', ticket: card.ticket, turn: decisions[0].turn, accept: false });
  assert.equal(await button('确认完成提醒').count(), 0);
  assert.deepEqual(errors, []);
});

native('paired pulse: withdrawal or a newer QQ turn during composition invalidates a visible confirmation immediately', async t => {
  const card = liveFinish();
  const { page, button, host, frame, field, requests, errors } = await syncedPanel(t, finishRows(card));
  const confirm = button('确认完成提醒');
  const original = await confirm.elementHandle();
  host.serve = () => frame(finishRows(finishCard));
  await page.getByText('对话有更新，请刷新后再核对提醒。', { exact: true }).waitFor({ timeout: 7000 });
  await original.evaluate(n => n.click());
  assert.equal(await confirm.count(), 0);
  host.serve = () => frame(finishRows({ ...card, ticket: 'a'.repeat(32) }), 6, 'ready', newer);
  await button('刷新对话').click();
  const second = await confirm.elementHandle();
  await field.evaluate(node => node.dispatchEvent(new Event('compositionstart')));
  host.serve = () => frame(finishRows(finishCard), 5, 'ready', 'f'.repeat(32));
  await page.getByText('双端有更新，输入完成后显示', { exact: true }).waitFor({ timeout: 7000 });
  await second.evaluate(n => n.click());
  assert.equal(await confirm.count(), 0);
  assert.equal(requests.filter(r => r.op === 'dialogDecide').length, 0);
  assert.deepEqual(errors, []);
});

const statusText = '委托状态 · 仍在排程的一次性提醒 2 条，不含暂停或周期委托。';
const invalidStatus = '这次核对已过期或状态有变，请重新查“我的委托”。';
const statusRow = text => ({ role: 'assistant', text, cards: [] });

native('paired tasks: a same-revision pulse withdraws expired counts and updates the schedule without replacing the draft', async t => {
  const moved = '当前状态 · 进行中 · 计划提醒 2026-12-17 17:30';
  const rows = (text, detail) => [statusRow(text), ...taskRows(taskCard(detail))];
  const { field, log, host, frame, errors, calls, requests, page } = await syncedPanel(t, rows(statusText, scheduled));
  await field.evaluate(node => {
    node.value = '计划还要调整';
    node.dispatchEvent(new Event('input'));
    node.focus();
    node.setSelectionRange(1, 3, 'backward');
  });
  const original = await selection(field);
  await scrollToRow(log);
  const top = await rowOffset(log);
  const input = await field.elementHandle();
  host.serve = () => frame(rows(invalidStatus, moved));
  await log.getByText(invalidStatus, { exact: true }).waitFor({ timeout: 6500 });
  assert.equal(await log.getByText(moved, { exact: true }).count(), 1);
  assert.equal(await log.getByText(statusText, { exact: true }).count(), 0);
  assert.equal(await input.evaluate(node => node.isConnected), true);
  assert.deepEqual(await selection(field), original);
  assert.ok(Math.abs(await rowOffset(log) - top) <= 1);
  assert.equal(await page.locator('.wh-dual-jump').count(), 0);
  await log.evaluate(node => {
    window.statusMutations = 0;
    new MutationObserver(() => window.statusMutations++).observe(node.firstElementChild, { childList: true, subtree: true });
  });
  host.serve = () => frame(rows('同版不应信任的新内容', cancelled));
  await log.getByText(cancelled, { exact: true }).waitFor({ timeout: 6500 });
  assert.equal(await log.getByText(invalidStatus, { exact: true }).count(), 1);
  assert.equal(await page.evaluate(() => window.statusMutations), 0);
  assert.ok(requests.slice(3).every(row => row.op === 'dialogPulse'));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('paired tasks: watching flags a previous check until an explicit refresh of the same revision', async t => {
  const { page, button, field, host, requests, frame, changed, notice, errors, calls } = await paired(t);
  await page.setViewportSize({ width: 320, height: 720 });
  const rows = (text, detail) => [statusRow(text), ...taskRows(taskCard(detail))];
  host.serve = () => frame(revision, rows(statusText, scheduled));
  await button('刷新对话').click();
  const log = page.locator('.wh-paired .wh-dialog-log');
  await log.getByText(scheduled, { exact: true }).waitFor();
  host.serve = () => changed(true);
  assert.match(await page.locator('.wh-watch-toggle').getAttribute('aria-description'), /已显示的委托状态/);
  assert.match(await page.locator('.wh-paired .wh-composer-meta').innerText(), /关注更新将核对对话和已显示的委托状态/);
  await button('关注更新').click();
  await notice.waitFor();
  await page.getByText('对话或委托有更新。请刷新核对。', { exact: true }).waitFor();
  assert.doesNotMatch(await log.innerText(), /当前状态 · |委托状态 · /);
  assert.match(await log.innerText(), /上次核对 · 进行中/);
  assert.match(await log.innerText(), /上次核对 · 仍在排程/);
  assert.equal(await field.inputValue(), edited);
  const watch = { op: 'dialogWatch', revision, tasks: 'displayed-v1' };
  assert.deepEqual(requests.slice(3), [watch]);
  assert.ok(await page.locator('.wh-watch-bar').evaluate(node => node.scrollWidth <= node.clientWidth));
  host.serve = req => req.op === 'dialogWatch' ? changed(false) : frame(revision, rows(invalidStatus, cancelled));
  await notice.click();
  await log.getByText(cancelled, { exact: true }).waitFor();
  await log.getByText(invalidStatus, { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('.wh-paired .wh-send')?.disabled);
  assert.equal(await field.inputValue(), edited);
  assert.deepEqual(requests.slice(4), [{ op: 'dialogRead' }, watch]);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('paired tasks: the watch scope follows displayed records, never a pasted status, missing record or routine message', async t => {
  const { page, button, field, host, requests, frame, changed, errors } = await paired(t);
  const missing = { kind: 'task', title: '委托不可用', detail: '当前状态 · 无法核对，请重新查询委托' };
  const staticRow = (text, card) => ({ role: 'assistant', text, cards: [card] });
  for (const [line, enabled] of [
    [statusRow(statusText), true],
    [statusRow(invalidStatus), false],
    [{ ...statusRow(statusText), role: 'user' }, false],
    [{ ...statusRow(statusText), shareId: newer }, false],
    [staticRow('已不能核对。', missing), false],
    [staticRow('上一次提醒。', taskCard(scheduled)), true],
    [statusRow('普通对话'), false],
  ]) {
    host.serve = r => r.op === 'dialogWatch' ? changed(false) : frame(revision, [line]);
    const start = requests.length;
    await button('刷新对话').click();
    await button('关注更新').click();
    await page.locator('.wh-paired .wh-send:enabled').waitFor();
    assert.deepEqual(requests.slice(start), [{ op: 'dialogRead' },
      { op: 'dialogWatch', revision, ...(enabled && { tasks: 'displayed-v1' }) }]);
    assert.equal(await field.inputValue(), edited);
    await button('正在关注').click();
  }
  assert.deepEqual(errors, []);
});

native('paired tasks: same-revision pulse updates just the status, keeping the QQ command, selection and history anchor', async t => {
  const { page, host, requests, frame, field, log, errors } = await syncedPanel(t, taskRows(taskCard(scheduled)));
  const card = log.locator('.wh-task-preview');
  await card.locator('.wh-receipt-query summary').evaluate(node => node.click());
  await field.evaluate(node => {
    node.value = '先核对原来的记录';
    node.dispatchEvent(new Event('input'));
    node.focus();
    node.setSelectionRange(1, 4, 'backward');
    node.dispatchEvent(new Event('compositionstart'));
  });
  await scrollToRow(log);
  const top = await rowOffset(log);
  const original = await selection(field);
  const input = await field.elementHandle();
  const manage = await card.getByRole('button', { name: '管理委托' }).elementHandle();
  host.serve = () => frame(taskRows(taskCard(cancelled)));
  await card.getByText(cancelled, { exact: true }).waitFor({ timeout: 6500 });
  assert.equal(await input.evaluate(node => node.isConnected), true);
  assert.equal(await manage.evaluate(node => node.isConnected), true);
  assert.deepEqual(await selection(field), original);
  assert.ok(Math.abs(await rowOffset(log) - top) <= 1);
  assert.match(await log.innerText(), /当时回复[\s\S]*已创建一次性委托/);
  assert.doesNotMatch(await card.innerText(), /当时状态|进行中/);
  assert.equal(await card.locator('.wh-receipt-query').evaluate(node => node.open), true);
  assert.equal(await page.locator('.wh-dual-jump').count(), 0);
  await field.evaluate(node => node.dispatchEvent(new Event('compositionend')));
  await card.evaluate(node => {
    window.taskMutations = 0;
    new MutationObserver(() => window.taskMutations++).observe(node, { childList: true, characterData: true, subtree: true });
  });
  await page.waitForTimeout(2550);
  assert.ok(requests.filter(r => r.op === 'dialogPulse').length >= 2);
  assert.equal(await page.evaluate(() => window.taskMutations), 0);
  await manage.evaluate(node => node.click());
  await page.locator('.wh-dialog-review').getByText('连接任务中心', { exact: true }).waitFor();
  await page.locator('.wh-dialog-review').getByRole('button', { name: '关闭详情' }).evaluate(node => node.click());
  assert.equal(await field.inputValue(), original[0]);
  assert.deepEqual(requests.slice(0, 3).map(r => r.op), ['dialogConnect', 'dialogSync', 'dialogRead']);
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.deepEqual(errors, []);
});

native('paired tasks: same-revision withdrawal removes old card actions and cannot redirect a query', async t => {
  const { page, host, requests, frame, field, log, errors } = await syncedPanel(t, taskRows(taskCard(scheduled)));
  const card = log.locator('.wh-task-preview');
  const query = await card.getByRole('button', { name: '填入查询' }).elementHandle();
  await query.evaluate(node => node.focus());
  host.serve = () => frame(taskRows({ kind: 'task', title: '委托不可用', detail: '当前状态 · 无法核对，请重新查询委托' }));
  await log.getByText('委托不可用', { exact: true }).waitFor({ timeout: 6500 });
  assert.equal(await log.locator('.wh-task-preview button,.wh-receipt-query').count(), 0);
  assert.doesNotMatch(await log.innerText(), /计划提醒|去图书馆取书/);
  assert.equal(await query.evaluate(node => node.isConnected), false);
  await query.evaluate(node => node.click());
  assert.equal(await field.inputValue(), '');
  assert.equal(await page.locator('.wh-dialog-review[open]').count(), 0);
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.deepEqual(errors, []);
});

native('paired tasks: explicit refresh keeps edited draft, selection and scroll when only status has changed', async t => {
  const { page, button, host, requests, frame, field, errors } = await paired(t);
  host.serve = () => frame(revision, taskRows(taskCard('原提醒时间')));
  await button('刷新对话').click();
  const log = page.locator('.wh-paired .wh-dialog-log');
  await log.getByText('委托 · 当时状态', { exact: true }).waitFor();
  await field.evaluate(node => { node.focus(); node.setSelectionRange(2, 5, 'backward'); });
  await scrollToRow(log);
  const top = await rowOffset(log);
  host.serve = () => frame(revision, taskRows(taskCard(scheduled)));
  await button('刷新对话').click();
  await log.getByText(scheduled, { exact: true }).waitFor();
  assert.match(await log.innerText(), /当时回复/);
  assert.doesNotMatch(await log.innerText(), /当时状态|原提醒时间/);
  assert.deepEqual(await selection(field), [edited, 2, 5, 'backward', true]);
  assert.ok(Math.abs(await rowOffset(log) - top) <= 1);
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect', 'dialogRead', 'dialogRead', 'dialogRead']);
  assert.deepEqual(errors, []);
});

native('paired pulse: editing and reading survive both QQ frames, including history roll-off', async t => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', cards: [], text: '往来 ' + i + '。' + (i % 2 ? '合成的长段落。'.repeat(16) : ''),
  }));
  const { page, button, host, requests, frame, field, log, tap, calls, errors } = await syncedPanel(t, rows);
  const mobile = { role: 'user', cards: [], text: '来自 QQ · 今晚读什么？' };
  const answer = { role: 'assistant', cards: [], text: '可以继续读上一章。' };
  host.serve = () => frame([...rows.slice(1), mobile], 6, 'busy', newer);
  await field.evaluate(node => {
    node.value = '等我看一下记录再回复';
    node.dispatchEvent(new Event('input'));
    node.focus();
    node.setSelectionRange(1, 6, 'backward');
  });
  const offset = () => log.evaluate(node => {
    const target = Array.from(node.children).find(item => item.textContent.includes('往来 5。'));
    return Math.round(target.getBoundingClientRect().top - node.getBoundingClientRect().top);
  });
  await log.evaluate(node => {
    node.scrollTop += node.children[5].getBoundingClientRect().top - node.getBoundingClientRect().top + 15;
  });
  const original = await offset();
  const selection = () => field.evaluate(node => [
    node.value, node.selectionStart, node.selectionEnd, node.selectionDirection, document.activeElement === node,
  ]);
  await page.getByText(/正在回复 QQ 私聊/).waitFor();
  assert.equal(await button('发送').isDisabled(), true);
  assert.equal(await log.locator('.wh-dual-qq').innerText(), mobile.text);
  assert.deepEqual(await selection(), ['等我看一下记录再回复', 1, 6, 'backward', true]);
  assert.ok(Math.abs(await offset() - original) <= 1);
  await field.evaluate(node => {
    node.value += '。';
    node.dispatchEvent(new Event('input'));
    node.setSelectionRange(2, 2);
  });
  host.serve = () => frame([...rows.slice(2), mobile, answer], 6, 'ready', 'd'.repeat(32));
  await page.getByText(answer.text, { exact: true }).waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(Math.abs(await offset() - original) <= 1);
  assert.deepEqual((await selection()).slice(0, 3), ['等我看一下记录再回复。', 2, 2]);
  assert.equal(await button('发送').isEnabled(), true);
  await tap('查看新消息');
  await page.waitForFunction(() => {
    const node = document.querySelector('.wh-paired .wh-dialog-log');
    return node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
  });
  assert.equal(await button('查看新消息').isVisible(), false);
  assert.equal(await field.inputValue(), '等我看一下记录再回复。');
  assert.ok(requests.slice(3).every(r => r.op === 'dialogPulse'));
  assert.equal(JSON.stringify(requests).includes('看一下记录'), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('paired pulse: composition defers replacement, interrupted updates and expired screens discard the draft', async t => {
  const { page, host, requests, frame, field, tap, errors, at } = await syncedPanel(t);
  const mobile = { role: 'user', text: '来自 QQ · 新问题', cards: [] };
  host.serve = () => frame([mobile], 6, 'ready', newer);
  await field.evaluate(node => {
    node.focus();
    node.dispatchEvent(new CompositionEvent('compositionstart'));
    node.value = '输入时保留';
    node.dispatchEvent(new Event('input'));
  });
  await page.getByText('双端有更新，输入完成后显示', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '输入时保留');
  assert.equal(await page.getByText(mobile.text, { exact: true }).count(), 0);
  await field.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend')));
  await page.getByText(mobile.text, { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '输入时保留');
  host.serve = () => ok({ state: 'busy' });
  await page.getByText(/双端更新中断/).waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await page.getByText(mobile.text, { exact: true }).count(), 0);
  host.serve = () => frame([mobile], 6, 'ready', newer, {
    state: 'active', remaining: 6, until: at + 500000, remainingMs: 600,
  });
  await tap('重新读取对话');
  await field.waitFor();
  assert.equal(await field.inputValue(), '');
  await page.getByText(/本页显示时间已到，双端更新已暂停/).waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await page.getByText(mobile.text, { exact: true }).count(), 0);
  assert.deepEqual(requests.filter(r => r.op !== 'dialogPulse').map(r => r.op),
    ['dialogConnect', 'dialogSync', 'dialogRead', 'dialogRead']);
  assert.deepEqual(errors, []);
});

native('paired updates: check is opt-in, withhold content until refresh and preserve the edited draft', async t => {
  const { page, button, field, host, requests, frame, first, changed, notice, calls, errors } = await paired(t);
  await page.setViewportSize({ width: 320, height: 720 });
  host.serve = req => req.op === 'dialogWatch' ? changed(req.revision === revision) : frame(newer, [first]);
  await button('关注更新').click();
  await notice.waitFor();
  assert.equal(await button('发送').isDisabled(), true);
  assert.equal(await field.inputValue(), edited);
  assert.deepEqual(requests.slice(2), [{ op: 'dialogWatch', revision }]);
  assert.ok(!((await page.locator('.wh-paired').innerText()).includes(next)));
  await field.press('Enter');
  assert.equal(requests.length, 3);
  assert.ok(await page.locator('.wh-watch-bar').evaluate(el => el.scrollWidth <= el.clientWidth));
  await notice.click();
  await page.getByText(next, { exact: true }).waitFor();
  await button('正在关注').waitFor();
  await page.waitForFunction(() => !document.querySelector('.wh-paired .wh-send')?.disabled);
  assert.equal(await field.inputValue(), edited);
  assert.deepEqual(requests.slice(3), [{ op: 'dialogRead' }, { op: 'dialogWatch', revision: newer }]);
  await button('正在关注').click();
  assert.equal(await field.inputValue(), edited);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('paired updates: stale send gets exactly one read and never replays the action', async t => {
  const { page, button, field, host, requests, frame, first, changed, errors } = await paired(t);
  host.serve = req => req.op === 'dialogWatch' ? changed(false) :
    req.op === 'dialogSend' ? ok({ state: 'stale' }) : frame(newer, [first]);
  await button('关注更新').click();
  await button('发送').click();
  await page.getByText(/问题没有发送/).waitFor();
  assert.equal(await field.inputValue(), edited);
  assert.equal(requests[3].revision, revision);
  assert.equal(requests[3].text, edited);
  assert.deepEqual(requests.slice(2, 5).map(req => req.op), ['dialogWatch', 'dialogSend', 'dialogRead']);
  assert.equal(requests.filter(req => req.op === 'dialogSend').length, 1);
  assert.deepEqual(errors, []);
});

native('paired updates: stop ignores late response, malformed result is never displayed and denial erases draft', async t => {
  const { page, button, field, host, requests, changed, errors } = await paired(t);
  let release;
  const late = new Promise(resolve => { release = resolve; });
  host.serve = () => late;
  await button('关注更新').click();
  await button('正在关注').click();
  release(changed(true));
  await page.waitForTimeout(75);
  assert.equal(await page.locator('.wh-watch-bar').isVisible(), false);
  host.serve = () => ok({ ...changed(true).value, text: next });
  await button('关注更新').click();
  await page.getByText(/暂时无法关注更新/).waitFor();
  assert.ok(!(await page.locator('.wh-paired').innerText()).includes(next));
  host.serve = () => ok({ state: 'denied' });
  await button('关注更新').click();
  await page.getByText(/对话授权已失效/).waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(requests.filter(req => req.op === 'dialogWatch').length, 3);
  assert.ok(!JSON.stringify(requests).includes(edited));
  assert.deepEqual(errors, []);
});

native('paired updates: manual refresh keeps only safe drafts within the original visible grant', async t => {
  const { page, button, field, host, requests, frame, until, errors } = await paired(t);
  await field.fill('这一行可以\n123456');
  await button('刷新对话').click();
  assert.equal(requests.length, 2);
  await field.fill(edited);
  await button('刷新对话').click();
  await field.waitFor();
  assert.equal(await field.inputValue(), edited);
  host.serve = () => frame(newer, [], { until: until + 1500 });
  await button('刷新对话').click();
  await page.getByText(/对话授权已失效/).waitFor();
  assert.equal(await field.count(), 0);
  assert.deepEqual(requests.slice(2), [{ op: 'dialogRead' }, { op: 'dialogRead' }]);
  assert.deepEqual(errors, []);
});

native('paired updates: late notice cannot replace the active page or restore a hidden draft', async t => {
  const { page, button, field, host, requests, changed, errors } = await paired(t);
  let release, entered;
  const late = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  host.serve = () => { entered(); return late; };
  await button('关注更新').click();
  await started;
  await button('今日概览').click();
  release(changed(true));
  await page.waitForTimeout(90);
  assert.equal(await field.count(), 0);
  assert.equal(await page.locator('.wh-watch-bar').count(), 0);
  assert.equal(requests.filter(req => req.op === 'dialogWatch').length, 1);
  assert.ok(!JSON.stringify(requests).includes(edited));
  assert.deepEqual(errors, []);
});

native('paired updates: an older reminder snapshot cannot be mistaken for a current decision', async t => {
  const { page, button, host, requests, frame, first, changed, notice, errors } = await paired(t);
  const preview = { kind: 'reminder', title: '取书', detail: '下午三点' };
  const entry = card => ({ role: 'assistant', text: '核对后确认提醒。', cards: [card] });
  const live = { ...preview, ticket: 'e'.repeat(32), expires: Date.now() + 60000, expiresInMs: 60000 };
  host.serve = () => frame(revision, [entry(live)]);
  await button('刷新对话').click();
  await button('确认提醒').waitFor();
  host.serve = req => req.op === 'dialogWatch' ? changed(req.revision === revision) : frame(newer, [entry(preview), first]);
  await button('关注更新').click();
  await notice.waitFor();
  assert.equal(await button('确认提醒').count(), 0);
  assert.equal(await button('取消提醒').count(), 0);
  await notice.click();
  await page.getByText('提醒 · 历史预览', { exact: true }).waitFor();
  assert.equal(await button('确认提醒').count(), 0);
  assert.equal(requests.filter(req => req.op === 'dialogDecide').length, 0);
  assert.deepEqual(errors, []);
});

native('paired tasks: current and unavailable task receipts keep identifiers out of chat prose', async t => {
  const rows = [
    { role: 'assistant', text: '已改期，本机时间 2026-12-17 16:00。将通过 QQ 私聊提醒你。编号 ' + taskId + '。', cards: [taskCard(scheduled)] },
    { role: 'assistant', text: '已取消提醒 ' + taskId + '。', cards: [taskCard(cancelled)] },
    { role: 'assistant', text: '已取消提醒 ' + taskId + '。', cards: [{ kind: 'task', title: '委托不可用', detail: '当前状态 · 无法核对，请重新查询委托' }] },
  ];
  const { log, errors } = await syncedPanel(t, rows);
  const text = await log.innerText();
  assert.match(text, /已改期，本机时间 2026-12-17 16:00。将通过 QQ 私聊提醒你。/);
  assert.equal(text.split('已取消提醒。').length, 3);
  assert.ok(!text.includes(taskId));
  assert.equal(await log.getByRole('button', { name: '填入查询' }).count(), 2);
  assert.deepEqual(errors, []);
});
