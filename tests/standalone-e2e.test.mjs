// PKG-SA-3：双端 100% 同源一致性 Playwright E2E 回归测试（独立工作台 /app）。
// 100% 离线：临时本机端口 + 临时目录夹具 + mock OpenAI 兼容 Provider；夹具中的 client.js
// 是仓库 integrations/dsh/whale-workspace/lib/client.js 的字节级副本，不触碰真实桥接、令牌或持久化 state。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneAppHandler } from '../console/standalone-app.js';
import { evaluateConsoleGate, evaluateAgentAccess, CONSOLE_SECURITY_HEADERS } from '../console/auth.js';
import { handleLiveRequest } from '../console/live.js';
import { makeLiveFixture } from './live-ui-fixture.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLIENT_PATH = path.join(REPO_ROOT, 'integrations', 'dsh', 'whale-workspace', 'lib', 'client.js');
const PID = 4343;
const DEFAULT_REPLY = '离线合成回复：已通过 mock OpenAI Provider 收到你的消息。';
const CHAT_MESSAGE = '你好，这是一条离线端到端合成消息。';

const SIDEBAR_LABELS = [
  '与我对话', '今日概览', '任务中心', '实时状态', '运行中心', '我的日程',
  '邮件中心', '记忆管理', '应用中心', '社交陪伴', '系统设置',
];
const CENTER_VIEWS = [
  '运行总览', '功能控制', '会话与审批', '人格与角色', '群聊剧场', '群聊洞察', '资源库',
  '黑话词库', '令牌与花费', '访问与安全', '调试与运维', '可靠性与配置', '工具参考',
];
const FEISHU_STATUS = {
  ok: true, id: 'feishu', enabled: false, dryRun: true, outboundArmed: false, allowRealEndpoint: false,
  configured: false, allowChatsCount: 0, allowUsersCount: 0, dailyUsed: 0, dailyLimit: 30, baseUrlKind: 'official',
};
const LOCK_STATUS = { held: true, ownerTag: 'whale-standalone-e2e', pid: PID };
const PROVIDERS = [
  { id: 'mock-openai', kind: 'openai-compat', local: false, defaultModel: 'mock-chat', configured: true, baseUrlKind: 'remote' },
];

function makeBoard() {
  return {
    ok: true,
    storage: { ready: true, schemaVersion: 5, dbPath: 'state/qq.db' },
    outbox: { enabled: true, pending: 0, uncertain: 0, dead: 0, oldestPendingAgeMs: 0 },
    jobs: { enabled: true, pending: 0, dead: 0 },
    inbox: { unprocessed: 0, buffered: 0, uncertain: 0, expired: 0, rejected: 0, dropped: 0, total: 0 },
    prompts: {}, budget: {}, recentOutbox: [], recentJobs: [],
  };
}

function mockRouter(reply = DEFAULT_REPLY) {
  const calls = [];
  const provider = {
    id: 'mock-openai',
    kind: 'openai-compat',
    local: false,
    configured: true,
    defaultModel: 'mock-chat',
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
        usage: { promptTokens: 10, completionTokens: 12, totalTokens: 22 },
        attempted: [{ provider: 'mock-openai', model: 'mock-chat', local: false, ok: true, code: '' }],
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
    if (Number.isFinite(declared) && declared > max) { fail(413, '请求体过大'); return; }
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > max) { req.pause(); fail(413, '请求体过大'); return; }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      const data = Buffer.concat(chunks).toString('utf8');
      if (!data.trim()) { done({}); return; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { fail(400, '请求体必须是 JSON 对象'); return; }
      done(parsed);
    });
    req.on('error', () => fail(400, '请求体读取失败'));
    req.on('aborted', () => fail(400, '请求体读取中断'));
  });
}

