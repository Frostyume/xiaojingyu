// 一体化服务与网关管理路由（仅管理端可用；智能体令牌在 evaluateAgentAccess 处一律 403）：
// - GET  /api/services/status
// - POST /api/services/snowluma/start
// - POST /api/services/snowluma/stop
// - POST /api/services/snowluma/config
// - POST /api/services/snowluma/embed
// - POST /api/services/snowluma/webui-token/clear
// - POST /api/services/llm/select
// - POST /api/services/llm/save
import { spawn as defaultSpawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  deleteMailImapAccount,
  deleteMailLocalDraft,
  deleteProviderSecret,
  deleteSnowlumaWebuiSecret,
  hasSnowlumaWebuiSecret,
  isValidProviderId,
  readMailImapAccounts,
  readMailLocalDrafts,
  readProviderSecrets,
  readSnowlumaWebuiSecret,
  saveMailImapAccount,
  saveMailLocalDraft,
  writeProviderSecret,
  writeSnowlumaWebuiSecret,
} from './standalone-secrets.js';
import {
  MAIL_IMAP_PRESETS,
  fetchImapUnread,
  testImapConnection,
} from './imap-reader.js';
import {
  listRadarPacks,
  previewRadarPack,
  applyRadarPackToObject,
} from '../runtime/kernel/radar-packs.js';
import {
  MOBILE_CHANNEL_DEFAULTS,
  normalizeMobileChannelConfig,
  validateMobileChannelConfig,
  maskMobileChannelConfig,
  createMobileChannelNotifier,
} from '../channels/notify/webhook.js';
import {
  runSystemDiagnostics,
  runSafeSelfHeal,
} from '../runtime/kernel/self-heal.js';
import {
  DEFAULT_UPDATE_MANIFEST_URL,
  checkForUpdates,
} from '../runtime/kernel/updater.js';
import { migrateConfigObject } from '../runtime/kernel/config-schema.js';

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const LAUNCHER_EXT_RE = /\.(bat|cmd|exe)$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REASONING_EFFORT_OPTIONS = ['off', 'low', 'medium', 'high', 'max'];
const DEFAULT_DSH_PROVIDER = 'deepseek-account';
const DEFAULT_DSH_MODEL = 'deepseek-flash';
const DEFAULT_DSH_EFFORT = 'low';
const MAX_PROVIDER_MODELS = 32;
const MAX_MODEL_LENGTH = 128;
const DSH_CATALOG_TIMEOUT_MS = 2600;
const APPEARANCE_MODES = new Set(['standard', 'minimal']);
function normalizeAppearanceMode(value) {
  return value === 'minimal' ? 'minimal' : 'standard';
}
const DEFAULT_SNOWLUMA_WEBUI_PORT = 5099;
const DEFAULT_SNOWLUMA_EMBED_PROXY_PORT = 5199;
const SNOWLUMA_RUNTIME_META_MAX_BYTES = 64 * 1024;
const SNOWLUMA_WEBUI_PROBE_TIMEOUT_MS = 200;
const SNOWLUMA_LOGIN_REQ_MAX_BYTES = 16 * 1024;
const SNOWLUMA_LOGIN_RES_MAX_BYTES = 64 * 1024;
const SNOWLUMA_HTML_MAX_BYTES = 512 * 1024;
const SNOWLUMA_AUTH_TIMEOUT_MS = 2500;
const SNOWLUMA_LOGOUT_TIMEOUT_MS = 1500;
const FALLBACK_MODEL_NAMES = Object.freeze({
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
});
const FALLBACK_EFFORTS = Object.freeze([
  { id: 'off', name: '关闭', description: '不启用深度思考，响应更快' },
  { id: 'low', name: '低', description: '轻量思考，适合日常对话' },
  { id: 'medium', name: '中', description: '均衡速度与思考深度' },
  { id: 'high', name: '高', description: '更深入的推理与检查' },
  { id: 'max', name: '最高', description: '最大化思考深度与推理预算' },
]);

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isLoopbackUrl(raw, protocols) {
  try {
    const u = new URL(raw);
    return protocols.includes(u.protocol) && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function isValidRemoteOrLoopbackHttp(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return Boolean(u.hostname);
    if (u.protocol === 'http:') return LOOPBACK_HOSTS.has(u.hostname);
    return false;
  } catch {
    return false;
  }
}

function resolveSnowlumaLauncher(cfg) {
  const fromEnv = String(process.env.SNOWLUMA_LAUNCHER || '').trim();
  if (fromEnv) return fromEnv;
  const configured = String(cfg?.snowluma?.launcherPath || '').trim();
  if (configured) return configured;
  const homeDir = String(cfg?.snowluma?.homeDir || '').trim();
  if (homeDir) return path.join(homeDir, 'launcher.bat');
  return '';
}

function isRegularFile(filePath) {
  try {
    return Boolean(filePath) && fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseSnowlumaWebuiUrl(raw, allowedSchemes) {
  if (typeof raw !== 'string' || CONTROL_RE.test(raw)) return null;
  const text = raw.trim();
  if (!text) return null;
  const match = /^(https?):\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(text);
  if (!match) return null;
  const scheme = match[1];
  if (!allowedSchemes.includes(scheme)) return null;
  if (match[2].length > 1 && match[2].startsWith('0')) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { scheme, port, url: `${scheme}://127.0.0.1:${port}` };
}

export function readSnowlumaRuntimeMeta(homeDir) {
  const fallback = { webuiPort: DEFAULT_SNOWLUMA_WEBUI_PORT, webuiTls: false, hookAutoLoad: null };
  if (typeof homeDir !== 'string' || !homeDir.trim()) return fallback;
  try {
    const file = path.join(homeDir.trim(), 'config', 'runtime.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > SNOWLUMA_RUNTIME_META_MAX_BYTES) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const webuiPort = Number.isInteger(parsed.webuiPort) && parsed.webuiPort >= 1 && parsed.webuiPort <= 65535
      ? parsed.webuiPort
      : DEFAULT_SNOWLUMA_WEBUI_PORT;
    return {
      webuiPort,
      webuiTls: parsed?.webuiTls?.enabled === true,
      hookAutoLoad: typeof parsed?.hookAutoLoad === 'boolean' ? parsed.hookAutoLoad : null,
    };
  } catch {
    return fallback;
  }
}

export function resolveSnowlumaWebuiUrl(cfg, homeDir, meta) {
  const configured = cfg?.snowluma?.webuiUrl;
  const hasConfigured = typeof configured === 'string'
    ? configured.trim() !== ''
    : (configured !== undefined && configured !== null && String(configured).trim() !== '');
  if (hasConfigured) {
    const parsed = parseSnowlumaWebuiUrl(configured, meta?.webuiTls === true ? ['http', 'https'] : ['http']);
    return parsed ? parsed.url : '';
  }
  const dir = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!dir) return '';
  const port = Number.isInteger(meta?.webuiPort) && meta.webuiPort >= 1 && meta.webuiPort <= 65535
    ? meta.webuiPort
    : DEFAULT_SNOWLUMA_WEBUI_PORT;
  const scheme = meta?.webuiTls === true ? 'https' : 'http';
  return `${scheme}://127.0.0.1:${port}`;
}

export function probeLoopbackPort(port, timeoutMs = SNOWLUMA_WEBUI_PROBE_TIMEOUT_MS) {
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) return Promise.resolve(false);
  const rawTimeout = Number(timeoutMs);
  const limit = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.trunc(rawTimeout), SNOWLUMA_WEBUI_PROBE_TIMEOUT_MS)
    : SNOWLUMA_WEBUI_PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket?.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), limit);
    try {
      socket = net.connect({ host: '127.0.0.1', port: targetPort });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('timeout', () => finish(false));
      socket.setTimeout?.(limit);
    } catch {
      finish(false);
    }
  });
}

function cleanToken(value, maxLength) {
  if (typeof value !== 'string' || CONTROL_RE.test(value)) return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return '';
  return trimmed;
}

function normalizeModelList(input) {
  if (!Array.isArray(input)) return [];
  const output = [];
  const seen = new Set();
  for (const item of input) {
    if (typeof item !== 'string' || CONTROL_RE.test(item)) continue;
    const value = item.trim();
    if (!value || value.length > MAX_MODEL_LENGTH || seen.has(value)) continue;
    seen.add(value);
    output.push(value);
    if (output.length >= MAX_PROVIDER_MODELS) break;
  }
  return output;
}

function normalizeStandaloneSelection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  if (source !== 'dsh' && source !== 'provider') return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!provider || !model) return null;
  const reasoningEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : '';
  return { source, provider, model, reasoningEffort };
}

function normalizeCatalogGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  const groups = [];
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) continue;
    const id = typeof rawGroup.id === 'string' ? rawGroup.id.trim() : '';
    if (!id) continue;
    const name = typeof rawGroup.name === 'string' && rawGroup.name.trim() ? rawGroup.name.trim() : id;
    const models = [];
    for (const rawModel of Array.isArray(rawGroup.models) ? rawGroup.models : []) {
      if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) continue;
      const modelId = typeof rawModel.id === 'string' ? rawModel.id.trim() : '';
      if (!modelId) continue;
      const modelName = typeof rawModel.name === 'string' && rawModel.name.trim() ? rawModel.name.trim() : modelId;
      const rawReasoning = rawModel.reasoning && typeof rawModel.reasoning === 'object' && !Array.isArray(rawModel.reasoning)
        ? rawModel.reasoning
        : {};
      const defaultEffort = typeof rawReasoning.defaultEffort === 'string' ? rawReasoning.defaultEffort.trim() : '';
      const efforts = [];
      for (const rawEffort of Array.isArray(rawReasoning.efforts) ? rawReasoning.efforts : []) {
        if (!rawEffort || typeof rawEffort !== 'object' || Array.isArray(rawEffort)) continue;
        const effortId = typeof rawEffort.id === 'string' ? rawEffort.id.trim() : '';
        if (!effortId) continue;
        efforts.push({
          id: effortId,
          name: typeof rawEffort.name === 'string' && rawEffort.name.trim() ? rawEffort.name.trim() : effortId,
          description: typeof rawEffort.description === 'string' ? rawEffort.description.trim() : '',
        });
      }
      models.push({ id: modelId, name: modelName, reasoning: { defaultEffort, efforts } });
    }
    groups.push({ id, name, models });
  }
  return groups;
}

