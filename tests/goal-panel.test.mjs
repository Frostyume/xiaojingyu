import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openWorkspace } from './whale-browser.mjs';

const start = Date.UTC(2026, 11, 15, 8);
const until = start + 15 * 60000;
const read = { op: 'list', page: 0 };
const approvals = { op: 'approvals' };
const task = { id: 'c_0123456789abcdef', cadence: 'weekly', status: 'active', goal: '复现实验', acceptance: '表格一致',
  actions: ['pause', 'complete', 'cancel'], revision: 'a'.repeat(64), progress: '准备就绪', limit: 6, sent: 1 };
const titles = ['准备数据', '运行实验', '核对表格'];
const steps = (...states) => ({ accepted: states.filter(state => state === 'accepted').length,
  items: states.map((state, i) => ({ title: titles[i] ?? '扩展步骤', state })) });
const list = item => ({ state: 'ready', readOnly: false, until, page: 0, total: 1, items: [item] });
const proposal = { kind: 'weekly', count: 6, goal: task.goal, acceptance: task.acceptance, receipt: 'sent',
  expires: start + 600000, first: '2026-12-18 18:00', deadline: '2026-12-15 08:10:00' };
const plans = row => ({ state: 'ready', readOnly: false, until, approvals: { at: start, rows: [row] } });

// Exercise the real Host and encrypted task channel using an isolated local responder.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-goal-panel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  const id = createIdentity();
  const health = { protocol: 2, pid: 42, instance: randomUUID(), at: start, startedAt: start - 1000,
    workspacePublic: id.publicKey, workspaceTasks: true, workspaceApps: false,
    stateWritable: true, storage: true, delegations: { enabled: true, active: 0, awaiting: 0,
      paused: 0, blocked: 0, completedToday: 0 } };
  fs.writeFileSync(path.join(dir, 'bridge.lock'), '42');
  t.mock.method(Date, 'now', () => health.at);
  let rpc;
  apply({ connection: { rpc: { handle: (_, fn) => { rpc = fn; } } } }, { bridgeRoot: root });
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  function call(request, view = 'a'.repeat(32), peer = owner) {
    fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify(health));
    return rpc('tasks', { view, request }, AbortSignal.timeout(4000), peer);
  }
  let taskPeer;
  async function answer(request, reply) {
    const pending = call(request);
    const file = path.join(dir, requestFile);
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
    const { nonce, body } = id.open(envelope);
    assert.deepEqual(body, request);
    taskPeer ??= envelope.from;
    assert.equal(envelope.from, taskPeer);
    const response = id.seal(envelope.from, { nonce, at: Date.now(), reply });
    fs.writeFileSync(path.join(dir, answerFile), JSON.stringify(response));
    return pending;
  }
  return { call, answer, health, owner, hasRequest: () => fs.existsSync(path.join(dir, requestFile)) };
}

test('goal panel: keeps legacy weekly actions and only permits completion after sequential acceptance', async t => {
  const { answer } = fixture(t);
  const connect = await answer({ op: 'connect' }, list(task));
  assert.deepEqual(connect.value.items, [task]);
  for (const state of ['pending', 'review', 'returned', 'accepted']) {
    const data = steps('accepted', state);
    const reply = await answer(read, list({ ...task, steps: data }));
    const [item] = reply.value.items;
    assert.deepEqual(item.steps, data);
    assert.deepEqual(item.actions, state === 'accepted' ? task.actions : ['pause', 'cancel']);
  }
  const paused = await answer(read, list({ ...task, status: 'paused', steps: steps('accepted', 'accepted') }));
  assert.equal(paused.value.items[0].actions.includes('complete'), false);
  const forbidden = await answer({ op: 'export', page: 0 }, list({ ...task, steps: steps('accepted', 'accepted') }));
  assert.equal(forbidden.error.code, 'unavailable');
});

test('goal panel: invalid step records hide all step fields and block completion', async t => {
  const { answer } = fixture(t);
  await answer({ op: 'connect' }, list(task));
  const valid = steps('accepted', 'review');
  for (const data of [
    null, { invalid: true }, { ...valid, accepted: 2 }, steps('accepted'), steps('pending', 'accepted'),
    steps('review', 'returned'), steps('accepted', 'unexpected'), { ...valid, evidence: 'private-evidence' },
    ...[{ receipt: 'deadcafe' }, { title: '123456' }, { title: 'x'.repeat(41) }, { title: '  ' },
      { feedback: 'private-feedback' }].map(change => ({ ...valid, items: [valid.items[0], { ...valid.items[1], ...change }] })),
  ]) {
    const reply = await answer(read, list({ ...task, steps: data }));
    const [item] = reply.value.items;
    assert.deepEqual(item.steps, { invalid: true });
    assert.equal(item.actions.includes('complete'), false);
    assert.doesNotMatch(JSON.stringify(reply), /private-evidence|private-feedback|deadcafe/);
  }
});

test('goal panel: only a weekly approval can include two to five bounded titles, never receipts', async t => {
  const { answer } = fixture(t);
  await answer({ op: 'connect' }, list(task));
  for (const row of [proposal, { ...proposal, stepTitles: titles }, { ...proposal, stepTitles: ['…', '…'] }]) {
    assert.deepEqual((await answer(approvals, plans(row))).value.approvals.rows, [row]);
  }
  for (const invalid of [
    { kind: 'daily' }, { stepTitles: null }, { stepTitles: ['一'] }, { stepTitles: [...titles, ...titles] },
    { stepTitles: ['一', 'deadcafe'] }, { stepTitles: ['一', '二；三'] }, { stepTitles: ['一', 'x'.repeat(41)] },
    { stepTitles: ['一', { title: '二', evidence: 'private-evidence' }] }, { receiptCode: '123456' },
  ]) {
    const reply = await answer(approvals, plans({ ...proposal, stepTitles: titles, ...invalid }));
    assert.equal(reply.error.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(reply), /deadcafe|private-evidence|123456/);
  }
});

