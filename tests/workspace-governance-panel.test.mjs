// 治理面板：whale-workspace 信任治理与主权工具面板离线 UI 验收。
// 使用 center-ui-harness（最小 React 替身 + 离线宿主 RPC 路由），不触碰真实桥接、令牌或网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';
import { exportWhaleBundle, inspectWhaleBundleHeader } from '../runtime/kernel/memory-sovereignty.js';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

const FEISHU_STATUS = {
  ok: true, id: 'feishu', enabled: false, dryRun: true, outboundArmed: false, allowRealEndpoint: false,
  configured: false, allowChatsCount: 0, allowUsersCount: 0, dailyUsed: 0, dailyLimit: 30, baseUrlKind: 'official',
};
const LOCK_STATUS = { held: true, ownerTag: 'whale-bridge', pid: 4242 };
const PROVIDERS = [
  { id: 'ollama', kind: 'ollama', local: true, defaultModel: 'qwen2.5:7b', configured: true, baseUrlKind: 'local' },
  { id: 'cloud-a', kind: 'openai-compat', local: false, defaultModel: 'mock-model', configured: false, baseUrlKind: 'remote' },
];

function makeBoard() {
  return {
    ok: true,
    storage: { ready: true, schemaVersion: 5, dbPath: 'state/qq.db' },
    outbox: { enabled: true, pending: 0, uncertain: 0, dead: 0, oldestPendingAgeMs: 0 },
    jobs: { enabled: true, pending: 0, dead: 0 },
    inbox: { unprocessed: 0, buffered: 0, uncertain: 0, expired: 0, rejected: 0, dropped: 0, total: 0 },
    prompts: {}, budget: {}, recentOutbox: [], recentJobs: [],
  };
}

function makeReceipt(day) {
  return {
    ok: true,
    dayKey: day || '2026-12-21',
    emergencyStop: false,
    totalActions: 2,
    byLevel: { L0: 1, L1: 0, L2: 1, L3: 0 },
    byDecision: { allow: 1, confirm: 1 },
    totalTokens: 30,
    totalCostCny: 0.300001,
    entries: [
      { id: 1, at: Date.UTC(2026, 11, 21, 1, 2, 3), dayKey: '2026-12-21', level: 'L0', actionType: 'skill.query_agenda', decision: 'allow', targetSummary: '读取今日日程摘要', confirmedBy: '', tokenCount: 10, costCny: 0.1, status: 'recorded', detail: {} },
      { id: 2, at: Date.UTC(2026, 11, 21, 2, 3, 4), dayKey: '2026-12-21', level: 'L2', actionType: 'skill.propose_commitment', decision: 'confirm', targetSummary: '写入日程提案摘要', confirmedBy: 'owner', tokenCount: 20, costCny: 0.200001, status: 'recorded', detail: {} },
    ],
  };
}

function govPanelOf(page) {
  return page.locator('.wh-panel', { hasText: '信任治理与主权工具' });
}

