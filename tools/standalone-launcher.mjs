#!/usr/bin/env node
// 小鲸鱼独立工作台启动监督器（PKG-SA-4）：
// - 单实例探测与复用（防止与 QQ 桥接争抢同一份 SQLite 状态库）；
// - 零 QQ / 零 DSH 独立 HTTP 服务（/app + /api/standalone/* + 极简只读路由）；
// - --json-handshake 单行 JSON stdout 握手 + stdin 私有命令（令牌绝不出现在 ready 事件、命令行或 URL）。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, atomicWriteText, readJsonSafe } from '../runtime/kernel/state-file.js';
import { acquireInstanceLock, defaultIsPidAlive, systemBootAt } from '../runtime/kernel/instance-lock.js';
import { CONSOLE_SECURITY_HEADERS, evaluateConsoleGate, evaluateAgentAccess } from '../console/auth.js';
import { validConsoleTokenShape } from '../console/policy.js';
import { handleLiveRequest } from '../console/live.js';
import { handleMobileRequest } from '../console/mobile.js';
import { createStandaloneAppHandler } from '../console/standalone-app.js';
import { createServicesRouteHandler } from '../console/routes-services.js';
import { createPersonalRouteHandler } from '../console/routes-personal.js';
import { createMemoryRouteHandler } from '../console/routes-memory.js';
import { createGovernanceRouteHandler } from '../console/routes-governance.js';
import { createActionLedger } from '../runtime/kernel/action-envelope.js';
import { requestRestart } from '../runtime/kernel/supervisor.js';
import { buildConfigSchema, CONFIG_VERSION } from '../runtime/kernel/config-schema.js';
import { deepMerge } from '../runtime/kernel/health.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const LISTEN_HOST = '127.0.0.1';
const OWNER_TAG = 'whale-standalone';
const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_TTL_MS = 30000;
const PROBE_TIMEOUT_MS = 1500;

const state = {
  root: null,
  stateDir: null,
  cfg: {},
  portraitsPath: null,
  jsonHandshake: false,
  reused: false,
  boundPort: 0,
  sessionToken: null,
  tokenIssued: false,
  instance: null,
  startedAt: 0,
  server: null,
  heartbeatTimer: null,
  keepAliveTimer: null,
  instanceLock: null,
  ownsInstanceLock: false,
  standaloneApp: null,
  handleServices: null,
  managedBridge: null,
  engineKind: 'lite',
  actionLedger: null,
  readline: null,
  shuttingDown: false,
  shutdownPromise: null,
};

function stderrLog(message) {
  try { process.stderr.write(String(message) + '\n'); } catch { /* stderr 不可写时保持静默 */ }
}

function writeLine(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* EPIPE 由 stdout error 监听吞掉 */ }
}

function exitGracefully(code) {
  process.exitCode = code;
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    process.exit(code);
  };
  const timer = setTimeout(finish, 1500);
  timer.unref?.();
  try { process.stdout.write('', finish); } catch { finish(); }
}

function badArg(message) {
  return Object.assign(new Error(message), { code: 'bad-argument' });
}

function parseArgs(argv) {
  const parsed = { root: null, port: null, stateDir: null, portraits: null, engine: 'auto', jsonHandshake: false };
  const valueFor = (name, index) => {
    const arg = argv[index];
    if (arg === name) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw badArg(`${name} 缺少参数值`);
      return { value: next, nextIndex: index + 1 };
    }
    const prefix = name + '=';
    if (arg.startsWith(prefix)) return { value: arg.slice(prefix.length), nextIndex: index };
    return null;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json-handshake') {
      parsed.jsonHandshake = true;
      continue;
    }
    let hit = valueFor('--root', i);
    if (hit) { parsed.root = hit.value; i = hit.nextIndex; continue; }
    hit = valueFor('--port', i);
    if (hit) { parsed.port = hit.value; i = hit.nextIndex; continue; }
    hit = valueFor('--state-dir', i);
    if (hit) { parsed.stateDir = hit.value; i = hit.nextIndex; continue; }
    hit = valueFor('--portraits', i);
    if (hit) { parsed.portraits = hit.value; i = hit.nextIndex; continue; }
    hit = valueFor('--engine', i);
    if (hit) {
      const val = String(hit.value || '').trim().toLowerCase();
      if (!['auto', 'full', 'lite'].includes(val)) throw badArg('--engine 必须是 auto、full 或 lite');
      parsed.engine = val;
      i = hit.nextIndex;
      continue;
    }
    throw badArg(`未知参数：${arg}`);
  }
  return parsed;
}

