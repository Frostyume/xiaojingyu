import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const wanted = 'c_' + 'd'.repeat(16);
const other = 'c_' + 'e'.repeat(16);
const ok = value => ({ ok: true, value });
const daily = { id: wanted, goal: '收拾书架', status: 'active', cadence: 'daily', sent: 0, limit: 3,
  actions: ['pause', 'reschedule', 'cancel'], revision: 'b'.repeat(64), next: '2032-07-15 09:00', resumeAt: '' };
const neighbour = { ...daily, id: other, progress: '另一条的私人进展' };
const list = (extra = {}) => ok({ state: 'ready', until: 2123456789999, remainingMs: 29800, readOnly: false,
  page: 0, items: [neighbour, daily], total: 2, ...extra });

async function flow(t, { query = false, linked = false } = {}) {
  const ui = await openWorkspace(t, client, undefined, linked);
  const { page, button } = ui;
  const requests = [];
  const host = { respond: () => list() };
  const row = { id: '2'.repeat(32), goal: '每日计划原文', first: '2032-07-15 09:00', count: 3,
    expiresAt: Date.now() + 120000 };
  const proposal = { state: 'ready', until: Date.now() + 60000, remainingMs: 30000, proposal: { rows: [row] } };
  await page.exposeFunction('runTask', body => {
    requests.push(body);
    const q = body.request;
    if (q.op === 'proposalConnect') return ok(proposal);
    if (q.op === 'proposalDecide') return ok({ state: 'decided', id: q.id, accept: q.accept, taskId: q.accept ? wanted : null });
    if (q.op === 'connect') return ok({ state: 'pending', code: '012345abcdef',
      until: Date.now() + 120000, remainingMs: 119000, readOnly: false });
    return host.respond(q);
  });
  if (linked) await page.setViewportSize({ width: 1180, height: 850 });
  if (query) {
    const field = page.locator('.wh-desktop-form textarea');
    await field.fill('帮我核对一下每日计划。');
    await field.press('Enter');
  } else await button('每日审批').click();
  await button('申请单次审批').click();
  await button('核对计划').click();
  await button('批准这项计划').click();
  await button('确认批准').click();
  await button('查看新委托').waitFor();
  const ops = () => requests.map(entry => entry.request.op);
  assert.deepEqual(ops(), ['proposalConnect', 'proposalDecide']);
  const tasks = page.getByRole('region', { name: '管理我的委托' });
  const start = async () => {
    await button('查看新委托').click();
    await button('申请任务授权').waitFor();
    assert.equal(requests.length, 2);
    assert.doesNotMatch(await tasks.innerText(), /每日计划原文|收拾书架|c_[a-f0-9]{16}/);
    await button('申请任务授权').click();
    await button('我已授权，查看新委托').waitFor();
    assert.notEqual(requests[2].view, requests[0].view);
  };
  const locate = () => button('我已授权，查看新委托').click();
  return { ...ui, host, requests, ops, tasks, start, locate };
}

native('approval: typed request, independent task grant, second same-title row, explicit pause and scope exit', async t => {
  const { page, button, tasks, host, start, locate, requests, ops, errors } = await flow(t, { query: true });
  await page.setViewportSize({ width: 320, height: 750 });
  await start();
  await button('放弃申请').evaluate(node => { window.cancelOld = () => node.onclick(); });
  await locate();
  await button('暂停').waitFor();
  assert.deepEqual(requests[3].request, { op: 'locate', id: wanted });
  assert.equal(requests[3].view, requests[2].view);
  assert.equal(await tasks.locator('.wh-task-line').count(), 1);
  assert.equal(await tasks.locator('.wh-selected').getAttribute('data-task'), wanted);
  assert.ok(await tasks.evaluate(node => node.clientWidth >= node.scrollWidth));
  assert.doesNotMatch(await tasks.innerText(), /另一条|每日计划原文/);
  await page.evaluate(() => window.cancelOld());
  await button('暂停').click();
  assert.equal(ops().length, 4);
  host.respond = () => list({ result: 'saved', items: [neighbour, { ...daily, status: 'paused', actions: ['resume'] }] });
  await button('确认暂停').click();
  await button('恢复').waitFor();
  assert.deepEqual(requests[4].request, { op: 'pause', revision: daily.revision, id: wanted, page: 0 });
  assert.doesNotMatch(await tasks.innerText(), /另一条/);
  host.respond = () => list();
  await button('查看全部委托').click();
  await button('刷新委托').waitFor();
  assert.equal(await tasks.locator('.wh-task-line').count(), 2);
  assert.deepEqual(ops(), ['proposalConnect', 'proposalDecide', 'connect', 'locate', 'pause', 'list']);
  assert.deepEqual(errors, []);
});

