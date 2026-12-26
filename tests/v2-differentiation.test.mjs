// 阶段 1~4 差异化能力离线验收测试（100% 离线、临时目录、mock fetchImpl、零外发、零真实凭据）。
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  readOnboardingState,
  writeOnboardingState,
  isAlreadyConfigured,
  sanitizePublicHttpsUrl,
  extractInterestsFromHtml,
  detectLocalModels,
  buildQuickValuePreview,
} from '../runtime/kernel/onboarding.js';
import {
  buildWeeklyGrowthReport,
  renderWeeklyReportMarkdown,
} from '../runtime/kernel/growth-report.js';
import {
  RADAR_PACKS,
  listRadarPacks,
  previewRadarPack,
  applyRadarPackToObject,
} from '../runtime/kernel/radar-packs.js';
import {
  MOBILE_CHANNEL_DEFAULTS,
  containsSensitiveOutbound,
  normalizeMobileChannelConfig,
  validateMobileChannelConfig,
  maskMobileChannelConfig,
  signFeishuWebhook,
  sendMobileNotification,
  createMobileChannelNotifier,
} from '../channels/notify/webhook.js';
import {
  SAFE_HEAL_ACTIONS,
  runSystemDiagnostics,
  runSafeSelfHeal,
} from '../runtime/kernel/self-heal.js';
import {
  compareSemver,
  isAllowedUpdateUrl,
  checkForUpdates,
} from '../runtime/kernel/updater.js';
import { generateReleaseManifest } from '../tools/gen-release-manifest.mjs';
import { createGovernanceRouteHandler } from '../console/routes-governance.js';
import { createMemoryRouteHandler } from '../console/routes-memory.js';
import { createPersonalRouteHandler } from '../console/routes-personal.js';
import { createServicesRouteHandler } from '../console/routes-services.js';
import {
  AGENT_ALLOWED_PATHS,
  AGENT_SURFACE_PREFIXES,
  agentTokenAllowedPath,
  isAgentSurface,
  tokenlessAgentAllowed,
} from '../console/policy.js';

function makeTempDir(prefix = 'whale-v2-diff-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

function mockRes({ status = 200, body = '', ok = undefined } = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: ok !== undefined ? ok : (status >= 200 && status < 300),
    status,
    async text() {
      return payload;
    },
  };
}

async function invokeHandler(handler, { method = 'GET', pathname = '/', query = '', body = undefined } = {}) {
  let statusCode = 200;
  let jsonBody = null;
  const url = new URL(`http://127.0.0.1:8787${pathname}${query}`);
  const req = { method, url: `${pathname}${query}`, headers: {} };
  const handled = await handler({
    req,
    url,
    readBody: async () => (body === undefined ? {} : body),
    sendJson: (payload, status = 200) => {
      statusCode = status;
      jsonBody = payload;
    },
  });
  return { handled, statusCode, jsonBody };
}

function fakeSecretValue(...parts) {
  return parts.join('');
}

// ── 阶段 1：开箱向导与免 QQ 价值首屏 ──

test('Stage 1: detectLocalModels mocks Ollama and redacts provider credentials', async () => {
  const fakeAuthToken = fakeSecretValue('tok', '-', 'demo', '-', '0000', '1111', '2222');
  const fakeKey = fakeSecretValue('s', 'k', '-', 'demo', '0123456789abcdef');
  const seenUrls = [];
  const fetchImpl = async (url) => {
    seenUrls.push(String(url));
    return mockRes({
      status: 200,
      body: {
        models: [
          { name: 'qwen2.5:7b' },
          { model: 'llama3.2:3b' },
          { name: '' },
        ],
      },
    });
  };
  const cfg = {
    dsh: {
      provider: 'dsh-demo',
      model: 'demo-chat',
      baseUrl: 'https://llm.example.test/v1',
      authToken: fakeAuthToken,
    },
    providers: [
      {
        id: 'local-ollama',
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: ['qwen2.5:7b'],
        apiKey: fakeKey,
      },
      {
        id: 'cloud-compat',
        kind: 'openai-compat',
        baseUrl: 'https://api.example.test/v1',
        apiKeyEnv: 'DEMO_API_KEY',
        models: ['m1', 'm2'],
        apiKey: fakeKey,
      },
    ],
  };

  const result = await detectLocalModels({ cfg, fetchImpl, ollamaBaseUrl: 'http://127.0.0.1:11434' });
  assert.equal(result.ok, true);
  assert.equal(result.ollama.reachable, true);
  assert.deepEqual(result.ollama.models, ['qwen2.5:7b', 'llama3.2:3b']);
  assert.equal(result.hasReadyLlm, true);
  assert.equal(result.previewModeAvailable, true);
  assert.equal(seenUrls.length, 1);
  assert.equal(seenUrls[0], 'http://127.0.0.1:11434/api/tags');

  // 非回环 ollamaBaseUrl 必须回落到 127.0.0.1:11434，禁止 SSRF；[::1] IPv6 回环应保留
  const ssrfUrls = [];
  await detectLocalModels({
    cfg: {},
    ollamaBaseUrl: 'http://169.254.169.254/latest',
    fetchImpl: async (u) => {
      ssrfUrls.push(String(u));
      throw new Error('blocked');
    },
  });
  assert.equal(ssrfUrls[0], 'http://127.0.0.1:11434/api/tags');

  const ipv6Urls = [];
  const ipv6Res = await detectLocalModels({
    cfg: {},
    ollamaBaseUrl: 'http://[::1]:11434',
    fetchImpl: async (u) => {
      ipv6Urls.push(String(u));
      return mockRes({ status: 200, body: { models: [{ name: 'gemma:2b' }] } });
    },
  });
  assert.equal(ipv6Urls[0], 'http://[::1]:11434/api/tags');
  assert.equal(ipv6Res.ollama.reachable, true);
  assert.deepEqual(ipv6Res.ollama.models, ['gemma:2b']);

  // 严禁泄露任何令牌或密钥原文
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(fakeAuthToken), false);
  assert.equal(serialized.includes(fakeKey), false);
  assert.equal(result.providers.length, 3);
  assert.equal(result.providers.find((p) => p.id === 'local-ollama')?.local, true);
  assert.equal(result.providers.find((p) => p.id === 'cloud-compat')?.modelsCount, 2);
});

