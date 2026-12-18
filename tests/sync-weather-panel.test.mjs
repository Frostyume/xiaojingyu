import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const revision = 'a'.repeat(32), code = '0b34c567de89';
const weather = { weather: 'city-v1' };
const web = { web: 'query-v1' };
const tasks = { tasks: 'counts-v1' };

async function opened(t) {
  const ui = await openWorkspace(t, client, null, 'personal');
  const { page, button } = ui;
  const at = Date.now(), requests = [], desktop = [];
  const tap = name => button(name).evaluate(node => node.click());
  const pending = { state: 'pending', code, until: at + 90000, remainingMs: 90000 };
  const active = { state: 'active', remaining: 7, until: at + 450000, remainingMs: 450000 };
  const frame = sync => ({ ok: true, value: { state: 'ready', until: at + 800000, remainingMs: 800000,
    dialog: { revision, model: 'ready', messages: [], ...(sync && { sync }) } } });
  const host = { reply: frame(), envelopes: [] };
  await page.exposeFunction('runTask', body => {
    host.envelopes.push(body);
    const { request } = body;
    requests.push(request);
    return request.op === 'dialogConnect' ? host.connect ?? frame() : host.reply;
  });
  await page.exposeFunction('runDesktop', request => {
    desktop.push(request);
    return { ok: true, value: { state: 'ready', messages: [], turn: '', epoch: host.epoch ?? 'e'.repeat(32) } };
  });
  await tap('打开个人空间');
  await page.setViewportSize({ width: 320, height: 695 });
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  const box = page.getByRole('checkbox', { name: '本次允许查天气', exact: true });
  const search = page.getByRole('checkbox', { name: '本次允许公开搜索', exact: true });
  const counts = page.getByRole('checkbox', { name: '本次允许任务概况', exact: true });
  const select = async scope => {
    if (scope.weather) await box.evaluate(n => n.click());
    if (scope.web) await search.evaluate(n => n.click());
    if (scope.tasks) await counts.evaluate(n => n.click());
  };
  const options = async () => {
    await page.locator('.wh-dual-off summary').evaluate(n => n.click());
    assert.equal(await box.isChecked(), false);
    assert.equal(await search.isChecked(), false);
    assert.equal(await counts.isChecked(), false);
  };
  const connect = async () => { await tap('连接对话'); await options(); };
  return { ...ui, tap, connect, options, select, requests, desktop, host, pending, active, frame };
}

async function paste(field, text) {
  await field.evaluate((node, text) => {
    node.value = text;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.form.requestSubmit();
  }, text);
  assert.equal(await field.inputValue(), '');
}

function combined(ui, changes = {}) {
  return ui.frame({ ...ui.active, until: ui.active.until + 50000, remainingMs: 500000, ...changes });
}

const whole = { duration: 'page-v1' };
function wholeGrant(ui, changes = {}) {
  const result = ui.frame();
  const { until, remainingMs } = result.value;
  result.value.dialog.sync = { state: 'active', until, remainingMs, remaining: 16, ...whole, ...changes };
  return result;
}
async function chooseWhole(ui) {
  const { page } = ui;
  const box = page.locator('.wh-dual-duration input');
  await page.locator('.wh-dual-choice summary').evaluate(el => el.click());
  assert.equal(await box.isChecked(), false);
  await box.evaluate(el => el.click());
  assert.ok(await box.isChecked() && await page.locator('.wh-dual-recover input').isDisabled());
}

