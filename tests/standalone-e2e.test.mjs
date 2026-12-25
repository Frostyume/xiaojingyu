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
  '与我对话', '今日概览', '任务中心', '我的日程', '记忆管理',
  '邮件中心', '应用中心', '社交陪伴', '实时状态', '运行中心', '系统设置',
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

// 一体化服务状态夹具：与 routes-services.js 的 GET /api/services/status 输出同形。
function makeServicesStatus() {
  return {
    ok: true,
    bridge: { engine: 'standalone', pid: PID, port: 0, uptimeSec: 40, storageReady: true },
    ui: { appearanceMode: 'standard' },
    snowluma: {
      connected: false, configured: false, launcherExists: false, managed: false,
      managedPid: null, wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000',
    },
    dsh: {
      ready: true,
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      catalogSource: 'dsh',
      catalogGroups: [{
        id: 'deepseek-account',
        name: 'DeepSeek 账号',
        models: [
          {
            id: 'deepseek-flash',
            name: 'DeepSeek Flash',
            reasoning: {
              defaultEffort: 'low',
              efforts: [
                { id: 'off', name: '关闭', description: '不启用深度思考，响应更快' },
                { id: 'low', name: '低', description: '轻量思考，适合日常对话' },
                { id: 'medium', name: '中', description: '均衡速度与思考深度' },
                { id: 'high', name: '高', description: '更深入的推理与检查' },
                { id: 'max', name: '最高', description: '最大化思考深度与推理预算' },
              ],
            },
          },
          {
            id: 'deepseek-v4-pro',
            name: 'DeepSeek V4 Pro',
            reasoning: {
              defaultEffort: 'high',
              efforts: [
                { id: 'low', name: '低', description: '轻量思考，适合日常对话' },
                { id: 'high', name: '高', description: '更深入的推理与检查' },
              ],
            },
          },
        ],
      }],
    },
    llm: {
      ready: true,
      active: { source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
      dshDefault: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
      providers: [{
        id: 'openai',
        kind: 'openai-compat',
        local: false,
        configured: true,
        baseUrl: 'https://api.openai.example/v1',
        defaultModel: 'gpt-4o-mini',
        models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1'],
        keySource: 'vault',
      }],
    },
  };
}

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
async function startFixture(t, { reply = DEFAULT_REPLY, taskAccess = false } = {}) {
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
  const cfg = {};
  const services = makeServicesStatus();
  const embedServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Mock SnowLuma</title></head><body><p>Mock SnowLuma Console</p></body></html>');
  });
  await new Promise((resolve, reject) => {
    embedServer.once('error', reject);
    embedServer.listen(0, '127.0.0.1', resolve);
  });
  const embedPort = embedServer.address().port;
  const embedUrl = 'http://127.0.0.1:' + embedPort + '/';
  t.after(() => new Promise((resolve) => {
    embedServer.closeAllConnections?.();
    embedServer.close(() => resolve());
  }));
  const embedMock = { url: embedUrl, error: null };
  const taskRpc = { inFlight: 0, maxInFlight: 0, events: [] };
  const apiCalls = [];
  const mailPresets = [
    { id: 'qq', label: 'QQ 邮箱', host: 'imap.qq.com', port: 993, sendId: 'qq', hint: '在 QQ 邮箱开启 IMAP 并填入 16 位授权码。' },
    { id: '163', label: '网易 163', host: 'imap.163.com', port: 993, sendId: '163', hint: '在网易 163 邮箱开启 IMAP 并填入授权密码。' },
    { id: '126', label: '网易 126', host: 'imap.126.com', port: 993, sendId: '126', hint: '在网易 126 邮箱开启 IMAP 并填入授权密码。' },
    { id: 'gmail', label: 'Gmail', host: 'imap.gmail.com', port: 993, sendId: 'gmail', hint: '使用 Google 应用专用密码。' },
    { id: 'outlook', label: 'Outlook', host: 'outlook.office365.com', port: 993, sendId: 'outlook', hint: '使用 Outlook 应用密码。' },
    { id: 'custom', label: '自定义 IMAP', host: '', port: 993, sendId: 'custom', hint: '填写 IMAP 主机和端口（通常为 993）。' },
  ];
  const mailMock = { accounts: [], drafts: [], nextDraft: 1 };
  const featureDefs = [
    { id: 'lifeButler', label: '生活管家总闸', enabled: false },
    { id: 'mailDigest', label: '每日邮箱巡检', enabled: false },
    { id: 'githubDiscover', label: 'GitHub 兴趣发现', enabled: false },
    { id: 'paper', label: '论文推送', enabled: false },
    { id: 'github', label: 'GitHub 监控', enabled: false },
    { id: 'calendar', label: '日历晨报', enabled: false },
    { id: 'rss', label: 'RSS 摘要', enabled: false },
    { id: 'weekly', label: '每周回顾', enabled: false },
    { id: 'digest', label: '生活日报', enabled: false },
    { id: 'sleepConsolidation', label: '夜间梦境整理', enabled: false },
  ];
  const lifePanelMock = {
    paper: { topics: ['cs.AI'], keywords: ['agent'], source: 'openalex', frequency: 'daily', time: '09:00', count: 5, windowDays: 7 },
    github: { repos: ['example/demo'], frequency: 'daily', time: '09:00', metrics: { stars: true, forks: true, issues: true, pulls: true, releases: true } },
    calendarMorning: { time: '07:30', lookaheadDays: 1, weekdaysOnly: false, showConflicts: true, tomorrowPreview: true },
    rssDigest: { feeds: [{ name: '测试源', url: 'https://example.com/feed.xml' }], frequency: 'daily', time: '08:00', count: 8, perFeedLimit: 3, showSummary: true },
    weeklyReview: { weekday: 7, time: '20:00', sections: { paper: true, github: true, reminders: true, digest: true } },
    digest: { morning: '08:00', evening: '22:30', sections: { calendar: true, reminders: true, paper: true, github: true } },
    tokenGovernor: { enabled: true, deterministicControlFirst: true, skipIdleReflection: true, idleCooldownMinutes: 30 },
    curiosityLoop: { enabled: true, maxAsksPerDay: 3, minGapMinutes: 60, followUpHours: 18, maxFollowUps: 3, respectQuietHours: true },
    sleepConsolidation: { enabled: true, hour: 4, idleMs: 0, maxEpisodes: 40, maxLlmCalls: 0, maxLlmCallsPerRun: 2, remCrossDomainEnabled: true, autoProposeCleanup: true },
    status: {},
  };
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
      ...(taskAccess ? {
        workspacePublic: '02' + 'a'.repeat(64),
        workspaceTasks: true,
        delegations: { enabled: true, active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 },
      } : {}),
    }));
  };

  const app = createStandaloneAppHandler({
    root,
    getPort: () => port,
    getCfg: () => cfg,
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
    // 开启 taskAccess 的会话里，tasks RPC 由夹具直接应答（模拟桥接延迟），
    // 用来记录自动连接请求的并发度与顺序；其余 RPC 仍走真实 standalone host。
    if (taskAccess && url.pathname === '/api/standalone/rpc' && req.method === 'POST') {
      let rpcBody;
      try { rpcBody = await readBody(3.5 * 1024 * 1024); } catch {
        sendJson({ ok: false, error: { code: 'bad-request', message: 'bad-request', details: {} } }, 400);
        return;
      }
      if (rpcBody?.endpoint === 'tasks') {
        const request = rpcBody.payload?.request && typeof rpcBody.payload.request === 'object' ? rpcBody.payload.request : {};
        const op = typeof request.op === 'string' ? request.op : '';
        const entry = { op, view: String(rpcBody.payload?.view || ''), start: Date.now(), end: 0 };
        taskRpc.events.push(entry);
        taskRpc.inFlight += 1;
        taskRpc.maxInFlight = Math.max(taskRpc.maxInFlight, taskRpc.inFlight);
        await sleep(220);
        entry.end = Date.now();
        taskRpc.inFlight -= 1;
        const now = Date.now();
        if (['memoryConnect', 'preferenceConnect', 'readingConnect'].includes(op)) {
          sendJson({ ok: true, value: { state: 'pending', code: 'abc123def456', until: now + 15 * 60 * 1000, remainingMs: 120000 } });
        } else {
          sendJson({ ok: true, value: { state: 'closed' } });
        }
        return;
      }
      if (await app.handle({ req, res, url, headers, readBody: async () => rpcBody, sendJson })) return;
      sendJson({ ok: false, error: 'not found' }, 404);
      return;
    }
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
      if (url.pathname === '/api/services/status' && req.method === 'GET') {
        sendJson(services);
        return;
      }
      if (url.pathname === '/api/services/llm/select' && req.method === 'POST') {
        const source = body?.source;
        const provider = typeof body?.provider === 'string' ? body.provider.trim() : '';
        const model = typeof body?.model === 'string' ? body.model.trim() : '';
        if ((source !== 'dsh' && source !== 'provider') || !provider || !model) {
          sendJson({ ok: false, error: 'source / provider / model 参数无效' }, 400);
          return;
        }
        const active = {
          source, provider, model,
          ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}),
        };
        services.llm.active = active;
        sendJson({ ok: true, active, note: '默认模型已切换并即时生效' });
        return;
      }
      if (url.pathname === '/api/services/snowluma/config' && req.method === 'POST') {
        if (typeof body?.autoStart !== 'boolean') {
          sendJson({ ok: false, error: 'autoStart 必须是布尔值' }, 400);
          return;
        }
        services.snowluma.autoStart = body.autoStart;
        sendJson({ ok: true, snowluma: services.snowluma, note: 'SnowLuma 配置已保存' });
        return;
      }
      if (url.pathname === '/api/services/snowluma/embed' && req.method === 'POST') {
        if (embedMock.error) {
          sendJson({ ok: false, error: embedMock.error }, 502);
          return;
        }
        sendJson({ ok: true, embedUrl: embedMock.url, webuiTokenRemembered: services.snowluma.webuiTokenRemembered === true });
        return;
      }
      if (url.pathname === '/api/services/snowluma/webui-token/clear' && req.method === 'POST') {
        services.snowluma.webuiTokenRemembered = false;
        sendJson({ ok: true, cleared: true, webuiTokenRemembered: false });
        return;
      }
      if (url.pathname === '/api/services/ui/appearance' && req.method === 'POST') {
        const mode = typeof body?.mode === 'string' ? body.mode.trim() : '';
        if (mode !== 'standard' && mode !== 'minimal') {
          sendJson({ ok: false, error: 'mode 必须是 standard 或 minimal' }, 400);
          return;
        }
        cfg.ui = { ...(cfg.ui && typeof cfg.ui === 'object' && !Array.isArray(cfg.ui) ? cfg.ui : {}), appearanceMode: mode };
        services.ui = { ...(services.ui || {}), appearanceMode: mode };
        sendJson({
          ok: true,
          ui: { appearanceMode: mode },
          note: mode === 'standard' ? '已切换为标准模式（DeepSeek 深海星图）' : '已切换为简约模式',
        });
        return;
      }
      if (url.pathname === '/api/services/mail/status' && req.method === 'GET') {
        sendJson({ ok: true, presets: mailPresets, accounts: mailMock.accounts, drafts: mailMock.drafts });
        return;
      }
      if (url.pathname === '/api/services/mail/save' && req.method === 'POST') {
        const alias = String(body?.alias || 'personal').trim();
        const provider = String(body?.provider || 'qq').trim();
        const host = String(body?.host || 'imap.qq.com').trim();
        const portNum = Number(body?.port || 993);
        const address = String(body?.address || '').trim();
        const authCode = String(body?.authCode || '').trim();
        if (!address || !authCode) { sendJson({ ok: false, error: '请填写邮箱地址和授权码' }, 400); return; }
        const now = Date.now();
        const existingIdx = mailMock.accounts.findIndex((item) => item.alias === alias);
        const account = { alias, provider, host, port: portNum, address, createdAt: now, updatedAt: now };
        if (existingIdx >= 0) mailMock.accounts[existingIdx] = account;
        else mailMock.accounts.push(account);
        sendJson({ ok: true, account, accounts: mailMock.accounts, exists: existingIdx >= 0, note: '邮箱已绑定并验证通过' });
        return;
      }
      if (url.pathname === '/api/services/mail/delete' && req.method === 'POST') {
        const alias = String(body?.alias || '').trim();
        const before = mailMock.accounts.length;
        mailMock.accounts = mailMock.accounts.filter((item) => item.alias !== alias);
        sendJson({ ok: true, deleted: mailMock.accounts.length < before, accounts: mailMock.accounts });
        return;
      }
      if (url.pathname === '/api/services/mail/unread' && req.method === 'POST') {
        const alias = String(body?.alias || '').trim();
        const exists = mailMock.accounts.some((item) => item.alias === alias);
        if (!exists) { sendJson({ ok: false, error: '账户不存在' }, 502); return; }
        const now = Date.now();
        sendJson({
          ok: true, alias, exists: true, totalUnread: 2, more: false,
          items: [
            { uid: '101', subject: '请今天确认周报截止时间', from: 'boss@example.com', replyTo: 'boss@example.com', at: now - 30 * 60 * 1000 },
            { uid: '102', subject: '账户通知测试', from: 'notice@example.com', replyTo: 'other@example.net', at: now - 60 * 60 * 1000 },
          ],
        });
        return;
      }
      if (url.pathname === '/api/services/mail/drafts/save' && req.method === 'POST') {
        const now = Date.now();
        const draft = {
          id: 'draft-' + (mailMock.nextDraft++),
          alias: String(body?.alias || ''),
          to: String(body?.to || ''),
          subject: String(body?.subject || ''),
          body: String(body?.body || ''),
          createdAt: now, updatedAt: now,
        };
        mailMock.drafts.unshift(draft);
        sendJson({ ok: true, draft, drafts: mailMock.drafts, note: '草稿已保存在本机，不会发送。' });
        return;
      }
      if (url.pathname === '/api/services/mail/drafts/delete' && req.method === 'POST') {
        const id = String(body?.id || '');
        const before = mailMock.drafts.length;
        mailMock.drafts = mailMock.drafts.filter((item) => item.id !== id);
        sendJson({ ok: true, deleted: mailMock.drafts.length < before, drafts: mailMock.drafts });
        return;
      }
      if (url.pathname === '/api/features/control' && req.method === 'GET') {
        const masterOn = featureDefs[0].enabled;
        const modules = featureDefs.map((def) => ({
          id: def.id, label: def.label, enabled: def.enabled,
          state: !def.enabled ? 'off' : (def.id !== 'lifeButler' && !masterOn ? 'blocked' : 'on'),
          statusLine: def.enabled ? '已开启' : '已关闭',
        }));
        sendJson({ ok: true, modules, total: modules.length, enabled: modules.filter((m) => m.enabled).length });
        return;
      }
      if (url.pathname === '/api/features/control' && req.method === 'POST') {
        const id = String(body?.id || '');
        const target = featureDefs.find((def) => def.id === id);
        if (!target) { sendJson({ ok: false, error: '未知功能：' + id }, 400); return; }
        target.enabled = body?.enabled === true;
        sendJson({ ok: true, id: target.id, enabled: target.enabled });
        return;
      }
      if (url.pathname === '/api/features/life-panel' && req.method === 'GET') {
        sendJson({ ok: true, ...lifePanelMock });
        return;
      }
      if (url.pathname === '/api/features/life-panel' && req.method === 'POST') {
        if (body?.action === 'preview') {
          sendJson({ ok: true, count: 1, items: [{ title: '示例预览条目', summary: '离线测试预览内容', url: 'https://example.com/item' }] });
          return;
        }
        sendJson({ ok: true, requiresRestart: [] });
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
  return { root, stateDir, token, port, server, embedPort, embedUrl, embedMock, app, mock, gov, cfg, services, taskRpc, apiCalls, portraitsPath };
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

async function openStandalone(t, { reply = DEFAULT_REPLY, taskAccess = false } = {}) {
  const browser = await launchChromium(t);
  if (!browser) return null;
  t.after(() => browser.close());
  const fixture = await startFixture(t, { reply, taskAccess });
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
      return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' &&
        (Number(parsed.port) === fixture.port || Number(parsed.port) === fixture.embedPort);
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

test('7. 独立工作台「与我对话」：DSH 同款 .wh-model-trigger 与双层 .wh-model-menu 可钻取、返回并切换思考强度', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);
  await openSection(page, '与我对话');
  await page.locator('.wh-desktop').waitFor({ state: 'visible' });

  const trigger = page.locator('.wh-desktop .wh-model-picker .wh-model-trigger');
  await trigger.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-desktop .wh-model-trigger');
    return !!el && el.getAttribute('aria-haspopup') === 'menu';
  });
  assert.equal(await page.locator('.wh-desktop .wh-model-trigger').count(), 1, '对话区应只有一个模型触发按钮');
  assert.equal(await trigger.evaluate((el) => el.tagName), 'BUTTON');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await trigger.getAttribute('aria-label'), '模型与联网');
  assert.equal((await trigger.locator('.wh-model-trigger-model').innerText()).trim(), 'DeepSeek Flash');
  assert.ok((await trigger.locator('.wh-model-trigger-effort').innerText()).includes('低'), '触发器应显示当前思考强度');
  assert.equal(fixture.apiCalls.some((call) => call.method === 'GET' && call.path === '/api/services/status'), true, '应通过控制台通道读取 /api/services/status');

  // 展开根面板：模型 / 思考强度 / 本轮联网 / 管理入口。
  await trigger.click();
  const menu = page.locator('.wh-desktop .wh-model-menu');
  await menu.waitFor({ state: 'visible' });
  assert.equal(await menu.getAttribute('role'), 'menu');
  assert.equal(await menu.getAttribute('aria-label'), '模型与思考强度');
  assert.equal(await menu.getAttribute('data-pane'), 'root');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.wh-desktop .wh-model-picker-open').count(), 1);
  const cells = menu.locator('.wh-model-cell');
  assert.equal(await cells.count(), 3, '根面板应有 3 行：模型 / 思考强度 / 本轮联网');
  const modelCell = (await cells.nth(0).innerText()).replace(/\s+/g, ' ');
  assert.ok(modelCell.includes('模型') && modelCell.includes('DeepSeek Flash'), '模型行: ' + modelCell);
  const effortCell = (await cells.nth(1).innerText()).replace(/\s+/g, ' ');
  assert.ok(effortCell.includes('思考强度') && effortCell.includes('低'), '思考强度行: ' + effortCell);
  assert.equal(await cells.nth(2).getAttribute('role'), 'switch');
  assert.equal(await cells.nth(2).getAttribute('aria-checked'), 'true', '本轮联网默认应为开启');
  assert.ok((await cells.nth(2).innerText()).includes('本轮联网'));
  await cells.nth(2).click();
  assert.equal(await cells.nth(2).getAttribute('aria-checked'), 'false', '点击后应切换为关闭');
  await cells.nth(2).click();
  assert.equal(await cells.nth(2).getAttribute('aria-checked'), 'true', '再次点击应恢复开启');
  assert.ok((await menu.locator('.wh-model-manage').innerText()).includes('管理模型服务'));

  // 钻取「模型」面板：分组、唯一选中项与搜索过滤；返回根面板。
  await cells.nth(0).click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop .wh-model-menu')?.dataset.pane === 'model');
  assert.equal(await menu.getAttribute('role'), 'group');
  const modelBack = menu.locator('.wh-model-back');
  await modelBack.waitFor({ state: 'visible' });
  assert.ok((await modelBack.innerText()).includes('选择模型'));
  const groupLabels = await menu.locator('.wh-model-group .wh-model-group-label').evaluateAll(
    (nodes) => nodes.map((node) => (node.textContent || '').replace(/\s+/g, ' ').trim()),
  );
  assert.equal(groupLabels.length, 2, '模型列表应包含 DSH 托管与自定义服务商两组');
  assert.ok(groupLabels[0].includes('DeepSeek 账号') && groupLabels[0].includes('DSH 托管'), groupLabels[0]);
  assert.ok(groupLabels[1].includes('OpenAI 兼容'), groupLabels[1]);
  const options = menu.locator('.wh-model-option');
  assert.equal(await options.count(), 5, 'DSH 2 个模型 + OpenAI 3 个模型');
  const selected = menu.locator('.wh-model-option.wh-selected');
  assert.equal(await selected.count(), 1, '当前默认模型应唯一选中');
  assert.equal(await selected.getAttribute('aria-checked'), 'true');
  assert.ok((await selected.innerText()).includes('DeepSeek Flash'));
  const search = menu.locator('.wh-model-search input');
  await search.waitFor({ state: 'visible' });
  await search.fill('pro');
  await page.waitForFunction(() => document.querySelectorAll('.wh-desktop .wh-model-menu .wh-model-option').length === 1);
  assert.ok((await menu.locator('.wh-model-option').first().innerText()).includes('DeepSeek V4 Pro'));
  await search.fill('');
  await page.waitForFunction(() => document.querySelectorAll('.wh-desktop .wh-model-menu .wh-model-option').length === 5);
  await modelBack.click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop .wh-model-menu')?.dataset.pane === 'root');
  assert.equal(await menu.locator('.wh-model-cell').count(), 3, '返回后回到根面板');

  // 钻取「思考强度」面板：五档可选，当前档为「低」；返回根面板。
  await menu.locator('.wh-model-cell').nth(1).click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop .wh-model-menu')?.dataset.pane === 'effort');
  const effortOptions = menu.locator('.wh-model-option.wh-model-effort-option');
  assert.equal(await effortOptions.count(), 5, '应展示目录中的 5 档思考强度');
  const effortNames = await effortOptions.evaluateAll(
    (nodes) => nodes.map((node) => (node.querySelector('.wh-model-option-name')?.textContent || '').trim()),
  );
  assert.deepEqual(effortNames, ['关闭', '低', '中', '高', '最高']);
  const checkedEffort = menu.locator('.wh-model-effort-option[aria-checked="true"]');
  assert.equal(await checkedEffort.count(), 1);
  assert.ok((await checkedEffort.innerText()).includes('低'));
  const effortBack = menu.locator('.wh-model-back');
  assert.ok((await effortBack.innerText()).includes('思考强度'));
  await effortBack.click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop .wh-model-menu')?.dataset.pane === 'root');

  // 选择「高」：发 POST /api/services/llm/select，菜单收起且触发器同步更新。
  await menu.locator('.wh-model-cell').nth(1).click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop .wh-model-menu')?.dataset.pane === 'effort');
  await menu.locator('.wh-model-option.wh-model-effort-option').nth(3).click();
  const selectCall = await waitFor(
    () => fixture.apiCalls.find((call) => call.method === 'POST' && call.path === '/api/services/llm/select'),
    { message: '模型切换 POST 未到达测试服务' },
  );
  assert.deepEqual(selectCall.body, { source: 'dsh', provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' });
  await page.locator('.wh-desktop .wh-model-menu').waitFor({ state: 'detached' });
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-desktop .wh-model-trigger');
    return !!el && el.getAttribute('aria-expanded') === 'false' &&
      (el.querySelector('.wh-model-trigger-effort')?.textContent || '').includes('高');
  });
  assert.equal(fixture.services.llm.active.reasoningEffort, 'high');

  // 再次展开回到根面板，思考强度已显示「高」；Escape 关闭菜单。
  await trigger.click();
  await menu.waitFor({ state: 'visible' });
  assert.equal(await menu.getAttribute('data-pane'), 'root');
  assert.ok((await menu.locator('.wh-model-cell').nth(1).innerText()).includes('高'));
  await page.keyboard.press('Escape');
  await page.locator('.wh-desktop .wh-model-menu').waitFor({ state: 'detached' });
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');

  // 零存储泄漏与零报错。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
  }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' }, 'localStorage/sessionStorage/document.cookie 必须全空');
  assertClean(handle, '模型菜单');
});