function resolvePort(rawPort, cfg) {
  if (rawPort !== null) {
    const value = Number(rawPort);
    if (!Number.isInteger(value) || value < 0 || value > 65535) throw badArg('--port 必须是 0..65535 的整数');
    return value;
  }
  const configured = Number(cfg?.consolePort);
  if (cfg?.consolePort !== undefined && Number.isInteger(configured) && configured >= 0 && configured <= 65535) {
    return configured;
  }
  return 3100;
}

function readJsonFile(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 65536) return null;
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readNumericPidLock(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(text)) return null;
    const pid = Number(text);
    return Number.isSafeInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

function readJsonPidLock(file) {
  const parsed = readJsonFile(file);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const pid = Number(parsed.pid);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function probeStandaloneManifest(port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let request = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (!ok) { try { request?.destroy(); } catch { /* ignore */ } }
      resolve(ok);
    };
    const guard = setTimeout(() => finish(false), timeoutMs);
    guard.unref?.();
    try {
      request = http.get({
        host: LISTEN_HOST,
        port,
        path: '/app/manifest.json',
        method: 'GET',
        timeout: timeoutMs,
        agent: false,
        headers: { accept: 'application/json' },
      }, (res) => {
        res.resume();
        res.on('end', () => finish(res.statusCode === 200));
        res.on('error', () => finish(false));
      });
      request.on('timeout', () => finish(false));
      request.on('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

// 复用探测：心跳新鲜 + console 端口合法 + （bridge.lock 纯数字 PID 或 standalone.lock JSON pid）与心跳 pid 一致且存活 + /app/manifest.json 200。
async function detectReusableInstance({ stateDir }) {
  const row = readJsonFile(path.join(stateDir, 'runtime-health.json'));
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.protocol !== undefined && row.protocol !== 2) return null;
  const pid = Number(row.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const port = Number(row.consolePort ?? row.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (row.console !== true) return null;
  const now = Date.now();
  if (!Number.isFinite(row.at) || row.at > now || now - row.at >= HEARTBEAT_TTL_MS) return null;
  const bridgeLockFile = path.join(stateDir, 'bridge.lock');
  const standaloneLockFile = path.join(stateDir, 'standalone.lock');
  const bridgePid = readNumericPidLock(bridgeLockFile);
  const standalonePid = readJsonPidLock(standaloneLockFile);
  if (bridgePid !== pid && standalonePid !== pid) return null;
  // 跨重启保护：锁文件修改时间早于本次开机时间（留 5s 时钟余量）时，即便 PID 碰巧相同也绝不复用。
  const bootAt = systemBootAt(now);
  if (bootAt > 0) {
    const lockFile = bridgePid === pid ? bridgeLockFile : standaloneLockFile;
    try {
      const st = fs.lstatSync(lockFile);
      if (st.mtimeMs < bootAt - 5000) return null;
    } catch { return null; }
    if (Number.isFinite(row.startedAt) && row.startedAt < bootAt - 5000) return null;
  }
  if (!defaultIsPidAlive(pid)) return null;
  if (!(await probeStandaloneManifest(port))) return null;
  return { port, pid };
}

function tightenFileMode(file) {
  try { fs.chmodSync(file, 0o600); } catch { /* 平台不支持时保持原权限，仅做尽力收紧 */ }
}

function loadOrCreateConsoleToken(stateDir) {
  const tokenFile = path.join(stateDir, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (validConsoleTokenShape(existing)) {
      tightenFileMode(tokenFile);
      return existing;
    }
  } catch { /* 不存在或不可读时重新生成 */ }
  const token = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(stateDir, { recursive: true });
  atomicWriteText(tokenFile, token);
  tightenFileMode(tokenFile);
  return token;
}

function readConsoleTokenForDir(root, stateDir) {
  try {
    const cfg = readJsonSafe(path.join(root, 'config.json'), {});
    if (validConsoleTokenShape(cfg?.consoleToken)) return cfg.consoleToken;
  } catch { /* fallback to state/console-token */ }
  return readPersistedToken(stateDir);
}

function makeReadBody(req) {
  return (limitBytes = 1_000_000) => new Promise((resolve, reject) => {
    const max = Number.isSafeInteger(limitBytes) && limitBytes > 0 ? limitBytes : 1_000_000;
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const error = new Error(message);
      error.statusCode = status;
      reject(error);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) { fail(413, '请求体过大'); return; }
    timer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
    timer.unref?.();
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
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { fail(400, '请求体必须是 JSON 对象'); return; }
      done(parsed);
    });
    req.on('error', () => fail(400, '请求体读取失败'));
    req.on('aborted', () => fail(400, '请求体读取中断'));
  });
}

function sanitizeStartupMessage(code, detail) {
  const defaults = {
    'instance-lock-held': '已有独立工作台实例在运行（实例锁被占用），本次未重复启动。',
    'token-unavailable': '控制台令牌不可用，请检查 state/console-token 或 config.json。',
    'bridge-timeout': '完整桥接启动超时，25 秒内未完成握手。',
    'bridge-exited': '完整桥接进程在启动完成前退出。',
    'listen-failed': '本机控制台端口监听失败，端口可能被其他程序占用。',
    'bridge-entry-missing': '未找到完整桥接入口文件（src/bridge.js 或 app/whale.js）。',
    'bad-argument': '启动参数无效。',
  };
  const raw = typeof detail === 'string' && detail.trim() ? detail : (defaults[code] || `启动失败（${code}）。`);
  const cleaned = raw
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/((?:token|api[_-]?key|secret|password|authorization)\s*[=:]\s*)\S+/gi, '$1***')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return (cleaned || defaults[code] || String(code)).slice(0, 300);
}

