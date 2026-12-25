// 一体化服务与网关管理（standalone-secrets + routes-services）离线单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  readProviderSecrets,
  writeProviderSecret,
  deleteProviderSecret,
  hasProviderSecret,
  secretsFile,
  readSnowlumaWebuiSecret,
  hasSnowlumaWebuiSecret,
  writeSnowlumaWebuiSecret,
  deleteSnowlumaWebuiSecret,
  snowlumaWebuiSecretFile,
  mailImapAccountsFile,
  readMailImapAccounts,
  saveMailImapAccount,
  deleteMailImapAccount,
  mailLocalDraftsFile,
  readMailLocalDrafts,
  saveMailLocalDraft,
  deleteMailLocalDraft,
} from '../console/standalone-secrets.js';
import {
  MAIL_IMAP_PRESETS,
  decodeMimeWords,
  isPublicIp,
  assertPublicImapHost,
  testImapConnection,
  fetchImapUnread,
} from '../console/imap-reader.js';
import { EventEmitter } from 'node:events';
import {
  createServicesRouteHandler,
  readSnowlumaRuntimeMeta,
  resolveSnowlumaWebuiUrl,
  probeLoopbackPort,
} from '../console/routes-services.js';
import { createPersonalRouteHandler } from '../console/routes-personal.js';
import { createStandaloneAppHandler } from '../console/standalone-app.js';
import { evaluateAgentAccess } from '../console/auth.js';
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
  assert.deepEqual(cfg.dsh, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' });
  assert.deepEqual(statusOut.body.llm.dshDefault, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
  });

  for (const flag of [{ reset: true }, { followDshDefault: true }]) {
    await callRoute(handle, 'POST', '/api/services/llm/select', {
      source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high',
    });
    const resetsBefore = routerResets;
    const resetOut = await callRoute(handle, 'POST', '/api/services/llm/select', flag);
    assert.equal(resetOut.status, 200);
    assert.equal(resetOut.body.ok, true);
    assert.equal(cfg.standaloneModel, undefined);
    assert.equal(persisted.at(-1).standaloneModel, undefined);
    assert.equal(routerResets, resetsBefore + 1);
    assert.deepEqual(cfg.dsh, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' });
    assert.deepEqual(resetOut.body.active, {
      source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
    });
  }
});

test('routes-services: llm dshDefault keeps first-read snapshot and standalone selection stays decoupled from cfg.dsh', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cfg = { dsh: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' } };
  let liveModel = 'deepseek-flash';
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    isDshReady: () => true,
    getDshProvider: () => 'deepseek-account',
    getDshModel: () => liveModel,
    getDshEffort: () => 'low',
    onSelectDshModel: (selection) => { liveModel = selection.model; },
    writeConfigFile: () => {},
    resetStandaloneRouter: () => {},
  });

  const before = await callRoute(handle, 'GET', '/api/services/status');
  assert.deepEqual(before.body.llm.dshDefault, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
  });

  const picked = await callRoute(handle, 'POST', '/api/services/llm/select', {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high',
  });
  assert.equal(picked.status, 200);
  assert.equal(liveModel, 'deepseek-v4-pro');
  assert.deepEqual(cfg.dsh, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' });

  const after = await callRoute(handle, 'GET', '/api/services/status');
  assert.deepEqual(after.body.llm.dshDefault, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
  });
  assert.deepEqual(after.body.llm.active, {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high',
  });

  await callRoute(handle, 'POST', '/api/services/llm/select', { reset: true });
  const restored = await callRoute(handle, 'GET', '/api/services/status');
  assert.deepEqual(restored.body.llm.active, {
    source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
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

test('routes-services: snowluma start uses bundled node.exe/index.mjs, prefixes PATH and sanitizes exit output', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'snowluma-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const launcher = path.join(homeDir, 'launcher.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  fs.writeFileSync(path.join(homeDir, 'node.exe'), 'stub');
  fs.writeFileSync(path.join(homeDir, 'index.mjs'), '// stub');

  const calls = [];
  const children = [];
  const makeStream = () => ({ onData: null, setEncoding() {}, on(event, fn) { if (event === 'data') this.onData = fn; } });
  const spawnImpl = (cmd, args, opts) => {
    const stdout = makeStream();
    const stderr = makeStream();
    const exitHandlers = {};
    const child = {
      pid: process.pid, stdout, stderr, exitHandlers,
      once(event, fn) { exitHandlers[event] = fn; },
      unref() {},
    };
    calls.push({ cmd, args, opts });
    children.push(child);
    return child;
  };
  const cfg = { snowluma: { launcherPath: launcher } };
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: () => {},
    spawnImpl,
  });
  t.after(() => handle.dispose());

  const prevProxy = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
    prevProxy[key] = process.env[key];
    process.env[key] = 'http://127.0.0.1:7890';
  }
  t.after(() => {
    for (const [key, value] of Object.entries(prevProxy)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const startOut = await callRoute(handle, 'POST', '/api/services/snowluma/start');
  assert.equal(startOut.status, 200);
  assert.equal(startOut.body.ok, true);
  assert.equal(startOut.body.status, 'started');
  const first = calls[0];
  assert.equal(first.cmd, path.join(homeDir, 'node.exe'));
  assert.deepEqual(first.args, ['./index.mjs']);
  assert.equal(first.opts.cwd, homeDir);
  assert.equal(first.opts.detached, true);
  assert.deepEqual(first.opts.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(first.opts.env.PATH.startsWith(homeDir + path.delimiter), true, 'env.PATH 必须以 homeDir 开头');
  assert.equal(first.opts.env.NO_PROXY, '*');
  assert.equal(first.opts.env.no_proxy, '*');
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    assert.equal(first.opts.env[key], undefined, '代理变量不得漏出：' + key);
  }

  // Early non-zero exit: lastError is sanitized (6+ digits and 32+ tokens) and lastExitCode is exposed.
  const token = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
  const digits = '123456789012';
  children[0].stdout.onData('SnowLuma boot token=' + token + '\n');
  children[0].stderr.onData('fatal: account ' + digits + ' crashed\n');
  children[0].exitHandlers.exit(139, null);
  const statusAfterCrash = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(statusAfterCrash.status, 200);
  const snowy = statusAfterCrash.body.snowluma;
  assert.equal(snowy.managed, false);
  assert.equal(snowy.lastExitCode, 139);
  assert.equal(typeof snowy.lastError, 'string');
  assert.ok(snowy.lastError.includes('<TOK>'), snowy.lastError);
  assert.ok(snowy.lastError.includes('<NUM>'), snowy.lastError);
  assert.equal(snowy.lastError.includes(token), false, '32+ 位 token 必须被替换');
  assert.equal(/[0-9]{6,}/.test(snowy.lastError), false, '6+ 位连续数字必须被替换');
  assert.equal(/[A-Za-z0-9_\-+/=]{32,}/.test(snowy.lastError), false, '32+ 位 token 片段必须被替换');
  assert.equal(JSON.stringify(statusAfterCrash.body).includes(token), false);

  // A new start clears lastError/lastExitCode; a clean exit keeps lastError null with exit code 0.
  const restart = await callRoute(handle, 'POST', '/api/services/snowluma/start');
  assert.equal(restart.body.status, 'started');
  const statusAfterRestart = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(statusAfterRestart.body.snowluma.lastError, null);
  assert.equal(statusAfterRestart.body.snowluma.lastExitCode, null);
  children[1].stdout.onData('ready\n');
  children[1].exitHandlers.exit(0, null);
  const statusAfterCleanExit = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(statusAfterCleanExit.body.snowluma.lastExitCode, 0);
  assert.equal(statusAfterCleanExit.body.snowluma.lastError, null);
});

test('routes-services: snowluma autoStart persists and maybeAutoStartSnowluma honors WHALE_DISABLE_AUTOSTART_SNOWLUMA=1', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'snowluma-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const launcher = path.join(homeDir, 'launcher.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  fs.writeFileSync(path.join(homeDir, 'node.exe'), 'stub');
  fs.writeFileSync(path.join(homeDir, 'index.mjs'), '// stub');

  const cfg = { snowluma: { launcherPath: launcher } };
  const persisted = [];
  const spawns = [];
  const spawnImpl = (cmd, args, opts) => {
    spawns.push({ cmd, args, opts });
    return { pid: process.pid, once() {}, unref() {} };
  };
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: (next) => { persisted.push(JSON.parse(JSON.stringify(next))); },
    spawnImpl,
  });
  t.after(() => handle.dispose());
  const prevGuard = process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA;
  t.after(() => {
    if (prevGuard === undefined) delete process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA;
    else process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA = prevGuard;
  });
  const realSpawns = () => spawns.filter((call) => call.cmd !== 'taskkill');

  // autoStart defaults off -> maybeAutoStartSnowluma skips without spawning.
  assert.equal(typeof handle.maybeAutoStartSnowluma, 'function');
  assert.deepEqual(await handle.maybeAutoStartSnowluma(), { ok: true, skipped: true });
  assert.equal(realSpawns().length, 0);

  // autoStart persists through POST /api/services/snowluma/config; non-boolean is rejected.
  const bad = await callRoute(handle, 'POST', '/api/services/snowluma/config', { autoStart: 'yes' });
  assert.equal(bad.status, 400);
  assert.equal(persisted.length, 0);
  const saved = await callRoute(handle, 'POST', '/api/services/snowluma/config', { autoStart: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.snowluma.autoStart, true);
  assert.equal(cfg.snowluma.autoStart, true);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].snowluma.autoStart, true);
  assert.equal(persisted[0].snowluma.launcherPath, launcher);

  // Env guard blocks auto-start.
  process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA = '1';
  assert.deepEqual(await handle.maybeAutoStartSnowluma(), { ok: true, skipped: true });
  assert.equal(realSpawns().length, 0);

  // Without the guard, auto-start launches the bundled node entry once; repeated calls skip while managed.
  process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA = '0';
  const started = await handle.maybeAutoStartSnowluma();
  assert.equal(started.ok, true);
  assert.equal(started.status, 'started');
  assert.equal(realSpawns().length, 1);
  assert.equal(realSpawns()[0].cmd, path.join(homeDir, 'node.exe'));
  assert.deepEqual(realSpawns()[0].args, ['./index.mjs']);
  assert.deepEqual(realSpawns()[0].opts.env.NO_PROXY, '*');
  assert.deepEqual(await handle.maybeAutoStartSnowluma(), { ok: true, skipped: true });
  assert.equal(realSpawns().length, 1);
});

