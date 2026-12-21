// PKG-V30-B：推理层 Provider 抽象 + 本地 Ollama + 隐私感知路由离线单测。
// 100% 离线：所有 HTTP 仅连本机 127.0.0.1:0 mock server，绝不请求外网。
// 所有合成 API Key / 凭据 URL 均运行时拼接，避免触发 privacy-scan。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  ROUTE_TIERS,
  PRIVACY_LEVELS,
  DEFAULT_LOCAL_PROVIDERS,
  resolveModelRoutes,
  routeSignature,
} from '../runtime/kernel/model-routing.js';
import {
  PROVIDER_KINDS,
  PROVIDER_CODES,
  createOpenAICompatProvider,
  createDshProviderAdapter,
  createProviderRouter,
} from '../runtime/kernel/providers.js';

const API_KEY = 'sk-' + 'fixture_' + 'test01';
const OTHER_KEY = 'sk-' + 'fixture_' + 'other02';
const CREDENTIAL_URL = ['https://', 'user', ':', 'pass', '@', 'example.com'].join('');

// ---------- 本机 mock 服务 ----------
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  } catch { /* 连接已断开 */ }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server, timers) {
  if (timers) {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

function createCloudMock() {
  const state = { modelsCalls: 0, chatCalls: 0, modelAuth: [], chatAuth: [], chatBodies: [], timers: new Set() };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    readBody(req).then((raw) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let json = null;
      try { json = JSON.parse(raw); } catch { json = null; }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        state.modelsCalls += 1;
        state.modelAuth.push(req.headers.authorization || '');
        sendJson(res, 200, { object: 'list', data: [{ id: 'cloud-mock-a' }, { id: 'cloud-mock-b' }] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        state.chatCalls += 1;
        state.chatBodies.push(json);
        state.chatAuth.push(req.headers.authorization || '');
        const model = json && typeof json === 'object' ? json.model : '';
        if (model === 'slow-model') {
          const timer = setTimeout(() => sendJson(res, 200, { choices: [{ message: { content: '迟到' } }] }), 3000);
          state.timers.add(timer);
          return;
        }
        if (model === 'echo-error-key') {
          sendJson(res, 500, { error: 'upstream rejected ' + (req.headers.authorization || '') });
          return;
        }
        if (model === 'bad-json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"choices": [');
          return;
        }
        if (model === 'http-500') {
          sendJson(res, 500, { error: 'boom' });
          return;
        }
        if (model === 'bad-shape') {
          sendJson(res, 200, { choices: [] });
          return;
        }
        if (model === 'no-usage') {
          sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: '纯文本回答' } }] });
          return;
        }
        sendJson(res, 200, {
          id: 'chatcmpl-mock-1',
          choices: [{
            message: {
              role: 'assistant',
              content: '你好，我是 mock',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }],
            },
          }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        });
        return;
      }
      sendJson(res, 404, { error: 'not-found' });
    });
  });
  return { server, state };
}

function createOllamaMock(options = {}) {
  const state = { tagsCalls: 0, chatCalls: 0, chatAuths: [], chatBodies: [], timers: new Set() };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    readBody(req).then((raw) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let json = null;
      try { json = JSON.parse(raw); } catch { json = null; }
      if (req.method === 'GET' && url.pathname === '/api/tags') {
        state.tagsCalls += 1;
        if (options.failTags) {
          sendJson(res, 500, { error: 'tags failed' });
          return;
        }
        sendJson(res, 200, { models: [{ name: 'qwen2.5:7b' }, { name: 'llama3:8b' }] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        state.chatCalls += 1;
        state.chatAuths.push(req.headers.authorization || '');
        state.chatBodies.push(json);
        if (options.failChat) {
          sendJson(res, 500, { error: 'ollama boom' });
          return;
        }
        sendJson(res, 200, {
          choices: [{ message: { role: 'assistant', content: '本地模型回答' } }],
          usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
        });
        return;
      }
      sendJson(res, 404, { error: 'not-found' });
    });
  });
  return { server, state };
}