function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function request(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const requestHeaders = { ...headers };
    if (payload !== undefined && requestHeaders['content-length'] === undefined) {
      requestHeaders['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: requestHeaders }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buffer, body: buffer.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeout = 8000, interval = 25, message = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('等待超时：' + message);
    await sleep(interval);
  }
}

// 临时夹具：真实 createStandaloneAppHandler + 四道闸门 + handleLiveRequest + 极简 /api/* 桩。
async function startFixture(t, { reply = DEFAULT_REPLY } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-standalone-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const clientDir = path.join(root, 'integrations', 'dsh', 'whale-workspace', 'lib');
  fs.mkdirSync(clientDir, { recursive: true });
  fs.copyFileSync(CLIENT_PATH, path.join(clientDir, 'client.js'));

  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(path.join(stateDir, 'console-token'), token);
  fs.writeFileSync(path.join(stateDir, 'bridge.lock'), String(PID));

  const portraitsPath = path.join(root, 'portraits.json');
  fs.writeFileSync(portraitsPath, JSON.stringify({
    face: 'data:image/png;base64,' + Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,4,0,0,0,181,28,12,2,0,0,0,11,73,68,65,84,120,218,99,252,255,31,0,3,3,2,0,239,164,222,42,0,0,0,0,73,69,78,68,174,66,96,130]).toString('base64'),
    hero: 'data:image/webp;base64,' + Buffer.from([82,73,70,70,30,0,0,0,87,69,66,80,86,80,56,76,17,0,0,0,47,0,0,0,0,7,208,255,254,247,191,255,129,136,232,127,0,0]).toString('base64'),
    thinking: 'data:image/png;base64,AAAA',
    ignored: 'https://evil.example/portrait.png',
  }));

  const instance = crypto.randomUUID();
  const startedAt = Date.now() - 40_000;
  const gov = { emergencyStop: false };
  const apiCalls = [];
  const mock = mockRouter(reply);
  let port = 0;
  let server;

  const writeHealth = () => {
    writeAtomic(path.join(stateDir, 'runtime-health.json'), JSON.stringify({
      protocol: 2,
      at: Date.now(),
      startedAt,
      pid: PID,
      instance,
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
  };

  const app = createStandaloneAppHandler({
    root,
    getPort: () => port,
    getCfg: () => ({}),
    getAuthRequired: () => true,
    getRouter: () => mock.router,
    portraitsPath,
  });
  t.after(() => app.dispose());

  server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); } catch {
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
    const gate = evaluateConsoleGate({
      method: req.method,
      headers: req.headers,
      pathname: url.pathname,
      searchParams: url.searchParams,
      boundPort: port,
      consoleToken: token,
      authRequired: true,
      isLiveAgentToken: () => false,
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
    // 控制台通道（consoleClient 从 127.0.0.1 回来、带 x-console-token）的全部 /api/* 记录。
    let recorded = null;
    if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/standalone/')) {
      recorded = { method: req.method, path: url.pathname + url.search, body: null };
      apiCalls.push(recorded);
    }
    if (handleLiveRequest({ req, res, url, root: REPO_ROOT, headers, snapshot: () => makeLiveFixture(), sendJson })) return;
    if (await app.handle({ req, res, url, headers, readBody, sendJson })) return;
    if (url.pathname.startsWith('/api/')) {
      let body = {};
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try { body = await readBody(64 * 1024); } catch { sendJson({ ok: false, error: 'bad-request' }, 400); return; }
        if (recorded) recorded.body = body;
      }
      if (url.pathname === '/api/reliability' && req.method === 'GET') { sendJson(makeBoard()); return; }
      if (url.pathname === '/api/outbox/dead' && req.method === 'GET') { sendJson({ ok: true, count: 0, entries: [] }); return; }
      if (url.pathname === '/api/config/schema' && req.method === 'GET') { sendJson({ ok: true, fileVersion: 1, configVersion: 1, fields: [] }); return; }
      if (url.pathname === '/api/governance/status' && req.method === 'GET') {
        sendJson({ ok: true, feishu: FEISHU_STATUS, providers: PROVIDERS, emergencyStop: gov.emergencyStop, instanceLock: LOCK_STATUS });
        return;
      }
      if (url.pathname === '/api/governance/audit/emergency-stop' && req.method === 'POST') {
        gov.emergencyStop = body?.active === true;
        sendJson({ ok: true, emergencyStop: gov.emergencyStop });
        return;
      }
      sendJson({ ok: true });
      return;
    }
    sendJson({ ok: false, error: 'not found' }, 404);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;
  writeHealth();
  const heartbeat = setInterval(() => { try { writeHealth(); } catch { /* 临时目录已清理 */ } }, 1000);
  heartbeat.unref?.();
  t.after(() => clearInterval(heartbeat));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return { root, stateDir, token, port, server, app, mock, gov, apiCalls, portraitsPath };
}

async function launchChromium(t) {
  const execPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '';
  if (!execPath) {
    t.skip('需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
    return null;
  }
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    t.skip('未安装 playwright');
    return null;
  }
  try {
    return await chromium.launch({ headless: true, executablePath: execPath });
  } catch (error) {
    t.skip('Chromium 启动失败：' + error.message);
    return null;
  }
}

async function openStandalone(t, { reply = DEFAULT_REPLY } = {}) {
  const browser = await launchChromium(t);
  if (!browser) return null;
  t.after(() => browser.close());
  const fixture = await startFixture(t, { reply });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'allow',
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  const external = [];
  const rpcRequests = [];
  const origin = 'http://127.0.0.1:' + fixture.port;
  const isLocal = (raw) => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && Number(parsed.port) === fixture.port;
    } catch { return false; }
  };
  page.on('pageerror', (error) => errors.push(String(error?.message || error)));
  context.on('request', (req) => {
    const url = req.url();
    if (!/^https?:/i.test(url)) return;
    if (!isLocal(url)) {
      if (!external.includes(url)) external.push(url);
      return;
    }
    if (req.method() === 'POST') {
      try {
        if (new URL(url).pathname === '/api/standalone/rpc') rpcRequests.push(JSON.parse(req.postData() || '{}'));
      } catch { rpcRequests.push({ malformed: true }); }
    }
  });
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (isLocal(url)) return route.continue();
    if (!external.includes(url)) external.push(url);
    return route.abort();
  });
  await page.goto(origin + '/app', { waitUntil: 'domcontentloaded' });
  return { browser, context, page, fixture, origin, errors, external, rpcRequests };
}

