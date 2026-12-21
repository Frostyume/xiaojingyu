// PKG-V30-C2：手机端轻量 PWA 伴侣壳离线验收（静态断言 + 真起 harness 控制台 + Playwright 390×844）。
// 100% 离线：仅访问本机 127.0.0.1 harness 控制台；Playwright 未设 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 时 skip。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { evaluateConsoleGate } from '../console/auth.js';
import { isMobileShell } from '../console/policy.js';
import { handleMobileRequest } from '../console/mobile.js';
import { bridgeHarness } from './bridge-harness.mjs';

const TOKEN = 'mobile-fixture-' + 'tok-01';
const PORT = 3100;
const MOBILE_HTML_PATH = new URL('../web/mobile.html', import.meta.url);
const MOBILE_ICON_PATH = new URL('../web/assets/whale-pixel-idle.png', import.meta.url);
const FORBIDDEN_HTML_TOKENS = [
  'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'localStorage', 'sessionStorage',
  'document.cookie', 'https://', 'http://', 'eval('
];

function httpRequest(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function startMobileHarness() {
  const html = fs.readFileSync(MOBILE_HTML_PATH, 'utf8');
  const icon = fs.readFileSync(MOBILE_ICON_PATH);
  const h = await bridgeHarness({
    config: { consoleToken: TOKEN, consoleAuth: { enabled: true } },
    files: { 'web/mobile.html': html, 'web/assets/whale-pixel-idle.png': icon },
  });
  const server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) { resolve(); return; }
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return { h, server, port: server.address().port };
}

async function stopMobileHarness(ctx) {
  await new Promise((resolve) => ctx.server.close(resolve));
  await ctx.h.close();
}

test('1. isMobileShell 与 evaluateConsoleGate：仅 3 个 GET 外壳免令牌，/api/* 仍 401', () => {
  assert.equal(isMobileShell('GET', '/mobile'), true);
  assert.equal(isMobileShell('GET', '/mobile/manifest.json'), true);
  assert.equal(isMobileShell('GET', '/mobile/sw.js'), true);
  assert.equal(isMobileShell('POST', '/mobile'), false);
  assert.equal(isMobileShell('GET', '/mobile/other'), false);
  assert.equal(isMobileShell('GET', '/api/live/snapshot'), false);

  const base = {
    method: 'GET',
    headers: { host: `127.0.0.1:${PORT}` },
    searchParams: new URLSearchParams(),
    boundPort: PORT,
    consoleToken: TOKEN,
    authRequired: true,
    isLiveAgentToken: () => false,
  };
  for (const pathname of ['/mobile', '/mobile/manifest.json', '/mobile/sw.js']) {
    assert.equal(evaluateConsoleGate({ ...base, pathname }).action, 'continue', pathname);
  }
  for (const pathname of ['/api/brief/proactive', '/api/live/snapshot', '/api/onboarding/status', '/api/cognition/proposals']) {
    assert.equal(evaluateConsoleGate({ ...base, pathname }).status, 401, pathname);
  }
  assert.equal(evaluateConsoleGate({ ...base, method: 'POST', pathname: '/mobile' }).status, 401, 'POST /mobile 不豁免');
  const badHost = evaluateConsoleGate({ ...base, pathname: '/mobile', headers: { host: `evil.example:${PORT}` } });
  assert.equal(badHost.status, 403, 'Host 校验绝不放宽');
});