test('governance panel: 可靠性与配置 渲染 治理面板（状态/飞书三重锁/本地提供方/实例锁）且保持 13 视图', async t => {
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/governance/status') {
        return { status: 200, json: { ok: true, feishu: FEISHU_STATUS, providers: PROVIDERS, emergencyStop: false, instanceLock: LOCK_STATUS } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');
  const panel = govPanelOf(page);
  await panel.waitFor({ state: 'visible' });
  const text = await panel.innerText();
  for (const expected of [
    '信任治理与主权工具',
    '正常运行',
    '未开启（正常）',
    '飞书渠道（三重防误发锁）',
    '默认关闭 · 演练模式 · 未武装 · 锁定离线 · 未配置凭据',
    'ollama（本地 · 已配置）',
    'cloud-a（云端 · 未配置）',
    '已持有 · whale-bridge',
    '开启紧急急停',
  ]) {
    assert.ok(text.includes(expected), '治理面板缺少文案: ' + expected);
  }
  assert.match(text, /PID 4,?242/, '单实例锁应展示 PID');
  assert.equal(await page.locator('.wh-center > .wh-chips > button').count(), 13, '13 个视图保持不变');
  await ui.waitForCall(c => c.path === '/api/governance/status');
  assert.deepEqual(ui.errors, []);
});

test('governance panel: 急停切换需二次确认，确认后刷新为「急停已开启」并变为解除按钮', async t => {
  let stopped = false;
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/governance/status') {
        return { status: 200, json: { ok: true, feishu: FEISHU_STATUS, providers: PROVIDERS, emergencyStop: stopped, instanceLock: LOCK_STATUS } };
      }
      if (path === '/api/governance/audit/emergency-stop' && method === 'POST') {
        stopped = body?.active === true;
        return { status: 200, json: { ok: true, emergencyStop: stopped } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');
  const panel = govPanelOf(page);
  const stopCalls = () => ui.calls.filter(c => c.path === '/api/governance/audit/emergency-stop');
  await panel.getByRole('button', { name: '开启紧急急停' }).waitFor({ state: 'visible' });

  // 第一次点击：只展示确认文案，不发 POST
  await panel.getByRole('button', { name: '开启紧急急停' }).click();
  const confirm = panel.locator('.wh-confirm', { hasText: '确定开启紧急急停？开启后将立即阻断自主外发与外部写动作，仅保留只读查验与急停控制。' });
  await confirm.waitFor({ state: 'visible' });
  assert.equal(stopCalls().length, 0, '首次点击不得发 POST');
  // 取消：不发 POST
  await confirm.getByRole('button', { name: '取消' }).click();
  assert.equal(stopCalls().length, 0, '取消不得发 POST');
  await panel.getByRole('button', { name: '开启紧急急停' }).waitFor({ state: 'visible' });

  // 再次点击并确认执行
  await panel.getByRole('button', { name: '开启紧急急停' }).click();
  await panel.getByRole('button', { name: '确认执行' }).click();
  const call = await ui.waitForCall(c => c.path === '/api/governance/audit/emergency-stop' && c.method === 'POST');
  assert.deepEqual(call.body, { active: true });

  // 刷新后：面板标签「急停已开启」+ 行状态更新 + 按钮变为「解除紧急急停」
  await page.waitForFunction(() => {
    const el = Array.from(document.querySelectorAll('.wh-center .wh-panel'))
      .find(node => (node.textContent || '').includes('信任治理与主权工具'));
    const text = el ? el.textContent || '' : '';
    return text.includes('已开启（自主/外部写动作已阻断，仅保留只读与急停控制）') && text.includes('解除紧急急停');
  });
  const refreshedText = await panel.innerText();
  assert.ok(refreshedText.includes('急停已开启'));
  assert.ok(refreshedText.includes('已开启（自主/外部写动作已阻断，仅保留只读与急停控制）'));
  assert.equal(await panel.getByRole('button', { name: '解除紧急急停' }).isVisible(), true);
  assert.equal(await panel.getByRole('button', { name: '开启紧急急停' }).count(), 0);
  assert.deepEqual(ui.errors, []);
});

test('governance panel: 每日回执客户端校验日期，渲染摘要/表格与 CSV 预览', async t => {
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/governance/status') {
        return { status: 200, json: { ok: true, feishu: FEISHU_STATUS, providers: [], emergencyStop: false, instanceLock: null } };
      }
      if (path === '/api/governance/audit/receipt' || path.startsWith('/api/governance/audit/receipt?')) {
        const q = new URL('http://x' + path.slice(path.indexOf('?'))).searchParams;
        const day = q.get('day') || '2026-12-21';
        if (q.get('format') === 'csv') {
          return {
            status: 200,
            json: {
              ok: true, format: 'csv', dayKey: day,
              csv: '"id","at","dayKey","level","actionType"\n"1","' + Date.UTC(2026, 11, 21, 1, 2, 3) + '","2026-12-21","L0","skill.query_agenda"\n',
            },
          };
        }
        return { status: 200, json: makeReceipt(day) };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');
  const panel = govPanelOf(page);
  const dayInput = panel.getByLabel('回执日期（YYYY-MM-DD，留空为今日）');
  await dayInput.waitFor({ state: 'visible' });
  const receiptCalls = () => ui.calls.filter(c => c.path.startsWith('/api/governance/audit/receipt'));

  // 非法日期：客户端拦截，不发起任何回执 RPC
  await dayInput.fill('2026/12/21');
  await panel.getByRole('button', { name: '查看回执' }).click();
  await panel.getByText('日期格式须为 YYYY-MM-DD').waitFor({ state: 'visible' });
  await panel.getByRole('button', { name: '预览 CSV' }).click();
  assert.equal(receiptCalls().length, 0, '非法日期不得发起 RPC');

  // 合法日期：查看回执（GET ?day=...）
  await dayInput.fill('2026-12-21');
  await panel.getByRole('button', { name: '查看回执' }).click();
  const receiptCall = await ui.waitForCall(c => c.path === '/api/governance/audit/receipt?day=2026-12-21');
  assert.equal(receiptCall.method, 'GET');
  await page.waitForFunction(() => {
    const el = Array.from(document.querySelectorAll('.wh-center .wh-panel'))
      .find(node => (node.textContent || '').includes('信任治理与主权工具'));
    return !!el && (el.textContent || '').includes('日期 2026-12-21');
  });
  const receiptText = await panel.innerText();
  for (const expected of [
    '日期 2026-12-21', '动作 2', 'Token 30', '¥0.300001', '级别分布 L0 1 / L1 0 / L2 1 / L3 0',
    '读取今日日程摘要', '写入日程提案摘要', 'skill.query_agenda', 'skill.propose_commitment',
    '¥0.100000', '¥0.200001', 'allow', 'confirm',
  ]) {
    assert.ok(receiptText.includes(expected), '回执渲染缺少文案: ' + expected);
  }
  assert.equal(await panel.locator('table tbody tr').count(), 2, '回执表格应有 2 行');

  // 预览 CSV（GET ?day=...&format=csv）→ <pre class="wh-gov-pre"> 安全渲染
  await panel.getByRole('button', { name: '预览 CSV' }).click();
  const csvCall = await ui.waitForCall(c => c.path === '/api/governance/audit/receipt?day=2026-12-21&format=csv');
  assert.equal(csvCall.method, 'GET');
  const pre = panel.locator('pre.wh-gov-pre');
  await pre.waitFor({ state: 'visible' });
  const csvText = await pre.innerText();
  assert.ok(csvText.includes('"id","at","dayKey","level","actionType"'));
  assert.ok(csvText.includes('"skill.query_agenda"'));
  assert.equal(await panel.locator('table tbody tr').count(), 0, 'CSV 预览应替换回执表格');
  assert.deepEqual(ui.errors, []);
});

test('governance panel: .whale 包头只读查验展示元数据且不泄露正文，非法包显示错误码说明', async t => {
  const passphrase = 'whale-' + 'sovereign-' + 'pass01';
  const exported = exportWhaleBundle({
    passphrase,
    persona: { name: '面板测试人格' },
    memories: [{ id: 'm1', fact: '绝密记忆正文不应出现在页面', domain: 'L-DM' }],
    relationships: [{ id: 'r1', name: '阿明' }],
    preferences: { language: 'zh-CN', tone: 'warm' },
    exportedAt: Date.UTC(2026, 11, 21, 3, 0, 0),
  });
  assert.equal(exported.ok, true);
  const validBase64 = exported.bundle.toString('base64');

  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/governance/status') {
        return { status: 200, json: { ok: true, feishu: FEISHU_STATUS, providers: [], emergencyStop: false, instanceLock: null } };
      }
      if (path === '/api/governance/memory/inspect-bundle' && method === 'POST') {
        const inspected = inspectWhaleBundleHeader(Buffer.from(String(body?.dataBase64 || ''), 'base64'));
        return { status: inspected.ok ? 200 : 400, json: inspected };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');
  const panel = govPanelOf(page);
  const bundleInput = panel.getByLabel('.whale 包 Base64（只读查验元数据头）');
  await bundleInput.waitFor({ state: 'visible' });
  const inspectCalls = () => ui.calls.filter(c => c.path === '/api/governance/memory/inspect-bundle');

  // 空内容：客户端拦截，不发 RPC
  await panel.getByRole('button', { name: '查验包头' }).click();
  await panel.getByText('请先粘贴 .whale Base64 或选择本地文件').waitFor({ state: 'visible' });
  assert.equal(inspectCalls().length, 0, '空内容不得发起 RPC');

  // 有效加密包：仅展示包头元数据，不含明文正文与口令
  await bundleInput.fill(validBase64);
  await panel.getByRole('button', { name: '查验包头' }).click();
  const call = await ui.waitForCall(c => c.path === '/api/governance/memory/inspect-bundle');
  assert.equal(call.method, 'POST');
  assert.equal(call.body.dataBase64, validBase64);
  await page.waitForFunction(() => {
    const el = Array.from(document.querySelectorAll('.wh-center .wh-panel'))
      .find(node => (node.textContent || '').includes('信任治理与主权工具'));
    return !!el && (el.textContent || '').includes('aes-256-gcm');
  });
  const text = await panel.innerText();
  for (const expected of [
    'whale-sovereignty-v1', 'aes-256-gcm', 'scrypt (N=16,384, r=8, p=1)',
    '记忆 1 · 关系 1 · 偏好 2', '加密主权包头查验（只读，绝不解密）',
  ]) {
    assert.ok(text.includes(expected), '包头查验渲染缺少文案: ' + expected);
  }
  assert.equal(text.includes('绝密记忆正文不应出现在页面'), false, '页面不得出现明文记忆');
  assert.equal(text.includes(passphrase), false, '页面不得出现口令');
  assert.equal(text.includes('阿明'), false, '页面不得出现关系人名明文');

  // 非法 base64 → 400 → 错误码说明
  await bundleInput.fill('AAAA');
  await panel.getByRole('button', { name: '查验包头' }).click();
  await panel.getByText(/不是有效的 \.whale 文件头/).waitFor({ state: 'visible' });
  assert.ok((await panel.innerText()).includes('bundle-invalid'));
  assert.deepEqual(ui.errors, []);
});

test('governance panel: Skill Studio 干跑沙箱展示哈希/权限/步骤表/L2 预览卡，拦截坏 JSON 与反提权', async t => {
  const HASH = 'ab'.repeat(32);
  const dryResponse = {
    ok: true,
    skillHash: HASH,
    executedSteps: [
      { id: 'agenda', tool: 'query_agenda', level: 'L0', output: { ok: true, stub: true, tool: 'query_agenda' } },
      { id: 'sum', tool: 'summarize_template', level: 'L0', output: '日程：{"ok":true,"stub":true,"tool":"query_agenda"}' },
    ],
    previews: [{
      id: 'draft', kind: 'proposal-preview', tool: 'propose_commitment',
      args: { title: '跟进 日程' }, requiresConfirmation: true, level: 'L2',
    }],
    permissions: { reads: ['query_agenda', 'summarize_template'], proposals: ['propose_commitment'], maxLevel: 'L2' },
  };
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/governance/status') {
        return { status: 200, json: { ok: true, feishu: FEISHU_STATUS, providers: [], emergencyStop: false, instanceLock: null } };
      }
      if (path === '/api/governance/skills/dry-run' && method === 'POST') {
        if (body?.spec?.level === 'L3' || body?.spec?.autoExecute === true) {
          return { status: 400, json: { ok: false, code: 'skill-escalation-blocked' } };
        }
        return { status: 200, json: dryResponse };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');
  const panel = govPanelOf(page);
  const skillInput = panel.getByLabel('微技能声明 JSON');
  await skillInput.waitFor({ state: 'visible' });
  const dryCalls = () => ui.calls.filter(c => c.path === '/api/governance/skills/dry-run');

  // 默认示例 JSON 合法
  const initial = JSON.parse(await skillInput.inputValue());
  assert.equal(initial.id, 'skill-demo');
  assert.deepEqual(initial.trigger, { kind: 'manual' });
  assert.deepEqual(initial.steps.map(step => [step.id, step.tool]), [
    ['agenda', 'query_agenda'], ['sum', 'summarize_template'], ['draft', 'propose_commitment'],
  ]);

  // 默认示例干跑 → 显示 skillHash / permissions / executedSteps / L2 预览卡
  await panel.getByRole('button', { name: '干跑校验' }).click();
  const call = await ui.waitForCall(c => c.path === '/api/governance/skills/dry-run');
  assert.equal(call.method, 'POST');
  assert.equal(call.body.spec.id, 'skill-demo');
  await page.waitForFunction(hash => {
    const el = Array.from(document.querySelectorAll('.wh-center .wh-panel'))
      .find(node => (node.textContent || '').includes('信任治理与主权工具'));
    return !!el && (el.textContent || '').includes(hash);
  }, HASH);
  const text = await panel.innerText();
  for (const expected of [
    HASH, 'maxLevel L2', 'query_agenda, summarize_template', 'propose_commitment',
    'agenda', 'sum', 'draft', '需人工确认（L2 预览卡）', '跟进 日程', 'skillHash', 'permissions',
  ]) {
    assert.ok(text.includes(expected), '干跑渲染缺少文案: ' + expected);
  }
  assert.equal(await panel.locator('.wh-gov-card').count(), 1, 'L2 预览卡片应有 1 张');
  assert.equal(await panel.locator('table tbody tr').count(), 2, 'executedSteps 应有 2 行');

  // 非法 JSON：客户端拦截，不发 RPC
  const before = dryCalls().length;
  await skillInput.fill('{ not json ]');
  await panel.getByRole('button', { name: '干跑校验' }).click();
  await panel.getByText(/JSON 语法错误：/).waitFor({ state: 'visible' });
  assert.equal(dryCalls().length, before, '非法 JSON 不得发起 RPC');

  // 恢复示例 → 再次干跑 → 400 反提权响应显示错误码
  await panel.getByRole('button', { name: '恢复示例' }).click();
  const restored = JSON.parse(await skillInput.inputValue());
  assert.equal(restored.id, 'skill-demo');
  await skillInput.fill(JSON.stringify({ ...restored, level: 'L3' }, null, 2));
  await panel.getByRole('button', { name: '干跑校验' }).click();
  await panel.getByText('skill-escalation-blocked').waitFor({ state: 'visible' });
  assert.equal(dryCalls().length, before + 1);
  assert.deepEqual(ui.errors, []);
});

test('governance panel: status 读取失败时面板内降级提示，可靠性与配置主面板照常渲染', async t => {
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/reliability') return { status: 200, json: makeBoard() };
      if (path === '/api/outbox/dead') return { status: 200, json: { ok: true, count: 0, entries: [] } };
      if (path === '/api/config/schema') return { status: 200, json: { ok: true, fileVersion: 1, configVersion: 1, fields: [] } };
      if (path === '/api/governance/status') return { status: 200, json: { ok: false, error: '离线' } };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');
  const boardPanel = page.locator('.wh-panel', { hasText: '存储与队列' });
  await boardPanel.waitFor({ state: 'visible' });
  assert.match(await boardPanel.innerText(), /SQLite 就绪/);

  const govPanel = govPanelOf(page);
  await govPanel.waitFor({ state: 'visible' });
  const text = await govPanel.innerText();
  assert.ok(text.includes('读取失败'), '面板标签应显示读取失败');
  assert.ok(text.includes('治理状态暂不可用：离线'), '应展示只读降级提示');
  assert.equal(text.includes('开启紧急急停'), false, '降级态不展示急停开关');
  assert.equal(text.includes('解除紧急急停'), false);
  assert.deepEqual(ui.errors, []);
});