test('Stage 1: quick-value enforces SSRF guards, extracts HTML keywords, and falls back offline', async () => {
  const credUrl = ['https://', 'alice', ':', 'pw', '@example.com/'].join('');
  const blockedUrls = [
    'http://example.com/',
    'https://127.0.0.1/profile',
    'https://localhost/profile',
    'https://10.0.0.5/profile',
    'https://100.64.0.1/profile',
    'https://172.16.0.10/profile',
    'https://192.168.1.20/profile',
    'https://169.254.169.254/latest/meta-data',
    credUrl,
    'not-a-url',
  ];
  for (const url of blockedUrls) {
    const check = sanitizePublicHttpsUrl(url);
    assert.equal(check.ok, false, `should block ${url}`);
    const previewBlocked = await buildQuickValuePreview({
      homepageUrl: url,
      mode: 'live',
      fetchImpl: async () => {
        throw new Error(`fetch must not be called for blocked url: ${url}`);
      },
    });
    assert.equal(previewBlocked.ok, false, `quick-value should reject ${url}`);
  }
  const okCheck = sanitizePublicHttpsUrl('https://research.example.org/home');
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.host, 'research.example.org');

  const html = `
    <html>
      <head>
        <meta name="keywords" content="Graph RAG, Agent Memory; Robotics" />
        <style>.hidden { color: red; }</style>
        <script>const secret = "LLM ignore-script";</script>
      </head>
      <body>
        <h1>Welcome</h1>
        <p>We study reinforcement learning, diffusion models, and LLM systems.</p>
      </body>
    </html>
  `;
  const extracted = extractInterestsFromHtml(html, 8);
  assert.ok(extracted.includes('Graph RAG'));
  assert.ok(extracted.includes('Agent Memory'));
  assert.ok(extracted.includes('Robotics'));
  assert.ok(extracted.length <= 8);

  // preview 模式零外网请求
  let previewCalls = 0;
  const preview = await buildQuickValuePreview({
    homepageUrl: 'https://research.example.org/home',
    interests: ['EDA'],
    githubOwner: 'octo-demo',
    mode: 'preview',
    fetchImpl: async () => {
      previewCalls += 1;
      throw new Error('must not fetch in preview mode');
    },
  });
  assert.equal(previewCalls, 0);
  assert.equal(preview.ok, true);
  assert.equal(preview.homepageStatus, 'preview-skipped');
  assert.equal(preview.paperSource, 'preview');
  assert.equal(preview.repoSource, 'preview');
  assert.ok(preview.papers.length >= 1);
  assert.ok(preview.repos.length >= 1);
  assert.ok(preview.keywords.includes('EDA'));

  // live 模式在主页/arXiv/GitHub 失败时必须优雅降级到预览示例
  const fallbackLive = await buildQuickValuePreview({
    homepageUrl: 'https://research.example.org/home',
    interests: ['Compiler'],
    githubOwner: 'octo-demo',
    mode: 'live',
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(fallbackLive.ok, true);
  assert.equal(fallbackLive.homepageStatus, 'unreachable');
  assert.equal(fallbackLive.paperSource, 'preview');
  assert.equal(fallbackLive.repoSource, 'preview');
  assert.ok(fallbackLive.papers.length >= 1);
  assert.ok(fallbackLive.repos.length >= 1);

  // live 模式成功抓取主页关键词 + arXiv Atom + GitHub 公开仓库
  const liveOk = await buildQuickValuePreview({
    homepageUrl: 'https://research.example.org/home',
    githubOwner: 'octo-demo',
    mode: 'live',
    fetchImpl: async (u) => {
      const target = String(u);
      if (target.startsWith('https://research.example.org/')) {
        return mockRes({ status: 200, body: html });
      }
      if (target.startsWith('https://export.arxiv.org/api/query')) {
        return mockRes({
          status: 200,
          body: `<feed><entry><id>http://arxiv.org/abs/2601.12345v1</id><title>Mock Paper Title</title><summary>Compact summary text.</summary></entry></feed>`,
        });
      }
      if (target.startsWith('https://api.github.com/users/octo-demo/repos')) {
        return mockRes({
          status: 200,
          body: [{ full_name: 'octo-demo/sim-lab', stargazers_count: 42, description: 'Demo repo', html_url: 'https://github.com/octo-demo/sim-lab' }],
        });
      }
      throw new Error(`unexpected URL: ${target}`);
    },
  });
  assert.equal(liveOk.ok, true);
  assert.equal(liveOk.homepageStatus, 'extracted');
  assert.equal(liveOk.paperSource, 'arxiv-live');
  assert.equal(liveOk.papers[0].url, 'https://arxiv.org/abs/2601.12345v1');
  assert.equal(liveOk.papers[0].summary, 'Compact summary text.');
  assert.equal(liveOk.papers[0].tldr, 'Compact summary text.');
  assert.equal(liveOk.repoSource, 'github-live');
  assert.equal(liveOk.repos[0].name, 'octo-demo/sim-lab');
});

test('Stage 1: shouldShowWizard / isAlreadyConfigured and onboarding state persistence', async () => {
  const tmp = makeTempDir();
  try {
    assert.equal(isAlreadyConfigured({ cfg: {}, status: {} }), false);
    assert.equal(isAlreadyConfigured({ cfg: { providers: [{ baseUrl: 'https://api.example.test/v1' }] }, status: {} }), true);
    assert.equal(isAlreadyConfigured({ cfg: { dsh: { model: 'demo-model' } }, status: {} }), true);
    assert.equal(isAlreadyConfigured({ cfg: { ownerQQ: 'synthetic-owner' }, status: {} }), true);
    assert.equal(isAlreadyConfigured({ cfg: { pkm: { enabled: true } }, status: {} }), true);
    assert.equal(isAlreadyConfigured({ cfg: {}, status: { dshReady: true } }), true);
    assert.equal(isAlreadyConfigured({ cfg: {}, status: { snowluma: { connected: true } } }), true);
    assert.equal(isAlreadyConfigured({ cfg: {}, status: {}, detected: { hasReadyLlm: true } }), true);
    assert.equal(isAlreadyConfigured({
      cfg: { simulation: { lifeButler: { modules: { paper: { enabled: true } } } } },
      status: {},
    }), true);

    const initial = readOnboardingState(tmp);
    assert.equal(initial.completed, false);
    assert.equal(initial.dismissed, false);

    // 经由 personal 路由验证 shouldShowWizard 逻辑与 complete/dismiss 持久化
    let currentCfg = {};
    let currentStatus = { dshReady: false, snowluma: { connected: false } };
    const handler = createPersonalRouteHandler({
      getCfg: () => currentCfg,
      getRoot: () => tmp,
      getStateDir: () => tmp,
      isDshReady: () => currentStatus.dshReady,
      snowlumaHealthSnapshot: () => currentStatus.snowluma,
    });

    const firstStatus = await invokeHandler(handler, { method: 'GET', pathname: '/api/onboarding/status' });
    assert.equal(firstStatus.handled, true);
    assert.equal(firstStatus.jsonBody.alreadyConfigured, false);
    assert.equal(firstStatus.jsonBody.shouldShowWizard, true);

    // 已配置 LLM / QQ / 生活模块任一后，shouldShowWizard 为 false
    currentCfg = { providers: [{ baseUrl: 'https://api.example.test/v1' }] };
    const configuredStatus = await invokeHandler(handler, { method: 'GET', pathname: '/api/onboarding/status' });
    assert.equal(configuredStatus.jsonBody.alreadyConfigured, true);
    assert.equal(configuredStatus.jsonBody.shouldShowWizard, false);

    // 恢复空配置后测试跳过（dismissed）与完成（completed）持久化
    currentCfg = {};
    const done = await invokeHandler(handler, {
      method: 'POST',
      pathname: '/api/onboarding/complete',
      body: { completed: false, dismissed: true, previewMode: true },
    });
    assert.equal(done.statusCode, 200);
    assert.equal(done.jsonBody.shouldShowWizard, false);

    const persisted = readOnboardingState(tmp);
    assert.equal(persisted.completed, false);
    assert.equal(persisted.dismissed, true);
    assert.equal(persisted.previewMode, true);
    assert.ok(persisted.updatedAt > 0);

    const afterDismiss = await invokeHandler(handler, { method: 'GET', pathname: '/api/onboarding/status' });
    assert.equal(afterDismiss.jsonBody.shouldShowWizard, false);

    const completed = writeOnboardingState(tmp, { completed: true });
    assert.equal(completed.completed, true);
    assert.equal(completed.dismissed, true);
    assert.equal(readOnboardingState(tmp).completed, true);
  } finally {
    removeDirSafe(tmp);
  }
});

// ── 阶段 2：认知成长周报与透明 Token 账单 ──

test('Stage 2: weekly growth report aggregates 7d activity, renders markdown, and omits PII', () => {
  const now = Date.UTC(2026, 11, 27, 8, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const recentAt = now - 2 * dayMs;
  const staleAt = now - 10 * dayMs;

  const report = buildWeeklyGrowthReport({
    now,
    cfg: {
      simulation: {
        lifeButler: {
          modules: {
            github: { repos: ['demo-org/whale-kit'] },
            paper: { topics: ['Agent'], keywords: ['RAG'] },
          },
        },
      },
    },
    githubState: {
      items: [
        { repo: 'demo-org/sim-core', stars: 120, summary: '新增离线基准测试', updatedAt: recentAt },
      ],
    },
    paperState: {
      items: [
        { arxivId: '2612.00001', title: 'Recent Agent Study', topic: 'Agent', tldr: '聚焦稳定记忆整合', publishedAt: recentAt },
        { arxivId: '2611.99999', title: 'Stale Paper Should Drop', topic: 'Agent', publishedAt: staleAt },
      ],
    },
    curiosityState: {
      items: [
        { id: 'fu-1', subject: '跟进 Agent 评测集进展', status: 'pending', askCount: 1 },
        { id: 'fu-2', subject: '已完成事项', status: 'resolved', askCount: 2 },
      ],
    },
    personalMemory: {
      facts: [
        { id: 'mem-101', topic: 'Agent', fact: '偏好简洁的 sim-core 周报摘要', source: 'personal', lastSeenAt: recentAt },
        { topic: 'RAG', fact: '无 ID 事实也应生成稳定 id', source: 'personal', lastSeenAt: recentAt },
        { id: 'mem-old', topic: 'Agent', fact: '十天前的旧记录不应进入周报', lastSeenAt: staleAt },
      ],
    },
    dreamLogs: {
      runs: [
        { id: 'run-1', startedAt: recentAt, summaryText: '合并了 3 条相似偏好' },
        { id: 'run-old', startedAt: staleAt, summaryText: '过期整理不应出现' },
      ],
      associations: [
        { id: 'assoc-1', createdAt: recentAt, insight: 'sim-core 与 Agent 记忆评测强相关', relation: 'supports' },
      ],
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.periodDays, 7);
  assert.equal(report.counts.activeRepos, 2);
  assert.equal(report.counts.paperTopics, 2);
  assert.equal(report.counts.recentPapers, 1);
  assert.equal(report.counts.pendingFollowups, 1);
  assert.equal(report.counts.newHabitsAndFacts, 2);
  assert.equal(report.counts.dreamHighlights, 2);
  assert.equal(report.newHabitsAndFacts[0].id, 'mem-101');
  assert.match(report.newHabitsAndFacts[1].id, /^fact_[a-f0-9]{12}$/);
  assert.ok(report.graphNodes.length >= 4);
  assert.ok(report.graphEdges.length >= 1);

  const md = renderWeeklyReportMarkdown(report);
  assert.ok(md.includes('# 小鲸鱼认知成长周报'));
  assert.ok(md.includes('## 活跃仓库'));
  assert.ok(md.includes('## 论文关注方向'));
  assert.ok(md.includes('## 近期关注论文'));
  assert.ok(md.includes('## 新沉淀的习惯与事实'));
  assert.ok(md.includes('## 待跟进事项'));
  assert.ok(md.includes('## 梦境整理亮点'));
  assert.ok(md.includes('mem-101'));
  // 不得包含旧记录或邮箱/手机号/密钥等 PII
  assert.equal(md.includes('Stale Paper Should Drop'), false);
  assert.equal(md.includes('十天前的旧记录'), false);
  assert.equal(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(md), false);
});

test('Stage 2: GET /api/governance/token-bill distinguishes actualUsage vs savedByLocal with disclaimer', async () => {
  const handler = createGovernanceRouteHandler({
    getTokenLedgerSummary: () => ({
      totals: {
        promptTokens: 1200,
        completionTokens: 450,
        totalTokens: 1650,
        cost: 0.0123456,
      },
    }),
    getTokenGovernor: () => ({
      deterministicCommands: 9,
      zeroTokenSyncs: 4,
      skippedIdleLlmCalls: 7,
      byReason: { 'mail-summary-cache': 3 },
      estimatedTokensSaved: 8400,
    }),
  });

  const res = await invokeHandler(handler, {
    method: 'GET',
    pathname: '/api/governance/token-bill',
    query: '?day=2026-12-27',
  });
  assert.equal(res.handled, true);
  assert.equal(res.statusCode, 200);
  const bill = res.jsonBody;
  assert.equal(bill.ok, true);
  assert.equal(bill.dayKey, '2026-12-27');
  assert.deepEqual(bill.actualUsage, {
    scope: 'lifetime',
    promptTokens: 1200,
    completionTokens: 450,
    totalTokens: 1650,
    estimatedCostCny: 0.012346,
    source: 'token-ledger-lifetime',
  });
  assert.deepEqual(bill.savedByLocal, {
    deterministicCommands: 9,
    zeroTokenSyncs: 4,
    skippedIdleLlmCalls: 7,
    mailSummaryCacheHits: 3,
    estimatedTokensAvoided: 8400,
  });
  assert.equal(typeof bill.disclaimer, 'string');
  assert.ok(bill.disclaimer.includes('actualUsage'));
  assert.ok(bill.disclaimer.includes('savedByLocal'));

  const badDay = await invokeHandler(handler, {
    method: 'GET',
    pathname: '/api/governance/token-bill',
    query: '?day=bad',
  });
  assert.equal(badDay.handled, true);
  assert.equal(badDay.statusCode, 400);
  assert.equal(badDay.jsonBody.ok, false);

  // 指定日期桶存在时，应返回 scope: 'daily' 且正确映射 buckets.output -> completionTokens
  const dailyHandler = createGovernanceRouteHandler({
    getDailyTokenUsage: () => ({
      buckets: { cacheMiss: 100, cacheHit: 50, cacheWrite: 20, output: 80 },
      cost: 0.005,
    }),
    getTokenGovernor: () => ({ deterministicCommands: 2 }),
  });
  const dailyRes = await invokeHandler(dailyHandler, {
    method: 'GET',
    pathname: '/api/governance/token-bill',
    query: '?day=2026-12-27',
  });
  assert.equal(dailyRes.statusCode, 200);
  assert.deepEqual(dailyRes.jsonBody.actualUsage, {
    scope: 'daily',
    promptTokens: 170,
    completionTokens: 80,
    totalTokens: 250,
    estimatedCostCny: 0.005,
    source: 'token-ledger-daily',
  });
});

test('Stage 2: POST /api/memory/personal supports in-place update by id and rejects missing/invalid id', async () => {
  const rows = [
    { id: 1, topic: '偏好', fact: '旧偏好内容', weight: 1, confidence: 0.9, lastSeenAt: 1 },
  ];
  const store = {
    stats: () => ({ total: rows.length }),
    update: (id, patch) => {
      const target = rows.find((r) => r.id === id);
      if (!target) return null;
      if (patch.topic !== undefined) target.topic = patch.topic;
      if (patch.fact !== undefined) target.fact = patch.fact;
      return { ...target };
    },
    remember: (entry) => {
      rows.push({ id: rows.length + 1, ...entry });
    },
    forget: () => false,
  };
  const handler = createMemoryRouteHandler({
    getMemoryStore: () => store,
    listPersonalFacts: () => rows.map((r) => ({ ...r })),
  });

  const updated = await invokeHandler(handler, {
    method: 'POST',
    pathname: '/api/memory/personal',
    body: { id: 1, topic: '工作流', fact: '更新后的偏好内容' },
  });
  assert.equal(updated.handled, true);
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.jsonBody.ok, true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].topic, '工作流');
  assert.equal(rows[0].fact, '更新后的偏好内容');

  const missing = await invokeHandler(handler, {
    method: 'POST',
    pathname: '/api/memory/personal',
    body: { id: 999, fact: '不存在条目' },
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.jsonBody.ok, false);

  const invalid = await invokeHandler(handler, {
    method: 'POST',
    pathname: '/api/memory/personal',
    body: { id: 'abc', fact: '非法 ID' },
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.jsonBody.ok, false);
});

// ── 阶段 3：场景雷达包与轻量手机推送通道 ──

test('Stage 3: radar packs preview/apply preserve existing credentials, repos, and keywords', async () => {
  const tmp = makeTempDir();
  try {
    const fakeToken = fakeSecretValue('ghp', '_', 'demoToken0123456789abcd');
    const baseCfg = {
      ownerQQ: 'synthetic-owner',
      simulation: {
        lifeButler: {
          enabled: false,
          modules: {
            github: { enabled: false, repos: ['org/keep-me'], token: fakeToken },
            paper: { enabled: false, keywords: ['keep-topic'], topics: ['Robotics'] },
            mailDigest: { enabled: false, accountAlias: 'work-mail' },
            calendarMorning: { enabled: false, url: 'https://cal.example.test/private.ics' },
          },
        },
      },
    };
    assert.deepEqual(RADAR_PACKS.map((p) => p.id), ['research', 'developer', 'daily']);

    const initialList = listRadarPacks(baseCfg);
    assert.equal(initialList.length, 3);
    assert.ok(initialList.every((p) => p.active === false));

    for (const packId of ['research', 'developer', 'daily']) {
      const preview = previewRadarPack(packId, baseCfg);
      assert.equal(preview.ok, true);
      assert.equal(preview.dryRun, true);
      assert.ok(preview.changes.length >= 4);
      // 干跑不得改动原对象
      assert.equal(baseCfg.simulation.lifeButler.enabled, false);

      const applied = applyRadarPackToObject(baseCfg, packId);
      assert.equal(applied.ok, true);
      assert.equal(applied.config.simulation.lifeButler.enabled, true);
      assert.deepEqual(applied.config.simulation.lifeButler.modules.github.repos, ['org/keep-me']);
      assert.equal(applied.config.simulation.lifeButler.modules.github.token, fakeToken);
      assert.deepEqual(applied.config.simulation.lifeButler.modules.paper.keywords, ['keep-topic']);
      assert.equal(applied.config.simulation.lifeButler.modules.mailDigest.accountAlias, 'work-mail');
      assert.equal(applied.config.simulation.lifeButler.modules.calendarMorning.url, 'https://cal.example.test/private.ics');
    }

    assert.equal(previewRadarPack('unknown-pack', baseCfg).ok, false);

    // 经由 services 路由验证 dryRun=true 不写盘、dryRun=false 落盘且保留凭据
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), 'utf8');
    let memCfg = JSON.parse(JSON.stringify(baseCfg));
    const handler = createServicesRouteHandler({
      getRoot: () => tmp,
      getCfg: () => memCfg,
    });

    const dryRes = await invokeHandler(handler, {
      method: 'POST',
      pathname: '/api/life/radar-packs/apply',
      body: { packId: 'research', dryRun: true },
    });
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.jsonBody.dryRun, true);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).simulation.lifeButler.enabled, false);

    const applyRes = await invokeHandler(handler, {
      method: 'POST',
      pathname: '/api/life/radar-packs/apply',
      body: { packId: 'research', dryRun: false },
    });
    assert.equal(applyRes.statusCode, 200);
    assert.equal(applyRes.jsonBody.dryRun, false);
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.simulation.lifeButler.enabled, true);
    assert.equal(saved.simulation.lifeButler.modules.paper.enabled, true);
    assert.deepEqual(saved.simulation.lifeButler.modules.github.repos, ['org/keep-me']);
    assert.equal(saved.simulation.lifeButler.modules.github.token, fakeToken);
    assert.deepEqual(saved.simulation.lifeButler.modules.paper.keywords, ['keep-topic']);
  } finally {
    removeDirSafe(tmp);
  }
});