// ---------- 1. model-routing 隐私感知扩展 + 向后兼容 ----------
test('1. 常量与 model-routing：向后兼容 public/缺省，local-only 硬隔离，private 本地优先', () => {
  assert.deepEqual([...PROVIDER_KINDS], ['dsh', 'openai-compat', 'ollama']);
  assert.ok(Object.isFrozen(PROVIDER_KINDS) && Object.isFrozen(PROVIDER_CODES));
  assert.equal(PROVIDER_CODES.invalidConfig, 'provider-invalid-config');
  assert.equal(PROVIDER_CODES.ssrfBlocked, 'provider-ssrf-blocked');
  assert.equal(PROVIDER_CODES.nonLocalBlocked, 'provider-non-local-blocked');
  assert.equal(PROVIDER_CODES.missingApiKey, 'provider-missing-api-key');
  assert.equal(PROVIDER_CODES.localProviderUnavailable, 'local-provider-unavailable');
  assert.equal(PROVIDER_CODES.allProvidersFailed, 'all-providers-failed');
  assert.equal(PROVIDER_CODES.timeout, 'provider-timeout');
  assert.equal(PROVIDER_CODES.upstreamError, 'provider-upstream-error');
  assert.equal(PROVIDER_CODES.invalidResponse, 'provider-invalid-response');

  assert.deepEqual([...ROUTE_TIERS], ['chat', 'reflection', 'research']);
  assert.deepEqual([...PRIVACY_LEVELS], ['public', 'private', 'local-only']);
  assert.ok(Object.isFrozen(PRIVACY_LEVELS));
  assert.deepEqual([...DEFAULT_LOCAL_PROVIDERS], ['ollama', 'lm-studio', 'local-openai']);
  assert.ok(Object.isFrozen(DEFAULT_LOCAL_PROVIDERS));

  // 缺省 / public 与既有行为完全一致
  const routing = {
    enabled: true,
    tiers: { chat: { model: 'chat-model', effort: 'low' }, reflection: { model: 'deep-model', effort: 'max' } },
    fallback: [{ provider: 'backup', model: 'safe-model' }],
  };
  const dsh = { provider: 'main', model: 'base-model', reasoningEffort: 'max' };
  const legacy = ['main/chat-model@low', 'backup/safe-model@max', 'main/base-model@max'];
  assert.deepEqual(resolveModelRoutes({ tier: 'chat', routing, dsh }).map(routeSignature), legacy);
  assert.deepEqual(resolveModelRoutes({ tier: 'chat', routing, dsh, privacy: 'public' }).map(routeSignature), legacy);
  assert.equal(resolveModelRoutes({ tier: 'chat', routing: { enabled: false, tiers: { chat: { model: 'x' } } }, dsh }).length, 1);
  const dup = resolveModelRoutes({
    tier: 'chat',
    routing: { enabled: true, tiers: { chat: { provider: 'main', model: 'chat-model' } }, fallback: [{ provider: 'main', model: 'chat-model' }, { provider: 'backup', model: 'safe' }] },
    dsh,
  });
  assert.deepEqual(dup.map(routeSignature), ['main/chat-model@max', 'backup/safe@max', 'main/base-model@max']);

  // local-only：仅保留本地 Provider 路由，privateTier 优先
  const routing2 = {
    enabled: true,
    tiers: { chat: { provider: 'main', model: 'chat-model' } },
    privateTier: { provider: 'ollama', model: 'qwen2.5' },
    fallback: [{ provider: 'lm-studio', model: 'qwen2.5-7b' }, { provider: 'backup', model: 'safe-model' }],
  };
  const dsh2 = { provider: 'main', model: 'base-model' };
  const localOnly = resolveModelRoutes({ tier: 'chat', routing: routing2, dsh: dsh2, privacy: 'local-only' });
  assert.deepEqual(localOnly.map(routeSignature), ['ollama/qwen2.5@-', 'lm-studio/qwen2.5-7b@-']);
  assert.ok(localOnly.every((route) => route.provider !== 'main' && route.provider !== 'backup'));

  // 无本地路由 → []，绝不回退云端 base
  const noLocal = resolveModelRoutes({
    tier: 'chat',
    routing: { enabled: true, tiers: { chat: { provider: 'main', model: 'chat-model' } }, fallback: [{ provider: 'backup', model: 'safe-model' }] },
    dsh: { provider: 'main', model: 'base-model' },
    privacy: 'local-only',
  });
  assert.deepEqual(noLocal, []);

  // base 本身是本地 Provider 时保留
  const baseLocal = resolveModelRoutes({ tier: 'chat', routing: null, dsh: { provider: 'ollama', model: 'qwen2.5:7b' }, privacy: 'local-only' });
  assert.deepEqual(baseLocal.map(routeSignature), ['ollama/qwen2.5:7b@-']);

  // 自定义 localProviders（Array / Set）与空数组
  const customRouting = {
    enabled: true,
    tiers: { chat: { provider: 'ollama', model: 'm1' } },
    fallback: [{ provider: 'custom-local', model: 'm2' }, { provider: 'lm-studio', model: 'm3' }],
  };
  const customArr = resolveModelRoutes({ tier: 'chat', routing: customRouting, dsh: dsh2, privacy: 'local-only', localProviders: ['CUSTOM-LOCAL'] });
  assert.deepEqual(customArr.map(routeSignature), ['custom-local/m2@-']);
  const customSet = resolveModelRoutes({ tier: 'chat', routing: customRouting, dsh: dsh2, privacy: 'local-only', localProviders: new Set(['lm-studio', '']) });
  assert.deepEqual(customSet.map(routeSignature), ['lm-studio/m3@-']);
  assert.deepEqual(resolveModelRoutes({ tier: 'chat', routing: customRouting, dsh: dsh2, privacy: 'local-only', localProviders: [] }), []);

  // private：privateTier + 本地路由排前，其余保持原有兜底顺序，且去重
  const priv = resolveModelRoutes({ tier: 'chat', routing: routing2, dsh: dsh2, privacy: 'private' });
  assert.deepEqual(priv.map(routeSignature), [
    'ollama/qwen2.5@-', 'lm-studio/qwen2.5-7b@-', 'main/chat-model@-', 'backup/safe-model@-', 'main/base-model@-',
  ]);
  const privDedupe = resolveModelRoutes({
    tier: 'chat',
    routing: {
      enabled: true,
      tiers: { chat: { provider: 'main', model: 'chat-model' } },
      privateTier: { provider: 'lm-studio', model: 'qwen2.5-7b' },
      fallback: [{ provider: 'lm-studio', model: 'qwen2.5-7b' }],
    },
    dsh: dsh2,
    privacy: 'private',
  });
  assert.deepEqual(privDedupe.map(routeSignature), ['lm-studio/qwen2.5-7b@-', 'main/chat-model@-', 'main/base-model@-']);
});

