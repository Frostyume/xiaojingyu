// PKG-SA-2：/app 同源独立工作台 + /api/standalone/rpc + client.js 3 处可选适配离线验收。
// 100% 离线：临时本机端口 + 临时目录 + mock router，不触碰真实桥接、真实网络或持久化 state。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createStandaloneAppHandler } from '../console/standalone-app.js';
import { bridgeHarness } from './bridge-harness.mjs';
import { evaluateConsoleGate, evaluateAgentAccess, CONSOLE_SECURITY_HEADERS } from '../console/auth.js';
import {
  isStandaloneShell,
  AGENT_ALLOWED_PATHS,
  AGENT_ALLOWED_PREFIXES,
  TOKENLESS_AGENT_PATHS,
  TOKENLESS_AGENT_PREFIXES,
} from '../console/policy.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLIENT_PATH = path.join(REPO_ROOT, 'integrations', 'dsh', 'whale-workspace', 'lib', 'client.js');
const TOKEN = 'standalone-fixture-' + 'tok-0123456789';
const AGENT_TOKEN = 'agent-fixture-' + 'live-token';
const VIEW = '1'.repeat(32);
const TURN = '0'.repeat(31) + '1';
const SHELL_PATHS = [
  '/app',
  '/app/manifest.json',
  '/app/sw.js',
  '/app/host-bridge.js',
  '/app/client.js',
  '/app/portraits.json',
];

function tempDir(t, prefix = 'whale-standalone-app-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockRouter(reply = '独立桌面回复：你好，我是小鲸鱼。') {
  const calls = [];
  const provider = {
    id: 'deepseek',
    kind: 'openai-compat',
    local: false,
    configured: true,
    defaultModel: 'deepseek-chat',
    baseUrlKind: 'remote',
  };
  const router = {
    list: () => [provider],
    complete: async (request) => {
      calls.push(request);
      return {
        ok: true,
        text: reply,
        toolCalls: [],
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
        attempted: [{ provider: 'deepseek', model: 'deepseek-chat', local: false, ok: true, code: '' }],
      };
    },
  };
  return { router, provider, calls };
}

function makeReadBody(req) {
  return (limitBytes = 1_000_000) => new Promise((resolve, reject) => {
    const max = Number.isSafeInteger(limitBytes) && limitBytes > 0 ? limitBytes : 1_000_000;
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.statusCode = status;
      reject(error);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      fail(413, '请求体过大');
      return;
    }
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > max) {
        req.pause();
        fail(413, '请求体过大');
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      const data = Buffer.concat(chunks).toString('utf8');
      if (!data.trim()) { done({}); return; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(400, '请求体必须是 JSON 对象');
        return;
      }
      done(parsed);
    });
    req.on('error', () => fail(400, '请求体读取失败'));
    req.on('aborted', () => fail(400, '请求体读取中断'));
  });
}

async function startServer(t, {
  root = tempDir(t),
  consoleToken = TOKEN,
  authRequired = true,
  handler = {},
  setupRoot,
} = {}) {
  let port = 0;
  let server;
  const getCfg = typeof handler.getCfg === 'function' ? handler.getCfg : () => handler.cfg ?? {};
  const app = createStandaloneAppHandler({
    root,
    getPort: () => server.address()?.port ?? port,
    getCfg,
    getAuthRequired: () => authRequired,
    getRouter: handler.getRouter,
    router: handler.router,
    portraitsPath: handler.portraitsPath,
    fetchImpl: handler.fetchImpl,
  });
  server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', ...CONSOLE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
      return;
    }
    const headers = CONSOLE_SECURITY_HEADERS;
    const sendJson = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(obj));
    };
    const readBody = makeReadBody(req);
    const boundPort = server.address()?.port ?? port;
    const gate = evaluateConsoleGate({
      method: req.method,
      headers: req.headers,
      pathname: url.pathname,
      searchParams: url.searchParams,
      boundPort,
      consoleToken,
      authRequired,
      isLiveAgentToken: (token) => token === AGENT_TOKEN,
      lanHosts: [],
    });
    if (gate.action === 'respond') {
      if (gate.html) {
        res.writeHead(gate.status, { 'content-type': 'text/html; charset=utf-8', ...headers });
        res.end(gate.html);
        return;
      }
      sendJson(gate.json, gate.status);
      return;
    }
    const access = evaluateAgentAccess({
      method: req.method,
      headers: req.headers,
      pathname: url.pathname,
      simulationPaused: false,
      simulationEnabled: true,
      mode: 'reserved2',
      slangStoreWritable: true,
      stickerStoreWritable: true,
    });
    if (access.action === 'respond') {
      sendJson(access.json, access.status);
      return;
    }
    if (await app.handle({ req, res, url, headers, readBody, sendJson })) return;
    sendJson({ ok: false, error: 'not found' }, 404);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  t.after(() => app.dispose());
  if (typeof setupRoot === 'function') setupRoot({ port, root });
  return { app, server, port, token: consoleToken };
}

