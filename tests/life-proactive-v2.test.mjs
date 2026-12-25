// v2.0.0 主动助手与全功能配置覆盖测试：
//   1. mailDigest 验证码/口令/密码硬过滤、优先级标注、alias:uid 去重、未配置静默、预览不推游标
//   2. github-discover manifest 校验、查询构建、created→pushed 回退、seen 去重、token 仅放请求头、空规则静默、预览不推游标
//   3. config.example.json 温和默认开启与安全边界（高风险开关全关）
//   4. FEATURE_CARDS 100% 配置覆盖（零裸开关）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isSensitiveMailHeader,
  classifyMailPriority,
  filterAndDedupMailDigest,
} from '../services/social/life/kernel/mail-digest.js';
import githubDiscoverAdapter, { buildDiscoverQueries } from '../services/social/life/adapters/github-discover/index.js';
import { validateManifest } from '../services/social/life/kernel/registry.js';
import { normalizeLifeConfig, adapterEnabled, moduleEnabled } from '../services/social/life/config.js';
import { FEATURE_CARDS } from '../runtime/control/feature-control.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.UTC(2026, 11, 25, 1, 15, 0); // 2026-12-25 09:15 Asia/Shanghai

test('mailDigest: hard-filters Chinese/English OTP, verification codes, passwords, NFKC & zero-width obfuscation', () => {
  const sensitiveCases = [
    { subject: '您的登录验证码是 839201，5分钟内有效', from: 'noreply@example.com' },
    { subject: 'Your verification code: 482910', from: 'security@service.com' },
    { subject: 'One-Time Passcode (OTP) 123456', from: 'auth@bank.com' },
    { subject: 'Reset your password immediately', from: 'account@site.com' },
    { subject: 'Ｖｅｒｉｆｉｃａｔｉｏｎ\u200b code 991122', from: 'a@b.com' },
    { subject: '安全码：654321 请勿泄露', from: 'mail@qq.com' },
    { subject: '2FA login alert - confirm code 7788', from: 'gh@github.com' },
    { subject: 'Magic sign-in link requested', from: 'login@app.io' },
    { subject: '异常登录提醒：动态口令', from: 'alert@service.cn' },
  ];
  for (const item of sensitiveCases) {
    assert.equal(isSensitiveMailHeader(item), true, `应拦截敏感邮件头: ${item.subject}`);
  }
  const safeCases = [
    { subject: '请今天确认周报截止时间', from: 'boss@corp.com' },
    { subject: 'Weekly Engineering Digest #42', from: 'digest@news.dev' },
    { subject: '会议改期至明天下午三点', from: 'pm@corp.com' },
  ];
  for (const item of safeCases) {
    assert.equal(isSensitiveMailHeader(item), false, `不应误伤普通邮件: ${item.subject}`);
  }
});

