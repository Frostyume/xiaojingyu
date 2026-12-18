import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function baseContent(overrides = {}) {
  return {
    ok: true,
    serverNow: Date.UTC(2026, 11, 17, 10, 0),
    allowGroups: ['group:111', 'group:222'],
    features: { esportsFeed: true, qzone: true },
    esports: {
      refreshMs: 300000,
      maxItems: 12,
      shareEnabled: true,
      updatedAt: Date.UTC(2026, 11, 17, 9, 55),
      source: 'zhibo8',
      kind: 'result',
      title: 'BLG 3:1 晋级决赛',
      date: '2026-12-17',
      url: 'https://example.com/s16/final',
      items: [
        { title: '半决赛复盘', date: '12-17', url: 'https://example.com/s16/1' },
        { title: '危险链接条目', date: '12-17', url: 'javascript:alert(1)' },
      ],
      schedule: {
        lines: ['12-18 19:00 BLG vs T1'],
        next: { date: '2026-12-18', time: '19:00', teamA: 'BLG', teamB: 'T1' },
      },
    },
    subscriptions: [
      { key: 'group:111', topic: 's16', enabled: true, count: 1, unconfirmed: 0, rejected: 0, maxPerDay: 2, minGapMs: 900000, lastAt: Date.UTC(2026, 11, 17, 8, 0) },
    ],
    share: {
      enabled: true,
      today: 1,
      maxPerDay: 3,
      minGapMs: 3600000,
      idleMs: 300000,
      maxChars: 500,
      requireApproval: true,
      curiosityToday: 2,
      target: 'group:111',
      targets: ['group:111'],
      nextAt: Date.UTC(2026, 11, 17, 12, 0),
      last: { at: Date.UTC(2026, 11, 17, 9, 0), text: '上次分享的正文', url: 'https://example.com/last' },
      recent: [{ at: Date.UTC(2026, 11, 17, 9, 0), source: 's16', target: 'group:111', text: 'S16 战报', url: 'https://example.com/s16' }],
    },
    aiTips: {
      enabled: true,
      paused: false,
      today: 1,
      minPerDay: 2,
      maxPerDay: 5,
      dailyTarget: '2-5',
      windowStartHour: 9,
      windowEndHour: 22,
      minGapMs: 4500000,
      maxChars: 200,
      targetLabel: '家人群',
      target: 'group:111',
      total: 18,
      nextAt: Date.UTC(2026, 11, 17, 13, 0),
      last: { at: Date.UTC(2026, 11, 17, 9, 30), categoryLabel: '模型', title: 'Attention', text: '注意力机制简述' },
      preview: { count: 3 },
      recent: [{ title: 'Attention' }, { title: 'KV Cache' }],
      categories: [{ label: '模型', count: 8 }, { label: '工程', count: 10 }],
    },
    shareModules: {
      limits: { perGroupPerDay: 8, perGroupPerHour: 3 },
      global: { sentToday: 2, maxPerDay: 8, receiptHolds: 1 },
      modules: [
        {
          id: 'mod-ai',
          label: 'AI 知识模块',
          template: 'aiTips',
          enabled: true,
          paused: false,
          verification: 'testing',
          today: 1,
          dailyTarget: 3,
          maxPerDay: 3,
          receiptHolds: 1,
          targets: ['group:111'],
          facets: [{ label: '前沿', trigger: 'schedule', runtime: 'engine', today: 1, maxPerDay: 3 }],
          pending: { draftId: 'sm-draft-1', reviewId: 'sm-rev-1', title: '待核对标题', target: 'group:111', needsReview: true, createdAt: Date.UTC(2026, 11, 17, 9, 40), expiresAt: Date.UTC(2026, 11, 17, 10, 40) },
          last: { title: '上一篇标题' },
          lastError: '上次轻微超时',
        },
      ],
    },
    ownerFeatures: {
      enabled: true,
      orchestrator: { pending: 2 },
      capabilities: [{ id: 'voice', label: '语音播报', status: 'ready' }, { id: 'qzone', label: '空间', status: 'pending' }],
      proposals: [{ id: 'prop-1', label: '早安扩展', status: 'pending', changed: ['a.js', 'b.js'] }],
      features: [
        {
          id: 'feat-1',
          label: '早安提醒',
          type: 'schedule',
          enabled: false,
          paused: false,
          targets: ['group:111'],
          trigger: { type: 'daily', times: ['08:30'], keywords: [] },
          action: { type: 'send_text', text: '早上好！', mood: 'happy' },
          nextAt: Date.UTC(2026, 11, 18, 8, 30),
        },
        {
          id: 'feat-2',
          label: '晚安播报',
          type: 'schedule',
          enabled: true,
          paused: true,
          targets: ['group:222'],
          trigger: { type: 'daily', times: ['22:00'], keywords: [] },
          action: { type: 'send_voice', text: '晚安', mood: 'sleepy' },
          canRollback: true,
        },
      ],
    },
    qzone: {
      paused: false,
      requireApproval: true,
      visibility: 1,
      maxPerDay: 2,
      minGapMs: 18000000,
      maxChars: 150,
      skipProbability: 0.15,
      today: 1,
      nextAt: Date.UTC(2026, 11, 17, 15, 0),
      commentReplyEnabled: true,
      commentReplyMaxPerDay: 5,
      recent: [{ at: Date.UTC(2026, 11, 17, 8, 10), status: '已发布', text: '今天天气不错', image: 'sky.png' }],
      commentWatch: {
        repliedToday: 2,
        maxPerDay: 5,
        lastCheckAt: Date.UTC(2026, 11, 17, 9, 50),
        lastResult: '无新评论',
        mentionEnabled: true,
        mentionRepliedToday: 1,
        mentionMaxPerDay: 5,
        pendingReply: {
          deliveryPending: false,
          expiresAt: Date.UTC(2026, 11, 17, 10, 30),
          source: 'mention',
          commentName: '好友小A',
          reply: '哈哈哈真的',
          images: 1,
          otherComments: 2,
        },
      },
    },
    lifeShare: {
      enabled: true,
      minDays: 1,
      maxDays: 7,
      nextAt: Date.UTC(2026, 11, 19, 10, 0),
      lastSentAt: Date.UTC(2026, 11, 15, 11, 0),
      last: { text: '去买杯热可可', partial: true },
    },
    ...overrides,
  };
}

