// PKG-SA-1：共享 RPC 宿主抽离 + Provider 直连独立 LLM 上下文适配层离线单测。
// 100% 离线：不连外网、不连真实运行时、不使用 DSH SDK；伪密钥全部运行时拼接。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { apply, createWorkspaceRpcHost, inject, name, readWorkspace } from '../integrations/dsh/whale-workspace/lib/index.js';
import { createDesktopDialog } from '../integrations/dsh/whale-workspace/lib/desktop-dialog.js';
import { buildStandaloneProviderRouter, createStandaloneLlmContext } from '../console/standalone-llm-ctx.js';

const VIEW = '1'.repeat(32);
const turnId = (n) => n.toString(16).padStart(32, '0');
const signal = () => new AbortController().signal;
const fakeKey = (tag) => 'sk-' + 'fixture_' + tag;

function tempDir(t, prefix = 'whale-standalone-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function completion(content, { toolCalls, completionTokens = 12 } = {}) {
  return jsonResponse({
    id: 'chatcmpl-standalone-mock',
    object: 'chat.completion',
    choices: [{
      index: 0,
      message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: 16, completion_tokens: completionTokens, total_tokens: 16 + completionTokens },
  });
}

// Injected fetch stub: records every OpenAI-compatible request, never opens a socket.
function mockProvider(handler) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    let body = null;
    try { body = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch { body = null; }
    const entry = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body, signal: init.signal };
    requests.push(entry);
    return handler(entry, requests.length - 1);
  };
  return { fetchImpl, requests };
}

const deepseekCfg = () => ({
  providers: [{
    id: 'deepseek',
    kind: 'openai-compat',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  }],
});

function openDialog(t, { cfg = {}, env = {}, fetchImpl, supportsImage = false } = {}) {
  const dir = tempDir(t);
  const router = buildStandaloneProviderRouter({ cfg, env, fetchImpl });
  const ctx = createStandaloneLlmContext({ router, supportsImage });
  const dialog = createDesktopDialog(ctx, dir);
  const lifetime = new AbortController();
  const peer = { principal: { kind: 'owner' }, signal: lifetime.signal };
  t.after(() => {
    dialog.dispose();
    lifetime.abort();
  });
  const call = (body, abortSignal = signal()) => dialog.request(body, abortSignal, peer);
  return { dir, router, ctx, dialog, peer, call };
}

async function openView(call, view = VIEW) {
  const res = await call({ op: 'read', view });
  assert.equal(res.ok, true);
  return res.value.epoch;
}

async function sendTurn(call, epoch, { view = VIEW, turn, text, ...extra }) {
  const res = await call({ op: 'send', view, turn, epoch, text, ...extra });
  assert.equal(res.ok, true, 'send must be accepted: ' + JSON.stringify(res));
  return res.value;
}

