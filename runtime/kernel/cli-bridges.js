// 零依赖本机 CLI 只读桥接：
// 1) `gh auth token`：仅内存缓存，严禁打印/写盘/抛出原始 stdout 或 stderr。
// 2) `lark-cli auth status`：仅只读探测并严格脱敏（剔除 appId/openId/userName/scope 原文/token）。
import { execFileSync } from 'node:child_process';

const GH_TOKEN_RE = /^[A-Za-z0-9_.-]{8,255}$/;
const LARK_FAIL_RESULT = Object.freeze({
  ok: false,
  available: false,
  botReady: false,
  userReady: false,
  scopeCount: 0,
});

function failedLarkProbe() {
  return { ...LARK_FAIL_RESULT };
}

export function createGhCliTokenReader({
  execFileSyncImpl = execFileSync,
  ttlMs = 300_000,
  failTtlMs = 30_000,
  now = Date.now,
} = {}) {
  let cache = null; // { value: string, at: number, expiresAt: number }

  function read() {
    const at = Number(now());
    if (cache && at >= cache.at && at < cache.expiresAt) return cache.value;
    let token = '';
    try {
      const stdout = execFileSyncImpl('gh', ['auth', 'token'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const candidate = typeof stdout === 'string' ? stdout.trim() : '';
      if (GH_TOKEN_RE.test(candidate)) token = candidate;
    } catch {
      token = '';
    }
    const duration = token ? ttlMs : failTtlMs;
    cache = { value: token, at, expiresAt: at + Math.max(0, Number(duration) || 0) };
    return token;
  }

  function reset() {
    cache = null;
  }

  return { read, reset };
}

export function createLarkCliAuthProber({
  execFileSyncImpl = execFileSync,
  platform = process.platform,
  ttlMs = 60_000,
  failTtlMs = 30_000,
  now = Date.now,
} = {}) {
  let cache = null; // { value: object, at: number, expiresAt: number }

  function probe() {
    const at = Number(now());
    if (cache && at >= cache.at && at < cache.expiresAt) return { ...cache.value };
    let result = failedLarkProbe();
    try {
      const isWin = platform === 'win32';
      // Windows 上 lark-cli 为 npm .cmd shim，直接 spawn 会 ENOENT；仅传固定字面量参数，零 shell 插值。
      const cmd = isWin ? 'cmd.exe' : 'lark-cli';
      const args = isWin ? ['/d', '/s', '/c', 'lark-cli', 'auth', 'status'] : ['auth', 'status'];
      const stdout = execFileSyncImpl(cmd, args, {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const raw = typeof stdout === 'string' ? stdout.trim() : '';
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const scope = parsed.identities?.user?.scope;
        result = {
          ok: true,
          available: true,
          brand: parsed.brand === 'lark' ? 'lark' : 'feishu',
          botReady: parsed.identities?.bot?.available === true || parsed.identities?.bot?.status === 'ready',
          userReady: parsed.identities?.user?.available === true,
          scopeCount: typeof scope === 'string' ? scope.trim().split(/\s+/).filter(Boolean).length : 0,
        };
      }
    } catch {
      result = failedLarkProbe();
    }
    const duration = result.ok ? ttlMs : failTtlMs;
    cache = { value: { ...result }, at, expiresAt: at + Math.max(0, Number(duration) || 0) };
    return { ...result };
  }

  function reset() {
    cache = null;
  }

  return { probe, reset };
}

const defaultGhReader = createGhCliTokenReader();
const defaultLarkProber = createLarkCliAuthProber();

export function readGhCliToken() {
  return defaultGhReader.read();
}

export function probeLarkCliAuth() {
  return defaultLarkProber.probe();
}

export function resetCliBridgeCaches() {
  defaultGhReader.reset();
  defaultLarkProber.reset();
}