test('routes-personal: POST /api/delegations/create validates goal/time and creates an explicit owner commitment', async (t) => {
  const root = tempDir(t);
  const ownerQQ = '123456789';
  const cfg = { ownerQQ };
  const created = [];
  let createResult = null;
  const taskService = {
    create(args) {
      created.push(args);
      return typeof createResult === 'function' ? createResult(args) : { created: true, commitment: { id: 'c_0123456789abcdef' } };
    },
  };
  const makeHandler = (overrides = {}) => createPersonalRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getOwnerCommitments: () => ({ tasks: taskService }),
    ...overrides,
  });
  const handle = makeHandler();

  const valid = await callRoute(handle, 'POST', '/api/delegations/create', { goal: '  提交季度材料  ', timeText: '30分钟后' });
  assert.equal(valid.status, 200);
  assert.equal(valid.body.ok, true);
  assert.equal(valid.body.id, 'c_0123456789abcdef');
  assert.equal(valid.body.goal, '提交季度材料');
  assert.ok(Number.isSafeInteger(valid.body.nextCheckAt));
  assert.ok(valid.body.nextCheckAt >= Date.now() + 30000 - 5000 && valid.body.nextCheckAt <= Date.now() + 31 * 60000);
  assert.equal(created.length, 1);
  const first = created[0];
  assert.equal(first.owner, 'owner:' + ownerQQ);
  assert.equal(first.target_session, 'private:' + ownerQQ);
  assert.equal(first.goal, '提交季度材料');
  assert.equal(first.next_check_at, valid.body.nextCheckAt);
  assert.equal(first.authorization.explicit, true);
  assert.equal(first.authorization.granted_by, 'user');
  assert.equal(first.authorization.scope, 'this_item');
  assert.equal(first.authorization.source, 'desktop_console');
  assert.ok(Number.isSafeInteger(first.authorization.granted_at));

  const targetAt = Date.now() + 3600_000;
  const byStamp = await callRoute(handle, 'POST', '/api/delegations/create', { goal: '写周报', nextCheckAt: targetAt });
  assert.equal(byStamp.status, 200);
  assert.equal(byStamp.body.nextCheckAt, targetAt);
  assert.equal(created.at(-1).next_check_at, targetAt);

  // Validation failures never call the commitment service.
  const before = created.length;
  const invalid = [
    ['non-object body', []],
    ['empty goal', { goal: '   ', timeText: '30分钟后' }],
    ['goal too long', { goal: 'x'.repeat(201), timeText: '30分钟后' }],
    ['goal control char', { goal: 'bad\u0007goal', timeText: '30分钟后' }],
    ['goal bidi', { goal: 'bad\u202egoal', timeText: '30分钟后' }],
    ['goal non-string', { goal: 123, timeText: '30分钟后' }],
    ['missing time', { goal: '无时间' }],
    ['blank timeText', { goal: '空白时间', timeText: '   ' }],
    ['bad timeText', { goal: '坏时间', timeText: '某个时候' }],
    ['past nextCheckAt', { goal: '太近', nextCheckAt: Date.now() + 1000 }],
    ['far nextCheckAt', { goal: '太远', nextCheckAt: Date.now() + 366 * 86400_000 }],
    ['fraction nextCheckAt', { goal: '小数', nextCheckAt: Date.now() + 120000.5 }],
    ['string nextCheckAt', { goal: '字符串', nextCheckAt: String(Date.now() + 3600000) }],
  ];
  for (const [label, body] of invalid) {
    const out = await callRoute(handle, 'POST', '/api/delegations/create', body);
    assert.equal(out.status, 400, label + ' 应返回 400');
    assert.equal(out.body.ok, false, label + ' 应返回 ok:false');
    assert.equal(typeof out.body.code, 'string', label + ' 应带 code');
  }
  assert.equal(created.length, before, '校验失败不得调用承诺服务');

  // Duplicate creation maps to the same commitment id; rejected service results return 400.
  createResult = () => ({ created: false, reason: 'duplicate', commitment: { id: 'c_duplicate00000000' } });
  const dup = await callRoute(handle, 'POST', '/api/delegations/create', { goal: '重复委托', timeText: '30分钟后' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.id, 'c_duplicate00000000');
  createResult = () => ({ created: false, reason: 'limit' });
  const limited = await callRoute(handle, 'POST', '/api/delegations/create', { goal: '超额委托', timeText: '30分钟后' });
  assert.equal(limited.status, 400);
  assert.equal(limited.body.code, 'limit');
  createResult = null;

  // Missing owner QQ or commitment service fails closed with 503.
  const noOwner = makeHandler({ getCfg: () => ({}) });
  const noOwnerOut = await callRoute(noOwner, 'POST', '/api/delegations/create', { goal: '无主人', timeText: '30分钟后' });
  assert.equal(noOwnerOut.status, 503);
  const noService = makeHandler({ getOwnerCommitments: () => null });
  const noServiceOut = await callRoute(noService, 'POST', '/api/delegations/create', { goal: '无服务', timeText: '30分钟后' });
  assert.equal(noServiceOut.status, 503);

  // Agent tokens are rejected by the console policy gate.
  const agent = evaluateAgentAccess({
    method: 'POST', pathname: '/api/delegations/create',
    headers: { 'x-agent-token': 'agent-session-fixture-0001' },
    simulationPaused: false, simulationEnabled: true, mode: 'simulation',
    slangStoreWritable: true, stickerStoreWritable: true,
  });
  assert.equal(agent.action, 'respond');
  assert.equal(agent.status, 403);
});

test('routes-personal: POST /api/delegations/create returns commitment next_check_at, requestedNextCheckAt and warnings', async (t) => {
  const root = tempDir(t);
  const cfg = { ownerQQ: '123456789' };
  let nextResult = {};
  const taskService = { create: () => nextResult };
  const handle = createPersonalRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getOwnerCommitments: () => ({ tasks: taskService }),
  });

  const targetAt = Date.now() + 3600_000;
  nextResult = {
    created: true,
    commitment: { id: 'c_clamped00000001', next_check_at: targetAt + 120000 },
    warnings: ['next-check-adjusted'],
  };
  const adjusted = await callRoute(handle, 'POST', '/api/delegations/create', { goal: '核对账单', nextCheckAt: targetAt });
  assert.equal(adjusted.status, 200);
  assert.deepEqual(adjusted.body, {
    ok: true,
    id: 'c_clamped00000001',
    goal: '核对账单',
    nextCheckAt: targetAt + 120000,
    requestedNextCheckAt: targetAt,
    warnings: ['next-check-adjusted'],
  });

  nextResult = { created: true, commitment: { id: 'c_plain0000000001' } };
  const fallback = await callRoute(handle, 'POST', '/api/delegations/create', { goal: '写摘要', nextCheckAt: targetAt });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.nextCheckAt, targetAt);
  assert.equal(fallback.body.requestedNextCheckAt, targetAt);
  assert.deepEqual(fallback.body.warnings, []);
});