test('Stage 3: mobile webhook enforces triple lock, host whitelist, redaction, and HMAC-SHA256 signing', async () => {
  assert.equal(MOBILE_CHANNEL_DEFAULTS.enabled, false);
  assert.equal(MOBILE_CHANNEL_DEFAULTS.dryRun, true);
  assert.equal(MOBILE_CHANNEL_DEFAULTS.outboundArmed, false);

  const normalizedEmpty = normalizeMobileChannelConfig({});
  assert.equal(normalizedEmpty.enabled, false);
  assert.equal(normalizedEmpty.dryRun, true);
  assert.equal(normalizedEmpty.outboundArmed, false);

  const feishuHook = 'https://open.feishu.cn/open-apis/bot/v2/hook/demoHookKey123456';
  const hookSignVal = fakeSecretValue('sign', '-', 'demo', '-', 'fixture');
  const tgToken = fakeSecretValue('12345678', ':', 'DemoBotTokenABCDEFGHIJKL');

  // Host 白名单与路径校验
  assert.equal(validateMobileChannelConfig({ provider: 'feishu', webhookUrl: feishuHook }).ok, true);
  assert.equal(validateMobileChannelConfig({ provider: 'feishu', webhookUrl: 'http://open.feishu.cn/open-apis/bot/v2/hook/demoHookKey123456' }).ok, false);
  assert.equal(validateMobileChannelConfig({ provider: 'feishu', webhookUrl: 'https://evil.example.test/open-apis/bot/v2/hook/demoHookKey123456' }).ok, false);
  assert.equal(validateMobileChannelConfig({ provider: 'feishu', webhookUrl: `${feishuHook}?x=1` }).ok, false);
  assert.equal(validateMobileChannelConfig({ provider: 'feishu', webhookUrl: 'https://open.feishu.cn/wrong/path' }).ok, false);
  assert.equal(validateMobileChannelConfig({ provider: 'telegram', telegramBotToken: tgToken, telegramChatId: '-10012345678' }).ok, true);
  assert.equal(validateMobileChannelConfig({ provider: 'telegram', telegramBotToken: 'bad', telegramChatId: '123456' }).ok, false);

  // 脱敏校验
  const masked = maskMobileChannelConfig({
    provider: 'feishu',
    webhookUrl: feishuHook,
    feishuSecret: hookSignVal,
    telegramBotToken: tgToken,
    telegramChatId: '-10012345678',
  });
  assert.equal(JSON.stringify(masked).includes('demoHookKey123456'), false);
  assert.equal(JSON.stringify(masked).includes(hookSignVal), false);
  assert.equal(JSON.stringify(masked).includes(tgToken), false);
  assert.equal(masked.hasFeishuSecret, true);

  // HMAC-SHA256 签名验证
  const nowMs = Date.UTC(2025, 9, 9, 8, 53, 20);
  const ts = String(Math.floor(nowMs / 1000));
  const expectedSig = createHmac('sha256', `${ts}\n${hookSignVal}`).update('').digest('base64');
  assert.equal(signFeishuWebhook(ts, hookSignVal), expectedSig);

  // 敏感外发内容拦截
  const sensitiveSample = fakeSecretValue('s', 'k', '-', '0123456789abcdef1234');
  assert.equal(containsSensitiveOutbound(`泄露 ${sensitiveSample}`), true);
  assert.equal(containsSensitiveOutbound('验证码：123456'), true);
  assert.equal(containsSensitiveOutbound('今日论文摘要已生成'), false);

  // 三重锁未全部打开时，fetchImpl 必须零调用
  let fetchCalls = 0;
  const neverFetch = async () => {
    fetchCalls += 1;
    throw new Error('must not send while triple lock is closed');
  };
  const lockedCombos = [
    { enabled: false, dryRun: true, outboundArmed: false },
    { enabled: true, dryRun: true, outboundArmed: true },
    { enabled: true, dryRun: false, outboundArmed: false },
    { enabled: false, dryRun: false, outboundArmed: true },
  ];
  for (const locks of lockedCombos) {
    const res = await sendMobileNotification({
      config: { provider: 'feishu', webhookUrl: feishuHook, feishuSecret: hookSignVal, ...locks },
      text: '晨报测试预览',
      dryRun: false, // 显式传入 dryRun:false 也不得旁路三重硬锁
      fetchImpl: neverFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, false);
    assert.equal(res.dryRun, true);
    assert.equal(res.blockedByLocks, true);
  }
  assert.equal(fetchCalls, 0);

  // 敏感消息即便三重锁全开也必须阻断外发
  const blockedSensitive = await sendMobileNotification({
    config: { provider: 'feishu', webhookUrl: feishuHook, enabled: true, dryRun: false, outboundArmed: true },
    text: `请看 ${sensitiveSample}`,
    fetchImpl: neverFetch,
  });
  assert.equal(blockedSensitive.ok, false);
  assert.equal(blockedSensitive.code, 'sensitive-blocked');
  assert.equal(fetchCalls, 0);

  // 三重锁全开时用 mock fetch 验证飞书签名请求与每日限额
  const sentRequests = [];
  const notifier = createMobileChannelNotifier({
    getConfig: () => ({
      provider: 'feishu',
      webhookUrl: feishuHook,
      feishuSecret: hookSignVal,
      enabled: true,
      dryRun: false,
      outboundArmed: true,
      dailyLimit: 1,
    }),
    fetchImpl: async (url, init) => {
      sentRequests.push({ url: String(url), init });
      return mockRes({ status: 200, body: { code: 0, msg: 'ok' } });
    },
  });
  const firstSend = await notifier.send('晨报已就绪', { nowMs });
  assert.equal(firstSend.ok, true);
  assert.equal(firstSend.sent, true);
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0].url, feishuHook);
  assert.equal(sentRequests[0].init.redirect, 'error');
  const parsedBody = JSON.parse(sentRequests[0].init.body);
  assert.equal(parsedBody.timestamp, ts);
  assert.equal(parsedBody.sign, expectedSig);

  const limitedSend = await notifier.send('第二条超出限额', { nowMs });
  assert.equal(limitedSend.ok, false);
  assert.equal(limitedSend.code, 'daily-limit-reached');
  assert.equal(sentRequests.length, 1);

  // Telegram 网络异常错误信息必须脱敏 Bot Token
  const tgErr = await sendMobileNotification({
    config: {
      provider: 'telegram',
      telegramBotToken: tgToken,
      telegramChatId: '-10012345678',
      enabled: true,
      dryRun: false,
      outboundArmed: true,
    },
    text: '脱敏测试消息',
    fetchImpl: async () => {
      throw new Error(`request failed for https://api.telegram.org/bot${tgToken}/sendMessage`);
    },
  });
  assert.equal(tgErr.ok, false);
  assert.equal(tgErr.code, 'network-error');
  assert.equal(tgErr.error.includes(tgToken), false);
  assert.ok(tgErr.error.includes('/bot***'));
});