function request(port, pathname, { method = 'GET', headers = {}, body, rawBody } = {}) {
  return new Promise((resolve, reject) => {
    const payload = rawBody !== undefined
      ? rawBody
      : body !== undefined
        ? (typeof body === 'string' ? body : JSON.stringify(body))
        : undefined;
    const requestHeaders = { ...headers };
    if (payload !== undefined && requestHeaders['content-length'] === undefined) {
      requestHeaders['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: requestHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer,
          body: buffer.toString('utf8'),
          json: () => JSON.parse(buffer.toString('utf8')),
        });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function writeHeartbeat(root, port) {
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'bridge.lock'), '1234');
  const now = Date.now();
  fs.writeFileSync(path.join(stateDir, 'runtime-health.json'), JSON.stringify({
    protocol: 2,
    at: now,
    startedAt: now - 40000,
    pid: 1234,
    instance: randomUUID(),
    stateWritable: true,
    console: true,
    consolePort: port,
    receive: 'ok',
    qq: true,
    dsh: false,
    storage: true,
    backupError: false,
    volatileJobResult: true,
    privateStateUnverified: false,
    unknown: 'PRIVATE',
  }));
}

test('1. isStandaloneShell 仅放行 6 个 GET 静态外壳，standalone API 未带令牌 401 且不进入智能体白名单', async (t) => {
  for (const pathname of SHELL_PATHS) {
    assert.equal(isStandaloneShell('GET', pathname), true, pathname);
    assert.equal(isStandaloneShell('POST', pathname), false, 'POST ' + pathname);
    assert.equal(isStandaloneShell('HEAD', pathname), false, 'HEAD ' + pathname);
  }
  for (const pathname of ['/app/', '/app/other', '/appsw', '/api/standalone/info', '/api/standalone/rpc', '/live']) {
    assert.equal(isStandaloneShell('GET', pathname), false, pathname);
  }

  for (const pathname of ['/api/standalone/info', '/api/standalone/rpc']) {
    assert.equal(AGENT_ALLOWED_PATHS.has(pathname), false, pathname);
    assert.equal(AGENT_ALLOWED_PREFIXES.some((prefix) => pathname.startsWith(prefix)), false, pathname);
    assert.equal(TOKENLESS_AGENT_PATHS.has(pathname), false, pathname);
    assert.equal(TOKENLESS_AGENT_PREFIXES.some((prefix) => pathname.startsWith(prefix)), false, pathname);
  }

  const base = {
    method: 'GET',
    headers: { host: '127.0.0.1:3100' },
    pathname: '/app',
    searchParams: new URLSearchParams(),
    boundPort: 3100,
    consoleToken: TOKEN,
    authRequired: true,
    isLiveAgentToken: () => false,
  };
  for (const pathname of SHELL_PATHS) {
    assert.equal(evaluateConsoleGate({ ...base, pathname }).action, 'continue', pathname);
  }
  assert.equal(evaluateConsoleGate({ ...base, method: 'POST', pathname: '/app' }).status, 401);
  assert.equal(evaluateConsoleGate({ ...base, pathname: '/api/standalone/info' }).status, 401);
  assert.equal(evaluateConsoleGate({ ...base, pathname: '/api/standalone/rpc' }).status, 401);

  const ctx = await startServer(t, { root: REPO_ROOT });
  const info = await request(ctx.port, '/api/standalone/info');
  assert.equal(info.status, 401);
  const rpc = await request(ctx.port, '/api/standalone/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { endpoint: 'snapshot', payload: {} },
  });
  assert.equal(rpc.status, 401);
});