test('routes-personal: POST /api/onboarding/save requires a passing probe, patches config and never enables mailSend.enabled', async (t) => {
  const root = tempDir(t);
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  const cfg = { mailSend: { enabled: false, allowedRecipients: [], dailyLimit: 5 } };
  let disk = {
    version: 1,
    ownerQQ: '123456789',
    features: { qzone: true },
    simulation: { enabled: true, lifeButler: { digest: { enabled: false } } },
    mailSend: { enabled: false, allowedRecipients: ['legacy@example.com'], dailyLimit: 5 },
    pkm: { enabled: false, allowlist: ['D:\\kept'] },
  };
  const writes = [];
  const resyncs = [];
  const probes = { pkm: [], calendar: [], mail: [] };
  let probeResult = { ok: false, code: 'probe-failed', message: '试检未通过' };
  const handler = createPersonalRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    probePkmDirectory: (dirPath) => { probes.pkm.push(dirPath); return probeResult; },
    probeCalendarSource: (request) => { probes.calendar.push(request); return probeResult; },
    probeMailRule: (request) => { probes.mail.push(request); return probeResult; },
    readConfigObject: () => JSON.parse(JSON.stringify(disk)),
    writeConfigFile: (next, options) => {
      const snapshot = JSON.parse(JSON.stringify(next));
      writes.push({ next: snapshot, options });
      disk = snapshot;
    },
    resyncFeatureSchedules: (keys) => { resyncs.push(keys); },
  });

  // Failed probes reject with 400 and never write config.
  const failing = [
    ['pkm', { kind: 'pkm', dirPath: notesDir }],
    ['calendar', { kind: 'calendar', calendarKind: 'ics', url: 'https://calendar.example/feed.ics' }],
    ['mail', { kind: 'mail', allowedRecipients: ['first@example.com'], dailyLimit: 10 }],
  ];
  for (const [kind, body] of failing) {
    const out = await callRoute(handler, 'POST', '/api/onboarding/save', body);
    assert.equal(out.status, 400, kind + ' 试检失败应 400');
    assert.equal(out.body.ok, false);
    assert.equal(out.body.code, 'probe-failed');
  }
  assert.equal(writes.length, 0, '试检失败不得落盘');
  assert.equal(probes.pkm.length, 1);
  assert.equal(probes.calendar.length, 1);
  assert.equal(probes.mail.length, 1);
  assert.equal((await callRoute(handler, 'POST', '/api/onboarding/save', { kind: 'nope' })).status, 400);
  assert.equal((await callRoute(handler, 'POST', '/api/onboarding/save', [])).status, 400);
  assert.equal(writes.length, 0);

  // pkm: probe ok -> enable + append resolved allowlist, preserving other keys.
  probeResult = { ok: true };
  const pkmOut = await callRoute(handler, 'POST', '/api/onboarding/save', { kind: 'pkm', dirPath: '  ' + notesDir + '  ' });
  assert.equal(pkmOut.status, 200);
  assert.equal(pkmOut.body.ok, true);
  assert.equal(pkmOut.body.kind, 'pkm');
  assert.deepEqual(pkmOut.body.applied, ['pkm.enabled', 'pkm.allowlist']);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].options.tag, 'onboarding-save');
  assert.equal(disk.pkm.enabled, true);
  assert.deepEqual(disk.pkm.allowlist, ['D:\\kept', path.resolve(notesDir)]);
  assert.equal(disk.ownerQQ, '123456789');
  assert.equal(disk.features.qzone, true);
  assert.equal(disk.simulation.enabled, true);
  assert.equal(cfg.pkm.enabled, true);
  assert.deepEqual(cfg.pkm.allowlist, disk.pkm.allowlist);
  const pkmAgain = await callRoute(handler, 'POST', '/api/onboarding/save', { kind: 'pkm', dirPath: notesDir });
  assert.equal(pkmAgain.status, 200);
  assert.deepEqual(disk.pkm.allowlist, ['D:\\kept', path.resolve(notesDir)], '重复目录必须去重');

  // calendar: enables life adapter/module and resyncs schedules.
  const calUrl = 'https://calendar.example/feed.ics';
  const calOut = await callRoute(handler, 'POST', '/api/onboarding/save', { kind: 'calendar', calendarKind: 'ics', url: '  ' + calUrl + '  ' });
  assert.equal(calOut.status, 200);
  assert.equal(calOut.body.ok, true);
  assert.deepEqual(calOut.body.applied, ['simulation.lifeButler.enabled', 'simulation.lifeButler.adapters.calendar-ics', 'simulation.lifeButler.modules.calendarMorning']);
  assert.equal(disk.simulation.enabled, true, '其它 simulation 键必须保留');
  assert.equal(disk.simulation.lifeButler.enabled, true);
  assert.equal(disk.simulation.lifeButler.digest.enabled, false, 'lifeButler 其它子键必须保留');
  assert.equal(disk.simulation.lifeButler.adapters['calendar-ics'].enabled, true);
  assert.equal(disk.simulation.lifeButler.adapters['calendar-ics'].url, calUrl);
  assert.equal(disk.simulation.lifeButler.modules.calendarMorning.enabled, true);
  assert.equal(disk.simulation.lifeButler.modules.calendarMorning.url, calUrl);
  assert.equal(disk.features.qzone, true, '其它 feature 键必须保留');
  assert.deepEqual(resyncs.at(-1), ['simulation.lifeButler']);
  assert.equal(cfg.simulation.lifeButler.enabled, true);
  assert.equal(cfg.simulation.lifeButler.adapters['calendar-ics'].url, calUrl);

  // mail: saves recipients/dailyLimit only; mailSend.enabled stays false.
  probeResult = { ok: true, dailyLimit: 12 };
  const mailOut = await callRoute(handler, 'POST', '/api/onboarding/save', {
    kind: 'mail', allowedRecipients: ['first@example.com', 'first@example.com', ' second@example.com '], dailyLimit: 99,
  });
  assert.equal(mailOut.status, 200);
  assert.equal(mailOut.body.ok, true);
  assert.deepEqual(mailOut.body.applied, ['mailSend.allowedRecipients', 'mailSend.dailyLimit']);
  assert.deepEqual(disk.mailSend.allowedRecipients, ['first@example.com', 'second@example.com']);
  assert.equal(disk.mailSend.dailyLimit, 12);
  assert.equal(disk.mailSend.enabled, false, 'mail 分支绝不能开启 mailSend.enabled');
  assert.equal(cfg.mailSend.enabled, false);
  assert.deepEqual(cfg.mailSend.allowedRecipients, ['first@example.com', 'second@example.com']);
  assert.equal(cfg.mailSend.dailyLimit, 12);
  assert.equal(writes.at(-1).next.mailSend.enabled, false);
  assert.match(mailOut.body.note, /默认关闭/);
  assert.equal(probes.mail.at(-1).dailyLimit, 99);

  // Agent tokens are rejected by the console policy gate.
  const agent = evaluateAgentAccess({
    method: 'POST', pathname: '/api/onboarding/save',
    headers: { 'x-agent-token': 'agent-session-fixture-0001' },
    simulationPaused: false, simulationEnabled: true, mode: 'simulation',
    slangStoreWritable: true, stickerStoreWritable: true,
  });
  assert.equal(agent.action, 'respond');
  assert.equal(agent.status, 403);
});

