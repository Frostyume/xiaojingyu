// Batch 3B 外联通道韧性与日志降噪的针对性断言。
// 全部离线：临时目录 / 内存 SQLite / 注入桩（假 fetch、假 spawn、假工具），不发 QQ、不碰生产 state。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { discoverSnowLumaConnection } from '../channels/qq/gateway.js';
import { createServicesRouteHandler, snowlumaPhase } from '../console/routes-services.js';
import { createGovernanceRouteHandler } from '../console/routes-governance.js';
import {
  webSearch, getSearchHealth, clearSearchProviderHealth, clearSearchCache, parseRetryAfterMs,
} from '../services/social/web-search.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bridgeHarness } from './bridge-harness.mjs';

const TOKEN = 'fixture-token-0123456789';

function tempDir(t, prefix = 'b3b-') {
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

// ── 1. snowluma-conn：tried 只记 hasToken 布尔；错误透传 wording/网络消息 ────
test('snowluma-conn：tried 不含 token 原文；wording 与网络错误透传，不再一律「未知错误」', async (t) => {
  const home = tempDir(t, 'b3b-sl-');
  // 动态拼接合成夹具，避免 privacy-scan 把字面量误报为凭据赋值
  const tok = ['fixture', 'token', 'aaa'].join('-');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'onebot_111.json'), JSON.stringify({
    networks: { httpServers: [{ accessToken: tok, host: '127.0.0.1', port: 3000 }] },
  }));
  const realFetch = globalThis.fetch;
  const opts = { cfg: {}, baseUrl: 'http://127.0.0.1:3000', homeDirs: [home], timeoutMs: 500 };
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { user_id: 111 } }) });
    const good = await discoverSnowLumaConnection(opts);
    assert.equal(good.ok, true);
    assert.ok(good.tried.length >= 1);
    assert.ok(good.tried.every((x) => typeof x.hasToken === 'boolean'), 'tried 只记 hasToken 布尔');
    assert.equal(JSON.stringify(good.tried).includes(tok), false, 'tried 不得存 token 原文');

    // HTTP 200 但业务失败：wording 必须透传到最终 error
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 1403, wording: '账号被冻结' }) });
    const w = await discoverSnowLumaConnection(opts);
    assert.equal(w.ok, false);
    assert.match(w.error, /账号被冻结/);

    // 网络层错误：error.message 透传，不得吞成「未知错误」
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED 127.0.0.1:3000'); };
    const n = await discoverSnowLumaConnection(opts);
    assert.equal(n.ok, false);
    assert.match(n.error, /ECONNREFUSED/);
    assert.equal(/未知错误/.test(n.error), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── 2. snowlumaPhase：六态判定矩阵 ─────────────────────────────────────────
test('snowlumaPhase：connected/unconfigured/awaiting-login/starting/crashed/standby 六态', () => {
  assert.equal(snowlumaPhase({ connected: true, configured: false }), 'connected');
  assert.equal(snowlumaPhase({ connected: false, configured: false }), 'unconfigured');
  assert.equal(snowlumaPhase({ connected: false, configured: true, webuiReady: true }), 'awaiting-login');
  assert.equal(snowlumaPhase({ connected: false, configured: true, webuiReady: false, managedPid: 4242 }), 'starting');
  assert.equal(snowlumaPhase({ connected: false, configured: true, lastExitCode: 3 }), 'crashed');
  assert.equal(snowlumaPhase({ connected: false, configured: true, lastError: 'boom' }), 'crashed');
  assert.equal(snowlumaPhase({ connected: false, configured: true, lastExitCode: 0 }), 'standby', '正常退出码 0 不算 crashed');
  assert.equal(snowlumaPhase({ connected: false, configured: true }), 'standby');
});

// ── 3. routes-services：托管启动 note/日志/持久化/退出记录/重启恢复 ─────────
test('routes-services：SnowLuma 托管启动提示改「打开 QQ 网关登录」，退出落盘并可跨重启恢复 crashed', async (t) => {
  const root = tempDir(t, 'b3b-managed-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'snowluma-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const launcher = path.join(homeDir, 'launcher.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');

  const logs = [];
  const children = [];
  const makeStream = () => ({ setEncoding() {}, on() {}, unref() {} });
  const spawnImpl = (cmd, args, opts) => {
    const exitHandlers = {};
    const child = {
      pid: process.pid, stdout: makeStream(), stderr: makeStream(),
      once(event, fn) { exitHandlers[event] = fn; },
      unref() {},
    };
    children.push({ child, exitHandlers, cmd, args, opts });
    return child;
  };
  const cfg = { snowluma: { launcherPath: launcher, webuiUrl: 'http://127.0.0.1:1' } };
  const deps = {
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: () => {},
    spawnImpl,
    log: (msg) => logs.push(String(msg)),
  };
  const handle = createServicesRouteHandler(deps);
  t.after(() => handle.dispose());

  const start = await callRoute(handle, 'POST', '/api/services/snowluma/start');
  assert.equal(start.status, 200);
  assert.equal(start.body.status, 'started');
  assert.match(start.body.note, /打开 QQ 网关登录/, '扫码提示必须指向网关界面登录');
  assert.ok(logs.some((l) => l.includes('启动已请求')), '启动须留日志');

  const managedFile = path.join(stateDir, 'snowluma-managed.json');
  assert.equal(fs.existsSync(managedFile), true, '托管态必须持久化');
  const persisted = JSON.parse(fs.readFileSync(managedFile, 'utf8'));
  assert.equal(persisted.pid, process.pid);
  assert.ok(persisted.startedAt > 0);

  const during = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(during.body.snowluma.phase, 'starting');

  children[0].exitHandlers.exit(3, null);
  assert.ok(logs.some((l) => l.includes('退出：code=3')), '退出须留日志');
  const afterExit = JSON.parse(fs.readFileSync(managedFile, 'utf8'));
  assert.equal(afterExit.lastExitCode, 3);
  assert.ok(afterExit.lastExitAt > 0);
  assert.equal(afterExit.pid, null);

  // 第二个 handler（模拟桥接重启）从同一 stateDir 恢复 → crashed 可见
  const handle2 = createServicesRouteHandler(deps);
  t.after(() => handle2.dispose());
  const restored = await callRoute(handle2, 'GET', '/api/services/status');
  assert.equal(restored.body.snowluma.phase, 'crashed');
  assert.equal(restored.body.snowluma.lastExitCode, 3);
});

// ── 4. routes-services：autoStart 先探测既有实例，避免拉起第二份 ────────────
test('routes-services：autoStart 探测到既有 WebUI 在线时跳过；探测失败才真正启动', async (t) => {
  const root = tempDir(t, 'b3b-autostart-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'snowluma-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const launcher = path.join(homeDir, 'launcher.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');

  // 测试夹具自己的回环监听：模拟「既有 SnowLuma WebUI 已在线」
  const existing = net.createServer();
  await new Promise((resolve, reject) => { existing.once('error', reject); existing.listen(0, '127.0.0.1', resolve); });
  const port = existing.address().port;
  t.after(() => new Promise((resolve) => existing.close(resolve)));

  const logs = [];
  const spawns = [];
  const spawnImpl = (cmd, args, opts) => {
    spawns.push({ cmd, args, opts });
    return { pid: process.pid, once() {}, unref() {} };
  };
  const cfg = { snowluma: { launcherPath: launcher, autoStart: true, webuiUrl: `http://127.0.0.1:${port}` } };
  const handle = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: () => {},
    spawnImpl,
    log: (msg) => logs.push(String(msg)),
  });
  t.after(() => handle.dispose());
  const prevGuard = process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA;
  delete process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA;
  t.after(() => {
    if (prevGuard === undefined) delete process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA;
    else process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA = prevGuard;
  });
  const realSpawns = () => spawns.filter((c) => c.cmd !== 'taskkill');

  const skipped = await handle.maybeAutoStartSnowluma();
  assert.equal(skipped.skipped, true, '既有实例在线必须跳过');
  assert.equal(realSpawns().length, 0, '不得拉起第二份');
  assert.ok(logs.some((l) => l.includes('既有实例')), '跳过原因须留日志');

  await new Promise((resolve) => existing.close(resolve));
  const started = await handle.maybeAutoStartSnowluma();
  assert.equal(started.status, 'started', '探测不到既有实例才启动');
  assert.equal(realSpawns().length, 1);
});

// ── 5. routes-services：status 顶层 tts（含 lite）与 search 降级摘要 ────────
test('routes-services：/api/services/status 暴露 tts.lite 可用性与 search 健康摘要', async (t) => {
  const root = tempDir(t, 'b3b-svcstatus-');
  const handle = createServicesRouteHandler({
    getCfg: () => ({ snowluma: { webuiUrl: 'http://127.0.0.1:1' } }),
    getRoot: () => root,
    getStateDir: () => path.join(root, 'state'),
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: () => {},
    getTtsStatus: () => ({ ok: true, provider: 'breeze', checkedAt: 123, lite: { enabled: true, activeBackend: 'lite-sapi' } }),
    getSearchStatus: () => ({ lastProvider: 'bing', lastFallbackAt: 456, lastError: null, providers: {} }),
  });
  t.after(() => handle.dispose());
  const st = await callRoute(handle, 'GET', '/api/services/status');
  assert.equal(st.status, 200);
  assert.equal(st.body.tts.provider, 'breeze');
  assert.equal(st.body.tts.lite.activeBackend, 'lite-sapi');
  assert.equal(st.body.search.lastProvider, 'bing');
  assert.equal(st.body.search.lastFallbackAt, 456);
});

// ── 6. web-search：404 冷却 10 分钟 + 默认模型提示 + 冷却期直走 Bing ────────
test('web-search：ChatAnywhere 404 冷却 10m、提示换搜索模型；冷却期内不再撞同一端点', async (t) => {
  const root = tempDir(t, 'b3b-search404-');
  // 默认模型提示只在「配置面选了 chatanywhere 且未显式换模型」时触发：用临时 config.json 走真实解析路径
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ webSearch: { provider: 'chatanywhere' } }));
  clearSearchProviderHealth();
  clearSearchCache();
  t.after(() => { clearSearchProviderHealth(); clearSearchCache(); });
  let caCalls = 0;
  let bingCalls = 0;
  const options = {
    root,
    chatanywhereImpl: async () => {
      caCalls += 1;
      throw Object.assign(new Error('model not found'), { status: 404 });
    },
    bingImpl: async () => {
      bingCalls += 1;
      return [{ title: 'fixture', url: 'https://example.com/a', snippet: 's' }];
    },
  };
  const first = await webSearch('b3b 冷却查询一', options);
  assert.equal(first.provider, 'bing');
  assert.equal(first.fallbackFrom, 'chatanywhere');
  assert.match(first.note, /gpt-4o-search-preview/, '默认模型 404 必须给出可操作提示');
  assert.equal(caCalls, 1);
  const health = getSearchHealth();
  assert.equal(health.providers.chatanywhere.lastStatus, 404);
  assert.ok(health.providers.chatanywhere.cooldownRemainingMs > 9 * 60 * 1000, '404 冷却约 10 分钟');
  assert.ok(health.lastFallbackAt > 0);

  // 冷却期内换个查询词（避开结果缓存）：不得再调 ChatAnywhere，note 说明冷却
  const second = await webSearch('b3b 冷却查询二', options);
  assert.equal(second.provider, 'bing');
  assert.equal(second.fallbackFrom, 'chatanywhere');
  assert.match(second.note, /冷却中/);
  assert.equal(caCalls, 1, '冷却期内不得反复撞坏端点');
  assert.equal(bingCalls, 2);
});