// ---------- 2. OpenAI-compat 云端 Provider（本机 mock） ----------
test('2. createOpenAICompatProvider（云端 + 本机 mock）：不回显 Key、health、complete 标准化、缺 Key、超时与错误清洗', async () => {
  const mock = createCloudMock();
  const port = await listen(mock.server);
  try {
    const baseUrl = 'http://127.0.0.1:' + port;
    const provider = createOpenAICompatProvider({
      id: 'cloud-a', baseUrl, apiKey: API_KEY, allowLoopbackHttp: true, defaultModel: 'mock-model', timeoutMs: 1500,
    });
    assert.equal(provider.id, 'cloud-a');
    assert.equal(provider.kind, 'openai-compat');
    assert.equal(provider.local, false);
    assert.ok(Object.isFrozen(provider));
    const desc = provider.describe();
    assert.deepEqual(desc, { id: 'cloud-a', kind: 'openai-compat', local: false, defaultModel: 'mock-model', configured: true, baseUrlKind: 'remote' });
    assert.ok(!JSON.stringify(desc).includes(API_KEY), 'describe 不得回显 API Key');

    const health = await provider.health();
    assert.deepEqual(health, { ok: true, id: 'cloud-a', kind: 'openai-compat', local: false, models: ['cloud-mock-a', 'cloud-mock-b'] });
    assert.equal(mock.state.modelsCalls, 1);
    assert.equal(mock.state.modelAuth[0], 'Bearer ' + API_KEY);

    const done = await provider.complete({
      messages: [{ role: 'user', content: '你好' }],
      tools: [{ type: 'function', function: { name: 'get_weather' } }],
      temperature: 0.2,
      maxTokens: 64,
    });
    assert.deepEqual(done, {
      ok: true,
      provider: 'cloud-a',
      model: 'mock-model',
      local: false,
      text: '你好，我是 mock',
      toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' }],
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    });
    const sent = mock.state.chatBodies[0];
    assert.equal(sent.model, 'mock-model');
    assert.deepEqual(sent.messages, [{ role: 'user', content: '你好' }]);
    assert.equal(sent.temperature, 0.2);
    assert.equal(sent.max_tokens, 64);
    assert.equal(sent.tools.length, 1);
    assert.equal(mock.state.chatAuth[0], 'Bearer ' + API_KEY);

    // 无 usage / 无 tool_calls 也归一化
    const plain = await provider.complete({ messages: [{ role: 'user', content: 'hi' }], model: 'no-usage' });
    assert.equal(plain.ok, true);
    assert.equal(plain.model, 'no-usage');
    assert.equal(plain.text, '纯文本回答');
    assert.deepEqual(plain.toolCalls, []);
    assert.deepEqual(plain.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });

    // 缺 Key 直接拒绝且 0 次请求
    const before = mock.state.modelsCalls + mock.state.chatCalls;
    const noKey = createOpenAICompatProvider({ id: 'cloud-nokey', baseUrl, allowLoopbackHttp: true });
    assert.equal(noKey.describe().configured, false);
    assert.deepEqual(await noKey.health(), { ok: false, code: PROVIDER_CODES.missingApiKey });
    assert.deepEqual(await noKey.complete({ messages: [] }), { ok: false, code: PROVIDER_CODES.missingApiKey, provider: 'cloud-nokey', local: false });
    assert.equal(mock.state.modelsCalls + mock.state.chatCalls, before);

    // apiKeyEnv 读取 env；apiKey 优先于 env
    const viaEnv = createOpenAICompatProvider({
      id: 'cloud-env', baseUrl, allowLoopbackHttp: true, apiKeyEnv: 'WHALE_TEST_PROVIDER_KEY', env: { WHALE_TEST_PROVIDER_KEY: API_KEY },
    });
    assert.equal(viaEnv.describe().configured, true);
    assert.equal((await viaEnv.health()).ok, true);
    assert.equal(mock.state.modelAuth[mock.state.modelAuth.length - 1], 'Bearer ' + API_KEY);
    const priority = createOpenAICompatProvider({
      id: 'cloud-pri', baseUrl, allowLoopbackHttp: true, apiKey: OTHER_KEY, apiKeyEnv: 'WHALE_TEST_PROVIDER_KEY', env: { WHALE_TEST_PROVIDER_KEY: API_KEY },
    });
    assert.equal((await priority.health()).ok, true);
    assert.equal(mock.state.modelAuth[mock.state.modelAuth.length - 1], 'Bearer ' + OTHER_KEY);

    // 错误清洗：上游错误体回显 Key 时，返回对象不含 Key
    const echoed = await provider.complete({ messages: [], model: 'echo-error-key' });
    assert.deepEqual(echoed, { ok: false, code: PROVIDER_CODES.upstreamError, provider: 'cloud-a', local: false });
    assert.ok(!JSON.stringify(echoed).includes(API_KEY), '错误返回不得泄漏 API Key');

    // 非 2xx / 畸形 JSON / 畸形结构
    assert.deepEqual(await provider.complete({ messages: [], model: 'http-500' }), { ok: false, code: PROVIDER_CODES.upstreamError, provider: 'cloud-a', local: false });
    assert.deepEqual(await provider.complete({ messages: [], model: 'bad-json' }), { ok: false, code: PROVIDER_CODES.invalidResponse, provider: 'cloud-a', local: false });
    assert.deepEqual(await provider.complete({ messages: [], model: 'bad-shape' }), { ok: false, code: PROVIDER_CODES.invalidResponse, provider: 'cloud-a', local: false });

    // 超时熔断
    const fast = createOpenAICompatProvider({ id: 'cloud-fast', baseUrl, apiKey: API_KEY, allowLoopbackHttp: true, timeoutMs: 150 });
    const started = Date.now();
    const slow = await fast.complete({ messages: [{ role: 'user', content: '慢' }], model: 'slow-model' });
    assert.deepEqual(slow, { ok: false, code: PROVIDER_CODES.timeout, provider: 'cloud-fast', local: false });
    assert.ok(Date.now() - started < 2000, '超时应快速返回');
  } finally {
    await closeServer(mock.server, mock.state.timers);
  }
});