function buildFallbackCatalogGroup(provider, model, reasoningEffort) {
  const groupId = provider || DEFAULT_DSH_PROVIDER;
  const currentModel = model || DEFAULT_DSH_MODEL;
  const modelIds = [];
  const seen = new Set();
  for (const id of [currentModel, 'deepseek-flash', 'deepseek-v4-pro']) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    modelIds.push(id);
  }
  const defaultEffort = REASONING_EFFORT_OPTIONS.includes(reasoningEffort) ? reasoningEffort : DEFAULT_DSH_EFFORT;
  const models = modelIds.map((id) => ({
    id,
    name: FALLBACK_MODEL_NAMES[id] || id,
    reasoning: {
      defaultEffort,
      efforts: FALLBACK_EFFORTS.map((effort) => ({ ...effort })),
    },
  }));
  return { id: groupId, name: groupId, models };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`timeout:${label}`), { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function clampSnowlumaTail(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const parts = (trailingNewline ? normalized.slice(0, -1) : normalized).split('\n');
  const kept = parts.length > 12 ? parts.slice(-12) : parts;
  let output = kept.join('\n') + (trailingNewline ? '\n' : '');
  if (Buffer.byteLength(output, 'utf8') > 2048) {
    output = Buffer.from(output, 'utf8').subarray(-2048).toString('utf8');
  }
  return output;
}

function sanitizeSnowlumaOutput(text) {
  const redacted = String(text ?? '')
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, (match) => (/^[0-9]+$/.test(match) ? '<NUM>' : '<TOK>'))
    .replace(/[0-9]{6,}/g, '<NUM>');
  return clampSnowlumaTail(redacted).trim();
}

function rewriteEmbedCsp(rawValue, consolePort) {
  const ancestor = `frame-ancestors http://127.0.0.1:${consolePort}`;
  const rewriteOne = (policy) => {
    const text = String(policy || '').trim();
    if (!text) return ancestor;
    const directives = text.split(';').map((item) => item.trim()).filter(Boolean);
    let replaced = false;
    const next = directives.map((directive) => {
      if (/^frame-ancestors(?:\s|$)/i.test(directive)) {
        replaced = true;
        return ancestor;
      }
      return directive;
    });
    if (!replaced) next.push(ancestor);
    return next.join('; ');
  };
  return Array.isArray(rawValue) ? rawValue.map(rewriteOne) : rewriteOne(rawValue);
}

function normalizeSetCookies(value) {
  if (!value) return [];
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [String(value)];
}

function mergeSetCookies(existing, extra) {
  const merged = [...normalizeSetCookies(existing)];
  const seen = new Set(merged.map((c) => c.split(';', 1)[0]));
  for (const cookie of normalizeSetCookies(extra)) {
    const nameVal = cookie.split(';', 1)[0];
    if (!seen.has(nameVal)) {
      seen.add(nameVal);
      merged.push(cookie);
    }
  }
  return merged;
}

function injectSnowlumaSessionScript(html, sessionToken) {
  const safeJson = JSON.stringify(String(sessionToken))
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const script = `<script>(function(){try{localStorage.setItem("snowluma_token",${safeJson});}catch(e){}})();</script>`;
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (!headMatch) return script + html;
  const insertAt = headMatch.index + headMatch[0].length;
  return html.slice(0, insertAt) + script + html.slice(insertAt);
}

function readStreamLimited(stream, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    stream.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish({ overflow: true, chunks, buffer: null });
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => finish({ overflow: false, chunks, buffer: Buffer.concat(chunks) }));
    stream.on('error', () => finish({ overflow: false, error: true, chunks, buffer: null }));
  });
}

function parseLoopbackHttpPort(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !LOOPBACK_HOSTS.has(u.hostname)) return 0;
    if (u.port) {
      const p = Number(u.port);
      return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : 0;
    }
    return u.protocol === 'https:' ? 443 : 80;
  } catch {
    return 0;
  }
}

function listenLoopbackWithPreferred(server, preferredPort) {
  const tryListen = (port) => new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  if (Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535) {
    return tryListen(preferredPort).catch((err) => {
      if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') return tryListen(0);
      throw err;
    });
  }
  return tryListen(0);
}

function verifySnowlumaSession(snowPort, token) {
  if (!token) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: snowPort,
      method: 'GET',
      path: '/api/status',
      headers: { 'x-snowluma-token': token, accept: 'application/json', 'accept-encoding': 'identity' },
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.setTimeout(SNOWLUMA_AUTH_TIMEOUT_MS, () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function exchangeSnowlumaSession(snowPort, password) {
  const payload = Buffer.from(JSON.stringify({ password }), 'utf8');
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: snowPort,
      method: 'POST',
      path: '/api/login',
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        'accept-encoding': 'identity',
        host: `127.0.0.1:${snowPort}`,
        origin: `http://127.0.0.1:${snowPort}`,
      },
    }, (res) => {
      readStreamLimited(res, SNOWLUMA_LOGIN_RES_MAX_BYTES).then((read) => {
        if (read.overflow || read.error || !read.buffer) {
          resolve({ ok: false, invalidPassword: false });
          return;
        }
        if (res.statusCode === 401) {
          resolve({ ok: false, invalidPassword: true });
          return;
        }
        if (res.statusCode !== 200) {
          resolve({ ok: false, invalidPassword: false });
          return;
        }
        let json = null;
        try { json = JSON.parse(read.buffer.toString('utf8')); } catch { json = null; }
        const token = typeof json?.token === 'string' ? json.token : '';
        if (json?.success === true && json.needsTotp !== true && token && token.length <= 512 && !CONTROL_RE.test(token)) {
          resolve({ ok: true, token, cookies: normalizeSetCookies(res.headers['set-cookie']) });
          return;
        }
        resolve({ ok: false, invalidPassword: false });
      });
    });
    req.setTimeout(SNOWLUMA_AUTH_TIMEOUT_MS, () => { req.destroy(); resolve({ ok: false, invalidPassword: false }); });
    req.on('error', () => resolve({ ok: false, invalidPassword: false }));
    req.end(payload);
  });
}

function logoutSnowlumaSession(snowPort, token) {
  if (!token) return Promise.resolve();
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: snowPort,
      method: 'POST',
      path: '/api/logout',
      headers: {
        'x-snowluma-token': token,
        'content-length': 0,
        host: `127.0.0.1:${snowPort}`,
        origin: `http://127.0.0.1:${snowPort}`,
      },
    }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.setTimeout(SNOWLUMA_LOGOUT_TIMEOUT_MS, () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
    req.end();
  });
}

export function snowlumaPhase({ connected, configured, webuiReady, managedPid, lastExitCode, lastError }) {
  if (connected === true) return 'connected';
  if (!configured) return 'unconfigured';
  if (webuiReady === true) return 'awaiting-login';
  if (managedPid) return 'starting';
  if ((Number.isInteger(lastExitCode) && lastExitCode !== 0) || lastError) return 'crashed';
  return 'standby';
}

