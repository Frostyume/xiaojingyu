// 省 Token 调控器（纯 Node，零外部依赖）。
// 统计确定性快路径拦截、空转反思跳过、零 Token 增量同步与估算节省 Token 数。
import fs from 'node:fs';
import path from 'node:path';

export const TOKEN_GOVERNOR_DEFAULTS = Object.freeze({
  enabled: true,
  skipIdleReflection: true,
  deterministicControlFirst: true,
  skipUnchangedDigestLlm: true,
  minEpisodesForDreamLlm: 3,
  idleCooldownMinutes: 30,
});

function clampInt(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function normalizeTokenGovernorConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    skipIdleReflection: src.skipIdleReflection !== false,
    deterministicControlFirst: src.deterministicControlFirst !== false,
    skipUnchangedDigestLlm: src.skipUnchangedDigestLlm !== false,
    minEpisodesForDreamLlm: clampInt(src.minEpisodesForDreamLlm, TOKEN_GOVERNOR_DEFAULTS.minEpisodesForDreamLlm, 1, 50),
    idleCooldownMinutes: clampInt(src.idleCooldownMinutes, TOKEN_GOVERNOR_DEFAULTS.idleCooldownMinutes, 5, 24 * 60),
  };
}

function emptyStats() {
  return {
    deterministicCommands: 0,
    skippedIdleLlmCalls: 0,
    zeroTokenSyncs: 0,
    llmCallsAllowed: 0,
    estimatedTokensSaved: 0,
    byReason: {},
    lastUpdatedAt: 0,
  };
}

function safeReadStats(filePath) {
  if (!filePath) return emptyStats();
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStats();
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.trunc(Number(v)) : 0);
    const byReason = {};
    if (raw.byReason && typeof raw.byReason === 'object' && !Array.isArray(raw.byReason)) {
      for (const [k, v] of Object.entries(raw.byReason)) {
        const key = String(k).slice(0, 64);
        if (key && Number.isFinite(Number(v)) && Number(v) >= 0) byReason[key] = Math.trunc(Number(v));
      }
    }
    return {
      deterministicCommands: num(raw.deterministicCommands),
      skippedIdleLlmCalls: num(raw.skippedIdleLlmCalls),
      zeroTokenSyncs: num(raw.zeroTokenSyncs),
      llmCallsAllowed: num(raw.llmCallsAllowed),
      estimatedTokensSaved: num(raw.estimatedTokensSaved),
      byReason,
      lastUpdatedAt: num(raw.lastUpdatedAt),
    };
  } catch {
    return emptyStats();
  }
}

function safeWriteStats(filePath, stats) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stats, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch { /* fail-soft: stats never break runtime */ }
}

export function createTokenGovernor({ getConfig = null, config = null, stateFile = null, now = Date.now } = {}) {
  const stats = safeReadStats(stateFile);
  let lastFlushAt = 0;

  function currentConfig() {
    const raw = typeof getConfig === 'function' ? getConfig() : config;
    return normalizeTokenGovernorConfig(raw);
  }

  function bump(reason, estTokens = 0) {
    const at = Number(now()) || Date.now();
    const key = String(reason || 'unknown').slice(0, 64);
    stats.byReason[key] = (stats.byReason[key] || 0) + 1;
    const saved = Number.isFinite(Number(estTokens)) && Number(estTokens) > 0 ? Math.trunc(Number(estTokens)) : 0;
    stats.estimatedTokensSaved += saved;
    stats.lastUpdatedAt = at;
    if (stateFile && at - lastFlushAt >= 1000) {
      lastFlushAt = at;
      safeWriteStats(stateFile, stats);
    }
  }

  function recordDeterministic(reason = 'control', estTokens = 1200) {
    stats.deterministicCommands += 1;
    bump(reason, estTokens);
  }

  function recordSkippedIdle(reason = 'idle-reflection', estTokens = 1800) {
    stats.skippedIdleLlmCalls += 1;
    bump(reason, estTokens);
  }

  function recordZeroTokenSync(reason = 'zero-token-sync', estTokens = 600) {
    stats.zeroTokenSyncs += 1;
    bump(reason, estTokens);
  }

  function recordLlmAllowed(reason = 'llm-call') {
    const at = Number(now()) || Date.now();
    const key = String(reason || 'llm-call').slice(0, 64);
    stats.llmCallsAllowed += 1;
    stats.byReason[key] = (stats.byReason[key] || 0) + 1;
    stats.lastUpdatedAt = at;
  }

  function shouldSkipIdleReflection({ hasNewMessages = false, hasNewEvents = false, lastReflectionAt = 0, nowMs = null } = {}) {
    const cfg = currentConfig();
    if (!cfg.enabled || !cfg.skipIdleReflection) return { skip: false, reason: 'disabled' };
    if (hasNewMessages || hasNewEvents) return { skip: false, reason: 'activity' };
    const at = Number(nowMs ?? now()) || Date.now();
    const cooldownMs = cfg.idleCooldownMinutes * 60_000;
    if (lastReflectionAt > 0 && at - lastReflectionAt < cooldownMs) {
      return { skip: true, reason: 'idle-cooldown' };
    }
    return { skip: true, reason: 'idle-no-delta' };
  }

  function flush() {
    safeWriteStats(stateFile, stats);
  }

  function snapshot() {
    const cfg = currentConfig();
    return {
      enabled: cfg.enabled,
      config: cfg,
      deterministicCommands: stats.deterministicCommands,
      skippedIdleLlmCalls: stats.skippedIdleLlmCalls,
      zeroTokenSyncs: stats.zeroTokenSyncs,
      llmCallsAllowed: stats.llmCallsAllowed,
      estimatedTokensSaved: stats.estimatedTokensSaved,
      byReason: { ...stats.byReason },
      lastUpdatedAt: stats.lastUpdatedAt,
    };
  }

  return {
    getConfig: currentConfig,
    recordDeterministic,
    recordSkippedIdle,
    recordZeroTokenSync,
    recordLlmAllowed,
    shouldSkipIdleReflection,
    flush,
    snapshot,
  };
}