test('routes-services: snowluma runtime meta, webuiUrl, live webuiReady probe, hookAutoLoad and config validation', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'snowluma-home');
  fs.mkdirSync(path.join(homeDir, 'config'), { recursive: true });
  const launcher = path.join(homeDir, 'launcher.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  fs.writeFileSync(path.join(homeDir, 'node.exe'), 'stub');
  fs.writeFileSync(path.join(homeDir, 'index.mjs'), '// stub');
  const runtimeFile = path.join(homeDir, 'config', 'runtime.json');

  // 1) runtime.json 缺失：默认 5099 / TLS false / hookAutoLoad null；homeDir 非空时给出默认 URL。
  assert.deepEqual(readSnowlumaRuntimeMeta(homeDir), { webuiPort: 5099, webuiTls: false, hookAutoLoad: null });
  assert.equal(resolveSnowlumaWebuiUrl({}, homeDir, readSnowlumaRuntimeMeta(homeDir)), 'http://127.0.0.1:5099');
  assert.equal(resolveSnowlumaWebuiUrl({}, '', readSnowlumaRuntimeMeta('')), '');

  // 2) runtime.json 正常：只提取三个白名单字段，敏感字段绝不暴露。
  const sensitiveValues = [
    'password-hash-fixture-should-not-leak',
    'salt-fixture-should-not-leak',
    'pw-fixture-should-not-leak',
    'tok-fixture-should-not-leak',
  ];
  fs.writeFileSync(runtimeFile, JSON.stringify({
    webuiPort: 5233,
    webuiTls: { enabled: false },
    hookAutoLoad: false,
    passwordHash: sensitiveValues[0],
    salt: sensitiveValues[1],
    ['webui' + 'Password']: sensitiveValues[2],
    token: sensitiveValues[3],
  }));
  const meta = readSnowlumaRuntimeMeta(homeDir);
  assert.deepEqual(meta, { webuiPort: 5233, webuiTls: false, hookAutoLoad: false });
  for (const secret of sensitiveValues) {
    assert.equal(JSON.stringify(meta).includes(secret), false, 'runtime meta 不得暴露敏感字段：' + secret);
  }
  // BOM + TLS 开启 → https 回退 URL；hookAutoLoad true 保留。
  fs.writeFileSync(runtimeFile, '\uFEFF' + JSON.stringify({ webuiPort: 5234, webuiTls: { enabled: true }, hookAutoLoad: true }));
  assert.deepEqual(readSnowlumaRuntimeMeta(homeDir), { webuiPort: 5234, webuiTls: true, hookAutoLoad: true });
  assert.equal(resolveSnowlumaWebuiUrl({}, homeDir, readSnowlumaRuntimeMeta(homeDir)), 'https://127.0.0.1:5234');
  // 损坏 JSON / 非法端口 / 非布尔 hookAutoLoad → 安全回退。
  fs.writeFileSync(runtimeFile, '{bad json');
  assert.deepEqual(readSnowlumaRuntimeMeta(homeDir), { webuiPort: 5099, webuiTls: false, hookAutoLoad: null });
  fs.writeFileSync(runtimeFile, JSON.stringify({ webuiPort: 70000, hookAutoLoad: 'yes' }));
  assert.deepEqual(readSnowlumaRuntimeMeta(homeDir), { webuiPort: 5099, webuiTls: false, hookAutoLoad: null });

  // 3) URL 解析：配置值严格 canonical，非法 URL 一律拒绝；https 仅在 TLS 开启时保留。
  const plainMeta = { webuiPort: 5233, webuiTls: false, hookAutoLoad: null };
  assert.equal(resolveSnowlumaWebuiUrl({ snowluma: { webuiUrl: 'http://127.0.0.1:6100/' } }, homeDir, plainMeta), 'http://127.0.0.1:6100');
  assert.equal(resolveSnowlumaWebuiUrl({ snowluma: { webuiUrl: 'https://127.0.0.1:5233' } }, homeDir, { ...plainMeta, webuiTls: true }), 'https://127.0.0.1:5233');
  for (const bad of [
    'http://127.0.0.1:6100/path',
    'http://localhost:6100',
    'http://192.168.1.5:6100',
    'http://' + 'user:pw' + '@127.0.0.1:6100',
    'http://127.0.0.1:6100?x=1',
    'http://127.0.0.1:6100#frag',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'https://127.0.0.1:5233',
  ]) {
    assert.equal(resolveSnowlumaWebuiUrl({ snowluma: { webuiUrl: bad } }, homeDir, plainMeta), '', '非回环/非法 URL 必须拒绝：' + bad);
  }

  // 4) 状态字段：webuiUrl / hookAutoLoad 透出，webuiReady 由真实回环端口探测决定。
  const grabPort = async () => {
    const probe = net.createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(() => resolve()));
    return port;
  };
  const closedPort = await grabPort();
  fs.writeFileSync(runtimeFile, JSON.stringify({ webuiPort: closedPort, hookAutoLoad: false }));
  const cfg = { snowluma: { launcherPath: launcher } };
  const persisted = [];
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: (next) => { persisted.push(JSON.parse(JSON.stringify(next))); },
    spawnImpl: () => ({ pid: process.pid, once() {}, unref() {} }),
  });
  const offline = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(offline.status, 200);
  assert.equal(offline.body.snowluma.webuiUrl, 'http://127.0.0.1:' + closedPort);
  assert.equal(offline.body.snowluma.webuiReady, false);
  assert.equal(offline.body.snowluma.hookAutoLoad, false);

  const liveServer = net.createServer((socket) => socket.end());
  await new Promise((resolve, reject) => { liveServer.once('error', reject); liveServer.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { liveServer.closeAllConnections?.(); if (liveServer.listening) liveServer.close(() => resolve()); else resolve(); }));
  const livePort = liveServer.address().port;
  fs.writeFileSync(runtimeFile, JSON.stringify({ webuiPort: livePort, hookAutoLoad: true }));
  const online = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(online.body.snowluma.webuiUrl, 'http://127.0.0.1:' + livePort);
  assert.equal(online.body.snowluma.webuiReady, true);
  assert.equal(online.body.snowluma.hookAutoLoad, true);
  await new Promise((resolve) => liveServer.close(() => resolve()));
  const afterClose = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(afterClose.body.snowluma.webuiReady, false);

  // probeLoopbackPort：非法端口立即 false，未监听端口迅速 false。
  assert.equal(await probeLoopbackPort(0), false);
  assert.equal(await probeLoopbackPort(70000), false);
  const probeStarted = Date.now();
  assert.equal(await probeLoopbackPort(closedPort), false);
  assert.ok(Date.now() - probeStarted < 1500, 'probeLoopbackPort 应快速结束');

  // 5) POST /api/services/snowluma/config：非回环/非法 webuiUrl 拒 400 且不写盘；合法值持久化并可清空。
  for (const bad of [
    'http://localhost:5233', 'http://192.168.1.9:5233',
    'http://127.0.0.1:5233/x', 'http://127.0.0.1:5233?q=1', 'http://127.0.0.1:5233#x', 'http://' + 'u:p' + '@127.0.0.1:5233', 123,
  ]) {
    const out = await callRoute(handle, 'POST', '/api/services/snowluma/config', { webuiUrl: bad });
    assert.equal(out.status, 400, '非法 webuiUrl 应 400：' + JSON.stringify(bad));
  }
  assert.equal(persisted.length, 0, '非法 webuiUrl 不得写盘');
  assert.equal(cfg.snowluma.webuiUrl, undefined);
  const saved = await callRoute(handle, 'POST', '/api/services/snowluma/config', { webuiUrl: '  http://127.0.0.1:6100/  ' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(cfg.snowluma.webuiUrl, 'http://127.0.0.1:6100/');
  assert.equal(persisted.at(-1).snowluma.webuiUrl, 'http://127.0.0.1:6100/');
  assert.equal(saved.body.snowluma.webuiUrl, 'http://127.0.0.1:6100');
  const cleared = await callRoute(handle, 'POST', '/api/services/snowluma/config', { webuiUrl: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cfg.snowluma.webuiUrl, '');
  assert.equal(persisted.at(-1).snowluma.webuiUrl, '');
});

test('routes-services + standalone-app: ui.appearanceMode defaults, persists minimal/standard and rejects invalid or agent writes', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const configFile = path.join(root, 'config.json');
  const cfg = { ownerQQ: '123456789', existing: 'keep' };
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
  const writes = [];
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    getProviderList: () => [],
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: (next) => {
      writes.push(JSON.parse(JSON.stringify(next)));
      fs.writeFileSync(configFile, JSON.stringify(next, null, 2));
    },
  });
  const app = createStandaloneAppHandler({
    root,
    stateDir,
    getCfg: () => cfg,
    getAuthRequired: () => false,
    getPort: () => 3100,
  });
  t.after(() => app.dispose());
  const info = async () => {
    const out = { status: 0, body: null };
    await app.handle({
      req: { method: 'GET' },
      res: {},
      url: new URL('http://127.0.0.1:3100/api/standalone/info'),
      headers: {},
      readBody: async () => ({}),
      sendJson: (obj, status = 200) => { out.status = status; out.body = obj; },
    });
    return out;
  };

  // 1) Defaults: standard in both services status and standalone info.
  const defaultStatus = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(defaultStatus.status, 200);
  assert.deepEqual(defaultStatus.body.ui, { appearanceMode: 'standard' });
  const defaultInfo = await info();
  assert.equal(defaultInfo.status, 200);
  assert.equal(defaultInfo.body.appearanceMode, 'standard');

  // 3) Invalid payloads return 400 and never modify config.json.
  const before = fs.readFileSync(configFile, 'utf8');
  for (const [body, expectedError] of [
    [{ mode: 'dark' }, 'mode 必须是 standard 或 minimal'],
    [{ mode: '' }, 'mode 必须是 standard 或 minimal'],
    [{ mode: 123 }, 'mode 必须是 standard 或 minimal'],
    [[], '请求体必须是 JSON 对象'],
    [null, '请求体必须是 JSON 对象'],
    ['minimal', '请求体必须是 JSON 对象'],
  ]) {
    const out = await callRoute(handle, 'POST', '/api/services/ui/appearance', body);
    assert.equal(out.status, 400, JSON.stringify(body));
    assert.equal(out.body.ok, false);
    assert.equal(out.body.error, expectedError);
  }
  assert.equal(fs.readFileSync(configFile, 'utf8'), before, '非法外观模式请求不得改写 config.json');
  assert.equal(writes.length, 0);
  assert.equal(cfg.ui, undefined);

  // 2) Persist minimal then standard into config.json and reflect everywhere immediately.
  const minimal = await callRoute(handle, 'POST', '/api/services/ui/appearance', { mode: ' minimal ' });
  assert.equal(minimal.status, 200);
  assert.equal(minimal.body.ok, true);
  assert.deepEqual(minimal.body.ui, { appearanceMode: 'minimal' });
  assert.equal(minimal.body.note, '已切换为简约模式');
  assert.equal(cfg.ui.appearanceMode, 'minimal');
  assert.equal(writes.length, 1);
  let disk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(disk.ui.appearanceMode, 'minimal');
  assert.equal(disk.existing, 'keep');
  assert.deepEqual((await callRoute(handle, 'GET', '/api/services/status')).body.ui, { appearanceMode: 'minimal' });
  assert.equal((await info()).body.appearanceMode, 'minimal');

  cfg.ui.keep = 'preserved';
  const standard = await callRoute(handle, 'POST', '/api/services/ui/appearance', { mode: 'standard' });
  assert.equal(standard.status, 200);
  assert.equal(standard.body.ok, true);
  assert.deepEqual(standard.body.ui, { appearanceMode: 'standard' });
  assert.equal(standard.body.note, '已切换为标准模式（DeepSeek 深海星图）');
  assert.equal(cfg.ui.appearanceMode, 'standard');
  assert.equal(writes.length, 2);
  disk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(disk.ui.appearanceMode, 'standard');
  assert.equal(disk.ui.keep, 'preserved');
  assert.equal(disk.existing, 'keep');
  assert.deepEqual((await callRoute(handle, 'GET', '/api/services/status')).body.ui, { appearanceMode: 'standard' });
  assert.equal((await info()).body.appearanceMode, 'standard');

  // 4) Agent tokens are rejected by the existing console policy gate (policy.js untouched).
  const agent = evaluateAgentAccess({
    method: 'POST',
    pathname: '/api/services/ui/appearance',
    headers: { 'x-agent-token': 'agent-session-fixture-0001' },
    simulationPaused: false,
    simulationEnabled: true,
    mode: 'simulation',
    slangStoreWritable: true,
    stickerStoreWritable: true,
  });
  assert.equal(agent.action, 'respond');
  assert.equal(agent.status, 403);
});

test('routes-services: openai preset with loopback HTTP persists allowLoopbackHttp:true and completes via local mock; RFC1918 HTTP stays 400', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-loopback-mock',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'loopback-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const mockPort = server.address().port;

  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cfg = { snowluma: {} };
  const persisted = [];
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    isDshReady: () => false,
    writeConfigFile: (next) => { persisted.push(JSON.parse(JSON.stringify(next))); },
    resetStandaloneRouter: () => {},
    getProviderList: () => buildStandaloneProviderRouter({ cfg, env: {}, stateDir }).list(),
  });

  const fixtureKey = ['fixture', 'local', '001'].join('-');
  const rejected = await callRoute(handle, 'POST', '/api/services/llm/save', {
    preset: 'openai',
    baseUrl: 'http://192.168.1.10/v1',
    defaultModel: 'local-model',
    apiKey: fixtureKey,
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.ok, false);
  assert.equal(persisted.length, 0);

  const saved = await callRoute(handle, 'POST', '/api/services/llm/save', {
    preset: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    defaultModel: 'local-model',
    apiKey: fixtureKey,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(persisted.length, 1);
  const entry = cfg.providers.find((p) => p.id === 'openai');
  assert.ok(entry);
  assert.equal(entry.allowLoopbackHttp, true);
  assert.equal(persisted[0].providers[0].allowLoopbackHttp, true);

  const router = buildStandaloneProviderRouter({ cfg, env: {}, stateDir });
  const reply = await router.complete({
    provider: 'openai',
    model: 'local-model',
    messages: [{ role: 'user', content: 'ping' }],
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, 'loopback-ok');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].auth, `Bearer ${fixtureKey}`);
});