async function submitToken(page, token) {
  const overlay = page.locator('.wh-standalone-unlock');
  await overlay.waitFor({ state: 'visible' });
  await overlay.locator('#wh-standalone-token').fill(token);
  await overlay.locator('button[type="submit"]').click();
}

async function waitUnlocked(page) {
  await page.locator('.wh-standalone-unlock').waitFor({ state: 'detached', timeout: 15000 });
  await page.locator('#root.wh-workspace[data-layout="personal"] .wh-personal-stage .wh-shell').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('.wh-desktop').waitFor({ state: 'visible', timeout: 15000 });
}

async function unlockAndWait(page, token) {
  await submitToken(page, token);
  await waitUnlocked(page);
}

function sidebarButton(page, label) {
  return page.locator('.wh-personal-side .wh-native-nav .wh-native-items > button[aria-label="' + label + '"]');
}

async function openSection(page, label) {
  await sidebarButton(page, label).click();
  await page.waitForFunction((target) => {
    const btn = Array.from(document.querySelectorAll('.wh-personal-side .wh-native-items > button'))
      .find((el) => el.getAttribute('aria-label') === target);
    return btn?.getAttribute('aria-current') === 'page';
  }, label);
}

async function openCenter(page) {
  await openSection(page, '运行中心');
  const chips = page.locator('.wh-center > .wh-chips > button');
  await chips.first().waitFor({ state: 'visible' });
  return chips;
}

async function waitCenterStatus(page, label, timeout = 20000) {
  try {
    await page.waitForFunction((target) => {
      const status = document.querySelector('.wh-center .wh-live-status')?.textContent || '';
      return status.startsWith(target + ' · ');
    }, label, { timeout });
  } catch (error) {
    const diag = await page.evaluate(() => ({
      status: document.querySelector('.wh-center .wh-live-status')?.textContent || '',
      body: (document.querySelector('.wh-center-body')?.innerText || '').slice(0, 300),
    })).catch(() => ({}));
    throw new Error('视图「' + label + '」未完成渲染：' + JSON.stringify(diag));
  }
}