// ── 7. web-search：429 遵循 Retry-After；NO_KEY 不计熔断 ───────────────────
test('web-search：429 遵循 Retry-After；parseRetryAfterMs 秒数/日期/非法值；NO_KEY 不计熔断', async (t) => {
  const root = tempDir(t, 'b3b-search429-');
  clearSearchProviderHealth();
  clearSearchCache();
  t.after(() => { clearSearchProviderHealth(); clearSearchCache(); });

  assert.equal(parseRetryAfterMs('30'), 30000);
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('not-a-date'), null);
  assert.equal(parseRetryAfterMs('999999'), 60 * 60 * 1000, '封顶 1 小时');
  const nowMs = Date.now();
  assert.equal(parseRetryAfterMs(new Date(nowMs + 45000).toUTCString(), nowMs) >= 44000, true, 'HTTP 日期形式');

  const options = {
    root,
    config: { provider: 'chatanywhere', maxResults: 5 },
    chatanywhereImpl: async () => {
      throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 120000 });
    },
    bingImpl: async () => [{ title: 'fixture', url: 'https://example.com/b', snippet: 's' }],
  };
  const out = await webSearch('b3b 限流查询', options);
  assert.equal(out.fallbackFrom, 'chatanywhere');
  const entry = getSearchHealth().providers.chatanywhere;
  assert.equal(entry.lastStatus, 429);
  assert.ok(entry.cooldownRemainingMs > 100000 && entry.cooldownRemainingMs <= 120000, '冷却时长遵循 Retry-After=120s');

  // NO_KEY 属配置问题：回退但不计熔断
  clearSearchProviderHealth();
  clearSearchCache();
  const noKey = await webSearch('b3b 无凭据查询', {
    ...options,
    chatanywhereImpl: async () => { throw Object.assign(new Error('missing key'), { code: 'NO_KEY' }); },
  });
  assert.match(noKey.note, /未配置 ChatAnywhere 搜索凭据/);
  assert.equal(getSearchHealth().providers.chatanywhere, undefined, 'NO_KEY 不得计入熔断');
});