function failStartup(code, exitCode = 1, detail = '') {
  const message = sanitizeStartupMessage(code, detail);
  if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; }
  if (state.keepAliveTimer) { clearInterval(state.keepAliveTimer); state.keepAliveTimer = null; }
  try { if (state.server?.listening) state.server.close(); } catch { /* ignore */ }
  try { state.standaloneApp?.dispose?.(); } catch { /* ignore */ }
  try { state.actionLedger?.close?.(); } catch { /* ignore */ }
  state.actionLedger = null;
  if (state.ownsInstanceLock) {
    state.ownsInstanceLock = false;
    try { state.instanceLock?.release?.(); } catch { /* ignore */ }
  }
  if (state.stateDir && code !== 'bridge-exited' && code !== 'bridge-timeout') {
    try { atomicWriteJson(path.join(state.stateDir, 'bridge-last-error.json'), { code, message, at: Date.now(), pid: process.pid }); } catch {}
  }
  if (state.jsonHandshake) {
    writeLine({ event: 'error', code, message });
    exitGracefully(exitCode);
  } else {
    stderrLog(`独立工作台启动失败（${code}）：${message}`);
    process.exit(exitCode);
  }
}

function extractBridgeErrorDetail(errTail, stateDir) {
  const lines = String(errTail || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const tagged = [...lines].reverse().find(line => line.includes('[bridge]'));
  if (tagged) return tagged.replace(/^.*?\[bridge\]\s*/, '').trim() || tagged;
  try {
    const lastError = readJsonFile(path.join(stateDir, 'bridge-last-error.json'));
    if (lastError && typeof lastError.message === 'string' && lastError.message.trim() &&
        Number.isFinite(lastError.at) && Math.abs(Date.now() - lastError.at) < 120_000) {
      return lastError.message.trim();
    }
  } catch {}
  const plain = [...lines].reverse().find(line =>
    !/ExperimentalWarning|--trace-warnings|DeprecationWarning|^\s*at\s+/.test(line));
  return plain || '';
}

function readPersistedToken(stateDir) {
  try {
    const token = fs.readFileSync(path.join(stateDir, 'console-token'), 'utf8').trim();
    return validConsoleTokenShape(token) ? token : null;
  } catch {
    return null;
  }
}

function stopManagedBridge() {
  const child = state.managedBridge;
  if (!child || child.exitCode !== null) {
    state.managedBridge = null;
    return Promise.resolve();
  }
  state.managedBridge = null;
  return new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    child.once('exit', done);
    try {
      requestRestart(state.stateDir, child.pid);
    } catch {
      try { child.kill(); } catch { done(); }
    }
    const timer = setTimeout(() => {
      try { if (child.exitCode === null) child.kill(); } catch { /* ignore */ }
      setTimeout(done, 400).unref?.();
    }, 6000);
    timer.unref?.();
  });
}