function assertClean(handle, label = '') {
  assert.deepEqual(handle.errors, [], (label ? label + '：' : '') + 'pageerror 必须为 0');
  assert.deepEqual(handle.external, [], (label ? label + '：' : '') + '外部请求必须为 0');
}

test('1. 令牌门控与零存储泄漏：解锁表单、错误令牌被拒、正确随机令牌进入且零持久化', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture, origin } = handle;
  const overlay = page.locator('.wh-standalone-unlock');
  await overlay.waitFor({ state: 'visible' });
  assert.equal(await overlay.getAttribute('role'), 'dialog');
  assert.equal(await overlay.getAttribute('aria-label'), '输入访问令牌');
  const input = overlay.locator('#wh-standalone-token');
  assert.equal(await input.getAttribute('type'), 'password');
  assert.equal((await overlay.locator('button[type="submit"]').innerText()).trim(), '解锁');
  assert.equal(await page.locator('#root .wh-shell').count(), 0, '解锁前不得挂载主界面');

  // 错误令牌：仍被拒绝且不挂载、不携带任何 RPC。
  const wrongToken = crypto.randomBytes(24).toString('hex');
  await submitToken(page, wrongToken);
  await overlay.locator('.wh-standalone-unlock-error', { hasText: '访问令牌不正确，请重试' }).waitFor({ state: 'visible' });
  assert.equal(await overlay.isVisible(), true, '错误令牌后仍停留在解锁表单');
  assert.equal(await page.locator('#root .wh-shell').count(), 0, '错误令牌不得进入主界面');
  assert.equal(handle.rpcRequests.length, 0, '解锁前不得发出 /api/standalone/rpc');
  assert.equal(handle.rpcRequests.some((entry) => JSON.stringify(entry).includes(wrongToken)), false);

  // 正确随机令牌：成功进入主界面。
  await unlockAndWait(page, fixture.token);
  assert.equal(await page.locator('.wh-standalone-unlock').count(), 0);
  assert.equal(await page.locator('#root.wh-workspace[data-layout="personal"]').count(), 1);

  // 零存储泄漏：localStorage / sessionStorage / cookie / URL / DOM。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
    href: location.href,
    search: location.search,
    hash: location.hash,
  }));
  assert.equal(storage.local, 0, 'localStorage 不得写入任何内容');
  assert.equal(storage.session, 0, 'sessionStorage 不得写入任何内容');
  assert.equal(storage.cookie, '', 'document.cookie 必须为空');
  assert.equal(storage.search, '');
  assert.equal(storage.hash, '');
  assert.equal(storage.href.includes('token'), false, 'URL 不得包含 token');
  assert.equal(storage.href.includes(fixture.token), false);
  assert.equal(page.url().includes('token'), false);
  assert.equal(storage.href.startsWith(origin + '/app'), true);
  assert.equal((await page.content()).includes(fixture.token), false, '页面 DOM 不得出现访问令牌');
  assertClean(handle, '令牌门控');
});