native('approval: missing target, manual refresh and revocation never render a neighbour or broaden access', async t => {
  const { button, tasks, host, start, locate, ops, errors } = await flow(t);
  await start();
  host.respond = () => list({ items: [neighbour], result: 'missing' });
  await locate();
  await tasks.getByText(/未找到这项委托/).waitFor();
  assert.doesNotMatch(await tasks.innerText(), /另一条|收拾书架/);
  host.respond = () => list({ readOnly: true });
  await button('重新核对新委托').click();
  await button('申请任务授权').waitFor();
  assert.doesNotMatch(await tasks.innerText(), /另一条|收拾书架/);
  assert.deepEqual(ops().slice(2), ['connect', 'locate', 'locate']);
  assert.deepEqual(errors, []);
});

native('approval: duplicate target IDs cannot unlock a confirmation or disclose task content', async t => {
  const { button, tasks, start, host, locate, errors } = await flow(t);
  await start();
  host.respond = () => list({ items: [daily, daily] });
  await locate();
  await button('重新核对新委托').waitFor();
  assert.doesNotMatch(await tasks.innerText(), /收拾书架|另一条|暂停|改期/);
  assert.deepEqual(errors, []);
});

native('approval: hiding while locating drops the destination, delayed response and stale controls', async t => {
  const { page, button, start, host, locate, requests, errors } = await flow(t);
  await start();
  let release, mark;
  const pending = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { mark = resolve; });
  host.respond = () => { mark(); return pending; };
  await locate();
  await entered;
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  release(list());
  await button('重新读取委托').waitFor();
  assert.doesNotMatch(await page.locator('.wh-workspace').innerText(), /刚批准|书架|每日计划原文|另一条|c_[0-9a-f]{16}/);
  assert.equal(requests.length, 4);
  assert.deepEqual(errors, []);
});

native('approval: read-only target offers no mutations, no full-list read until requested', async t => {
  const { tasks, host, start, locate, ops, errors } = await flow(t);
  await start();
  host.respond = () => list({ readOnly: true });
  await locate();
  await tasks.locator('.wh-selected').waitFor();
  assert.match(await tasks.innerText(), /当前授权仅可查看/);
  assert.doesNotMatch(await tasks.innerText(), /另一条|暂停|改期|取消委托/);
  assert.deepEqual(ops().slice(2), ['connect', 'locate']);
  assert.deepEqual(errors, []);
});