test('8. 「系统设置」与「运行中心 → 总览」：DSH 同款模型服务管理卡片（.wh-models-* / .wh-model-card）', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  // 系统设置：完整面板（.wh-panel.wh-models-panel）。
  await openSection(page, '系统设置');
  const sysPanel = page.locator('.wh-personal-stage .wh-models-panel:not(.wh-models-compact)');
  await sysPanel.waitFor({ state: 'visible' });
  assert.equal(await sysPanel.getAttribute('aria-label'), '模型服务与默认模型');
  assert.equal((await sysPanel.locator('.wh-models-title').innerText()).trim(), '模型服务与默认模型');
  assert.ok((await sysPanel.locator('.wh-models-intro').innerText()).includes('密钥只保存在本机，不会回显'));
  await page.waitForFunction(() => document.querySelectorAll('.wh-personal-stage .wh-models-panel:not(.wh-models-compact) .wh-models-cards .wh-model-card').length === 2);
  const sysCards = sysPanel.locator('.wh-models-cards .wh-model-card');
  assert.equal(await sysCards.count(), 2, '应渲染 DSH 托管卡片与 1 个自定义服务商卡片');
  const summaryText = (await sysPanel.locator('.wh-models-summary').innerText()).replace(/\s+/g, ' ');
  assert.ok(summaryText.includes('当前默认模型'), summaryText);
  assert.ok(summaryText.includes('DSH 托管 · DeepSeek Flash'), summaryText);
  assert.ok(summaryText.includes('思考强度 低'), summaryText);
  assert.equal(await sysPanel.locator('.wh-models-summary .wh-models-secondary').isEnabled(), true, 'DSH 就绪时恢复跟随按钮可用');

  const dshCard = sysPanel.locator('.wh-model-card.wh-model-card-dsh');
  assert.equal(await dshCard.count(), 1);
  const dshText = (await dshCard.innerText()).replace(/\s+/g, ' ');
  assert.ok(dshText.includes('DSH 托管') && dshText.includes('已就绪'), dshText);
  assert.ok(dshText.includes('deepseek-account / DeepSeek Flash · 思考强度 低'), dshText);
  assert.equal(await dshCard.locator('.wh-models-dot-on').count(), 1);
  assert.equal(await dshCard.getByRole('button', { name: '设为默认' }).isEnabled(), true);

  const providerCard = sysCards.nth(1);
  const providerText = (await providerCard.innerText()).replace(/\s+/g, ' ');
  assert.equal((await providerCard.locator('.wh-models-card-name').innerText()).trim(), 'OpenAI 兼容');
  assert.equal((await providerCard.locator('.wh-models-state').innerText()).trim(), '已配置');
  assert.equal((await providerCard.locator('.wh-models-keyhint').innerText()).trim(), '密钥库 0600');
  assert.ok(providerText.includes('默认模型 gpt-4o-mini'), providerText);
  assert.ok(providerText.includes('可选模型 3 个'), providerText);
  assert.equal(await providerCard.locator('.wh-models-dot-on').count(), 1);

  // 编辑卡片展开 .wh-models-editor：API Key 默认 password 且不回显明文；取消后收起。
  await providerCard.getByRole('button', { name: '编辑' }).click();
  const editor = providerCard.locator('.wh-models-editor');
  await editor.waitFor({ state: 'visible' });
  assert.equal(await providerCard.evaluate((el) => el.classList.contains('wh-model-card-open')), true);
  assert.equal(await editor.locator('input[aria-label="API Key"]').getAttribute('type'), 'password');
  assert.equal(await editor.locator('input[aria-label="API Key"]').inputValue(), '');
  assert.ok((await editor.locator('.wh-models-field-label').first().innerText()).includes('提供方 ID'));
  await editor.getByRole('button', { name: '取消' }).click();
  await page.waitForFunction(() => !document.querySelector('.wh-personal-stage .wh-models-editor'));

  // 添加 / 配置模型服务入口存在，展开后为同款卡片 + 三个预设标签。
  const addBtn = sysPanel.locator('.wh-models-addbtn');
  assert.equal(await addBtn.isVisible(), true);
  await addBtn.click();
  const addCard = sysPanel.locator('.wh-model-card.wh-models-add');
  await addCard.waitFor({ state: 'visible' });
  const presetLabels = await addCard.locator('.wh-models-preset').evaluateAll(
    (nodes) => nodes.map((node) => (node.textContent || '').trim()),
  );
  assert.deepEqual(presetLabels, ['DeepSeek 官方', 'OpenAI 兼容 / 中转', '本地 Ollama']);
  await addCard.getByRole('button', { name: '取消' }).click();
  await page.waitForFunction(() => !document.querySelector('.wh-models-add'));
  assert.equal(await sysPanel.locator('.wh-models-addbtn').isVisible(), true);

  // 运行中心 → 总览：紧凑复用同一套模型服务卡片。
  const chips = await openCenter(page);
  assert.equal(await chips.count(), 13, '运行中心仍应保留 13 个视图');
  await waitCenterStatus(page, CENTER_VIEWS[0]);
  const overviewPanel = page.locator('.wh-center-body .wh-models-panel.wh-models-compact');
  await overviewPanel.waitFor({ state: 'visible' });
  assert.equal(await overviewPanel.getAttribute('aria-label'), '模型服务与默认模型');
  assert.equal(await page.locator('.wh-center-body .wh-panel', { hasText: '一体化服务与网关' }).count(), 1, '总览应包含一体化服务与网关面板');
  await page.waitForFunction(() => document.querySelectorAll('.wh-center-body .wh-models-panel.wh-models-compact .wh-models-cards .wh-model-card').length === 2);
  assert.equal(await overviewPanel.locator('.wh-model-card.wh-model-card-dsh').count(), 1, '总览应渲染 DSH 托管卡片');
  assert.ok((await overviewPanel.locator('.wh-model-card.wh-model-card-dsh').innerText()).includes('DSH 托管'));
  assert.ok((await overviewPanel.innerText()).includes('OpenAI 兼容'));
  assert.equal((await overviewPanel.locator('.wh-models-title').innerText()).trim(), '模型服务与默认模型');
  assert.ok((await page.locator('.wh-center-body .wh-panel', { hasText: '一体化服务与网关' }).innerText()).includes('对话模型'));

  // 全程零报错、零外部请求、零存储 / Cookie。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
  }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' }, 'localStorage/sessionStorage/document.cookie 必须全空');
  assertClean(handle, '模型服务卡片');
});