// ---------- 3. Ollama 本地模式 ----------
test('3. Ollama 本地模式：无 Key 可用、探 /api/tags、强制仅回环（非回环 0 次 fetch）', async () => {
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('必须零网络调用'); };
  for (const baseUrl of ['https://evil.example', 'http://10.0.0.8', 'http://192.168.1.2:11434']) {
    const bad = createOpenAICompatProvider({ id: 'ollama', kind: 'ollama', baseUrl, fetchImpl: spyFetch });
    assert.equal(bad.local, true);
    assert.equal(bad.kind, 'ollama');
    assert.equal(bad.describe().configured, false);
    assert.equal(bad.describe().baseUrlKind, 'local');
    assert.deepEqual(await bad.health(), { ok: false, code: PROVIDER_CODES.nonLocalBlocked });
    assert.deepEqual(
      await bad.complete({ messages: [{ role: 'user', content: 'x' }] }),
      { ok: false, code: PROVIDER_CODES.nonLocalBlocked, provider: 'ollama', local: true },
    );
  }
  // localOnly:true 的非 ollama kind 同样强制回环；非 http(s) 协议拒绝
  const localOnlyBad = createOpenAICompatProvider({ id: 'my-local', localOnly: true, baseUrl: 'https://evil.example', fetchImpl: spyFetch });
  assert.equal(localOnlyBad.local, true);
  assert.deepEqual(await localOnlyBad.complete({}), { ok: false, code: PROVIDER_CODES.nonLocalBlocked, provider: 'my-local', local: true });
  const ftpLocal = createOpenAICompatProvider({ id: 'ollama', kind: 'ollama', baseUrl: 'ftp://127.0.0.1', fetchImpl: spyFetch });
  assert.deepEqual(await ftpLocal.health(), { ok: false, code: PROVIDER_CODES.nonLocalBlocked });
  // 非法 URL / 内嵌凭据 → invalidConfig
  const notUrl = createOpenAICompatProvider({ id: 'ollama', kind: 'ollama', baseUrl: 'not a url', fetchImpl: spyFetch });
  assert.equal(notUrl.describe().configured, false);
  assert.deepEqual(await notUrl.complete({}), { ok: false, code: PROVIDER_CODES.invalidConfig, provider: 'ollama', local: true });
  const credLocal = createOpenAICompatProvider({
    id: 'ollama', kind: 'ollama', baseUrl: ['http://', 'user', ':', 'pass', '@', '127.0.0.1:11434'].join(''), fetchImpl: spyFetch,
  });
  assert.deepEqual(await credLocal.complete({}), { ok: false, code: PROVIDER_CODES.invalidConfig, provider: 'ollama', local: true });
  assert.equal(fetchCalls, 0, '本地硬隔离拒绝路径必须 0 次 fetch');

  // 回环 IPv6 / localhost 允许（仅校验配置，不触网）
  assert.equal(createOpenAICompatProvider({ id: 'ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', fetchImpl: spyFetch }).describe().configured, true);
  assert.equal(createOpenAICompatProvider({ id: 'ollama', kind: 'ollama', baseUrl: 'http://[::1]:11434', fetchImpl: spyFetch }).describe().configured, true);

  // 本机 mock 全链路：无 Key 可用
  const mock = createOllamaMock();
  const port = await listen(mock.server);
  try {
    const ollama = createOpenAICompatProvider({ id: 'ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:' + port, defaultModel: 'qwen2.5:7b' });
    assert.deepEqual(ollama.describe(), { id: 'ollama', kind: 'ollama', local: true, defaultModel: 'qwen2.5:7b', configured: true, baseUrlKind: 'local' });
    const health = await ollama.health();
    assert.deepEqual(health, { ok: true, id: 'ollama', kind: 'ollama', local: true, models: ['qwen2.5:7b', 'llama3:8b'] });
    assert.equal(mock.state.tagsCalls, 1);
    const done = await ollama.complete({ messages: [{ role: 'user', content: '本地问一句' }] });
    assert.deepEqual(done, {
      ok: true,
      provider: 'ollama',
      model: 'qwen2.5:7b',
      local: true,
      text: '本地模型回答',
      toolCalls: [],
      usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
    });
    assert.equal(mock.state.chatCalls, 1);
    assert.equal(mock.state.chatAuths[0], '', '本地 Ollama 不应带 Authorization');
    assert.equal(mock.state.chatBodies[0].model, 'qwen2.5:7b');
  } finally {
    await closeServer(mock.server, mock.state.timers);
  }
});