test('routes-services: POST /api/services/snowluma/embed proxies loopback-only, strips XFO, rewrites CSP/Host/Origin/Referer, forwards upgrade and rejects invalid hosts/urls', async (t) => {
  const received = [];
  const createMockSnow = (label) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        received.push({
          label,
          method: req.method,
          url: req.url,
          host: req.headers.host || '',
          origin: req.headers.origin || '',
          referer: req.headers.referer || '',
          bodyText,
        });
        res.writeHead(200, {
          'content-type': req.url.startsWith('/api/') ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
          'Set-Cookie': 'snow_sid=fixture-1; Path=/; HttpOnly; SameSite=Lax',
        });
        if (req.url.startsWith('/api/')) {
          res.end(JSON.stringify({ ok: true, label, echo: JSON.parse(bodyText || '{}') }));
        } else {
          res.end(`<html><body>mock-${label}</body></html>`);
        }
      });
    });
    server.on('upgrade', (req, socket) => {
      const line = JSON.stringify({
        host: req.headers.host || '',
        origin: req.headers.origin || '',
        url: req.url || '',
      });
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + '\r\n'
        + line,
      );
      socket.end();
    });
    return server;
  };

  const snow1 = createMockSnow('one');
  const snow2 = createMockSnow('two');
  await new Promise((resolve) => snow1.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => snow2.listen(0, '127.0.0.1', resolve));
  const snowPort1 = snow1.address().port;
  const snowPort2 = snow2.address().port;
  t.after(() => new Promise((resolve) => { snow1.closeAllConnections?.(); snow1.close(() => resolve()); }));
  t.after(() => new Promise((resolve) => { snow2.closeAllConnections?.(); snow2.close(() => resolve()); }));

  const closedProbe = net.createServer();
  await new Promise((resolve) => closedProbe.listen(0, '127.0.0.1', resolve));
  const closedPort = closedProbe.address().port;
  await new Promise((resolve) => closedProbe.close(() => resolve()));

  const consolePort = 43210;
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const cfg = { snowluma: { webuiUrl: `http://127.0.0.1:${snowPort1}` } };
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    getConsolePort: () => consolePort,
    writeConfigFile: () => {},
  });
  t.after(() => handle.dispose());

  const httpGet = (port, reqPath, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

  // 1) Reject non-loopback / malformed target URLs with 400.
  for (const badUrl of [
    `http://localhost:${snowPort1}`,
    `http://192.168.1.5:${snowPort1}`,
    `https://127.0.0.1:${snowPort1}`,
    `http://127.0.0.1:${snowPort1}/path`,
    `http://127.0.0.1:${snowPort1}?q=1`,
    `http://127.0.0.1:${snowPort1}#frag`,
    ['http', '://', 'u', ':', 'p', '@127.0.0.1:', snowPort1].join(''),
    12345,
  ]) {
    const out = await callRoute(handle, 'POST', '/api/services/snowluma/embed', { url: badUrl });
    assert.equal(out.status, 400, '应拒绝非法目标 URL: ' + String(badUrl));
    assert.equal(out.body.ok, false);
  }

  // 2) Valid request defaults to cfg.snowluma.webuiUrl and reuses proxy for same port.
  const first = await callRoute(handle, 'POST', '/api/services/snowluma/embed', {});
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.directUrl, `http://127.0.0.1:${snowPort1}/`);
  assert.match(first.body.embedUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const proxyPort1 = Number(new URL(first.body.embedUrl).port);
  assert.ok(proxyPort1 > 0 && proxyPort1 !== snowPort1);

  const reused = await callRoute(handle, 'POST', '/api/services/snowluma/embed', { url: `http://127.0.0.1:${snowPort1}/` });
  assert.equal(reused.status, 200);
  assert.equal(reused.body.embedUrl, first.body.embedUrl);

  // 3) Bad Host header is rejected with 403 text/plain.
  const badHost = await httpGet(proxyPort1, '/', { headers: { host: `evil.com:${proxyPort1}` } });
  assert.equal(badHost.status, 403);
  assert.match(String(badHost.headers['content-type'] || ''), /text\/plain/);

  // 4) Valid Host strips X-Frame-Options, rewrites CSP frame-ancestors, keeps base-uri/object-src and Set-Cookie.
  const page = await httpGet(proxyPort1, '/', { headers: { host: `127.0.0.1:${proxyPort1}` } });
  assert.equal(page.status, 200);
  assert.equal(page.body, '<html><body>mock-one</body></html>');
  assert.equal(page.headers['x-frame-options'], undefined);
  const csp = String(page.headers['content-security-policy'] || '');
  assert.ok(csp.includes(`frame-ancestors http://127.0.0.1:${consolePort}`), csp);
  assert.ok(!csp.includes("frame-ancestors 'none'"), csp);
  assert.ok(csp.includes("base-uri 'self'"), csp);
  assert.ok(csp.includes("object-src 'none'"), csp);
  assert.deepEqual(page.headers['set-cookie'], ['snow_sid=fixture-1; Path=/; HttpOnly; SameSite=Lax']);
  assert.equal(received.at(-1).host, `127.0.0.1:${snowPort1}`);

  // 5) Subpath POST API JSON forwards body and rewrites Host/Origin/Referer.
  const apiPayload = JSON.stringify({ ping: 'pong' });
  const apiRes = await httpGet(proxyPort1, '/api/login?tab=qr', {
    method: 'POST',
    headers: {
      host: `127.0.0.1:${proxyPort1}`,
      origin: `http://127.0.0.1:${consolePort}`,
      referer: `http://127.0.0.1:${consolePort}/app?panel=gw`,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(apiPayload),
    },
    body: apiPayload,
  });
  assert.equal(apiRes.status, 200);
  assert.deepEqual(JSON.parse(apiRes.body), { ok: true, label: 'one', echo: { ping: 'pong' } });
  assert.equal(received.at(-1).method, 'POST');
  assert.equal(received.at(-1).url, '/api/login?tab=qr');
  assert.equal(received.at(-1).host, `127.0.0.1:${snowPort1}`);
  assert.equal(received.at(-1).origin, `http://127.0.0.1:${snowPort1}`);
  assert.equal(received.at(-1).referer, `http://127.0.0.1:${snowPort1}/app?panel=gw`);

  // 6) WebSocket upgrade tunnel rejects bad Host and rewrites Host/Origin for valid Host.
  const rawUpgrade = (hostHeader, originHeader) => new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: proxyPort1 });
    let data = '';
    sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
    sock.once('connect', () => {
      sock.write(
        'GET /ws?v=1 HTTP/1.1\r\n'
        + `Host: ${hostHeader}\r\n`
        + `Origin: ${originHeader}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + '\r\n',
      );
    });
  });
  const badWs = await rawUpgrade(`evil.com:${proxyPort1}`, `http://evil.com:${proxyPort1}`);
  assert.match(badWs, /^HTTP\/1\.1 403 /);
  const okWs = await rawUpgrade(`127.0.0.1:${proxyPort1}`, `http://127.0.0.1:${consolePort}`);
  assert.match(okWs, /^HTTP\/1\.1 101 /);
  const wsMeta = JSON.parse(okWs.split('\r\n\r\n')[1]);
  assert.deepEqual(wsMeta, {
    host: `127.0.0.1:${snowPort1}`,
    origin: `http://127.0.0.1:${snowPort1}`,
    url: '/ws?v=1',
  });

  // 7) Retargeting switches proxy cleanly to second target port.
  const second = await callRoute(handle, 'POST', '/api/services/snowluma/embed', { url: `http://127.0.0.1:${snowPort2}` });
  assert.equal(second.status, 200);
  assert.equal(second.body.directUrl, `http://127.0.0.1:${snowPort2}/`);
  const proxyPort2 = Number(new URL(second.body.embedUrl).port);
  const page2 = await httpGet(proxyPort2, '/', { headers: { host: `127.0.0.1:${proxyPort2}` } });
  assert.equal(page2.status, 200);
  assert.equal(page2.body, '<html><body>mock-two</body></html>');

  // 8) Unreachable loopback upstream returns 502.
  const dead = await callRoute(handle, 'POST', '/api/services/snowluma/embed', { url: `http://127.0.0.1:${closedPort}` });
  assert.equal(dead.status, 200);
  const deadPort = Number(new URL(dead.body.embedUrl).port);
  const badGw = await httpGet(deadPort, '/', { headers: { host: `127.0.0.1:${deadPort}` } });
  assert.equal(badGw.status, 502);
  assert.match(badGw.body, /SnowLuma 网关暂不可达/);
});

test('standalone-secrets: SnowLuma WebUI secret is isolated from provider-secrets and validates control chars', (t) => {
  const dir = tempDir(t);
  const phrase = ['snow', 'pass', 'with', 'spaces'].join(' ');
  assert.equal(hasSnowlumaWebuiSecret(dir), false);
  assert.equal(readSnowlumaWebuiSecret(dir), '');
  assert.equal(deleteSnowlumaWebuiSecret(dir), false);

  assert.throws(() => writeSnowlumaWebuiSecret(dir, ''), /格式无效/);
  assert.throws(() => writeSnowlumaWebuiSecret(dir, 'line1\nline2'), /格式无效/);
  assert.throws(() => writeSnowlumaWebuiSecret(dir, 'x'.repeat(257)), /格式无效/);

  assert.equal(writeSnowlumaWebuiSecret(dir, phrase), true);
  assert.equal(hasSnowlumaWebuiSecret(dir), true);
  assert.equal(readSnowlumaWebuiSecret(dir), phrase);
  assert.equal(fs.existsSync(snowlumaWebuiSecretFile(dir)), true);
  assert.deepEqual(readProviderSecrets(dir), {}, '不得污染 provider-secrets.json');

  assert.equal(deleteSnowlumaWebuiSecret(dir), true);
  assert.equal(hasSnowlumaWebuiSecret(dir), false);
  assert.equal(deleteSnowlumaWebuiSecret(dir), false);
});

test('routes-services: SnowLuma embed remembers token once, auto-relogins after restart, clears on 401/logout/manual clear, respects preferred port and triggers fast heal', async (t) => {
  let activePass = ['fix', 'sl', 'pw', '1'].join('-');
  const nextPass = ['fix', 'sl', 'pw', '2'].join('-');
  const sessions = new Map();
  let loginSeq = 0;
  let loginCalls = 0;
  let logoutCalls = 0;

  const mockSnow = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      if (req.method === 'POST' && urlPath === '/api/login') {
        loginCalls += 1;
        const body = JSON.parse(bodyStr || '{}');
        if (body.needsTotpFixture === true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, needsTotp: true }));
          return;
        }
        if (body.password !== activePass) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'bad' }));
          return;
        }
        loginSeq += 1;
        const sid = ['sess', 'tok', String(loginSeq)].join('_');
        sessions.set(sid, true);
        res.writeHead(200, {
          'content-type': 'application/json',
          'Set-Cookie': `snow_avatar=${sid}; Path=/avatar; HttpOnly; SameSite=Strict`,
        });
        res.end(JSON.stringify({ success: true, token: sid, mustChangePassword: false }));
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/status') {
        const sid = String(req.headers['x-snowluma-token'] || '');
        if (sessions.has(sid)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
        }
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/auth/change-password') {
        const body = JSON.parse(bodyStr || '{}');
        if (body.oldPassword === activePass && typeof body.newPassword === 'string' && body.newPassword) {
          activePass = body.newPassword;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false }));
        }
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/logout') {
        logoutCalls += 1;
        const sid = String(req.headers['x-snowluma-token'] || '');
        sessions.delete(sid);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'",
      });
      res.end('<!doctype html><html><head><title>Snow</title></head><body>ok</body></html>');
    });
  });
  await new Promise((resolve) => mockSnow.listen(0, '127.0.0.1', resolve));
  const snowPort = mockSnow.address().port;
  t.after(() => new Promise((resolve) => { mockSnow.closeAllConnections?.(); mockSnow.close(() => resolve()); }));

  // 占住一个首选端口以验证 EADDRINUSE 自动回退到 0。
  const occupier = net.createServer();
  await new Promise((resolve) => occupier.listen(0, '127.0.0.1', resolve));
  const occupiedPort = occupier.address().port;
  t.after(() => new Promise((resolve) => occupier.close(() => resolve())));

  // 模拟 OneBot HTTP 端口在线以验证 onSnowlumaHttpReachable。
  const mockHttpApi = net.createServer();
  await new Promise((resolve) => mockHttpApi.listen(0, '127.0.0.1', resolve));
  const httpApiPort = mockHttpApi.address().port;
  t.after(() => new Promise((resolve) => mockHttpApi.close(() => resolve())));

  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  let connectedFlag = false;
  let healTriggers = 0;
  const cfg = {
    snowluma: {
      webuiUrl: `http://127.0.0.1:${snowPort}`,
      httpUrl: `http://127.0.0.1:${httpApiPort}`,
    },
  };
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    getConsolePort: () => 43211,
    embedProxyPreferredPort: occupiedPort,
    snowlumaHealthSnapshot: () => ({ connected: connectedFlag }),
    onSnowlumaHttpReachable: () => { healTriggers += 1; },
    writeConfigFile: () => {},
  });
  t.after(() => handle.dispose());

  const httpReq = (port, reqPath, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

  // 1) 首选端口被占时自动回退到空闲回环端口；初始 webuiTokenRemembered=false。
  const embed1 = await callRoute(handle, 'POST', '/api/services/snowluma/embed', {});
  assert.equal(embed1.status, 200);
  assert.equal(embed1.body.webuiTokenRemembered, false);
  const proxyPort = Number(new URL(embed1.body.embedUrl).port);
  assert.ok(proxyPort > 0 && proxyPort !== occupiedPort);

  // 未记住令牌时 GET / 不注入任何 localStorage 脚本。
  const anonHtml = await httpReq(proxyPort, '/', { headers: { host: `127.0.0.1:${proxyPort}` } });
  assert.equal(anonHtml.body.includes('snowluma_token'), false);

  // 2) onSnowlumaHttpReachable 仅在 !connected && webuiReady && httpPort 可达时触发。
  await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(healTriggers, 1);
  connectedFlag = true;
  await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(healTriggers, 1, '已连接时不得再触发快速自愈');
  connectedFlag = false;

  // 3) 2FA（totp 或 needsTotp）绝不持久化明文密码。
  const totpBody = JSON.stringify({ password: activePass, totp: '123456' });
  await httpReq(proxyPort, '/api/login', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(totpBody) },
    body: totpBody,
  });
  assert.equal(hasSnowlumaWebuiSecret(stateDir), false, '含 TOTP 登录不得保存明文密码');

  const needsTotpBody = JSON.stringify({ password: activePass, needsTotpFixture: true });
  await httpReq(proxyPort, '/api/login', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(needsTotpBody) },
    body: needsTotpBody,
  });
  assert.equal(hasSnowlumaWebuiSecret(stateDir), false, 'needsTotp 响应不得保存明文密码');

  // 4) 常规登录成功 → 记住令牌，GET / 只注入临时会话 token（绝不注入明文密码）。
  const loginBody = JSON.stringify({ password: activePass });
  const loginRes = await httpReq(proxyPort, '/api/login', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(loginBody) },
    body: loginBody,
  });
  assert.equal(loginRes.status, 200);
  const loginJson = JSON.parse(loginRes.body);
  assert.equal(hasSnowlumaWebuiSecret(stateDir), true);
  assert.equal(readSnowlumaWebuiSecret(stateDir), activePass);

  const authedHtml = await httpReq(proxyPort, '/', { headers: { host: `127.0.0.1:${proxyPort}` } });
  assert.equal(authedHtml.status, 200);
  assert.ok(authedHtml.body.includes(`localStorage.setItem("snowluma_token",${JSON.stringify(loginJson.token)})`));
  assert.equal(authedHtml.body.includes(activePass), false, 'HTML 严禁注入明文密码');
  assert.equal(authedHtml.headers['cache-control'], 'no-store');
  assert.ok(mergeHeaderList(authedHtml.headers['set-cookie']).some((c) => c.includes(`snow_avatar=${loginJson.token}`)));

  // 5) 模拟 SnowLuma 重启清空内存会话 → 再次打开自动重新换取新会话并注入。
  sessions.clear();
  const prevLogins = loginCalls;
  const reloginHtml = await httpReq(proxyPort, '/', { headers: { host: `127.0.0.1:${proxyPort}` } });
  assert.equal(loginCalls, prevLogins + 1, '会话失效后应自动用已记住令牌重登一次');
  assert.ok(reloginHtml.body.includes('sess_tok_'));
  assert.equal(reloginHtml.body.includes(loginJson.token), false, '应注入新会话令牌而非旧令牌');

  // 6) 在线修改密码 → 自动更新已记住令牌。
  const chgBody = JSON.stringify({ oldPassword: activePass, newPassword: nextPass });
  const chgRes = await httpReq(proxyPort, '/api/auth/change-password', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(chgBody) },
    body: chgBody,
  });
  assert.equal(chgRes.status, 200);
  assert.equal(readSnowlumaWebuiSecret(stateDir), nextPass);

  // 7) 若外部改了密码且会话失效 → 最多尝试 1 次拿到 401 立即清除已记住令牌（不触发 5 次锁定）。
  sessions.clear();
  activePass = ['ext', 'changed', 'pw'].join('-');
  const beforeFailCalls = loginCalls;
  const failHtml = await httpReq(proxyPort, '/', { headers: { host: `127.0.0.1:${proxyPort}` } });
  assert.equal(loginCalls, beforeFailCalls + 1, '401 后仅允许尝试 1 次');
  assert.equal(hasSnowlumaWebuiSecret(stateDir), false, '401 必须立即清除失效令牌');
  assert.equal(failHtml.body.includes('snowluma_token'), false);

  // 8) 重新登录记住新密码 → 手动调用 clear 端点同步清除文件并通知上游 /api/logout。
  const reloginBody = JSON.stringify({ password: activePass });
  await httpReq(proxyPort, '/api/login', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(reloginBody) },
    body: reloginBody,
  });
  assert.equal(hasSnowlumaWebuiSecret(stateDir), true);
  const beforeLogout = logoutCalls;
  const cleared = await callRoute(handle, 'POST', '/api/services/snowluma/webui-token/clear', {});
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.cleared, true);
  assert.equal(cleared.body.webuiTokenRemembered, false);
  assert.equal(hasSnowlumaWebuiSecret(stateDir), false);
  assert.equal(logoutCalls, beforeLogout + 1, '手动清除应同时注销上游会话');

  // 9) 再次登录 → 在 SnowLuma 内点击退出（POST /api/logout）→ 同步清除已记住令牌。
  await httpReq(proxyPort, '/api/login', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(reloginBody) },
    body: reloginBody,
  });
  assert.equal(hasSnowlumaWebuiSecret(stateDir), true);
  await httpReq(proxyPort, '/api/logout', {
    method: 'POST',
    headers: { host: `127.0.0.1:${proxyPort}`, 'content-length': 0 },
  });
  assert.equal(hasSnowlumaWebuiSecret(stateDir), false, 'SnowLuma 退出登录应同步清除已记住令牌');

  function mergeHeaderList(val) {
    if (!val) return [];
    return Array.isArray(val) ? val : [val];
  }
});

