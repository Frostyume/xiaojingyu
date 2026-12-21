// Action Envelope L0–L3 分级信任策略引擎 + SQLite 行动与花费每日账单（零外部依赖，仅 node:sqlite）。
//
// 安全底线：
//   · 急停阻断一切 L1–L3（仅放行 L0 只读查证），急停标志持久化在 action_ledger_meta 表，重启不丢；
//   · L3 五道失败关闭闸门：启用 → 白名单禁 * 通配 → 精确白名单 → 日配额 → 放行；
//   · 台账文本脱敏（私钥头 / 常见令牌 / 本机绝对路径 → [REDACTED]），CSV 防公式注入。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const ACTION_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3']);
export const ENVELOPE_DEFAULTS = Object.freeze({
  defaultWriteLevel: 'L2',
  l3Enabled: false,
  l3DailyQuota: 5,
  l3Allowlist: Object.freeze([]),
  emergencyStop: false,
  confirmTtlMs: 120000,
  timeZone: 'Asia/Shanghai',
});
export const ENVELOPE_CODES = Object.freeze({
  invalidAction: 'envelope-invalid-action',
  invalidLevel: 'envelope-invalid-level',
  emergencyStopActive: 'emergency-stop-active',
  l3Disabled: 'l3-disabled',
  l3NotAllowlisted: 'l3-not-allowlisted',
  l3WildcardForbidden: 'l3-wildcard-forbidden',
  l3QuotaExceeded: 'l3-quota-exceeded',
  requiresConfirmation: 'requires-confirmation',
  allowed: 'allowed',
});

const ACTION_TYPE_RE = /^[a-z][a-z0-9_.-]{1,63}$/;
const CONTROL_BIDI_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;
const ZERO_WIDTH_RE = /[\u200b-\u200d\ufeff]/g;

// 敏感特征正则：私钥头用运行时拼接构造，不在源码里写完整敏感字面量。
const SECRET_PATTERNS = Object.freeze([
  new RegExp('-----BEGIN ' + '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----', 'gi'),
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bghp_[A-Za-z0-9]{8,}/g,
  /\bglpat[_-][A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
]);
const WINDOWS_PATH_RE = /[A-Za-z]:\\[^\s"'<>|]+/g;
const POSIX_PATH_RE = /(^|[\s("'=:,])(\/(?:home|Users|root|etc|var|tmp|opt|mnt|private|srv)\/[^\s"'<>),;]*)/g;
const REDACTED = '[REDACTED]';

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

// ---------- 策略判定纯函数 ----------

export function evaluateActionPolicy({
  actionType,
  requestedLevel = 'L2',
  policy = {},
  l3UsedToday = 0,
} = {}) {
  if (typeof actionType !== 'string' || !ACTION_TYPE_RE.test(actionType)) {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.invalidAction };
  }
  if (!ACTION_LEVELS.includes(requestedLevel)) {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.invalidLevel };
  }
  const pol = policy && typeof policy === 'object' && !Array.isArray(policy) ? policy : {};
  if (pol.emergencyStop === true && requestedLevel !== 'L0') {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.emergencyStopActive };
  }
  if (requestedLevel === 'L0') {
    return {
      ok: true,
      decision: 'allow',
      level: 'L0',
      requiresConfirmation: false,
      mutatesExternal: false,
      code: ENVELOPE_CODES.allowed,
    };
  }
  if (requestedLevel === 'L1') {
    return {
      ok: true,
      decision: 'preview',
      level: 'L1',
      requiresConfirmation: false,
      mutatesExternal: false,
      code: ENVELOPE_CODES.allowed,
    };
  }
  if (requestedLevel === 'L2') {
    const ttlMs = clampInt(pol.confirmTtlMs, ENVELOPE_DEFAULTS.confirmTtlMs, 1, 86_400_000);
    return {
      ok: true,
      decision: 'confirm',
      level: 'L2',
      requiresConfirmation: true,
      mutatesExternal: true,
      ttlMs,
      code: ENVELOPE_CODES.requiresConfirmation,
    };
  }
  // L3：五道失败关闭闸门（顺序固定，不可调换）。
  if (pol.l3Enabled !== true) {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3Disabled };
  }
  const rawAllowlist = Array.isArray(pol.l3Allowlist) ? pol.l3Allowlist : [];
  if (rawAllowlist.some((entry) => String(entry ?? '').includes('*'))) {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3WildcardForbidden };
  }
  const allowlist = rawAllowlist
    .filter((entry) => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!allowlist.includes(actionType)) {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3NotAllowlisted };
  }
  const quota = clampInt(pol.l3DailyQuota, ENVELOPE_DEFAULTS.l3DailyQuota, 1, 100);
  const usedRaw = Number(l3UsedToday);
  const used = Number.isFinite(usedRaw) && usedRaw > 0 ? Math.trunc(usedRaw) : 0;
  if (used >= quota) {
    return { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3QuotaExceeded };
  }
  return {
    ok: true,
    decision: 'allow-l3',
    level: 'L3',
    requiresConfirmation: false,
    mutatesExternal: true,
    remainingQuota: quota - used - 1,
    code: ENVELOPE_CODES.allowed,
  };
}