test('2. /app 静态壳与 manifest：免令牌加载、CSP/Cache-Control 兼容、零敏感数据', async (t) => {
  const ctx = await startServer(t, { root: REPO_ROOT });
  const page = await request(ctx.port, '/app');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /frame-src http:\/\/127\.0\.0\.1:\*/);
  assert.equal(CONSOLE_SECURITY_HEADERS['Content-Security-Policy'].includes('frame-src'), false, 'auth.js 共享 CSP 不得添加 frame-src');
  assert.ok(page.body.includes('.wh-winbar'));
  assert.ok(page.body.includes('<div id="root" class="wh-workspace" lang="zh-CN"></div>'));
  assert.ok(page.body.includes('<link rel="manifest" href="/app/manifest.json">'));
  assert.ok(page.body.includes('<script src="/app/host-bridge.js"></script>'));
  assert.ok(page.body.includes('<script src="/app/client.js"></script>'));
  assert.ok(page.body.indexOf('/app/host-bridge.js') < page.body.indexOf('/app/client.js'));
  assert.equal(page.body.includes(TOKEN), false);
  assert.equal(page.body.includes('localStorage'), false);

  const manifestRes = await request(ctx.port, '/app/manifest.json');
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers['content-type'], /application\/manifest\+json/);
  assert.equal(manifestRes.headers['cache-control'], 'no-store');
  assert.deepEqual(manifestRes.json(), {
    name: '小鲸鱼',
    short_name: '小鲸鱼',
    start_url: '/app',
    display: 'standalone',
    icons: [{ src: '/live-assets/whale-pixel-idle.png', sizes: '192x192', type: 'image/png' }],
  });

  for (const pathname of SHELL_PATHS) {
    const res = await request(ctx.port, pathname);
    assert.equal(res.status, 200, pathname);
    assert.equal(res.headers['cache-control'], 'no-store', pathname);
    if (pathname !== '/app') {
      assert.equal(String(res.headers['content-security-policy'] || '').includes('frame-src'), false, pathname + ' 不得包含 frame-src');
    }
  }
});