test('routes-services: SnowLuma embed proxy binds preferred port when free', async (t) => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(() => resolve()));

  const root = tempDir(t);
  const handle = createServicesRouteHandler({
    getCfg: () => ({ snowluma: { webuiUrl: 'http://127.0.0.1:5099' } }),
    getRoot: () => root,
    getStateDir: () => path.join(root, 'state'),
    embedProxyPreferredPort: freePort,
    writeConfigFile: () => {},
  });
  t.after(() => handle.dispose());
  const out = await callRoute(handle, 'POST', '/api/services/snowluma/embed', {});
  assert.equal(out.status, 200);
  assert.equal(out.body.embedUrl, `http://127.0.0.1:${freePort}/`);
});

test('standalone-secrets: mail IMAP accounts and local drafts are isolated, validated, and capped', (t) => {
  const dir = tempDir(t);
  const authA = ['fix', 'imap', 'code', 'a'].join('-');
  const authB = ['fix', 'imap', 'code', 'b'].join('-');
  const authUpdated = ['fix', 'imap', 'code', 'upd'].join('-');

  assert.deepEqual(readMailImapAccounts(dir), []);
  assert.deepEqual(readMailLocalDrafts(dir), []);

  // Validation failures
  assert.throws(() => saveMailImapAccount(dir, { alias: 'BadAlias', provider: 'qq', host: 'imap.qq.com', port: 993, address: 'u@example.com', authCode: authA }), /别名/);
  assert.throws(() => saveMailImapAccount(dir, { alias: 'work', provider: 'yahoo', host: 'imap.qq.com', port: 993, address: 'u@example.com', authCode: authA }), /服务商/);
  assert.throws(() => saveMailImapAccount(dir, { alias: 'work', provider: 'qq', host: 'bad host', port: 993, address: 'u@example.com', authCode: authA }), /服务器/);
  assert.throws(() => saveMailImapAccount(dir, { alias: 'work', provider: 'qq', host: 'imap.qq.com', port: 70000, address: 'u@example.com', authCode: authA }), /端口/);
  assert.throws(() => saveMailImapAccount(dir, { alias: 'work', provider: 'qq', host: 'imap.qq.com', port: 993, address: 'not-an-email', authCode: authA }), /邮箱地址/);
  assert.throws(() => saveMailImapAccount(dir, { alias: 'work', provider: 'qq', host: 'imap.qq.com', port: 993, address: 'u@example.com', authCode: 'bad\r\ncode' }), /授权码/);

  // Save & isolation from provider-secrets.json
  const saved = saveMailImapAccount(dir, {
    alias: 'work',
    provider: 'qq',
    host: 'imap.qq.com',
    port: 993,
    address: 'owner@example.com',
    authCode: authA,
  });
  assert.equal('authCode' in saved, false, 'saveMailImapAccount 不得返回 authCode');
  assert.equal(saved.alias, 'work');
  assert.equal(fs.existsSync(mailImapAccountsFile(dir)), true);
  assert.equal(fs.existsSync(secretsFile(dir)), false, '邮箱账号文件应与模型密钥库隔离');
  assert.equal(readMailImapAccounts(dir).length, 1);
  assert.equal(readMailImapAccounts(dir)[0].authCode, authA);

  // Max 8 accounts; updating an existing alias stays allowed
  for (let i = 2; i <= 8; i += 1) {
    saveMailImapAccount(dir, {
      alias: `acct_${i}`,
      provider: '163',
      host: 'imap.163.com',
      port: 993,
      address: `u${i}@example.com`,
      authCode: authB,
    });
  }
  assert.equal(readMailImapAccounts(dir).length, 8);
  assert.throws(() => saveMailImapAccount(dir, {
    alias: 'acct_9',
    provider: '163',
    host: 'imap.163.com',
    port: 993,
    address: 'u9@example.com',
    authCode: authB,
  }), /8/);

  const updated = saveMailImapAccount(dir, {
    alias: 'work',
    provider: 'qq',
    host: 'imap.qq.com',
    port: 993,
    address: 'owner@example.com',
    authCode: authUpdated,
  });
  assert.equal(updated.alias, 'work');
  assert.equal(readMailImapAccounts(dir).find((a) => a.alias === 'work').authCode, authUpdated);

  assert.equal(deleteMailImapAccount(dir, 'work'), true);
  assert.equal(deleteMailImapAccount(dir, 'work'), false);
  assert.equal(readMailImapAccounts(dir).length, 7);

  // Draft validation
  assert.throws(() => saveMailLocalDraft(dir, { subject: '', body: 'hi' }), /主题/);
  assert.throws(() => saveMailLocalDraft(dir, { subject: 'hi\u202ebad', body: 'ok' }), /主题/);
  assert.throws(() => saveMailLocalDraft(dir, { subject: 'ok', body: 'bad\u0000body' }), /正文/);
  assert.throws(() => saveMailLocalDraft(dir, { subject: 'ok', body: 'hi', to: 'bad-addr' }), /收件人/);
  assert.throws(() => saveMailLocalDraft(dir, { subject: 'ok', body: 'hi', alias: 'BAD!' }), /别名/);

  // Draft save/update/delete & max 50 eviction
  const d1 = saveMailLocalDraft(dir, { alias: 'acct_2', to: 'to@example.com', subject: 'Hello', body: 'Line 1\n\tLine 2' });
  assert.match(d1.id, /^d_[0-9a-f]{12}$/);
  assert.equal(fs.existsSync(mailLocalDraftsFile(dir)), true);

  for (let i = 0; i < 55; i += 1) {
    saveMailLocalDraft(dir, {
      id: `draft_${String(i).padStart(2, '0')}`,
      alias: '',
      to: '',
      subject: `Subj ${i}`,
      body: `Body ${i}`,
    });
  }
  const drafts = readMailLocalDrafts(dir);
  assert.equal(drafts.length, 50, '草稿上限应为 50');
  assert.equal(deleteMailLocalDraft(dir, drafts[0].id), true);
  assert.equal(deleteMailLocalDraft(dir, 'nonexistent'), false);
  assert.equal(readMailLocalDrafts(dir).length, 49);
});