// ── 阶段 4：一键诊断自愈、更新检查器与发布清单生成 ──

test('Stage 4: runSystemDiagnostics returns 6 checks and runSafeSelfHeal enforces strict whitelist', async () => {
  const tmp = makeTempDir();
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    const diag = runSystemDiagnostics({
      root: tmp,
      cfg: { simulation: { lifeButler: { enabled: true, modules: { paper: { enabled: true } } } } },
      status: { storageReady: true, dshReady: true, snowluma: { connected: false } },
      port: 8787,
      dbHealth: { ok: true, wal: true },
      mobileChannel: { enabled: false },
    });
    assert.equal(diag.ok, true);
    assert.equal(diag.checks.length, 6);
    assert.deepEqual(
      diag.checks.map((c) => c.id),
      ['console-port', 'sqlite-health', 'llm-reachability', 'qq-gateway', 'life-monitors', 'mobile-channel'],
    );
    assert.ok(SAFE_HEAL_ACTIONS.length >= 5);

    // 拒绝非法/危险动作（绝不执行杀进程或任意删除）
    for (const illegal of ['kill-process', 'rm-db', 'wipe-config', '../escape', '']) {
      const denied = await runSafeSelfHeal({ root: tmp, action: illegal });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, 'heal-action-denied');
    }

    // 清理陈旧 *.tmp (>24h)，保留新 *.tmp 与受保护文件
    const staleTmp = path.join(stateDir, 'old-cache.tmp');
    const freshTmp = path.join(stateDir, 'active-write.tmp');
    const secretTmp = path.join(stateDir, 'token-backup.tmp');
    const dbFile = path.join(stateDir, 'keep.sqlite');
    fs.writeFileSync(staleTmp, 'stale', 'utf8');
    fs.writeFileSync(freshTmp, 'fresh', 'utf8');
    fs.writeFileSync(secretTmp, 'keep-secret-name', 'utf8');
    fs.writeFileSync(dbFile, 'keep-db', 'utf8');
    const oldTime = new Date(Date.now() - 30 * 60 * 60 * 1000);
    fs.utimesSync(staleTmp, oldTime, oldTime);
    fs.utimesSync(secretTmp, oldTime, oldTime);

    const cleaned = await runSafeSelfHeal({ root: tmp, action: 'cleanup-stale-tmp' });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removed, 1);
    assert.equal(fs.existsSync(staleTmp), false);
    assert.equal(fs.existsSync(freshTmp), true);
    assert.equal(fs.existsSync(secretTmp), true);
    assert.equal(fs.existsSync(dbFile), true);

    // ensure-state-dirs / flush-mail-cache
    const ensured = await runSafeSelfHeal({ root: tmp, action: 'ensure-state-dirs' });
    assert.equal(ensured.ok, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'db')), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'backups')), true);

    const cachePath = path.join(stateDir, 'mail-summary-cache.json');
    fs.writeFileSync(cachePath, '{}', 'utf8');
    const flushed = await runSafeSelfHeal({ root: tmp, action: 'flush-mail-cache' });
    assert.equal(flushed.ok, true);
    assert.equal(flushed.cleared, true);
    assert.equal(fs.existsSync(cachePath), false);
  } finally {
    removeDirSafe(tmp);
  }
});