test('3. /app/sw.js：service-worker-allowed 作用域与 /api/、查询串跳过规则', async (t) => {
  const ctx = await startServer(t, { root: REPO_ROOT });
  const res = await request(ctx.port, '/app/sw.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.equal(res.headers['service-worker-allowed'], '/app');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.ok(res.body.includes("const SHELL_ASSETS = ['/app', '/app/manifest.json', '/live-assets/whale-pixel-idle.png'];"));
  assert.ok(res.body.includes("if (req.method !== 'GET') return;"));
  assert.ok(res.body.includes("if (parsed.origin !== self.location.origin) return;"));
  assert.ok(res.body.includes("if (route.indexOf('/api/') === 0) return;"));
  assert.ok(res.body.includes('if (parsed.search) return;'));
  assert.ok(res.body.includes("if (req.url.indexOf('?') !== -1) return;"));
  assert.ok(res.body.includes('event.respondWith'));
  assert.ok(res.body.includes('caches.open(CACHE_NAME)'));
  assert.equal(res.body.includes('/api/standalone/'), false);
});

test('4. /app/client.js 与磁盘插件源码字节完全一致，客户端 3 处适配齐备且零禁用 API', async (t) => {
  const ctx = await startServer(t, { root: REPO_ROOT });
  const res = await request(ctx.port, '/app/client.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.equal(res.headers['cache-control'], 'no-store');
  const disk = fs.readFileSync(CLIENT_PATH);
  assert.equal(res.buffer.length, disk.length, 'client.js 字节长度必须一致');
  assert.equal(res.buffer.equals(disk), true, 'client.js 必须与磁盘文件字节级一致');

  const client = disk.toString('utf8');
  for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'fetch(', 'localStorage', 'sessionStorage', 'document.cookie']) {
    assert.equal(client.includes(forbidden), false, 'client.js 禁止出现: ' + forbidden);
  }
  assert.ok(client.includes("portraitAssets[hero ? 'hero' : mood] ?? doc.defaultView?.__WHALE_PORTRAITS__?.[hero ? 'hero' : mood]"));
  assert.ok(client.includes("if (api.standalone) dev.hidden = true;"));
  assert.ok(client.includes("if (api.standalone) dev.style.display = 'none';"));
  assert.ok(client.includes("standalone: safeCtxProp('standalone') === true,"));
  assert.ok(client.includes("api.standalone ? '使用所配置的模型可能计费。对话仅在本次会话中保留，可随时导出加密归档。' : '使用 DSH 模型可能计费。对话仅在本次桌面连接中保留。'"));
  assert.match(client, /if \(typeof source !== 'string' \|\| !\/\^data:image\\\/\(\?:webp\|png\);base64,\[A-Za-z0-9\+\/\]\+=\*\$\/u\.test\(source\)\)/);

  const centerStart = client.indexOf('const cxCenterViews = [');
  const centerEnd = client.indexOf('];', centerStart);
  const centerBlock = client.slice(centerStart, centerEnd);
  assert.equal((centerBlock.match(/\['[a-z0-9-]+', '/g) || []).length, 13, '运行中心 13 视图不变');
});

test('5. /app/portraits.json 仅白名单保留合法 base64 webp/png，info.hasPortraits 同步', async (t) => {
  const dir = tempDir(t);
  const portraitsPath = path.join(dir, 'portraits.json');
  const validFace = 'data:image/png;base64,' + Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,4,0,0,0,181,28,12,2,0,0,0,11,73,68,65,84,120,218,99,252,255,31,0,3,3,2,0,239,164,222,42,0,0,0,0,73,69,78,68,174,66,96,130]).toString('base64');
  const validHero = 'data:image/webp;base64,' + Buffer.from([82,73,70,70,30,0,0,0,87,69,66,80,86,80,56,76,17,0,0,0,47,0,0,0,0,7,208,255,254,247,191,255,129,136,232,127,0,0]).toString('base64');
  const validThinking = 'data:image/png;base64,AAAA';
  fs.writeFileSync(portraitsPath, JSON.stringify({
    face: validFace,
    hero: validHero,
    thinking: validThinking,
    unknown: validFace,
    badMime: 'data:image/jpeg;base64,AAAA',
    badUrl: 'https://evil.example/portrait.png',
    badBase64: 'data:image/png;base64,AA AA',
    badTag: 'data:image/png;base64,<script>',
    badType: 123,
    badNull: null,
  }));
  const mock = mockRouter();
  const ctx = await startServer(t, {
    root: dir,
    handler: { portraitsPath, getRouter: () => mock.router },
  });

  const res = await request(ctx.port, '/app/portraits.json');
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.match(res.headers['content-type'], /application\/json/);
  assert.deepEqual(res.json(), { face: validFace, hero: validHero, thinking: validThinking });
  assert.equal(res.body.includes('unknown'), false);
  assert.equal(res.body.includes('evil.example'), false);
  assert.equal(res.body.includes('bad'), false);

  const info = await request(ctx.port, '/api/standalone/info', { headers: { 'x-console-token': TOKEN } });
  assert.equal(info.status, 200);
  assert.deepEqual(info.json(), {
    ok: true,
    mode: 'standalone',
    authRequired: true,
    providers: [mock.provider],
    hasPortraits: true,
    appearanceMode: 'standard',
  });
  // v20a：cfg.ui.appearanceMode === 'minimal' 时 info 透出 minimal；未知值回落 standard。
  const minimalCtx = await startServer(t, { root: dir, handler: { cfg: { ui: { appearanceMode: 'minimal' } } } });
  const minimalInfo = await request(minimalCtx.port, '/api/standalone/info', { headers: { 'x-console-token': TOKEN } });
  assert.equal(minimalInfo.status, 200);
  assert.equal(minimalInfo.json().appearanceMode, 'minimal');
  const oddCtx = await startServer(t, { root: dir, handler: { cfg: { ui: { appearanceMode: 'neon' } } } });
  const oddInfo = await request(oddCtx.port, '/api/standalone/info', { headers: { 'x-console-token': TOKEN } });
  assert.equal(oddInfo.status, 200);
  assert.equal(oddInfo.json().appearanceMode, 'standard', '未知外观值必须回落 standard');

  fs.writeFileSync(portraitsPath, '{not-json');
  const broken = await request(ctx.port, '/app/portraits.json');
  assert.equal(broken.status, 200);
  assert.deepEqual(broken.json(), {});
  const infoBroken = await request(ctx.port, '/api/standalone/info', { headers: { 'x-console-token': TOKEN } });
  assert.equal(infoBroken.json().hasPortraits, false);

  fs.rmSync(portraitsPath);
  const missing = await request(ctx.port, '/app/portraits.json');
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.json(), {});

  const fallbackCtx = await startServer(t, {
    root: dir,
    handler: { portraitsPath: path.join(dir, 'does-not-exist.json'), getRouter: () => mock.router, cfg: { providers: [] } },
  });
  const noPortraits = await request(fallbackCtx.port, '/api/standalone/info', { headers: { 'x-console-token': TOKEN } });
  assert.equal(noPortraits.status, 200);
  assert.equal(noPortraits.json().hasPortraits, false);
});

test('6. /app/host-bridge.js：内存令牌、极简 React shim、无禁用持久化/DOM 注入 API', async (t) => {
  const ctx = await startServer(t, { root: REPO_ROOT });
  const res = await request(ctx.port, '/app/host-bridge.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.equal(res.headers['cache-control'], 'no-store');
  const host = res.body;
  for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'innerHTML', 'outerHTML', 'insertAdjacentHTML']) {
    assert.equal(host.includes(forbidden), false, 'host-bridge 禁止出现: ' + forbidden);
  }
  for (const required of [
    "let consoleToken = ''",
    '__TAURI_INTERNALS__',
    'take_launch_token',
    '/app/portraits.json',
    '__WHALE_PORTRAITS__',
    '/api/standalone/info',
    '输入访问令牌',
    "input.type = 'password'",
    'window.__ModuleLoader__',
    'standalone: true',
    "activePanelId: 'whale-workspace'",
    "call: function (_, endpoint, payload, signal)",
    '/api/standalone/rpc',
    "'x-console-token': consoleToken",
    'window.isSecureContext',
    "'serviceWorker' in navigator",
    "navigator.serviceWorker.register('/app/sw.js', { scope: '/app' })",
    'isLoopback: true',
    'generation',
    'useRef',
    'createElement',
    'useEffect',
    'window_control',
    '.wh-winbar',
    'data-tauri-drag-region',
    'toggle-maximize',
    'MutationObserver',
    'data-appearance',
    '最小化',
    '最大化',
    '隐藏到托盘',
    'openSnowlumaWebui',
  ]) {
    assert.ok(host.includes(required), 'host-bridge 缺少: ' + required);
  }
  assert.equal(host.includes('?token='), false);
  assert.equal(host.includes('location.href'), false);
  assert.doesNotThrow(() => new vm.Script(host, { filename: 'host-bridge.js' }));
});