function makeRoute(state) {
  return (method, path, body) => {
    if (path === '/api/content') return { status: 200, json: state.content };
    if (path === '/api/esports/broadcasts?limit=15') return { status: 200, json: state.esports };
    if (path === '/api/inner-life/candidates') return { status: 200, json: state.candidates };
    if (path === '/api/relationships/summary') return { status: 200, json: { ok: true, groups: [] } };
    if (path === '/api/rice') return { status: 200, json: { ok: true, enabled: false } };
    if (path === '/api/stickers/pending') return { status: 200, json: { ok: true, count: 0, items: [] } };
    if (path === '/api/outer-world/status') return { status: 200, json: { ok: true, enabled: false } };
    if (path === '/api/outer-world/notes?limit=5') return { status: 200, json: { ok: true, notes: [] } };
    if (path === '/api/inner-life/status') return { status: 200, json: { ok: true, status: { state: 'idle' } } };
    if (path === '/api/blacklist') return { status: 200, json: { ok: true, enabled: true, count: 0, entries: [] } };
    if (path.startsWith('/api/memory/facts')) return { status: 200, json: { ok: true, facts: [] } };
    if (path.startsWith('/api/memory/personal')) return { status: 200, json: { ok: true, facts: [] } };
    if (path === '/api/signature') return { status: 200, json: { ok: true, enabled: false, history: [] } };
    return state.onAction?.(method, path, body) ?? { status: 200, json: { ok: true } };
  };
}