// ---------- 脱敏与 CSV 工具 ----------

export function sanitizeAuditText(text, maxChars = 240) {
  const limit = clampInt(maxChars, 240, 1, 4000);
  if (typeof text !== 'string') return '';
  let value = text.replace(/\r\n?|\n/g, ' ').replace(ZERO_WIDTH_RE, '').replace(CONTROL_BIDI_RE, '');
  for (const pattern of SECRET_PATTERNS) value = value.replace(pattern, REDACTED);
  value = value.replace(WINDOWS_PATH_RE, REDACTED);
  value = value.replace(POSIX_PATH_RE, (match, prefix) => prefix + REDACTED);
  value = value.replace(/\s+/g, ' ').trim();
  const chars = Array.from(value);
  return chars.length > limit ? chars.slice(0, limit).join('') : value;
}

export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

// ---------- SQLite 审计台账 ----------

function formatDayKey(ms, timeZone) {
  const stamp = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: typeof timeZone === 'string' && timeZone ? timeZone : ENVELOPE_DEFAULTS.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(new Date(stamp));
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    if (year && month && day) return year + '-' + month + '-' + day;
  } catch { /* 非法时区/时间回退 UTC */ }
  try {
    return new Date(stamp).toISOString().slice(0, 10);
  } catch {
    return '1970-01-01';
  }
}

