import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const EPOCH = '7'.repeat(32);
const makeCard = (id, overrides = {}) => ({
  id, kind: 'commitment', title: '新建委托', detail: '「提交材料」· 2026-12-19 10:00（本机时间）',
  status: 'pending', expires: Date.now() + 120000, expiresInMs: 120000, turn: '2'.repeat(32), ...overrides,
});
const frame = (messages, extra = {}) => ({ state: 'ready', messages, turn: '', epoch: EPOCH, ...extra });

async function openDesktop(t) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try { browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }); }
  catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 860 } });
  const errors = [], calls = [], network = [], queue = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!/^(?:data|about):/.test(request.url())) network.push(request.url());
  });
  page.setDefaultTimeout(8000);
  let current = frame([]);
  await page.exposeFunction('__deskRpc', async body => {
    calls.push(structuredClone(body));
    const next = queue.shift();
    if (next) {
      const response = typeof next === 'function' ? next(body) : next;
      if (response?.ok === true && response.value && Array.isArray(response.value.messages)) current = response.value;
      return response;
    }
    return { ok: true, value: current };
  });
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(() => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const snapshot = { ok: true, value: { state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(),
      remainingMs: 30000, receive: 'ok', dsh: false, writable: true, storage: true, consolePort: 18080,
      volatileResult: true, delegations: { enabled: true, active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 } } };
    const rpc = { call: async (_, method, body) => {
      if (method === 'desktop') return window.__deskRpc(body);
      if (method === 'snapshot') return snapshot;
      return { ok: true, value: { status: 200, json: { ok: true } } };
    } };
    const entry = window.loaded.get('whale-workspace');
    const api = entry.factory(() => ({
      useRef: () => ({ current: rootEl }),
      createElement: () => null,
      useEffect: fn => { window.dispose = fn(); return window.dispose; },
    }));
    api.apply({
      slots: { inject: (_, fn) => fn(), register: (record, component) => modules.set(record.name, [record, component]) },
      connection: { isLoopback: true, generation: 1, rpc },
      layout: { selectPanel() {} },
    });
    const [record, component] = modules.get('main');
    component(record.inject());
  });
  const waitForCall = async (predicate, count = 1) => {
    const started = Date.now();
    while (Date.now() - started < 8000) {
      const hit = calls.filter(predicate);
      if (hit.length >= count) return hit[count - 1];
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('expected RPC call not observed: ' + calls.map(call => call.op).join(','));
  };
  await waitForCall(call => call.op === 'read');
  const field = page.locator('.wh-desktop-form textarea');
  await field.waitFor({ state: 'visible' });
  const send = async text => {
    const before = calls.filter(call => call.op === 'send').length;
    await field.fill(text);
    await field.press('Enter');
    return waitForCall(call => call.op === 'send', before + 1);
  };
  return { page, errors, calls, network, queue, waitForCall, send, field };
}