async function settle(call, view = VIEW) {
  const deadline = Date.now() + 5000;
  while (true) {
    const res = await call({ op: 'read', view });
    assert.equal(res.ok, true);
    if (res.value.state !== 'streaming') return res.value;
    if (Date.now() > deadline) throw new Error('dialog turn did not settle: ' + res.value.state);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('createWorkspaceRpcHost: snapshot dispatch, owner/payload/loopback guards and clean dispose', async (t) => {
  const bridgeRoot = tempDir(t, 'whale-rpc-host-');
  const stateDir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(stateDir);
  const now = Date.now();
  fs.writeFileSync(path.join(stateDir, 'bridge.lock'), '1234');
  fs.writeFileSync(path.join(stateDir, 'runtime-health.json'), JSON.stringify({
    protocol: 2, at: now, startedAt: now - 40000, pid: 1234, instance: randomUUID(),
    stateWritable: true, console: true, consolePort: 18080, receive: 'ok', qq: true,
    dsh: false, storage: true, backupError: false, volatileJobResult: true, privateStateUnverified: false,
    unknown: 'PRIVATE',
  }));

  // The shared host must not register RPC or bind ctx hooks; apply() owns those.
  const ctx = {
    on() { throw new Error('createWorkspaceRpcHost must not bind ctx.on'); },
    effect() { throw new Error('createWorkspaceRpcHost must not bind ctx.effect'); },
    connection: { rpc: { handle() { throw new Error('createWorkspaceRpcHost must not register rpc.handle'); } } },
  };
  const host = createWorkspaceRpcHost(ctx, { bridgeRoot, consolePort: 18080 });
  t.after(() => host.dispose());
  assert.deepEqual(Object.keys(host).sort(), ['dispose', 'forget', 'handle', 'renew']);
  assert.equal(typeof host.handle, 'function');
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));

  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const peer = { principal: { kind: 'owner' }, signal: lifetime.signal };

  const snapshot = await host.handle('snapshot', {}, signal(), peer);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.value.state, 'snapshot');
  assert.equal(snapshot.value.consolePort, 18080);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|unknown|instance|bridgeRoot|"pid"/);

  for (const badPeer of [null, {}, { principal: { kind: 'agent' }, signal: lifetime.signal },
    { principal: { kind: 'owner' }, signal: AbortSignal.abort() }]) {
    assert.equal((await host.handle('snapshot', {}, signal(), badPeer)).error.code, 'forbidden');
  }
  assert.equal((await host.handle('snapshot', {}, AbortSignal.abort(), peer)).error.code, 'forbidden');
  for (const payload of [null, [], { bridgeRoot: 'PRIVATE' }, { role: 'owner' }]) {
    assert.equal((await host.handle('snapshot', payload, signal(), peer)).error.code, 'bad-request');
  }
  assert.equal((await host.handle('restart', {}, signal(), peer)).error.code, 'bad-request');

  const remote = createWorkspaceRpcHost({ connection: { isLoopback: false } }, { bridgeRoot, consolePort: 18080 });
  t.after(() => remote.dispose());
  assert.equal((await remote.handle('console', { method: 'GET', path: '/api/status' }, signal(), peer)).error.code, 'forbidden');
  assert.equal((await remote.handle('consoleImage', { method: 'POST', path: '/api/console/image' }, signal(), peer)).error.code, 'forbidden');

  // dispose() stops live desktop peers; renew() rebuilds a clean host afterwards.
  host.dispose();
  const disabled = await host.handle('desktop', { op: 'read', view: VIEW }, signal(), peer);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.error.code, 'forbidden');
  host.renew();
  const renewed = await host.handle('desktop', { op: 'read', view: VIEW }, signal(), peer);
  assert.equal(renewed.ok, true);
  assert.ok(['ready', 'offline'].includes(renewed.value.state));
  host.dispose();

  // apply() still wires the same host into ctx.on / ctx.effect / ctx.connection.rpc.handle.
  const hooks = { on: [], effect: [], handle: [] };
  const wiringCtx = {
    on(event, fn) { hooks.on.push([event, fn]); },
    effect(fn, label) { hooks.effect.push([fn, label]); },
    connection: { rpc: { handle(channel, fn) { hooks.handle.push([channel, fn]); } } },
  };
  apply(wiringCtx, { bridgeRoot, consolePort: 18080 });
  assert.deepEqual(hooks.on.map(([event]) => event), ['deepseek-account/signed-out']);
  assert.deepEqual(hooks.effect.map(([, label]) => label), ['whale-workspace: desktop conversations']);
  assert.equal(hooks.handle.length, 1);
  assert.equal(hooks.handle[0][0], '/whale-workspace');
  assert.equal(typeof hooks.handle[0][1], 'function');
  const viaApply = await hooks.handle[0][1]('snapshot', {}, signal(), peer);
  assert.equal(viaApply.value.state, 'snapshot');
  hooks.on[0][1]();
  assert.equal((await hooks.handle[0][1]('snapshot', {}, signal(), peer)).value.state, 'snapshot');
  const unload = hooks.effect[0][0]();
  assert.equal(typeof unload, 'function');
  unload();
  assert.equal(typeof readWorkspace, 'function');
});