// ── 8. outbox：not-ready 跳过留痕，绝不自动删行 ────────────────────────────
test('outbox：未就绪时 drainOnce 返回 not-ready 并记录跳过原因，pending 行原样保留', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const box = new Outbox({ db, deliver: async () => ({ ok: true }), isReady: () => false, logger: () => {} });
  const row = box.enqueue({ key: 'group:1', kind: 'text', payload: { text: '保留我' }, dedupeKey: 'b3b-not-ready' });
  assert.equal(await box.drainOnce(), 'not-ready');
  assert.equal(await box.drainOnce(), 'not-ready');
  const stats = box.stats();
  assert.equal(stats.notReadySkips, 2, '每次未就绪跳过都要计数');
  assert.ok(stats.lastNotReadyAt > 0);
  assert.equal(stats.pending, 1, '未就绪绝不自动删行');
  assert.ok(stats.oldestPendingAgeMs >= 0, 'oldestPendingAgeMs 保留');
  assert.equal(box.get(row.id).state, 'pending');
});

// ── 9. governance：Feishu adapter 按配置签名单例化 + 未接线说明 ─────────────
test('governance：Feishu 同配置复用单例；未启用标注「未接线」；配置变化才重建', async () => {
  let created = 0;
  let cfg = { channels: { feishu: { enabled: false } } };
  const handler = createGovernanceRouteHandler({
    getCfg: () => cfg,
    createFeishuAdapter: (feishuCfg) => {
      created += 1;
      return { status: () => ({ ok: true, id: 'feishu', enabled: feishuCfg.enabled === true }) };
    },
  });
  const first = await callRoute(handler, 'GET', '/api/governance/status');
  const second = await callRoute(handler, 'GET', '/api/governance/status');
  assert.equal(created, 1, '配置没变不得反复重建 adapter');
  assert.match(first.body.feishu.note, /未接线/);
  assert.match(second.body.feishu.note, /未接线/);

  cfg = { channels: { feishu: { enabled: true } } };
  const third = await callRoute(handler, 'GET', '/api/governance/status');
  assert.equal(created, 2, '配置变化才重建');
  assert.equal(third.body.feishu.enabled, true);
  assert.equal(third.body.feishu.note, undefined, '已启用不再标「未接线」');
});