function shutdown() {
  if (state.shutdownPromise) return state.shutdownPromise;
  if (state.shuttingDown) return Promise.resolve();
  state.shuttingDown = true;
  state.shutdownPromise = (async () => {
    if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; }
    if (state.keepAliveTimer) { clearInterval(state.keepAliveTimer); state.keepAliveTimer = null; }
    try { state.handleServices?.dispose?.(); } catch { /* ignore */ }
    await stopManagedBridge();
    const server = state.server;
    if (server && server.listening) {
      await new Promise((resolve) => {
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          resolve();
        };
        try { server.close(done); } catch { done(); }
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        const timer = setTimeout(done, 1000);
        timer.unref?.();
      });
    }
    try { state.standaloneApp?.dispose?.(); } catch { /* ignore */ }
    try { state.actionLedger?.close?.(); } catch { /* ignore */ }
    state.actionLedger = null;
    if (state.ownsInstanceLock) {
      state.ownsInstanceLock = false;
      try { state.instanceLock?.release?.(); } catch { /* ignore */ }
    }
    if (state.jsonHandshake) writeLine({ event: 'stopped' });
    exitGracefully(0);
  })();
  return state.shutdownPromise;
}

function issueToken() {
  if (state.tokenIssued) {
    writeLine({ event: 'token-denied', code: 'already-consumed' });
    return;
  }
  const token = state.reused ? readConsoleTokenForDir(state.root, state.stateDir) : state.sessionToken;
  if (typeof token !== 'string' || !validConsoleTokenShape(token)) {
    writeLine({ event: 'token-denied', code: 'token-unavailable' });
    return;
  }
  state.tokenIssued = true;
  writeLine({ event: 'token', token });
}

function handleCommand(rawLine) {
  const text = String(rawLine ?? '').trim();
  if (!text) return;
  let command;
  try { command = JSON.parse(text); } catch { writeLine({ event: 'error', code: 'bad-command' }); return; }
  const cmd = command && typeof command === 'object' && !Array.isArray(command) ? command.cmd : null;
  if (cmd === 'get-token') { issueToken(); return; }
  if (cmd === 'status') {
    writeLine({ event: 'status', port: state.boundPort, reused: state.reused === true, pid: process.pid });
    return;
  }
  if (cmd === 'shutdown') { void shutdown(); return; }
  writeLine({ event: 'error', code: 'unknown-command' });
}

function attachStdinProtocol() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  state.readline = rl;
  rl.on('line', (line) => handleCommand(line));
  rl.on('close', () => { if (!state.shuttingDown) void shutdown(); });
  process.stdin.on('error', () => { if (!state.shuttingDown) void shutdown(); });
}