test('2. mobile.html 静态安全断言 + handleMobileRequest 单元行为', () => {
  const html = fs.readFileSync(MOBILE_HTML_PATH, 'utf8');
  for (const bad of FORBIDDEN_HTML_TOKENS) assert.equal(html.includes(bad), false, '禁止出现: ' + bad);
  assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'));
  assert.ok(html.includes('<link rel="manifest" href="/mobile/manifest.json">'));
  assert.ok(html.includes("history.replaceState(null, '', '/mobile')"));
  assert.ok(html.includes("'serviceWorker' in navigator"));
  assert.ok(html.includes("navigator.serviceWorker.register('/mobile/sw.js', { scope: '/mobile' })"));
  assert.ok(html.includes("'x-console-token': token"));
  assert.ok(html.includes("'content-type': 'application/json'"));
  assert.ok(html.includes('textContent') && html.includes('document.createElement'));
  assert.ok(html.includes('role="tablist"') && html.includes('role="tab"') && html.includes('aria-selected'));
  for (const api of ['/api/brief/proactive', '/api/cognition/proposals', '/api/cognition/proposals/decide', '/api/onboarding/status', '/api/live/snapshot']) {
    assert.ok(html.includes(api), '缺少接口: ' + api);
  }
  for (const text of ['今日简报', '待审与自检', '实时状态', '请在桌面端发起执行，本页仅只读查看', '批准后会真的删除这一段经历，不可恢复', '确认删除']) {
    assert.ok(html.includes(text), '缺少文案: ' + text);
  }

  // handleMobileRequest 单元：非 GET / 未知路径返回 false；外壳缺失时降级纯文本不抛错
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mobile-unit-'));
  try {
    const makeRes = () => {
      const res = { statusCode: 0, headers: null, body: '', writableEnded: false, destroyed: false };
      res.writeHead = (status, hdrs) => { res.statusCode = status; res.headers = hdrs; };
      res.end = (chunk) => { res.body = chunk === undefined ? '' : String(chunk); res.writableEnded = true; };
      return res;
    };
    const sendJson = () => {};
    const headers = { 'X-Test': '1' };
    assert.equal(handleMobileRequest({ req: { method: 'POST' }, res: makeRes(), url: new URL('/mobile', 'http://127.0.0.1'), root: emptyRoot, headers, sendJson }), false);
    assert.equal(handleMobileRequest({ req: { method: 'GET' }, res: makeRes(), url: new URL('/mobile/unknown', 'http://127.0.0.1'), root: emptyRoot, headers, sendJson }), false);

    const missingRes = makeRes();
    assert.equal(handleMobileRequest({ req: { method: 'GET' }, res: missingRes, url: new URL('/mobile', 'http://127.0.0.1'), root: emptyRoot, headers, sendJson }), true);
    assert.equal(missingRes.statusCode, 200);
    assert.match(missingRes.body, /缺失/);
    assert.equal(missingRes.headers['X-Test'], '1');

    const manifestRes = makeRes();
    assert.equal(handleMobileRequest({ req: { method: 'GET' }, res: manifestRes, url: new URL('/mobile/manifest.json', 'http://127.0.0.1'), root: emptyRoot, headers, sendJson }), true);
    assert.match(manifestRes.headers['content-type'], /application\/manifest\+json/);
    const manifest = JSON.parse(manifestRes.body);
    assert.equal(manifest.name, '小鲸鱼伴侣');
    assert.equal(manifest.short_name, '小鲸鱼');
    assert.equal(manifest.start_url, '/mobile');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.background_color, '#0b1220');
    assert.equal(manifest.theme_color, '#0b1220');
    assert.deepEqual(manifest.icons, [{ src: '/live-assets/whale-pixel-idle.png', sizes: '192x192', type: 'image/png' }]);

    const swRes = makeRes();
    assert.equal(handleMobileRequest({ req: { method: 'GET' }, res: swRes, url: new URL('/mobile/sw.js', 'http://127.0.0.1'), root: emptyRoot, headers, sendJson }), true);
    assert.match(swRes.headers['content-type'], /javascript/);
    assert.equal(swRes.headers['service-worker-allowed'], '/mobile');
    assert.ok(swRes.body.includes("const SHELL_ASSETS = ['/mobile', '/live-assets/whale-pixel-idle.png'];"));
    assert.ok(swRes.body.includes("if (req.method !== 'GET') return;"));
    assert.ok(swRes.body.includes("if (parsed.origin !== self.location.origin) return;"));
    assert.ok(swRes.body.includes("if (route.indexOf('/api/') === 0) return;"));
    assert.ok(swRes.body.includes('event.respondWith'));
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('3. 真起 harness 控制台：/mobile 静态壳免令牌、坏 Host 403、/api/* 仍 401', async () => {
  const ctx = await startMobileHarness();
  try {
    const port = ctx.port;
    const badHost = await httpRequest(port, '/mobile', { headers: { host: 'evil.example:' + port } });
    assert.equal(badHost.status, 403);
    assert.match(badHost.body, /Host 头不被允许/);

    const page = await httpRequest(port, '/mobile');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.ok(page.body.includes('id="view"'));
    assert.ok(page.body.includes('/mobile/manifest.json'));
    assert.equal(page.headers['x-frame-options'], 'DENY');

    const manifestRes = await httpRequest(port, '/mobile/manifest.json');
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers['content-type'], /application\/manifest\+json/);
    const manifest = JSON.parse(manifestRes.body);
    assert.equal(manifest.start_url, '/mobile');
    assert.equal(manifest.display, 'standalone');

    const swRes = await httpRequest(port, '/mobile/sw.js');
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers['content-type'], /javascript/);
    assert.equal(swRes.headers['service-worker-allowed'], '/mobile');
    assert.ok(swRes.body.includes("route.indexOf('/api/') === 0"));
    assert.ok(swRes.body.includes("req.method !== 'GET'"));

    // 未带令牌的数据接口仍 401
    for (const api of ['/api/brief/proactive', '/api/live/snapshot']) {
      const denied = await httpRequest(port, api);
      assert.equal(denied.status, 401, api + ' 未带令牌必须 401');
      assert.match(denied.body, /未授权/);
    }
    // 带令牌的数据接口 200
    const auth = { 'x-console-token': TOKEN };
    for (const api of ['/api/brief/proactive', '/api/onboarding/status', '/api/cognition/proposals', '/api/live/snapshot']) {
      const ok = await httpRequest(port, api, { headers: auth });
      assert.equal(ok.status, 200, api + ' 带令牌应 200');
      const json = JSON.parse(ok.body);
      assert.equal(json.ok, true, api + ' 应返回 ok:true');
    }
    // POST /mobile 不豁免令牌；带令牌也非 mobile 路由
    const postNoToken = await httpRequest(port, '/mobile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(postNoToken.status, 401);
    const postMobile = await httpRequest(port, '/mobile', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(postMobile.status, 404);
  } finally {
    await stopMobileHarness(ctx);
  }
});

async function launchPlaywright(t) {
  const execPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '';
  if (!execPath) {
    t.skip('未设置 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
    return null;
  }
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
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

test('4. Playwright 390×844：令牌门禁 + 3 Tab 真实渲染 + 0 外链请求 + 0 pageerror', async (t) => {
  const browser = await launchPlaywright(t);
  if (!browser) return;
  const ctx = await startMobileHarness();
  try {
    const origin = 'http://127.0.0.1:' + ctx.port;
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'allow',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const external = [];
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (req) => {
      const url = req.url();
      const sameOrigin = url.indexOf(origin + '/') === 0;
      if (!sameOrigin && url.indexOf('data:') !== 0 && url.indexOf('blob:') !== 0) external.push(url);
    });

    // 未带令牌：先渲染未授权提示
    await page.goto(origin + '/mobile', { waitUntil: 'load' });
    await page.locator('#view .card').first().waitFor({ state: 'visible' });
    assert.match(await page.locator('#view').innerText(), /未授权/);
    assert.equal(await page.locator('#connState').innerText(), '未连接');

    // 输入测试令牌点「连接」
    await page.fill('#tokenInput', TOKEN);
    await page.click('#connectBtn');
    await page.locator('#view').getByText('5 源状态').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#connState').innerText(), '已连接（本次会话）');

    // Tab 1：今日简报
    assert.equal(await page.locator('[role="tab"][data-tab="brief"]').getAttribute('aria-selected'), 'true');
    const briefText = await page.locator('#view').innerText();
    for (const expected of ['今日简报', '5 源状态', '日程', '委托', '邮件', '论文', '笔记', '行动卡（最多 3 张）', '请在桌面端发起执行，本页仅只读查看']) {
      assert.ok(briefText.includes(expected), '今日简报应包含「' + expected + '」');
    }
    assert.equal(await page.locator('#view > section:nth-child(2) .row').count(), 5, '5 源状态必须渲染 5 行');

    // Tab 2：待审与自检
    await page.click('[role="tab"][data-tab="review"]');
    await page.locator('#view').getByText('开箱自检', { exact: false }).first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('[role="tab"][data-tab="review"]').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('[role="tab"][data-tab="brief"]').getAttribute('aria-selected'), 'false');
    const reviewText = await page.locator('#view').innerText();
    for (const expected of ['DSH 思考引擎', '本地 SQLite 存储', 'QQ 渠道（SnowLuma）', '本地知识库（PKM）', '日历写入（CalDAV）', '邮件审批发件', '睡眠巩固 · 待审删除提案']) {
      assert.ok(reviewText.includes(expected), '待审与自检应包含「' + expected + '」');
    }
    assert.equal(await page.locator('#view > section:first-child .row').count(), 6, '自检必须渲染 6 项');

    // Tab 3：实时状态
    await page.click('[role="tab"][data-tab="live"]');
    await page.locator('#view').getByText('队列数', { exact: false }).first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('[role="tab"][aria-selected="true"]').innerText(), '实时状态');
    const liveText = await page.locator('#view').innerText();
    for (const expected of ['实时状态', '模式', 'DSH', '就绪', 'SnowLuma', '已连接', '心情', '队列数', '未读']) {
      assert.ok(liveText.includes(expected), '实时状态应包含「' + expected + '」');
    }
    assert.equal(await page.locator('#view .row').count(), 5, '实时状态应有 5 个字段行');

    // 390px 无横向溢出；零外链请求；零 pageerror
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, '390px 不应横向溢出');
    assert.deepEqual(external, [], '不允许任何外部非回环请求');
    assert.deepEqual(errors, [], '不允许 pageerror');

    // 第二页：?token= 读取后立即抹掉地址栏 query 并直接渲染
    const page2 = await context.newPage();
    page2.setDefaultTimeout(10000);
    const external2 = [];
    const errors2 = [];
    page2.on('pageerror', (error) => errors2.push(error.message));
    page2.on('request', (req) => {
      const url = req.url();
      const sameOrigin = url.indexOf(origin + '/') === 0;
      if (!sameOrigin && url.indexOf('data:') !== 0 && url.indexOf('blob:') !== 0) external2.push(url);
    });
    await page2.goto(origin + '/mobile?token=' + encodeURIComponent(TOKEN), { waitUntil: 'load' });
    await page2.locator('#view').getByText('5 源状态').waitFor({ state: 'visible' });
    assert.equal(page2.url(), origin + '/mobile', 'history.replaceState 应抹掉 query');
    assert.equal(await page2.locator('#connState').innerText(), '已连接（本次会话）');
    assert.deepEqual(external2, [], '第二页不允许外部请求');
    assert.deepEqual(errors2, [], '第二页不允许 pageerror');
  } finally {
    await browser.close();
    await stopMobileHarness(ctx);
  }
});