test('2. 双栏同源布局与 11 项侧栏：personal 布局、11 个导航、.wh-dev 隐藏、client.js 同源', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  assert.equal(await page.locator('[data-layout="personal"]').count(), 1, '必须渲染个人双栏布局');
  const items = page.locator('.wh-personal-side .wh-native-items > button');
  assert.equal(await items.count(), 11, '侧栏导航按钮必须严格等于 11');
  const labels = await items.evaluateAll((buttons) => buttons.map((btn) => btn.getAttribute('aria-label')));
  assert.deepEqual(labels, SIDEBAR_LABELS);

  const layout = await page.evaluate(() => {
    const side = document.querySelector('.wh-personal-side');
    const stage = document.querySelector('.wh-personal-stage');
    if (!side || !stage) return null;
    const a = side.getBoundingClientRect();
    const b = stage.getBoundingClientRect();
    return { sideWidth: a.width, sideX: a.x, stageX: b.x, stageWidth: b.width, sideDisplay: getComputedStyle(side).display };
  });
  assert.ok(layout, '双栏容器必须存在');
  assert.notEqual(layout.sideDisplay, 'none');
  assert.ok(layout.sideWidth >= 200, '侧栏宽度应可见：' + layout.sideWidth);
  assert.ok(layout.stageWidth >= 400, '主区宽度应可见：' + layout.stageWidth);
  assert.ok(layout.stageX >= layout.sideX + layout.sideWidth - 1, '侧栏与主区应左右并排');

  const dev = await page.evaluate(() => {
    const nodes = document.querySelectorAll('.wh-dev');
    const el = nodes[0];
    return { count: nodes.length, hidden: el ? el.hidden : null, display: el ? getComputedStyle(el).display : null };
  });
  assert.equal(dev.count, 1, '应存在唯一的 .wh-dev 按钮');
  assert.equal(dev.hidden, true, '.wh-dev 必须 hidden === true');
  assert.equal(dev.display, 'none', '.wh-dev 必须 display:none');
  assert.equal(await page.locator('.wh-dev').isHidden(), true);

  // 双端 100% 同源：/app/client.js 与仓库真实插件源码字节完全一致。
  const served = await request(fixture.port, '/app/client.js');
  assert.equal(served.status, 200);
  assert.equal(served.buffer.equals(fs.readFileSync(CLIENT_PATH)), true, '/app/client.js 必须与仓库 client.js 字节一致');
  assertClean(handle, '双栏布局');
});

test('3. 13 个运行中心视图全渲染：逐一点击切换、状态标题同步、无崩溃', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  const chips = await openCenter(page);
  assert.equal(await chips.count(), 13, '运行中心视图芯片必须严格等于 13');
  const viewLabels = await chips.evaluateAll((buttons) => buttons.map((btn) => (btn.textContent || '').trim()));
  assert.deepEqual(viewLabels, CENTER_VIEWS);
  await waitCenterStatus(page, CENTER_VIEWS[0]);

  for (let index = 1; index < CENTER_VIEWS.length; index++) {
    const label = CENTER_VIEWS[index];
    await chips.nth(index).click();
    await page.waitForFunction((i) => {
      const button = document.querySelectorAll('.wh-center > .wh-chips > button')[i];
      return button?.getAttribute('aria-pressed') === 'true';
    }, index);
    await waitCenterStatus(page, label);
    const panels = await page.locator('.wh-center-body .wh-panel').count();
    assert.ok(panels >= 1, '视图「' + label + '」应至少渲染 1 个面板');
    assert.equal(handle.errors.length, 0, '切换到「' + label + '」不应产生 pageerror');
    assert.equal(await page.locator('.wh-center').count(), 1, '视图「' + label + '」渲染后运行中心仍在');
  }

  // 切回首个视图（运行总览），确认往返切换正常。
  await chips.nth(0).click();
  await waitCenterStatus(page, CENTER_VIEWS[0]);
  assert.equal(await chips.nth(0).getAttribute('aria-pressed'), 'true');
  assert.equal(await chips.count(), 13, '切换后视图数量不变');
  assertClean(handle, '运行中心');
});