function attachLifecycle() {
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  if (state.jsonHandshake) {
    attachStdinProtocol();
    return;
  }
  if (state.reused) {
    // 复用模式没有 HTTP 服务与 stdin 协议，用低频保活定时器保持进程存活直到收到退出信号。
    state.keepAliveTimer = setInterval(() => {}, 60_000);
  }
}

function announceReady() {
  const payload = {
    event: 'ready',
    port: state.boundPort,
    reused: state.reused === true,
    engine: state.engineKind,
    authRequired: true,
    url: `http://${LISTEN_HOST}:${state.boundPort}/app`,
  };
  if (state.jsonHandshake) {
    writeLine(payload);
    return;
  }
  process.stdout.write(`小鲸鱼独立工作台${state.reused ? '已复用存活实例' : '已启动'}（${state.engineKind}）：${payload.url}\n`);
}

function resolveFullBridgeEntry(root) {
  const override = String(process.env.WHALE_FULL_BRIDGE_ENTRY || '').trim();
  if (override && fs.existsSync(override)) return override;
  for (const rel of ['src/bridge.js', 'app/whale.js']) {
    const candidate = path.join(root, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

async function startFullEngine({ stateDir, root, portraitsPath, entryFile }) {
  const env = { ...process.env, QQ_BRIDGE_GUARDED: '1' };
  if (portraitsPath) env.XIAOJINGYU_PORTRAITS_FILE = portraitsPath;
  const child = spawn(process.execPath, [entryFile], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let errTail = '';
  child.stderr?.on('data', (chunk) => {
    errTail = (errTail + chunk.toString('utf8')).slice(-8192);
  });
  state.managedBridge = child;
  state.engineKind = 'full';

  const deadline = Date.now() + 25_000;
  let readyPort = 0;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const detail = extractBridgeErrorDetail(errTail, stateDir);
      stderrLog(`完整桥接进程提前退出（code=${child.exitCode}）：${errTail.trim()}`);
      failStartup('bridge-exited', 1, detail);
      return false;
    }
    const row = readJsonFile(path.join(stateDir, 'runtime-health.json'));
    const port = Number(row?.consolePort);
    if (row && Number(row.pid) === child.pid && row.console === true &&
        Number.isInteger(port) && port > 0 && port <= 65535) {
      if (await probeStandaloneManifest(port)) {
        readyPort = port;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!readyPort) {
    const detail = extractBridgeErrorDetail(errTail, stateDir);
    stderrLog(`完整桥接启动超时：${errTail.trim()}`);
    await stopManagedBridge();
    failStartup('bridge-timeout', 1, detail);
    return false;
  }
  child.once('exit', (code) => {
    if (state.managedBridge === child && !state.shuttingDown) {
      stderrLog(`托管桥接已退出（code=${code}），同步结束启动器`);
      state.managedBridge = null;
      void shutdown();
    }
  });
  state.boundPort = readyPort;
  state.sessionToken = readConsoleTokenForDir(root, stateDir);
  attachLifecycle();
  announceReady();
  return true;
}

async function startFresh({ stateDir, root, cfg, port, portraitsPath }) {
  fs.mkdirSync(stateDir, { recursive: true });
  const instanceLock = acquireInstanceLock({
    lockFile: path.join(stateDir, 'standalone.lock'),
    ownerTag: OWNER_TAG,
    pid: process.pid,
  });
  if (!instanceLock.ok) {
    const held = instanceLock.code === 'instance-lock-held';
    const holderPid = Number(instanceLock.holder?.pid);
    const detail = held && Number.isSafeInteger(holderPid) && holderPid > 0
      ? `已有独立工作台实例在运行（PID ${holderPid}），请勿重复启动。`
      : '';
    failStartup(held ? 'instance-lock-held' : (instanceLock.code || 'instance-lock-failed'), held ? 2 : 1, detail);
    return;
  }
  state.instanceLock = instanceLock;
  state.ownsInstanceLock = true;

  let sessionToken;
  try {
    sessionToken = loadOrCreateConsoleToken(stateDir);
  } catch (error) {
    stderrLog(`控制台令牌不可用：${error?.message ?? error}`);
    sessionToken = null;
  }
  if (!sessionToken || !validConsoleTokenShape(sessionToken)) {
    failStartup('token-unavailable', 1);
    return;
  }
  state.sessionToken = sessionToken;
  state.instance = crypto.randomUUID();
  state.startedAt = Date.now();

  let actionLedger = null;
  try {
    actionLedger = createActionLedger({ dbPath: path.join(stateDir, 'action-ledger.db') });
  } catch (error) {
    stderrLog(`行动台账落盘不可用，回退内存台账：${error?.message ?? error}`);
    try { actionLedger = createActionLedger({ dbPath: ':memory:' }); } catch { actionLedger = null; }
  }
  state.actionLedger = actionLedger;

  const standaloneApp = createStandaloneAppHandler({
    root,
    stateDir,
    getPort: () => state.server?.address()?.port ?? state.boundPort,
    getCfg: () => cfg,
    getAuthRequired: () => true,
    portraitsPath: portraitsPath || undefined,
  });
  state.standaloneApp = standaloneApp;

  const handlePersonalRequest = createPersonalRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    getDb: () => null,
    isStorageReady: () => false,
    getCurrentMode: () => 'standalone',
    isDshReady: () => false,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    getOwnerCommitments: () => null,
    getLifeButler: () => null,
    isNightQuietNow: () => false,
    readConfigObject: (file) => {
      if (!fs.existsSync(file)) return {};
      const parsed = readJsonSafe(file, null, true);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`config.json 顶层不是对象，已拒绝改写：${file}`);
      }
      return parsed;
    },
    writeConfigFile: (next) => atomicWriteJson(path.join(root, 'config.json'), next),
    resyncFeatureSchedules: () => {},
    log: () => {},
    getProcessEnv: () => process.env,
  });
  const handleMemoryRequest = createMemoryRouteHandler({
    getMemoryStore: () => null,
    listPersonalFacts: () => [],
    personalMemorySource: 'personal',
  });
  const handleGovernanceRequest = createGovernanceRouteHandler({
    getCfg: () => cfg,
    getActionLedger: () => actionLedger,
    getInstanceLockInfo: () => ({ held: state.ownsInstanceLock, ownerTag: OWNER_TAG, pid: process.pid }),
    getProviderSummary: () => (Array.isArray(cfg.providers)
      ? cfg.providers.map((provider) => ({
        id: String(provider?.id || 'provider'),
        kind: String(provider?.kind || 'openai-compat'),
        local: provider?.kind === 'ollama' || provider?.local === true,
        configured: Boolean(provider?.baseUrl || provider?.apiKeyEnv),
      }))
      : []),
    getDailyTokenCost: () => 0,
  });
  const handleServicesRequest = createServicesRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => stateDir,
    getEngineKind: () => 'lite',
    getConsolePort: () => state.server?.address()?.port ?? state.boundPort,
    getStartedAt: () => state.startedAt,
    isStorageReady: () => false,
    isDshReady: () => false,
    getDshModel: () => '',
    getDshCatalog: () => ({ source: 'fallback', groups: [] }),
    snowlumaHealthSnapshot: () => ({ connected: false }),
    writeConfigFile: (next) => atomicWriteJson(path.join(root, 'config.json'), next),
    resetStandaloneRouter: () => standaloneApp.resetRouter(),
    getProviderList: () => standaloneApp.activeRouter?.()?.list?.() ?? [],
  });
  state.handleServices = handleServicesRequest;

  const buildLiveSnapshot = () => ({
    ok: true,
    ts: Date.now(),
    mode: 'standalone',
    qq: false,
    dsh: false,
    console: true,
    paused: false,
    sessions: [],
    unreadTotal: 0,
    pendingWakes: 0,
  });

  async function handleHttpRequest(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', `http://${LISTEN_HOST}:${state.boundPort}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', ...CONSOLE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
      return;
    }
    const headers = CONSOLE_SECURITY_HEADERS;
    const sendJson = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(obj, null, 2));
    };
    const readBody = makeReadBody(req);
    if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    const boundPort = state.server?.address()?.port ?? state.boundPort;
    const gate = evaluateConsoleGate({
      method: req.method,
      headers: req.headers,
      pathname: url.pathname,
      searchParams: url.searchParams,
      boundPort,
      consoleToken: state.sessionToken,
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
    try {
      const access = evaluateAgentAccess({
        method: req.method,
        headers: req.headers,
        pathname: url.pathname,
        simulationPaused: false,
        simulationEnabled: false,
        mode: 'standalone',
        slangStoreWritable: true,
        stickerStoreWritable: true,
      });
      if (access.action === 'respond') {
        sendJson(access.json, access.status);
        return;
      }
      if (handleLiveRequest({ req, res, url, root, headers, snapshot: buildLiveSnapshot, sendJson })) return;
      if (handleMobileRequest({ req, res, url, root, headers, sendJson })) return;
      if (await standaloneApp.handle({ req, res, url, headers, readBody, sendJson })) return;
      if (req.method === 'GET' && url.pathname === '/api/status') {
        sendJson({ ok: true, mode: 'standalone', dshReady: false, qq: false, console: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/reliability') {
        sendJson({ ok: true, queues: { outboxPending: 0, outboxDead: 0, inboxUnprocessed: 0 } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/config/schema') {
        const exampleRaw = readJsonSafe(path.join(root, 'config.example.json'), {});
        const exampleCfg = exampleRaw && typeof exampleRaw === 'object' && !Array.isArray(exampleRaw) ? exampleRaw : {};
        const fileRaw = readJsonSafe(path.join(root, 'config.json'), {});
        const fileCfg = fileRaw && typeof fileRaw === 'object' && !Array.isArray(fileRaw) ? fileRaw : {};
        const schema = buildConfigSchema(deepMerge(exampleCfg, cfg));
        sendJson({
          ok: true,
          ...schema,
          configVersion: CONFIG_VERSION,
          fileVersion: Number(fileCfg.configVersion) || 1,
          migrationNotes: [],
          validationErrors: Array.isArray(cfg.configValidation?.errors) ? cfg.configValidation.errors : [],
        });
        return;
      }
      if (await handlePersonalRequest({ req, url, readBody, sendJson })) return;
      if (await handleMemoryRequest({ req, url, readBody, sendJson })) return;
      if (await handleGovernanceRequest({ req, url, readBody, sendJson })) return;
      if (await handleServicesRequest({ req, url, readBody, sendJson })) return;
      sendJson({ ok: false, error: 'not found' }, 404);
    } catch (error) {
      const status = Number(error?.statusCode) || 500;
      const code = status === 413 ? 'too-large' : status === 400 ? 'bad-request' : 'server-error';
      if (!res.headersSent) sendJson({ ok: false, error: String(error?.message ?? code) }, status);
      else { try { res.end(); } catch { /* ignore */ } }
    }
  }

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', ...CONSOLE_SECURITY_HEADERS });
          res.end(JSON.stringify({ ok: false, error: '服务器内部错误' }));
        } else {
          res.end();
        }
      } catch { /* ignore */ }
    });
  });
  state.server = server;

  const listenResult = await new Promise((resolve) => {
    const onError = (error) => {
      stderrLog(`独立工作台监听失败：${error?.message ?? error}`);
      resolve(false);
    };
    server.once('error', onError);
    try {
      server.listen(port, LISTEN_HOST, () => {
        server.removeListener('error', onError);
        resolve(true);
      });
    } catch (error) {
      onError(error);
    }
  });
  if (!listenResult) {
    failStartup('listen-failed', 1, `端口 ${port ?? '默认端口'} 监听失败或被占用`);
    return;
  }
  server.on('error', (error) => stderrLog(`独立工作站服务端错误：${error?.message ?? error}`));
  state.boundPort = server.address().port;

  const writeHeartbeat = () => {
    try {
      atomicWriteJson(path.join(stateDir, 'runtime-health.json'), {
        protocol: 2,
        pid: process.pid,
        instance: state.instance,
        startedAt: state.startedAt,
        at: Date.now(),
        receive: 'ok',
        qq: false,
        dsh: false,
        storage: true,
        stateWritable: true,
        console: true,
        consolePort: state.boundPort,
      });
    } catch (error) {
      stderrLog(`写入 runtime-health.json 失败：${error?.message ?? error}`);
    }
  };
  writeHeartbeat();
  state.heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);

  attachLifecycle();
  announceReady();
}