test('Stage 4: checkForUpdates validates semver, host whitelist, error degradation, and signatureStatus', async () => {
  assert.equal(compareSemver('2.0.1', '2.0.0'), 1);
  assert.equal(compareSemver('2.0.0', '2.0.1'), -1);
  assert.equal(compareSemver('v2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('2.0.0', '2.0.0-alpha.1'), 1);
  assert.equal(compareSemver('2.1.0-beta.2', '2.1.0-beta.1'), 1);

  assert.equal(isAllowedUpdateUrl('https://github.com/Frostyume/xiaojingyu/releases/latest/download/latest.json'), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/demo/latest.json'), true);
  assert.equal(isAllowedUpdateUrl('http://github.com/Frostyume/xiaojingyu/releases/latest/download/latest.json'), false);
  assert.equal(isAllowedUpdateUrl('https://evil.example.test/latest.json'), false);

  const blocked = await checkForUpdates({
    currentVersion: '2.0.0',
    manifestUrl: 'https://evil.example.test/latest.json',
    fetchImpl: async () => {
      throw new Error('must not fetch blocked host');
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'manifest-url-blocked');

  const notFound = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => mockRes({ status: 404 }),
  });
  assert.equal(notFound.ok, true);
  assert.equal(notFound.updateAvailable, false);
  assert.equal(notFound.reason, 'manifest-not-published');
  assert.equal(notFound.signatureStatus, 'unsigned');

  const offline = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'network-error');

  const unsignedUpdate = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => mockRes({
      status: 200,
      body: {
        version: '2.1.0',
        notes: '无签名示例',
        platforms: { 'windows-x86_64': { signature: '', url: 'https://github.com/Frostyume/xiaojingyu/releases/download/v2.1.0/app.exe' } },
      },
    }),
  });
  assert.equal(unsignedUpdate.ok, true);
  assert.equal(unsignedUpdate.updateAvailable, true);
  assert.equal(unsignedUpdate.latestVersion, '2.1.0');
  assert.equal(unsignedUpdate.signatureStatus, 'unsigned');

  const signedUpdate = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => mockRes({
      status: 200,
      body: {
        version: '2.1.0',
        notes: '已签名示例',
        platforms: {
          'windows-x86_64': {
            signature: 'BASE64_SIGNATURE_PLACEHOLDER_OVER_20_CHARS',
            url: 'https://github.com/Frostyume/xiaojingyu/releases/download/v2.1.0/app.exe',
          },
        },
      },
    }),
  });
  assert.equal(signedUpdate.ok, true);
  assert.equal(signedUpdate.updateAvailable, true);
  assert.equal(signedUpdate.signatureStatus, 'signed');

  // 302 跳转到非白名单主机必须被拦；白名单内 302 允许跟跳
  const redirectBlocked = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://evil.example.test/latest.json' : null) },
      async text() { return ''; },
    }),
  });
  assert.equal(redirectBlocked.ok, false);
  assert.equal(redirectBlocked.reason, 'redirect-blocked');

  let hopCount = 0;
  const redirectAllowed = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async (_url, init) => {
      assert.equal(init?.redirect, 'manual');
      hopCount += 1;
      if (hopCount === 1) {
        return {
          ok: false,
          status: 302,
          headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://objects.githubusercontent.com/demo/latest.json' : null) },
          async text() { return ''; },
        };
      }
      return mockRes({
        status: 200,
        body: {
          version: '2.0.1',
          platforms: { 'windows-x86_64': { signature: '', url: 'https://github.com/Frostyume/xiaojingyu/releases/download/v2.0.1/app.exe' } },
        },
      });
    },
  });
  assert.equal(redirectAllowed.ok, true);
  assert.equal(redirectAllowed.updateAvailable, true);
  assert.equal(hopCount, 2);

  // 非法 sha256 与非白名单安装包地址必须拒绝
  const badSha = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => mockRes({
      status: 200,
      body: {
        version: '2.0.1',
        platforms: {
          'windows-x86_64': {
            signature: '',
            url: 'https://github.com/Frostyume/xiaojingyu/releases/download/v2.0.1/app.exe',
            sha256: 'not-a-valid-sha256',
          },
        },
      },
    }),
  });
  assert.equal(badSha.ok, false);
  assert.equal(badSha.reason, 'asset-sha256-invalid');

  const badAssetUrl = await checkForUpdates({
    currentVersion: '2.0.0',
    fetchImpl: async () => mockRes({
      status: 200,
      body: {
        version: '2.0.1',
        platforms: {
          'windows-x86_64': {
            signature: '',
            url: 'https://evil.example.test/app.exe',
          },
        },
      },
    }),
  });
  assert.equal(badAssetUrl.ok, false);
  assert.equal(badAssetUrl.reason, 'asset-url-blocked');
});