test('9. 独立桌面端「记忆管理」串行自动连接：memoryConnect → preferenceConnect → readingConnect 严格串行（maxInFlight<=1）且不出现「连接正忙」', async (t) => {
  const handle = await openStandalone(t, { taskAccess: true });
  if (!handle) return;
  const { page, fixture, rpcRequests } = handle;
  await unlockAndWait(page, fixture.token);

  await openSection(page, '记忆管理');
  await page.locator('.wh-memory').waitFor({ state: 'visible' });

  const autoOps = () => fixture.taskRpc.events.filter((event) => ['memoryConnect', 'preferenceConnect', 'readingConnect'].includes(event.op));
  await waitFor(() => autoOps().length >= 3, { timeout: 12000, message: '记忆管理三项自动连接未全部发起' });
  await page.waitForFunction(() => {
    const text = document.body.innerText || '';
    return text.includes('授权记忆 abc123def456') &&
      text.includes('授权偏好 abc123def456') &&
      text.includes('授权阅读清单 abc123def456');
  }, null, { timeout: 12000 });

  // 1) 三项子资源严格按 memory → preference → reading 顺序发起，且请求区间首尾相接不重叠。
  const ops = autoOps();
  assert.deepEqual(ops.map((event) => event.op), ['memoryConnect', 'preferenceConnect', 'readingConnect'], '自动连接必须严格按 记忆 → 偏好 → 阅读清单 顺序发起');
  assert.equal(fixture.taskRpc.maxInFlight, 1, '自动连接请求并发度必须 <= 1（不得并发重叠）');
  for (let i = 1; i < ops.length; i++) {
    assert.ok(ops[i - 1].end > 0 && ops[i].start >= ops[i - 1].end, '第 ' + (i + 1) + ' 项必须在第 ' + i + ' 项结束后才发起');
  }
  const rpcOps = rpcRequests.filter((entry) => entry.endpoint === 'tasks').map((entry) => entry.payload?.request?.op);
  assert.deepEqual(rpcOps, ['memoryConnect', 'preferenceConnect', 'readingConnect'], '浏览器侧 RPC 发起顺序也必须串行一致');

  // 2) 三个资源都以 pending 状态呈现，整页不得出现「连接正忙」。
  const memoryText = (await page.locator('.wh-memory').innerText()).replace(/\s+/g, ' ');
  assert.ok(memoryText.includes('授权记忆 abc123def456'), memoryText.slice(0, 200));
  assert.ok(memoryText.includes('两分钟内把整行发到 QQ 主人私聊'), memoryText.slice(0, 200));
  const preferenceText = (await page.locator('.wh-preference').innerText()).replace(/\s+/g, ' ');
  assert.ok(preferenceText.includes('授权偏好 abc123def456'), preferenceText.slice(0, 200));
  const readingText = (await page.locator('.wh-reading').innerText()).replace(/\s+/g, ' ');
  assert.ok(readingText.includes('授权阅读清单 abc123def456'), readingText.slice(0, 200));
  const bodyText = await page.locator('body').innerText();
  assert.equal(bodyText.includes('连接正忙'), false, '串行自动连接不得出现「连接正忙」');

  // 3) 已启动的 key 不重试：等待一段时间后任务 RPC 仍只有这 3 条，无成环重试。
  await sleep(600);
  assert.equal(autoOps().length, 3, '已启动的自动连接项不得重试');
  assert.equal(fixture.taskRpc.events.length, 3, '不应出现额外的 tasks 请求');
  assert.equal(fixture.taskRpc.maxInFlight, 1);

  // 4) 零存储 / Cookie 泄漏与零报错。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
  }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' }, 'localStorage/sessionStorage/document.cookie 必须全空');
  assertClean(handle, '记忆管理串行自动连接');
});