test('desk tools panel: preview cards confirm/cancel with turn-bound one-time RPCs and reject tampered frames', async t => {
  const ui = await openDesktop(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, calls, network, queue, waitForCall, send } = ui;
  const cardA = makeCard('a'.repeat(32));

  // 1. Preview card renders with both actions.
  queue.push(body => ({ ok: true, value: frame([
    { role: 'user', text: body.text },
    { role: 'assistant', text: '已生成待确认提案，请点击卡片上的按钮。',
      cards: [{ ...cardA, turn: body.turn }] },
  ]) }));
  const sendA = await send('帮我建一个委托');
  assert.deepEqual(Object.keys(sendA).sort(), ['epoch', 'op', 'text', 'turn', 'view']);
  assert.match(sendA.turn, /^[0-9a-f]{32}$/);
  const pendingCard = page.locator('.wh-desk-card.wh-desk-card-pending');
  await pendingCard.waitFor({ state: 'visible' });
  assert.equal(await pendingCard.count(), 1);
  const cardText = await pendingCard.innerText();
  for (const expected of ['新建委托', '提交材料', '待确认 · 2 分钟内有效', '确认执行', '取消']) {
    assert.ok(cardText.includes(expected), expected);
  }
  assert.equal(await pendingCard.getByRole('button', { name: '确认执行', exact: true }).isVisible(), true);
  assert.equal(await pendingCard.getByRole('button', { name: '取消', exact: true }).isVisible(), true);
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));

  // 2. Cancel sends accept:false for this exact turn/card; old card loses its buttons.
  queue.push(body => ({ ok: true, value: frame([
    { role: 'user', text: '帮我建一个委托' },
    { role: 'assistant', text: '已生成待确认提案，请点击卡片上的按钮。',
      cards: [{ ...cardA, turn: sendA.turn, status: 'cancelled' }] },
  ]) }));
  await pendingCard.getByRole('button', { name: '取消', exact: true }).click();
  const cancelCall = await waitForCall(call => call.op === 'decide');
  assert.deepEqual(cancelCall, { op: 'decide', view: sendA.view, epoch: EPOCH, turn: sendA.turn, id: cardA.id, accept: false });
  const cancelledCard = page.locator('.wh-desk-card.wh-desk-card-cancelled');
  await cancelledCard.waitFor({ state: 'visible' });
  assert.match(await cancelledCard.innerText(), /已取消，未写入/);
  assert.equal(await cancelledCard.getByRole('button').count(), 0);
  assert.match(await page.locator('.wh-desk-notice').innerText(), /已取消，没有写入任何内容/);
  assert.equal(calls.some(call => call.op === 'decide' && call.accept === true), false);

  // 3. Confirm sends accept:true once; done card updates in place and drops buttons.
  const cardB = makeCard('b'.repeat(32), { kind: 'memory', title: '记下私人记忆',
    detail: '[偏好 · 私人 · 保留 30 天] 喜欢手冲咖啡' });
  queue.push(body => ({ ok: true, value: frame([
    { role: 'user', text: '帮我建一个委托' },
    { role: 'assistant', text: '已生成待确认提案，请点击卡片上的按钮。',
      cards: [{ ...cardA, turn: sendA.turn, status: 'cancelled' }] },
    { role: 'user', text: body.text },
    { role: 'assistant', text: '已生成保存记忆的待确认提案。', cards: [{ ...cardB, turn: body.turn }] },
  ]) }));
  const sendB = await send('我喜欢手冲咖啡。');
  const secondPending = page.locator('.wh-desk-card.wh-desk-card-pending');
  await secondPending.waitFor({ state: 'visible' });
  assert.match(await secondPending.innerText(), /记下私人记忆/);
  queue.push(body => ({ ok: true, value: frame([
    { role: 'user', text: '帮我建一个委托' },
    { role: 'assistant', text: '已生成待确认提案，请点击卡片上的按钮。',
      cards: [{ ...cardA, turn: sendA.turn, status: 'cancelled' }] },
    { role: 'user', text: '我喜欢手冲咖啡。' },
    { role: 'assistant', text: '已生成保存记忆的待确认提案。',
      cards: [{ ...cardB, turn: sendB.turn, status: 'done', detail: '已记下私人记忆（保留 30 天）。' }] },
  ]) }));
  await secondPending.getByRole('button', { name: '确认执行', exact: true }).click();
  const confirmCall = await waitForCall(call => call.op === 'decide' && call.accept === true);
  assert.deepEqual(confirmCall, { op: 'decide', view: sendB.view, epoch: EPOCH, turn: sendB.turn, id: cardB.id, accept: true });
  const doneCard = page.locator('.wh-desk-card.wh-desk-card-done');
  await doneCard.waitFor({ state: 'visible' });
  const doneText = await doneCard.innerText();
  assert.ok(doneText.includes('已执行'));
  assert.ok(doneText.includes('已记下私人记忆（保留 30 天）。'));
  assert.equal(await doneCard.getByRole('button').count(), 0);
  assert.match(await page.locator('.wh-desk-notice').innerText(), /已执行，可在对应页面查看结果/);

  // 4. A pending card whose window already elapsed renders no action buttons.
  queue.push(body => ({ ok: true, value: frame([
    { role: 'user', text: body.text },
    { role: 'assistant', text: '这份提案已过期。',
      cards: [{ ...makeCard('c'.repeat(32), { turn: body.turn, expiresInMs: 0 }), expires: Date.now() - 1000 }] },
  ]) }));
  await send('再建一个过期提案');
  const expiredCard = page.locator('.wh-desk-card.wh-desk-card-pending').last();
  await expiredCard.waitFor({ state: 'visible' });
  assert.equal(await expiredCard.getByRole('button').count(), 0);
  assert.match(await expiredCard.innerText(), /这份提案已过期，请重新发起/);

  // 5. Tampered cards (extra fields, bad status, user-role cards) fail closed.
  for (const tampered of [
    { ...makeCard('d'.repeat(32), { turn: 'e'.repeat(32) }), action: 'hidden-write' },
    { ...makeCard('d'.repeat(32)), status: 'completed-elsewhere' },
  ]) {
    queue.push(body => ({ ok: true, value: frame([
      { role: 'user', text: body.text },
      { role: 'assistant', text: '不应渲染的坏卡片', cards: [tampered] },
    ]) }));
    await send('触发坏卡片');
    await page.getByText('还无法确认操作结果', { exact: false }).waitFor({ state: 'visible' });
    assert.doesNotMatch(await page.locator('#root').innerText(), /不应渲染的坏卡片/);
    // Recover with a fresh read so the next tampered case starts clean.
    queue.push({ ok: true, value: frame([]) });
    const reads = calls.filter(call => call.op === 'read').length;
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await waitForCall(call => call.op === 'read', reads + 1);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('desk tools panel: calendar/mail cards and new tool badges support confirm plus cancel', async t => {
  const ui = await openDesktop(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, calls, network, queue, waitForCall, send } = ui;
  const calendarCard = makeCard('9'.repeat(32), { kind: 'calendar', title: '新建日程', detail: '团队同步 · 10:00 → 11:00（本机时间）；1 段忙时冲突' });
  const mailCard = makeCard('e'.repeat(32), { kind: 'mail', title: '发送待确认邮件', detail: '收件 a***@example.com · 主题 周报确认 · 正文 12 字' });
  const tools = [
    { name: 'pkm_search', state: 'done' },
    { name: 'calendar_proposal', state: 'done' },
    { name: 'mail_proposal', state: 'done' },
  ];

  queue.push(body => ({ ok: true, value: frame([
    { role: 'user', text: body.text },
    { role: 'assistant', text: '已检索知识库，并生成日历和邮件待确认提案。', tools, cards: [{ ...calendarCard, turn: body.turn }, { ...mailCard, turn: body.turn }] },
  ], { tools }) }));
  const sent = await send('检索知识库，安排会议并草拟通知');
  const calendarLocator = page.locator('.wh-desk-card[data-kind="calendar"]').last();
  const mailLocator = page.locator('.wh-desk-card[data-kind="mail"]').last();
  await calendarLocator.waitFor({ state: 'visible' });
  await mailLocator.waitFor({ state: 'visible' });
  assert.match(await calendarLocator.innerText(), /日历日程/u);
  assert.match(await mailLocator.innerText(), /邮件发送/u);
  assert.match(await page.locator('#root').innerText(), /检索知识/u);
  assert.match(await page.locator('#root').innerText(), /日历提案/u);
  assert.match(await page.locator('#root').innerText(), /邮件提案/u);
  assert.equal(await calendarLocator.getByRole('button', { name: '取消', exact: true }).isVisible(), true);
  assert.equal(await mailLocator.getByRole('button', { name: '确认执行', exact: true }).isVisible(), true);

  queue.push(() => ({ ok: true, value: frame([
    { role: 'user', text: '检索知识库，安排会议并草拟通知' },
    { role: 'assistant', text: '已检索知识库，并生成日历和邮件待确认提案。', tools,
      cards: [{ ...calendarCard, turn: sent.turn, status: 'cancelled' }, { ...mailCard, turn: sent.turn }] },
  ], { tools }) }));
  await calendarLocator.getByRole('button', { name: '取消', exact: true }).click();
  const cancelledCall = await waitForCall(call => call.op === 'decide' && call.id === calendarCard.id);
  assert.equal(cancelledCall.accept, false);
  assert.equal(calls.some(call => call.op === 'decide' && call.accept === true && call.id === calendarCard.id), false);
  const cancelledLocator = page.locator('.wh-desk-card[data-kind="calendar"].wh-desk-card-cancelled').last();
  const cancelledText = await cancelledLocator.innerText();
  assert.match(cancelledText, /已取消，未写入/u);
  assert.equal(await cancelledLocator.getByRole('button').count(), 0);

  queue.push(() => ({ ok: true, value: frame([
    { role: 'user', text: '检索知识库，安排会议并草拟通知' },
    { role: 'assistant', text: '已检索知识库，并生成日历和邮件待确认提案。', tools,
      cards: [{ ...calendarCard, turn: sent.turn, status: 'cancelled' },
        { ...mailCard, turn: sent.turn, status: 'done', detail: '已确认发送：周报确认（msg-1）' }] },
  ], { tools }) }));
  await mailLocator.getByRole('button', { name: '确认执行', exact: true }).click();
  const confirmedCall = await waitForCall(call => call.op === 'decide' && call.id === mailCard.id && call.accept === true);
  assert.deepEqual({ op: confirmedCall.op, turn: confirmedCall.turn, id: confirmedCall.id, accept: confirmedCall.accept },
    { op: 'decide', turn: sent.turn, id: mailCard.id, accept: true });
  const doneLocator = page.locator('.wh-desk-card[data-kind="mail"].wh-desk-card-done').last();
  const doneText = await doneLocator.innerText();
  assert.match(doneText, /已执行/u);
  assert.match(doneText, /已确认发送/u);
  assert.equal(await doneLocator.getByRole('button').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});