test('buildStandaloneProviderRouter: cfg.providers, DeepSeek/OpenAI env, local Ollama and SSRF/local-only guards', async () => {
  const key = fakeKey('standalone02');
  const never = async () => { throw new Error('injected fetch must not be called'); };

  const router = buildStandaloneProviderRouter({
    cfg: {
      providers: [
        { id: 'custom', kind: 'openai-compat', baseUrl: 'https://api.example.com', defaultModel: 'custom-mini', apiKeyEnv: 'CUSTOM_API_KEY' },
        { id: 'custom', kind: 'openai-compat', baseUrl: 'https://api.example.com', defaultModel: 'duplicate', apiKeyEnv: 'CUSTOM_API_KEY' },
        { kind: 'openai-compat', baseUrl: 'https://api.example.com', defaultModel: 'missing-id', apiKeyEnv: 'CUSTOM_API_KEY' },
        null,
      ],
      standaloneOllama: { enabled: true },
    },
    env: { CUSTOM_API_KEY: key, DEEPSEEK_API_KEY: key },
    fetchImpl: never,
  });
  const list = router.list();
  assert.deepEqual(list.map((p) => p.id), ['custom', 'deepseek', 'ollama']);
  assert.deepEqual(list.map((p) => p.defaultModel), ['custom-mini', 'deepseek-chat', 'qwen2.5:7b']);
  assert.deepEqual(list.map((p) => p.configured), [true, true, true]);
  assert.equal(list[0].baseUrlKind, 'remote');
  assert.equal(list[2].local, true);
  assert.equal(list[2].baseUrlKind, 'local');

  const openaiMock = mockProvider(() => completion('openai-ok'));
  const openaiOnly = buildStandaloneProviderRouter({
    cfg: {},
    env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: 'https://gateway.example.com', OPENAI_MODEL: 'gpt-standalone' },
    fetchImpl: openaiMock.fetchImpl,
  });
  assert.deepEqual(openaiOnly.list().map((p) => p.id), ['openai']);
  assert.equal(openaiOnly.list()[0].defaultModel, 'gpt-standalone');
  const openaiRes = await openaiOnly.complete({ tier: 'chat', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(openaiRes.ok, true);
  assert.equal(openaiMock.requests[0].url, 'https://gateway.example.com/v1/chat/completions');
  assert.equal(openaiMock.requests[0].body.model, 'gpt-standalone');
  assert.equal(openaiMock.requests[0].headers.authorization, 'Bearer ' + key);

  const disabledOllama = buildStandaloneProviderRouter({ cfg: { standaloneOllama: { enabled: false } }, env: {}, fetchImpl: never });
  assert.deepEqual(disabledOllama.list(), []);

  // firstConfigured baseline: an unconfigured provider never becomes the router fallback.
  const warmMock = mockProvider(() => completion('warm-ok'));
  const mixed = buildStandaloneProviderRouter({
    cfg: {
      providers: [
        { id: 'cold', kind: 'openai-compat', baseUrl: 'https://api.example.com', defaultModel: 'cold-model', apiKeyEnv: 'COLD_KEY' },
        { id: 'warm', kind: 'openai-compat', baseUrl: 'https://api.example.com', defaultModel: 'warm-model', apiKeyEnv: 'WARM_KEY' },
      ],
    },
    env: { WARM_KEY: key },
    fetchImpl: warmMock.fetchImpl,
  });
  const mixedRes = await mixed.complete({ tier: 'chat', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(mixedRes.ok, true);
  assert.equal(mixedRes.attempted.length, 1);
  assert.deepEqual({ provider: mixedRes.attempted[0].provider, model: mixedRes.attempted[0].model }, { provider: 'warm', model: 'warm-model' });
  assert.equal(warmMock.requests[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(warmMock.requests[0].body.model, 'warm-model');

  // SSRF: plaintext http to a public cloud host stays blocked by providers.js.
  const cloudHttp = buildStandaloneProviderRouter({
    cfg: { providers: [{ id: 'insecure', kind: 'openai-compat', baseUrl: 'http://api.example.com', defaultModel: 'm-http', apiKeyEnv: 'CUSTOM_API_KEY' }] },
    env: { CUSTOM_API_KEY: key },
    fetchImpl: never,
  });
  assert.equal(cloudHttp.list()[0].configured, false);
  const cloudHttpRes = await cloudHttp.complete({ tier: 'chat', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(cloudHttpRes.ok, false);
  assert.equal(cloudHttpRes.attempted[0].code, 'provider-ssrf-blocked');

  // Local-only isolation: remote Ollama is refused even when it is the configured route.
  const remoteOllama = buildStandaloneProviderRouter({
    cfg: { standaloneOllama: { enabled: true, baseUrl: 'http://192.168.1.9:11434', model: 'remote-model' } },
    env: {},
    fetchImpl: never,
  });
  const remoteInfo = remoteOllama.list()[0];
  assert.equal(remoteInfo.id, 'ollama');
  assert.equal(remoteInfo.local, true);
  assert.equal(remoteInfo.configured, false);
  const remoteRes = await remoteOllama.complete({ tier: 'chat', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(remoteRes.ok, false);
  assert.equal(remoteRes.attempted[0].code, 'provider-non-local-blocked');
  const isolated = await remoteOllama.complete({ tier: 'chat', privacy: 'local-only', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(isolated.ok, false);
  assert.equal(isolated.code, 'local-provider-unavailable');
});

test('standalone dialog: unconfigured providers read as offline', async (t) => {
  const dir = tempDir(t, 'whale-standalone-offline-');
  const never = async () => { throw new Error('no network'); };
  const router = buildStandaloneProviderRouter({ cfg: {}, env: {}, fetchImpl: never });
  assert.deepEqual(router.list(), []);
  const dialog = createDesktopDialog(createStandaloneLlmContext({ router }), dir);
  t.after(() => dialog.dispose());
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const peer = { principal: { kind: 'owner' }, signal: lifetime.signal };
  const res = await dialog.request({ op: 'read', view: VIEW }, signal(), peer);
  assert.equal(res.ok, true);
  assert.equal(res.value.state, 'offline');
  assert.deepEqual(res.value.messages, []);

  // A provider entry whose API key is missing is still unconfigured.
  const missingKey = buildStandaloneProviderRouter({ cfg: deepseekCfg(), env: {}, fetchImpl: never });
  assert.equal(missingKey.list()[0].configured, false);
  const ctx = createStandaloneLlmContext({ router: missingKey });
  assert.deepEqual(await ctx.get('credentials').describe('WHALE_STANDALONE_PROVIDER'), { configured: false });
  assert.deepEqual(await ctx.get('credentials').describe('OTHER_REFERENCE'), { configured: false });
  assert.ok('configured' in (await ctx.get('credentials').describe('WHALE_STANDALONE_PROVIDER')));
});

test('standalone dialog: text turn end-to-end reaches ready with the mock provider reply', async (t) => {
  const key = fakeKey('standalone04');
  const { fetchImpl, requests } = mockProvider(() => completion('独立桌面握手成功。'));
  const { call } = openDialog(t, { cfg: {}, env: { DEEPSEEK_API_KEY: key }, fetchImpl });
  const epoch = await openView(call);
  const started = await sendTurn(call, epoch, { turn: turnId(1), text: '你好，请简单打个招呼' });
  assert.equal(started.state, 'streaming');
  const final = await settle(call);
  assert.equal(final.state, 'ready');
  assert.equal(final.turn, '');
  assert.deepEqual(final.messages, [
    { role: 'user', text: '你好，请简单打个招呼' },
    { role: 'assistant', text: '独立桌面握手成功。' },
  ]);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(request.headers.authorization, 'Bearer ' + key);
  assert.equal(request.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(request.body.model, 'deepseek-chat');
  assert.equal(request.body.max_tokens, 2048);
  assert.equal(request.body.tools.length, 1);
  assert.equal(request.body.tools[0].type, 'function');
  assert.equal(request.body.tools[0].function.name, 'whale_time');
  const [system, user] = request.body.messages;
  assert.equal(system.role, 'system');
  assert.match(system.content, /个人桌面对话/);
  assert.deepEqual(user, { role: 'user', content: '你好，请简单打个招呼' });
});

test('standalone dialog: whale_time tool-call loop feeds the receipt back and finishes with the final answer', async (t) => {
  const key = fakeKey('standalone05');
  const { fetchImpl, requests } = mockProvider((request, index) => {
    if (index === 0) {
      return jsonResponse({
        id: 'chatcmpl-tool',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_time_1', type: 'function', function: { name: 'whale_time', arguments: '{}' } }],
          },
        }],
        usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
      });
    }
    return completion('已按本机时钟核对。');
  });
  const { call } = openDialog(t, { cfg: deepseekCfg(), env: { DEEPSEEK_API_KEY: key }, fetchImpl });
  const epoch = await openView(call);
  const started = await sendTurn(call, epoch, { turn: turnId(5), text: '现在几点？' });
  assert.equal(started.state, 'streaming');
  const final = await settle(call);
  assert.equal(final.state, 'ready');
  assert.equal(requests.length, 2);

  const first = requests[0].body;
  assert.equal(first.model, 'deepseek-chat');
  assert.equal(first.tools.length, 1);
  assert.equal(first.tools[0].type, 'function');
  assert.equal(first.tools[0].function.name, 'whale_time');
  assert.equal(first.tools[0].function.parameters.additionalProperties, false);
  assert.deepEqual(first.messages.map((m) => m.role), ['system', 'user']);
  assert.deepEqual(first.messages[1], { role: 'user', content: '现在几点？' });

  const second = requests[1].body;
  assert.equal(Object.hasOwn(second, 'tools'), false);
  assert.deepEqual(second.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(second.messages[2].content, '');
  assert.deepEqual(second.messages[2].tool_calls, [{
    id: 'call_time_1', type: 'function', function: { name: 'whale_time', arguments: '{}' },
  }]);
  const receiptRow = second.messages[3];
  assert.equal(receiptRow.role, 'tool');
  assert.equal(receiptRow.tool_call_id, 'call_time_1');
  const receipt = JSON.parse(receiptRow.content);
  assert.match(receipt.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(receipt.time, /^\d{2}:\d{2}:\d{2}$/);
  assert.match(receipt.weekday, /^星期[一二三四五六日]$/);

  assert.deepEqual(final.messages, [
    { role: 'user', text: '现在几点？' },
    { role: 'assistant', text: '已按本机时钟核对。' },
  ]);
  assert.deepEqual(final.tools, [{ name: 'clock', state: 'done' }]);
});

test('standalone dialog: missing vision support refuses imageAttachment before touching the provider', async (t) => {
  const key = fakeKey('standalone06');
  const { fetchImpl, requests } = mockProvider(() => completion('不应到达这里'));
  const { call, ctx, router } = openDialog(t, {
    cfg: deepseekCfg(), env: { DEEPSEEK_API_KEY: key }, fetchImpl, supportsImage: false,
  });
  const controls = { provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 2048, reasoningEffort: 'off' };
  const disabled = ctx.get('llm').prepareCall(controls, signal());
  assert.deepEqual(disabled.config, controls);
  assert.deepEqual(disabled.inputModalities, ['text']);
  const visionCtx = createStandaloneLlmContext({ router, supportsImage: true });
  assert.deepEqual((await visionCtx.get('llm').prepareCall(controls, signal())).inputModalities, ['text', 'image']);
  const routedCtx = createStandaloneLlmContext({ getRouter: () => router });
  assert.equal(routedCtx.get('llm').listProviders().some((p) => p.id === 'deepseek-official'), true);
  assert.deepEqual(routedCtx.get('llm').listConfigurableProviders(),
    [{ provider: 'deepseek-official', settingsNs: 'whale-standalone-llm', settingsPath: [] }]);

  const epoch = await openView(call);
  const imageAttachment = {
    kind: 'sanitized-image',
    mime: 'image/png',
    dataBase64: Buffer.from('fake-png-bytes').toString('base64'),
    width: 4,
    height: 4,
    exifStripped: true,
  };
  const started = await sendTurn(call, epoch, { turn: turnId(6), text: '这张图片里是什么？', imageAttachment });
  assert.equal(started.state, 'streaming');
  const final = await settle(call);
  assert.equal(final.state, 'ready');
  assert.deepEqual(final.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(final.messages[0].attachment, 'image');
  assert.match(final.messages[1].text, /不支持识图/);
  assert.equal(requests.length, 0);
});

test('standalone dialog: cleans control characters and converges provider failures to error without leaking details', async (t) => {
  const key = fakeKey('standalone07');

  // CRLF and BEL are normalized before the workspace-dialog-model stream validator sees them.
  const cleanMock = mockProvider(() => completion('第一行\r\n第二行\u0007结尾\r第三行'));
  const clean = openDialog(t, { cfg: deepseekCfg(), env: { DEEPSEEK_API_KEY: key }, fetchImpl: cleanMock.fetchImpl });
  const cleanEpoch = await openView(clean.call);
  await sendTurn(clean.call, cleanEpoch, { turn: turnId(1), text: '测试控制字符清洗' });
  const cleaned = await settle(clean.call);
  assert.equal(cleaned.state, 'ready');
  const answer = cleaned.messages.at(-1).text;
  assert.equal(answer, '第一行\n第二行结尾\n第三行');
  assert.equal(answer.includes('\r'), false);
  assert.equal(answer.includes('\u0007'), false);
  assert.doesNotMatch(answer, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}]/u);

  // Upstream HTTP 500 carrying a secret body converges to a generic error state.
  const failureDetail = 'upstream-secret-detail-' + key;
  const failing = mockProvider(() => jsonResponse({ error: { message: failureDetail } }, 500));
  const broken = openDialog(t, { cfg: deepseekCfg(), env: { DEEPSEEK_API_KEY: key }, fetchImpl: failing.fetchImpl });
  const brokenEpoch = await openView(broken.call);
  await sendTurn(broken.call, brokenEpoch, { turn: turnId(2), text: '测试上游错误' });
  const errored = await settle(broken.call);
  assert.equal(errored.state, 'error');
  assert.deepEqual(errored.messages, [{ role: 'user', text: '测试上游错误' }]);
  const erroredView = JSON.stringify(errored);
  assert.equal(erroredView.includes(failureDetail), false);
  assert.equal(erroredView.includes(key), false);
  assert.equal(erroredView.includes('provider-unavailable'), false);
  assert.equal(erroredView.includes('provider-upstream-error'), false);
  assert.equal(failing.requests.length, 1);

  // An aborted transport rejection stays generic as well.
  const abortDetail = 'aborted-transport-secret-' + key;
  const abortMock = mockProvider(() => {
    const error = new Error(abortDetail);
    error.name = 'AbortError';
    throw error;
  });
  const aborted = openDialog(t, { cfg: deepseekCfg(), env: { DEEPSEEK_API_KEY: key }, fetchImpl: abortMock.fetchImpl });
  const abortedEpoch = await openView(aborted.call);
  await sendTurn(aborted.call, abortedEpoch, { turn: turnId(3), text: '测试请求中断' });
  const abortedState = await settle(aborted.call);
  assert.equal(abortedState.state, 'error');
  const abortedView = JSON.stringify(abortedState);
  assert.equal(abortedView.includes(abortDetail), false);
  assert.equal(abortedView.includes(key), false);
  assert.equal(abortMock.requests.length, 1);

  // streamTurn merges callerSignal with options.signal, fails closed on abort, and maps tiers.
  const caller = new AbortController();
  const turnController = new AbortController();
  let seenSignal, seenTier;
  const spyRouter = {
    list: () => [{ id: 'deepseek', configured: true, defaultModel: 'deepseek-chat' }],
    complete: async (args) => {
      seenSignal = args.signal;
      seenTier = args.tier;
      return { ok: false, code: 'provider-aborted' };
    },
  };
  const ctx = createStandaloneLlmContext({ router: spyRouter });
  const call = ctx.get('llm').prepareCall({ provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 2048, reasoningEffort: 'off' }, caller.signal);
  const stream = call.stream({
    model: 'deepseek-flash', system: 'sys', messages: [], tools: [], maxTokens: 2048, signal: turnController.signal,
  });
  const collect = (async () => {
    for await (const _ of stream) { /* frames are irrelevant for the aborted turn */ }
  })();
  turnController.abort();
  await assert.rejects(collect, /provider-unavailable/);
  assert.equal(seenTier, 'chat');
  assert.equal(seenSignal instanceof AbortSignal, true);
  assert.equal(seenSignal.aborted, true);

  let researchTier = null;
  spyRouter.complete = async (args) => {
    researchTier = args.tier;
    return { ok: true, text: 'ok', toolCalls: [], usage: { completionTokens: 1 } };
  };
  const research = ctx.get('llm').prepareCall({ provider: 'deepseek-official', model: 'deepseek-v4-pro', maxTokens: 2048, reasoningEffort: 'off' }, signal());
  const frames = [];
  for await (const frame of research.stream({
    model: 'deepseek-v4-pro', system: '', messages: [], tools: [], maxTokens: 2048, signal: signal(),
  })) frames.push(frame);
  assert.equal(researchTier, 'research');
  assert.deepEqual(frames.map((f) => f.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish']);
  assert.deepEqual(frames.at(-1), { type: 'finish', reason: { kind: 'stop' } });
});