test('10. 任务中心「+ 新建委托」表单与「运行中心 → 总览」SnowLuma 自启复选框（v232 P1）', async (t) => {
  const handle = await openStandalone(t, { taskAccess: true });
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  // 任务中心：+ 新建委托按钮可展开表单（内容 / 时间 / 三快捷时间 / 创建 / 取消）。
  await openSection(page, '任务中心');
  const toggle = page.locator('.wh-task-create-toggle');
  await toggle.waitFor({ state: 'visible' });
  assert.equal((await toggle.innerText()).trim(), '+ 新建委托');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.wh-task-create-form').count(), 0);
  await toggle.click();
  const form = page.locator('.wh-task-create-form');
  await form.waitFor({ state: 'visible' });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal((await toggle.innerText()).trim(), '收起新建委托');
  const goalInput = form.locator('input[aria-label="委托内容"]');
  const timeInput = form.locator('input[aria-label="提醒时间"]');
  assert.equal(await goalInput.isVisible(), true);
  assert.equal(await timeInput.isVisible(), true);
  assert.equal(await timeInput.inputValue(), '明天 09:00');
  assert.equal(await goalInput.getAttribute('maxlength'), '200');
  const shortcuts = form.locator('.wh-task-create-times button');
  assert.deepEqual(
    await shortcuts.evaluateAll((nodes) => nodes.map((node) => (node.textContent || '').trim())),
    ['30分钟后', '今天 18:00', '明天 09:00'],
  );
  await shortcuts.nth(0).click();
  assert.equal(await timeInput.inputValue(), '30分钟后');
  await shortcuts.nth(2).click();
  assert.equal(await timeInput.inputValue(), '明天 09:00');
  await goalInput.fill('撰写离线验收报告');
  assert.equal((await form.locator('button[type="submit"]').innerText()).trim(), '创建委托');
  await form.getByRole('button', { name: '取消' }).click();
  await page.waitForFunction(() => !document.querySelector('.wh-task-create-form'));
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal((await toggle.innerText()).trim(), '+ 新建委托');

  // 运行中心 → 总览：SnowLuma 自启复选框存在，勾选会 POST /api/services/snowluma/config 并持久化复选框状态。
  const chips = await openCenter(page);
  assert.equal(await chips.count(), 13, '运行中心仍应保留 13 个视图');
  await waitCenterStatus(page, CENTER_VIEWS[0]);
  const autoLabel = page.locator('.wh-center-body .wh-snowluma-auto');
  await autoLabel.waitFor({ state: 'visible' });
  assert.ok((await autoLabel.innerText()).includes('启动桌面端时自动拉起 SnowLuma'));
  const autoBox = autoLabel.locator('input[type="checkbox"]');
  assert.equal(await autoBox.getAttribute('aria-label'), '启动桌面端时自动拉起 SnowLuma');
  assert.equal(await autoBox.isChecked(), false);
  assert.equal(await autoBox.isEnabled(), true);
  await autoBox.check();
  const configCall = await waitFor(
    () => fixture.apiCalls.find((call) => call.method === 'POST' && call.path === '/api/services/snowluma/config'),
    { message: 'SnowLuma 自启设置 POST 未到达测试服务' },
  );
  assert.deepEqual(configCall.body, { autoStart: true });
  await page.waitForFunction(() => {
    const box = document.querySelector('.wh-center-body .wh-snowluma-auto input[type="checkbox"]');
    return !!box && box.checked === true;
  });
  assert.equal(fixture.services.snowluma.autoStart, true);

  // 全程零报错、零外部请求、零存储 / Cookie。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
  }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' }, 'localStorage/sessionStorage/document.cookie 必须全空');
  assertClean(handle, '新建委托与 SnowLuma 自启');
});