function invalidRecord(message) {
  const error = new Error('action-ledger-invalid-record: ' + message);
  error.code = 'envelope-invalid-record';
  return error;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function parseDetailJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function createActionLedger({ dbPath = ':memory:', now = () => Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  const filePath = typeof dbPath === 'string' && dbPath ? dbPath : ':memory:';
  if (filePath !== ':memory:') {
    try { fs.mkdirSync(path.dirname(filePath), { recursive: true }); } catch { /* 目录已存在或不可建，交给 DatabaseSync 报错 */ }
  }
  const db = new DatabaseSync(filePath);
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* 旧版本忽略 */ }
  if (filePath !== ':memory:') {
    try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_audit_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      day_key TEXT NOT NULL,
      level TEXT NOT NULL,
      action_type TEXT NOT NULL,
      decision TEXT NOT NULL,
      target_summary TEXT NOT NULL DEFAULT '',
      confirmed_by TEXT NOT NULL DEFAULT '',
      token_count INTEGER NOT NULL DEFAULT 0,
      cost_cny REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'recorded',
      detail_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_action_ledger_day ON action_audit_ledger(day_key);
    CREATE TABLE IF NOT EXISTS action_ledger_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  let closed = false;

  function dayKey(ms = now()) {
    return formatDayKey(ms, timeZone);
  }

  function record({
    level,
    actionType,
    decision,
    targetSummary = '',
    confirmedBy = '',
    tokenCount = 0,
    costCny = 0,
    status = 'recorded',
    detail = {},
  } = {}) {
    if (!ACTION_LEVELS.includes(level)) throw invalidRecord('level 必须是 L0/L1/L2/L3');
    if (typeof actionType !== 'string' || !ACTION_TYPE_RE.test(actionType)) throw invalidRecord('actionType 不合法');
    if (typeof decision !== 'string' || !decision.trim()) throw invalidRecord('decision 必须是非空字符串');
    if (!Number.isSafeInteger(tokenCount) || tokenCount < 0) throw invalidRecord('tokenCount 必须是非负整数');
    if (typeof costCny !== 'number' || !Number.isFinite(costCny) || costCny < 0) throw invalidRecord('costCny 必须是非负有限数');
    const at = Number(now());
    const stamp = Number.isFinite(at) ? Math.trunc(at) : Date.now();
    const day = dayKey(stamp);
    const cleanDecision = sanitizeAuditText(decision, 64);
    if (!cleanDecision) throw invalidRecord('decision 必须是非空字符串');
    let rawStatus = typeof status === 'string' && status.trim() ? status : 'recorded';
    const cleanStatus = sanitizeAuditText(rawStatus, 32) || 'recorded';
    let detailText = '{}';
    try {
      detailText = JSON.stringify(detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {});
    } catch {
      detailText = '{}';
    }
    detailText = sanitizeAuditText(detailText, 2000) || '{}';
    const info = db.prepare(
      `INSERT INTO action_audit_ledger
        (at, day_key, level, action_type, decision, target_summary, confirmed_by, token_count, cost_cny, status, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      stamp,
      day,
      level,
      actionType,
      cleanDecision,
      sanitizeAuditText(targetSummary, 240),
      sanitizeAuditText(confirmedBy, 120),
      tokenCount,
      round6(costCny),
      cleanStatus,
      detailText,
    );
    return { id: Number(info.lastInsertRowid), dayKey: day };
  }

  function setEmergencyStop(active) {
    const value = active === true ? '1' : '0';
    db.prepare(
      'INSERT INTO action_ledger_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('emergency_stop', value);
    return value === '1';
  }

  function isEmergencyStop() {
    const row = db.prepare('SELECT value FROM action_ledger_meta WHERE key = ?').get('emergency_stop');
    return Boolean(row && row.value === '1');
  }

  function countL3Today(actionType) {
    const day = dayKey();
    const hasFilter = typeof actionType === 'string' && actionType.trim() !== '';
    const row = hasFilter
      ? db.prepare(
        "SELECT COUNT(*) AS n FROM action_audit_ledger WHERE day_key = ? AND level = 'L3' AND decision = 'allow-l3' AND action_type = ?"
      ).get(day, actionType.trim())
      : db.prepare(
        "SELECT COUNT(*) AS n FROM action_audit_ledger WHERE day_key = ? AND level = 'L3' AND decision = 'allow-l3'"
      ).get(day);
    return Number(row?.n) || 0;
  }

  function listDay(dayKeyStr = dayKey()) {
    const rows = db.prepare(
      'SELECT * FROM action_audit_ledger WHERE day_key = ? ORDER BY at ASC, id ASC'
    ).all(String(dayKeyStr));
    return rows.map((row) => ({
      id: Number(row.id),
      at: Number(row.at),
      dayKey: String(row.day_key),
      level: String(row.level),
      actionType: String(row.action_type),
      decision: String(row.decision),
      targetSummary: String(row.target_summary),
      confirmedBy: String(row.confirmed_by),
      tokenCount: Number(row.token_count),
      costCny: Number(row.cost_cny),
      status: String(row.status),
      detail: parseDetailJson(row.detail_json),
    }));
  }

  function buildDailyReceipt({ dayKey: day = dayKey(), extraTokenCostCny = 0 } = {}) {
    const dayStr = String(day);
    const entries = listDay(dayStr);
    const byLevel = { L0: 0, L1: 0, L2: 0, L3: 0 };
    const byDecision = {};
    let totalTokens = 0;
    let costSum = 0;
    for (const entry of entries) {
      if (Object.hasOwn(byLevel, entry.level)) byLevel[entry.level] += 1;
      byDecision[entry.decision] = (byDecision[entry.decision] || 0) + 1;
      totalTokens += entry.tokenCount;
      costSum += entry.costCny;
    }
    const extraRaw = Number(extraTokenCostCny);
    const extra = Number.isFinite(extraRaw) && extraRaw > 0 ? extraRaw : 0;
    const totalCostCny = Math.round((costSum + extra) * 1e6) / 1e6;
    return {
      ok: true,
      dayKey: dayStr,
      emergencyStop: isEmergencyStop(),
      totalActions: entries.length,
      byLevel,
      byDecision,
      totalTokens,
      totalCostCny,
      entries,
    };
  }

  function exportReceiptCsv(day = dayKey()) {
    const receipt = buildDailyReceipt({ dayKey: day });
    const header = ['id', 'at', 'dayKey', 'level', 'actionType', 'decision', 'targetSummary', 'confirmedBy', 'tokenCount', 'costCny', 'status', 'detail'];
    const lines = [header.map((cell) => csvCell(cell)).join(',')];
    for (const entry of receipt.entries) {
      lines.push([
        csvCell(entry.id),
        csvCell(entry.at),
        csvCell(entry.dayKey),
        csvCell(entry.level),
        csvCell(entry.actionType),
        csvCell(entry.decision),
        csvCell(entry.targetSummary),
        csvCell(entry.confirmedBy),
        csvCell(entry.tokenCount),
        csvCell(entry.costCny),
        csvCell(entry.status),
        csvCell(JSON.stringify(entry.detail)),
      ].join(','));
    }
    return lines.join('\n') + '\n';
  }

  function exportReceiptJson(day = dayKey()) {
    return JSON.stringify(buildDailyReceipt({ dayKey: day }), null, 2);
  }

  function close() {
    if (closed) return;
    closed = true;
    try { db.close(); } catch { /* 已关闭则忽略 */ }
  }

  return {
    dayKey,
    record,
    setEmergencyStop,
    isEmergencyStop,
    countL3Today,
    listDay,
    buildDailyReceipt,
    exportReceiptCsv,
    exportReceiptJson,
    close,
  };
}