if (process.env.WHALE_TEST_REACT_DIR) test('goal panel: 320px step guidance, guarded completion, approval titles and read-only history', async t => {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const { page, button, visible, calls, errors } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 760 });
  const requests = [];
  let item = { ...task, steps: steps('pending', 'pending', 'pending') }, history = false;
  await page.exposeFunction('runTask', ({ request }) => {
    requests.push(request);
    const ready = value => ({ ok: true, value: { ...value, remainingMs: 30000 } });
    if (request.op === 'disconnect') return ready({ state: 'closed' });
    if (request.op === 'approvals') return ready(plans({ ...proposal, stepTitles: titles }));
    if (request.op === 'activity') return ready({ state: 'ready', until,
      events: ['step_submit', 'step_accept', 'step_return'].map(kind =>
        ({ kind, id: task.id, time: '2026-12-15 08:10', goal: task.goal, due: '', workspace: false })) });
    if (request.op === 'complete') item = { ...item, status: 'done', actions: [] };
    else assert.ok(['connect', 'list'].includes(request.op));
    return ready({ ...list(item), readOnly: history });
  });
  const head = page.locator('.wh-task-line');
  const panel = page.locator('.wh-goal-steps');
  const next = panel.locator('.wh-goal-next');
  const finish = button('确认完成');
  const fits = async () => assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const refresh = async change => {
    item = { ...task, ...change };
    await button('刷新委托').click();
    await visible('我的委托（1）');
  };
  await button('任务中心').click();
  assert.equal(await panel.count(), 0);
  await button('连接我的委托').click();
  await visible('步骤已验收 0/3');
  assert.equal(await panel.count(), 0);
  await head.press('Enter');
  assert.match(await next.innerText(), /提交第1步/);
  assert.equal(await panel.locator('code').innerText(), '提交步骤 ' + task.id + ' 第1步 证据');
  assert.match(await page.locator('.wh-detail').innerText(), /准备就绪/);
  assert.equal(await finish.count(), 0);
  assert.deepEqual(requests, [{ op: 'connect' }]);
  await fits();
  const reviewing = steps('accepted', 'review', 'pending');
  reviewing.items[1].title = 'x'.repeat(40);
  await refresh({ steps: reviewing });
  await visible('步骤已验收 1/3');
  assert.equal(await panel.locator('li[aria-current=step]').getAttribute('data-state'), 'review');
  assert.deepEqual(await panel.locator('li span:last-child').allTextContents(), ['已验收', '待验收', '未开始']);
  assert.deepEqual(await panel.locator('code').allTextContents(), ['查询委托 ' + task.id,
    '验收步骤 ' + task.id + ' 第2步 回执', '退回步骤 ' + task.id + ' 第2步 回执 意见']);
  assert.equal(await panel.locator('input,button,textarea,a,form').count(), 0);
  assert.equal(await finish.count(), 0);
  await fits();
  await refresh({ steps: steps('accepted', 'returned', 'pending') });
  assert.match(await next.innerText(), /重新提交第2步/);
  assert.equal(await finish.count(), 0);
  for (const data of [{ invalid: true }, null, steps('pending', 'accepted'), { ...reviewing, note: 'private-evidence' }]) {
    await refresh({ steps: data });
    assert.match(await next.innerText(), /步骤记录待核对/);
    assert.doesNotMatch(await panel.innerText(), /private-evidence|运行实验/);
    assert.equal(await panel.locator('li,code').count(), 0);
    assert.equal(await finish.count(), 0);
  }
  await refresh({});
  assert.equal(await panel.count(), 0);
  assert.equal(await finish.count(), 1);
  const accepted = steps('accepted', 'accepted', 'accepted');
  await refresh({ steps: accepted, status: 'paused' });
  assert.equal(await finish.count(), 0);
  await refresh({ steps: accepted });
  assert.match(await next.innerText(), /全部步骤已验收.*本人确认完成/);
  assert.equal(requests.some(req => req.op === 'complete'), false);
  await finish.click();
  assert.equal(requests.some(req => req.op === 'complete'), false);
  await button('标记为完成').click();
  await visible('我的委托（1）');
  assert.deepEqual(requests.at(-1), { op: 'complete', id: task.id, revision: task.revision, page: 0 });
  assert.equal(await finish.count(), 0);
  await button('待确认委托').click();
  await visible('待确认委托（1）');
  assert.deepEqual(await page.locator('.wh-approval-steps li').allTextContents(), titles);
  assert.equal(await page.locator('.wh-approvals code,.wh-approvals button').count(), 0);
  await fits();
  await button('活动记录').click();
  await button('读取委托动态').click();
  await visible('提交步骤');
  assert.deepEqual(await page.locator('.wh-events .wh-subject strong').allTextContents(), ['提交步骤', '验收步骤', '退回步骤']);
  await button('断开授权').click();
  await visible('已断开任务台，提醒仍按原计划执行。');
  history = true;
  item = { ...task, steps: reviewing };
  await button('任务中心').click();
  await button('连接我的委托').click();
  await head.click();
  await visible('当前仅可查看步骤记录。');
  assert.equal(await page.locator('.wh-detail button,.wh-detail code').count(), 0);
  assert.equal(await button('待确认委托').count(), 0);
  assert.deepEqual(requests.map(r => r.op), ['connect', ...Array(9).fill('list'), 'complete', 'approvals',
    'activity', 'disconnect', 'connect']);
  await page.evaluate(() => window.dispose());
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