// ---------- 4. 云端 SSRF 守卫 ----------
test('4. 云端 SSRF 守卫：拒绝明文 http、私网 IP、IPv4 映射私网、内嵌凭据与私有后缀（0 次 fetch）', async () => {
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('必须零网络调用'); };
  const ssrfBlockedUrls = [
    'http://api.example.com',
    'https://10.0.0.8',
    'https://[::ffff:127.0.0.1]',
    'https://192.168.1.5',
    'https://172.20.0.1',
    'https://169.254.169.254',
    'https://0.1.2.3',
    'https://[fe80::1]',
    'https://[fd00::1]',
    'https://[fc00::1]',
    'https://[::]',
    'https://router.local',
    'https://metadata.google.internal',
    'https://app.localhost',
    'http://127.0.0.1:8080',
    'http://localhost:8080',
    'http://[::1]:8080',
  ];
  for (const baseUrl of ssrfBlockedUrls) {
    const provider = createOpenAICompatProvider({ id: 'cloud-ssrf', baseUrl, apiKey: API_KEY, fetchImpl: spyFetch });
    assert.equal(provider.describe().configured, false, '应判为不可用: ' + baseUrl);
    assert.deepEqual(await provider.health(), { ok: false, code: PROVIDER_CODES.ssrfBlocked }, 'health: ' + baseUrl);
    assert.deepEqual(
      await provider.complete({ messages: [] }),
      { ok: false, code: PROVIDER_CODES.ssrfBlocked, provider: 'cloud-ssrf', local: false },
      'complete: ' + baseUrl,
    );
  }
  // 内嵌凭据 → invalidConfig
  const credProvider = createOpenAICompatProvider({ id: 'cloud-cred', baseUrl: CREDENTIAL_URL, apiKey: API_KEY, fetchImpl: spyFetch });
  assert.deepEqual(await credProvider.health(), { ok: false, code: PROVIDER_CODES.invalidConfig });
  assert.deepEqual(await credProvider.complete({}), { ok: false, code: PROVIDER_CODES.invalidConfig, provider: 'cloud-cred', local: false });
  assert.equal(fetchCalls, 0);

  // 允许的形态：https 回环、公网 https、显式放行的本机 http（仅配置校验，不触网）
  for (const baseUrl of ['https://localhost:8443', 'https://api.example.com', 'https://api.example.com/v1']) {
    const provider = createOpenAICompatProvider({ id: 'cloud-ok', baseUrl, apiKey: API_KEY, fetchImpl: spyFetch });
    assert.equal(provider.describe().configured, true, '应为可配置: ' + baseUrl);
    assert.equal(provider.describe().baseUrlKind, 'remote');
  }
  const loopHttp = createOpenAICompatProvider({ id: 'cloud-loop-http', baseUrl: 'http://127.0.0.1:8080', apiKey: API_KEY, allowLoopbackHttp: true, fetchImpl: spyFetch });
  assert.equal(loopHttp.describe().configured, true);
  assert.equal(createOpenAICompatProvider({ id: 'bad-url', baseUrl: ':::not-a-url', apiKey: API_KEY, fetchImpl: spyFetch }).describe().configured, false);
  assert.equal(createOpenAICompatProvider({ id: 'bad-proto', baseUrl: 'ftp://api.example.com', apiKey: API_KEY, fetchImpl: spyFetch }).describe().configured, false);
  assert.equal(fetchCalls, 0);
});