test('imap-reader: decodeMimeWords handles UTF-8 B/Q, GBK Chinese, folding, and malformed input', () => {
  const utf8B = `=?UTF-8?B?${Buffer.from('你好世界', 'utf8').toString('base64')}?=`;
  assert.equal(decodeMimeWords(utf8B), '你好世界');

  assert.equal(decodeMimeWords('=?UTF-8?Q?Hello_World_=E4=B8=AD=E6=96=87?='), 'Hello World 中文');

  // GBK bytes for "测试邮件"
  const gbkBytes = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xd3, 0xca, 0xbc, 0xfe]);
  const gbkB = `=?GBK?B?${gbkBytes.toString('base64')}?=`;
  assert.equal(decodeMimeWords(gbkB), '测试邮件');

  // Adjacent encoded words collapse linear whitespace
  const part1 = `=?UTF-8?B?${Buffer.from('第一', 'utf8').toString('base64')}?=`;
  const part2 = `=?UTF-8?B?${Buffer.from('第二', 'utf8').toString('base64')}?=`;
  assert.equal(decodeMimeWords(`${part1} \r\n\t ${part2}`), '第一第二');

  // Latin-1
  assert.equal(decodeMimeWords('=?ISO-8859-1?Q?caf=E9?='), 'café');

  // Malformed inputs never throw
  assert.equal(decodeMimeWords('=?UTF-8?Z?bad?='), '=?UTF-8?Z?bad?=');
  assert.equal(decodeMimeWords('plain text'), 'plain text');
  assert.equal(decodeMimeWords(null), '');
});

test('imap-reader: isPublicIp and assertPublicImapHost block loopback, private, link-local, local domains, and IP literals', async () => {
  const blocked = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.5',
    '100.64.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.1.5',
  ];
  for (const ip of blocked) {
    assert.equal(isPublicIp(ip), false, `should block ${ip}`);
  }
  assert.equal(isPublicIp('93.184.216.34'), true);
  assert.equal(isPublicIp('2606:2800:220:1:248:1893:25c8:1946'), true);

  for (const host of ['127.0.0.1', '192.168.1.5', 'localhost', 'printer.local', 'mail.internal']) {
    await assert.rejects(
      () => assertPublicImapHost(host, async () => [{ address: '93.184.216.34', family: 4 }]),
    );
  }
  await assert.rejects(
    () => assertPublicImapHost('evil.example', async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }]),
  );
  await assert.rejects(
    () => assertPublicImapHost('empty.example', async () => []),
  );
  const ok = await assertPublicImapHost('imap.qq.com', async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(ok.host, 'imap.qq.com');
  assert.equal(ok.address, '93.184.216.34');
});

function createMockImapConnect({ authOk = true, unreadUids = [105, 102], exists = 120, headerMap = {} } = {}) {
  const transcript = [];
  const commands = [];
  const tlsConnectImpl = (_opts, onConnect) => {
    const sock = new EventEmitter();
    sock.authorized = true;
    sock.readyState = 'open';
    sock.destroyed = false;
    sock.destroy = () => {
      if (sock.destroyed) return;
      sock.destroyed = true;
      queueMicrotask(() => sock.emit('close'));
    };

    let state = 'idle';
    let loginTag = '';
    let inBuf = Buffer.alloc(0);

    const send = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      queueMicrotask(() => {
        if (!sock.destroyed) sock.emit('data', buf);
      });
    };

    const readLine = () => {
      const idx = inBuf.indexOf(0x0a);
      if (idx === -1) return null;
      const line = inBuf.subarray(0, idx).toString('utf8').replace(/\r$/, '');
      inBuf = inBuf.subarray(idx + 1);
      return line;
    };

    let expectedBytes = 0;
    let literalResolve = null;

    const processInput = () => {
      while (true) {
        if (expectedBytes > 0) {
          if (inBuf.length < expectedBytes) return;
          const bytes = inBuf.subarray(0, expectedBytes);
          inBuf = inBuf.subarray(expectedBytes);
          expectedBytes = 0;
          const cb = literalResolve;
          literalResolve = null;
          cb(bytes);
          continue;
        }
        const line = readLine();
        if (line === null) return;
        transcript.push(line);

        if (state === 'login-addr-rest') {
          const m = /^ \{(\d+)\}$/.exec(line);
          if (!m) {
            send(`${loginTag} BAD unexpected\r\n`);
            state = 'idle';
            continue;
          }
          expectedBytes = Number(m[1]);
          state = 'login-pass';
          send('+ Ready for pass\r\n');
          literalResolve = (passBuf) => {
            transcript.push(`<PASS_LITERAL:${passBuf.length}>`);
            state = 'login-end';
          };
          continue;
        }
        if (state === 'login-end') {
          if (authOk) send(`${loginTag} OK LOGIN completed\r\n`);
          else send(`${loginTag} NO Invalid credential echoed\r\n`);
          state = 'idle';
          continue;
        }

        const sp = line.indexOf(' ');
        if (sp <= 0) continue;
        const tag = line.slice(0, sp);
        const rest = line.slice(sp + 1);
        commands.push(rest);

        if (/^CAPABILITY$/i.test(rest)) {
          send('* CAPABILITY IMAP4rev1 ID\r\n');
          send(`${tag} OK CAPABILITY completed\r\n`);
        } else if (/^LOGIN \{(\d+)\}$/i.test(rest)) {
          const size = Number(/^LOGIN \{(\d+)\}$/i.exec(rest)[1]);
          loginTag = tag;
          expectedBytes = size;
          send('+ Ready for user\r\n');
          literalResolve = (addrBuf) => {
            transcript.push(`<ADDR_LITERAL:${addrBuf.length}>`);
            state = 'login-addr-rest';
          };
        } else if (/^ID \(/i.test(rest)) {
          send('* ID ("name" "mock-imap")\r\n');
          send(`${tag} OK ID completed\r\n`);
        } else if (/^EXAMINE INBOX$/i.test(rest)) {
          send(`* ${exists} EXISTS\r\n`);
          send(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        } else if (/^UID SEARCH /i.test(rest)) {
          send(`* SEARCH ${unreadUids.join(' ')}\r\n`);
          send(`${tag} OK UID SEARCH completed\r\n`);
        } else if (/^UID FETCH /i.test(rest)) {
          const parts = [];
          for (const uid of unreadUids.slice(0, 10)) {
            const rawHeader = headerMap[uid] || 'From: "Test" <a@example.com>\r\nSubject: Hi\r\n\r\n';
            const headerBuf = Buffer.from(rawHeader, 'utf8');
            parts.push(Buffer.from(`* ${uid} FETCH (UID ${uid} INTERNALDATE "25-Dec-2026 07:00:00 +0000" BODY[HEADER.FIELDS (FROM REPLY-TO SUBJECT DATE)] {${headerBuf.length}}\r\n`, 'utf8'));
            parts.push(headerBuf);
            parts.push(Buffer.from(')\r\n', 'utf8'));
          }
          parts.push(Buffer.from(`${tag} OK UID FETCH completed\r\n`, 'utf8'));
          send(Buffer.concat(parts));
        } else if (/^LOGOUT$/i.test(rest)) {
          send('* BYE Logging out\r\n');
          send(`${tag} OK LOGOUT completed\r\n`);
        } else {
          send(`${tag} BAD unsupported\r\n`);
        }
      }
    };

    sock.write = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      inBuf = Buffer.concat([inBuf, buf]);
      processInput();
      return true;
    };

    queueMicrotask(() => {
      onConnect?.();
      send('* OK [CAPABILITY IMAP4rev1] Mock IMAP ready\r\n');
    });
    return sock;
  };

  return { tlsConnectImpl, commands, transcript };
}