test('7. 智能体调用（x-agent-call / x-agent-token）访问 /api/standalone/* 一律 403', async (t) => {
  const ctx = await startServer(t);
  const host = `127.0.0.1:${ctx.port}`;
  const cases = [
    { 'x-console-token': TOKEN, 'x-agent-call': '1' },
    { 'x-console-token': TOKEN, 'x-agent-token': AGENT_TOKEN },
    { 'x-console-token': TOKEN, 'x-agent-call': '1', 'x-agent-token': AGENT_TOKEN },
    { 'x-console-token': TOKEN, 'x-agent-call': '1', 'x-agent-token': 'stale-agent-token' },
  ];
  for (const headers of cases) {
    const info = await request(ctx.port, '/api/standalone/info', { headers: { host, ...headers } });
    assert.equal(info.status, 403, 'info ' + JSON.stringify(headers));
    const rpc = await request(ctx.port, '/api/standalone/rpc', {
      method: 'POST',
      headers: { host, ...headers, 'content-type': 'application/json' },
      body: { endpoint: 'snapshot', payload: {} },
    });
    assert.equal(rpc.status, 403, 'rpc ' + JSON.stringify(headers));
  }
  const consoleOk = await request(ctx.port, '/api/standalone/info', {
    headers: { host, 'x-console-token': TOKEN },
  });
  assert.equal(consoleOk.status, 200, '纯控制台令牌可访问');
});

