// 一体化服务与网关管理路由（仅管理端可用；智能体令牌在 evaluateAgentAccess 处一律 403）：
// - GET  /api/services/status
// - POST /api/services/snowluma/start
// - POST /api/services/snowluma/stop
// - POST /api/services/snowluma/config
// - POST /api/services/llm/save
import { spawn as defaultSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  deleteProviderSecret,
  readProviderSecrets,
  writeProviderSecret,
} from './standalone-secrets.js';

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const LAUNCHER_EXT_RE = /\.(bat|cmd|exe)$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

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

export function createServicesRouteHandler({
  getCfg = () => ({}),
  getRoot = () => process.cwd(),
  getStateDir,
  getEngineKind = () => 'full',
  getConsolePort = () => 0,
  getStartedAt = () => Date.now(),
  isStorageReady = () => false,
  isDshReady = () => false,
  getDshModel = () => '',
  snowlumaHealthSnapshot = () => ({ connected: false }),
  writeConfigFile,
  resetStandaloneRouter,
  getProviderList = () => [],
  spawnImpl = defaultSpawn,
} = {}) {
  const managedSnowluma = { child: null, pid: null, startedAt: 0 };

  function stateDir() {
    const custom = typeof getStateDir === 'function' ? getStateDir() : undefined;
    return custom || path.join(getRoot(), 'state');
  }

  function refreshManagedPid() {
    if (managedSnowluma.pid && !isPidAlive(managedSnowluma.pid)) {
      managedSnowluma.child = null;
      managedSnowluma.pid = null;
      managedSnowluma.startedAt = 0;
    }
    return managedSnowluma.pid;
  }

  function describeProviders(cfg) {
    const secrets = readProviderSecrets(stateDir());
    const rawList = (() => {
      try { return getProviderList(); } catch { return []; }
    })();
    if (Array.isArray(rawList) && rawList.length > 0) {
      return rawList.map((item) => {
        const id = String(item?.id || '');
        const hasVault = Boolean(secrets[id]);
        const configured = Boolean(item?.configured);
        const keySource = item?.kind === 'ollama'
          ? 'none'
          : (hasVault ? 'vault' : (configured ? 'env' : 'none'));
        return {
          id,
          kind: String(item?.kind || 'openai-compat'),
          local: item?.kind === 'ollama' || item?.local === true,
          configured,
          defaultModel: String(item?.defaultModel || ''),
          keySource,
        };
      });
    }
    const items = [];
    if (Array.isArray(cfg?.providers)) {
      for (const p of cfg.providers) {
        if (!p || typeof p !== 'object') continue;
        const id = String(p.id || '').trim();
        if (!id) continue;
        const hasVault = Boolean(secrets[id]);
        const hasEnv = Boolean(p.apiKeyEnv && process.env[p.apiKeyEnv]);
        const isOllama = p.kind === 'ollama';
        items.push({
          id,
          kind: String(p.kind || 'openai-compat'),
          local: isOllama || p.local === true,
          configured: isOllama || hasVault || hasEnv,
          defaultModel: String(p.defaultModel || ''),
          keySource: isOllama ? 'none' : (hasVault ? 'vault' : (hasEnv ? 'env' : 'none')),
        });
      }
    }
    return items;
  }

  function buildStatus() {
    const cfg = getCfg() || {};
    const launcher = resolveSnowlumaLauncher(cfg);
    const launcherExists = Boolean(launcher && LAUNCHER_EXT_RE.test(launcher) && isRegularFile(launcher));
    const managedPid = refreshManagedPid();
    const snowHealth = snowlumaHealthSnapshot() || {};
    const providers = describeProviders(cfg);
    const llmReady = providers.some((p) => p.configured === true);
    const startedAt = Number(getStartedAt()) || Date.now();
    return {
      ok: true,
      bridge: {
        engine: String(getEngineKind() || 'full'),
        pid: process.pid,
        port: Number(getConsolePort()) || 0,
        uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
        storageReady: Boolean(isStorageReady()),
      },
      snowluma: {
        connected: snowHealth.connected === true,
        configured: Boolean(launcher),
        launcherExists,
        managed: Boolean(managedPid),
        managedPid: managedPid || null,
        wsUrl: String(cfg?.snowluma?.wsUrl || 'ws://127.0.0.1:3001'),
        httpUrl: String(cfg?.snowluma?.httpUrl || 'http://127.0.0.1:3000'),
      },
      dsh: {
        ready: Boolean(isDshReady()),
        model: String(getDshModel() || cfg?.dsh?.model || ''),
      },
      llm: {
        ready: llmReady,
        providers,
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
    managedSnowluma.child = null;
    managedSnowluma.pid = null;
    managedSnowluma.startedAt = 0;
    return { ok: true, status: 'stopped', note: '已停止托管 SnowLuma' };
  }

  async function handle({ req, url, readBody, sendJson }) {
    const method = req?.method;
    const pathname = url?.pathname || '';

    if (method === 'GET' && pathname === '/api/services/status') {
      sendJson(buildStatus());
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/start') {
      const snowHealth = snowlumaHealthSnapshot() || {};
      if (snowHealth.connected === true) {
        sendJson({ ok: true, status: 'already-connected', note: 'SnowLuma 已在线' });
        return true;
      }
      const existingPid = refreshManagedPid();
      if (existingPid) {
        sendJson({ ok: true, status: 'already-running', pid: existingPid, note: '托管 SnowLuma 已在运行' });
        return true;
      }
      const cfg = getCfg() || {};
      const launcher = resolveSnowlumaLauncher(cfg);
      if (!launcher || !LAUNCHER_EXT_RE.test(launcher) || !isRegularFile(launcher)) {
        sendJson({ ok: false, error: '未配置有效的 SnowLuma 启动路径，请先填写 launcher.bat 路径' }, 400);
        return true;
      }
      const env = { ...process.env };
      for (const key of PROXY_KEYS) delete env[key];
      env.NO_PROXY = '*';
      env.no_proxy = '*';
      const isScript = /\.(bat|cmd)$/i.test(launcher);
      const child = spawnImpl(
        isScript ? 'cmd.exe' : launcher,
        isScript ? ['/c', launcher] : [],
        {
          cwd: path.dirname(launcher),
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        },
      );
      if (!child || !child.pid) {
        sendJson({ ok: false, error: '启动 SnowLuma 失败，请检查启动脚本路径' }, 500);
        return true;
      }
      managedSnowluma.child = child;
      managedSnowluma.pid = child.pid;
      managedSnowluma.startedAt = Date.now();
      child.once?.('exit', () => {
        if (managedSnowluma.child === child) {
          managedSnowluma.child = null;
          managedSnowluma.pid = null;
          managedSnowluma.startedAt = 0;
        }
      });
      child.unref?.();
      sendJson({ ok: true, status: 'started', pid: child.pid, note: '已启动 SnowLuma（首次登录请在弹出的窗口中扫码）' });
      return true;
    }

    if (method === 'POST' && pathname === '/api/services/snowluma/stop') {
      sendJson(stopManagedSnowluma());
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
      cfg.snowluma = nextSnow;
      persistCfg(cfg);
      sendJson({ ok: true, snowluma: buildStatus().snowluma, note: 'SnowLuma 配置已保存' });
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
      const cfg = getCfg() || {};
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

      if (CONTROL_RE.test(defaultModel) || defaultModel.length > 128) {
        sendJson({ ok: false, error: '默认模型名称格式无效' }, 400);
        return true;
      }

      if (preset === 'ollama') {
        cfg.standaloneOllama = { enabled: true, baseUrl, model: defaultModel };
        const existing = Array.isArray(cfg.providers) ? cfg.providers.filter((p) => p && p.id !== 'ollama') : [];
        existing.push({ id: 'ollama', kind: 'ollama', baseUrl, defaultModel });
        cfg.providers = existing;
      } else {
        if (body.clearKey === true) {
          deleteProviderSecret(stateDir(), preset);
        } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
          writeProviderSecret(stateDir(), preset, body.apiKey);
        }
        const existing = Array.isArray(cfg.providers) ? cfg.providers.filter((p) => p && p.id !== preset) : [];
        existing.unshift({ id: preset, kind: 'openai-compat', baseUrl, defaultModel });
        cfg.providers = existing;
      }

      persistCfg(cfg);
      try { resetStandaloneRouter?.(); } catch { /* ignore */ }
      const next = buildStatus().llm;
      sendJson({ ok: true, ready: next.ready, providers: next.providers, note: '对话模型已保存并即时生效' });
      return true;
    }

    return false;
  }

  handle.dispose = () => {
    // 不主动强杀外部已运行的 SnowLuma；仅清理本应用托管且仍在运行的子进程。
    try { stopManagedSnowluma(); } catch { /* ignore */ }
  };

  return handle;
}