test('imap-reader: mock TLS IMAP literal LOGIN, NetEase ID, read-only EXAMINE, Chinese MIME header & Reply-To, and safe auth failure', async () => {
  const specialAuth = ['pw', 'with "quote"', 'and space'].join(' ');
  const subjectMime = `=?UTF-8?B?${Buffer.from('账单提醒（重要）', 'utf8').toString('base64')}?=`;
  const mock = createMockImapConnect({
    authOk: true,
    exists: 120,
    unreadUids: [105, 102],
    headerMap: {
      105: `From: "Sender" <sender@example.com>\r\nReply-To: "Other)" <reply@other.example>\r\nSubject: ${subjectMime}\r\nDate: Fri, 25 Dec 2026 07:00:00 +0000\r\n\r\n`,
      102: `From: boss@example.com\r\nSubject: =?GBK?B?${Buffer.from([0xb2, 0xe2, 0xca, 0xd4]).toString('base64')}?=\r\n\r\n`,
    },
  });

  const res = await fetchImapUnread(
    { alias: 'netease', provider: '163', host: 'imap.163.com', port: 993, address: 'user@163.com', authCode: specialAuth },
    { tlsConnectImpl: mock.tlsConnectImpl, allowLoopbackForTest: true, timeoutMs: 3000 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.exists, 120);
  assert.equal(res.totalUnread, 2);
  assert.equal(res.more, false);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].uid, 105);
  assert.equal(res.items[0].subject, '账单提醒（重要）');
  assert.equal(res.items[0].from, '"Sender" <sender@example.com>');
  assert.equal(res.items[0].replyTo, '"Other)" <reply@other.example>');
  assert.equal(res.items[1].uid, 102);
  assert.equal(res.items[1].subject, '测试');

  const idIdx = mock.commands.findIndex((c) => c.startsWith('ID ('));
  const exIdx = mock.commands.findIndex((c) => c === 'EXAMINE INBOX');
  assert.ok(idIdx >= 0 && exIdx > idIdx, '163 预设必须在 EXAMINE INBOX 之前发送 ID');
  assert.ok(mock.commands.some((c) => c === 'UID SEARCH 21:120 UNSEEN NOT DELETED'));
  assert.equal(mock.commands.some((c) => /^(SELECT|STORE|EXPUNGE|DELETE)\b/i.test(c)), false, '必须严格只读');

  // Verify literal byte lengths used for LOGIN
  assert.ok(mock.transcript.includes(`<ADDR_LITERAL:${Buffer.byteLength('user@163.com')}>`));
  assert.ok(mock.transcript.includes(`<PASS_LITERAL:${Buffer.byteLength(specialAuth)}>`));

  // Auth failure returns safe Chinese message without echoing authCode
  const failMock = createMockImapConnect({ authOk: false });
  const failRes = await testImapConnection(
    { alias: 'qq', provider: 'qq', host: 'imap.qq.com', port: 993, address: 'user@qq.com', authCode: specialAuth },
    { tlsConnectImpl: failMock.tlsConnectImpl, allowLoopbackForTest: true, timeoutMs: 3000 },
  );
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /认证失败/);
  assert.equal(failRes.error.includes(specialAuth), false, '错误信息绝不能回显授权码');
});

test('routes-services: all 6 /api/services/mail/* routes enforce probe-before-save, reuse secret on update, never leak authCode, and block agents with 403', async (t) => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const firstCode = ['fix', 'mail', 'auth', '1'].join('-');
  let probeResult = { ok: false, error: '邮箱认证失败：请检查授权码' };
  let lastProbed = null;
  let unreadResult = {
    ok: true,
    exists: 5,
    totalUnread: 1,
    more: false,
    items: [{ uid: 42, subject: '测试', from: 'a@example.com', replyTo: '', at: 1700000000000 }],
  };

  const handle = createServicesRouteHandler({
    getCfg: () => ({}),
    getRoot: () => root,
    getStateDir: () => stateDir,
    writeConfigFile: () => {},
    imapTestImpl: async (acct) => {
      lastProbed = acct;
      return probeResult;
    },
    imapUnreadImpl: async () => unreadResult,
  });

  // 1. Agent access blocked with 403 on all 6 routes
  const mailRoutes = [
    ['GET', '/api/services/mail/status'],
    ['POST', '/api/services/mail/save'],
    ['POST', '/api/services/mail/delete'],
    ['POST', '/api/services/mail/unread'],
    ['POST', '/api/services/mail/drafts/save'],
    ['POST', '/api/services/mail/drafts/delete'],
  ];
  for (const [method, pathname] of mailRoutes) {
    const decision = evaluateAgentAccess({
      method,
      headers: { 'x-agent-token': 'agent-tok-1' },
      pathname,
      simulationPaused: false,
      simulationEnabled: true,
      mode: 'simulation',
      slangStoreWritable: true,
      stickerStoreWritable: true,
    });
    assert.equal(decision.action, 'respond', `${method} ${pathname} should block agent`);
    assert.equal(decision.status, 403, `${method} ${pathname} should return 403`);
  }

  // 2. Initial status lists all presets
  const status0 = await callRoute(handle, 'GET', '/api/services/mail/status');
  assert.equal(status0.status, 200);
  assert.equal(status0.body.ok, true);
  assert.equal(status0.body.presets.length, Object.keys(MAIL_IMAP_PRESETS).length);
  assert.deepEqual(status0.body.accounts, []);
  assert.deepEqual(status0.body.drafts, []);

  // 3. Probe failure rejects save without persisting
  const failedSave = await callRoute(handle, 'POST', '/api/services/mail/save', {
    alias: 'work',
    provider: '163',
    address: 'me@163.com',
    authCode: firstCode,
  });
  assert.equal(failedSave.status, 400);
  assert.equal(failedSave.body.ok, false);
  assert.equal(readMailImapAccounts(stateDir).length, 0);
  assert.equal(lastProbed.host, 'imap.163.com');
  assert.equal(lastProbed.port, 993);

  // 4. Probe success persists without leaking authCode
  probeResult = { ok: true, exists: 12 };
  const okSave = await callRoute(handle, 'POST', '/api/services/mail/save', {
    alias: 'work',
    provider: '163',
    address: 'me@163.com',
    authCode: firstCode,
  });
  assert.equal(okSave.status, 200);
  assert.equal(okSave.body.ok, true);
  assert.equal(okSave.body.exists, 12);
  assert.equal(JSON.stringify(okSave.body).includes(firstCode), false);

  // 5. Updating existing alias with blank authCode reuses stored authCode
  lastProbed = null;
  const updSave = await callRoute(handle, 'POST', '/api/services/mail/save', {
    alias: 'work',
    provider: '163',
    address: 'me2@163.com',
    authCode: '',
  });
  assert.equal(updSave.status, 200);
  assert.equal(lastProbed.authCode, firstCode);
  assert.equal(updSave.body.account.address, 'me2@163.com');
  assert.equal(JSON.stringify(updSave.body).includes(firstCode), false);

  // 6. Status still does not leak authCode
  const status1 = await callRoute(handle, 'GET', '/api/services/mail/status');
  assert.equal(status1.status, 200);
  assert.equal(status1.body.accounts.length, 1);
  assert.equal(JSON.stringify(status1.body).includes(firstCode), false);

  // 7. Unread: 404 missing, 200 ok, 502 upstream error
  const unreadMissing = await callRoute(handle, 'POST', '/api/services/mail/unread', { alias: 'ghost' });
  assert.equal(unreadMissing.status, 404);
  const unreadOk = await callRoute(handle, 'POST', '/api/services/mail/unread', { alias: 'work' });
  assert.equal(unreadOk.status, 200);
  assert.equal(unreadOk.body.totalUnread, 1);
  assert.equal(unreadOk.body.items[0].uid, 42);
  unreadResult = { ok: false, error: '连接超时' };
  const unreadFail = await callRoute(handle, 'POST', '/api/services/mail/unread', { alias: 'work' });
  assert.equal(unreadFail.status, 502);

  // 8. Drafts save/delete
  const badDraft = await callRoute(handle, 'POST', '/api/services/mail/drafts/save', { subject: '', body: 'x' });
  assert.equal(badDraft.status, 400);
  const okDraft = await callRoute(handle, 'POST', '/api/services/mail/drafts/save', {
    alias: 'work',
    to: 'friend@example.com',
    subject: 'Hi',
    body: 'Hello locally',
  });
  assert.equal(okDraft.status, 200);
  assert.equal(okDraft.body.drafts.length, 1);
  const delDraft = await callRoute(handle, 'POST', '/api/services/mail/drafts/delete', { id: okDraft.body.draft.id });
  assert.equal(delDraft.status, 200);
  assert.equal(delDraft.body.deleted, true);
  assert.equal(delDraft.body.drafts.length, 0);

  // 9. Delete account
  const delAcct = await callRoute(handle, 'POST', '/api/services/mail/delete', { alias: 'work' });
  assert.equal(delAcct.status, 200);
  assert.equal(delAcct.body.deleted, true);
  assert.equal(delAcct.body.accounts.length, 0);
});
