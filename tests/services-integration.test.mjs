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
import { buildStandaloneProviderRouter } from '../console/standalone-llm-ctx.js';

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
