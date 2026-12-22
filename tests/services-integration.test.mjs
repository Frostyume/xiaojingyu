// 一体化服务与网关管理（standalone-secrets + routes-services）离线单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readProviderSecrets,
  writeProviderSecret,
  deleteProviderSecret,
  hasProviderSecret,
  secretsFile,
} from '../console/standalone-secrets.js';
import { createServicesRouteHandler } from '../console/routes-services.js';
import { buildStandaloneProviderRouter, createStandaloneLlmContext } from '../console/standalone-llm-ctx.js';

function tempDir(t, prefix = 'whale-services-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRes() {
  const out = { status: 200, body: null };
  return {
    out,
    sendJson(obj, status = 200) {
      out.status = status;
      out.body = obj;
    },
  };
}

test('standalone-secrets: write/read/delete, validation, never corrupts', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(readProviderSecrets(dir), {});
  assert.equal(hasProviderSecret(dir, 'deepseek'), false);

  assert.throws(() => writeProviderSecret(dir, '../bad', 'sk-test-123456'), /不合法/);
  assert.throws(() => writeProviderSecret(dir, 'deepseek', 'bad key with spaces'), /格式无效/);
  assert.throws(() => writeProviderSecret(dir, 'deepseek', '   '), /格式无效/);

  writeProviderSecret(dir, 'deepseek', 'sk-fixture-secret-0001');
  assert.equal(hasProviderSecret(dir, 'deepseek'), true);
  assert.equal(readProviderSecrets(dir).deepseek, 'sk-fixture-secret-0001');
  assert.equal(fs.existsSync(secretsFile(dir)), true);

  assert.equal(deleteProviderSecret(dir, 'deepseek'), true);
  assert.equal(hasProviderSecret(dir, 'deepseek'), false);
  assert.equal(deleteProviderSecret(dir, 'deepseek'), false);
});

test('standalone-llm-ctx: reads vault secrets without mutating process.env', (t) => {
  const dir = tempDir(t);
  writeProviderSecret(dir, 'deepseek', 'sk-vault-only-value-123');
  const prevEnv = process.env.DEEPSEEK_API_KEY;
  const router = buildStandaloneProviderRouter({
    cfg: { providers: [{ id: 'deepseek', kind: 'openai-compat', baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-chat' }] },
    env: {},
    stateDir: dir,
  });
  assert.equal(process.env.DEEPSEEK_API_KEY, prevEnv);
  const list = router.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'deepseek');
  assert.equal(list[0].configured, true);
  assert.equal(JSON.stringify(list).includes('sk-vault-only-value-123'), false);
});

test('routes-services: llm save persists vault key, never writes key to config.json, hot-reloads router', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cfg = { snowluma: { wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' } };
  let persistedCfg = null;
  let resetCount = 0;

  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    getEngineKind: () => 'full',
    getConsolePort: () => 3100,
    isStorageReady: () => true,
    writeConfigFile: (next) => { persistedCfg = JSON.parse(JSON.stringify(next)); },
    resetStandaloneRouter: () => { resetCount++; },
    getProviderList: () => buildStandaloneProviderRouter({ cfg, env: {}, stateDir }).list(),
  });

  // Reject HTTP remote URL
  const badUrl = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/llm/save'),
    readBody: async () => ({ preset: 'openai', baseUrl: 'http://evil.example/v1', defaultModel: 'gpt-4o-mini', apiKey: 'sk-123' }),
    sendJson: badUrl.sendJson,
  });
  assert.equal(badUrl.out.status, 400);

  // Reject non-loopback Ollama
  const badOllama = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/llm/save'),
    readBody: async () => ({ preset: 'ollama', baseUrl: 'https://remote.example:11434' }),
    sendJson: badOllama.sendJson,
  });
  assert.equal(badOllama.out.status, 400);

  // Save DeepSeek key
  const secretValue = 'sk-ds-fixture-vault-9999';
  const okRes = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/llm/save'),
    readBody: async () => ({ preset: 'deepseek', defaultModel: 'deepseek-chat', apiKey: secretValue }),
    sendJson: okRes.sendJson,
  });
  assert.equal(okRes.out.status, 200);
  assert.equal(okRes.out.body.ok, true);
  assert.equal(okRes.out.body.ready, true);
  assert.equal(resetCount, 1);
  assert.equal(JSON.stringify(okRes.out.body).includes(secretValue), false);
  assert.equal(JSON.stringify(persistedCfg).includes(secretValue), false);
  assert.equal(hasProviderSecret(stateDir, 'deepseek'), true);

  // GET status reports ready & keySource: vault without leaking key
  const stRes = makeRes();
  await handle({
    req: { method: 'GET' },
    url: new URL('http://127.0.0.1:3100/api/services/status'),
    readBody: async () => ({}),
    sendJson: stRes.sendJson,
  });
  assert.equal(stRes.out.status, 200);
  assert.equal(stRes.out.body.llm.ready, true);
  assert.equal(stRes.out.body.llm.providers[0].keySource, 'vault');
  assert.equal(JSON.stringify(stRes.out.body).includes(secretValue), false);
});