test('11. v233 QQ 网关入口：侧边栏与总览主点击进入内置 .wh-snowluma-page iframe，独立窗口按钮调用 open_snowluma_webui', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  // 侧边栏入口：主点击直接进入内置 .wh-snowluma-page，不弹独立窗口。
  const sideBtn = page.locator('.wh-side-snowluma');
  await sideBtn.waitFor({ state: 'visible' });
  assert.equal(await sideBtn.getAttribute('aria-label'), 'QQ 网关');
  assert.ok((await sideBtn.innerText()).includes('QQ 网关'));
  await waitFor(() => fixture.apiCalls.some((call) => call.method === 'GET' && call.path === '/api/services/status'), { message: '侧边栏未读取 /api/services/status' });
  assert.equal(await sideBtn.getAttribute('data-state'), 'off');
  assert.equal((await sideBtn.locator('.wh-side-snowluma-status').innerText()).trim(), '未启动');
  assert.equal(await page.locator('.wh-personal-side .wh-native-items > button').count(), 11, 'snowluma 不得加入 11 项侧栏导航');

  await sideBtn.click();
  const snowPage = page.locator('.wh-body .wh-snowluma-page');
  await snowPage.waitFor({ state: 'visible' });
  const frame = snowPage.locator('iframe.wh-snowluma-frame');
  await frame.waitFor({ state: 'visible' });
  assert.equal(await frame.getAttribute('src'), fixture.embedUrl);
  const embedCall = fixture.apiCalls.find((call) => call.method === 'POST' && call.path === '/api/services/snowluma/embed');
  assert.ok(embedCall, '应调用 POST /api/services/snowluma/embed');
  assert.deepEqual(embedCall.body, { url: 'http://127.0.0.1:5099' });

  // 浏览器模式点「独立窗口打开」显示本机地址提示。
  const popoutBtn = snowPage.getByRole('button', { name: '独立窗口打开' });
  await popoutBtn.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-snowluma-toolbar-note');
    return !!el && !el.hidden && (el.textContent || '').includes('http://127.0.0.1:5099');
  });

  // 注入 Tauri invoke 桩：主点击侧边栏仍不触发 open_snowluma_webui；仅点击「独立窗口打开」时调用。
  await page.evaluate(() => {
    window.__tauriCalls = [];
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        window.__tauriCalls.push({ cmd, args });
        return args && args.url ? args.url : '';
      },
    };
  });
  await sideBtn.click();
  assert.equal(await page.evaluate(() => (window.__tauriCalls || []).length), 0, '主点击不得弹出独立 OS 窗口');
  await popoutBtn.click();
  await page.waitForFunction(() => (window.__tauriCalls || []).length === 1);
  const callsAfterPopout = await page.evaluate(() => window.__tauriCalls);
  assert.deepEqual(callsAfterPopout[0], { cmd: 'open_snowluma_webui', args: { url: 'http://127.0.0.1:5099' } });
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-snowluma-toolbar-note');
    return !!el && !el.hidden && (el.textContent || '').includes('已在独立窗口打开 SnowLuma 控制台');
  });

  // 非回环 embedUrl 必须被拒绝且不渲染 iframe。
  fixture.embedMock.url = 'https://evil.example/';
  await snowPage.getByRole('button', { name: '刷新界面' }).click();
  await snowPage.locator('.wh-snowluma-placeholder.wh-snowluma-error').waitFor({ state: 'visible' });
  assert.equal(await snowPage.locator('iframe.wh-snowluma-frame').count(), 0, '非法 embedUrl 不得挂载 iframe');
  fixture.embedMock.url = fixture.embedUrl;

  // 返回对话会卸载 iframe。
  await snowPage.getByRole('button', { name: '返回对话' }).click();
  await page.locator('.wh-desktop').waitFor({ state: 'visible' });
  assert.equal(await page.locator('iframe').count(), 0, '离开 snowluma 页后不得残留 iframe');

  // 运行中心 → 总览：渲染「打开 QQ 网关界面」按钮；hookAutoLoad 未知时不显示挂载提示。
  const chips = await openCenter(page);
  assert.equal(await chips.count(), 13, '运行中心仍应保留 13 个视图');
  await waitCenterStatus(page, CENTER_VIEWS[0]);
  const openGateway = page.locator('.wh-center-body button.wh-snowluma-open', { hasText: '打开 QQ 网关界面' });
  await openGateway.waitFor({ state: 'visible' });
  assert.equal((await openGateway.innerText()).trim(), '打开 QQ 网关界面');
  assert.equal(await page.locator('.wh-center-body .wh-snowluma-gateway-hint').count(), 0, 'hookAutoLoad 未知时不得显示挂载提示');

  // managed && !connected && hookAutoLoad === false：刷新后显示自动挂载未开启提示。
  Object.assign(fixture.services.snowluma, {
    managed: true,
    connected: false,
    webuiReady: true,
    webuiUrl: 'http://127.0.0.1:5099',
    hookAutoLoad: false,
  });
  await page.locator('.wh-center .wh-live-head button', { hasText: '刷新本页' }).click();
  const hint = page.locator('.wh-center-body .wh-snowluma-gateway-hint');
  await hint.waitFor({ state: 'visible' });
  assert.ok((await hint.innerText()).includes('SnowLuma WebUI 已就绪（自动挂载未开启），点击「打开 QQ 网关界面」登录或挂载 QQ 即可连上'));
  await page.waitForFunction(() => (document.querySelector('.wh-side-snowluma-status')?.textContent || '').trim() === '待挂载');
  assert.equal(await sideBtn.getAttribute('data-state'), 'pending');

  // 总览按钮同样进入内置 .wh-snowluma-page，不触发额外 open_snowluma_webui 弹窗。
  await openGateway.click();
  await snowPage.waitFor({ state: 'visible' });
  await frame.waitFor({ state: 'visible' });
  assert.equal(await frame.getAttribute('src'), fixture.embedUrl);
  assert.equal(await page.evaluate(() => (window.__tauriCalls || []).length), 1, '总览主点击不得弹出独立 OS 窗口');

  // 「清除已记住令牌」按钮随 webuiTokenRemembered 显隐并调用 clear 端点。
  const clearBtn = snowPage.getByRole('button', { name: '清除已记住令牌' });
  assert.equal(await clearBtn.isVisible(), false, '未记住令牌时应隐藏清除按钮');
  fixture.services.snowluma.webuiTokenRemembered = true;
  await snowPage.getByRole('button', { name: '刷新界面' }).click();
  await clearBtn.waitFor({ state: 'visible' });
  await clearBtn.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-snowluma-toolbar-note');
    return !!el && !el.hidden && (el.textContent || '').includes('已清除记住的 SnowLuma 控制台令牌');
  });
  assert.ok(fixture.apiCalls.some((call) => call.method === 'POST' && call.path === '/api/services/snowluma/webui-token/clear'));
  assert.equal(await clearBtn.isVisible(), false, '清除后按钮应重新隐藏');

  // 全程零报错、零外部请求、零存储 / Cookie。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
  }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' }, 'localStorage/sessionStorage/document.cookie 必须全空');
  assertClean(handle, 'QQ 网关入口');
});

