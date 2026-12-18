import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const KEY = 'group:111';

function theatreRoute({ proposals, decide, memory } = {}) {
  return (method, path, body) => {
    if (path === '/api/simulation/states') return { status: 200, json: { ok: true, conversations: [{ key: KEY, wakeConfig: { mode: 'active' } }] } };
    if (path === '/api/simulation/config') return { status: 200, json: { ok: true, config: {} } };
    if (path === '/api/simulation/activity') return { status: 200, json: { ok: true, paused: false } };
    if (path.startsWith('/api/simulation/memory?')) {
      return { status: 200, json: { ok: true, raw: memory ?? {
        activeTopics: [{ text: '周末去海边', pendingQuestion: '' }],
        pendingThoughts: [{ text: '想问问她的新猫', motivation: '好奇' }],
        memberImpressions: { 小明: { traits: ['爱笑', '熬夜'], interactionCount: 3 } },
      } } };
    }
    if (path === '/api/cognition/proposals' && method === 'GET') return { status: 200, json: proposals ?? { ok: true, enabled: true, proposals: [], counts: {} } };
    if (path === '/api/cognition/proposals/decide') return { status: 200, json: decide?.(body) ?? { ok: true, enabled: true, proposals: [], counts: {} } };
    return undefined;
  };
}

const twoProposals = () => ({
  ok: true, enabled: true, counts: { pending: 2, audited: 4, approved: 3, rejected: 1 },
  proposals: [
    { id: 'p-1', targetKind: 'episode', targetId: 'e-1', evidence: '重复且无信息量', createdAt: Date.UTC(2026, 11, 1, 8, 0) },
    { id: 'p-2', targetKind: 'episode', targetId: 'e-2', reason: '过期闲聊', createdAt: 0 },
  ],
});