test('4. V3.5 信任治理面板：急停按钮二次确认、取消不发 POST、确认后 POST 并切换状态', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  const chips = await openCenter(page);
  const reliabilityIndex = CENTER_VIEWS.indexOf('可靠性与配置');
  await chips.nth(reliabilityIndex).click();
  await waitCenterStatus(page, '可靠性与配置');

  const panel = page.locator('.wh-panel', { hasText: '信任治理与主权工具' });
  await panel.waitFor({ state: 'visible' });
  const initialText = await panel.innerText();
  for (const expected of ['信任治理与主权工具', '正常运行', '未开启（正常）', '开启紧急急停']) {
    assert.ok(initialText.includes(expected), '治理面板缺少文案: ' + expected);
  }
  const stopCalls = () => fixture.apiCalls.filter((call) => call.path === '/api/governance/audit/emergency-stop');

  // 第一次点击：只展开第二次确认，不发 POST。
  await panel.getByRole('button', { name: '开启紧急急停' }).click();
  const confirm = panel.locator('.wh-confirm', { hasText: '确定开启紧急急停？开启后将立即阻断自主外发与外部写动作，仅保留只读查验与急停控制。' });
  await confirm.waitFor({ state: 'visible' });
  assert.equal(stopCalls().length, 0, '二次确认展开时不得发 POST');
  assert.equal(fixture.gov.emergencyStop, false);
  assert.equal(await confirm.getByRole('button', { name: '确认执行' }).isVisible(), true);
  assert.equal(await confirm.getByRole('button', { name: '取消' }).isVisible(), true);

  // 取消：不发 POST，恢复原按钮。
  await confirm.getByRole('button', { name: '取消' }).click();
  await panel.getByRole('button', { name: '开启紧急急停' }).waitFor({ state: 'visible' });
  assert.equal(stopCalls().length, 0, '取消后不得发 POST');
  assert.equal(fixture.gov.emergencyStop, false);

  // 再次点击并确认：发 POST，状态切换。
  await panel.getByRole('button', { name: '开启紧急急停' }).click();
  const confirmAgain = panel.locator('.wh-confirm', { hasText: '确定开启紧急急停？' });
  await confirmAgain.waitFor({ state: 'visible' });
  await confirmAgain.getByRole('button', { name: '确认执行' }).click();
  const call = await waitFor(() => stopCalls()[0], { message: '急停 POST 未到达测试服务' });
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.body, { active: true });
  assert.equal(fixture.gov.emergencyStop, true);

  await page.waitForFunction(() => {
    const node = Array.from(document.querySelectorAll('.wh-center .wh-panel'))
      .find((el) => (el.textContent || '').includes('信任治理与主权工具'));
    const text = node ? node.textContent || '' : '';
    return text.includes('急停已开启') &&
      text.includes('已开启（自主/外部写动作已阻断，仅保留只读与急停控制）') &&
      text.includes('解除紧急急停');
  });
  const refreshedText = await panel.innerText();
  assert.ok(refreshedText.includes('急停已开启'));
  assert.ok(refreshedText.includes('已开启（自主/外部写动作已阻断，仅保留只读与急停控制）'));
  assert.equal(await panel.getByRole('button', { name: '解除紧急急停' }).isVisible(), true);
  assert.equal(await panel.getByRole('button', { name: '开启紧急急停' }).count(), 0);
  assert.equal(stopCalls().length, 1);
  assertClean(handle, '信任治理');
});