test('routes-services: snowluma config/start/stop strips proxies and tracks only managed pid', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const fakeCmd = path.join(root, 'launcher.bat');
  fs.writeFileSync(fakeCmd, '@echo off\r\n');
  const cfg = { snowluma: {} };
  const calls = [];
  let connected = false;

  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      pid: process.pid,
      once() {},
      unref() {},
    };
  };

  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    snowlumaHealthSnapshot: () => ({ connected }),
    writeConfigFile: () => {},
    spawnImpl,
  });

  // Stop when not running
  const stopIdle = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/snowluma/stop'),
    readBody: async () => ({}),
    sendJson: stopIdle.sendJson,
  });
  assert.equal(stopIdle.out.body.status, 'not-running');

  // Reject non-loopback wsUrl
  const badCfg = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/snowluma/config'),
    readBody: async () => ({ wsUrl: 'ws://evil.example:3001' }),
    sendJson: badCfg.sendJson,
  });
  assert.equal(badCfg.out.status, 400);

  // Save valid launcherPath
  const saveCfg = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/snowluma/config'),
    readBody: async () => ({ launcherPath: fakeCmd, wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' }),
    sendJson: saveCfg.sendJson,
  });
  assert.equal(saveCfg.out.status, 200);
  assert.equal(saveCfg.out.body.snowluma.launcherExists, true);

  // Start strips proxy vars
  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:7890';
  t.after(() => { if (prevProxy === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevProxy; });
  const startRes = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/snowluma/start'),
    readBody: async () => ({}),
    sendJson: startRes.sendJson,
  });
  assert.equal(startRes.out.status, 200);
  assert.equal(startRes.out.body.status, 'started');
  assert.equal(calls[0].opts.env.HTTP_PROXY, undefined);
  assert.equal(calls[0].opts.env.NO_PROXY, '*');

  // Stop clears managed state
  const stopRes = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/snowluma/stop'),
    readBody: async () => ({}),
    sendJson: stopRes.sendJson,
  });
  assert.equal(stopRes.out.status, 200);
  assert.equal(stopRes.out.body.status, 'stopped');

  // When already connected, start returns already-connected
  connected = true;
  const already = makeRes();
  await handle({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1:3100/api/services/snowluma/start'),
    readBody: async () => ({}),
    sendJson: already.sendJson,
  });
  assert.equal(already.out.body.status, 'already-connected');
});

async function callRoute(handle, method, pathname, body = {}) {
  const res = makeRes();
  await handle({
    req: { method },
    url: new URL('http://127.0.0.1:3100' + pathname),
    readBody: async () => body,
    sendJson: res.sendJson,
  });
  return res.out;
}