test('12. v20a 双外观模式与深海星图主题切图：standard 舞台/画布、canon hero 可见、6 张切图加载（opacity 0.9）、简约切换/刷新零切图请求、系统设置同步', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture, rpcRequests } = handle;
  await unlockAndWait(page, fixture.token);

  // 6 张深海星图切图（canon 成人 hero + 5 件软化道具）：选择器与期望 PNG 原始尺寸一一对应，验证 key → 素材映射不串位。
  const THEME_ART = [
    ['hero', '.wh-ds-hero-art', 714, 828],
    ['ribbon', '.wh-ds-ribbon', 363, 340],
    ['pendant', '.wh-ds-pendant', 304, 360],
    ['hourglass', '.wh-ds-hourglass', 220, 320],
    ['whale', '.wh-ds-whale', 320, 340],
    ['lantern', '.wh-ds-lantern', 174, 280],
  ];
  const themeArtPaths = THEME_ART.map(([key]) => '/live-assets/whale-theme-' + key + '.png').sort();
  const themeImageCalls = () => rpcRequests.filter((entry) => entry.endpoint === 'consoleImage'
    && typeof entry.payload?.path === 'string' && entry.payload.path.startsWith('/live-assets/whale-theme-'));
  const liveAssetCalls = () => rpcRequests.filter((entry) => entry.endpoint === 'consoleImage'
    && typeof entry.payload?.path === 'string' && entry.payload.path.startsWith('/live-assets/'));
  const themeArtState = () => page.evaluate((selectors) => selectors.map((selector) => {
    const img = document.querySelector(selector);
    if (!img) return { selector, missing: true };
    return {
      selector,
      complete: img.complete,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      dataPng: typeof img.src === 'string' && img.src.startsWith('data:image/png;base64,'),
      hasSrcAttr: img.hasAttribute('src'),
      hidden: img.hidden,
      ready: img.classList.contains('wh-ds-art-ready'),
      opacity: getComputedStyle(img).opacity,
    };
  }), THEME_ART.map(([, selector]) => selector));
  const waitThemeArtLoaded = async (label) => {
    await page.waitForFunction((selectors) => selectors.every((selector) => {
      const img = document.querySelector(selector);
      return !!img && img.complete && img.naturalWidth > 0 && !img.hidden
        && img.classList.contains('wh-ds-art-ready')
        && img.src.startsWith('data:image/png;base64,')
        && getComputedStyle(img).opacity === '0.9';
    }), THEME_ART.map(([, selector]) => selector), { timeout: 10000 });
    const states = await themeArtState();
    THEME_ART.forEach(([, selector, width, height], index) => {
      const state = states[index];
      assert.equal(state.missing, undefined, label + '：缺少切图 ' + selector);
      assert.equal(state.complete, true, label + '：' + selector + ' 未完成加载');
      assert.ok(state.naturalWidth > 0, label + '：' + selector + ' naturalWidth=0');
      assert.equal(state.naturalWidth, width, label + '：' + selector + ' 宽度不符（素材与 key 错位）');
      assert.equal(state.naturalHeight, height, label + '：' + selector + ' 高度不符（素材与 key 错位）');
      assert.equal(state.dataPng, true, label + '：' + selector + ' src 必须是 data:image/png;base64,');
      assert.equal(state.hidden, false, label + '：' + selector + ' 加载后必须取消 hidden');
      assert.equal(state.ready, true, label + '：' + selector + ' 加载后必须带 wh-ds-art-ready');
      assert.equal(state.opacity, '0.9', label + '：' + selector + ' 计算 opacity 必须为 0.9');
    });
  };
  const assertHeroVisible = async (label, requireChatWelcome = false) => {
    if (requireChatWelcome) await page.locator('.wh-welcome').first().waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const hero = document.querySelector('.wh-ds-hero-unit');
      if (!hero) return false;
      const style = getComputedStyle(hero);
      return style.opacity === '1' && style.visibility === 'visible' && style.display !== 'none';
    }, null, { timeout: 6000 });
    const heroState = await page.evaluate(() => {
      const unit = document.querySelector('.wh-ds-hero-unit');
      const style = getComputedStyle(unit);
      return { count: document.querySelectorAll('.wh-ds-hero-unit').length, opacity: style.opacity, visibility: style.visibility, display: style.display, hasArt: !!unit.querySelector('.wh-ds-hero-art') };
    });
    assert.equal(heroState.count, 1, label + '：canon hero 单元数量应为 1');
    assert.equal(heroState.opacity, '1', label + '：hero 单元 opacity 必须为 1');
    assert.equal(heroState.visibility, 'visible', label + '：hero 单元 visibility 必须为 visible');
    assert.notEqual(heroState.display, 'none', label + '：hero 单元 display 不得为 none');
    assert.equal(heroState.hasArt, true, label + '：hero 单元内必须包含 .wh-ds-hero-art');
  };

  // 1) 初始标准模式：data-appearance="standard"、星图舞台可见、canvas 已绘制、右上角胶囊显示标准模式。
  assert.equal(await page.locator('#root.wh-workspace').getAttribute('data-appearance'), 'standard');
  const stage = page.locator('.wh-personal-stage > .wh-ds-stage');
  await stage.waitFor({ state: 'visible' });
  assert.equal(await stage.getAttribute('aria-hidden'), 'true');
  assert.equal(await stage.evaluate((el) => el.hidden), false);
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.wh-ds-stage .wh-ds-canvas');
    return !!canvas && canvas.width > 0 && canvas.height > 0;
  });
  const canvasBox = await page.evaluate(() => {
    const canvas = document.querySelector('.wh-ds-stage .wh-ds-canvas');
    const rect = canvas.getBoundingClientRect();
    return { width: canvas.width, height: canvas.height, cssWidth: rect.width, cssHeight: rect.height };
  });
  assert.ok(canvasBox.width > 0 && canvasBox.height > 0, 'canvas 必须已绘制：' + JSON.stringify(canvasBox));
  assert.ok(canvasBox.cssWidth > 0 && canvasBox.cssHeight > 0, 'canvas 必须可见：' + JSON.stringify(canvasBox));
  const toggle = page.locator('.wh-appearance-toggle');
  await toggle.waitFor({ state: 'visible' });
  assert.equal((await toggle.innerText()).trim(), '✦ 标准模式');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');

  // 2) Chat 欢迎区可见时 canon hero 单元可见（opacity=1、visibility=visible、display≠none），
  //    且 6 张切图全部经 consoleImage 以 data:image/png;base64 载入、取消 hidden 并达到 opacity 0.9。
  await assertHeroVisible('初始标准模式 Chat 欢迎区', true);
  await waitThemeArtLoaded('初始标准模式');
  await waitFor(() => themeImageCalls().length >= 6, { message: '初始标准模式未发出 6 次 whale-theme consoleImage 请求' });
  assert.deepEqual(themeImageCalls().map((entry) => entry.payload.path).sort(), themeArtPaths);
  assert.equal(themeImageCalls().length, 6, '6 张切图在初始标准模式各只应请求一次');
  assert.equal(liveAssetCalls().length, 6, '初始标准模式 /live-assets/ 请求总数必须为 6');

  // 3) 点击右上角胶囊立即切到 minimal：data-appearance、舞台隐藏、POST 持久化、不新增切图请求。
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('#root.wh-workspace')?.getAttribute('data-appearance') === 'minimal');
  assert.equal(await stage.evaluate((el) => el.hidden), true);
  assert.equal(await stage.evaluate((el) => getComputedStyle(el).display), 'none');
  assert.equal(await page.locator('.wh-ds-stage').isHidden(), true);
  assert.equal((await toggle.innerText()).trim(), '✧ 简约模式');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  const appearancePosts = () => fixture.apiCalls.filter((call) => call.method === 'POST' && call.path === '/api/services/ui/appearance');
  await waitFor(() => appearancePosts().length >= 1, { message: '外观切换 POST 未到达测试服务' });
  assert.deepEqual(appearancePosts()[0].body, { mode: 'minimal' });
  assert.equal(fixture.cfg.ui.appearanceMode, 'minimal');
  assert.equal(fixture.services.ui.appearanceMode, 'minimal');
  assert.equal(themeImageCalls().length, 6, '切换到 minimal 不应新增 whale-theme 切图请求');
  assert.equal(liveAssetCalls().length, 6, '切换到 minimal 不应新增 /live-assets/ 请求');

  // 4) 刷新页面后从 /api/standalone/info 恢复 minimal，且简约模式下 0 次 /live-assets/ consoleImage 调用。
  const callsBeforeReload = themeImageCalls().length;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await unlockAndWait(page, fixture.token);
  assert.equal(await page.evaluate(() => window.__WHALE_STANDALONE_INFO__?.appearanceMode), 'minimal', '刷新后 info 必须携带 minimal');
  assert.equal(await page.locator('#root.wh-workspace').getAttribute('data-appearance'), 'minimal');
  const reloadedStage = page.locator('.wh-personal-stage > .wh-ds-stage');
  await reloadedStage.waitFor({ state: 'attached' });
  assert.equal(await reloadedStage.evaluate((el) => el.hidden), true);
  assert.equal(await reloadedStage.evaluate((el) => getComputedStyle(el).display), 'none');
  const reloadedToggle = page.locator('.wh-appearance-toggle');
  await reloadedToggle.waitFor({ state: 'visible' });
  assert.equal((await reloadedToggle.innerText()).trim(), '✧ 简约模式');
  assert.equal(await reloadedToggle.getAttribute('aria-pressed'), 'false');
  await sleep(800);
  assert.equal(themeImageCalls().length, callsBeforeReload, '简约模式刷新后不得发出 whale-theme consoleImage 请求');
  assert.equal(liveAssetCalls().length, callsBeforeReload, '简约模式刷新后新增 /live-assets/ 请求必须为 0');
  assert.equal(callsBeforeReload, 6, '刷新前 /live-assets/ 请求累计应为 6');
  const minimalArt = await themeArtState();
  assert.equal(minimalArt.length, 6);
  for (const state of minimalArt) {
    assert.equal(state.missing, undefined, '简约模式 DOM 应保留切图占位：' + state.selector);
    assert.equal(state.hasSrcAttr, false, '简约模式切图不得设置 src：' + state.selector);
    assert.equal(state.hidden, true, '简约模式切图必须保持 hidden：' + state.selector);
  }

  // 5) 系统设置「外观与主题」：minimal 选中；点击 standard 立即切回并同步胶囊与舞台，
  //    6 张切图（含 canon hero）重新经 consoleImage 载入并全部干净加载（累计 12 次）。
  await openSection(page, '系统设置');
  const panel = page.locator('.wh-personal-stage .wh-appearance-panel');
  await panel.waitFor({ state: 'visible' });
  assert.equal(await panel.getAttribute('aria-label'), '外观与主题');
  const panelText = await panel.innerText();
  assert.ok(panelText.includes('外观与主题'), panelText.slice(0, 120));
  assert.ok(panelText.includes('随时切换 DeepSeek 深海星图标准模式或清爽纸面简约模式'), panelText.slice(0, 200));
  const minimalChoice = panel.locator('[data-appearance-choice="minimal"]');
  const standardChoice = panel.locator('[data-appearance-choice="standard"]');
  assert.equal(await minimalChoice.count(), 1);
  assert.equal(await standardChoice.count(), 1);
  assert.equal(await minimalChoice.getAttribute('aria-pressed'), 'true');
  assert.equal(await standardChoice.getAttribute('aria-pressed'), 'false');
  await standardChoice.click();
  await page.waitForFunction(() => document.querySelector('#root.wh-workspace')?.getAttribute('data-appearance') === 'standard');
  assert.equal(await standardChoice.getAttribute('aria-pressed'), 'true');
  assert.equal(await minimalChoice.getAttribute('aria-pressed'), 'false');
  await waitFor(() => appearancePosts().length >= 2, { message: '系统设置切换未发出 POST' });
  assert.deepEqual(appearancePosts().at(-1).body, { mode: 'standard' });
  assert.equal(fixture.cfg.ui.appearanceMode, 'standard');
  const stageBack = page.locator('.wh-personal-stage > .wh-ds-stage');
  await stageBack.waitFor({ state: 'visible' });
  assert.equal(await stageBack.evaluate((el) => el.hidden), false);
  assert.notEqual(await stageBack.evaluate((el) => getComputedStyle(el).display), 'none');
  await page.waitForFunction(() => {
    const el = document.querySelector('.wh-appearance-toggle');
    return !!el && (el.textContent || '').trim() === '✦ 标准模式' && el.getAttribute('aria-pressed') === 'true';
  });
  await assertHeroVisible('切回标准模式', false);
  await waitThemeArtLoaded('切回标准模式');
  await waitFor(() => themeImageCalls().length >= 12, { message: '切回 standard 未重新请求 6 张 whale-theme 切图' });
  assert.deepEqual(themeImageCalls().slice(-6).map((entry) => entry.payload.path).sort(), themeArtPaths);
  assert.equal(themeImageCalls().length, 12, '切回 standard 后累计 12 次 whale-theme 请求（每批 6 张各一次）');
  assert.equal(liveAssetCalls().length, 12, '切回 standard 后 /live-assets/ 累计请求必须为 12');

  // 6) 全程零报错、外部请求 0、存储/Cookie 全空。
  const storage = await page.evaluate(() => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
  }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' }, 'localStorage/sessionStorage/document.cookie 必须全空');
  assertClean(handle, '双外观模式与主题切图');
});

