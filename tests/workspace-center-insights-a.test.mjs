import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

function makeInsightsRoute(overrides = {}) {
  const groups = overrides.groups ?? [
    { key: 'group:100', name: '停用群', enabled: false, family: true, members: 5, top: { stageLabel: '初识' } },
    { key: 'group:200', name: '空群', enabled: true, family: false, members: 0 },
    { key: 'group:300', name: '活跃群', enabled: true, family: false, members: 2, top: { stageLabel: '熟络' } },
  ];
  const relByGroup = overrides.relByGroup ?? {
    'group:300': {
      ok: true, enabled: true,
      owner: { stageLabel: '挚友', bond: 88.5, affection: 90, trust: 85, familiarity: 80, rapport: 92 },
      context: '群友语气提示',
      rows: [{
        userId: '10001', displayName: '小张', stage: 2, stageLabel: '熟络',
        bond: 45.2, affection: 40, trust: 50, familiarity: 60, rapport: 35, interactionCount: 8,
      }],
    },
    'group:999': { ok: true, enabled: false, owner: null, context: '', rows: [] },
  };
  return (method, path, body) => {
    if (overrides.custom) {
      const hit = overrides.custom(method, path, body);
      if (hit !== undefined) return hit;
    }
    if (path === '/api/content') {
      return {
        status: 200,
        json: overrides.content ?? {
          ok: true,
          features: { signature: true },
          library: { stickers: 12, images: 5 },
          memory: { total: 10, personalCount: 2, byScope: { global: 3, group: 7 }, ftsReady: true },
          allowGroups: ['group:300'],
          esports: { title: 'S16 半决赛', kind: 'result', updatedAt: Date.now() - 60000 },
          share: { today: 1, target: 'group:300', maxPerDay: 3 },
          qzone: { today: 2, maxPerDay: 4, paused: false },
          crossChat: { groups: ['group:300'], privates: ['private:10001', 'private:10002'] },
          voiceStyle: { effective: 'dark', mode: 'auto', valence: -0.45, transport: { mode: 'opus', bitrate: '48k', normalize: true, loudness: 'loud' } },
          expression: { caps: { sendPerMinute: 15, voicePerMinute: 4, sharePerDay: 5, qzonePerDay: 3 } },
          search: { provider: 'deepseek', model: 'ds-search', configured: true, maxResults: 10, timeoutMs: 25000, maxUses: 6, baseHost: 'api.example.com' },
        },
      };
    }
    if (path === '/api/relationships/summary') return { status: 200, json: { ok: true, groups } };
    if (path.startsWith('/api/relationships?')) {
      const key = decodeURIComponent(path.split('key=')[1] || '');
      return { status: 200, json: relByGroup[key] ?? { ok: true, enabled: true, owner: null, rows: [] } };
    }
    if (path.startsWith('/api/relationships/timeline?')) {
      return {
        status: 200,
        json: overrides.timeline ?? {
          ok: true,
          events: [
            { at: Date.UTC(2026, 11, 1, 10, 0), type: 'stage', stageFromLabel: '初识', stageToLabel: '熟络' },
            { at: Date.UTC(2026, 11, 1, 11, 0), type: 'manual', reason: '手动调整', affection: 5, trust: -2, actor: 'owner' },
          ],
        },
      };
    }
    if (path === '/api/relationships/set') return { status: 200, json: { ok: true } };
    if (path === '/api/relationships/reset') return { status: 200, json: { ok: true } };
    if (path === '/api/relationships/group-toggle') return { status: 200, json: { ok: true, enabled: body.enabled } };
    if (path === '/api/signature') {
      return {
        status: 200,
        json: overrides.signature ?? {
          ok: true, enabled: true, requireApproval: true, minIntervalHours: 4, maxIntervalHours: 8,
          nextAt: Date.UTC(2026, 11, 2, 12, 0), dryRun: true, maxChars: 60,
          lastText: '旧签名', preview: '预览签名',
          pending: { text: '待审草稿签名', expiresAt: Date.UTC(2026, 11, 2, 18, 0) },
          history: [
            { at: Date.UTC(2026, 11, 1), text: '历史一' },
            { at: Date.UTC(2026, 10, 30), text: '历史二' },
            { at: Date.UTC(2026, 10, 29), text: '历史三' },
            { at: Date.UTC(2026, 10, 28), text: '历史四' },
            { at: Date.UTC(2026, 10, 27), text: '历史五' },
            { at: Date.UTC(2026, 10, 26), text: '历史六' },
          ],
        },
      };
    }
    if (path === '/api/signature/preview') return { status: 200, json: { ok: true, text: '新生成的签名' } };
    if (path === '/api/signature/apply') return { status: 200, json: { ok: true } };
    if (path.startsWith('/api/daily-report/preview?')) {
      return {
        status: 200,
        json: overrides.dailyReport ?? { ok: true, enabled: true, at: '21:30', stats: { human: 42 }, text: '今日群聊热闹非凡' },
      };
    }
    if (path === '/api/config/apply') return { status: 200, json: { ok: true, requiresRestart: [] } };
    if (path === '/api/search/test') {
      return {
        status: 200,
        json: {
          ok: true, provider: 'deepseek', fallbackFrom: 'auto', note: '已回退',
          results: [{ title: '结果一', url: 'https://example.com/1', snippet: '摘要内容' }],
        },
      };
    }
    if (path.startsWith('/api/memory/facts')) {
      return {
        status: 200,
        json: overrides.facts ?? {
          ok: true,
          facts: [
            { id: 7, scope: 'group', source: 'auto', topic: '饮食', fact: '爱吃火锅', weight: 3, lastSeenAt: Date.UTC(2026, 11, 1, 9, 0) },
          ],
        },
      };
    }
    if (path.startsWith('/api/memory/personal')) {
      if (method === 'GET') return { status: 200, json: { ok: true, facts: [{ id: 12, topic: '习惯', fact: '早睡', lastSeenAt: Date.UTC(2026, 11, 1) }] } };
      return { status: 200, json: { ok: true } };
    }
    if (path === '/api/rice') {
      return { status: 200, json: overrides.rice ?? { ok: true, enabled: true, label: '吃饱了', used: 1200, allowance: 5000, bonusTokens: 300, pokes: 2 } };
    }
    if (path === '/api/stickers/pending') {
      return {
        status: 200,
        json: overrides.stickers ?? {
          ok: true, count: 1,
          items: [{ at: Date.UTC(2026, 11, 1, 12, 0), attempts: 2, lastProblem: '网络超时' }],
        },
      };
    }
    if (path === '/api/esports/broadcasts?limit=15') return { status: 200, json: { ok: true, enabled: true, count: 0, unconfirmed: 0, entries: [] } };
    if (path === '/api/outer-world/status') {
      return {
        status: 200,
        json: overrides.outer ?? {
          ok: true, enabled: true, quota: { items: 1, tokens: 120 }, limits: { maxItemsPerDay: 2 }, noteCount: 4,
          reading: [{ title: '海底两万里', chaptersTotal: 10, chapterIndex: 1, percent: 20, done: false }],
          readingToday: { items: 1, chars: 1500 },
          subtitle: { ok: true, version: '2026.1' },
          circuit: { fails: 1, openedAt: Date.UTC(2026, 11, 1) },
        },
      };
    }
    if (path.startsWith('/api/outer-world/notes')) {
      return { status: 200, json: { ok: true, notes: [{ id: 'abcd1234ef', at: Date.UTC(2026, 11, 1, 15, 0), title: '海底两万里', summary: '遇到巨型章鱼' }] } };
    }
    if (path === '/api/outer-world/run') return { status: 200, json: overrides.outerRun ?? { ok: true, enabled: true, note: { title: '沙丘' } } };
    if (path === '/api/outer-world/stop') return { status: 200, json: { ok: true, cleared: 3 } };
    if (path === '/api/blacklist') {
      if (method === 'GET') {
        return {
          status: 200,
          json: {
            ok: true, enabled: true, count: 2,
            entries: [
              { qq: '10001', name: '小明', origin: 'auto', reason: '', at: Date.UTC(2026, 11, 1) },
              { qq: '10002', name: '', origin: 'owner', reason: '刷屏', at: Date.UTC(2026, 11, 1) },
            ],
          },
        };
      }
      return { status: 200, json: { ok: true } };
    }
    if (path === '/api/inner-life/candidates') return { status: 200, json: { ok: true, candidates: [] } };
    if (path === '/api/inner-life/status') return { status: 200, json: { ok: true, status: { state: 'idle' } } };
    return undefined;
  };
}