test('5. 独立对话端到端（零 DSH）：发送走 /api/standalone/rpc desktop 并渲染 mock Provider 回复', async (t) => {
  const handle = await openStandalone(t, { reply: DEFAULT_REPLY });
  if (!handle) return;
  const { page, fixture, rpcRequests } = handle;
  await unlockAndWait(page, fixture.token);
  await openSection(page, '与我对话');
  await page.locator('.wh-desktop').waitFor({ state: 'visible' });

  // 独立端提示文案不得出现 DSH 计费字样。
  const hint = page.locator('.wh-desktop .wh-composer-meta');
  await hint.waitFor({ state: 'visible' });
  const hintText = await hint.innerText();
  assert.ok(hintText.includes('使用所配置的模型可能计费'), '独立端应提示所配置模型可能计费');
  assert.equal(hintText.includes('使用 DSH 模型可能计费'), false, '独立端不得出现 DSH 计费提示');
  assert.equal((await page.locator('body').innerText()).includes('使用 DSH 模型可能计费'), false);

  const field = page.locator('.wh-desktop textarea[aria-label="给小鲸鱼的消息"]');
  await field.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-desktop textarea[aria-label="给小鲸鱼的消息"]');
    return !!el && !el.disabled;
  });
  await field.fill(CHAT_MESSAGE);
  await page.waitForFunction(() => {
    const btn = document.querySelector('.wh-desktop-form button[aria-label="发送"]');
    return !!btn && !btn.disabled && !btn.hidden;
  });
  await page.locator('.wh-desktop-form button[aria-label="发送"]').click();

  // 页面渲染用户消息与 mock OpenAI Provider 返回的回复文本。
  await page.waitForFunction((text) => Array.from(document.querySelectorAll('.wh-desk-log .wh-dialog-message'))
    .some((node) => (node.textContent || '').includes(text)), CHAT_MESSAGE);
  await page.waitForFunction((text) => Array.from(document.querySelectorAll('.wh-desk-log .wh-dialog-message'))
    .some((node) => (node.textContent || '').includes(text)), DEFAULT_REPLY, { timeout: 15000 });
  const mine = await page.locator('.wh-desk-log .wh-dialog-message.wh-mine').last().innerText();
  assert.ok(mine.includes(CHAT_MESSAGE), '用户消息应渲染在对话记录中');

  // RPC 断言：desktop send 专用端点；零 tasks（零 DSH）；全部位于白名单端点集合内。
  const desktopCalls = rpcRequests.filter((entry) => entry.endpoint === 'desktop');
  const sends = desktopCalls.filter((entry) => entry.payload?.op === 'send');
  assert.equal(sends.length, 1, '应恰好发送一次 desktop send');
  assert.equal(sends[0].payload.text, CHAT_MESSAGE);
  assert.match(sends[0].payload.epoch, /^[0-9a-f]{32}$/);
  assert.match(sends[0].payload.view, /^[0-9a-f]{32}$/);
  assert.equal(desktopCalls.some((entry) => entry.payload?.op === 'read'), true, '应调用 desktop read');
  assert.equal(rpcRequests.some((entry) => entry.endpoint === 'tasks'), false, '独立对话不得调用 DSH 侧 tasks 端点');
  const endpoints = new Set(rpcRequests.map((entry) => entry.endpoint));
  for (const endpoint of endpoints) {
    assert.equal(['snapshot', 'desktop', 'console', 'consoleImage'].includes(endpoint), true, '非预期 RPC 端点: ' + endpoint);
  }

  // 服务端真实链路：mock router 收到同一轮消息并返回合成回复。
  assert.equal(fixture.mock.calls.length >= 1, true, 'mock Provider 应被调用');
  const lastCall = fixture.mock.calls.at(-1);
  assert.equal(lastCall.tier, 'chat');
  assert.equal(lastCall.messages.at(-1).content, CHAT_MESSAGE);
  assert.equal(lastCall.messages[0].role, 'system');
  assertClean(handle, '独立对话');
});

test('6. 实时状态页 + SW 作用域 + 零报错：无报错渲染、/app/sw.js 作用域头、pageerror=0 外部请求=0', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  await openSection(page, '实时状态');
  await page.waitForFunction(() => {
    const status = document.querySelector('.wh-live .wh-live-status')?.textContent || '';
    return status.startsWith('实时状态 · ') && document.querySelector('.wh-live .wh-conn')?.textContent === '● LIVE';
  }, null, { timeout: 15000 });
  const liveBody = await page.locator('.wh-live-body').innerText();
  assert.ok(liveBody.includes('实时状态'), '实时状态首屏应渲染');
  assert.ok(liveBody.includes('心情与精力'), '实时状态应渲染心情面板');
  assert.ok(await page.locator('.wh-live-body .wh-panel').count() >= 5, '实时状态应渲染多个数据面板');
  assert.equal(fixture.apiCalls.some((call) => call.path === '/api/live/snapshot'), true, '应通过控制台通道读取 /api/live/snapshot');

  // /app/sw.js 作用域头。
  const sw = await request(fixture.port, '/app/sw.js');
  assert.equal(sw.status, 200);
  assert.match(String(sw.headers['content-type']), /javascript/);
  assert.equal(sw.headers['service-worker-allowed'], '/app', 'sw.js 必须返回 service-worker-allowed: /app');

  // 浏览器实际注册的 Service Worker 作用域应为 /app。
  const scope = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'no-service-worker';
    const ready = navigator.serviceWorker.ready.then((reg) => new URL(reg.scope).pathname);
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 6000));
    return Promise.race([ready, timeout]);
  });
  assert.equal(scope, '/app', 'Service Worker 注册作用域应为 /app');

  await sleep(300);
  assert.equal(handle.errors.length, 0, 'pageerror 必须为 0');
  assert.equal(handle.external.length, 0, '外部请求必须为 0');
  assertClean(handle, '实时状态');
});