test('14. 对话历史弹窗升级（320px 零横向溢出）与直连邮件中心 / 应用中心完整流程', async (t) => {
  const handle = await openStandalone(t);
  if (!handle) return;
  const { page, fixture } = handle;
  await unlockAndWait(page, fixture.token);

  // 1) 对话历史弹窗升级 + 320px 零横向溢出
  await page.locator('.wh-personal-side .wh-personal-actions button[aria-label="个人对话历史"]').click();
  const histDialog = page.locator('.wh-history-dialog[open]');
  await histDialog.waitFor({ state: 'visible' });
  await histDialog.locator('.wh-history-count').waitFor({ state: 'visible' });
  await histDialog.locator('.wh-history-intro').waitFor({ state: 'visible' });
  await histDialog.locator('.wh-history-copies').waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 320, height: 700 });
  const histFit = await histDialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  assert.equal(histFit, true, '320px 下对话历史弹窗不得横向溢出');
  await page.setViewportSize({ width: 1280, height: 900 });
  await histDialog.locator('.wh-history-close').click();
  await histDialog.waitFor({ state: 'detached' });

  // 2) 直连邮件中心：预设选择 → 绑定保存 → 查未读 → 起草并保存本地草稿 → 删除草稿
  await openSection(page, '邮件中心');
  const mailPanel = page.locator('.wh-direct-mail');
  await mailPanel.waitFor({ state: 'visible' });
  await mailPanel.locator('.wh-direct-presets .wh-direct-chip').first().waitFor({ state: 'visible' });
  assert.equal(await mailPanel.locator('.wh-direct-presets .wh-direct-chip').count(), 6, '应渲染 6 个邮箱服务商预设');
  await mailPanel.locator('input[type="email"]').fill('demo@qq.com');
  await mailPanel.locator('input[type="password"]').fill('mock-auth-code-16');
  await mailPanel.getByRole('button', { name: '测试连接并保存' }).click();
  await mailPanel.locator('.wh-direct-account-card').waitFor({ state: 'visible' });
  await mailPanel.locator('.wh-direct-account-card').getByRole('button', { name: '查未读' }).click();
  await mailPanel.locator('.wh-direct-unread').waitFor({ state: 'visible' });
  assert.ok((await mailPanel.locator('.wh-direct-unread').innerText()).includes('请今天确认周报截止时间'));
  await mailPanel.locator('.wh-direct-unread').getByRole('button', { name: '起草本地回复' }).first().click();
  const drawer = mailPanel.locator('.wh-direct-draft-drawer');
  await drawer.waitFor({ state: 'visible' });
  await drawer.locator('textarea').fill('收到，今天下午五点前发你。');
  await drawer.getByRole('button', { name: '保存本地草稿' }).click();
  await mailPanel.locator('.wh-direct-drafts').getByText('收到，今天下午五点前发你。').waitFor({ state: 'visible' });
  await mailPanel.locator('.wh-direct-drafts').getByRole('button', { name: '删除' }).first().click();
  await mailPanel.locator('.wh-direct-drafts').getByText('暂无草稿').waitFor({ state: 'visible' });

  // 3) 直连应用中心：总闸 + 11 张应用卡（8 张生活管家 + 省 Token / 主动追问 / 梦境整理）+ 懒加载配置与预览 + 开关切换
  await openSection(page, '应用中心');
  const appsPanel = page.locator('.wh-direct-apps');
  await appsPanel.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('.wh-direct-apps .wh-direct-app-card').length === 11);
  const appCards = appsPanel.locator('.wh-direct-app-card');
  assert.equal(await appCards.count(), 11, '应用中心应渲染 11 张应用卡片（含 3 张 2.0.0 新卡）');
  assert.equal(await appsPanel.locator('.wh-direct-integration-card').count(), 3, '应渲染 3 张快捷集成卡片');
  const appBadges = await appCards.locator('.wh-direct-app-right .wh-direct-badge').allInnerTexts();
  assert.equal(appBadges.length, 11, '11 张应用卡均应渲染状态徽章');
  assert.equal(appBadges.filter((t) => t.trim() === '未加载').length, 0, `不得出现「未加载」卡片徽章，实得：${JSON.stringify(appBadges)}`);
  for (const badge of appBadges) {
    assert.ok(['运行中', '已关闭', '被依赖拦住'].includes(badge.trim()), `应用卡徽章状态异常：${badge}`);
  }
  await appsPanel.getByRole('button', { name: '开启总闸' }).click();
  await appsPanel.locator('.wh-direct-toolbar .wh-direct-badge', { hasText: '总闸已开' }).waitFor({ state: 'visible' });
  const firstFold = appCards.first().locator('.wh-direct-app-config');
  assert.equal(await firstFold.locator('.wh-config').count(), 0, '未展开时不应提前挂载配置表单');
  await firstFold.locator('summary').click();
  await firstFold.locator('.wh-config').waitFor({ state: 'visible' });

  // 4) 回归锁：二次切回「邮件中心」与「应用中心」不得出现空白（防止挂载前 isConnected=false 跳过首绘）
  await openSection(page, '邮件中心');
  const mailRevisit = page.locator('.wh-direct-mail');
  await mailRevisit.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('.wh-direct-mail .wh-direct-card').length > 0);
  assert.ok((await mailRevisit.locator('.wh-direct-card').count()) > 0, '二次切回邮件中心时 .wh-direct-card 必须 > 0（不得空白）');
  assert.ok((await mailRevisit.locator('.wh-direct-account-card').count()) >= 1, '二次切回邮件中心仍应保留已绑定邮箱账号卡');

  await openSection(page, '应用中心');
  const appsRevisit = page.locator('.wh-direct-apps');
  await appsRevisit.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('.wh-direct-apps .wh-direct-card').length > 0);
  assert.ok((await appsRevisit.locator('.wh-direct-card').count()) > 0, '二次切回应用中心时 .wh-direct-card 必须 > 0（不得空白）');
  assert.equal(await appsRevisit.locator('.wh-direct-app-card').count(), 11, '二次切回应用中心仍应渲染全部 11 张应用卡片');
  const revisitBadges = await appsRevisit.locator('.wh-direct-app-card .wh-direct-app-right .wh-direct-badge').allInnerTexts();
  assert.equal(revisitBadges.filter((t) => t.trim() === '未加载').length, 0, '二次切回应用中心不得出现「未加载」徽章');

  assertClean(handle, '历史弹窗与直连邮件/应用中心');
});