test('routes-services: GET /api/services/status is ready via DSH with zero API keys and exposes catalogGroups', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const providersWithNoKeys = () => [
    { id: 'deepseek', kind: 'openai-compat', configured: false, baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-chat', models: [], keySource: 'none' },
  ];
  const catalogGroups = [{
    id: 'deepseek-account',
    name: 'DeepSeek 账号',
    models: [
      {
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        reasoning: {
          defaultEffort: 'low',
          efforts: [{ id: 'low', name: '低', description: '' }, { id: 'high', name: '高', description: '' }],
        },
      },
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: '高', description: '' }] },
      },
    ],
  }];
  const makeHandle = (overrides = {}) => createServicesRouteHandler({
    getCfg: () => ({}),
    getRoot: () => root,
    getStateDir: () => stateDir,
    isDshReady: () => true,
    getDshProvider: () => 'deepseek-account',
    getDshModel: () => 'deepseek-flash',
    getDshEffort: () => 'low',
    getProviderList: providersWithNoKeys,
    writeConfigFile: () => {},
    resetStandaloneRouter: () => {},
    ...overrides,
  });

  const withCatalog = await callRoute(makeHandle({ getDshCatalog: async () => ({ source: 'dsh', groups: catalogGroups }) }), 'GET', '/api/services/status');
  assert.equal(withCatalog.status, 200);
  assert.equal(withCatalog.body.ok, true);
  assert.equal(withCatalog.body.dsh.ready, true);
  assert.equal(withCatalog.body.llm.ready, true);
  assert.equal(withCatalog.body.dsh.catalogSource, 'dsh');
  assert.ok(Array.isArray(withCatalog.body.dsh.catalogGroups) && withCatalog.body.dsh.catalogGroups.length >= 1);
  assert.equal(withCatalog.body.dsh.catalogGroups[0].id, 'deepseek-account');
  assert.equal(withCatalog.body.dsh.catalogGroups[0].name, 'DeepSeek 账号');
  assert.deepEqual(withCatalog.body.dsh.catalogGroups[0].models.map((m) => m.id), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(withCatalog.body.dsh.catalogGroups[0].models[0].name, 'DeepSeek Flash');
  assert.deepEqual(withCatalog.body.dsh.catalogGroups[0].models[1].reasoning.efforts.map((e) => e.id), ['high']);
  assert.deepEqual(withCatalog.body.llm.active, {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
  });
  assert.deepEqual(withCatalog.body.llm.dshDefault, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
  });
  assert.equal(withCatalog.body.llm.providers[0].id, 'deepseek');
  assert.equal(withCatalog.body.llm.providers[0].configured, false);
  assert.equal(withCatalog.body.llm.providers[0].keySource, 'none');

  // Without a catalog callback, a built-in fallback group keeps the model picker usable.
  const fallback = await callRoute(makeHandle(), 'GET', '/api/services/status');
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.dsh.ready, true);
  assert.equal(fallback.body.llm.ready, true);
  assert.equal(fallback.body.dsh.catalogSource, 'fallback');
  assert.ok(fallback.body.dsh.catalogGroups.length >= 1);
  assert.equal(fallback.body.dsh.catalogGroups[0].id, 'deepseek-account');
  assert.deepEqual(fallback.body.dsh.catalogGroups[0].models.map((m) => m.id), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(fallback.body.dsh.catalogGroups[0].models[0].reasoning.defaultEffort, 'low');
  assert.equal(fallback.body.dsh.catalogGroups[0].models[0].reasoning.efforts.length, 5);
  assert.equal(fallback.body.llm.active.source, 'dsh');

  // DSH offline and zero configured providers means llm.ready must be false.
  const offline = await callRoute(makeHandle({ isDshReady: () => false }), 'GET', '/api/services/status');
  assert.equal(offline.status, 200);
  assert.equal(offline.body.dsh.ready, false);
  assert.equal(offline.body.llm.ready, false);
});