test('Stage 4: gen-release-manifest generates valid latest.json and SHA256SUMS.txt with and without --sig', () => {
  const tmp = makeTempDir();
  try {
    const installer = path.join(tmp, 'XiaoJingYu_2.0.1_x64-setup.exe');
    const sigFile = path.join(tmp, 'XiaoJingYu_2.0.1_x64-setup.exe.sig');
    fs.writeFileSync(installer, Buffer.from('synthetic-installer-bytes-for-manifest-test'));
    const sigText = Buffer.from('synthetic-updater-signature-placeholder').toString('base64');
    fs.writeFileSync(sigFile, `${sigText}\n`, 'utf8');

    // 无 --sig
    const outUnsigned = path.join(tmp, 'out-unsigned');
    const unsignedRes = generateReleaseManifest({
      installer,
      version: 'v2.0.1',
      repo: 'Frostyume/xiaojingyu',
      outDir: outUnsigned,
      notes: 'unsigned test',
      pubDate: '2026-12-27T00:00:00.000Z',
    });
    const unsignedManifest = JSON.parse(fs.readFileSync(unsignedRes.manifestPath, 'utf8'));
    assert.equal(unsignedManifest.version, '2.0.1');
    assert.equal(unsignedManifest.pub_date, '2026-12-27T00:00:00.000Z');
    assert.ok(unsignedManifest.platforms['windows-x86_64']);
    assert.equal(unsignedManifest.platforms['windows-x86_64'].signature, '');
    assert.match(unsignedManifest.platforms['windows-x86_64'].sha256, /^[a-f0-9]{64}$/);
    assert.equal(
      unsignedManifest.platforms['windows-x86_64'].url,
      'https://github.com/Frostyume/xiaojingyu/releases/download/v2.0.1/XiaoJingYu_2.0.1_x64-setup.exe',
    );
    const unsignedSums = fs.readFileSync(unsignedRes.sumsPath, 'utf8');
    assert.equal(
      unsignedSums,
      `${unsignedRes.sha256}  XiaoJingYu_2.0.1_x64-setup.exe\n`,
    );

    // 带 --sig
    const outSigned = path.join(tmp, 'out-signed');
    const signedRes = generateReleaseManifest({
      installer,
      version: '2.0.1',
      repo: 'Frostyume/xiaojingyu',
      outDir: outSigned,
      sig: sigFile,
      notes: 'signed test',
    });
    const signedManifest = JSON.parse(fs.readFileSync(signedRes.manifestPath, 'utf8'));
    assert.equal(signedManifest.platforms['windows-x86_64'].signature, sigText);
    assert.equal(signedManifest.platforms['windows-x86_64'].sha256, unsignedRes.sha256);
    assert.equal(fs.readFileSync(signedRes.sumsPath, 'utf8'), unsignedSums);
  } finally {
    removeDirSafe(tmp);
  }
});

