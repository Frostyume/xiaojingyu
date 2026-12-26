// Round 3 验收单测：全参数/列表对话控制（8 个 LIST_PARAM_RULES 路径、3 新开关、6 新标量、enum/maxItems、富触发与 MCP 对齐）。
// 100% 离线：使用 bridgeHarness 与内存夹具，绝不联网或发送真实消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTROL_TARGETS,
  LIST_PARAM_RULES,
  splitListItems,
  parseUniversalOwnerCommand,
  executeUniversalOwnerCommand,
  validateListItemsForRule,
} from '../runtime/control/universal-control.js';
import { bridgeHarness } from './bridge-harness.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONSOLE_TOKEN = 'fixture-console-token';
const OWNER_QQ = '123';

function httpJson(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        'x-console-token': CONSOLE_TOKEN,
        ...(payload !== undefined ? {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('3A LIST_PARAM_RULES whitelist has 8 paths; splitListItems preserves spaced English phrases', () => {
  assert.equal(LIST_PARAM_RULES.length, 8);
  const expectedIds = [
    'paper.keywords',
    'paper.topics',
    'github.repos',
    'github.excludeOwners',
    'githubDiscover.topics',
    'githubDiscover.languages',
    'githubDiscover.keywords',
    'mailDigest.keywords',
  ];
  assert.deepEqual(LIST_PARAM_RULES.map((r) => r.id).sort(), expectedIds.sort());

  const parsed = splitListItems('macro placement，AI for EDA、agentic workflow');
  assert.deepEqual(parsed, ['macro placement', 'AI for EDA', 'agentic workflow']);
});

test('3A list_get permits interrogatives while list_add/remove/set strictly block questions', () => {
  const q1 = parseUniversalOwnerCommand('我的论文关键词有哪些？');
  assert.equal(q1.matched, true);
  assert.equal(q1.action, 'list_get');
  assert.equal(q1.readOnly, true);

  const q2 = parseUniversalOwnerCommand('论文关键词加上 chiplet 吗？');
  assert.equal(
    Boolean(q2 && q2.matched && ['list_add', 'list_remove', 'list_set', 'set_param', 'toggle'].includes(q2.action)),
    false,
    `interrogative must NEVER mutate list: ${JSON.stringify(q2)}`,
  );

  const add = parseUniversalOwnerCommand('把论文关键词加上 chiplet、AI for EDA');
  assert.equal(add.action, 'list_add');
  assert.deepEqual(add.items, ['chiplet', 'AI for EDA']);

  const trig = parseUniversalOwnerCommand('同步一下我的 github 主力仓库');
  assert.equal(trig.matched, true);
  assert.equal(trig.action, 'trigger');
  assert.equal(trig.target, 'github_discover_repos');
});

test('3A 3 new switches & 6 new scalars are registered and parse deterministically', () => {
  const targetIds = new Set(CONTROL_TARGETS.map((t) => t.id));
  for (const id of ['mailSummarizeBody', 'mailImportantOnly', 'githubAutoSync']) {
    assert.equal(targetIds.has(id), true, `missing switch target: ${id}`);
  }

  const scalarChecks = [
    ['把论文窗口改成 14 天', 'simulation.lifeButler.modules.paper.windowDays', 14],
    ['把论文数据源改成 arxiv', 'simulation.lifeButler.modules.paper.source', 'arxiv'],
    ['把每邮箱摘要上限改成 12 封', 'simulation.lifeButler.modules.mailDigest.maxPerAccount', 12],
    ['把开源发现最低星数改成 500 星', 'simulation.lifeButler.modules.githubDiscover.minStars', 500],
    ['把每天主动追问上限改成 5 次', 'curiosityLoop.maxAsksPerDay', 5],
    ['把主动追问间隔改成 30 分钟', 'curiosityLoop.minGapMinutes', 30],
  ];
  for (const [text, expectedKey, expectedVal] of scalarChecks) {
    const parsed = parseUniversalOwnerCommand(text);
    assert.equal(parsed.matched, true, `must match: ${text}`);
    assert.equal(parsed.action, 'set_param', `must be set_param: ${text} -> ${JSON.stringify(parsed)}`);
    assert.equal(parsed.key, expectedKey, `key mismatch for: ${text}`);
    assert.equal(parsed.value, expectedVal, `value mismatch for: ${text}`);
  }
});

test('3A github.repos regex, case-insensitive dedupe, maxItems cap, and verified readback', async () => {
  const ghRule = LIST_PARAM_RULES.find((r) => r.id === 'github.repos');
  assert.ok(ghRule);
  const bad = validateListItemsForRule(ghRule, ['not-a-repo', 'alice/valid-repo', 'a/b/c', './repo', 'alice/..', '../evil']);
  assert.deepEqual(bad.valid, ['alice/valid-repo']);
  assert.deepEqual(bad.invalid.sort(), ['../evil', './repo', 'a/b/c', 'alice/..', 'not-a-repo']);

  const store = { 'simulation.lifeButler.modules.github.repos': ['Alice/Demo'] };
  const ctx = {
    now: () => Date.parse('2026-12-26T10:00:00+08:00'),
    readPath: (p) => store[p],
    applyPatch: async (patch) => {
      Object.assign(store, patch);
      return { ok: true };
    },
  };

  // 大小写不敏感去重 + verified
  const dedup = await executeUniversalOwnerCommand({
    matched: true, action: 'list_add', target: 'github.repos', items: ['alice/demo', 'bob/tool'],
  }, ctx);
  assert.equal(dedup.ok, true);
  assert.equal(dedup.verified, true);
  assert.deepEqual(store['simulation.lifeButler.modules.github.repos'], ['Alice/Demo', 'bob/tool']);

  // 非法仓库名拒绝
  const rejected = await executeUniversalOwnerCommand({
    matched: true, action: 'list_add', target: 'github.repos', items: ['badrepo'],
  }, ctx);
  assert.equal(rejected.ok, false);

  // 超出 maxItems 拒绝（使用 paper.keywords 的 maxItems）
  const kwRule = LIST_PARAM_RULES.find((r) => r.id === 'paper.keywords');
  const maxItems = Number(kwRule.maxItems) || 10;
  const tooMany = Array.from({ length: maxItems + 1 }, (_, i) => `kw-${i + 1}`);
  const overCap = await executeUniversalOwnerCommand({
    matched: true, action: 'list_set', target: 'paper.keywords', items: tooMany,
  }, ctx);
  assert.equal(overCap.ok, false, `must reject list exceeding maxItems=${maxItems}`);
});

test('3B /api/owner/control persists list_add/get/remove/set across all key list targets and validates enum', async (t) => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: OWNER_QQ,
      allow: { private: [OWNER_QQ], groups: [] },
      simulation: {
        lifeButler: {
          enabled: true,
          modules: {
            paper: { enabled: true, source: 'openalex', keywords: ['agent'], topics: ['cs.AI'] },
            github: { enabled: true, repos: ['alice/demo'] },
            mailDigest: { enabled: true, keywords: ['deadline'] },
          },
        },
      },
    },
  });
  t.after(() => h.close());
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  const port = server.address().port;

  // paper.keywords add/get/remove
  const addRes = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'list_add', target: 'paper.keywords', items: ['macro placement', 'AI for EDA'],
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.json?.ok, true);
  assert.equal(addRes.json?.verified, true);
  const getRes = await httpJson(port, 'POST', '/api/owner/control', { action: 'list_get', target: 'paper.keywords' });
  assert.deepEqual(getRes.json?.items, ['agent', 'macro placement', 'AI for EDA']);
  const rmRes = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'list_remove', target: 'paper.keywords', items: ['MACRO PLACEMENT'],
  });
  assert.equal(rmRes.json?.ok, true);

  // paper.topics & mailDigest.keywords & github.repos
  const setTopics = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'list_set', target: 'paper.topics', items: ['cs.AI', 'cs.LG'],
  });
  assert.equal(setTopics.json?.ok, true);
  const addMailKw = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'list_add', target: 'mailDigest.keywords', items: ['invoice'],
  });
  assert.equal(addMailKw.json?.ok, true);
  const addRepo = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'list_add', target: 'github.repos', items: ['org-x/tool-y'],
  });
  assert.equal(addRepo.json?.ok, true);

  const disk = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
  assert.deepEqual(disk.simulation?.lifeButler?.modules?.paper?.keywords, ['agent', 'AI for EDA']);
  assert.deepEqual(disk.simulation?.lifeButler?.modules?.paper?.topics, ['cs.AI', 'cs.LG']);
  assert.deepEqual(disk.simulation?.lifeButler?.modules?.mailDigest?.keywords, ['deadline', 'invoice']);
  assert.deepEqual(disk.simulation?.lifeButler?.modules?.github?.repos, ['alice/demo', 'org-x/tool-y']);

  // enum 校验：拒绝非法 paper.source，放行 arxiv
  const badEnum = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'set_param', paramKey: 'simulation.lifeButler.modules.paper.source', value: 'invalid-src',
  });
  assert.equal(badEnum.json?.ok, false);
  const goodEnum = await httpJson(port, 'POST', '/api/owner/control', {
    action: 'set_param', paramKey: 'simulation.lifeButler.modules.paper.source', value: 'arxiv',
  });
  assert.equal(goodEnum.json?.ok, true);
});

test('3C mcp/qq-actions.js whale_owner_control declares list_get/add/remove/set and items param', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'mcp', 'qq-actions.js'), 'utf8');
  const idx = src.indexOf("'whale_owner_control'");
  assert.ok(idx >= 0, 'whale_owner_control tool must be registered');
  const block = src.slice(idx, idx + 2200);
  for (const token of ["'list_get'", "'list_add'", "'list_remove'", "'list_set'", 'items:', 'github_discover_repos']) {
    assert.ok(block.includes(token), `whale_owner_control schema missing: ${token}`);
  }
});