// ---------- 5. DSH Provider 适配器 ----------
test('5. createDshProviderAdapter：正常调用、健康异常隔离、缺 invoke 报错', async () => {
  const calls = [];
  const adapter = createDshProviderAdapter({
    invoke: async (params) => {
      calls.push(params);
      return {
        ok: true, provider: 'dsh', model: params.model || 'deepseek-flash', local: false,
        text: 'dsh 回答', toolCalls: [], usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
      };
    },
    healthCheck: async () => ({ ok: true, models: ['deepseek-flash'] }),
  });
  assert.equal(adapter.id, 'dsh');
  assert.equal(adapter.kind, 'dsh');
  assert.equal(adapter.local, false);
  assert.ok(Object.isFrozen(adapter));
  assert.deepEqual(adapter.describe(), { id: 'dsh', kind: 'dsh', local: false, defaultModel: 'deepseek-flash', configured: true, baseUrlKind: 'host' });

  const health = await adapter.health();
  assert.equal(health.ok, true);
  assert.equal(health.id, 'dsh');
  assert.deepEqual(health.models, ['deepseek-flash']);

  const done = await adapter.complete({ messages: [{ role: 'user', content: '你好' }], model: 'deepseek-flash' });
  assert.equal(done.ok, true);
  assert.equal(done.text, 'dsh 回答');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { messages: [{ role: 'user', content: '你好' }], model: 'deepseek-flash' });

  // 健康检查异常隔离（异步 / 同步抛错）
  const brokenHealth = createDshProviderAdapter({ invoke: async () => ({ ok: true }), healthCheck: async () => { throw new Error('boom'); } });
  assert.deepEqual(await brokenHealth.health(), { ok: false, code: PROVIDER_CODES.upstreamError });
  const syncThrowHealth = createDshProviderAdapter({ invoke: async () => ({ ok: true }), healthCheck: () => { throw new Error('sync boom'); } });
  assert.deepEqual(await syncThrowHealth.health(), { ok: false, code: PROVIDER_CODES.upstreamError });

  // invoke 抛错隔离
  const brokenInvoke = createDshProviderAdapter({ invoke: async () => { throw new Error('invoke boom'); } });
  assert.deepEqual(await brokenInvoke.complete({ messages: [] }), { ok: false, code: PROVIDER_CODES.upstreamError, provider: 'dsh', local: false });

  // 缺 invoke → invalidConfig
  const missing = createDshProviderAdapter({});
  assert.equal(missing.describe().configured, false);
  assert.deepEqual(await missing.complete({ messages: [] }), { ok: false, code: PROVIDER_CODES.invalidConfig, provider: 'dsh', local: false });
  assert.equal((await missing.health()).ok, false);

  // 自定义 id/defaultModel 与字符串返回值归一化
  const custom = createDshProviderAdapter({ id: 'dsh-main', defaultModel: 'm1', invoke: async () => '纯字符串回答' });
  assert.equal(custom.id, 'dsh-main');
  assert.equal(custom.describe().defaultModel, 'm1');
  const strRes = await custom.complete({ messages: [] });
  assert.equal(strRes.ok, true);
  assert.equal(strRes.text, '纯字符串回答');
  assert.equal(strRes.provider, 'dsh-main');
  assert.equal(strRes.model, 'm1');
});