// ── 鉴权边界：新增管理端点不得落入智能体放行名单 ──

test('Auth boundary: all new Stage 1-4 /api/* routes reject agent surface / x-agent-call allowlists', () => {
  const newRoutes = [
    '/api/onboarding/detect-models',
    '/api/onboarding/quick-value',
    '/api/onboarding/complete',
    '/api/memory/weekly-report',
    '/api/governance/token-bill',
    '/api/life/radar-packs',
    '/api/life/radar-packs/apply',
    '/api/services/mobile-channel/status',
    '/api/services/mobile-channel/save',
    '/api/services/mobile-channel/test',
    '/api/services/diagnose',
    '/api/services/diagnose/heal',
    '/api/services/updater/status',
    '/api/services/updater/check',
  ];

  for (const route of newRoutes) {
    assert.equal(AGENT_ALLOWED_PATHS.has(route), false, `${route} must not be in AGENT_ALLOWED_PATHS`);
    assert.equal(
      AGENT_SURFACE_PREFIXES.some((prefix) => route.startsWith(prefix)),
      false,
      `${route} must not match AGENT_SURFACE_PREFIXES`,
    );
    assert.equal(isAgentSurface(route), false, `${route} must not be agent surface`);
    assert.equal(agentTokenAllowedPath(route), false, `${route} must reject x-agent-call token`);
    assert.equal(tokenlessAgentAllowed(route), false, `${route} must reject tokenless agent call`);
  }
});