// ── 10. bridge 夹具：qzone 总开关关闭标记 / outerWorld 熔断 / tts+search ────
test('bridge 夹具：qzone 关闭不发过期 nextAt；outerWorld 熔断 warn+attention；/api/status 带 tts.lite 与 search', async () => {
  const h = await bridgeHarness({ config: { consoleToken: TOKEN } });
  const server = h.startConsoleServer();
  try {
    await new Promise((resolve, reject) => {
      if (server.listening) { resolve(); return; }
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const get = async (p) => (await fetch(base + p, { headers: { 'x-console-token': TOKEN } })).json();
    const post = async (p, body) => (await fetch(base + p, {
      method: 'POST',
      headers: { 'x-console-token': TOKEN, 'content-type': 'application/json', origin: base },
      body: JSON.stringify(body),
    })).json();

    // qzone 总开关关闭：statusLine 明示、featureOn=false、nextAt 清零
    const off = await post('/api/features/control', { id: 'qzone', enabled: false });
    assert.equal(off.ok, true);
    const ctrl = await get('/api/features/control');
    const qz = ctrl.modules.find((m) => m.id === 'qzone');
    assert.equal(qz.enabled, false);
    assert.match(qz.statusLine, /总开关已关闭/);
    const content = h.buildLiveSnapshot().content;
    assert.equal(content.qzone.featureOn, false);
    assert.equal(content.qzone.nextAt, 0, '关闭时不得发过期排期');
    assert.ok(content.search.health && typeof content.search.health.providers === 'object', 'search 健康摘要进 live 快照');

    // outerWorld 熔断夹具：连败 3 次 → warn + attention + circuit 暴露
    fs.writeFileSync(path.join(h.temp, 'state', 'outer-world.json'), JSON.stringify({
      circuit: { fails: 3, openedAt: Date.now(), lastError: 'fixture 断网' },
    }));
    const ctrl2 = await get('/api/features/control');
    const ow = ctrl2.modules.find((m) => m.id === 'outerWorld');
    assert.equal(ow.statusTone, 'warn');
    assert.equal(ow.attention, true);
    assert.equal(ow.circuit.fails, 3);
    assert.match(ow.statusLine, /熔断已打开/);

    // /api/status 操作者视图：tts（含 lite 探测）与 search 健康
    const status = await get('/api/status');
    assert.ok(status.tts && typeof status.tts === 'object');
    assert.ok(status.tts.lite === null || typeof status.tts.lite.enabled === 'boolean');
    if (process.platform === 'win32' && status.tts.lite) {
      assert.equal(status.tts.lite.activeBackend, 'lite-sapi', 'win32 默认 lite-sapi 可用');
    }
    assert.ok(status.search && typeof status.search.providers === 'object');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});