native('combined page: optional 15-minute shared limit excludes recovery, survives hiding and ends without new permissions', async t => {
  const ui = await opened(t);
  const { page, tap, requests, host, pending, errors, calls, desktop } = ui;
  await chooseWhole(ui);
  const toggle = el => el.evaluate(node => node.click());
  const mode = page.locator('.wh-dual-duration input');
  const recover = page.locator('.wh-dual-recover input');
  const context = page.locator('.wh-dual-context input');
  assert.match(await page.locator('.wh-dual-duration').innerText(), /双端畅聊 · 15 分钟 \/ 16 轮/);
  assert.match(await page.locator('.wh-pair-dual').innerText(), /15 分钟/);
  assert.ok(await page.locator('.wh-desktop-form').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await context.isDisabled() && !await context.isVisible());
  await toggle(mode);
  await toggle(recover);
  await toggle(context);
  assert.ok(await mode.isDisabled() && !await mode.isChecked());
  await toggle(recover);
  assert.ok(!await context.isChecked());
  await toggle(mode);
  assert.ok(await page.locator('.wh-dual-choice .wh-pop-list').evaluate(el => {
    const b = el.getBoundingClientRect();
    return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
  }));
  assert.equal(requests.length, 0);
  host.connect = host.reply = { ok: true, value: { ...pending, dual: true, ...whole } };
  await tap('一次连接双端');
  const token = page.locator('.wh-pairing code');
  assert.equal(await token.innerText(), '授权对话双端整段 ' + code);
  assert.match(await page.locator('.wh-dialog-intro').innerText(), /15 分钟.*整段.*16 轮.*可能计费/);
  assert.deepEqual(requests, [{ op: 'dialogConnect', dual: true, ...whole }]);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  assert.equal(await token.count(), 0);
  await tap('检查授权');
  assert.equal(await token.innerText(), '授权对话双端整段 ' + code);
  host.reply = wholeGrant(ui);
  await tap('检查授权');
  await page.getByText('双端对话 · 剩余 16 轮', { exact: true }).waitFor();
  const bar = page.locator('.wh-dual');
  assert.match(await bar.locator('.wh-dual-time').innerText(), /约剩 14 分钟.*本设备/);
  assert.match(await bar.innerText(), /双端畅聊共用 16 轮/);
  assert.doesNotMatch(await bar.innerText(), /8 轮|允许重连|本次允许/);
  assert.ok(await bar.evaluate(el => el.scrollWidth <= el.clientWidth));
  host.reply = wholeGrant(ui, { remaining: 0 });
  await page.getByText(/两端共用的 16 轮已用完/).waitFor({ timeout: 6000 });
  assert.equal(await page.locator('.wh-paired textarea').count(), 0);
  host.reply = ui.frame();
  await tap('结束双端对话');
  await ui.options();
  assert.ok(!requests.some(r => ['dialogSync', 'dialogSend'].includes(r.op)));
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('combined page: incompatible receipts, time mismatches, recovery and additional permissions never downgrade or expand the request', async t => {
  const ui = await opened(t);
  const { page, requests, tap, host, pending, errors } = ui;
  const standard = { ok: true, value: { ...pending, dual: true } };
  const requested = { ok: true, value: { ...pending, dual: true, ...whole } };
  const reject = async () => {
    await page.getByText(/未能核实本次双端申请/).waitFor();
    assert.equal(await page.locator('.wh-pairing code, .wh-paired').count(), 0);
    assert.doesNotMatch(await page.locator('.wh-body').textContent(), new RegExp(code));
  };
  host.connect = requested;
  await tap('一次连接双端');
  await reject();
  const pendingPage = changes => ({ ok: true, value: { ...requested.value, ...changes } });
  for (const wrong of [standard, pendingPage({ duration: 'page-v2' }), pendingPage({ recover: 'context' }),
    pendingPage({ recover: 'once' }), { ok: false, error: { code: 'bad-request' } }]) {
    await chooseWhole(ui);
    host.connect = wrong;
    await tap('一次连接双端');
    await reject();
    assert.deepEqual(requests.at(-1), { op: 'dialogConnect', dual: true, ...whole });
  }
  host.connect = requested;
  const deadline = wholeGrant(ui).value.until;
  for (const wrong of [standard, combined(ui), wholeGrant(ui, { remaining: 17 }), wholeGrant(ui, { remaining: 0 }),
    wholeGrant(ui, { remainingMs: 799999 }), wholeGrant(ui, { until: deadline - 1 }),
    wholeGrant(ui, weather), wholeGrant(ui, web), wholeGrant(ui, tasks), wholeGrant(ui, { recover: 'once' })]) {
    await chooseWhole(ui);
    await tap('一次连接双端');
    await page.locator('.wh-pairing code').waitFor();
    host.reply = wrong;
    await tap('检查授权');
    await reject();
  }
  assert.ok(requests.every(r => r.op === 'dialogConnect' || r.op === 'dialogRead'));
  assert.deepEqual(errors, []);
});

native('combined page: an authorized page cannot lose its duration marker during a pulse', async t => {
  const ui = await opened(t);
  const { page, tap, host, pending, requests, errors } = ui;
  await chooseWhole(ui);
  host.connect = { ok: true, value: { ...pending, dual: true, ...whole } };
  host.reply = wholeGrant(ui, { remaining: 7 });
  await tap('一次连接双端');
  await tap('检查授权');
  await page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
  host.reply = combined(ui);
  await page.getByText(/双端更新中断/).waitFor({ timeout: 6500 });
  assert.equal(await page.locator('.wh-paired').count(), 0);
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect', 'dialogRead', 'dialogPulse']);
  assert.deepEqual(errors, []);
});

native('combined pairing: explicit basic grant survives hiding and ends without granting any extra tools at 320px', async t => {
  const ui = await opened(t);
  const { page, button, tap, requests, desktop, host, pending, errors, calls } = ui;
  const start = button('一次连接双端');
  assert.equal(await start.count(), 1);
  assert.ok(await start.isVisible() && await button('连接对话').isVisible());
  assert.ok(await page.locator('.wh-desktop-form').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(requests, []);
  host.connect = host.reply = { ok: true, value: { ...pending, dual: true } };
  await start.evaluate(el => { el.click(); el.click(); });
  const token = page.locator('.wh-pairing code');
  assert.equal(await token.innerText(), '授权对话双端 ' + code);
  assert.deepEqual(requests, [{ op: 'dialogConnect', dual: true }]);
  const intro = page.locator('.wh-pairing .wh-dialog-intro');
  assert.match(await intro.innerText(), /15 分钟.*10 分钟.*8 轮.*可能计费/);
  assert.match(await intro.innerText(), /未授权查天气、公开搜索、读网页或向模型提供任务概况/);
  assert.match(await intro.innerText(), /结束双端对话.*撤销对话/);
  assert.ok(await page.locator('.wh-pairing').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  await button('检查授权').waitFor();
  assert.equal(await token.count(), 0);
  assert.equal(requests.length, 1);
  await tap('检查授权');
  assert.equal(await token.innerText(), '授权对话双端 ' + code);
  host.reply = combined(ui);
  await tap('检查授权');
  await page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
  assert.equal(await token.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-dual').innerText(), /本次允许/);
  assert.deepEqual(requests.slice(1), [{ op: 'dialogRead' }, { op: 'dialogRead' }]);
  assert.ok(host.envelopes.every(r => r.view === host.envelopes[0].view &&
    /^[a-f0-9]{32}$/.test(r.bridgeSession) && r.bridgeSession === host.envelopes[0].bridgeSession));
  host.reply = ui.frame();
  await tap('结束双端对话');
  await ui.options();
  assert.ok(!requests.some(r => ['dialogSync', 'dialogSend'].includes(r.op)));
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('combined pairing: a transferable draft is filled only after both grants and a fresh desktop identity check', async t => {
  const ui = await opened(t);
  const { page, tap, requests, desktop, host, pending, errors, calls } = ui;
  const draft = '明天 10:00 提醒我读书';
  const field = page.locator('.wh-desktop-form textarea');
  await field.evaluate((el, text) => { el.value = text; el.dispatchEvent(new Event('input')); }, draft);
  await page.locator('.wh-handoff-open').waitFor();
  host.connect = { ok: true, value: { ...pending, dual: true } };
  await tap('一次连接双端');
  await page.locator('.wh-pairing code').waitFor();
  assert.doesNotMatch(await page.locator('.wh-body').textContent(), /提醒我读书/);
  assert.equal(desktop.length, 1);
  host.reply = combined(ui, { remaining: 8 });
  await tap('检查授权');
  await page.getByText('双端对话 · 剩余 8 轮', { exact: true }).waitFor();
  assert.equal(await page.locator('.wh-paired textarea').inputValue(), draft);
  assert.deepEqual(desktop.map(r => r.op), ['read', 'read']);
  assert.deepEqual(requests, [{ op: 'dialogConnect', dual: true }, { op: 'dialogRead' }]);
  assert.doesNotMatch(JSON.stringify([desktop, requests]), /提醒我读书/);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('combined pairing: cancel, occupied and legacy views cannot carry a dual request into ordinary pairing or handoff', async t => {
  const ui = await opened(t);
  const { page, button, tap, requests, host, pending, errors } = ui;
  host.connect = { ok: true, value: { ...pending, dual: true } };
  await tap('一次连接双端');
  await page.locator('.wh-pairing code').waitFor();
  host.reply = { ok: true, value: { state: 'closed' } };
  await tap('放弃申请');
  await button('连接对话').waitFor();
  assert.equal(await page.locator('.wh-pairing code').count(), 0);
  host.connect = { ok: true, value: { state: 'busy' } };
  await tap('连接对话');
  await button('接回本次对话').waitFor();
  assert.equal(await button('一次连接双端').count(), 0);
  host.connect = { ok: true, value: pending };
  await tap('接回本次对话');
  assert.equal(await page.locator('.wh-pairing code').innerText(), '授权对话接回 ' + code);
  await tap('放弃申请');
  await tap('连接对话');
  assert.equal(await page.locator('.wh-pairing code').innerText(), '授权对话 ' + code);
  await tap('放弃申请');
  await tap('返回桌面对话');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  await page.evaluate(() => { delete window.reply.value.bridgeSession; });
  await button('刷新').click();
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  assert.equal(await button('一次连接双端').count(), 0);
  assert.ok(await button('连接对话').isVisible());
  assert.deepEqual(requests, [{ op: 'dialogConnect', dual: true }, { op: 'dialogClose' },
    { op: 'dialogConnect' }, { op: 'dialogConnect', resume: true }, { op: 'dialogClose' },
    { op: 'dialogConnect' }, { op: 'dialogClose' }]);
  assert.deepEqual(errors, []);
});

native('combined pairing: incompatible, missing or elevated receipts cannot silently establish an ordinary grant', async t => {
  const ui = await opened(t);
  const { page, tap, requests, host, pending, frame, errors } = ui;
  const pendingGrant = { ok: true, value: { ...pending, dual: true } };
  const rejected = page.getByText(/未能核实本次双端申请/);
  const check = async count => {
    await rejected.waitFor();
    assert.equal(requests.length, count);
    assert.equal(await page.locator('.wh-paired, .wh-pairing code').count(), 0);
    assert.doesNotMatch(await page.locator('.wh-body').textContent(), new RegExp(code));
  };
  for (const initial of [{ ok: true, value: pending }, { ok: false, error: { code: 'bad-request', message: 'bad-request', details: {} } },
    { ok: true, value: { ...pending, dual: false } }, combined(ui), frame()]) {
    host.connect = initial;
    const count = requests.length;
    await tap('一次连接双端');
    await check(count + 1);
  }
  host.connect = pendingGrant;
  for (const wrong of [frame(), { ok: true, value: pending }, frame(pending), combined(ui, weather), combined(ui, web),
    combined(ui, tasks), combined(ui, { remaining: 0 }), combined(ui, { remaining: 9 }), wholeGrant(ui),
    combined(ui, { remainingMs: 300000 }),
    combined(ui, { until: pending.until })]) {
    const count = requests.length;
    await tap('一次连接双端');
    await page.locator('.wh-pairing code').waitFor();
    host.reply = wrong;
    await tap('检查授权');
    await check(count + 2);
  }
  assert.ok(requests.every(r => r.op === 'dialogRead' || (r.op === 'dialogConnect' && r.dual === true)));
  await tap('连接对话');
  await page.getByText(/未能连接对话/).waitFor();
  assert.equal(await page.locator('.wh-pairing code').count(), 0);
  assert.deepEqual(requests.at(-1), { op: 'dialogConnect' });
  assert.deepEqual(errors, []);
});

async function requestOnce(ui, context = false) {
  const { page, host, tap, pending } = ui;
  await page.locator('.wh-dual-choice summary').evaluate(el => el.click());
  const choice = page.getByRole('checkbox', { name: '桥接重启后允许本页重连一次' });
  const history = page.locator('.wh-dual-context input');
  assert.equal(await choice.isChecked(), false);
  assert.ok(!await history.isVisible() && await history.isDisabled());
  await choice.evaluate(n => n.click());
  assert.ok(await history.isVisible() && !await history.isChecked());
  if (context) await history.evaluate(n => n.click());
  assert.ok(await page.locator('.wh-dual-choice .wh-pop-list').evaluate(el => {
    const b = el.getBoundingClientRect();
    return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
  }));
  const recover = context ? 'context' : 'once';
  host.connect = { ok: true, value: { ...pending, dual: true, recover } };
  await tap('一次连接双端');
  assert.equal(await page.locator('.wh-pairing code').innerText(), (context ? '授权对话双端续聊 ' : '授权对话双端重连 ') + code);
  assert.match(await page.locator('.wh-dialog-intro').innerText(), context ?
    /手动重连一次.*加密暂存.*3 对.*模型对话/ : /手动重连一次.*不恢复消息/);
  assert.deepEqual(ui.requests.at(-1), { op: 'dialogConnect', dual: true, recover });
}

async function approveOnce(ui, context = false) {
  await requestOnce(ui, context);
  ui.host.reply = combined(ui);
  await ui.tap('检查授权');
  await ui.page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
}

async function rotate(ui, marker = '5') {
  const { page, tap } = ui;
  await page.evaluate(marker => {
    window.reply.value.bridgeSession = marker.repeat(32);
    window.dispatchEvent(new Event('focus'));
  }, marker);
  await tap('重新连接工作空间');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
}

native('combined recovery: one explicit request on the new bridge, original view and reduced turns only at 320px', async t => {
  const ui = await opened(t);
  const { page, button, host, tap, requests, desktop, errors, calls } = ui;
  await requestOnce(ui);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  host.reply = host.connect;
  await tap('检查授权');
  assert.equal(await page.locator('.wh-pairing code').innerText(), '授权对话双端重连 ' + code);
  host.reply = combined(ui);
  host.reply.value.dialog.messages = [{ role: 'user', text: '不应恢复的旧消息', cards: [] }];
  await tap('检查授权');
  await page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
  const before = requests.length;
  await rotate(ui);
  const redo = button('重连双端对话');
  await redo.waitFor();
  assert.equal(requests.length, before);
  assert.ok(await page.locator('.wh-return-bar').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.doesNotMatch(await page.locator('.wh-body').textContent(), /不应恢复的旧消息/);
  host.connect = host.reply = combined(ui, { remaining: 6 });
  await redo.evaluate(el => { el.click(); el.click(); });
  await page.getByText('双端对话 · 剩余 6 轮', { exact: true }).waitFor();
  assert.match(await page.locator('.wh-paired').innerText(), /已重连双端对话/);
  assert.doesNotMatch(await page.locator('.wh-body').textContent(), /不应恢复的旧消息/);
  assert.deepEqual(requests.slice(before), [{ op: 'dialogConnect', dual: true, recover: 'return' }]);
  assert.equal(host.envelopes.at(-1).view, host.envelopes[0].view);
  assert.notEqual(host.envelopes.at(-1).bridgeSession, host.envelopes[0].bridgeSession);
  assert.equal(host.envelopes.at(-1).bridgeSession, '5'.repeat(32));
  await rotate(ui, '6');
  assert.equal(await redo.count(), 0);
  assert.equal(requests.length, before + 1);
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('combined recovery: reject substituted, extended, nonempty and elevated responses without retrying', async t => {
  const ui = await opened(t);
  const { host, page, tap, requests, pending, errors } = ui;
  const pendingGrant = { ok: true, value: { ...pending, dual: true, recover: 'once' } };
  host.connect = pendingGrant;
  await tap('一次连接双端');
  await page.getByText(/未能核实本次双端申请/).waitFor();
  assert.equal(await page.locator('.wh-pairing code').count(), 0);
  await tap('返回桌面对话');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  await requestOnce(ui);
  host.reply = { ok: true, value: { ...pending, dual: true } };
  await tap('检查授权');
  await page.getByText(/未能核实本次双端申请/).waitFor();
  assert.equal(await page.locator('.wh-pairing code').count(), 0);
  await tap('返回桌面对话');
  const earlier = combined(ui);
  earlier.value.dialog.messages = [{ role: 'assistant', text: '伪造旧回复', cards: [] }];
  const extended = combined(ui);
  extended.value.until++;
  extended.value.dialog.sync.until++;
  let candidate = 5;
  for (const response of [earlier, extended, combined(ui, { remaining: 8 }), combined(ui, { remaining: 0 }),
    combined(ui, tasks), pendingGrant, ui.frame(), { ok: true, value: { state: 'denied' } }]) {
    await page.locator('.wh-desktop-form textarea:enabled').waitFor();
    await approveOnce(ui);
    await rotate(ui, (candidate++).toString(16));
    host.connect = response;
    const before = requests.length;
    await tap('重连双端对话');
    await page.getByText(/未能核实重连/).waitFor();
    assert.doesNotMatch(await page.locator('.wh-body').textContent(), new RegExp('伪造旧回复|' + code));
    assert.equal(await page.locator('.wh-paired, .wh-recover-dialog').count(), 0);
    assert.equal(requests.length, before + 1);
    await tap('返回桌面对话');
  }
  assert.deepEqual(errors, []);
});

native('combined recovery: manual end, owner change and DSH disconnection discard recovery eligibility', async t => {
  const ui = await opened(t);
  const { host, page, tap, errors, requests } = ui;
  await approveOnce(ui);
  host.reply = ui.frame();
  await tap('结束双端对话');
  await page.locator('.wh-dual-off').waitFor();
  await rotate(ui);
  assert.equal(await page.locator('.wh-recover-dialog').count(), 0);
  await approveOnce(ui);
  host.epoch = 'f'.repeat(32);
  await rotate(ui, '6');
  assert.equal(await page.locator('.wh-recover-dialog').count(), 0);
  await approveOnce(ui);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
    window.reply.value.bridgeSession = '7'.repeat(32);
  });
  await tap('重新连接工作空间');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  assert.equal(await page.locator('.wh-recover-dialog').count(), 0);
  assert.ok(!requests.some(r => r.recover === 'return'));
  assert.deepEqual(errors, []);
});

native('combined recovery: clearing, closing, revocation and expiry never preserve a fallback', async t => {
  const ui = await opened(t);
  const { page, tap, host, errors, requests } = ui;
  const menu = async () => page.locator('.wh-chat-menu summary').evaluate(el => el.click());
  const noReturn = async marker => {
    await rotate(ui, marker);
    assert.equal(await page.locator('.wh-recover-dialog').count(), 0);
  };
  await requestOnce(ui);
  host.reply = combined(ui);
  host.reply.value.dialog.messages = [{ role: 'user', text: '核对清空', cards: [] }];
  await tap('检查授权');
  await menu();
  await tap('清空对话');
  assert.match(await page.locator('dialog[open]').innerText(), /放弃.*重连机会/);
  host.reply = combined(ui);
  await tap('确认清空');
  await page.getByText(/当前对话已清空/).waitFor();
  await noReturn('5');
  await approveOnce(ui);
  host.reply = { ok: true, value: { state: 'closed' } };
  await menu();
  await tap('断开对话');
  await page.getByText(/对话已断开/).waitFor();
  await tap('返回桌面对话');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  await approveOnce(ui);
  host.reply = { ok: true, value: { state: 'denied' } };
  await menu();
  await tap('刷新对话');
  await page.getByText(/对话授权已失效/).waitFor();
  await tap('返回桌面对话');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  await approveOnce(ui);
  await page.evaluate(() => { const now = Date.now(); Date.now = () => now + 600000; });
  await noReturn('6');
  assert.ok(!requests.some(r => r.recover === 'return'));
  assert.deepEqual(errors, []);
});

native('combined recovery: hiding before receipt discards the attempt, never rereads an unverified view', async t => {
  const ui = await opened(t);
  const { page, tap, host, errors, requests } = ui;
  await approveOnce(ui);
  await rotate(ui);
  let resolve;
  host.connect = new Promise(done => { resolve = done; });
  await tap('重连双端对话');
  await page.getByText('正在核对对话…').waitFor();
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  resolve(combined(ui));
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  assert.equal(await page.locator('.wh-recover-dialog, .wh-paired, .wh-pairing code').count(), 0);
  assert.equal(requests.filter(r => r.recover === 'return').length, 1);
  assert.equal(requests.at(-1).recover, 'return');
  assert.deepEqual(errors, []);
});

function historyFrame(ui, pairs) {
  const reply = combined(ui, { remaining: 5 });
  for (let i = 1; i <= pairs; i++) {
    reply.value.dialog.messages.push({ role: 'user', text: '旧提问 ' + i, cards: [] },
      { role: 'assistant', text: '旧回答 ' + i + '\n第二行', cards: [] });
  }
  return reply;
}

native('combined recovery: encrypted context needs two choices and a scope-specific pending receipt', async t => {
  const ui = await opened(t);
  const { page, tap, pending, host, requests, errors } = ui;
  const choice = page.locator('.wh-dual-recover input'), history = page.locator('.wh-dual-context input');
  const toggle = el => el.evaluate(n => n.click());
  await toggle(page.locator('.wh-dual-choice summary'));
  await toggle(choice);
  assert.match(await page.locator('.wh-dual-history').innerText(), /加密暂存.*3 对.*模型/);
  await toggle(history);
  await toggle(choice);
  assert.ok(!await history.isVisible() && !await history.isChecked() && await history.isDisabled());
  await toggle(choice);
  assert.equal(await history.isChecked(), false);
  assert.deepEqual(requests, []);
  host.connect = { ok: true, value: { ...pending, dual: true, recover: 'context' } };
  await tap('一次连接双端');
  await page.getByText(/未能核实本次双端申请/).waitFor();
  assert.equal(await page.locator('.wh-pairing code').count(), 0);
  assert.deepEqual(requests, [{ op: 'dialogConnect', dual: true, recover: 'once' }]);
  await tap('返回桌面对话');
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  await requestOnce(ui, true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  host.reply = host.connect;
  await tap('检查授权');
  assert.equal(await page.locator('.wh-pairing code').innerText(), '授权对话双端续聊 ' + code);
  host.reply = { ok: true, value: { ...pending, dual: true, recover: 'once' } };
  await tap('检查授权');
  await page.getByText(/未能核实本次双端申请/).waitFor();
  assert.equal(await page.locator('.wh-pairing code').count(), 0);
  assert.deepEqual(errors, []);
});

native('combined recovery: only manual continuation can display up to three ordinary pairs at 320px', async t => {
  const ui = await opened(t);
  const { page, button, host, requests, desktop, errors, calls } = ui;
  for (const pairs of [3, 0]) {
    await approveOnce(ui, true);
    const original = host.envelopes.at(-1);
    const before = requests.length;
    await rotate(ui, pairs ? '5' : '7');
    assert.match(await page.locator('.wh-return-bar').innerText(), /最多 3 对普通问答.*模型续聊/);
    assert.equal(requests.length, before);
    host.connect = host.reply = historyFrame(ui, pairs);
    await button('重连双端对话').evaluate(n => { n.click(); n.click(); });
    await page.getByText('双端对话 · 剩余 5 轮', { exact: true }).waitFor();
    const reply = page.locator('.wh-paired');
    const text = await reply.innerText();
    assert.match(text, pairs ? /已恢复 3 对普通问答.*后续模型对话/ : /未恢复原消息/);
    if (pairs) assert.match(text, /旧提问 1[\s\S]*旧回答 3/);
    else assert.doesNotMatch(text, /旧提问|旧回答/);
    assert.equal(await page.locator('.wh-share').count(), 0);
    // The log deliberately reaches both viewport edges, across the panel gutters.
    assert.ok(await reply.evaluate(n => ['.wh-dialog-log', '.wh-dock', '.wh-dialog-status'].every(selector => {
      const node = n.querySelector(selector);
      const bounds = node.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && node.scrollWidth <= node.clientWidth;
    })));
    assert.deepEqual(requests.slice(before), [{ op: 'dialogConnect', dual: true, recover: 'continue' }]);
    assert.equal(host.envelopes.at(-1).view, original.view);
    assert.notEqual(host.envelopes.at(-1).bridgeSession, original.bridgeSession);
    await rotate(ui, pairs ? '6' : '8');
    assert.equal(await page.locator('.wh-recover-dialog').count(), 0);
  }
  assert.ok(desktop.every(r => r.op === 'read'));
  assert.doesNotMatch(JSON.stringify(host.envelopes), /旧提问|旧回答/);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('combined recovery: reject shared, oversized, malformed or tool-bearing history, including plain return', async t => {
  const ui = await opened(t);
  const { page, host, tap, errors } = ui;
  const invalid = [
    m => m.pop(),
    m => m.reverse(),
    m => { m[0].text = '旧提问' + 'a'.repeat(478); },
    m => { m[1].text = '旧回答' + 'a'.repeat(738); },
    m => { m[1].text += '\u2028'; },
    m => { m[1].shareId = 'f'.repeat(32); },
    m => { m[1].cards.push({ kind: 'task', title: '委托', detail: '待处理' }); }
  ].map(change => {
    const response = historyFrame(ui, 1);
    change(response.value.dialog.messages);
    return response;
  });
  let marker = 5;
  for (const response of [historyFrame(ui, 1), historyFrame(ui, 4), ...invalid]) {
    const withHistory = marker > 5;
    await approveOnce(ui, withHistory);
    await rotate(ui, (marker++).toString(16));
    host.connect = response;
    await tap('重连双端对话');
    await page.getByText(/未能核实重连/).waitFor();
    assert.equal(ui.requests.at(-1).recover, withHistory ? 'continue' : 'return');
    assert.doesNotMatch(await page.locator('.wh-body').textContent(), /旧提问|旧回答/);
    await tap('返回桌面对话');
    await page.locator('.wh-desktop-form textarea:enabled').waitFor();
    assert.equal(await page.locator('.wh-recover-dialog').count(), 0);
  }
  assert.deepEqual(errors, []);
});

native('sync weather: ordinary grant stays unchanged, owner commands never reach either conversation', async t => {
  const { page, connect, tap, requests, desktop, host, pending, frame, errors } = await opened(t);
  const commands = ['授\u200b权双端对话天气 ０ｂ34c567de89', '授权双端对话 ' + code,
    '授权对话双端 ' + code, '授\u200b权对话 双端 ０ｂ34c567de89',
    '授权对话双端重连 ' + code, '粘贴\n授权对话双端　重\u200b连 ０ｂ34c567de89\n请查看',
    '授权对话双端续聊 ' + code, '请看“授权对话双端续\u200b聊　０ｂ34c567de89”',
    '授权对话双端整段 ' + code, '转发 授权对话双端整\u200b段　０ｂ34c567de89',
    '转发\n“授\u200b权 对话、双\u2060端 ０ｂ34c567de89”\n请处理', '请问，授权对话接回 ' + code + ' 要在哪里用？',
    '授权双端对话联网 ' + code, '授权双端对话天气联\u200b网 ' + code,
    '授权双端对话任务 ' + code, '授\u200b权双端对话任 务 ０ｂ34c567de89',
    '任务概况 · 09:30', '未结束委托 ４ 项，其中排程中\u200b的 一次性提醒 ２ 项',
    '回执\n任务概况 · １０：０５\n未结束委托 4 项，其中排程中的一次性提醒 2 项'];
  for (const command of commands) await paste(page.locator('.wh-desktop-form textarea'), command);
  await connect();
  for (const command of commands) await paste(page.locator('.wh-paired textarea'), command);
  assert.deepEqual(desktop.map(r => r.op), ['read']);
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect']);
  host.reply = frame(pending);
  await tap('申请双端对话');
  assert.equal(await page.locator('.wh-dual code').innerText(), '授权双端对话 ' + code);
  const req = requests.at(-1);
  assert.match(req.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(req, { op: 'dialogSync', revision, turn: req.turn });
  host.reply = frame();
  await tap('放弃双端申请');
  await page.locator('.wh-dual-off').waitFor();
  assert.deepEqual(requests.at(-1), { op: 'dialogSyncOff', revision, turn: requests.at(-1).turn });
  assert.deepEqual(errors, []);
});

async function exerciseGrant(t, scope, suffix, label) {
  const { page, tap, connect, options, select, requests, host, pending, active, frame, calls, errors } = await opened(t);
  await connect();
  const details = page.locator('.wh-dual-off');
  assert.match(await page.locator('.wh-dual-weather-note').innerText(), /QQ 或桌面.*Open-Meteo.*城市名和对应坐标.*不自动定位.*不搜索或读取网页/);
  assert.match(await page.locator('.wh-dual-web-note').innerText(),
    /本轮明确.*公开科技主题.*Bing 或 Hacker News.*关键词.*本次结果中的一页.*不发送聊天历史.*帮我查一下最近的 AI 新闻/);
  assert.match(await details.innerText(), /双端对话，结束或到期失效/);
  assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth));
  await select(scope);
  for (const key of Object.keys(scope)) assert.ok(await page.locator('.wh-dual-' + key + '-note').isVisible());
  assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect']);
  host.reply = frame({ ...pending, ...scope });
  await tap('申请双端对话');
  const token = page.locator('.wh-dual code');
  assert.equal(await token.innerText(), '授权双端对话' + suffix + ' ' + code);
  assert.ok(await page.locator('.wh-dual').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(requests.at(-1), { op: 'dialogSync', revision, turn: requests.at(-1).turn, ...scope });
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  await page.getByRole('button', { name: '重新读取对话' }).waitFor();
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), new RegExp(code));
  await tap('重新读取对话');
  assert.equal(await token.innerText(), '授权双端对话' + suffix + ' ' + code);
  host.reply = frame({ ...active, ...scope });
  await tap('检查双端授权');
  await page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
  assert.match(await page.locator('.wh-dual').innerText(), new RegExp('本次允许' + label));
  assert.equal(await token.count(), 0);
  host.reply = frame();
  await tap('结束双端对话');
  await options();
  assert.deepEqual(requests.filter(r => r.op === 'dialogRead'), [{ op: 'dialogRead' }, { op: 'dialogRead' }]);
  assert.deepEqual(requests.filter(r => 'weather' in r || 'web' in r || 'tasks' in r).map(r => r.op), ['dialogSync']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
}

native('sync weather: optional city grant survives hiding but expires with sync and is never inherited',
  t => exerciseGrant(t, weather, '天气', '查天气'));
native('sync web: search-only grant has a distinct command, survives hiding and is never inherited',
  t => exerciseGrant(t, web, '联网', '公开搜索'));
native('sync web: both permissions require the combined command and reset on ending the conversation',
  t => exerciseGrant(t, { ...web, ...weather }, '天气联网', '查天气和公开搜索'));

native('sync tasks: count access uses a distinct code and survives only a matching explicit recheck',
  t => exerciseGrant(t, tasks, '任务', '任务概况'));

native('sync tasks: network permissions and count access are exclusive, including a mixed form at submission', async t => {
  const { page, connect, select, tap, requests, calls, errors } = await opened(t);
  await connect();
  const counts = page.locator('.wh-dual-tasks input');
  const city = page.locator('.wh-dual-weather input');
  const search = page.locator('.wh-dual-web input');
  const apply = page.locator('.wh-dual-apply');
  const note = page.locator('.wh-dual-tasks-note');
  await select(weather);
  assert.ok(await counts.isDisabled());
  assert.ok(await search.isEnabled());
  await select(web);
  await select(weather);
  assert.ok(await counts.isDisabled());
  await select(web);
  assert.ok(await counts.isEnabled());
  await select(tasks);
  assert.ok(await city.isDisabled() && await search.isDisabled());
  assert.ok(await note.isVisible());
  assert.match(await note.innerText(), /QQ 或桌面.*明确要求分析.*未结束委托数.*排程中的一次性提醒数.*采样时间.*不传任务标题、正文或聊天历史.*不修改.*不进入后续模型上下文/);
  assert.match(await page.locator('.wh-dual-lifetime').innerText(), /单独勾选.*多次提问.*共用 8 轮/);
  await apply.scrollIntoViewIfNeeded();
  assert.ok(await apply.evaluate(node => {
    const rect = node.getBoundingClientRect(), frame = node.closest('details').getBoundingClientRect();
    return rect.top >= Math.max(frame.top, 0) && rect.bottom <= Math.min(frame.bottom, window.innerHeight) + 1 &&
      rect.left >= 0 && rect.right <= window.innerWidth + 1;
  }));
  await search.evaluate(n => { n.checked = true; });
  await tap('申请双端对话');
  assert.ok(await apply.isDisabled());
  assert.match(await page.locator('.wh-dual-hint').innerText(), /不能与天气或公开搜索同时申请/);
  await select(web);
  await select(tasks);
  assert.ok(await city.isEnabled() && await search.isEnabled());
  assert.deepEqual(requests.map(r => r.op), ['dialogConnect']);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('sync tasks: the sample only fills the composer, repeated explicit questions use synced turns without single-use access', async t => {
  const { page, connect, select, tap, requests, host, pending, active, frame, calls, errors } = await opened(t);
  const question = '根据我的任务和提醒数量，帮我安排一下今天的工作节奏？';
  const quick = page.locator('.wh-dual-fill');
  const field = page.locator('.wh-paired textarea');
  const singleUse = page.getByText('问任务概况', { exact: true });
  await connect();
  assert.equal(await singleUse.count(), 1);
  await select(tasks);
  host.reply = frame({ ...pending, ...tasks });
  await tap('申请双端对话');
  await page.locator('.wh-dual code').waitFor();
  assert.equal(await quick.count(), 0);
  assert.equal(await singleUse.count(), 0);
  host.reply = frame({ ...active, ...tasks });
  await tap('检查双端授权');
  await quick.waitFor();
  assert.equal(await singleUse.count(), 0);
  await paste(field, '授权双端对话任务 ' + code);
  await paste(field, '任务概况 · ０９：０５\n未结束委托 4 项，其中排程中的一次性提醒 2 项');
  assert.match(await page.locator('.wh-dialog-code-hint').innerText(), /任务概况回执仅供本人核对/);
  await tap('填入任务概况问题');
  assert.equal(await field.inputValue(), question);
  assert.equal(requests.filter(r => r.op === 'dialogSend').length, 0);
  let prior = revision;
  for (const remaining of [6, 5]) {
    const reply = frame({ ...active, ...tasks, remaining });
    reply.value.dialog.revision = String(remaining).repeat(32);
    reply.value.dialog.messages.push(
      { role: 'user', text: question, cards: [] },
      { role: 'assistant', text: '先留时间核对今天的安排。', cards: [
        { kind: 'task', title: '任务概况 · 10:00', detail: '未结束委托 4 项，其中排程中的一次性提醒 2 项' },
      ] },
    );
    host.reply = reply;
    if (remaining === 5) await field.fill(question);
    await field.evaluate(n => n.form.requestSubmit());
    await page.getByText('双端对话 · 剩余 ' + remaining + ' 轮', { exact: true }).waitFor();
    const request = requests.filter(r => r.op === 'dialogSend').at(-1);
    assert.deepEqual(request, { op: 'dialogSend', text: question, revision: prior, turn: request.turn });
    assert.match(request.turn, /^[0-9a-f]{32}$/);
    prior = reply.value.dialog.revision;
  }
  assert.equal(new Set(requests.filter(r => r.op === 'dialogSend').map(r => r.turn)).size, 2);
  assert.equal(requests.filter(r => r.op === 'dialogSend').length, 2);
  assert.match(await page.locator('.wh-paired').innerText(), /未结束委托 4 项/);
  host.reply = frame();
  await tap('结束双端对话');
  await page.locator('.wh-dual-off').waitFor();
  assert.equal(await singleUse.count(), 1);
  assert.equal(await quick.count(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('sync weather: unsupported host or mismatched scope never discloses a code or silently downgrades', async t => {
  const { page, tap, connect, select, requests, host, pending, frame, options, errors } = await opened(t);
  await connect();
  const both = { ...weather, ...web };
  const cases = [
    [weather, {}], [{}, weather], [weather, { weather: 'city-v2' }], [weather, null],
    [web, {}], [{}, web], [web, { web: 'query-v2' }], [web, null],
    [both, weather], [weather, both], [both, web], [web, both], [web, weather],
    [tasks, {}], [{}, tasks], [tasks, null], [tasks, { tasks: 'counts-v2' }],
    [tasks, weather], [tasks, web], [both, tasks], [tasks, { ...tasks, ...weather }], [tasks, { ...tasks, ...web }],
  ];
  for (const [selected, returned] of cases) {
    await select(selected);
    const reply = returned ? frame({ ...pending, ...returned }) : { ok: false, error: { code: 'bad-request' } };
    const before = requests.length;
    host.reply = reply;
    await tap('申请双端对话');
    const reload = page.getByRole('button', { name: '重新读取对话' });
    await reload.waitFor();
    assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), new RegExp(code));
    assert.equal(requests.length, before + 1);
    const req = requests.at(-1);
    assert.deepEqual(req, { op: 'dialogSync', revision, turn: req.turn, ...selected });
    host.reply = frame({ ...pending, ...(!selected.web && !selected.weather ? web : {}) });
    await tap('重新读取对话');
    await page.getByText(/无法核实本次双端权限，已隐藏授权指令/).waitFor();
    assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), new RegExp(code));
    host.reply = frame();
    await tap('重新读取对话');
    await options();
  }
  assert.equal(requests.filter(r => r.op === 'dialogSync').length, cases.length);
  assert.deepEqual(errors, []);
});

async function pulseMismatch(t, scope, changed) {
  const { page, tap, connect, select, host, requests, pending, active, frame, errors } = await opened(t);
  await connect();
  await select(scope);
  host.reply = frame({ ...pending, ...scope });
  await tap('申请双端对话');
  await page.locator('.wh-dual code').waitFor();
  host.reply = frame({ ...active, ...scope });
  await tap('检查双端授权');
  await page.getByText('双端对话 · 剩余 7 轮', { exact: true }).waitFor();
  host.reply = frame({ ...active, ...changed });
  await page.getByText(/双端更新中断/).waitFor({ timeout: 7000 });
  assert.equal(await page.locator('.wh-dual').count(), 0);
  assert.deepEqual(requests.at(-1), { op: 'dialogPulse' });
  assert.deepEqual(errors, []);
}

native('sync weather: a pulse with missing permission cannot keep the active grant visible',
  t => pulseMismatch(t, weather, {}));
native('sync web: a pulse cannot add a search grant to an active weather grant',
  t => pulseMismatch(t, weather, { ...weather, ...web }));
native('sync web: missing search permission also closes a combined grant with unchanged revision',
  t => pulseMismatch(t, { ...weather, ...web }, weather));
native('sync tasks: a pulse cannot silently drop count access',
  t => pulseMismatch(t, tasks, {}));
native('sync tasks: a pulse cannot mix count access with a search grant',
  t => pulseMismatch(t, tasks, { ...tasks, ...web }));