test('routes-services: POST /api/services/llm/select validates input, persists standaloneModel and syncs DSH callbacks', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cfg = { dsh: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' } };
  const persisted = [];
  const selections = [];
  let routerResets = 0;
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    isDshReady: () => true,
    getDshProvider: () => 'deepseek-account',
    getDshModel: () => 'deepseek-flash',
    getDshEffort: () => 'low',
    onSelectDshModel: (selection) => { selections.push(selection); },
    writeConfigFile: (next) => { persisted.push(JSON.parse(JSON.stringify(next))); },
    resetStandaloneRouter: () => { routerResets++; },
  });

  const invalidBodies = [
    ['non-object body', []],
    ['unknown source', { source: 'openai', provider: 'deepseek-account', model: 'deepseek-flash' }],
    ['missing source', { provider: 'deepseek-account', model: 'deepseek-flash' }],
    ['blank provider', { source: 'dsh', provider: '   ', model: 'deepseek-flash' }],
    ['provider control char', { source: 'dsh', provider: 'deepseek-account\u0000', model: 'deepseek-flash' }],
    ['provider bidi control', { source: 'dsh', provider: 'deep\u202eseek', model: 'deepseek-flash' }],
    ['provider too long', { source: 'dsh', provider: 'p'.repeat(65), model: 'deepseek-flash' }],
    ['blank model', { source: 'dsh', provider: 'deepseek-account', model: '' }],
    ['model control char', { source: 'dsh', provider: 'deepseek-account', model: 'deepseek\nflash' }],
    ['model too long', { source: 'dsh', provider: 'deepseek-account', model: 'm'.repeat(129) }],
    ['invalid effort', { source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'ultra' }],
    ['non-string effort', { source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 3 }],
  ];
  for (const [label, body] of invalidBodies) {
    const out = await callRoute(handle, 'POST', '/api/services/llm/select', body);
    assert.equal(out.status, 400, label + ' 应返回 400');
    assert.equal(out.body.ok, false, label + ' 应返回 ok:false');
    assert.equal(typeof out.body.error, 'string', label + ' 应带错误说明');
  }
  assert.equal(persisted.length, 0, '非法请求不得写入配置');
  assert.equal(selections.length, 0, '非法请求不得触发 onSelectDshModel');
  assert.equal(routerResets, 0, '非法请求不得重置路由');
  assert.equal(cfg.standaloneModel, undefined);

  const dshOut = await callRoute(handle, 'POST', '/api/services/llm/select', {
    source: 'dsh', provider: '  deepseek-account  ', model: ' deepseek-v4-pro ', reasoningEffort: ' high ',
  });
  assert.equal(dshOut.status, 200);
  assert.equal(dshOut.body.ok, true);
  assert.deepEqual(dshOut.body.active, {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high',
  });
  assert.deepEqual(cfg.standaloneModel, {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high',
  });
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0].standaloneModel, {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high',
  });
  assert.equal(selections.length, 1);
  assert.deepEqual(selections[0], { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' });
  assert.equal(routerResets, 1);

  const providerOut = await callRoute(handle, 'POST', '/api/services/llm/select', {
    source: 'provider', provider: 'openai', model: 'gpt-4o-mini', reasoningEffort: '',
  });
  assert.equal(providerOut.status, 200);
  assert.equal(providerOut.body.ok, true);
  assert.deepEqual(providerOut.body.active, {
    source: 'provider', provider: 'openai', model: 'gpt-4o-mini', reasoningEffort: '',
  });
  assert.deepEqual(cfg.standaloneModel, { source: 'provider', provider: 'openai', model: 'gpt-4o-mini' });
  assert.equal(persisted.length, 2);
  assert.deepEqual(persisted[1].standaloneModel, { source: 'provider', provider: 'openai', model: 'gpt-4o-mini' });
  assert.equal(selections.length, 1, 'provider 选择不得调用 onSelectDshModel');
  assert.equal(routerResets, 2);

  const statusOut = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(statusOut.status, 200);
  assert.deepEqual(statusOut.body.llm.active, {
    source: 'provider', provider: 'openai', model: 'gpt-4o-mini', reasoningEffort: '',
  });
});