test('mailDigest: priority tagging, dedup across runs, unconfigured no-op, importantOnly, preview cursor safety', () => {
  // Unconfigured
  const empty = filterAndDedupMailDigest({ accountsResult: [], nowMs: NOW });
  assert.equal(empty.unconfigured, true);
  assert.equal(empty.count, 0);
  assert.equal(empty.text, '');
  const emptyPreview = filterAndDedupMailDigest({ accountsResult: [], nowMs: NOW, preview: true });
  assert.match(emptyPreview.text, /尚未绑定邮箱/);

  // Priority classification
  assert.equal(classifyMailPriority({ subject: '请回复确认下周行程', from: 'a@x.com', replyTo: 'a@x.com' }).important, true);
  assert.equal(classifyMailPriority({ subject: '关于项目 Alpha 同步', from: 'a@x.com', replyTo: 'a@x.com' }, ['alpha']).important, true);
  assert.equal(classifyMailPriority({ subject: '普通新闻推送', from: 'a@x.com', replyTo: 'other@y.com' }).important, true);
  assert.equal(classifyMailPriority({ subject: '普通周刊', from: 'a@x.com', replyTo: 'a@x.com' }).important, false);

  const accountsResult = [
    {
      alias: 'personal',
      ok: true,
      items: [
        { uid: 101, subject: '验证码 839201', from: 'sec@bank.com', replyTo: 'sec@bank.com', at: NOW - 1000 },
        { uid: 102, subject: '请确认周五会议改期', from: 'alice@work.com', replyTo: 'alice@work.com', at: NOW - 2000 },
        { uid: 103, subject: '本周技术周刊', from: 'news@dev.org', replyTo: 'news@dev.org', at: NOW - 3000 },
      ],
    },
    { alias: 'backup', ok: false, error: '连接超时', items: [] },
  ];

  // Preview must not return a cursor and must redact OTP completely
  const prev = filterAndDedupMailDigest({ accountsResult, nowMs: NOW, preview: true });
  assert.equal(prev.nextCursor, null);
  assert.equal(prev.count, 2);
  assert.equal(prev.filteredSensitive, 1);
  assert.doesNotMatch(prev.text, /839201|验证码 839201/);
  assert.match(prev.text, /已自动隐藏 1 封含验证码\/敏感信息的邮件/);
  assert.match(prev.text, /部分邮箱暂未拉取成功/);
  assert.match(prev.text, /请确认周五会议改期/);

  // First real run pushes 2 and records all 3 UIDs in cursor
  const run1 = filterAndDedupMailDigest({ accountsResult, nowMs: NOW });
  assert.equal(run1.count, 2);
  assert.equal(run1.filteredSensitive, 1);
  assert.ok(typeof run1.nextCursor === 'string');

  // Second run with same UIDs is a silent noChange
  const run2 = filterAndDedupMailDigest({ accountsResult, cursor: run1.nextCursor, nowMs: NOW + 60000 });
  assert.equal(run2.noChange, true);
  assert.equal(run2.count, 0);
  assert.equal(run2.text, '');

  // importantOnly filters out ordinary digest
  const impOnly = filterAndDedupMailDigest({
    accountsResult,
    module: { importantOnly: true, maxPerAccount: 8 },
    nowMs: NOW,
    preview: true,
  });
  assert.equal(impOnly.count, 1);
  assert.match(impOnly.text, /请确认周五会议改期/);
  assert.doesNotMatch(impOnly.text, /本周技术周刊/);
});

test('github-discover: valid manifest, empty unconfigured no-op, fallback query, token header-only, dedup, preview', async () => {
  const manifestFile = path.join(ROOT, 'services/social/life/adapters/github-discover/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const check = validateManifest(manifest, { dirName: 'github-discover' });
  assert.equal(check.ok, true, check.errors.join('; '));

  const fixture = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'services/social/life/adapters/github-discover/fixtures/search.json'),
    'utf8'
  ));

  // Empty topics/languages/keywords -> 0 HTTP requests
  let zeroCalls = 0;
  const unconf = await githubDiscoverAdapter.sync({
    config: { topics: [], languages: [], keywords: [], count: 4 },
    http: { fetch: async () => { zeroCalls += 1; return { status: 200, body: '{}' }; } },
    now: () => NOW,
    cursor: null,
  });
  assert.equal(zeroCalls, 0);
  assert.equal(unconf.meta.unconfigured, true);
  assert.equal(unconf.items.length, 0);

  // Query builder produces created: primary and pushed: fallback
  const queries = buildDiscoverQueries({ topics: ['ai-agent'], languages: ['TypeScript'], minStars: 200, windowDays: 14 }, NOW);
  assert.ok(queries.primary.length >= 1);
  assert.match(queries.primary[0], /created:>=/);
  assert.match(queries.fallback, /pushed:>=/);

  // Sync with fallback + token header check
  const seenUrls = [];
  const seenAuth = [];
  const http = {
    fetch: async (url, opts = {}) => {
      seenUrls.push(url);
      seenAuth.push(opts?.headers?.authorization || '');
      if (seenUrls.length === 1) return { status: 200, body: JSON.stringify({ items: fixture.items.slice(0, 1) }) };
      return { status: 200, body: JSON.stringify(fixture) };
    },
  };
  const cfg = {
    topics: ['ai-agent', 'llm'],
    languages: ['TypeScript', 'Python'],
    minStars: 200,
    windowDays: 14,
    count: 4,
    token: 'ghp_test_header_only_token',
  };
  const res1 = await githubDiscoverAdapter.sync({ config: cfg, http, now: () => NOW, cursor: null });
  assert.ok(seenUrls.length >= 2 && seenUrls.length <= 3, '应触发 pushed fallback 且请求 <= 3');
  assert.ok(seenUrls.every((u) => !u.includes('ghp_test_header_only_token')));
  assert.ok(seenAuth.every((a) => a === 'Bearer ghp_test_header_only_token'));
  assert.equal(res1.items.length, 4);
  assert.ok(typeof res1.cursor === 'string');

  // Second run deduplicates all previously seen repos
  const res2 = await githubDiscoverAdapter.sync({
    config: cfg,
    http: { fetch: async () => ({ status: 200, body: JSON.stringify(fixture) }) },
    now: () => NOW + 60000,
    cursor: res1.cursor,
  });
  assert.equal(res2.items.length, 0);

  // Preview skips cursor filter and returns cursor: null
  const prev = await githubDiscoverAdapter.sync({
    config: cfg,
    http: { fetch: async () => ({ status: 200, body: JSON.stringify(fixture) }) },
    now: () => NOW + 60000,
    cursor: res1.cursor,
    preview: true,
  });
  assert.equal(prev.cursor, null);
  assert.equal(prev.items.length, 4);
});