test('insights-b: S16 settings, refresh, audit decision map, subscriptions and removal from extrasPanel', async t => {
  const state = {
    content: baseContent(),
    esports: {
      ok: true,
      reviewRequired: true,
      entries: [
        { at: Date.UTC(2026, 11, 17, 9, 0), decision: 'broadcast', title: 'BLG 胜出' },
        { at: Date.UTC(2026, 11, 17, 8, 30), decision: 'rejected', reason: '重复赛事跳过' },
        { at: Date.UTC(2026, 11, 17, 8, 0), decision: 'reserved', title: '发送队列中' },
      ],
    },
    candidates: { ok: true, fetchedAt: Date.UTC(2026, 11, 17, 9, 50), candidates: [] },
    onAction: (_m, path) => path === '/api/config/apply'
      ? { status: 200, json: { ok: true, requiresRestart: [] } }
      : { status: 200, json: { ok: true } },
  };
  const ui = await openCenter(t, { route: makeRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const extrasPanel = page.locator('.wh-panel', { hasText: '白饭 · 收藏 · 赛果' });
  assert.equal(await extrasPanel.getByRole('button', { name: '刷新赛果' }).count(), 0);

  const panel = page.locator('.wh-panel', { hasText: 'S16 赛事与订阅' });
  const text = await panel.innerText();
  for (const expected of [
    'BLG 3:1 晋级决赛', 'S16 赛程（北京时间 UTC+8）', '下一场：2026-12-18 19:00 BLG vs T1',
    '播报记录异常，已暂停新播报，请核对备份。', 'DSH 已接收', '拒收，额度已释放，不自动重试', '在途或结果待核对',
    'group:111 · s16 · 今日 DSH 已接收 1',
  ]) assert.ok(text.includes(expected), 'missing: ' + expected);

  await panel.getByLabel('刷新间隔（分钟）').fill('10');
  await panel.getByLabel('最多条目').fill('20');
  await panel.getByLabel('允许主动分享 S16 资讯').uncheck();
  await panel.getByRole('button', { name: '保存赛事设置' }).click();
  const cfgCall = await ui.waitForCall(c => c.path === '/api/config/apply');
  assert.deepEqual(cfgCall.body, {
    patch: {
      'simulation.esportsFeed.refreshMs': 600000,
      'simulation.esportsFeed.maxItems': 20,
      'simulation.innerLife.curiosity.sources.s16': false,
    },
  });
  await page.waitForFunction(() => /赛事设置已保存（已热更新）/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  await panel.getByRole('button', { name: '立即抓取' }).click();
  await ui.waitForCall(c => c.path === '/api/esports/refresh');
  await page.waitForFunction(() => /已开始抓取，几秒后自动刷新/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Validation guards on subscription add
  await panel.getByLabel('订阅群号').fill('bad-format');
  await panel.getByRole('button', { name: '添加订阅' }).click();
  await panel.getByText('群号格式应为 group:123456').waitFor();

  await panel.getByLabel('订阅群号').fill('group:111');
  await panel.getByRole('button', { name: '添加订阅' }).click();
  await panel.getByText('这个群已经订阅过了').waitFor();

  await panel.getByLabel('订阅群号').fill('group:333');
  await panel.getByRole('button', { name: '添加订阅' }).click();
  const addSub = await ui.waitForCall(c => c.path === '/api/config/apply' && Array.isArray(c.body?.patch?.['simulation.subscriptions']));
  assert.equal(addSub.body.patch['simulation.subscriptions'].length, 2);
  assert.deepEqual(addSub.body.patch['simulation.subscriptions'][1], {
    key: 'group:333', topic: 's16', enabled: true, maxPerDay: 2, minGapMs: 900000,
  });

  // Pause existing subscription
  await panel.locator('.wh-inb-sub').first().getByRole('button', { name: '暂停' }).click();
  const toggleSub = await ui.waitForCall(c => c.path === '/api/config/apply' && c.body?.patch?.['simulation.subscriptions']?.[0]?.enabled === false);
  assert.equal(toggleSub.body.patch['simulation.subscriptions'][0].key, 'group:111');
  assert.deepEqual(ui.errors, []);
});

test('insights-b: 主动分享 settings, S16/curiosity force triggers, candidates and draft state safety', async t => {
  const state = {
    content: baseContent({
      share: {
        ...baseContent().share,
        pendingShare: {
          draftId: 'sh-1',
          deliveryPending: true,
          target: 'group:111',
          text: '待核对的群分享草稿',
          url: 'https://example.com/draft',
          createdAt: Date.UTC(2026, 11, 17, 9, 45),
          expiresAt: Date.UTC(2026, 11, 17, 10, 45),
        },
      },
    }),
    esports: { ok: true, entries: [] },
    candidates: {
      ok: true,
      fetchedAt: Date.UTC(2026, 11, 17, 9, 55),
      candidates: [
        { source: 's16', title: 'S16 精彩瞬间', url: 'https://example.com/cand-1', publishedAt: Date.UTC(2026, 11, 17, 9, 0) },
      ],
    },
  };
  const ui = await openCenter(t, { route: makeRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const panel = page.locator('.wh-panel', { has: page.locator('h3', { hasText: /^主动分享$/ }) });
  // deliveryPending MUST NEVER offer approve
  assert.equal(await panel.getByRole('button', { name: '通过并发群' }).count(), 0);
  await panel.getByText('投递待核对，可能仍在队列中。').waitFor();
  await panel.getByText('待核对的群分享草稿').waitFor();
  await panel.getByRole('link', { name: 'S16 精彩瞬间' }).waitFor();

  await panel.getByRole('button', { name: '已核对，关闭记录' }).click();
  await panel.getByText(/关闭会取消该次分享尚未投递的排队文字/).waitFor();
  await panel.getByRole('button', { name: '确认执行' }).click();
  const revCall = await ui.waitForCall(c => c.path === '/api/inner-life/share');
  assert.deepEqual(revCall.body, { action: 'reviewed', draftId: 'sh-1' });

  // S16 force approval trigger
  await panel.getByRole('button', { name: '分享一条 S16（先审核）' }).click();
  await panel.getByText('会生成一条 S16 分享草稿并发到主人私聊审核，不会直接发群，确定吗？').waitFor();
  await panel.getByRole('button', { name: '确认执行' }).click();
  const s16Call = await ui.waitForCall(c => c.path === '/api/inner-life/run' && c.body?.preferS16 === true);
  assert.deepEqual(s16Call.body, { job: 'curiosity', force: true, preferS16: true, forceApproval: true });

  // Immediate share uses checked targets in confirm message
  await panel.getByLabel('group:222').check();
  await panel.getByRole('button', { name: '立即分享一次' }).click();
  await panel.getByText(/会立即按轮换从 group:111、group:222 里选一个群发一条真实分享，确定吗？/).waitFor();
  await panel.getByRole('button', { name: '确认执行' }).click();
  const runCall = await ui.waitForCall(c => c.path === '/api/inner-life/run' && c.body?.preferS16 === undefined);
  assert.deepEqual(runCall.body, { job: 'curiosity', force: true });

  // Guard: uncheck all targets -> error, no RPC
  await panel.getByLabel('group:111').uncheck();
  await panel.getByLabel('group:222').uncheck();
  await panel.getByRole('button', { name: '保存分享设置' }).click();
  await panel.getByText('至少选一个目标群').waitFor();
  assert.ok(!ui.calls.some(c => c.path === '/api/config/apply'));

  // Save valid target + settings
  await panel.getByLabel('group:222').check();
  await panel.getByRole('button', { name: '保存分享设置' }).click();
  const saveCall = await ui.waitForCall(c => c.path === '/api/config/apply');
  assert.deepEqual(saveCall.body.patch['simulation.innerLife.groupShare.targets'], ['group:222']);
  assert.equal(saveCall.body.patch['simulation.innerLife.groupShare.target'], 'group:222');
  assert.deepEqual(ui.errors, []);
});

test('insights-b: AI 知识分享 preview checks dryRun, deduplicates cardDataUrl, limits <=3 data: images and saves settings', async t => {
  let previewMode = 'dryRun-both';
  const state = {
    content: baseContent(),
    esports: { ok: true, entries: [] },
    candidates: { ok: true, candidates: [] },
    onAction: (_m, path, body) => {
      if (path === '/api/inner-life/ai-tips' && body?.action === 'preview') {
        if (previewMode === 'dryRun-both') {
          return {
            status: 200,
            json: {
              ok: true,
              result: {
                status: 'dryRun',
                categoryLabel: '工程',
                title: 'Speculative Decoding',
                text: '草稿模型加速推理',
                links: [
                  { title: '论文', url: 'https://example.com/paper' },
                  { title: '坏链接', url: 'javascript:alert(1)' },
                ],
                imageDataUrls: [TINY_PNG, TINY_PNG_2, TINY_PNG, TINY_PNG_2, 'https://evil.example/a.png'],
                cardDataUrl: TINY_PNG,
              },
            },
          };
        }
        return { status: 200, json: { ok: true, result: { status: 'skipped', error: '今日已达上限' } } };
      }
      return { status: 200, json: { ok: true, requiresRestart: [] } };
    },
  };
  const ui = await openCenter(t, { route: makeRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const panel = page.locator('.wh-panel', { hasText: 'AI 知识分享' });
  await panel.getByRole('button', { name: '预览一个' }).click();
  await panel.getByText('预览（未发群）').waitFor();
  await panel.getByText('草稿模型加速推理').waitFor();
  assert.equal(await panel.getByRole('link', { name: '论文' }).count(), 1);
  assert.equal(await panel.getByRole('link', { name: '坏链接' }).count(), 0);
  assert.equal(await panel.locator('img.wh-preview-image').count(), 3);

  previewMode = 'non-dryRun';
  await panel.getByRole('button', { name: '预览一个' }).click();
  await panel.getByText('预览失败：skipped：今日已达上限').first().waitFor();

  await panel.getByRole('button', { name: '立即发一条' }).click();
  await panel.getByText('确认现在往家人群发一条 AI 小知识？').waitFor();
  await panel.getByRole('button', { name: '确认执行' }).click();
  const runCall = await ui.waitForCall(c => c.path === '/api/inner-life/ai-tips' && c.body?.action === 'run');
  assert.deepEqual(runCall.body, { action: 'run' });

  await panel.getByLabel('每天最少').fill('4');
  await panel.getByLabel('每天最多').fill('2');
  await panel.getByRole('button', { name: '保存设置' }).click();
  const saveCall = await ui.waitForCall(c => c.path === '/api/config/apply');
  assert.equal(saveCall.body.patch['simulation.innerLife.aiTips.minPerDay'], 4);
  assert.equal(saveCall.body.patch['simulation.innerLife.aiTips.maxPerDay'], 4);
  assert.deepEqual(ui.errors, []);
});

test('insights-b: 分享模块 & 功能中心任务 (enabled vs paused bug, preview, edit, verify, publish, reviewed)', async t => {
  const state = {
    content: baseContent(),
    esports: { ok: true, entries: [] },
    candidates: { ok: true, candidates: [] },
    onAction: (_m, path, body) => {
      if (path === '/api/inner-life/share-modules' && body?.action === 'detail') {
        return {
          status: 200,
          json: {
            ok: true,
            module: {
              id: 'mod-ai', label: 'AI 知识模块', targets: ['group:111'],
              limits: { minPerDay: 1, maxPerDay: 3 },
              trigger: { windowStartHour: 9, windowEndHour: 22, minGapMs: 3600000 },
              facets: [{ id: 'f1', label: '前沿' }],
            },
          },
        };
      }
      if (path === '/api/inner-life/share-modules' && body?.action === 'preview') {
        return { status: 200, json: { ok: true, result: { facetLabel: '前沿', title: '模块预览标题', text: '预览内容', sourceUrl: 'https://example.com/src', imageDataUrls: [TINY_PNG] } } };
      }
      if (path === '/api/inner-life/owner-features' && body?.action === 'preview') {
        return { status: 200, json: { ok: true, preview: { text: '早安！', targetText: 'group:111', scheduleText: '每天 08:30', warnings: ['测试警告'] } } };
      }
      return { status: 200, json: { ok: true, message: '操作完成' } };
    },
  };
  const ui = await openCenter(t, { route: makeRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  // Share modules
  const smPanel = page.locator('.wh-panel', { hasText: '分享模块' });
  await smPanel.getByText('1 个模块 · 每群 8/天 · 3/小时 · 今日完成 2/8 · 另占额度 1').waitFor();
  await smPanel.getByRole('button', { name: '预览' }).click();
  await smPanel.getByText('模块预览标题').waitFor();
  await smPanel.getByRole('button', { name: '编辑' }).click();
  await smPanel.getByText(/验证状态不会被这次编辑重置/).waitFor();
  await smPanel.getByLabel('每日最多').fill('15');
  await smPanel.getByRole('button', { name: '保存' }).click();
  await smPanel.getByText(/每日最多条数须为 0 到 10 的整数/).waitFor();
  await smPanel.getByLabel('每日最多').fill('4');
  await smPanel.getByRole('button', { name: '保存' }).click();
  const editSm = await ui.waitForCall(c => c.path === '/api/inner-life/share-modules' && c.body?.action === 'edit');
  assert.equal(JSON.parse(editSm.body.configJson).limits.maxPerDay, 4);

  await smPanel.getByRole('button', { name: '验证通过' }).click();
  await ui.waitForCall(c => c.path === '/api/inner-life/share-modules' && c.body?.action === 'verify');
  await smPanel.getByRole('button', { name: '发草稿' }).click();
  const pubCall = await ui.waitForCall(c => c.path === '/api/inner-life/share-modules' && c.body?.action === 'publish');
  assert.equal(pubCall.body.draftId, 'sm-draft-1');

  // Owner features: enabled vs paused bug check
  const ofPanel = page.locator('.wh-panel', { hasText: '功能中心任务' });
  const feat1 = ofPanel.locator('.wh-inb-box', { hasText: '早安提醒' });
  const feat2 = ofPanel.locator('.wh-inb-box', { hasText: '晚安播报' });
  await feat1.getByText(/暂停/).waitFor();
  await feat1.getByRole('button', { name: '恢复' }).click();
  const resumeCall = await ui.waitForCall(c => c.path === '/api/inner-life/owner-features' && c.body?.id === 'feat-1');
  assert.deepEqual(resumeCall.body, { action: 'resume', id: 'feat-1' });

  await feat2.getByText(/· 开 ·/).waitFor();
  await feat2.getByRole('button', { name: '暂停' }).click();
  const pauseCall = await ui.waitForCall(c => c.path === '/api/inner-life/owner-features' && c.body?.id === 'feat-2');
  assert.deepEqual(pauseCall.body, { action: 'pause', id: 'feat-2' });

  await feat1.getByRole('button', { name: '预览' }).click();
  await ofPanel.getByText('测试警告').waitFor();

  await feat1.getByRole('button', { name: '编辑' }).click();
  await ofPanel.getByRole('button', { name: '保存并预览' }).click();
  const applyCall = await ui.waitForCall(c => c.path === '/api/inner-life/owner-features' && c.body?.action === 'apply');
  assert.equal(applyCall.body.confirm, true);
  assert.deepEqual(ui.errors, []);
});

test('insights-b: 空间说说 & 生活分享 settings, triggers, draft state gating and status boxes', async t => {
  const state = {
    content: baseContent({
      qzone: {
        ...baseContent().qzone,
        requireApproval: false,
        pendingDraft: {
          draftId: 'qz-1',
          previewPending: true,
          visibilityLabel: '好友',
          text: '预览中的说说草稿',
          imageName: 'cat.png',
          createdAt: Date.UTC(2026, 11, 17, 9, 40),
          expiresAt: Date.UTC(2026, 11, 17, 10, 40),
        },
      },
      lifeShare: {
        ...baseContent().lifeShare,
        pending: {
          draftId: 'ls-1',
          deliveryPending: false,
          previewPending: false,
          text: '待审生活分享内容',
          sceneLabel: '喝咖啡',
          target: 'qzone',
          visibilityLabel: '所有人',
          createdAt: Date.UTC(2026, 11, 17, 9, 42),
          expiresAt: Date.UTC(2026, 11, 17, 10, 42),
        },
      },
    }),
    esports: { ok: true, entries: [] },
    candidates: { ok: true, candidates: [] },
    onAction: () => ({ status: 200, json: { ok: true, message: '操作完成', requiresRestart: [] } }),
  };
  const ui = await openCenter(t, { route: makeRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const qzPanel = page.locator('.wh-panel', { has: page.locator('h3', { hasText: /^空间说说$/ }) });
  // previewPending must NOT show 通过并发布
  assert.equal(await qzPanel.getByRole('button', { name: '通过并发布' }).count(), 0);
  await qzPanel.getByText('改稿预览待确认').waitFor();
  await qzPanel.getByText(/好友说说 @ · 好友小A → 哈哈哈真的/).waitFor();

  // requireApproval === false -> confirm before generating
  await qzPanel.getByRole('button', { name: '立即生成一条' }).click();
  await qzPanel.getByText('当前没有开启发布前审核，这次会直接发布到空间，确定吗？').waitFor();
  await qzPanel.getByRole('button', { name: '确认执行' }).click();
  const qzRun = await ui.waitForCall(c => c.path === '/api/inner-life/run' && c.body?.job === 'qzone');
  assert.deepEqual(qzRun.body, { job: 'qzone', force: true });

  await qzPanel.getByRole('button', { name: '保存说说设置' }).click();
  const qzSave = await ui.waitForCall(c => c.path === '/api/config/apply');
  assert.equal(qzSave.body.patch['simulation.innerLife.qzone.requireApproval'], false);
  assert.equal(qzSave.body.patch['simulation.innerLife.qzone.visibility'], 1);

  const lsPanel = page.locator('.wh-panel', { has: page.locator('h3', { hasText: /^生活分享$/ }) });
  // 立即写一条 is always available even when pending draft exists
  await lsPanel.getByRole('button', { name: '立即写一条' }).click();
  const lsDraftCall = await ui.waitForCall(c => c.path === '/api/inner-life/life-share' && c.body?.action === 'draft');
  assert.deepEqual(lsDraftCall.body, { action: 'draft' });

  await lsPanel.getByText('场景：喝咖啡 · 目标：空间说说 · 所有人').waitFor();
  await lsPanel.getByText(/去买杯热可可（文字已发，贴纸未确认）/).waitFor();
  await lsPanel.getByRole('button', { name: '通过并发送' }).click();
  await lsPanel.getByText('通过后会立即发到目标群或空间，确定吗？').waitFor();
  await lsPanel.getByRole('button', { name: '确认执行' }).click();
  const lsApprove = await ui.waitForCall(c => c.path === '/api/inner-life/life-share' && c.body?.action === 'approve');
  assert.deepEqual(lsApprove.body, { action: 'approve', draftId: 'ls-1' });
  assert.deepEqual(ui.errors, []);
});