test('routes-services: POST /api/services/llm/save handles custom id, models normalization, deleteProvider and never persists API keys', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cfg = { snowluma: {} };
  const persisted = [];
  let routerResets = 0;
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    isDshReady: () => false,
    writeConfigFile: (next) => { persisted.push(JSON.parse(JSON.stringify(next))); },
    resetStandaloneRouter: () => { routerResets++; },
    getProviderList: () => buildStandaloneProviderRouter({ cfg, env: {}, stateDir }).list(),
  });

  const secretValue = 'sk-custom-fixture-vault-2026';
  const bulk = Array.from({ length: 40 }, (_, i) => 'bulk-model-' + String(i).padStart(2, '0'));
  const messyModels = [' model-a ', 'model-b', 'model-a', '', '   ', 42, null, 'bad\u0007model', 'x'.repeat(129), ...bulk];

  const saveOut = await callRoute(handle, 'POST', '/api/services/llm/save', {
    preset: 'openai', id: 'openrouter', baseUrl: 'https://openrouter.example/v1///',
    defaultModel: 'claude-mini', models: messyModels, apiKey: secretValue,
  });
  assert.equal(saveOut.status, 200);
  assert.equal(saveOut.body.ok, true);
  assert.equal(saveOut.body.ready, true);
  assert.equal(JSON.stringify(saveOut.body).includes(secretValue), false, '响应不得回显 API Key');
  assert.equal(JSON.stringify(cfg).includes(secretValue), false, 'config 对象不得包含 API Key');
  assert.equal(persisted.length, 1);
  assert.equal(JSON.stringify(persisted).includes(secretValue), false, '写入 config.json 的快照不得包含 API Key');
  assert.equal(cfg.providers.length, 1);
  const saved = cfg.providers[0];
  assert.equal(saved.id, 'openrouter');
  assert.equal(saved.kind, 'openai-compat');
  assert.equal(saved.baseUrl, 'https://openrouter.example/v1');
  assert.equal(saved.defaultModel, 'claude-mini');
  assert.equal('apiKey' in saved, false, 'providers 条目不得携带 apiKey 字段');
  assert.equal(saved.models.length, 32, 'models 上限为 32');
  assert.deepEqual(saved.models.slice(0, 2), ['model-a', 'model-b'], 'trim 并去重');
  assert.equal(saved.models.includes('bad\u0007model'), false, '过滤控制字符');
  assert.equal(saved.models.includes('x'.repeat(129)), false, '过滤超长模型名');
  assert.equal(new Set(saved.models).size, 32, 'models 必须去重');
  assert.equal(saved.models.at(-1), 'bulk-model-29');
  assert.equal(hasProviderSecret(stateDir, 'openrouter'), true, 'API Key 必须写入本机密钥库');
  assert.equal(readProviderSecrets(stateDir).openrouter, secretValue);
  assert.equal(routerResets, 1);
  const openrouterStatus = (saveOut.body.providers || []).find((p) => p.id === 'openrouter');
  assert.ok(openrouterStatus, '状态应包含 openrouter 提供方');
  assert.equal(openrouterStatus.configured, true);
  assert.equal(openrouterStatus.keySource, 'vault');

  const badModels = await callRoute(handle, 'POST', '/api/services/llm/save', {
    preset: 'openai', baseUrl: 'https://openrouter.example/v1', defaultModel: 'claude-mini', models: 'model-a,model-b',
  });
  assert.equal(badModels.status, 400);
  for (const badId of ['../bad', 'has space', '_leading', 'a'.repeat(33)]) {
    const badIdOut = await callRoute(handle, 'POST', '/api/services/llm/save', {
      preset: 'openai', id: badId, baseUrl: 'https://openrouter.example/v1', defaultModel: 'claude-mini',
    });
    assert.equal(badIdOut.status, 400, '非法 id 应 400: ' + badId);
  }
  assert.equal(persisted.length, 1, '非法 save 不得写配置');
  assert.equal(routerResets, 1);

  cfg.standaloneModel = { source: 'provider', provider: 'openrouter', model: 'claude-mini' };
  const delOut = await callRoute(handle, 'POST', '/api/services/llm/save', {
    preset: 'openai', id: 'openrouter', deleteProvider: true,
  });
  assert.equal(delOut.status, 200);
  assert.equal(delOut.body.ok, true);
  assert.equal(JSON.stringify(delOut.body).includes(secretValue), false, '删除响应不得泄露密钥');
  assert.deepEqual(cfg.providers, [], 'cfg.providers 应移除被删提供方');
  assert.equal(cfg.standaloneModel, undefined, '指向被删提供方的 standaloneModel 应被清理');
  assert.equal(hasProviderSecret(stateDir, 'openrouter'), false, '密钥库中的 key 应被删除');
  assert.equal(readProviderSecrets(stateDir).openrouter, undefined);
  assert.equal(routerResets, 2);
  assert.equal((delOut.body.providers || []).some((p) => p.id === 'openrouter'), false);

  const ollamaSave = await callRoute(handle, 'POST', '/api/services/llm/save', {
    preset: 'ollama', baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen2.5:7b', models: ['qwen2.5:7b', 'qwen2.5:7b', 'llama3:8b'],
  });
  assert.equal(ollamaSave.status, 200);
  assert.equal(cfg.standaloneOllama.enabled, true);
  assert.deepEqual(cfg.providers.find((p) => p.id === 'ollama').models, ['qwen2.5:7b', 'llama3:8b']);
  const ollamaDelete = await callRoute(handle, 'POST', '/api/services/llm/save', { preset: 'ollama', deleteProvider: true });
  assert.equal(ollamaDelete.status, 200);
  assert.deepEqual(cfg.standaloneOllama, { enabled: false });
  assert.equal(cfg.providers.some((p) => p.id === 'ollama'), false);

  assert.equal(persisted.some((snap) => JSON.stringify(snap).includes(secretValue)), false);
});