test('config.example.json: gentle default-ON proactive capabilities while preserving safe high-risk defaults', () => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const lb = normalizeLifeConfig(example.simulation.lifeButler);
  assert.equal(lb.enabled, true);
  assert.equal(lb.notify.maxPerHour, 4);
  assert.equal(moduleEnabled(lb, 'paper'), true);
  assert.equal(moduleEnabled(lb, 'mailDigest'), true);
  assert.equal(moduleEnabled(lb, 'github'), true);
  assert.equal(moduleEnabled(lb, 'githubDiscover'), true);
  assert.equal(adapterEnabled(lb, 'github-discover'), true);
  assert.deepEqual(lb.modules.github.repos, []);
  assert.equal(lb.modules.github.notifyNoChanges, false);
  assert.deepEqual(lb.modules.mailDigest.accounts, []);
  assert.equal(lb.modules.githubDiscover.count, 4);
  assert.equal(lb.modules.paper.count, 5);
  assert.equal(moduleEnabled(lb, 'calendarMorning'), false);
  assert.equal(moduleEnabled(lb, 'rssDigest'), false);
  assert.equal(moduleEnabled(lb, 'weeklyReview'), false);
  assert.equal(lb.digest.enabled, false);

  // Safety defaults untouched
  for (const [k, v] of Object.entries(example.features)) {
    if (k === 'disabled') assert.deepEqual(v, []);
    else assert.equal(v, false, `features.${k} 必须保持默认关闭`);
  }
  assert.equal(example.simulation.pixelSticker.enabled, false);
  assert.equal(example.simulation.sceneSticker.enabled, false);
  assert.equal(example.consoleLanAccess, false);
  assert.deepEqual(example.allow.groups, []);

  // normalizeLifeConfig({}) MUST remain fail-closed
  const failClosed = normalizeLifeConfig({});
  assert.equal(failClosed.enabled, false);
  assert.equal(moduleEnabled(failClosed, 'paper'), false);
  assert.equal(moduleEnabled(failClosed, 'mailDigest'), false);
  assert.equal(moduleEnabled(failClosed, 'github'), false);
  assert.equal(moduleEnabled(failClosed, 'githubDiscover'), false);
});

test('FEATURE_CARDS: all 50 cards provide dedicated config (advanced fields or customPanel, zero bare switches)', () => {
  assert.equal(FEATURE_CARDS.length, 50);
  const bare = FEATURE_CARDS.filter((c) => !(Array.isArray(c.advanced) && c.advanced.length > 0) && !c.customPanel);
  assert.deepEqual(bare.map((c) => c.id), []);
});
