import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

test('overview: mode labels, preset reset, silent switch, dsh effort, snowluma, new features and access link', async t => {
  let currentStatus = {
    mode: 'closed-agent',
    closedAgentPreset: 'custom-p',
    role: '小鲸鱼',
    roleMode: 'silent',
    dshReady: true,
    ownerQQ: '123456',
    allowGroups: ['111', '333'],
    allowPrivate: ['222'],
    snowluma: {
      connected: true, degraded: true, good: false,
      lastPacketAgoMs: 120000, lastPacketKind: 'heartbeat',
      hint: '上行链路空闲过久',
    },
    activity: '2026-12-17 10:00 测试活动',
  };
  let currentEffort = 'medium';
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/status') return { status: 200, json: currentStatus };
      if (path === '/api/presets') {
        return { status: 200, json: { presets: [{ id: 'custom-p', trust: 'user' }, { id: 'builtin-p', trust: 'system' }] } };
      }
      if (path === '/api/rice') return { status: 200, json: { ok: true, enabled: true, label: '八分饱', used: 120, allowance: 500 } };
      if (path === '/api/outer-world/status') {
        return { status: 200, json: { ok: true, enabled: true, quota: { items: 2 }, limits: { maxItemsPerDay: 5 } } };
      }
      if (path === '/api/stickers/pending') return { status: 200, json: { ok: true, enabled: false, count: 3 } };
      if (path === '/api/esports/broadcasts?limit=50') {
        return { status: 200, json: { ok: true, reviewRequired: true, count: 4, unconfirmed: 1, rejected: 2 } };
      }
      if (path === '/api/dsh/model') {
        return {
          status: 200,
          json: {
            model: 'deepseek-reasoner', provider: 'deepseek',
            providerDefault: 'medium', catalogSource: 'dsh', globalSideEffect: true,
            reasoningEffort: currentEffort,
            options: ['low', 'medium', 'high'],
            labels: {
              low: { name: '低', description: '更快响应' },
              medium: { name: '中', description: '均衡推理' },
              high: { name: '高', description: '深度推理' },
            },
          },
        };
      }
      if (path === '/api/simulation/activity') return { status: 200, json: { ok: true, paused: false } };
      if (path === '/api/sessions') return { status: 200, json: { sessions: [{ key: 'group:111', name: '测试群', sessionId: 's-1' }] } };
      if (path === '/api/pending') return { status: 200, json: { pending: [{ key: 'group:111', kind: 'approval', toolName: 'send' }] } };
      if (path === '/api/mode' && method === 'POST') {
        currentStatus = { ...currentStatus, mode: body.mode, closedAgentPreset: body.closedAgentPreset };
        return { status: 200, json: { ok: true, dshSynced: body.mode === 'chat' ? false : true } };
      }
      if (path === '/api/role-mode' && method === 'POST') {
        currentStatus = { ...currentStatus, roleMode: body.mode };
        return { status: 200, json: { ok: true } };
      }
      if (path === '/api/dsh/effort' && method === 'POST') {
        currentEffort = body.reasoningEffort;
        return { status: 200, json: { ok: true, reasoningEffort: currentEffort } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('运行总览');

  const bodyText = await page.locator('.wh-center-body').innerText();
  for (const expected of [
    '封闭 Agent', '已连接 · 未接收', '网关连着，但 QQ 侧数据没到', '⚠️ QQ 网关连着，但收不到 QQ 的数据',
    '上行链路空闲过久', '2 分钟前（heartbeat）', 'good=false', 'logs/snowluma-*.log',
    '模型：deepseek-reasoner ｜ 提供方：deepseek',
    'DSH 出厂默认是 medium；档位取自 DSH 实际公布的能力。',
    'agent-default-model',
    '白饭', '八分饱', '出门见闻', '今日 2 / 5 条', '收藏补收', '已关闭', '队列里还有 3 条',
    '赛果播报', '待核查', '今日 DSH 已接收 · 待核对 1 · 拒收不重试 2',
    '静默时群友消息不投递 agent，仅管理员可对话。',
    '管理员 123456 · 2 个白名单群 · 1 位白名单好友',
  ]) {
    assert.ok(bodyText.includes(expected), 'missing overview text: ' + expected);
  }
  assert.ok(!bodyText.includes('[object Object]'), 'must not render [object Object]');
  assert.ok(!bodyText.includes('closed-agent'), 'must not expose raw mode id');

  // DSH effort options labels + title + save
  const effortSelect = page.getByLabel('思考强度');
  assert.deepEqual(await effortSelect.locator('option').allInnerTexts(), ['low', 'medium（默认）', 'high']);
  assert.equal(await effortSelect.locator('option[value="high"]').getAttribute('title'), '深度推理');
  await effortSelect.selectOption('high');
  await page.locator('.wh-panel', { hasText: 'DSH 模型与思考强度' }).getByRole('button', { name: '保存' }).click();
  await ui.waitForCall(c => c.path === '/api/dsh/effort' && c.body.reasoningEffort === 'high');
  await page.waitForFunction(() => /✅ 已设为 high，下一条消息生效/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Preset dropdown change immediately saves empty string when reset to default (B7 + O3)
  const presetSelect = page.getByLabel('封闭 Agent 使用的 DSH 预设');
  assert.deepEqual(await presetSelect.locator('option').allInnerTexts(), ['（DSH 默认 preset）', 'custom-p（用户）', 'builtin-p']);
  await presetSelect.selectOption('');
  const presetCall = await ui.waitForCall(c => c.path === '/api/mode' && c.body.closedAgentPreset === '');
  assert.equal(Object.hasOwn(presetCall.body, 'closedAgentPreset'), true);
  assert.equal(presetCall.body.closedAgentPreset, '');

  // Mode chip click + dshSynced===false message (O4)
  await page.getByRole('button', { name: /聊天模式/ }).click();
  await ui.waitForCall(c => c.path === '/api/mode' && c.body.mode === 'chat');
  await page.waitForFunction(() => /当前 DSH 未注册桥接模式设置，已使用本地模式。/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Silent switch (O5)
  const silentPanel = page.locator('.wh-panel', { hasText: '静默开关' });
  assert.equal(await silentPanel.getByRole('button', { name: '开启静默' }).getAttribute('aria-pressed'), 'true');
  await silentPanel.getByRole('button', { name: '恢复正常' }).click();
  await ui.waitForCall(c => c.path === '/api/role-mode' && c.body.mode === 'active');

  // Clickable session metric & access footnote
  await page.getByRole('button', { name: /已建立会话/ }).click();
  await page.waitForFunction(() => /^会话与审批 · /.test(document.querySelector('.wh-center .wh-live-status').textContent));
  await ui.view('运行总览');
  await page.getByRole('button', { name: '管理访问范围 →' }).click();
  await page.waitForFunction(() => /^访问与安全 · /.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.deepEqual(ui.errors, []);
});

test('features: alerts, filters, dangerous-off confirm, advanced string options and reset confirm', async t => {
  let controlState = {
    generatedAt: Date.UTC(2026, 11, 17, 12, 0),
    boards: [
      {
        id: 'chat', label: '聊天板块', description: '群聊控制', master: 'chatMaster',
        modules: [
          {
            id: 'chatMaster', label: '聊天总闸', keywords: 'master', description: '控制全部聊天',
            enabled: true, state: 'on', onEffect: '打开全部聊天', offEffect: '停掉全部聊天',
            dangerousOff: true, requiresRestart: true,
            dependencies: [{ label: '前置配置', ok: false, soft: true }],
            advanced: [
              { key: 'mode', label: '回复模式', type: 'select', value: 'auto', options: ['auto', 'manual'] },
            ],
            hasAdvanced: true,
          },
          {
            id: 'voiceMod', label: '语音回复', keywords: 'tts', description: '发送语音',
            enabled: true, state: 'blocked', attention: true,
            onEffect: '发语音', offEffect: '不发语音',
            statusLine: '语音模型未就绪', statusTone: 'warn',
            dependencies: [{ label: '聊天总闸', ok: false, soft: false }],
          },
          {
            id: 'qzoneMod', label: '空间说说', customPanel: 'qzone',
            enabled: false, state: 'off', onEffect: '发说说', offEffect: '停发说说',
          },
        ],
      },
    ],
  };
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/features/control' && method === 'GET') return { status: 200, json: controlState };
      if (path === '/api/features/control' && method === 'POST') {
        controlState = {
          ...controlState,
          boards: controlState.boards.map(b => ({
            ...b,
            modules: b.modules.map(m => m.id === body.id ? { ...m, enabled: body.enabled, state: body.enabled ? 'on' : 'off' } : m),
          })),
        };
        return { status: 200, json: { ok: true, requiresRestart: body.id === 'chatMaster' ? [{ key: 'chat.master' }] : [] } };
      }
      if (path === '/api/features/advanced') return { status: 200, json: { ok: true, requiresRestart: [] } };
      if (path === '/api/features/reset-advanced') return { status: 200, json: { ok: true } };
      if (path === '/api/features') {
        return {
          status: 200,
          json: {
            ok: true, generatedAt: Date.UTC(2026, 11, 17, 12, 0),
            identity: { role: '小鲸鱼', nickname: '鲸鱼' },
            model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
            groups: [], crossChat: { groups: [], privates: [] }, counts: { images: 3, stickers: 5 },
            features: [{ title: '基础', items: [{ name: '回复', status: 'on', desc: '正常' }] }],
            limits: [],
          },
        };
      }
      if (path === '/api/features/life-panel') return { status: 200, json: { ok: true, enabled: true, features: {} } };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('功能控制');

  const body = await page.locator('.wh-center-body').innerText();
  for (const expected of [
    '「聊天总闸」已打开，但「前置配置」还没设置，暂时不会生效。',
    '「聊天总闸」的部分设置需要重启桥接后生效。',
    '「语音回复」已打开，但「聊天总闸」未开启，实际不会运行。',
    '已开启 2/3 · 显示 3/3',
    '提示：关闭一个功能不会删除它的设置。以后重新打开，原来的频率、目标群和模板都还在。',
  ]) {
    assert.ok(body.includes(expected), 'missing features text: ' + expected);
  }

  // Filter by state & text
  await page.getByLabel('按开关状态筛选').selectOption('attention');
  assert.ok((await page.locator('.wh-center-body').innerText()).includes('已开启 2/3 · 显示 1/3'));
  await page.getByLabel('按开关状态筛选').selectOption('all');
  await page.getByLabel('按名称或关键词筛选功能').fill('不存在的模块');
  await page.getByText('没有匹配的功能，换个关键词或清空筛选。').waitFor();
  await page.getByLabel('按名称或关键词筛选功能').fill('');

  // Dangerous-off confirm on 聊天总闸
  const masterCard = page.locator('.wh-module').filter({ has: page.locator('.wh-module-head strong', { hasText: '聊天总闸' }) });
  await masterCard.getByRole('button', { name: '已开启' }).click();
  assert.match(await masterCard.innerText(), /确定关闭这些功能吗？[\s\S]*·「聊天总闸」：停掉全部聊天[\s\S]*关闭后设置会保留，随时可以再打开。/);
  assert.ok(!ui.calls.some(c => c.path === '/api/features/control' && c.method === 'POST'));
  await masterCard.getByRole('button', { name: '取消' }).click();
  await masterCard.getByRole('button', { name: '已开启' }).click();
  await masterCard.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/features/control' && c.method === 'POST' && c.body.id === 'chatMaster');
  await page.waitForFunction(() => /已保存；重启桥接后生效：chat\.master/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Advanced select string options & reset confirm wording
  const reopenedMaster = page.locator('.wh-module').filter({ has: page.locator('.wh-module-head strong', { hasText: '聊天总闸' }) });
  await reopenedMaster.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  assert.deepEqual(await reopenedMaster.getByLabel('回复模式').locator('option').allInnerTexts(), ['auto', 'manual']);
  await reopenedMaster.getByRole('button', { name: '保存高级设置' }).click();
  await ui.waitForCall(c => c.path === '/api/features/advanced');
  await page.waitForFunction(() => /高级设置已保存，立即生效/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  await reopenedMaster.getByRole('button', { name: '恢复默认' }).click();
  assert.match(await reopenedMaster.innerText(), /把「聊天总闸」的高级设置恢复成默认值？当前自定义的频率、目标群和模板会被覆盖。/);
  await reopenedMaster.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/features/reset-advanced');
  await page.waitForFunction(() => /已恢复默认设置/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Insight customPanel link button
  const qzoneCard = page.locator('.wh-module', { hasText: '空间说说' });
  await qzoneCard.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  await qzoneCard.getByRole('button', { name: '前往「群聊洞察」管理 →' }).click();
  await page.waitForFunction(() => /^群聊洞察 · /.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.deepEqual(ui.errors, []);
});

test('features: life-butler customPanels (paper, github token, calendar, rss, digest, weekly, reminders)', async t => {
  let remList = [{ id: 'r-1', number: 1, dueText: '今天 18:30', text: '续费服务器', remainingText: '2 小时后' }];
  let ghConfigured = false;
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/features/control') {
        return {
          status: 200,
          json: {
            boards: [{
              id: 'life', label: '生活管家',
              modules: [
                { id: 'paper', label: '论文推送', customPanel: 'paper', enabled: true, state: 'on', onEffect: '推论文', offEffect: '停' },
                { id: 'githubMonitor', label: 'GitHub 监控', customPanel: 'github', enabled: true, state: 'on', onEffect: '推仓库', offEffect: '停' },
                { id: 'lifeDigest', label: '生活日报', customPanel: 'digest', enabled: true, state: 'on', onEffect: '发日报', offEffect: '停' },
                { id: 'calendarMorning', label: '日历晨报', customPanel: 'calendar', enabled: true, state: 'on', onEffect: '发晨报', offEffect: '停' },
                { id: 'rssDigest', label: 'RSS 摘要', customPanel: 'rss', enabled: true, state: 'on', onEffect: '发摘要', offEffect: '停' },
                { id: 'weeklyReview', label: '每周回顾', customPanel: 'weekly', enabled: true, state: 'on', onEffect: '发回顾', offEffect: '停' },
                { id: 'reminder', label: '定时提醒', customPanel: 'reminder', enabled: true, state: 'on', onEffect: '发提醒', offEffect: '停' },
              ],
            }],
          },
        };
      }
      if (path === '/api/features') return { status: 200, json: { ok: true, groups: [], limits: [], features: [] } };
      if (path === '/api/features/life-panel' && method === 'GET') {
        return {
          status: 200,
          json: {
            ok: true, enabled: true, features: { paper: true, githubMonitor: true, reminder: true },
            paper: { topics: ['cs.AI'], keywords: ['agent'], source: 'openalex', frequency: 'daily', time: '09:00', weekday: 1, intervalDays: 3, count: 5, windowDays: 7 },
            github: { repos: ['org/repo'], metrics: { stars: true }, frequency: 'daily', time: '09:00', weekday: 1, intervalDays: 1 },
            githubToken: { configured: ghConfigured, hint: ghConfigured ? 'ghp_****' : '' },
            digest: { morning: '08:00', evening: '22:30', sections: { calendar: true } },
            calendarMorning: { time: '07:30', lookaheadDays: 2 },
            rssDigest: { feeds: [{ name: '少数派', url: 'https://sspai.com/feed' }], frequency: 'daily', time: '08:00', weekday: 1, intervalDays: 3, count: 8, perFeedLimit: 3 },
            weeklyReview: { weekday: 7, time: '20:00' },
            reminder: { enabled: true, ownerKey: 'private:222', active: remList.length, maxActive: 20 },
            status: { github: { state: 'backoff', lastError: 'rate limit' } },
          },
        };
      }
      if (path === '/api/features/life-panel' && method === 'POST') {
        if (body.action === 'token') {
          ghConfigured = !!body.token;
          return { status: 200, json: { ok: true, githubToken: { configured: ghConfigured, hint: ghConfigured ? 'ghp_****' : '' } } };
        }
        if (body.action === 'preview') {
          return {
            status: 200,
            json: {
              ok: true, count: 1,
              items: [{ title: 'Attention Is All You Need', url: 'https://arxiv.org/abs/1706.03762', venue: 'NeurIPS', year: 2017, institutions: ['Google'], publicationDate: '2017-06-12', summary: 'Transformer 论文', tldrSource: 'llm' }],
            },
          };
        }
        if (body.action === 'save') return { status: 200, json: { ok: true, requiresRestart: [] } };
      }
      if (path.startsWith('/api/simulation/reminders?')) {
        return {
          status: 200,
          json: {
            ok: true,
            limits: { active: remList.length, maxActive: 20, today: 1, maxPerDayPerKey: 10, overdueGraceMs: 7200000 },
            quietHours: { enabled: true, start: '23:30', end: '08:00' },
            reminders: remList,
          },
        };
      }
      if (path === '/api/simulation/reminder/add') {
        remList = [...remList, { id: 'r-2', number: 2, dueText: body.dueAt, text: body.text }];
        return { status: 200, json: { ok: true } };
      }
      if (path === '/api/simulation/reminder/cancel') {
        remList = remList.filter(item => item.id !== body.id);
        return { status: 200, json: { ok: true } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('功能控制');

  // Paper validation + save + preview
  const paperCard = page.locator('.wh-module', { hasText: '论文推送' });
  await paperCard.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  await paperCard.getByLabel('主题（每行一个，也可用逗号分隔）').fill('');
  await paperCard.getByRole('button', { name: '保存论文设置' }).click();
  await paperCard.getByText('至少填写一个主题（例如 cs.AI）').waitFor();
  assert.ok(!ui.calls.some(c => c.path === '/api/features/life-panel' && c.method === 'POST'));
  await paperCard.getByLabel('主题（每行一个，也可用逗号分隔）').fill('cs.AI, cs.CL');
  await paperCard.getByRole('button', { name: '保存论文设置' }).click();
  const paperSave = await ui.waitForCall(c => c.path === '/api/features/life-panel' && c.body?.action === 'save');
  assert.deepEqual(paperSave.body.values['lifeButler.modules.paper.topics'], ['cs.AI', 'cs.CL']);
  await paperCard.getByText('论文设置已保存（已热更新）').waitFor();
  await paperCard.getByRole('button', { name: '预览（不发 QQ）' }).click();
  await paperCard.getByText('[1] Attention Is All You Need').waitFor();
  assert.match(await paperCard.innerText(), /中文速读/);

  // GitHub token validation (empty save must NOT post!) + save + clear
  const ghCard = page.locator('.wh-module', { hasText: 'GitHub 监控' });
  await ghCard.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  assert.match(await ghCard.innerText(), /未配置 token：匿名接口每小时 60 次，仓库多时容易触发限流。/);
  assert.match(await ghCard.innerText(), /失败退避中/);
  await ghCard.getByRole('button', { name: '保存 token' }).click();
  await ghCard.getByText('请输入 token，或点「清除 token」').waitFor();
  assert.ok(!ui.calls.some(c => c.path === '/api/features/life-panel' && c.body?.action === 'token'));
  await ghCard.getByLabel('只读 token').fill('ghp_secret_test');
  await ghCard.getByRole('button', { name: '保存 token' }).click();
  await ui.waitForCall(c => c.path === '/api/features/life-panel' && c.body?.action === 'token' && c.body?.token === 'ghp_secret_test');
  await page.waitForFunction(() => /token 已保存（ghp_\*\*\*\*）/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  // Re-open fold and test clear token
  const ghCard2 = page.locator('.wh-module', { hasText: 'GitHub 监控' });
  await ghCard2.getByRole('button', { name: '清除 token' }).click();
  assert.match(await ghCard2.innerText(), /清除已保存的 GitHub token？之后会退回匿名接口（每小时 60 次）。/);
  await ghCard2.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/features/life-panel' && c.body?.action === 'token' && c.body?.token === '');

  // Calendar validation
  const calCard = page.locator('.wh-module', { hasText: '日历晨报' });
  await calCard.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  await calCard.getByLabel('查看范围（天）').fill('9');
  await calCard.getByRole('button', { name: '保存晨报设置' }).click();
  await calCard.getByText('查看范围必须是 1–7 天').waitFor();

  // RSS validation
  const rssCard = page.locator('.wh-module', { hasText: 'RSS 摘要' });
  await rssCard.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  await rssCard.getByLabel('订阅源（每行一个，名称|地址）').fill('bad|ftp://example.com');
  await rssCard.getByRole('button', { name: '保存订阅设置' }).click();
  await rssCard.getByText(/订阅源必须是 http\(s\) 地址/).waitFor();

  // Reminder panel: list, add validation, add, cancel confirm
  const remCard = page.locator('.wh-module', { hasText: '定时提醒' });
  await remCard.locator('summary', { hasText: /详细配置|高级设置/ }).click();
  assert.match(await remCard.innerText(), /待触发 1\/20 · 今日已建 1\/10 · 补发窗口 2 小时/);
  assert.match(await remCard.innerText(), /夜间免打扰：23:30–08:00（到点顺延，不丢弃）/);
  assert.match(await remCard.innerText(), /#1 今天 18:30 · 续费服务器/);
  await remCard.getByRole('button', { name: '添加提醒' }).click();
  await remCard.getByText('请填写提醒内容').waitFor();
  await remCard.getByLabel('提醒内容').fill('喝水');
  await remCard.getByRole('button', { name: '添加提醒' }).click();
  await remCard.getByText('请填写提醒时间').waitFor();
  await remCard.getByLabel('提醒时间').fill('明天 09:00');
  await remCard.getByRole('button', { name: '添加提醒' }).click();
  const addCall = await ui.waitForCall(c => c.path === '/api/simulation/reminder/add');
  assert.deepEqual(addCall.body, { key: 'private:222', text: '喝水', dueAt: '明天 09:00', createdBy: 'console' });
  await remCard.getByText('#2 明天 09:00 · 喝水').waitFor();

  const firstRow = remCard.locator('.wh-ft-reminder-row').first();
  await firstRow.getByRole('button', { name: '取消' }).click();
  assert.match(await firstRow.innerText(), /取消后续提醒？已发送或正在投递的内容可能无法撤回。/);
  await firstRow.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/simulation/reminder/cancel' && c.body.id === 'r-1');
  assert.deepEqual(ui.errors, []);
});

test('sessions: columns, compact action, reset confirm wording and empty states', async t => {
  let rows = [
    {
      key: 'private:222', name: '主人', owner: true, sessionId: 'dsh-1',
      context: { tokens: 86000, hardTokens: 100000, softTokens: 70000, percent: 86, source: 'compaction', lastCompactedAt: Date.UTC(2026, 11, 17, 9, 0), lastCompactResult: 'ok-summary' },
    },
    { key: 'group:111', name: '闲聊群', sessionId: 'dsh-2', context: {} },
  ];
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/sessions') return { status: 200, json: { sessions: rows } };
      if (path === '/api/pending') return { status: 200, json: { pending: [] } };
      if (path === '/api/simulation/context/compact') return { status: 200, json: { ok: true, rotated: true } };
      if (path === '/api/session/reset') {
        rows = rows.filter(r => r.key !== body.key);
        return { status: 200, json: { ok: true } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('会话与审批');

  const text = await page.locator('.wh-center-body').innerText();
  for (const expected of [
    '管理员', '私聊', '86%', '86k / 100k', '软阈值 70k · 已整理', '暂无数据',
    '暂时没有待处理请求：AI 的提问或工具审批会出现在这里，请前往对应 QQ 会话回复。',
  ]) {
    assert.ok(text.includes(expected), 'missing session text: ' + expected);
  }

  const firstRow = page.locator('tbody tr').first();
  await firstRow.getByRole('button', { name: '立即整理' }).click();
  await ui.waitForCall(c => c.path === '/api/simulation/context/compact' && c.body.key === 'private:222');
  await page.waitForFunction(() => /✅ 已归档旧会话并生成衔接摘要/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  await firstRow.getByRole('button', { name: '清除上下文' }).click();
  assert.match(await firstRow.innerText(), /确定清除该会话的上下文及待投递聊天消息？独立提醒会保留。下次消息将开新会话。/);
  await firstRow.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/session/reset' && c.body.key === 'private:222');
  await page.waitForFunction(() => /✅ 已清除上下文/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Clear second row to verify empty state
  await page.locator('tbody tr').first().getByRole('button', { name: '清除上下文' }).click();
  await page.locator('tbody tr').first().getByRole('button', { name: '确认执行' }).click();
  await page.getByText('还没有会话：白名单中的群或好友发来消息后，会话会显示在这里。').waitFor();
  assert.deepEqual(ui.errors, []);
});