async function main() {
  const argv = process.argv.slice(2);
  const handshakeFlag = argv.includes('--json-handshake');
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (handshakeFlag) {
      const code = typeof error?.code === 'string' ? error.code : 'bad-argument';
      writeLine({ event: 'error', code, message: sanitizeStartupMessage(code, error?.message) });
      exitGracefully(1);
    } else {
      stderrLog(error?.message ?? error);
      process.exit(1);
    }
    return;
  }

  state.jsonHandshake = parsed.jsonHandshake === true;
  const root = parsed.root ? path.resolve(parsed.root) : DEFAULT_ROOT;
  const stateDir = parsed.stateDir ? path.resolve(parsed.stateDir) : path.join(root, 'state');
  const portraitsPath = parsed.portraits ? path.resolve(parsed.portraits) : null;
  const rawCfg = readJsonSafe(path.join(root, 'config.json'), {});
  const cfg = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {};
  state.root = root;
  state.stateDir = stateDir;
  state.cfg = cfg;
  state.portraitsPath = portraitsPath;

  let requestedPort;
  try {
    requestedPort = resolvePort(parsed.port, cfg);
  } catch (error) {
    failStartup('bad-argument', 1);
    return;
  }

  const reusable = await detectReusableInstance({ stateDir });
  if (reusable) {
    state.reused = true;
    state.boundPort = reusable.port;
    state.engineKind = 'reused';
    attachLifecycle();
    announceReady();
    return;
  }

  const fullEntry = resolveFullBridgeEntry(root);
  const shouldUseFull = parsed.engine === 'full' || (
    parsed.engine === 'auto' &&
    !parsed.stateDir &&
    parsed.port === null &&
    fs.existsSync(path.join(root, 'config.json')) &&
    Boolean(fullEntry)
  );
  if (shouldUseFull) {
    if (!fullEntry) {
      failStartup('bridge-entry-missing', 1);
      return;
    }
    await startFullEngine({ stateDir, root, portraitsPath, entryFile: fullEntry });
    return;
  }

  state.engineKind = 'lite';
  await startFresh({ stateDir, root, cfg, port: requestedPort, portraitsPath });
}

process.stdout.on('error', () => { /* 父进程关闭管道时避免 EPIPE 崩溃 */ });
process.stderr.on('error', () => { /* ignore */ });
process.on('unhandledRejection', (error) => {
  stderrLog(`未处理的 Promise 拒绝：${error?.stack ?? error?.message ?? error}`);
});
process.on('uncaughtException', (error) => {
  stderrLog(`未捕获异常：${error?.stack ?? error?.message ?? error}`);
  if (!state.shuttingDown) void shutdown();
  else process.exit(1);
});

main().catch((error) => {
  stderrLog(`独立工作台启动失败：${error?.stack ?? error?.message ?? error}`);
  if (state.jsonHandshake) {
    const code = typeof error?.code === 'string' ? error.code : 'startup-failed';
    writeLine({ event: 'error', code, message: sanitizeStartupMessage(code, error?.message) });
    exitGracefully(1);
  } else {
    process.exit(1);
  }
});