async function trackFlow(t, swapped = false) {
  const ui = await openWorkspace(t, client);
  const { page, button } = ui;
  await page.setViewportSize({ width: 320, height: 740 });
  const session = 'a'.repeat(32), id = '2'.repeat(32), code = '012345abcdef';
  const plan = { goal: '整理项目手册', acceptance: '示例和说明一致', steps: ['梳理目录', '核对示例', '校对全文'],
    weekday: 4, time: '19:35', count: 4 };
  const first = '2032-07-15 19:35'; // Thursday on the bridge, independent of the browser clock.
  const tracked = { ...daily, cadence: 'weekly', goal: plan.goal, acceptance: plan.acceptance,
    limit: plan.count, next: first, steps: { accepted: 0, items: plan.steps.map(title => ({ title, state: 'pending' })) } };
  const requests = [], desktop = [];
  const editor = page.locator('.wh-desktop-form textarea');
  await editor.waitFor();
  await page.exposeFunction('runDesktop', q => {
    desktop.push(q.op);
    return ok({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await page.exposeFunction('runTask', body => {
    requests.push(body);
    const q = body.request;
    if (q.op === 'trackConnect') return ok({ state: 'pending', code, until: Date.now() + 120000, remainingMs: 119000 });
    if (q.op === 'trackRead') return ok({ state: 'ready', id, first, until: Date.now() + 120000, remainingMs: 119000,
      plan: swapped ? { ...plan, steps: [plan.steps[0], '擅自替换的计划内容', plan.steps[2]] } : plan });
    if (q.op === 'trackDecide') return ok({ state: 'decided', id, accept: q.accept, taskId: q.accept ? wanted : '' });
    if (q.op === 'connect') return ok({ state: 'pending', code: 'abcdef012345',
      until: Date.now() + 120000, remainingMs: 119000, readOnly: false });
    if (q.op === 'locate') return list({ items: [{ ...neighbour, goal: plan.goal }, tracked] });
    return { ok: false, error: { code: 'denied' } };
  });
  await page.evaluate(bridgeSession => { Object.assign(window.reply.value, { bridgeSession, taskReady: true }); }, session);
  await button('刷新').click();
  await editor.fill(swapped ? '帮我持续跟进这个项目' : '帮我持续跟进这个项目：' + plan.goal);
  await editor.press('Enter');
  const panel = page.locator('.wh-track-session');
  if (swapped) await panel.locator('.wh-track-goal').fill(plan.goal);
  else assert.equal(await panel.locator('.wh-track-goal').inputValue(), plan.goal);
  await panel.locator('.wh-track-acceptance').fill(plan.acceptance);
  await button('添加步骤').click();
  const steps = panel.locator('input.wh-track-step');
  for (const [index, text] of plan.steps.entries()) await steps.nth(index).fill(text);
  await panel.locator('.wh-track-day').selectOption(String(plan.weekday));
  await panel.locator('.wh-track-time').fill(plan.time);
  await panel.locator('.wh-track-count').selectOption(String(plan.count));
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.deepEqual(requests, []);
  assert.equal(desktop.includes('send'), false);
  await button('申请项目跟进').click();
  await button('检查跟进授权').waitFor();
  assert.equal(await panel.locator('code').innerText(), '授权项目跟进 ' + code);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].bridgeSession, session);
  assert.deepEqual(requests[0].request, { op: 'trackConnect', plan });
  assert.equal(await button('确认创建委托').count(), 0);
  await button('检查跟进授权').click();
  return { ...ui, desktop, panel, requests, ops: () => requests.map(body => body.request.op), session, id, plan, first, code };
}

native('approval: track rejects a substituted step between the application and the independent QQ grant', async t => {
  const { page, button, requests, ops, errors, code } = await trackFlow(t, true);
  await button('查看已有委托').waitFor();
  assert.equal(await button('确认创建委托').count(), 0);
  assert.equal(await button('管理新委托').count(), 0);
  const screen = await page.locator('.wh-workspace').textContent();
  assert.doesNotMatch(screen, /擅自替换的计划内容/);
  assert.equal(screen.includes(code), false);
  assert.deepEqual(ops(), ['trackConnect', 'trackRead']);
  assert.deepEqual(requests[1], { view: requests[0].view, bridgeSession: requests[0].bridgeSession, request: { op: 'trackRead' } });
  assert.deepEqual(errors, []);
});

native('approval: track confirms once and opens only the new weekly task via a separate management grant', async t => {
  const { page, button, panel, desktop, requests, ops, errors, session, id, plan, first } = await trackFlow(t);
  const confirm = button('确认创建委托');
  await confirm.waitFor();
  const summary = await panel.locator('.wh-track-summary').innerText();
  for (const part of [plan.goal, plan.acceptance, ...plan.steps, first]) assert.ok(summary.includes(part));
  assert.deepEqual(ops(), ['trackConnect', 'trackRead']);
  // Hold the original button across both clicks, even if the first replaces the panel immediately.
  await confirm.evaluate(node => { node.click(); node.click(); });
  await button('管理新委托').waitFor();
  assert.deepEqual(ops(), ['trackConnect', 'trackRead', 'trackDecide']);
  const decision = requests[2];
  assert.match(decision.request.turn, /^[0-9a-f]{32}$/);
  assert.deepEqual(decision, { view: requests[0].view, bridgeSession: session,
    request: { op: 'trackDecide', id, accept: true, turn: decision.request.turn } });
  assert.ok((await panel.innerText()).includes(wanted));
  await button('管理新委托').click();
  await button('申请任务授权').waitFor();
  assert.equal(requests.length, 3);
  await button('申请任务授权').click();
  await button('我已授权，查看新委托').click();
  const tasks = page.getByRole('region', { name: '管理我的委托' });
  await tasks.locator('.wh-selected').waitFor();
  assert.equal(await page.locator('.wh-body').getAttribute('data-page'), 'chat');
  assert.deepEqual(ops(), ['trackConnect', 'trackRead', 'trackDecide', 'connect', 'locate']);
  assert.notEqual(requests[3].view, requests[0].view);
  assert.deepEqual(requests[4], { view: requests[3].view, bridgeSession: session, request: { op: 'locate', id: wanted } });
  assert.equal(await tasks.locator('.wh-task-line').count(), 1);
  for (const step of plan.steps) assert.ok((await tasks.locator('.wh-goal-steps').innerText()).includes(step));
  assert.equal(await tasks.locator('.wh-selected').getAttribute('data-task'), wanted);
  assert.doesNotMatch(await tasks.innerText(), /另一条的私人进展/);
  assert.ok(!(await tasks.innerText()).includes(other));
  await button('收起跟进').click();
  const editor = page.locator('.wh-desktop-form textarea');
  await editor.fill('查看项目进度 ' + wanted);
  await editor.press('Enter');
  await button('刷新项目进度').waitFor();
  assert.deepEqual(requests.at(-1).request, { op: 'locate', id: wanted });
  assert.equal(ops().filter(op => op === 'locate').length, 2);
  assert.equal(ops().filter(op => op === 'trackDecide').length, 1);
  assert.equal(desktop.includes('send'), false);
  assert.equal(await tasks.locator('.wh-selected').getAttribute('data-task'), wanted);
  assert.ok(!(await tasks.innerText()).includes(other));
  assert.deepEqual(errors, []);
});