test('theatre: sleep-consolidation proposals load, approve needs a confirm and reject keeps the data', async t => {
  let current = twoProposals();
  const ui = await openCenter(t, { route: theatreRoute({
    proposals: current,
    decide: body => {
      current = { ...current, proposals: current.proposals.filter(row => row.id !== body.id), counts: { ...current.counts, pending: 1 } };
      return { ...current, ok: true, decision: body.decision, deleted: body.decision === 'approve' ? 2 : 0 };
    },
  }) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  const panel = page.locator('.wh-panel', { hasText: '睡眠巩固 · 待审删除提案' });
  assert.match(await panel.innerText(), /（未加载）/);
  assert.ok(!ui.calls.some(c => c.path.startsWith('/api/cognition')), 'must not load before the button is pressed');
  await panel.getByRole('button', { name: '刷新提案' }).click();
  await panel.locator('tbody tr').first().waitFor();
  const text = await panel.innerText();
  assert.match(text, /待审 2 条 · 累计已审 4 条（批准 3／拒绝 1）/);
  for (const expected of ['episode e-1', '重复且无信息量', 'p-1', '过期闲聊', '未知时间']) assert.ok(text.includes(expected), expected);
  // approve: first click only asks, nothing is sent until the explicit confirmation
  const first = panel.locator('tbody tr').first();
  await first.getByRole('button', { name: '批准删除' }).click();
  assert.match(await first.innerText(), /批准后会真的删除这一段经历，不可恢复/);
  assert.ok(!ui.calls.some(c => c.path.endsWith('/decide')));
  await first.getByRole('button', { name: '取消' }).click();
  assert.ok(!ui.calls.some(c => c.path.endsWith('/decide')));
  await first.getByRole('button', { name: '批准删除' }).click();
  await first.getByRole('button', { name: '确认执行' }).click();
  const approved = await ui.waitForCall(c => c.path === '/api/cognition/proposals/decide');
  assert.deepEqual(approved, { method: 'POST', path: '/api/cognition/proposals/decide', body: { id: 'p-1', decision: 'approve' } });
  await page.waitForFunction(() => /已批准并删除 2 段经历/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.equal(await panel.locator('tbody tr').count(), 1);
  // reject goes straight to the confirmation too and says the data stays
  const only = panel.locator('tbody tr').first();
  await only.getByRole('button', { name: '拒绝' }).click();
  await only.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path.endsWith('/decide') && c.body.id === 'p-2');
  await page.waitForFunction(() => /已拒绝（数据原样保留）/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.deepEqual(ui.errors, []);
});

test('theatre: sleep-consolidation shows the disabled and failure states', async t => {
  const ui = await openCenter(t, { route: theatreRoute({ proposals: { ok: true, enabled: false } }) });
  if (!ui) return t.skip(SKIP);
  await ui.view('群聊剧场');
  const panel = ui.page.locator('.wh-panel', { hasText: '睡眠巩固 · 待审删除提案' });
  await panel.getByRole('button', { name: '刷新提案' }).click();
  await panel.getByText('睡眠期巩固未开启').waitFor();
  assert.deepEqual(ui.errors, []);
});

test('theatre: light memory entries can be edited and deleted one by one', async t => {
  const ui = await openCenter(t, { route: theatreRoute() });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  const panel = page.locator('.wh-panel', { hasText: '轻量记忆' }).last();
  await panel.getByRole('button', { name: '读取记忆' }).click();
  await panel.getByText('周末去海边').first().waitFor();
  assert.ok(ui.calls.some(c => c.path === '/api/simulation/memory?key=' + encodeURIComponent(KEY)));

  // topic: edit
  const topic = panel.locator('tr', { hasText: '周末去海边' });
  await topic.getByRole('button', { name: '编辑' }).click();
  await topic.locator('input').fill('周末去爬山');
  await topic.getByRole('button', { name: '保存' }).click();
  assert.deepEqual(await ui.waitForCall(c => c.path === '/api/simulation/memory-update' && c.body.category === 'activeTopic'), {
    method: 'POST', path: '/api/simulation/memory-update',
    body: { key: KEY, category: 'activeTopic', oldContent: '周末去海边', target: '', newContent: '周末去爬山', newExtra: {} },
  });
  // member impression: traits edit carries the member as target and no oldContent
  const member = panel.locator('tr', { hasText: '小明' });
  await member.getByRole('button', { name: '编辑' }).click();
  assert.equal(await member.locator('input').inputValue(), '爱笑, 熬夜');
  await member.locator('input').fill('爱笑, 早睡');
  await member.getByRole('button', { name: '保存' }).click();
  assert.deepEqual((await ui.waitForCall(c => c.path === '/api/simulation/memory-update' && c.body.category === 'memberImpression')).body, {
    key: KEY, category: 'memberImpression', oldContent: '', target: '小明', newContent: '爱笑, 早睡', newExtra: {},
  });
  // cancel sends nothing
  const before = ui.calls.length;
  const thought = panel.locator('tr', { hasText: '想问问她的新猫' });
  await thought.getByRole('button', { name: '编辑' }).click();
  await thought.getByRole('button', { name: '取消' }).click();
  assert.equal(ui.calls.length, before);
  // delete is confirmed first, then sent with content or target
  await thought.getByRole('button', { name: '删除' }).click();
  assert.ok(!ui.calls.some(c => c.path === '/api/simulation/memory-remove'));
  await thought.getByRole('button', { name: '确认执行' }).click();
  assert.deepEqual((await ui.waitForCall(c => c.path === '/api/simulation/memory-remove')).body,
    { key: KEY, category: 'pendingThought', content: '想问问她的新猫', target: '' });
  await member.getByRole('button', { name: '删除' }).click();
  await member.getByRole('button', { name: '确认执行' }).click();
  assert.deepEqual((await ui.waitForCall(c => c.path === '/api/simulation/memory-remove' && c.body.category === 'memberImpression')).body,
    { key: KEY, category: 'memberImpression', content: '', target: '小明' });
  // the list is re-read after every change
  await page.waitForFunction(() => true);
  assert.ok(ui.calls.filter(c => c.path.startsWith('/api/simulation/memory?')).length >= 4);
  assert.deepEqual(ui.errors, []);
});

const checkNote = async (t, reply) => {
  const ui = await openCenter(t, { route: (method, path) => path === '/api/inner-life/qzone-comments/check' ? reply : undefined });
  if (!ui) return null;
  await ui.view('群聊洞察');
  await ui.page.getByRole('button', { name: '检查评论' }).click();
  const call = await ui.waitForCall(c => c.path === '/api/inner-life/qzone-comments/check');
  assert.deepEqual(call, { method: 'POST', path: '/api/inner-life/qzone-comments/check', body: {} });
  assert.deepEqual(ui.errors, []);
  return ui;
};
const settled = async (ui, pattern) => {
  await ui.page.waitForFunction(source => new RegExp(source).test(document.querySelector('.wh-center .wh-live-status').textContent),
    pattern.source);
};

test('insights: qzone comment check maps every result status to the old wording', async t => {
  let ui = await checkNote(t, { status: 200, json: { ok: true, result: { status: 'checked', detected: 3, replies: 1 } } });
  if (!ui) return t.skip(SKIP);
  await settled(ui, /检查完成，新增 3 条，回复 1 条。/);
  const soft = {
    'pending-approval': /有一条空间回复待审批，请在主人私聊发送「查看回复」。/, paused: /空间回复已暂停。/,
    quiet: /静默时段，已跳过。/, 'daily-limit': /已达到今日回复上限。/, dryRun: /演练模式，未发布。/,
    disabled: /空间回复已关闭。/, 'policy-changed': /审核设置已改变，未自动发送。/,
  };
  for (const [status, pattern] of Object.entries(soft)) {
    ui = await checkNote(t, { status: 200, json: { ok: true, result: { status } } });
    await settled(ui, pattern);
  }
  ui = await checkNote(t, { status: 409, json: { ok: false, error: '空间评论正在检查或处理，请稍后再试。', result: { status: 'busy' } } });
  await settled(ui, /正在检查或处理空间回复。/);
  ui = await checkNote(t, { status: 502, json: { ok: false, error: '无法获取空间评论列表。' } });
  await settled(ui, /无法获取空间评论列表。/);
  ui = await checkNote(t, { status: 200, json: { ok: true, result: { status: 'mystery' } } });
  await settled(ui, /本次检查未完成，请核对状态。/);
});