test('8. POST /api/standalone/rpc：拒绝非法 endpoint/payload、限制体积、snapshot 标准信封与 dispose', async (t) => {
  const root = tempDir(t);
  const ctx = await startServer(t, {
    root,
    setupRoot: ({ port }) => writeHeartbeat(root, port),
  });
  const auth = { 'x-console-token': TOKEN, 'content-type': 'application/json' };
  const rpc = (body, headers = {}) => request(ctx.port, '/api/standalone/rpc', {
    method: 'POST',
    headers: { ...auth, ...headers },
    body,
  });

  for (const bad of [
    { endpoint: 'restart', payload: {} },
    { endpoint: 'snapshot', payload: [] },
    { endpoint: 'snapshot', payload: 'x' },
    { endpoint: 'snapshot', payload: null },
    { endpoint: 'snapshot' },
    { endpoint: '', payload: {} },
    { payload: {} },
    [],
  ]) {
    const res = await rpc(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    const json = res.json();
    assert.equal(json.ok, false);
    assert.equal(json.error.code, 'bad-request');
    assert.equal(typeof json.error.message, 'string');
    assert.equal(typeof json.error.details, 'object');
  }

  const badJson = await request(ctx.port, '/api/standalone/rpc', {
    method: 'POST',
    headers: auth,
    rawBody: '{not-json',
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json().ok, false);
  assert.equal(badJson.json().error.code, 'bad-request');

  const snapshot = await rpc({ endpoint: 'snapshot', payload: {} });
  assert.equal(snapshot.status, 200);
  const snap = snapshot.json();
  assert.equal(snap.ok, true);
  assert.equal(snap.value.state, 'snapshot');
  assert.equal(snap.value.consolePort, ctx.port);
  assert.doesNotMatch(JSON.stringify(snap), /PRIVATE|bridgeRoot|unknown/);

  const huge = 'x'.repeat(300 * 1024);
  const tooLarge = await rpc({ endpoint: 'snapshot', payload: { pad: huge } });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.json().ok, false);
  assert.equal(tooLarge.json().error.code, 'too-large');

  const consoleLarge = await rpc({
    endpoint: 'console',
    payload: { method: 'POST', path: '/api/doc/extract', body: { data: huge } },
  });
  assert.equal(consoleLarge.status, 200, 'console endpoint 允许 3.5MB 以内请求体');
  assert.notEqual(consoleLarge.json().error?.code, 'too-large');
  assert.notEqual(consoleLarge.json().error?.code, 'bad-request');

  ctx.app.dispose();
  const afterDispose = await rpc({ endpoint: 'snapshot', payload: {} });
  assert.equal(afterDispose.status, 200);
  assert.equal(afterDispose.json().ok, false);
  assert.equal(afterDispose.json().error.code, 'forbidden');
});

test('9. POST /api/standalone/rpc desktop：通过 mock router 完成独立对话并返回助手回复', async (t) => {
  const root = tempDir(t);
  const reply = '独立桌面回复：已连接 mock OpenAI Provider。';
  const mock = mockRouter(reply);
  const ctx = await startServer(t, {
    root,
    handler: { getRouter: () => mock.router },
    setupRoot: ({ port }) => writeHeartbeat(root, port),
  });
  const auth = { 'x-console-token': TOKEN, 'content-type': 'application/json' };
  const rpc = (endpoint, payload) => request(ctx.port, '/api/standalone/rpc', {
    method: 'POST',
    headers: auth,
    body: { endpoint, payload },
  });

  const read = await rpc('desktop', { op: 'read', view: VIEW });
  assert.equal(read.status, 200);
  assert.equal(read.json().ok, true, JSON.stringify(read.json()));
  const epoch = read.json().value.epoch;
  assert.match(epoch, /^[0-9a-f]{32}$/);

  const sent = await rpc('desktop', {
    op: 'send',
    view: VIEW,
    turn: TURN,
    epoch,
    text: '你好，请简单回复一句。',
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json().ok, true, JSON.stringify(sent.json()));

  let final;
  const deadline = Date.now() + 5000;
  for (;;) {
    const state = await rpc('desktop', { op: 'read', view: VIEW });
    assert.equal(state.status, 200);
    assert.equal(state.json().ok, true, JSON.stringify(state.json()));
    final = state.json().value;
    if (final.state !== 'streaming') break;
    if (Date.now() > deadline) throw new Error('desktop turn did not settle: ' + final.state);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(final.state, 'ready');
  assert.deepEqual(final.messages, [
    { role: 'user', text: '你好，请简单回复一句。' },
    { role: 'assistant', text: reply },
  ]);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].tier, 'chat');
  assert.equal(mock.calls[0].maxTokens, 2048);
  assert.ok(Array.isArray(mock.calls[0].messages));
  assert.equal(mock.calls[0].messages[0].role, 'system');
  assert.equal(mock.calls[0].messages.at(-1).content, '你好，请简单回复一句。');
});

test('10. whale.js 最小接线：/app 与 /api/standalone/* 位于四道闸门之后', async (t) => {
  const client = fs.readFileSync(CLIENT_PATH);
  const h = await bridgeHarness({
    config: { consoleToken: TOKEN, consoleAuth: { enabled: true } },
    files: { 'integrations/dsh/whale-workspace/lib/client.js': client },
    globals: { createStandaloneAppHandler },
  });
  t.after(() => h.close());
  const server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) { resolve(); return; }
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;

  const page = await request(port, '/app');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  const clientRes = await request(port, '/app/client.js');
  assert.equal(clientRes.status, 200);
  assert.equal(clientRes.buffer.equals(client), true);

  const infoNoToken = await request(port, '/api/standalone/info');
  assert.equal(infoNoToken.status, 401);
  const infoOk = await request(port, '/api/standalone/info', { headers: { 'x-console-token': TOKEN } });
  assert.equal(infoOk.status, 200);
  assert.equal(infoOk.json().mode, 'standalone');
  const infoAgent = await request(port, '/api/standalone/info', {
    headers: { 'x-console-token': TOKEN, 'x-agent-call': '1' },
  });
  assert.equal(infoAgent.status, 403);
  const rpcNoToken = await request(port, '/api/standalone/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { endpoint: 'snapshot', payload: {} },
  });
  assert.equal(rpcNoToken.status, 401);
  const rpcOk = await request(port, '/api/standalone/rpc', {
    method: 'POST',
    headers: { 'x-console-token': TOKEN, 'content-type': 'application/json' },
    body: { endpoint: 'snapshot', payload: {} },
  });
  assert.equal(rpcOk.status, 200);
  assert.equal(rpcOk.json().ok, true);
});