test('standalone-llm-ctx: configured dshProvider is the default without API keys and passes model/effort through', async () => {
  const makeDshProvider = ({ configured = true, defaultModel = 'deepseek-flash' } = {}) => {
    const calls = [];
    const provider = {
      id: 'deepseek-account',
      describe: () => ({ id: 'deepseek-account', kind: 'dsh', local: false, configured, defaultModel }),
      complete: async (params) => {
        calls.push(params);
        return {
          ok: true, provider: 'deepseek-account', model: params.model, local: false, text: 'dsh-ok',
          toolCalls: [], usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
        };
      },
    };
    return { provider, calls };
  };
  const neverFetch = async () => { throw new Error('dsh route must not touch HTTP fetch'); };
  const userMessage = { role: 'user', content: '你好，请打个招呼' };

  // Zero API keys + configured dshProvider: default route is dsh and credentials report configured.
  const primary = makeDshProvider();
  const router = buildStandaloneProviderRouter({ cfg: {}, env: {}, dshProvider: primary.provider, fetchImpl: neverFetch });
  const list = router.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'deepseek-account');
  assert.equal(list[0].configured, true);
  assert.equal(list[0].kind, 'dsh');
  const ctx = createStandaloneLlmContext({ router });
  assert.deepEqual(await ctx.get('credentials').describe('WHALE_STANDALONE_PROVIDER'), { configured: true });
  assert.deepEqual(await ctx.get('credentials').describe('OTHER_REFERENCE'), { configured: false });

  const defaultRes = await router.complete({ tier: 'chat', messages: [userMessage] });
  assert.equal(defaultRes.ok, true);
  assert.equal(defaultRes.provider, 'deepseek-account');
  assert.equal(defaultRes.text, 'dsh-ok');
  assert.equal(primary.calls.length, 1);
  assert.equal(primary.calls[0].model, 'deepseek-flash');
  assert.equal(primary.calls[0].reasoningEffort, '');
  assert.deepEqual(primary.calls[0].messages, [userMessage]);

  // Explicit DSH selection in config passes model + reasoningEffort, including through streamTurn.
  const explicitCfg = {
    standaloneModel: { source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
  };
  const explicitDsh = makeDshProvider();
  const explicitRouter = buildStandaloneProviderRouter({ cfg: explicitCfg, env: {}, dshProvider: explicitDsh.provider, fetchImpl: neverFetch });
  const explicitCtx = createStandaloneLlmContext({ router: explicitRouter });
  assert.deepEqual(await explicitCtx.get('credentials').describe('WHALE_STANDALONE_PROVIDER'), { configured: true });
  const explicitRes = await explicitRouter.complete({ tier: 'chat', messages: [userMessage] });
  assert.equal(explicitRes.ok, true);
  assert.equal(explicitDsh.calls.length, 1);
  assert.equal(explicitDsh.calls[0].model, 'deepseek-v4-pro');
  assert.equal(explicitDsh.calls[0].reasoningEffort, 'high');

  const prepared = explicitCtx.get('llm').prepareCall(
    { provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 512, reasoningEffort: 'off' },
    new AbortController().signal,
  );
  const frames = [];
  for await (const frame of prepared.stream({
    model: 'deepseek-flash', system: 'sys', messages: [userMessage], tools: [], maxTokens: 512, signal: new AbortController().signal,
  })) frames.push(frame);
  assert.deepEqual(frames.map((f) => f.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish']);
  assert.equal(frames[1].text, 'dsh-ok');
  assert.deepEqual(frames.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(explicitDsh.calls.length, 2);
  assert.equal(explicitDsh.calls[1].model, 'deepseek-v4-pro');
  assert.equal(explicitDsh.calls[1].reasoningEffort, 'high');
  assert.equal(explicitDsh.calls[1].maxTokens, 512);
  assert.deepEqual(explicitDsh.calls[1].messages, [{ role: 'system', content: 'sys' }, userMessage]);

  // Without an explicit standaloneModel, cfg.dsh.reasoningEffort is the default effort and request overrides pass through.
  const effortDsh = makeDshProvider();
  const effortRouter = buildStandaloneProviderRouter({
    cfg: { dsh: { reasoningEffort: 'medium' } }, env: {}, dshProvider: effortDsh.provider, fetchImpl: neverFetch,
  });
  await effortRouter.complete({ tier: 'chat', messages: [userMessage] });
  await effortRouter.complete({ tier: 'chat', model: 'deepseek-v4-pro', reasoningEffort: 'high', messages: [userMessage] });
  assert.equal(effortDsh.calls.length, 2);
  assert.equal(effortDsh.calls[0].model, 'deepseek-flash');
  assert.equal(effortDsh.calls[0].reasoningEffort, 'medium');
  assert.equal(effortDsh.calls[1].model, 'deepseek-v4-pro');
  assert.equal(effortDsh.calls[1].reasoningEffort, 'high');

  // An unconfigured dshProvider never becomes the default and reports credentials as not configured.
  const unconfigured = makeDshProvider({ configured: false });
  const unconfiguredRouter = buildStandaloneProviderRouter({ cfg: {}, env: {}, dshProvider: unconfigured.provider, fetchImpl: neverFetch });
  assert.deepEqual(unconfiguredRouter.list(), []);
  const unconfiguredCtx = createStandaloneLlmContext({ router: unconfiguredRouter });
  assert.deepEqual(await unconfiguredCtx.get('credentials').describe('WHALE_STANDALONE_PROVIDER'), { configured: false });
  assert.equal(unconfigured.calls.length, 0);
});