export function createServicesRouteHandler({
  getCfg = () => ({}),
  getRoot = () => process.cwd(),
  getStateDir,
  getEngineKind = () => 'full',
  getConsolePort = () => 0,
  getStartedAt = () => Date.now(),
  isStorageReady = () => false,
  isDshReady = () => false,
  getDshProvider = () => '',
  getDshModel = () => '',
  getDshEffort = () => '',
  getDshCatalog,
  onSelectDshModel,
  snowlumaHealthSnapshot = () => ({ connected: false }),
  onSnowlumaHttpReachable,
  embedProxyPreferredPort,
  writeConfigFile,
  resetStandaloneRouter,
  getProviderList = () => [],
  spawnImpl = defaultSpawn,
  log = () => {},
  getTtsStatus = () => null,
  getSearchStatus = () => null,
  imapTestImpl = testImapConnection,
  imapUnreadImpl = fetchImapUnread,
  resyncFeatureSchedules = null,
  isEmergencyStop = () => false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const managedSnowluma = { child: null, pid: null, startedAt: 0, lastError: null, lastExitCode: null, lastExitAt: 0 };
  let embedProxy = null;
  let embedProxyPending = null;
  let lastUpdateCheck = null;

  const mobileSecretFile = () => path.join(stateDir(), 'mobile-channel-secret.json');
  function readMobileChannelConfig() {
    const file = mobileSecretFile();
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        return normalizeMobileChannelConfig(parsed);
      }
    } catch { /* fall through */ }
    return normalizeMobileChannelConfig(getCfg()?.mobileChannel || MOBILE_CHANNEL_DEFAULTS);
  }
  function saveMobileChannelConfig(nextCfg) {
    const dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = mobileSecretFile();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(nextCfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return nextCfg;
  }
  const mobileNotifier = createMobileChannelNotifier({ getConfig: readMobileChannelConfig, fetchImpl });

  function readCurrentPackageVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(getRoot(), 'package.json'), 'utf8'));
      return String(pkg?.version || '0.0.0');
    } catch {
      return '0.0.0';
    }
  }

  function resolveEmbedConsolePort() {
    const raw = Number(typeof getConsolePort === 'function' ? getConsolePort() : 0);
    if (Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
    const cfgPort = Number(getCfg()?.consolePort);
    if (Number.isInteger(cfgPort) && cfgPort >= 1 && cfgPort <= 65535) return cfgPort;
    return 3100;
  }

  function closeEmbedProxy() {
    const current = embedProxy;
    embedProxy = null;
    if (!current) return;
    try { process.removeListener('exit', current.onExit); } catch { /* ignore */ }
    try { current.server.closeAllConnections?.(); } catch { /* ignore */ }
    try { current.server.close(); } catch { /* ignore */ }
  }

  async function ensureSnowlumaSession(snowPort, proxyState) {
    if (proxyState.sessionPromise) return proxyState.sessionPromise;
    const promise = (async () => {
      const saved = readSnowlumaWebuiSecret(stateDir());
      if (!saved) return null;
      if (proxyState.sessionToken && await verifySnowlumaSession(snowPort, proxyState.sessionToken)) {
        return { token: proxyState.sessionToken, cookies: proxyState.sessionCookies };
      }
      const result = await exchangeSnowlumaSession(snowPort, saved);
      if (result.ok) {
        proxyState.sessionToken = result.token;
        proxyState.sessionCookies = result.cookies;
        return { token: result.token, cookies: result.cookies };
      }
      if (result.invalidPassword) {
        try { deleteSnowlumaWebuiSecret(stateDir()); } catch { /* ignore */ }
        proxyState.sessionToken = null;
        proxyState.sessionCookies = [];
        log('[services] 已记住的 SnowLuma 控制台令牌已失效，已自动清除，请重新输入一次');
      }
      return null;
    })();
    proxyState.sessionPromise = promise;
    try {
      return await promise;
    } finally {
      if (proxyState.sessionPromise === promise) proxyState.sessionPromise = null;
    }
  }

  function buildEmbedUpstreamHeaders(reqHeaders, snowPort, { forceIdentity = false, dropCacheHeaders = false, contentLength } = {}) {
    const upHeaders = { ...reqHeaders, host: `127.0.0.1:${snowPort}` };
    if (upHeaders.origin !== undefined) {
      upHeaders.origin = `http://127.0.0.1:${snowPort}`;
    }
    if (typeof upHeaders.referer === 'string' && upHeaders.referer) {
      try {
        const refUrl = new URL(upHeaders.referer);
        upHeaders.referer = `http://127.0.0.1:${snowPort}${refUrl.pathname}${refUrl.search}${refUrl.hash}`;
      } catch {
        delete upHeaders.referer;
      }
    }
    if (forceIdentity) upHeaders['accept-encoding'] = 'identity';
    if (dropCacheHeaders) {
      delete upHeaders['if-none-match'];
      delete upHeaders['if-modified-since'];
    }
    if (typeof contentLength === 'number') {
      delete upHeaders['transfer-encoding'];
      upHeaders['content-length'] = String(contentLength);
    }
    return upHeaders;
  }

  function buildEmbedResponseHeaders(srcHeaders, consolePort, { extraCookies = null, stripEncoding = false, contentLength, cacheControl } = {}) {
    const outHeaders = {};
    let hasCsp = false;
    for (const [rawKey, rawVal] of Object.entries(srcHeaders)) {
      const lower = rawKey.toLowerCase();
      if (lower === 'x-frame-options') continue;
      if (stripEncoding && lower === 'content-encoding') continue;
      if (lower === 'content-security-policy') {
        outHeaders[rawKey] = rewriteEmbedCsp(rawVal, consolePort);
        hasCsp = true;
        continue;
      }
      if (contentLength !== undefined && (lower === 'content-length' || lower === 'transfer-encoding')) continue;
      if (cacheControl !== undefined && lower === 'cache-control') continue;
      outHeaders[rawKey] = rawVal;
    }
    if (!hasCsp) {
      outHeaders['content-security-policy'] = `frame-ancestors http://127.0.0.1:${consolePort}`;
    }
    if (extraCookies && extraCookies.length) {
      outHeaders['set-cookie'] = mergeSetCookies(outHeaders['set-cookie'], extraCookies);
    }
    if (contentLength !== undefined) outHeaders['content-length'] = String(contentLength);
    if (cacheControl !== undefined) outHeaders['cache-control'] = cacheControl;
    return outHeaders;
  }

  async function ensureEmbedProxy(snowPort) {
    if (embedProxy && embedProxy.targetPort === snowPort && embedProxy.server.listening) {
      return embedProxy;
    }
    if (embedProxyPending) {
      await embedProxyPending.promise.catch(() => {});
      if (embedProxy && embedProxy.targetPort === snowPort && embedProxy.server.listening) {
        return embedProxy;
      }
    }
    if (embedProxy) closeEmbedProxy();
    const pending = { targetPort: snowPort, promise: null };
    pending.promise = (async () => {
      const proxyState = {
        server: null,
        port: 0,
        targetPort: snowPort,
        onExit: null,
        sessionToken: null,
        sessionCookies: [],
        sessionPromise: null,
      };
      const sendBadGateway = (res) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('SnowLuma 网关暂不可达');
        } else {
          try { res.destroy(); } catch { /* ignore */ }
        }
      };
      const streamProxy = (req, res, { prefetchedChunks = null, onResponseStatus = null } = {}) => {
        const upHeaders = buildEmbedUpstreamHeaders(req.headers, snowPort);
        const upReq = http.request({
          host: '127.0.0.1',
          port: snowPort,
          method: req.method,
          path: req.url || '/',
          headers: upHeaders,
        }, (upRes) => {
          const outHeaders = buildEmbedResponseHeaders(upRes.headers, resolveEmbedConsolePort());
          if (typeof onResponseStatus === 'function') {
            try { onResponseStatus(upRes.statusCode || 0); } catch { /* ignore */ }
          }
          res.writeHead(upRes.statusCode || 502, outHeaders);
          upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
          upRes.pipe(res);
        });
        upReq.on('error', () => sendBadGateway(res));
        req.on('error', () => { try { upReq.destroy(); } catch { /* ignore */ } });
        res.on('close', () => { if (!res.writableEnded) try { upReq.destroy(); } catch { /* ignore */ } });
        if (prefetchedChunks && prefetchedChunks.length) {
          for (const chunk of prefetchedChunks) upReq.write(chunk);
        }
        req.pipe(upReq);
      };
      const server = http.createServer((req, res) => {
        const expectedHost = `127.0.0.1:${proxyState.port}`;
        if (String(req.headers.host || '') !== expectedHost) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const method = String(req.method || 'GET').toUpperCase();
        let pathname = '/';
        try {
          pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        } catch {
          pathname = '/';
        }

        // Case 1 & 2: 登录 / 改密 —— 透明捕获并记住 SnowLuma 控制台令牌（不含 2FA 临时验证）。
        if (method === 'POST' && (pathname === '/api/login' || pathname === '/api/auth/change-password')) {
          readStreamLimited(req, SNOWLUMA_LOGIN_REQ_MAX_BYTES).then((reqRead) => {
            if (reqRead.error) { sendBadGateway(res); return; }
            if (reqRead.overflow || !reqRead.buffer) {
              streamProxy(req, res, { prefetchedChunks: reqRead.chunks });
              return;
            }
            const upHeaders = buildEmbedUpstreamHeaders(req.headers, snowPort, {
              forceIdentity: true,
              contentLength: reqRead.buffer.length,
            });
            const upReq = http.request({
              host: '127.0.0.1',
              port: snowPort,
              method,
              path: req.url || '/',
              headers: upHeaders,
            }, (upRes) => {
              const consolePort = resolveEmbedConsolePort();
              const outHeaders = buildEmbedResponseHeaders(upRes.headers, consolePort);
              readStreamLimited(upRes, SNOWLUMA_LOGIN_RES_MAX_BYTES).then((resRead) => {
                if (resRead.error) { sendBadGateway(res); return; }
                if (resRead.overflow || !resRead.buffer) {
                  res.writeHead(upRes.statusCode || 502, outHeaders);
                  for (const chunk of resRead.chunks) res.write(chunk);
                  upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
                  upRes.pipe(res);
                  return;
                }
                if (upRes.statusCode === 200) {
                  let reqJson = null;
                  let resJson = null;
                  try { reqJson = JSON.parse(reqRead.buffer.toString('utf8')); } catch { reqJson = null; }
                  try { resJson = JSON.parse(resRead.buffer.toString('utf8')); } catch { resJson = null; }
                  if (pathname === '/api/login') {
                    const tok = typeof resJson?.token === 'string' ? resJson.token : '';
                    if (resJson?.success === true && resJson.needsTotp !== true && tok && tok.length <= 512 && !CONTROL_RE.test(tok)) {
                      proxyState.sessionToken = tok;
                      proxyState.sessionCookies = normalizeSetCookies(upRes.headers['set-cookie']);
                      if (!reqJson?.totp && !reqJson?.recoveryCode && typeof reqJson?.password === 'string' && reqJson.password.length > 0) {
                        try {
                          writeSnowlumaWebuiSecret(stateDir(), reqJson.password);
                          log('[services] 已记住 SnowLuma 控制台令牌（后续打开将自动登录）');
                        } catch { /* ignore */ }
                      }
                    }
                  } else if (pathname === '/api/auth/change-password') {
                    if (resJson?.success === true && typeof reqJson?.newPassword === 'string' && reqJson.newPassword.length > 0 && hasSnowlumaWebuiSecret(stateDir())) {
                      try {
                        writeSnowlumaWebuiSecret(stateDir(), reqJson.newPassword);
                      } catch { /* ignore */ }
                    }
                  }
                }
                const finalHeaders = buildEmbedResponseHeaders(upRes.headers, consolePort, {
                  stripEncoding: true,
                  contentLength: resRead.buffer.length,
                });
                res.writeHead(upRes.statusCode || 502, finalHeaders);
                res.end(resRead.buffer);
              });
            });
            upReq.on('error', () => sendBadGateway(res));
            res.on('close', () => { if (!res.writableEnded) try { upReq.destroy(); } catch { /* ignore */ } });
            upReq.end(reqRead.buffer);
          });
          return;
        }

        // Case 3: 退出登录 —— 同步清除已记住令牌与缓存会话。
        if (method === 'POST' && pathname === '/api/logout') {
          streamProxy(req, res, {
            onResponseStatus: (statusCode) => {
              if (statusCode >= 200 && statusCode < 300) {
                proxyState.sessionToken = null;
                proxyState.sessionCookies = [];
                try { deleteSnowlumaWebuiSecret(stateDir()); } catch { /* ignore */ }
              }
            },
          });
          return;
        }

        // Case 4: HTML 首页 —— 仅当已记住令牌时服务端换取临时会话并注入 localStorage（绝不注入明文密码）。
        const isHtmlNav = method === 'GET' && (
          pathname === '/'
          || pathname === '/index.html'
          || (!pathname.startsWith('/api/') && !pathname.startsWith('/assets/') && String(req.headers.accept || '').includes('text/html'))
        );
        if (isHtmlNav && hasSnowlumaWebuiSecret(stateDir())) {
          ensureSnowlumaSession(snowPort, proxyState).then((session) => {
            if (!session) {
              streamProxy(req, res);
              return;
            }
            const upHeaders = buildEmbedUpstreamHeaders(req.headers, snowPort, {
              forceIdentity: true,
              dropCacheHeaders: true,
            });
            const upReq = http.request({
              host: '127.0.0.1',
              port: snowPort,
              method,
              path: req.url || '/',
              headers: upHeaders,
            }, (upRes) => {
              const consolePort = resolveEmbedConsolePort();
              const contentType = String(upRes.headers['content-type'] || '');
              if (upRes.statusCode !== 200 || !/text\/html/i.test(contentType)) {
                const passthroughHeaders = buildEmbedResponseHeaders(upRes.headers, consolePort);
                res.writeHead(upRes.statusCode || 502, passthroughHeaders);
                upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
                upRes.pipe(res);
                return;
              }
              readStreamLimited(upRes, SNOWLUMA_HTML_MAX_BYTES).then((htmlRead) => {
                if (htmlRead.error) { sendBadGateway(res); return; }
                if (htmlRead.overflow || !htmlRead.buffer) {
                  const passthroughHeaders = buildEmbedResponseHeaders(upRes.headers, consolePort);
                  res.writeHead(upRes.statusCode || 502, passthroughHeaders);
                  for (const chunk of htmlRead.chunks) res.write(chunk);
                  upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
                  upRes.pipe(res);
                  return;
                }
                const injected = Buffer.from(
                  injectSnowlumaSessionScript(htmlRead.buffer.toString('utf8'), session.token),
                  'utf8',
                );
                const finalHeaders = buildEmbedResponseHeaders(upRes.headers, consolePort, {
                  extraCookies: session.cookies,
                  stripEncoding: true,
                  contentLength: injected.length,
                  cacheControl: 'no-store',
                });
                res.writeHead(200, finalHeaders);
                res.end(injected);
              });
            });
            upReq.on('error', () => sendBadGateway(res));
            res.on('close', () => { if (!res.writableEnded) try { upReq.destroy(); } catch { /* ignore */ } });
            upReq.end();
          }).catch(() => streamProxy(req, res));
          return;
        }

        streamProxy(req, res);
      });
      server.on('upgrade', (req, socket, head) => {
        const expectedHost = `127.0.0.1:${proxyState.port}`;
        if (String(req.headers.host || '') !== expectedHost) {
          try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch { socket.destroy(); }
          return;
        }
        const upstream = net.connect({ host: '127.0.0.1', port: snowPort });
        const destroyBoth = () => {
          try { upstream.destroy(); } catch { /* ignore */ }
          try { socket.destroy(); } catch { /* ignore */ }
        };
        upstream.on('error', destroyBoth);
        socket.on('error', destroyBoth);
        upstream.once('connect', () => {
          const lines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`];
          const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
          let sawHost = false;
          for (let i = 0; i + 1 < raw.length; i += 2) {
            const name = raw[i];
            const value = raw[i + 1];
            const lower = String(name).toLowerCase();
            if (lower === 'host') {
              lines.push(`Host: 127.0.0.1:${snowPort}`);
              sawHost = true;
            } else if (lower === 'origin') {
              lines.push(`Origin: http://127.0.0.1:${snowPort}`);
            } else {
              lines.push(`${name}: ${value}`);
            }
          }
          if (!sawHost) lines.push(`Host: 127.0.0.1:${snowPort}`);
          upstream.write(lines.join('\r\n') + '\r\n\r\n');
          if (head && head.length) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
      });
      const preferredPort = Number.isInteger(embedProxyPreferredPort)
        ? embedProxyPreferredPort
        : (snowPort === DEFAULT_SNOWLUMA_WEBUI_PORT ? DEFAULT_SNOWLUMA_EMBED_PROXY_PORT : 0);
      await listenLoopbackWithPreferred(server, preferredPort);
      server.unref?.();
      const addr = server.address();
      proxyState.server = server;
      proxyState.port = Number(addr?.port) || 0;
      proxyState.onExit = () => {
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        try { server.close(); } catch { /* ignore */ }
      };
      process.once('exit', proxyState.onExit);
      embedProxy = proxyState;
      return proxyState;
    })();
    embedProxyPending = pending;
    try {
      return await pending.promise;
    } finally {
      if (embedProxyPending === pending) embedProxyPending = null;
    }
  }

  function stateDir() {
    const custom = typeof getStateDir === 'function' ? getStateDir() : undefined;
    return custom || path.join(getRoot(), 'state');
  }

  function safeDepSnapshot(fn) {
    if (typeof fn !== 'function') return null;
    try { return fn() ?? null; } catch { return null; }
  }

  const managedStateFile = () => path.join(stateDir(), 'snowluma-managed.json');

  function persistManagedState() {
    try {
      const file = managedStateFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        pid: managedSnowluma.pid || null,
        startedAt: managedSnowluma.startedAt || 0,
        lastExitCode: managedSnowluma.lastExitCode ?? null,
        lastError: managedSnowluma.lastError || null,
        lastExitAt: managedSnowluma.lastExitAt || 0,
      }, null, 2) + '\n', 'utf8');
    } catch { /* 持久化失败不影响管理动作本身 */ }
  }

  function restoreManagedState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(managedStateFile(), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      managedSnowluma.lastExitCode = Number.isInteger(parsed.lastExitCode) ? parsed.lastExitCode : null;
      managedSnowluma.lastError = typeof parsed.lastError === 'string' && parsed.lastError ? parsed.lastError : null;
      managedSnowluma.lastExitAt = Number(parsed.lastExitAt) || 0;
      const pid = Number(parsed.pid);
      // 桥接重启后子进程句柄已丢失，但 detached 的 SnowLuma 可能仍活着：只恢复展示，不重复拉起。
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
        managedSnowluma.pid = pid;
        managedSnowluma.startedAt = Number(parsed.startedAt) || 0;
      }
    } catch { /* 无历史状态文件属正常情况 */ }
  }
  restoreManagedState();

  function refreshManagedPid() {
    if (managedSnowluma.pid && !isPidAlive(managedSnowluma.pid)) {
      managedSnowluma.child = null;
      managedSnowluma.pid = null;
      managedSnowluma.startedAt = 0;
      persistManagedState();
    }
    return managedSnowluma.pid;
  }

  let dshDefaultSnapshot = null;
  function resolveDshDefaults(cfg) {
    if (dshDefaultSnapshot) return dshDefaultSnapshot;
    const providerValue = (() => { try { return getDshProvider(); } catch { return ''; } })();
    const modelValue = (() => { try { return getDshModel(); } catch { return ''; } })();
    const effortValue = (() => { try { return getDshEffort(); } catch { return ''; } })();
    const provider = String(providerValue || cfg?.dsh?.provider || DEFAULT_DSH_PROVIDER).trim() || DEFAULT_DSH_PROVIDER;
    const model = String(modelValue || cfg?.dsh?.model || DEFAULT_DSH_MODEL).trim() || DEFAULT_DSH_MODEL;
    const reasoningEffort = String(effortValue || cfg?.dsh?.reasoningEffort || DEFAULT_DSH_EFFORT).trim() || DEFAULT_DSH_EFFORT;
    dshDefaultSnapshot = { provider, model, reasoningEffort };
    return dshDefaultSnapshot;
  }

  function describeProviders(cfg) {
    const secrets = readProviderSecrets(stateDir());
    const rawList = (() => {
      try {
        const list = getProviderList();
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    })();
    const cfgById = new Map();
    if (Array.isArray(cfg?.providers)) {
      for (const p of cfg.providers) {
        if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
        const id = typeof p.id === 'string' ? p.id.trim() : '';
        if (id) cfgById.set(id, p);
      }
    }
    const sourceItems = [];
    if (rawList.length > 0) {
      for (const item of rawList) sourceItems.push({ item, conf: null, id: '' });
    } else {
      const seen = new Set();
      const pushCfg = (conf) => {
        const id = typeof conf?.id === 'string' ? conf.id.trim() : '';
        if (!id || seen.has(id)) return;
        seen.add(id);
        sourceItems.push({ item: null, conf, id });
      };
      for (const conf of cfgById.values()) pushCfg(conf);
      if (!seen.has('deepseek') &&
          ((typeof process.env.DEEPSEEK_API_KEY === 'string' && process.env.DEEPSEEK_API_KEY.trim()) || secrets.deepseek)) {
        pushCfg({ id: 'deepseek', kind: 'openai-compat', baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY' });
      }
      if (!seen.has('openai') &&
          ((typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim()) || secrets.openai)) {
        pushCfg({
          id: 'openai',
          kind: 'openai-compat',
          baseUrl: String(process.env.OPENAI_BASE_URL || 'https://api.openai.com').trim(),
          defaultModel: String(process.env.OPENAI_MODEL || 'gpt-4o-mini').trim(),
          apiKeyEnv: 'OPENAI_API_KEY',
        });
      }
      if (!seen.has('ollama') && cfg?.standaloneOllama?.enabled === true) {
        pushCfg({
          id: 'ollama',
          kind: 'ollama',
          baseUrl: String(cfg.standaloneOllama.baseUrl || 'http://127.0.0.1:11434').trim(),
          defaultModel: String(cfg.standaloneOllama.model || 'qwen2.5:7b').trim(),
        });
      }
    }
    const output = [];
    const seenIds = new Set();
    for (const row of sourceItems) {
      const item = row.item && typeof row.item === 'object' && !Array.isArray(row.item) ? row.item : {};
      const itemId = typeof item.id === 'string' ? item.id.trim() : '';
      const conf = row.conf || cfgById.get(itemId) || {};
      const id = String(row.id || itemId || conf.id || '').trim();
      if (!id || seenIds.has(id)) continue;
      const kind = String(item.kind || conf.kind || 'openai-compat').trim() || 'openai-compat';
      if (id === 'dsh' || kind === 'dsh') continue;
      seenIds.add(id);
      const local = kind === 'ollama' || item.local === true || conf.local === true;
      const hasVault = Boolean(secrets[id]);
      const envName = typeof conf.apiKeyEnv === 'string' ? conf.apiKeyEnv.trim() : '';
      const hasEnv = Boolean(envName && typeof process.env[envName] === 'string' && process.env[envName].trim());
      const configured = typeof item.configured === 'boolean'
        ? item.configured
        : (local || hasVault || hasEnv);
      const keySource = local ? 'none' : (hasVault ? 'vault' : (configured ? 'env' : 'none'));
      let baseUrl = typeof item.baseUrl === 'string' && item.baseUrl.trim()
        ? item.baseUrl.trim()
        : (typeof conf.baseUrl === 'string' ? conf.baseUrl.trim() : '');
      if (!baseUrl) {
        if (id === 'deepseek') baseUrl = 'https://api.deepseek.com';
        else if (id === 'openai') baseUrl = String(process.env.OPENAI_BASE_URL || 'https://api.openai.com').trim();
        else if (id === 'ollama') baseUrl = String(cfg?.standaloneOllama?.baseUrl || 'http://127.0.0.1:11434').trim();
      }
      const defaultModel = String(item.defaultModel || conf.defaultModel || '').trim();
      const modelsSource = Array.isArray(item.models) ? item.models : conf.models;
      output.push({
        id,
        kind,
        local,
        configured,
        baseUrl,
        defaultModel,
        models: normalizeModelList(modelsSource),
        keySource,
      });
    }
    return output;
  }

  function buildLlmStatus(cfg) {
    const dshReady = Boolean(isDshReady());
    const dshDefault = resolveDshDefaults(cfg);
    const providers = describeProviders(cfg);
    const ready = dshReady || providers.some((provider) => provider.configured === true);
    const explicit = normalizeStandaloneSelection(cfg?.standaloneModel);
    let active;
    if (explicit) {
      if (explicit.source === 'dsh') {
        active = {
          source: 'dsh',
          provider: explicit.provider,
          model: explicit.model,
          reasoningEffort: explicit.reasoningEffort || dshDefault.reasoningEffort || '',
        };
      } else {
        active = {
          source: 'provider',
          provider: explicit.provider,
          model: explicit.model,
          reasoningEffort: explicit.reasoningEffort || '',
        };
      }
    } else {
      const configured = providers.find((provider) => provider.configured === true);
      if (dshReady && !configured) {
        active = { source: 'dsh', ...dshDefault };
      } else if (configured) {
        active = {
          source: 'provider',
          provider: configured.id,
          model: configured.defaultModel || configured.models[0] || '',
          reasoningEffort: '',
        };
      } else if (dshReady) {
        active = { source: 'dsh', ...dshDefault };
      } else if (providers[0]) {
        active = {
          source: 'provider',
          provider: providers[0].id,
          model: providers[0].defaultModel || providers[0].models[0] || '',
          reasoningEffort: '',
        };
      } else {
        active = { source: 'none', provider: '', model: '', reasoningEffort: '' };
      }
    }
    return { ready, active, dshDefault, providers };
  }

  function buildBaseStatus(cfg = getCfg() || {}) {
    const launcher = resolveSnowlumaLauncher(cfg);
    const launcherExists = Boolean(launcher && LAUNCHER_EXT_RE.test(launcher) && isRegularFile(launcher));
    const configuredHomeDir = typeof cfg?.snowluma?.homeDir === 'string' ? cfg.snowluma.homeDir.trim() : '';
    const homeDir = configuredHomeDir || (launcher ? path.dirname(launcher) : '');
    const runtimeMeta = readSnowlumaRuntimeMeta(homeDir);
    const webuiUrl = resolveSnowlumaWebuiUrl(cfg, homeDir, runtimeMeta);
    const managedPid = refreshManagedPid();
    const snowHealth = snowlumaHealthSnapshot() || {};
    if (snowHealth.connected === true) {
      managedSnowluma.lastError = null;
      managedSnowluma.lastExitCode = null;
    }
    const startedAt = Number(getStartedAt()) || Date.now();
    const llm = buildLlmStatus(cfg);
    const dshDefault = llm.dshDefault;
    return {
      ok: true,
      bridge: {
        engine: String(getEngineKind() || 'full'),
        pid: process.pid,
        port: Number(getConsolePort()) || 0,
        uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
        storageReady: Boolean(isStorageReady()),
      },
      ui: {
        appearanceMode: normalizeAppearanceMode(cfg?.ui?.appearanceMode),
      },
      snowluma: {
        connected: snowHealth.connected === true,
        configured: Boolean(launcher),
        launcherExists,
        managed: Boolean(managedPid),
        managedPid: managedPid || null,
        wsUrl: String(cfg?.snowluma?.wsUrl || 'ws://127.0.0.1:3001'),
        httpUrl: String(cfg?.snowluma?.httpUrl || 'http://127.0.0.1:3000'),
        webuiUrl,
        webuiReady: false,
        webuiTokenRemembered: hasSnowlumaWebuiSecret(stateDir()),
        hookAutoLoad: runtimeMeta.hookAutoLoad,
        autoStart: cfg?.snowluma?.autoStart === true,
        lastError: managedSnowluma.lastError || null,
        lastExitCode: managedSnowluma.lastExitCode ?? null,
        lastExitAt: managedSnowluma.lastExitAt || null,
        phase: snowlumaPhase({
          connected: snowHealth.connected === true,
          configured: Boolean(launcher),
          webuiReady: false,
          managedPid,
          lastExitCode: managedSnowluma.lastExitCode,
          lastError: managedSnowluma.lastError,
        }),
      },
      dsh: {
        ready: Boolean(isDshReady()),
        provider: dshDefault.provider,
        model: dshDefault.model,
        reasoningEffort: dshDefault.reasoningEffort,
      },
      llm,
    };
  }

  async function resolveDshCatalog(dsh) {
    let provided = null;
    if (typeof getDshCatalog === 'function') {
      try {
        provided = await withTimeout(Promise.resolve().then(() => getDshCatalog()), DSH_CATALOG_TIMEOUT_MS, 'dsh-catalog');
      } catch {
        provided = null;
      }
    }
    const rawGroups = provided?.groups ?? (Array.isArray(provided) ? provided : []);
    const groups = normalizeCatalogGroups(rawGroups);
    if (groups.length > 0 && provided?.source !== 'fallback') {
      return { source: 'dsh', groups };
    }
    if (groups.length > 0 && provided?.source === 'fallback') {
      return { source: 'fallback', groups };
    }
    return {
      source: 'fallback',
      groups: [buildFallbackCatalogGroup(dsh.provider, dsh.model, dsh.reasoningEffort)],
    };
  }

  async function buildStatus() {
    const cfg = getCfg() || {};
    const base = buildBaseStatus(cfg);
    const webuiPort = parseSnowlumaWebuiUrl(base.snowluma.webuiUrl, ['http', 'https'])?.port || 0;
    const [catalog, webuiReady] = await Promise.all([
      resolveDshCatalog(base.dsh),
      webuiPort > 0 ? probeLoopbackPort(webuiPort, SNOWLUMA_WEBUI_PROBE_TIMEOUT_MS) : Promise.resolve(false),
    ]);
    if (!base.snowluma.connected && webuiReady && typeof onSnowlumaHttpReachable === 'function') {
      const httpPort = parseLoopbackHttpPort(base.snowluma.httpUrl);
      if (httpPort > 0 && await probeLoopbackPort(httpPort, 150)) {
        try { onSnowlumaHttpReachable(); } catch { /* ignore */ }
      }
    }
    return {
      ...base,
      tts: safeDepSnapshot(getTtsStatus),
      search: safeDepSnapshot(getSearchStatus),
      snowluma: {
        ...base.snowluma,
        webuiReady,
        phase: snowlumaPhase({
          connected: base.snowluma.connected,
          configured: base.snowluma.configured,
          webuiReady,
          managedPid: base.snowluma.managedPid,
          lastExitCode: base.snowluma.lastExitCode,
          lastError: base.snowluma.lastError,
        }),
      },
      dsh: {
        ...base.dsh,
        catalogSource: catalog.source,
        catalogGroups: catalog.groups,
      },
    };
  }

  function persistCfg(nextCfg) {
    if (typeof writeConfigFile !== 'function') {
      throw Object.assign(new Error('当前模式不支持写入配置'), { statusCode: 503 });
    }
    writeConfigFile(nextCfg);
  }

  function stopManagedSnowluma() {
    const pid = refreshManagedPid();
    if (!pid) return { ok: true, status: 'not-running', note: '当前没有由本应用托管的 SnowLuma 进程' };
    try {
      if (process.platform === 'win32') {
        const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer?.unref?.();
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {
      // 进程可能已自行退出
    }
    log(`[services] 托管 SnowLuma 已停止：pid=${pid}`);
    managedSnowluma.child = null;
    managedSnowluma.pid = null;
    managedSnowluma.startedAt = 0;
    persistManagedState();
    return { ok: true, status: 'stopped', note: '已停止托管 SnowLuma' };
  }

  async function startSnowluma() {
    const cfg = getCfg() || {};
    const snowHealth = snowlumaHealthSnapshot() || {};
    if (snowHealth.connected === true) {
      managedSnowluma.lastError = null;
      managedSnowluma.lastExitCode = null;
      return { statusCode: 200, body: { ok: true, status: 'already-connected', note: 'SnowLuma 已在线' } };
    }
    const existingPid = refreshManagedPid();
    if (existingPid) {
      return { statusCode: 200, body: { ok: true, status: 'already-running', pid: existingPid, note: '托管 SnowLuma 已在运行' } };
    }
    const launcher = resolveSnowlumaLauncher(cfg);
    if (!launcher || !LAUNCHER_EXT_RE.test(launcher) || !isRegularFile(launcher)) {
      return { statusCode: 400, body: { ok: false, error: '未配置有效的 SnowLuma 启动路径，请先填写 launcher.bat 路径' } };
    }
    const homeDir = path.dirname(launcher);
    const env = { ...process.env };
    for (const key of PROXY_KEYS) delete env[key];
    env.NO_PROXY = '*';
    env.no_proxy = '*';
    const existingPath = env.PATH ?? env.Path ?? env.path ?? '';
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') delete env[key];
    }
    env.PATH = `${homeDir}${path.delimiter}${existingPath}`;
    const isScript = /\.(bat|cmd)$/i.test(launcher);
    const directNode = isScript && isRegularFile(path.join(homeDir, 'node.exe')) && isRegularFile(path.join(homeDir, 'index.mjs'));
    managedSnowluma.lastError = null;
    managedSnowluma.lastExitCode = null;
    managedSnowluma.lastExitAt = 0;
    let outputTail = '';
    const appendOutput = (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
      if (!text) return;
      outputTail = clampSnowlumaTail((outputTail + text).replace(/\r\n?/g, '\n'));
    };
    let child;
    try {
      child = directNode
        ? spawnImpl(path.join(homeDir, 'node.exe'), ['./index.mjs'], {
          cwd: homeDir,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
        : spawnImpl(
          isScript ? 'cmd.exe' : launcher,
          isScript ? ['/c', launcher] : [],
          {
            cwd: homeDir,
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
    } catch {
      return { statusCode: 500, body: { ok: false, error: '启动 SnowLuma 失败，请检查启动脚本路径' } };
    }
    if (!child || !child.pid) {
      return { statusCode: 500, body: { ok: false, error: '启动 SnowLuma 失败，请检查启动脚本路径' } };
    }
    managedSnowluma.child = child;
    managedSnowluma.pid = child.pid;
    managedSnowluma.startedAt = Date.now();
    persistManagedState();
    log(`[services] SnowLuma 启动已请求：pid=${child.pid} 方式=${directNode ? '内置 node 直启' : '启动脚本'}`);
    const capture = (stream) => {
      if (!stream || typeof stream.on !== 'function') return;
      try { stream.setEncoding?.('utf8'); } catch { /* ignore */ }
      stream.on('data', appendOutput);
      try { stream.unref?.(); } catch { /* ignore */ }
    };
    try { capture(child.stdout); } catch { /* ignore */ }
    try { capture(child.stderr); } catch { /* ignore */ }
    try {
      const onExit = (code, signal) => {
        if (managedSnowluma.child !== child) return;
        managedSnowluma.child = null;
        managedSnowluma.pid = null;
        managedSnowluma.startedAt = 0;
        managedSnowluma.lastExitAt = Date.now();
        const tail = sanitizeSnowlumaOutput(outputTail);
        if (Number.isInteger(code)) {
          managedSnowluma.lastExitCode = code;
          if (code !== 0) {
            managedSnowluma.lastError = tail || 'SnowLuma 进程异常退出';
          }
        } else if (typeof signal === 'string' && signal) {
          managedSnowluma.lastExitCode = null;
        }
        log(`[services] SnowLuma 退出：code=${code ?? 'null'} signal=${signal || '无'}${tail ? ` 尾部=${tail}` : ''}`);
        persistManagedState();
      };
      if (typeof child.once === 'function') child.once('exit', onExit);
      else if (typeof child.on === 'function') child.on('exit', onExit);
    } catch { /* ignore */ }
    child.unref?.();
    return {
      statusCode: 200,
      body: { ok: true, status: 'started', pid: child.pid, note: '已请求启动；就绪后点「打开 QQ 网关登录」在网关界面登录/挂载 QQ' },
    };
  }

  async function maybeAutoStartSnowluma() {
    const cfg = getCfg() || {};
    if (cfg?.snowluma?.autoStart !== true) return { ok: true, skipped: true };
    if (process.env.WHALE_DISABLE_AUTOSTART_SNOWLUMA === '1') return { ok: true, skipped: true };
    const launcher = resolveSnowlumaLauncher(cfg);
    const launcherExists = Boolean(launcher && LAUNCHER_EXT_RE.test(launcher) && isRegularFile(launcher));
    if (!launcherExists) return { ok: true, skipped: true };
    const snowHealth = snowlumaHealthSnapshot() || {};
    if (snowHealth.connected === true) {
      managedSnowluma.lastError = null;
      managedSnowluma.lastExitCode = null;
      return { ok: true, skipped: true };
    }
    if (refreshManagedPid()) return { ok: true, skipped: true };
    // 桥接重启后 detached SnowLuma 可能仍在线：先探测既有实例，避免拉起第二份。
    // 仅在确有运行时元数据或显式 webuiUrl 时探测，避免无配置环境误探默认端口。
    const homeDir = path.dirname(launcher);
    const hasRuntimeMeta = isRegularFile(path.join(homeDir, 'config', 'runtime.json'));
    const explicitWebui = typeof cfg?.snowluma?.webuiUrl === 'string' && cfg.snowluma.webuiUrl.trim() !== '';
    if (hasRuntimeMeta || explicitWebui) {
      const runtimeMeta = readSnowlumaRuntimeMeta(homeDir);
      const webuiUrl = resolveSnowlumaWebuiUrl(cfg, homeDir, runtimeMeta);
      const webuiPort = parseSnowlumaWebuiUrl(webuiUrl, ['http', 'https'])?.port || 0;
      if (webuiPort > 0 && await probeLoopbackPort(webuiPort, SNOWLUMA_WEBUI_PROBE_TIMEOUT_MS)) {
        log('[services] SnowLuma autoStart 跳过：检测到既有实例 WebUI 已在线');
        return { ok: true, skipped: true };
      }
    }
    const result = await startSnowluma();
    return result.body;
  }

  function sanitizeMailAccount(account) {
    return {
      alias: account.alias,
      provider: account.provider,
      host: account.host,
      port: account.port,
      address: account.address,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };
  }

  async function handle({ req, url, readBody, sendJson }) {
    const method = req?.method;
    const pathname = url?.pathname || '';

    if (method === 'GET' && pathname === '/api/services/status') {
      sendJson(await buildStatus());
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/ui/appearance') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      if (typeof body.mode !== 'string' || !APPEARANCE_MODES.has(body.mode.trim())) {
        sendJson({ ok: false, error: 'mode 必须是 standard 或 minimal' }, 400);
        return true;
      }
      const mode = body.mode.trim();
      const cfg = getCfg() || {};
      const prevUi = cfg.ui && typeof cfg.ui === 'object' && !Array.isArray(cfg.ui) ? cfg.ui : {};
      cfg.ui = { ...prevUi, appearanceMode: mode };
      persistCfg(cfg);
      sendJson({
        ok: true,
        ui: { appearanceMode: mode },
        note: mode === 'standard' ? '已切换为标准模式（DeepSeek 深海星图）' : '已切换为简约模式',
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/start') {
      const result = await startSnowluma();
      sendJson(result.body, result.statusCode);
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/stop') {
      sendJson(stopManagedSnowluma());
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/embed') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      if (body.url !== undefined && body.url !== null && typeof body.url !== 'string') {
        sendJson({ ok: false, error: 'url 仅允许 http://127.0.0.1:<port>' }, 400);
        return true;
      }
      const cfg = getCfg() || {};
      const requested = typeof body.url === 'string' && body.url.trim()
        ? body.url.trim()
        : (buildBaseStatus(cfg).snowluma.webuiUrl || 'http://127.0.0.1:5099');
      const parsed = parseSnowlumaWebuiUrl(requested, ['http']);
      if (!parsed) {
        sendJson({ ok: false, error: '仅允许嵌入本机回环 SnowLuma 地址（http://127.0.0.1:<port>）' }, 400);
        return true;
      }
      let proxy;
      try {
        proxy = await ensureEmbedProxy(parsed.port);
      } catch {
        sendJson({ ok: false, error: '启动 SnowLuma 嵌入代理失败' }, 500);
        return true;
      }
      sendJson({
        ok: true,
        embedUrl: `http://127.0.0.1:${proxy.port}/`,
        directUrl: `http://127.0.0.1:${parsed.port}/`,
        webuiTokenRemembered: hasSnowlumaWebuiSecret(stateDir()),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/webui-token/clear') {
      const cleared = deleteSnowlumaWebuiSecret(stateDir());
      if (embedProxy?.sessionToken) {
        const targetPort = embedProxy.targetPort;
        const tok = embedProxy.sessionToken;
        embedProxy.sessionToken = null;
        embedProxy.sessionCookies = [];
        await logoutSnowlumaSession(targetPort, tok);
      }
      sendJson({
        ok: true,
        cleared,
        webuiTokenRemembered: false,
        note: '已清除记住的 SnowLuma 控制台令牌，刷新界面后需重新输入一次',
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/config') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const cfg = getCfg() || {};
      const nextSnow = { ...(cfg.snowluma || {}) };
      if (body.launcherPath !== undefined) {
        const val = String(body.launcherPath || '').trim();
        if (val && (CONTROL_RE.test(val) || val.length > 512)) {
          sendJson({ ok: false, error: '启动脚本路径格式无效' }, 400);
          return true;
        }
        nextSnow.launcherPath = val;
      }
      if (body.homeDir !== undefined) {
        const val = String(body.homeDir || '').trim();
        if (val && (CONTROL_RE.test(val) || val.length > 512)) {
          sendJson({ ok: false, error: 'SnowLuma 目录格式无效' }, 400);
          return true;
        }
        nextSnow.homeDir = val;
      }
      if (body.wsUrl !== undefined) {
        const val = String(body.wsUrl || '').trim();
        if (val && !isLoopbackUrl(val, ['ws:', 'wss:'])) {
          sendJson({ ok: false, error: 'wsUrl 仅允许本机回环地址（ws://127.0.0.1 或 ws://localhost）' }, 400);
          return true;
        }
        if (val) nextSnow.wsUrl = val;
      }
      if (body.httpUrl !== undefined) {
        const val = String(body.httpUrl || '').trim();
        if (val && !isLoopbackUrl(val, ['http:', 'https:'])) {
          sendJson({ ok: false, error: 'httpUrl 仅允许本机回环地址（http://127.0.0.1 或 http://localhost）' }, 400);
          return true;
        }
        if (val) nextSnow.httpUrl = val;
      }
      if (body.autoStart !== undefined) {
        if (typeof body.autoStart !== 'boolean') {
          sendJson({ ok: false, error: 'autoStart 必须是布尔值' }, 400);
          return true;
        }
        nextSnow.autoStart = body.autoStart;
      }
      if (body.webuiUrl !== undefined) {
        if (body.webuiUrl !== null && typeof body.webuiUrl !== 'string') {
          sendJson({ ok: false, error: 'webuiUrl 仅允许本机回环地址' }, 400);
          return true;
        }
        const rawWebui = typeof body.webuiUrl === 'string' ? body.webuiUrl : '';
        if (rawWebui && CONTROL_RE.test(rawWebui)) {
          sendJson({ ok: false, error: 'webuiUrl 仅允许本机回环地址' }, 400);
          return true;
        }
        const val = rawWebui.trim();
        if (val && !parseSnowlumaWebuiUrl(val, ['http', 'https'])) {
          sendJson({ ok: false, error: 'webuiUrl 仅允许 http://127.0.0.1:<port> 或 https://127.0.0.1:<port>' }, 400);
          return true;
        }
        nextSnow.webuiUrl = val;
      }
      cfg.snowluma = nextSnow;
      persistCfg(cfg);
      sendJson({ ok: true, snowluma: buildBaseStatus(cfg).snowluma, note: 'SnowLuma 配置已保存' });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/llm/select') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      if (body.reset === true || body.followDshDefault === true) {
        const cfg = getCfg() || {};
        cfg.standaloneModel = undefined;
        persistCfg(cfg);
        try { resetStandaloneRouter?.(); } catch { /* ignore */ }
        const next = buildBaseStatus(cfg).llm;
        sendJson({ ok: true, active: next.active, note: '已恢复跟随 DSH 默认' });
        return true;
      }
      const source = body.source;
      if (source !== 'dsh' && source !== 'provider') {
        sendJson({ ok: false, error: 'source 必须是 dsh 或 provider' }, 400);
        return true;
      }
      const provider = cleanToken(body.provider, 64);
      if (!provider) {
        sendJson({ ok: false, error: 'provider 必须是非空字符串（不含控制字符，最长 64 字符）' }, 400);
        return true;
      }
      const model = cleanToken(body.model, MAX_MODEL_LENGTH);
      if (!model) {
        sendJson({ ok: false, error: 'model 必须是非空字符串（不含控制字符，最长 128 字符）' }, 400);
        return true;
      }
      let reasoningEffort;
      if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && body.reasoningEffort !== '') {
        if (typeof body.reasoningEffort !== 'string' || !REASONING_EFFORT_OPTIONS.includes(body.reasoningEffort.trim())) {
          sendJson({ ok: false, error: 'reasoningEffort 必须是 off、low、medium、high 或 max' }, 400);
          return true;
        }
        reasoningEffort = body.reasoningEffort.trim();
      }
      const cfg = getCfg() || {};
      cfg.standaloneModel = {
        source,
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
      if (source === 'dsh' && typeof onSelectDshModel === 'function') {
        onSelectDshModel({ provider, model, reasoningEffort });
      }
      persistCfg(cfg);
      try { resetStandaloneRouter?.(); } catch { /* ignore */ }
      const next = buildBaseStatus(cfg).llm;
      sendJson({ ok: true, active: next.active, note: '默认模型已切换并即时生效' });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/llm/save') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const preset = String(body.preset || '').trim().toLowerCase();
      if (!['deepseek', 'openai', 'ollama'].includes(preset)) {
        sendJson({ ok: false, error: 'preset 必须是 deepseek、openai 或 ollama' }, 400);
        return true;
      }
      let providerId = preset;
      if (body.id !== undefined && body.id !== null && body.id !== '') {
        const candidate = typeof body.id === 'string' ? body.id.trim() : '';
        if (!candidate || !isValidProviderId(candidate)) {
          sendJson({ ok: false, error: '提供方 ID 不合法（需为 1-32 位字母、数字、下划线或短横线）' }, 400);
          return true;
        }
        providerId = candidate;
      }
      if (body.models !== undefined && !Array.isArray(body.models)) {
        sendJson({ ok: false, error: 'models 必须是字符串数组' }, 400);
        return true;
      }
      const providedModels = body.models === undefined ? null : normalizeModelList(body.models);
      const cfg = getCfg() || {};

      if (body.deleteProvider === true) {
        const id = providerId;
        const current = Array.isArray(cfg.providers) ? cfg.providers : [];
        cfg.providers = current.filter((p) => p && typeof p === 'object' && String(p.id ?? '') !== id);
        try { deleteProviderSecret(stateDir(), id); } catch { /* ignore */ }
        if (id === 'ollama' || preset === 'ollama') cfg.standaloneOllama = { enabled: false };
        if (cfg.standaloneModel && typeof cfg.standaloneModel === 'object' &&
            String(cfg.standaloneModel.provider ?? '') === id) {
          cfg.standaloneModel = undefined;
        }
        persistCfg(cfg);
        try { resetStandaloneRouter?.(); } catch { /* ignore */ }
        const next = buildBaseStatus(cfg).llm;
        sendJson({
          ok: true,
          ready: next.ready,
          active: next.active,
          providers: next.providers,
          note: '模型服务已删除并即时生效',
        });
        return true;
      }

      let baseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
      let defaultModel = String(body.defaultModel || '').trim();

      if (preset === 'deepseek') {
        if (!baseUrl) baseUrl = 'https://api.deepseek.com';
        if (!defaultModel) defaultModel = 'deepseek-chat';
        if (!isValidRemoteOrLoopbackHttp(baseUrl)) {
          sendJson({ ok: false, error: 'DeepSeek 地址必须是 HTTPS（或本机回环 HTTP）' }, 400);
          return true;
        }
      } else if (preset === 'openai') {
        if (!baseUrl || !isValidRemoteOrLoopbackHttp(baseUrl)) {
          sendJson({ ok: false, error: 'OpenAI 兼容接口地址必须是 HTTPS（或本机回环 HTTP）' }, 400);
          return true;
        }
        if (!defaultModel) {
          sendJson({ ok: false, error: '请填写默认模型名称' }, 400);
          return true;
        }
      } else {
        if (!baseUrl) baseUrl = 'http://127.0.0.1:11434';
        if (!defaultModel) defaultModel = 'qwen2.5:7b';
        if (!isLoopbackUrl(baseUrl, ['http:'])) {
          sendJson({ ok: false, error: 'Ollama 地址仅允许本机回环（http://127.0.0.1 或 http://localhost）' }, 400);
          return true;
        }
      }

      if (CONTROL_RE.test(defaultModel) || defaultModel.length > MAX_MODEL_LENGTH) {
        sendJson({ ok: false, error: '默认模型名称格式无效' }, 400);
        return true;
      }

      const existingProvider = Array.isArray(cfg.providers)
        ? cfg.providers.find((p) => p && typeof p === 'object' && String(p.id ?? '') === providerId)
        : null;
      const nextModels = providedModels !== null
        ? providedModels
        : normalizeModelList(existingProvider?.models);

      if (preset === 'ollama') {
        if (body.clearKey === true) {
          try { deleteProviderSecret(stateDir(), providerId); } catch { /* ignore */ }
        }
        cfg.standaloneOllama = { enabled: true, baseUrl, model: defaultModel };
        const existing = Array.isArray(cfg.providers)
          ? cfg.providers.filter((p) => p && typeof p === 'object' && String(p.id ?? '') !== providerId)
          : [];
        existing.push({ id: providerId, kind: 'ollama', baseUrl, defaultModel, models: nextModels });
        cfg.providers = existing;
      } else {
        try {
          if (body.clearKey === true) {
            deleteProviderSecret(stateDir(), providerId);
          } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
            writeProviderSecret(stateDir(), providerId, body.apiKey);
          }
        } catch (error) {
          const status = Number(error?.statusCode) === 400 ? 400 : 500;
          sendJson({ ok: false, error: String(error?.message || 'API Key 保存失败') }, status);
          return true;
        }
        const existing = Array.isArray(cfg.providers)
          ? cfg.providers.filter((p) => p && typeof p === 'object' && String(p.id ?? '') !== providerId)
          : [];
        existing.unshift({
          id: providerId,
          kind: 'openai-compat',
          baseUrl,
          defaultModel,
          models: nextModels,
          ...(isLoopbackUrl(baseUrl, ['http:']) ? { allowLoopbackHttp: true } : {}),
        });
        cfg.providers = existing;
      }

      persistCfg(cfg);
      try { resetStandaloneRouter?.(); } catch { /* ignore */ }
      const next = buildBaseStatus(cfg).llm;
      sendJson({
        ok: true,
        ready: next.ready,
        active: next.active,
        providers: next.providers,
        note: '对话模型已保存并即时生效',
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/services/mail/status') {
      sendJson({
        ok: true,
        presets: Object.values(MAIL_IMAP_PRESETS),
        accounts: readMailImapAccounts(stateDir()).map(sanitizeMailAccount),
        drafts: readMailLocalDrafts(stateDir()),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/mail/save') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const alias = typeof body.alias === 'string' ? body.alias.trim() : '';
      const provider = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '';
      const preset = Object.prototype.hasOwnProperty.call(MAIL_IMAP_PRESETS, provider)
        ? MAIL_IMAP_PRESETS[provider]
        : null;
      if (!preset) {
        sendJson({ ok: false, error: '不支持的邮箱服务商预设' }, 400);
        return true;
      }
      const host = typeof body.host === 'string' && body.host.trim()
        ? body.host.trim().toLowerCase().replace(/\.$/, '')
        : preset.host;
      let port = preset.port || 993;
      if (body.port !== undefined && body.port !== null && String(body.port).trim() !== '') {
        const parsedPort = typeof body.port === 'number'
          ? body.port
          : (typeof body.port === 'string' && /^\d{1,5}$/.test(body.port.trim()) ? Number(body.port.trim()) : NaN);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          sendJson({ ok: false, error: 'IMAP 端口必须是 1–65535 的整数' }, 400);
          return true;
        }
        port = parsedPort;
      }
      const address = typeof body.address === 'string' ? body.address.trim() : '';
      const existingList = readMailImapAccounts(stateDir());
      const existing = existingList.find((item) => item.alias === alias) || null;
      const rawAuthCode = typeof body.authCode === 'string' ? body.authCode : '';
      const authCode = rawAuthCode.trim() ? rawAuthCode : (existing ? existing.authCode : '');
      if (!alias || !/^[a-z][a-z0-9_-]{0,23}$/.test(alias)) {
        sendJson({ ok: false, error: '账号别名无效（需以小写字母开头，仅含小写字母、数字、短横线或下划线，长度 1–24）' }, 400);
        return true;
      }
      if (!host) {
        sendJson({ ok: false, error: '请填写 IMAP 服务器地址' }, 400);
        return true;
      }
      if (!address) {
        sendJson({ ok: false, error: '请填写邮箱地址' }, 400);
        return true;
      }
      if (!authCode) {
        sendJson({ ok: false, error: '请填写邮箱授权码或应用专用密码' }, 400);
        return true;
      }
      if (!existing && existingList.length >= 8) {
        sendJson({ ok: false, error: '最多只能保存 8 个邮箱账号' }, 400);
        return true;
      }
      const probe = await imapTestImpl({ alias, provider, host, port, address, authCode });
      if (!probe || probe.ok !== true) {
        sendJson({ ok: false, error: probe?.error || '邮箱连接测试失败' }, 400);
        return true;
      }
      let saved;
      try {
        saved = saveMailImapAccount(stateDir(), { alias, provider, host, port, address, authCode });
      } catch (error) {
        const status = Number(error?.statusCode) === 400 ? 400 : 500;
        sendJson({ ok: false, error: String(error?.message || '邮箱账号保存失败') }, status);
        return true;
      }
      sendJson({
        ok: true,
        account: saved,
        accounts: readMailImapAccounts(stateDir()).map(sanitizeMailAccount),
        exists: probe.exists ?? 0,
        note: '邮箱连接测试通过，已加密保存至本机保险库',
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/mail/delete') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const deleted = deleteMailImapAccount(stateDir(), body.alias);
      sendJson({
        ok: true,
        deleted,
        accounts: readMailImapAccounts(stateDir()).map(sanitizeMailAccount),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/mail/unread') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const alias = typeof body.alias === 'string' ? body.alias.trim() : '';
      const account = readMailImapAccounts(stateDir()).find((item) => item.alias === alias);
      if (!account) {
        sendJson({ ok: false, error: '未找到该邮箱账号' }, 404);
        return true;
      }
      const result = await imapUnreadImpl(account);
      if (!result || result.ok !== true) {
        sendJson({ ok: false, error: result?.error || '读取未读邮件失败' }, 502);
        return true;
      }
      sendJson({
        ok: true,
        alias: account.alias,
        exists: result.exists ?? 0,
        totalUnread: result.totalUnread ?? 0,
        more: Boolean(result.more),
        items: Array.isArray(result.items) ? result.items : [],
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/mail/drafts/save') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      let draft;
      try {
        draft = saveMailLocalDraft(stateDir(), body);
      } catch (error) {
        const status = Number(error?.statusCode) === 400 ? 400 : 500;
        sendJson({ ok: false, error: String(error?.message || '草稿保存失败') }, status);
        return true;
      }
      sendJson({
        ok: true,
        draft,
        drafts: readMailLocalDrafts(stateDir()),
        note: '已保存为本机草稿（不会自动发送）',
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/mail/drafts/delete') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const deleted = deleteMailLocalDraft(stateDir(), body.id);
      sendJson({
        ok: true,
        deleted,
        drafts: readMailLocalDrafts(stateDir()),
      });
      return true;
    }

    // ── 阶段 3：场景雷达包（只读列表 + 默认干跑预览/实写落盘） ──
    if (method === 'GET' && pathname === '/api/life/radar-packs') {
      sendJson({ ok: true, packs: listRadarPacks(getCfg() || {}) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/life/radar-packs/apply') {
      const body = await readBody(32 * 1024);
      const packId = String(body?.packId ?? '').trim();
      const dryRun = body?.dryRun !== false;
      const cfg = getCfg() || {};
      if (dryRun) {
        const preview = previewRadarPack(packId, cfg);
        sendJson(preview, preview.ok ? 200 : 400);
        return true;
      }
      const cfgFile = path.join(getRoot(), 'config.json');
      let disk;
      try {
        disk = fs.existsSync(cfgFile)
          ? JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''))
          : {};
      } catch (err) {
        sendJson({ ok: false, error: `读取 config.json 失败：${err?.message || err}` }, 500);
        return true;
      }
      const applied = applyRadarPackToObject(disk, packId);
      if (!applied.ok) {
        sendJson(applied, 400);
        return true;
      }
      try {
        if (typeof writeConfigFile === 'function') {
          writeConfigFile(applied.config);
        } else {
          const tmp = `${cfgFile}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(applied.config, null, 2) + '\n', 'utf8');
          fs.renameSync(tmp, cfgFile);
        }
        const mergedMem = applyRadarPackToObject(cfg, packId);
        if (mergedMem.ok) Object.assign(cfg, mergedMem.config);
        if (typeof resyncFeatureSchedules === 'function') {
          try { resyncFeatureSchedules(applied.appliedKeys); } catch { /* ignore */ }
        }
      } catch (err) {
        sendJson({ ok: false, error: `写入 config.json 失败：${err?.message || err}` }, 500);
        return true;
      }
      sendJson({
        ok: true,
        dryRun: false,
        packId: applied.pack.id,
        name: applied.pack.name,
        appliedKeys: applied.appliedKeys,
        packs: listRadarPacks(cfg),
      });
      return true;
    }

    // ── 阶段 3：零风控轻量手机推送通道（三重防误发硬锁） ──
    if (method === 'GET' && pathname === '/api/services/mobile-channel/status') {
      const mc = readMobileChannelConfig();
      sendJson({
        ok: true,
        channel: maskMobileChannelConfig(mc),
        locks: { enabled: mc.enabled, dryRun: mc.dryRun, outboundArmed: mc.outboundArmed },
        stats: mobileNotifier.stats(),
      });
      return true;
    }
    if (method === 'POST' && pathname === '/api/services/mobile-channel/save') {
      const body = await readBody(32 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const prev = readMobileChannelConfig();
      const nextPatch = {
        ...prev,
        ...(body.enabled !== undefined ? { enabled: body.enabled === true } : {}),
        ...(body.dryRun !== undefined ? { dryRun: body.dryRun !== false } : {}),
        ...(body.outboundArmed !== undefined ? { outboundArmed: body.outboundArmed === true } : {}),
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(body.dailyLimit !== undefined ? { dailyLimit: body.dailyLimit } : {}),
      };
      for (const field of ['webhookUrl', 'feishuSecret', 'telegramBotToken', 'telegramChatId']) {
        if (typeof body[field] === 'string' && body[field].trim()) nextPatch[field] = body[field].trim();
      }
      const merged = normalizeMobileChannelConfig(nextPatch);
      if (body.clearSecrets === true) {
        merged.webhookUrl = '';
        merged.feishuSecret = '';
        merged.telegramBotToken = '';
        merged.telegramChatId = '';
        merged.enabled = false;
        merged.outboundArmed = false;
        merged.dryRun = true;
      } else if (merged.enabled || merged.webhookUrl || merged.telegramBotToken) {
        const check = validateMobileChannelConfig(merged);
        if (!check.ok) {
          sendJson({ ok: false, code: check.code, error: check.message }, 400);
          return true;
        }
      }
      saveMobileChannelConfig(merged);
      sendJson({
        ok: true,
        channel: maskMobileChannelConfig(merged),
        locks: { enabled: merged.enabled, dryRun: merged.dryRun, outboundArmed: merged.outboundArmed },
        note: '凭据已单独保存至 state/mobile-channel-secret.json（0600），响应永不回传明文。',
      });
      return true;
    }
    if (method === 'POST' && pathname === '/api/services/mobile-channel/test') {
      const body = await readBody(16 * 1024).catch(() => ({}));
      const text = typeof body?.text === 'string' && body.text.trim()
        ? body.text.trim()
        : '小鲸鱼轻量手机通道连通性测试（干跑预览）';
      // test 默认严格 dryRun: true，绝不误发真实外部消息；急停时强阻断实发
      const requestedDryRun = body?.dryRun === false ? false : true;
      if (!requestedDryRun && typeof isEmergencyStop === 'function' && isEmergencyStop() === true) {
        sendJson({ ok: false, sent: false, code: 'emergency-stop', error: '已开启紧急急停，已阻断手机通道实发' }, 409);
        return true;
      }
      const result = await mobileNotifier.send(text, { dryRun: requestedDryRun });
      sendJson(result, result.ok ? 200 : 400);
      return true;
    }

    // ── 阶段 4：一键环境诊断与白名单安全自愈 ──
    if (method === 'GET' && pathname === '/api/services/diagnose') {
      const diag = runSystemDiagnostics({
        root: getRoot(),
        cfg: getCfg() || {},
        status: {
          storageReady: Boolean(isStorageReady()),
          dshReady: Boolean(isDshReady()),
          snowluma: snowlumaHealthSnapshot() || {},
        },
        port: resolveEmbedConsolePort(),
        dbHealth: { ok: Boolean(isStorageReady()), wal: true },
        mobileChannel: maskMobileChannelConfig(readMobileChannelConfig()),
      });
      sendJson(diag);
      return true;
    }
    if (method === 'POST' && pathname === '/api/services/diagnose/heal') {
      const body = await readBody(16 * 1024);
      const action = String(body?.action ?? '').trim();
      const res = await runSafeSelfHeal({
        root: getRoot(),
        action,
        resyncSchedules: typeof resyncFeatureSchedules === 'function' ? () => resyncFeatureSchedules(['simulation.lifeButler']) : null,
        migrateConfig: async () => {
          const cfgFile = path.join(getRoot(), 'config.json');
          if (!fs.existsSync(cfgFile)) return { ok: true, changed: false, message: '未找到 config.json，跳过迁移。' };
          const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
          const migrated = migrateConfigObject(raw);
          if (migrated.changed) {
            const tmp = `${cfgFile}.${process.pid}.tmp`;
            try {
              fs.writeFileSync(tmp, JSON.stringify(migrated.config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
              try { fs.chmodSync(tmp, 0o600); } catch { /* Windows best-effort */ }
              fs.renameSync(tmp, cfgFile);
            } catch (err) {
              try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
              throw err;
            }
          }
          return { ok: true, changed: migrated.changed, notes: migrated.notes, message: migrated.changed ? `已平滑补齐 ${migrated.notes.length} 项配置结构。` : '配置结构已为最新，无需迁移。' };
        },
      });
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    // ── 阶段 4：自动更新检查（Tauri 2 latest.json 兼容） ──
    if (method === 'GET' && pathname === '/api/services/updater/status') {
      sendJson({
        ok: true,
        currentVersion: readCurrentPackageVersion(),
        manifestUrl: DEFAULT_UPDATE_MANIFEST_URL,
        lastCheck: lastUpdateCheck,
      });
      return true;
    }
    if (method === 'POST' && pathname === '/api/services/updater/check') {
      const body = await readBody(16 * 1024).catch(() => ({}));
      const result = await checkForUpdates({
        currentVersion: readCurrentPackageVersion(),
        manifestUrl: typeof body?.manifestUrl === 'string' && body.manifestUrl.trim()
          ? body.manifestUrl.trim()
          : DEFAULT_UPDATE_MANIFEST_URL,
        fetchImpl,
        timeoutMs: 8000,
      });
      lastUpdateCheck = result;
      sendJson(result);
      return true;
    }

    return false;
  }

  handle.dispose = () => {
    // 不主动强杀外部已运行的 SnowLuma；仅清理本应用托管且仍在运行的子进程。
    try { closeEmbedProxy(); } catch { /* ignore */ }
    try { stopManagedSnowluma(); } catch { /* ignore */ }
  };
  handle.maybeAutoStartSnowluma = maybeAutoStartSnowluma;

  return handle;
}