test('insights-a: relationPanel covers defaults, labels, note/reason prefill, timeline, reset, and custom key', async t => {
  const ui = await openCenter(t, { route: makeInsightsRoute() });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');
  const panel = page.locator('.wh-panel', { hasText: '群友关系' }).first();

  // Default picks enabled && members > 0 (group:300), skipping disabled/empty groups
  const keyInput = panel.getByLabel('群会话 key');
  assert.equal(await keyInput.inputValue(), 'group:300');
  const optTexts = await panel.locator('select[aria-label="选择群"] option').allInnerTexts();
  assert.ok(optTexts[0].includes('停用群 · 家人群·默认排除 · 已关闭 · 5 人 · 初识'));
  assert.ok(optTexts[2].includes('活跃群 · 2 人 · 熟络'));

  const text = await panel.innerText();
  assert.ok(text.includes('与主人：挚友 · 羁绊 88.5 · 好感 90 / 信任 85 / 熟悉 80 / 默契 92'));
  assert.ok(text.includes('注入预览：\n群友语气提示'));
  assert.ok(text.includes('1 位群友'));

  // Inline row prefill & save sends note + reason + Math.round numbers
  const row = panel.locator('tbody tr').first();
  assert.equal(await row.locator('input[aria-label="备注"]').inputValue(), '小张');
  assert.equal(await row.locator('input[aria-label="好感"]').inputValue(), '40');
  await row.locator('input[aria-label="备注"]').fill('张同学');
  await row.locator('input[aria-label="调整理由"]').fill('一起打游戏');
  await row.locator('input[aria-label="好感"]').fill('48');
  await row.getByRole('button', { name: '保存' }).click();
  const saved = await ui.waitForCall(c => c.path === '/api/relationships/set');
  assert.deepEqual(saved.body, {
    key: 'group:300', userId: '10001', note: '张同学', reason: '一起打游戏',
    affection: 48, trust: 50, familiarity: 60, rapport: 35,
  });
  await page.waitForFunction(() => /已保存/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // Timeline formatting
  await row.getByRole('button', { name: '时间线' }).click();
  await panel.getByText('时间线（最近 2 条）').waitFor();
  const tlText = await panel.innerText();
  assert.ok(tlText.includes('阶段：初识 → 熟络'));
  assert.ok(tlText.includes('手动调整 · 好感 +5 / 信任 -2 · owner'));

  // Reset confirm wording
  await row.getByRole('button', { name: '重置' }).click();
  await panel.getByText('重置会删除该群友的全部关系事件与数值，确定？').waitFor();
  await row.getByRole('button', { name: '确认执行' }).click();
  const resetCall = await ui.waitForCall(c => c.path === '/api/relationships/reset');
  assert.deepEqual(resetCall.body, { key: 'group:300', userId: '10001' });

  // Free-text key input & empty/ownerless state
  await keyInput.fill('group:999');
  await panel.getByRole('button', { name: '读取' }).click();
  await ui.waitForCall(c => c.path === '/api/relationships?key=group%3A999');
  await panel.getByText('主人关系：未配置 ownerQQ').waitFor();
  await panel.getByText('还没有关系数据').waitFor();
  await panel.getByText('群里有互动后会自动累积。').waitFor();
  assert.deepEqual(ui.errors, []);
});

test('insights-a: signaturePanel and reportPanel match prefill, limits, status, and preview parity', async t => {
  const ui = await openCenter(t, { route: makeInsightsRoute() });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const sigPanel = page.locator('.wh-panel', { hasText: '个性签名' }).first();
  const sigInput = sigPanel.locator('input[type="text"]');
  assert.equal(await sigInput.inputValue(), '待审草稿签名');
  assert.equal(await sigInput.getAttribute('maxlength'), '60');
  const sigText = await sigPanel.innerText();
  assert.match(sigText, /待主人审核 · .* 过期/);
  assert.ok(sigText.includes('待审草稿：待审草稿签名'));
  assert.ok(sigText.includes('「历史五」'));
  assert.ok(!sigText.includes('「历史六」'), 'history must show only last 5');

  await sigPanel.getByRole('button', { name: '换一句' }).click();
  await ui.waitForCall(c => c.path === '/api/signature/preview');
  assert.equal(await sigInput.inputValue(), '新生成的签名');
  await sigPanel.getByText('已换一句，可编辑后点「立即更新」').waitFor();

  await sigInput.fill('  自定义签名  ');
  await sigPanel.getByRole('button', { name: '立即更新' }).click();
  const applyCall = await ui.waitForCall(c => c.path === '/api/signature/apply');
  assert.deepEqual(applyCall.body, { text: '自定义签名' });

  const drPanel = page.locator('.wh-panel', { hasText: '群日报预览' }).first();
  assert.match(await drPanel.innerText(), /simulation\.dailyReport/);
  assert.equal(await drPanel.getByLabel('群日报会话 key').inputValue(), 'group:300');
  await drPanel.getByLabel('群日报会话 key').fill('group:888');
  await drPanel.getByRole('button', { name: '生成预览' }).click();
  await ui.waitForCall(c => c.path === '/api/daily-report/preview?key=group%3A888');
  await drPanel.getByText('已开启 · 每天 21:30 · 群消息 42 条').waitFor();
  await drPanel.getByText('今日群聊热闹非凡').waitFor();
  assert.deepEqual(ui.errors, []);
});

test('insights-a: contentPanel covers all 9 tiles, webSearch settings/test, and memory filter/add/clear', async t => {
  const ui = await openCenter(t, { route: makeInsightsRoute() });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const panel = page.locator('.wh-panel', { hasText: '搜索与记忆' }).first();
  const panelText = await panel.innerText();
  for (const label of ['S16 资讯', '今日分享', '空间说说', '跨会话记忆', '联网搜索', '资源库', '跨会话', '声线', '表达上限']) {
    assert.ok(panelText.includes(label), 'missing tile: ' + label);
  }
  assert.ok(panelText.includes('黑化'));
  assert.ok(panelText.includes('Opus 48k'));
  assert.ok(panelText.includes('15/分'));
  assert.ok(panelText.includes('1 群 / 2 好友'));
  assert.ok(panelText.includes('provider：deepseek · model：ds-search · 凭据：已配置'));
  assert.ok(panelText.includes('端点 api.example.com'));
  assert.ok(panelText.includes('FTS5 正常'));
  assert.ok(panelText.includes('[group/auto] #7 饮食：爱吃火锅（提到 3 次）'));

  // Web search empty guard
  await panel.getByRole('button', { name: '测试搜索' }).click();
  await panel.getByText('先输入搜索词').waitFor();
  assert.ok(!ui.calls.some(c => c.path === '/api/search/test'));

  // Web search test with clickable link
  await panel.getByLabel('联网搜索测试').fill('鲸鱼');
  await panel.getByRole('button', { name: '测试搜索' }).click();
  const testCall = await ui.waitForCall(c => c.path === '/api/search/test');
  assert.deepEqual(testCall.body, { query: '鲸鱼' });
  await panel.getByText('provider=deepseek（回退自 auto） · 已回退').waitFor();
  const link = panel.locator('a', { hasText: '结果一' });
  assert.equal(await link.getAttribute('href'), 'https://example.com/1');

  // Web search settings save
  await panel.getByLabel('Provider').selectOption('bing');
  await panel.getByLabel('模型').fill('bing-v1');
  await panel.getByLabel('超时（秒）').fill('40');
  await panel.getByRole('button', { name: '保存搜索设置' }).click();
  const cfgCall = await ui.waitForCall(c => c.path === '/api/config/apply');
  assert.deepEqual(cfgCall.body, {
    patch: {
      'webSearch.provider': 'bing',
      'webSearch.model': 'bing-v1',
      'webSearch.maxResults': 10,
      'webSearch.timeoutMs': 40000,
      'webSearch.maxUses': 6,
    },
  });

  // Memory filter & keyword search
  await panel.getByLabel('记忆范围').selectOption('group');
  await panel.getByLabel('搜索长期记忆').fill('火锅');
  await panel.getByRole('button', { name: '搜索', exact: true }).click();
  await ui.waitForCall(c => c.path === '/api/memory/facts?query=%E7%81%AB%E9%94%85&scope=group');

  // Personal memory empty guard, add, delete confirm, clear confirm
  await panel.getByRole('button', { name: '添加记忆' }).click();
  await panel.getByText('先写要记住的内容').waitFor();
  assert.ok(!ui.calls.some(c => c.path === '/api/memory/personal' && c.method === 'POST'));

  await panel.getByLabel('主题').fill('喜好');
  await panel.getByLabel('新记忆').fill('喜欢喝茶');
  await panel.getByRole('button', { name: '添加记忆' }).click();
  const addCall = await ui.waitForCall(c => c.path === '/api/memory/personal' && c.method === 'POST');
  assert.deepEqual(addCall.body, { fact: '喜欢喝茶', topic: '喜好' });

  await panel.getByRole('button', { name: '删除' }).first().click();
  await panel.getByText('删除这条跨会话记忆？').waitFor();
  await panel.getByRole('button', { name: '确认执行' }).click();
  const delCall = await ui.waitForCall(c => c.path === '/api/memory/personal/delete');
  assert.deepEqual(delCall.body, { id: 12 });

  await panel.getByRole('button', { name: '清空跨会话记忆' }).click();
  await panel.getByText('清空所有私聊/群聊共享的跨会话记忆？').waitFor();
  assert.deepEqual(ui.errors, []);
});

test('insights-a: extrasPanel (rice/pending/outer-world) and blacklistPanel match parity', async t => {
  const ui = await openCenter(t, { route: makeInsightsRoute() });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const extras = page.locator('.wh-panel', { hasText: '白饭 · 收藏 · 赛果' }).first();
  const extrasText = await extras.innerText();
  assert.ok(extrasText.includes('当前档位：吃饱了'));
  assert.ok(extrasText.includes('今日已用 1200 / 口粮 5000 tokens · 加饭 300（被拍 2 次）'));
  assert.ok(extrasText.includes('待补 1 条'));
  assert.ok(extrasText.includes('尝试 2 次 · 网络超时'));
  assert.ok(extrasText.includes('已开启 · 今日 1/2 条 · 120 tokens · 最近 4 条'));
  assert.ok(extrasText.includes('她在读《海底两万里》 · 第 2 / 10 章 · 20%'));
  assert.ok(extrasText.includes('今日 1 条见闻 · 读了 1500 字'));
  assert.ok(extrasText.includes('字幕依赖：yt-dlp 2026.1 · 熔断：1 次（已熔断）'));
  assert.ok(extrasText.includes('[abcd1234]'));
  assert.ok(extrasText.includes('看了《海底两万里》：遇到巨型章鱼'));

  await extras.getByRole('button', { name: '立即出门' }).click();
  await ui.waitForCall(c => c.path === '/api/outer-world/run');
  await page.waitForFunction(() => /看完了《沙丘》/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  await extras.getByRole('button', { name: '停止出门' }).click();
  await extras.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/outer-world/stop');
  await page.waitForFunction(() => /已停止出门并清空 3 个排队任务/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  const blPanel = page.locator('.wh-panel', { hasText: '拉黑名单' }).first();
  const blText = await blPanel.innerText();
  assert.ok(blText.includes('2 人'));
  assert.ok(blText.includes('不再回复、也不记他们的消息'));
  assert.ok(blText.includes('10001（小明）'));
  assert.ok(blText.includes('她自行拉黑'));
  assert.ok(blText.includes('没有原因'));
  assert.ok(blText.includes('你下令'));
  assert.deepEqual(ui.errors, []);
});

test('insights-a: disabled, empty, and error states match old console wording', async t => {
  const ui = await openCenter(t, {
    route: makeInsightsRoute({
      content: {
        ok: true, features: { signature: false }, library: {}, allowGroups: [],
        memory: { total: 0, personalCount: 0, ftsReady: false },
        search: { provider: 'auto', configured: false },
      },
      signature: {
        ok: true, enabled: false, requireApproval: false, minIntervalHours: 2, maxIntervalHours: 6,
        nextAt: 0, dryRun: false, maxChars: 60, lastText: '最后签名', history: [], lastError: '',
      },
      dailyReport: { ok: false, error: '该群无消息' },
      rice: { ok: true, enabled: false },
      stickers: { ok: true, count: 0, items: [] },
      outer: { ok: true, enabled: false },
      outerRun: { ok: true, enabled: false },
      custom: (method, path) => {
        if (path === '/api/search/test') return { status: 200, json: { ok: true, provider: 'bing', results: [] } };
        return undefined;
      },
    }),
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊洞察');

  const relPanel = page.locator('.wh-panel', { hasText: '群友关系' }).first();
  await relPanel.getByLabel('本群启用关系').uncheck();
  await ui.waitForCall(c => c.path === '/api/relationships/group-toggle');
  await page.waitForFunction(() => /本群关系已关闭/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  const sigPanel = page.locator('.wh-panel', { hasText: '个性签名' }).first();
  assert.equal(await sigPanel.locator('input[type="text"]').inputValue(), '最后签名');
  const sigText = await sigPanel.innerText();
  assert.ok(sigText.includes('总开关已关闭 · 自动发布 · 间隔 2–6h · 下次 未安排'));
  assert.ok(sigText.includes('还没有更新记录'));

  const drPanel = page.locator('.wh-panel', { hasText: '群日报预览' }).first();
  await drPanel.getByRole('button', { name: '生成预览' }).click();
  await drPanel.getByText('生成失败：该群无消息').waitFor();

  const contentPanel = page.locator('.wh-panel', { hasText: '搜索与记忆' }).first();
  assert.ok((await contentPanel.innerText()).includes('FTS 降级为 LIKE'));
  await contentPanel.getByLabel('联网搜索测试').fill('无结果');
  await contentPanel.getByRole('button', { name: '测试搜索' }).click();
  await contentPanel.getByText('没有返回结果').waitFor();

  const extras = page.locator('.wh-panel', { hasText: '白饭 · 收藏 · 赛果' }).first();
  const extrasText = await extras.innerText();
  assert.ok(extrasText.includes('未开启（功能控制里打开「白饭余额感知」后可用）'));
  assert.ok(extrasText.includes('队列为空'));
  assert.ok(extrasText.includes('（没有待补收藏）'));
  assert.ok(extrasText.includes('未开启（默认关闭）'));
  assert.ok(extrasText.includes('未开启：不采集、不注入提示、不排任务。'));
  assert.ok(extrasText.includes('在「功能控制」打开主开关后可用。'));

  await extras.getByRole('button', { name: '立即出门' }).click();
  await page.waitForFunction(() => /未开启：先在功能控制里打开「出门见闻」/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.deepEqual(ui.errors, []);
});