// ---------- 6. Provider 路由 ----------
test('6. createProviderRouter：local-only 硬隔离、失败降级链与 attempted 记录', async () => {
  const cloudMock = createCloudMock();
  const cloudPort = await listen(cloudMock.server);
  const ollamaMock = createOllamaMock();
  const ollamaPort = await listen(ollamaMock.server);
  const failingOllama = createOllamaMock({ failChat: true });
  const failingOllamaPort = await listen(failingOllama.server);
  try {
    const cloudMain = createOpenAICompatProvider({
      id: 'cloud-main', baseUrl: 'http://127.0.0.1:' + cloudPort, allowLoopbackHttp: true, apiKey: API_KEY, defaultModel: 'mock-model',
    });
    const cloudBackup = createOpenAICompatProvider({
      id: 'cloud-backup', baseUrl: 'http://127.0.0.1:' + cloudPort, allowLoopbackHttp: true, apiKey: API_KEY, defaultModel: 'mock-model',
    });
    const ollama = createOpenAICompatProvider({
      id: 'ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:' + ollamaPort, defaultModel: 'qwen2.5:7b',
    });
    const ollamaBroken = createOpenAICompatProvider({
      id: 'ollama-broken', kind: 'ollama', baseUrl: 'http://127.0.0.1:' + failingOllamaPort, defaultModel: 'qwen2.5:7b',
    });

    const router = createProviderRouter({
      providers: [cloudMain, cloudBackup, ollama, null, { id: '' }, { id: 'no-complete', describe() { return { id: 'no-complete' }; } }],
      routing: {
        enabled: true,
        tiers: { chat: { provider: 'cloud-main', model: 'http-500' } },
        fallback: [{ provider: 'cloud-backup', model: 'mock-model' }, { provider: 'ollama', model: 'qwen2.5:7b' }],
      },
      dsh: { provider: 'cloud-main', model: 'mock-model' },
    });
    const listed = router.list();
    assert.deepEqual(listed.map((item) => item.id), ['cloud-main', 'cloud-backup', 'ollama']);
    assert.equal(listed[2].local, true);
    assert.equal(listed[0].local, false);
    assert.ok(!JSON.stringify(listed).includes(API_KEY), 'list() 不得回显 API Key');

    // A. local-only：仅命中本地 Ollama，云端 mock 调用次数严格为 0
    const cloudChatBefore = cloudMock.state.chatCalls;
    const cloudModelsBefore = cloudMock.state.modelsCalls;
    const localRes = await router.complete({ privacy: 'local-only', messages: [{ role: 'user', content: '本地隐私问题' }] });
    assert.equal(localRes.ok, true);
    assert.equal(localRes.provider, 'ollama');
    assert.equal(localRes.model, 'qwen2.5:7b');
    assert.equal(localRes.local, true);
    assert.equal(localRes.text, '本地模型回答');
    assert.deepEqual(localRes.attempted, [{ provider: 'ollama', model: 'qwen2.5:7b', local: true, ok: true, code: '' }]);
    assert.equal(cloudMock.state.chatCalls, cloudChatBefore, 'local-only 下云端 chat 调用次数必须为 0');
    assert.equal(cloudMock.state.modelsCalls, cloudModelsBefore, 'local-only 下云端 models 调用次数必须为 0');
    assert.equal(ollamaMock.state.chatCalls, 1);

    // B. local-only + 本地 Provider 返回 500 → local-provider-unavailable，绝不回退云端
    const brokenRouter = createProviderRouter({
      providers: [cloudMain, cloudBackup, ollamaBroken],
      routing: {
        enabled: true,
        tiers: { chat: { provider: 'ollama-broken', model: 'qwen2.5:7b' } },
        fallback: [{ provider: 'cloud-backup', model: 'mock-model' }],
      },
      dsh: { provider: 'cloud-main', model: 'mock-model' },
    });
    const brokenRes = await brokenRouter.complete({ privacy: 'local-only', messages: [{ role: 'user', content: '隐私问题' }] });
    assert.deepEqual(brokenRes, {
      ok: false,
      code: PROVIDER_CODES.localProviderUnavailable,
      attempted: [{ provider: 'ollama-broken', model: 'qwen2.5:7b', local: true, ok: false, code: PROVIDER_CODES.upstreamError }],
    });
    assert.equal(failingOllama.state.chatCalls, 1);
    assert.equal(cloudMock.state.chatCalls, cloudChatBefore, '本地全部失败时云端调用次数必须严格为 0');
    assert.equal(cloudMock.state.modelsCalls, cloudModelsBefore, '本地全部失败时云端 models 调用次数必须严格为 0');

    // C. local-only + 没有任何本地 Provider 实例 → 候选为空 → local-provider-unavailable
    const cloudOnlyRouter = createProviderRouter({
      providers: [cloudMain, cloudBackup],
      routing: {
        enabled: true,
        tiers: { chat: { provider: 'cloud-main', model: 'mock-model' } },
        fallback: [{ provider: 'ollama', model: 'qwen2.5:7b' }],
      },
      dsh: { provider: 'cloud-main', model: 'mock-model' },
    });
    assert.deepEqual(
      await cloudOnlyRouter.complete({ privacy: 'local-only', messages: [{ role: 'user', content: '隐私问题' }] }),
      { ok: false, code: PROVIDER_CODES.localProviderUnavailable, attempted: [] },
    );
    assert.equal(cloudMock.state.chatCalls, cloudChatBefore, '无本地 Provider 时云端调用次数必须严格为 0');

    // D. 普通模式：主 Provider 失败自动降级到备用 Provider，attempted 记录完整尝试链
    const fallbackRes = await router.complete({ messages: [{ role: 'user', content: '普通问题' }] });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.provider, 'cloud-backup');
    assert.equal(fallbackRes.model, 'mock-model');
    assert.equal(fallbackRes.local, false);
    assert.equal(fallbackRes.text, '你好，我是 mock');
    assert.deepEqual(fallbackRes.toolCalls, [{ id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' }]);
    assert.deepEqual(fallbackRes.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18 });
    assert.deepEqual(fallbackRes.attempted, [
      { provider: 'cloud-main', model: 'http-500', local: false, ok: false, code: PROVIDER_CODES.upstreamError },
      { provider: 'cloud-backup', model: 'mock-model', local: false, ok: true, code: '' },
    ]);
    assert.equal(cloudMock.state.chatCalls, cloudChatBefore + 2);

    // E. 全部失败 → all-providers-failed（含未注册 Provider 与畸形响应）
    const failingRouter = createProviderRouter({
      providers: [cloudMain],
      routing: {
        enabled: true,
        tiers: { chat: { provider: 'cloud-main', model: 'http-500' } },
        fallback: [{ provider: 'ghost', model: 'ghost-model' }],
      },
      dsh: { provider: 'cloud-main', model: 'bad-json' },
    });
    const allFail = await failingRouter.complete({ messages: [{ role: 'user', content: '都会失败' }] });
    assert.deepEqual(allFail, {
      ok: false,
      code: PROVIDER_CODES.allProvidersFailed,
      attempted: [
        { provider: 'cloud-main', model: 'http-500', local: false, ok: false, code: PROVIDER_CODES.upstreamError },
        { provider: 'ghost', model: 'ghost-model', local: false, ok: false, code: PROVIDER_CODES.invalidConfig },
        { provider: 'cloud-main', model: 'bad-json', local: false, ok: false, code: PROVIDER_CODES.invalidResponse },
      ],
    });
  } finally {
    await Promise.all([
      closeServer(cloudMock.server, cloudMock.state.timers),
      closeServer(ollamaMock.server, ollamaMock.state.timers),
      closeServer(failingOllama.server, failingOllama.state.timers),
    ]);
  }
});
