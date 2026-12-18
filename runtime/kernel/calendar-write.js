// 受控日历写入核心：默认关闭；提案校验/冲突预览、幂等台账、每日上限、
// 写入后回读核验与 uncertain 锁定（不自动重发，只能只读 reconcile 解锁）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createCalendarDavAdapter,
  checkCalendarUrlShape,
  isValidEventUid,
} from '../../services/social/life/adapters/calendar-caldav/index.js';

const MAX_TIMESTAMP = 253402300799999;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_TITLE = 200;
const MAX_NOTE = 2000;
const MAX_LOCATION = 300;
const MAX_ETAG = 512;
const MAX_HREF = 512;
const UNSAFE_FIELD = /[\p{Cc}\p{Cs}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
const UNSAFE_PATH = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const DEDUPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/;
const BATCH_WORD = /(?:batch|cancelall|deleteall|bulk)/i;

export const CALENDAR_WRITE_STATUSES = Object.freeze(['pending', 'applied', 'uncertain', 'failed', 'cancelled']);

export const CALENDAR_WRITE_CODES = Object.freeze({
  disabled: 'calendar-write-disabled',
  unconfigured: 'calendar-write-unconfigured',
  invalid: 'calendar-write-invalid',
  injection: 'calendar-write-injection',
  batchForbidden: 'calendar-batch-forbidden',
  dedupeConflict: 'calendar-write-dedupe-conflict',
  uncertainLocked: 'calendar-uncertain-locked',
  uncertain: 'calendar-write-uncertain',
  dailyLimit: 'calendar-write-daily-limit',
  notFound: 'calendar-write-not-found',
  ledgerUnavailable: 'calendar-write-ledger-unavailable',
  etagMissing: 'calendar-write-etag-missing',
  conflict: 'caldav-conflict',
});

export const DEFAULT_CALENDAR_WRITE = Object.freeze({
  enabled: false,
  calendarUrl: '',
  dailyLimit: 20,
  maxDurationMs: MAX_DURATION_MS,
  timeZone: 'Asia/Shanghai',
});

const LEDGER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS calendar_write_ledger (
    dedupe_key TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','applied','uncertain','failed','cancelled')),
    uid TEXT,
    etag TEXT,
    href TEXT,
    title TEXT NOT NULL,
    start_at INTEGER NOT NULL,
    end_at INTEGER NOT NULL,
    note TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    day_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_error TEXT,
    result_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_write_day ON calendar_write_ledger(day_key);
  CREATE INDEX IF NOT EXISTS idx_calendar_write_uid ON calendar_write_ledger(uid);
`;

const failure = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
const hashText = value => crypto.createHash('sha256').update(value).digest('hex');
const charLength = value => Array.from(String(value ?? '')).length;
const safeTime = value => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_TIMESTAMP ? n : null;
};
const clampInt = (value, fallback, min, max) =>
  Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;

function parseJson(text) {
  if (text == null || text === '') return null;
  try { return JSON.parse(text); } catch { return null; }
}

function dayKey(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(ms));
    const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function validateText(value, { field, max, required = false }) {
  if (value == null) value = '';
  if (typeof value !== 'string') return failure(CALENDAR_WRITE_CODES.invalid, `${field} 必须是字符串。`, { field });
  if (UNSAFE_FIELD.test(value)) {
    return failure(CALENDAR_WRITE_CODES.injection, `${field} 含有换行、控制字符或双向控制符，已拒绝。`, { field, reason: 'ics-injection' });
  }
  const text = value.trim();
  if (required && !text) return failure(CALENDAR_WRITE_CODES.invalid, `${field} 不能为空。`, { field });
  if (charLength(text) > max) return failure(CALENDAR_WRITE_CODES.invalid, `${field} 超过长度上限。`, { field });
  return { ok: true, value: text };
}

function validateDedupeKey(value) {
  if (typeof value !== 'string' || !DEDUPE_RE.test(value)) {
    return failure(CALENDAR_WRITE_CODES.invalid, 'dedupeKey 缺失或格式无效。', { field: 'dedupeKey' });
  }
  return { ok: true, value };
}

function validateUid(value, { required = false } = {}) {
  if (value == null || value === '') {
    return required ? failure(CALENDAR_WRITE_CODES.invalid, '该操作缺少目标事件 UID。', { field: 'uid' }) : { ok: true, value: null };
  }
  if (typeof value !== 'string') return failure(CALENDAR_WRITE_CODES.invalid, 'uid 必须是字符串。', { field: 'uid' });
  if (UNSAFE_FIELD.test(value)) {
    return failure(CALENDAR_WRITE_CODES.injection, 'uid 含有换行或控制字符，已拒绝。', { field: 'uid', reason: 'ics-injection' });
  }
  if (!isValidEventUid(value)) return failure(CALENDAR_WRITE_CODES.invalid, 'uid 格式无效。', { field: 'uid' });
  return { ok: true, value };
}

function validateOptionalHeader(value, field, max) {
  if (value == null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return failure(CALENDAR_WRITE_CODES.invalid, `${field} 必须是字符串。`, { field });
  if (UNSAFE_FIELD.test(value)) {
    return failure(CALENDAR_WRITE_CODES.injection, `${field} 含有换行或控制字符，已拒绝。`, { field, reason: 'ics-injection' });
  }
  const text = value.trim();
  if (!text || text.length > max) return failure(CALENDAR_WRITE_CODES.invalid, `${field} 无效或超过长度上限。`, { field });
  return { ok: true, value: text };
}

function normalizeProposal(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure(CALENDAR_WRITE_CODES.invalid, '日历写入提案必须是单个对象。');
  }
  if (Array.isArray(input.items) || Array.isArray(input.events) || Array.isArray(input.uids) ||
      Array.isArray(input.uid) || Array.isArray(input.dedupeKeys)) {
    return failure(CALENDAR_WRITE_CODES.batchForbidden, '禁止批量删除或批量写入，请一次只处理一个日程。');
  }
  const action = input.action;
  if (typeof action === 'string' && BATCH_WORD.test(action.replace(/[\s_-]/g, ''))) {
    return failure(CALENDAR_WRITE_CODES.batchForbidden, '禁止批量删除或批量写入，只允许单个日程操作。');
  }
  if (!['create', 'reschedule', 'cancel'].includes(action)) {
    return failure(CALENDAR_WRITE_CODES.invalid, 'action 必须是 create、reschedule 或 cancel。', { field: 'action' });
  }
  const dedupe = validateDedupeKey(input.dedupeKey);
  if (!dedupe.ok) return dedupe;
  const uid = validateUid(input.uid, { required: action !== 'create' });
  if (!uid.ok) return uid;
  const titleRequired = action !== 'cancel';
  const title = validateText(input.title ?? input.summary ?? '', { field: 'title', max: MAX_TITLE, required: titleRequired });
  if (!title.ok) return title;
  const note = validateText(input.note ?? input.description ?? '', { field: 'note', max: MAX_NOTE });
  if (!note.ok) return note;
  const location = validateText(input.location ?? '', { field: 'location', max: MAX_LOCATION });
  if (!location.ok) return location;
  const etag = validateOptionalHeader(input.etag, 'etag', MAX_ETAG);
  if (!etag.ok) return etag;
  const href = validateOptionalHeader(input.href, 'href', MAX_HREF);
  if (!href.ok) return href;
  const startAt = safeTime(input.startAt);
  const endAt = safeTime(input.endAt);
  const requiresTime = action !== 'cancel';
  if (requiresTime && (startAt === null || endAt === null)) {
    return failure(CALENDAR_WRITE_CODES.invalid, '事件起止时间必须是有效的毫秒时间戳。', { field: 'startAt' });
  }
  const effectiveStart = startAt ?? 0;
  const effectiveEnd = endAt ?? 0;
  if (requiresTime) {
    if (endAt <= startAt) return failure(CALENDAR_WRITE_CODES.invalid, '事件结束时间必须晚于开始时间。', { field: 'endAt' });
    const durationMs = endAt - startAt;
    if (durationMs > MAX_DURATION_MS) {
      return failure(CALENDAR_WRITE_CODES.invalid, '单个事件时长不能超过 24 小时。', { field: 'endAt' });
    }
    if (startAt <= now) return failure(CALENDAR_WRITE_CODES.invalid, '事件开始时间已过去或已过期，不能写入。', { field: 'startAt' });
  }
  const durationMs = requiresTime ? endAt - startAt : 0;
  const requestHash = hashText(JSON.stringify([action, uid.value, title.value, startAt, endAt, note.value, location.value]));
  return {
    ok: true,
    proposal: {
      action, dedupeKey: dedupe.value, uid: uid.value, title: title.value,
      note: note.value, location: location.value, startAt: effectiveStart, endAt: effectiveEnd, durationMs,
      etag: etag.value, href: href.value, requestHash,
    },
  };
}

function normalizeBusy(busy) {
  const source = Array.isArray(busy) ? busy : Array.isArray(busy?.intervals) ? busy.intervals : [];
  const rows = [];
  for (const item of source.slice(0, 1000)) {
    const start = item?.start ?? item?.startAt;
    const end = item?.end ?? item?.endAt;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > MAX_TIMESTAMP) continue;
    rows.push({ startAt: start, endAt: end });
  }
  return rows.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
}

function conflictsWith(busy, startAt, endAt) {
  return normalizeBusy(busy)
    .filter(item => item.startAt < endAt && item.endAt > startAt)
    .slice(0, 50);
}

function canonicalLedgerPath(input) {
  if (input === undefined || input === null || input === '' || input === ':memory:') {
    return { ok: true, path: ':memory:', persistent: false };
  }
  if (typeof input !== 'string' || input.length > 1024 || UNSAFE_PATH.test(input)) return { ok: false };
  if (process.platform === 'win32') {
    if (/^[\\/]{2}/.test(input) || !/^[A-Za-z]:[\\/]/.test(input)) return { ok: false };
  } else if (!input.startsWith('/') || input.startsWith('//')) return { ok: false };
  if (input.split(/[\\/]+/).some(part => part === '..') || !path.isAbsolute(input)) return { ok: false };
  const resolved = path.resolve(input);
  if (resolved === path.parse(resolved).root) return { ok: false };
  return { ok: true, path: resolved, persistent: true };
}

function hasLedgerTable(db) {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'calendar_write_ledger'").get());
}

function rowEntry(row) {
  if (!row) return null;
  return {
    dedupeKey: row.dedupe_key,
    requestHash: row.request_hash,
    action: row.action,
    status: row.status,
    uid: row.uid ?? null,
    etag: row.etag ?? null,
    href: row.href ?? null,
    title: row.title ?? '',
    startAt: Number(row.start_at),
    endAt: Number(row.end_at),
    note: row.note ?? '',
    attempts: Number(row.attempts),
    dayKey: row.day_key,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastError: row.last_error ?? null,
    result: parseJson(row.result_json),
  };
}

function readEntry(db, dedupeKey) {
  return rowEntry(db.prepare('SELECT * FROM calendar_write_ledger WHERE dedupe_key = ?').get(dedupeKey));
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  }
}

function updateEntry(db, dedupeKey, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sql = `UPDATE calendar_write_ledger SET ${keys.map(key => `${key} = ?`).join(', ')} WHERE dedupe_key = ?`;
  db.prepare(sql).run(...keys.map(key => fields[key]), dedupeKey);
}

function dayUsage(db, day, excludeKey = null) {
  const row = excludeKey
    ? db.prepare('SELECT COUNT(*) AS n FROM calendar_write_ledger WHERE day_key = ? AND dedupe_key <> ?').get(day, excludeKey)
    : db.prepare('SELECT COUNT(*) AS n FROM calendar_write_ledger WHERE day_key = ?').get(day);
  return Number(row?.n ?? 0);
}

function recordedResponse(entry, extra = {}) {
  const stored = entry.result && typeof entry.result === 'object' ? entry.result : {};
  const base = {
    ok: true,
    action: entry.action,
    state: entry.status,
    status: entry.status,
    dedupeKey: entry.dedupeKey,
    uid: entry.uid,
    etag: entry.etag,
    href: entry.href,
    title: entry.title,
    startAt: entry.startAt,
    endAt: entry.endAt,
    verified: true,
    ...stored,
  };
  return {
    ...base,
    ok: true,
    dedupeKey: entry.dedupeKey,
    state: entry.status,
    status: entry.status,
    idempotent: true,
    ...extra,
  };
}

function lockedResponse(entry, message) {
  return {
    ok: false,
    uncertain: true,
    code: CALENDAR_WRITE_CODES.uncertainLocked,
    state: 'uncertain',
    dedupeKey: entry.dedupeKey,
    ...(entry.uid ? { uid: entry.uid } : {}),
    message,
  };
}

function verifyEvent(event, expected) {
  const mismatch = [];
  if (!event || event.uid !== expected.uid) mismatch.push('uid');
  if (!event || event.startAt !== expected.startAt) mismatch.push('startAt');
  if (!event || event.endAt !== expected.endAt) mismatch.push('endAt');
  if (!event || event.title !== expected.title) mismatch.push('title');
  if (event && String(event.status || '').toUpperCase() === 'CANCELLED') mismatch.push('status');
  return mismatch;
}

export function createCalendarWrite(config = {}, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const opts = options && typeof options === 'object' ? options : {};
  const enabled = cfg.enabled === true;
  const calendarUrlRaw = String(cfg.calendarUrl ?? cfg.url ?? cfg.endpoint ?? '').trim();
  const injectedAdapter = opts.adapter ?? cfg.adapter ?? null;
  const adapterUrl = injectedAdapter && typeof injectedAdapter === 'object' &&
    typeof injectedAdapter.calendarUrl === 'string' ? injectedAdapter.calendarUrl.trim() : '';
  const targetUrl = calendarUrlRaw || adapterUrl;
  const allowedHosts = Array.isArray(cfg.allowedHosts ?? opts.allowedHosts) ? (cfg.allowedHosts ?? opts.allowedHosts) : [];
  const dailyLimit = clampInt(cfg.dailyLimit ?? opts.dailyLimit, DEFAULT_CALENDAR_WRITE.dailyLimit, 1, 100);
  const timeZone = typeof (cfg.timeZone ?? opts.timeZone) === 'string' && (cfg.timeZone ?? opts.timeZone).trim()
    ? (cfg.timeZone ?? opts.timeZone).trim() : DEFAULT_CALENDAR_WRITE.timeZone;
  const adapterTimeoutMs = clampInt(cfg.timeoutMs ?? opts.timeoutMs, 15000, 10, 60000);
  const nowOption = opts.now ?? cfg.now;
  const clock = typeof nowOption === 'function' ? nowOption : Date.now;
  const fetchImpl = opts.fetchImpl ?? cfg.fetchImpl;
  const ledgerDbOption = opts.db ?? cfg.db ?? null;
  const ledgerPathInfo = canonicalLedgerPath(
    opts.ledgerDbPath ?? cfg.ledgerDbPath ?? opts.dbPath ?? cfg.dbPath ?? opts.ledgerPath ?? cfg.ledgerPath ?? ':memory:'
  );
  let ledger = null;

  function nowValue() {
    try { return safeTime(clock()) ?? safeTime(Date.now()) ?? 1; } catch { return safeTime(Date.now()) ?? 1; }
  }

  function callAdapter(fn, args, timeoutCode = 'caldav-uncertain') {
    let timer;
    return Promise.race([
      Promise.resolve().then(() => fn(args)).then(value => ({ value }), error => ({ error })),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), adapterTimeoutMs);
        timer.unref?.();
      }),
    ]).then(race => {
      clearTimeout(timer);
      if (race.timeout) return { ok: false, uncertain: true, code: timeoutCode, message: 'CalDAV 调用超时，结果未知。' };
      if (race.error) return { ok: false, uncertain: true, code: timeoutCode, message: 'CalDAV 调用异常，结果未知。' };
      return race.value;
    });
  }

  function gate() {
    if (!enabled) {
      return failure(CALENDAR_WRITE_CODES.disabled, '日历写入默认关闭；需显式开启并配置目标日历后才能继续。');
    }
    if (!targetUrl) {
      return failure(CALENDAR_WRITE_CODES.unconfigured, '未配置目标 CalDAV 日历地址。');
    }
    const shape = checkCalendarUrlShape(targetUrl, { allowedHosts });
    if (!shape.ok) {
      return failure(CALENDAR_WRITE_CODES.unconfigured, '目标日历地址未通过 HTTPS/公网安全校验。');
    }
    return null;
  }

  function adapterClient() {
    if (injectedAdapter) {
      const required = ['createEvent', 'updateEvent', 'cancelEvent', 'getEvent'];
      if (!required.every(name => typeof injectedAdapter[name] === 'function')) return null;
      return injectedAdapter;
    }
    return createCalendarDavAdapter({
      calendarUrl: targetUrl,
      fetchImpl,
      allowedHosts,
      timeoutMs: cfg.timeoutMs ?? opts.timeoutMs,
      now: clock,
      headers: cfg.headers ?? opts.headers,
      credentials: cfg.credentials ?? opts.credentials,
      username: cfg.username ?? opts.username,
      password: cfg.password ?? opts.password,
      token: cfg.token ?? opts.token,
      authorization: cfg.authorization ?? opts.authorization,
      resolve: opts.resolve ?? cfg.resolve,
    });
  }

  function closeLedger(onlyOwned = false) {
    if (!ledger) return;
    if (ledger.owned || !onlyOwned) {
      if (ledger.owned) { try { ledger.db.close(); } catch { /* ignore */ } }
      ledger = null;
    }
  }

  function openLedger({ create = true } = {}) {
    if (ledger) return { ok: true, db: ledger.db };
    try {
      if (ledgerDbOption) {
        if (typeof ledgerDbOption.exec !== 'function' || typeof ledgerDbOption.prepare !== 'function') {
          return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '传入的日历写入台账句柄不可用。');
        }
        if (create) ledgerDbOption.exec(LEDGER_SCHEMA);
        else if (!hasLedgerTable(ledgerDbOption)) return { ok: false, missing: true };
        ledger = { db: ledgerDbOption, owned: false };
        return { ok: true, db: ledger.db };
      }
      if (!ledgerPathInfo.ok) {
        return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '日历写入台账路径无效。');
      }
      if (!create) {
        if (!ledgerPathInfo.persistent || !fs.existsSync(ledgerPathInfo.path)) return { ok: false, missing: true };
        const db = new DatabaseSync(ledgerPathInfo.path);
        try {
          if (!hasLedgerTable(db)) { try { db.close(); } catch { /* ignore */ } return { ok: false, missing: true }; }
        } catch (error) {
          try { db.close(); } catch { /* ignore */ }
          throw error;
        }
        ledger = { db, owned: true };
        return { ok: true, db };
      }
      if (ledgerPathInfo.persistent) fs.mkdirSync(path.dirname(ledgerPathInfo.path), { recursive: true });
      const db = new DatabaseSync(ledgerPathInfo.path);
      try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* best effort */ }
      db.exec(LEDGER_SCHEMA);
      ledger = { db, owned: true };
      return { ok: true, db };
    } catch {
      closeLedger(true);
      return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '日历写入台账数据库不可用。');
    }
  }

  function previewCalendarWrite(input, busyWindows = []) {
    const blocked = gate();
    if (blocked) return blocked;
    const now = nowValue();
    const checked = normalizeProposal(input, now);
    if (!checked.ok) return checked;
    const proposal = checked.proposal;
    const conflicts = proposal.action === 'cancel' ? [] : conflictsWith(busyWindows, proposal.startAt, proposal.endAt);
    return {
      ok: true,
      action: proposal.action,
      title: proposal.title,
      startAt: proposal.startAt,
      endAt: proposal.endAt,
      durationMs: proposal.durationMs,
      ...(proposal.uid ? { uid: proposal.uid } : {}),
      ...(proposal.note ? { note: proposal.note } : {}),
      ...(proposal.location ? { location: proposal.location } : {}),
      dedupeKey: proposal.dedupeKey,
      conflicts,
      hasConflict: conflicts.length > 0,
    };
  }

  async function markUncertain(db, dedupeKey, { at, code, etag, href }) {
    return withTransaction(db, () => {
      updateEntry(db, dedupeKey, {
        status: 'uncertain',
        updated_at: at,
        last_error: String(code || 'uncertain').slice(0, 500),
        result_json: null,
        ...(etag !== undefined ? { etag } : {}),
        ...(href !== undefined ? { href } : {}),
      });
      return readEntry(db, dedupeKey);
    });
  }

  async function markFailed(db, dedupeKey, { at, code }) {
    return withTransaction(db, () => {
      updateEntry(db, dedupeKey, {
        status: 'failed', updated_at: at, last_error: String(code || 'failed').slice(0, 500), result_json: null,
      });
      return readEntry(db, dedupeKey);
    });
  }

  function markSuccess(db, dedupeKey, { at, status, etag, href, result }) {
    return withTransaction(db, () => {
      updateEntry(db, dedupeKey, {
        status, updated_at: at, etag: etag ?? null, href: href ?? null,
        last_error: null, result_json: JSON.stringify(result),
      });
      return readEntry(db, dedupeKey);
    });
  }

  async function applyCalendarWrite(input) {
    const blocked = gate();
    if (blocked) return blocked;
    const at = nowValue();
    const today = dayKey(at, timeZone);
    const checked = normalizeProposal(input, at);
    if (!checked.ok) return checked;
    const proposal = checked.proposal;
    const effectiveUid = proposal.uid || (proposal.action === 'create' ? 'cal-' + crypto.randomUUID() : null);
    const client = adapterClient();
    if (!client) return failure(CALENDAR_WRITE_CODES.unconfigured, '未配置可用的 CalDAV 写入适配器。');
    const opened = openLedger({ create: true });
    if (!opened.ok) return opened;
    const db = opened.db;

    let claim;
    try {
      claim = withTransaction(db, () => {
        const existing = readEntry(db, proposal.dedupeKey);
        if (existing) {
          if (existing.requestHash !== proposal.requestHash) return { kind: 'dedupe-conflict' };
          if (existing.status === 'applied' || existing.status === 'cancelled') return { kind: 'done', entry: existing };
          if (existing.status === 'uncertain') return { kind: 'locked', entry: existing };
          if (existing.status === 'pending') {
            updateEntry(db, proposal.dedupeKey, {
              status: 'uncertain', updated_at: at, last_error: '遗留 pending 记录，需 reconcile 核实',
            });
            return { kind: 'locked', entry: readEntry(db, proposal.dedupeKey) };
          }
          if (existing.status === 'failed') {
            if (existing.dayKey !== today) {
              const used = dayUsage(db, today, proposal.dedupeKey);
              if (used >= dailyLimit) return { kind: 'limit', used };
            }
            updateEntry(db, proposal.dedupeKey, {
              status: 'pending', request_hash: proposal.requestHash, action: proposal.action,
              uid: effectiveUid, etag: proposal.etag, href: proposal.href, title: proposal.title,
              start_at: proposal.startAt, end_at: proposal.endAt, note: proposal.note,
              attempts: existing.attempts + 1, day_key: today, updated_at: at,
              last_error: null, result_json: null,
            });
            return { kind: 'claimed', entry: readEntry(db, proposal.dedupeKey), retried: true, used: dayUsage(db, today) };
          }
          return { kind: 'dedupe-conflict' };
        }
        const used = dayUsage(db, today);
        if (used >= dailyLimit) return { kind: 'limit', used };
        db.prepare(
          'INSERT INTO calendar_write_ledger(dedupe_key, request_hash, action, status, uid, etag, href, title, ' +
          'start_at, end_at, note, attempts, day_key, created_at, updated_at, last_error, result_json) ' +
          "VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, NULL)"
        ).run(proposal.dedupeKey, proposal.requestHash, proposal.action, effectiveUid, proposal.etag, proposal.href,
          proposal.title, proposal.startAt, proposal.endAt, proposal.note, today, at, at);
        const entry = readEntry(db, proposal.dedupeKey);
        if (!entry || entry.status !== 'pending') throw new Error('日历写入台账登记失败');
        return { kind: 'claimed', entry, retried: false, used: used + 1 };
      });
    } catch {
      return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '日历写入台账暂时不可用，未发起写入。');
    }

    if (claim.kind === 'done') return recordedResponse(claim.entry);
    if (claim.kind === 'locked') {
      return lockedResponse(claim.entry, '上次写入结果未确认，已锁定；请先执行只读 reconcileCalendarWrite 核实，不会自动重发。');
    }
    if (claim.kind === 'dedupe-conflict') {
      return failure(CALENDAR_WRITE_CODES.dedupeConflict, '同一 dedupeKey 已用于不同的日程内容，已拒绝。', {
        state: 'rejected', dedupeKey: proposal.dedupeKey,
      });
    }
    if (claim.kind === 'limit') {
      return failure(CALENDAR_WRITE_CODES.dailyLimit, '已达到今日日历写入上限，本次未发起外部写入。', {
        state: 'rejected', dedupeKey: proposal.dedupeKey, dayKey: today,
        dailyLimit, dailyUsed: claim.used, remaining: 0,
      });
    }

    let etag = proposal.etag || null;
    let href = proposal.href || claim.entry.href || null;
    const failBeforeWrite = async (result) => {
      try { await markFailed(db, proposal.dedupeKey, { at: nowValue(), code: result.code || 'write-failed' }); } catch { /* fail closed */ }
      return {
        ok: false, state: 'failed', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
        code: result.code || 'calendar-write-failed', message: result.message || '日历写入失败，未修改外部日历。',
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.conflict ? { conflict: true } : {}),
      };
    };

    try {
      if (proposal.action !== 'create' && !etag) {
        let current;
        try { current = await callAdapter(payload => client.getEvent(payload), { uid: effectiveUid, ...(href ? { href } : {}) }, 'caldav-uncertain'); } catch {
          current = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '读取当前日程失败。' };
        }
        if (!current || !current.ok) {
          const preflight = { ...(current || {}), message: '读取当前日程失败，未发起写入。' };
          preflight.uncertain = false;
          return failBeforeWrite(preflight);
        }
        etag = current.etag || null;
        if (!etag) return failBeforeWrite({ code: CALENDAR_WRITE_CODES.etagMissing, message: '当前日程缺少 ETag，无法安全条件写入。' });
      }
      if (etag || href) {
        withTransaction(db, () => updateEntry(db, proposal.dedupeKey, {
          etag: etag ?? claim.entry.etag, href: href ?? claim.entry.href, updated_at: nowValue(),
        }));
      }

      let written;
      try {
        if (proposal.action === 'create') {
          written = await callAdapter(payload => client.createEvent(payload), {
            uid: effectiveUid, title: proposal.title, startAt: proposal.startAt, endAt: proposal.endAt,
            note: proposal.note, location: proposal.location,
          });
        } else if (proposal.action === 'reschedule') {
          written = await callAdapter(payload => client.updateEvent(payload), {
            uid: effectiveUid, etag, title: proposal.title, startAt: proposal.startAt, endAt: proposal.endAt,
            note: proposal.note, location: proposal.location, ...(href ? { href } : {}),
          });
        } else {
          written = await callAdapter(payload => client.cancelEvent(payload), { uid: effectiveUid, etag, ...(href ? { href } : {}) });
        }
      } catch {
        written = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '日历适配器异常，结果未知。' };
      }
      if (!written || typeof written !== 'object') {
        written = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '日历适配器未返回有效结果。' };
      }
      if (!written.ok) {
        if (written.uncertain === true || written.code === 'caldav-uncertain') {
          try { await markUncertain(db, proposal.dedupeKey, { at: nowValue(), code: written.code || 'caldav-uncertain', etag, href }); } catch { /* locked later */ }
          return {
            ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'adapter-uncertain',
            state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
            causeCode: written.code || 'caldav-uncertain',
            message: '外部日历请求超时或结果未知，已标记 uncertain 并锁定；不会自动重发，请先只读 reconcile 核实。',
          };
        }
        const conflict = written.code === 'caldav-conflict';
        try { await markFailed(db, proposal.dedupeKey, { at: nowValue(), code: written.code || 'write-failed' }); } catch { /* ignore */ }
        return {
          ok: false, state: 'failed', conflict, dedupeKey: proposal.dedupeKey, uid: effectiveUid,
          code: written.code || 'calendar-write-failed', message: written.message || '日历写入失败。',
          ...(written.status !== undefined ? { status: written.status } : {}),
        };
      }

      const writtenHref = written.href || href || null;
      const writtenEtag = written.etag ?? etag ?? null;
      if (writtenHref || writtenEtag) {
        try {
          withTransaction(db, () => updateEntry(db, proposal.dedupeKey, {
            etag: writtenEtag, href: writtenHref, updated_at: nowValue(),
          }));
        } catch { /* readback still decides final state */ }
      }

      let readback;
      try { readback = await callAdapter(payload => client.getEvent(payload), { uid: effectiveUid, ...(writtenHref ? { href: writtenHref } : {}) }); } catch {
        readback = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '回读异常。' };
      }
      if (!readback || typeof readback !== 'object') {
        readback = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '回读无有效结果。' };
      }

      let finalStatus = null;
      let finalEtag = writtenEtag;
      if (proposal.action === 'cancel') {
        if (readback.ok) {
          const event = readback.event;
          if (event && event.uid === effectiveUid && String(event.status || '').toUpperCase() === 'CANCELLED') {
            finalStatus = 'cancelled';
            finalEtag = readback.etag ?? null;
          } else {
            try { await markUncertain(db, proposal.dedupeKey, { at: nowValue(), code: 'readback-mismatch', etag: writtenEtag, href: writtenHref }); } catch { /* ignore */ }
            return {
              ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'readback-mismatch',
              state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
              mismatches: ['uid', 'status'], message: '取消后回读仍显示事件有效，已标记 uncertain，请先只读 reconcile 核实。',
            };
          }
        } else if (readback.uncertain !== true && readback.code === 'caldav-not-found') {
          finalStatus = 'cancelled';
          finalEtag = null;
        } else {
          try { await markUncertain(db, proposal.dedupeKey, { at: nowValue(), code: 'readback-failed', etag: writtenEtag, href: writtenHref }); } catch { /* ignore */ }
          return {
            ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'readback-failed',
            state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
            causeCode: readback.code || 'caldav-uncertain',
            message: '取消后回读失败，已标记 uncertain，请先只读 reconcile 核实。',
          };
        }
      } else {
        if (!readback.ok) {
          try { await markUncertain(db, proposal.dedupeKey, { at: nowValue(), code: 'readback-failed', etag: writtenEtag, href: writtenHref }); } catch { /* ignore */ }
          return {
            ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'readback-failed',
            state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
            causeCode: readback.code || 'caldav-uncertain',
            message: '写入后回读失败，已标记 uncertain 并锁定；不会自动重发，请先只读 reconcile 核实。',
          };
        }
        const event = readback.event;
        const mismatches = verifyEvent(event, {
          uid: effectiveUid, startAt: proposal.startAt, endAt: proposal.endAt, title: proposal.title,
        });
        if (mismatches.length) {
          try { await markUncertain(db, proposal.dedupeKey, { at: nowValue(), code: 'readback-mismatch', etag: writtenEtag, href: writtenHref }); } catch { /* ignore */ }
          return {
            ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'readback-mismatch',
            state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid, mismatches,
            message: '写入后回读与提案不一致，已标记 uncertain 并锁定；不会自动重发，请先只读 reconcile 核实。',
          };
        }
        finalStatus = 'applied';
        finalEtag = readback.etag ?? writtenEtag;
      }

      const finalAt = nowValue();
      const usage = dayUsage(db, today);
      const response = {
        ok: true, action: proposal.action, state: finalStatus, status: finalStatus,
        dedupeKey: proposal.dedupeKey, uid: effectiveUid, etag: finalEtag, href: writtenHref,
        title: proposal.title, startAt: proposal.startAt, endAt: proposal.endAt,
        verified: true, idempotent: false, reconciled: false,
        daily: { dayKey: today, limit: dailyLimit, used: usage, remaining: Math.max(0, dailyLimit - usage) },
      };
      try {
        const saved = markSuccess(db, proposal.dedupeKey, {
          at: finalAt, status: finalStatus, etag: finalEtag, href: writtenHref, result: response,
        });
        if (!saved || saved.status !== finalStatus) throw new Error('ledger not saved');
        return response;
      } catch {
        try { await markUncertain(db, proposal.dedupeKey, { at: finalAt, code: 'ledger-write-failed', etag: finalEtag, href: writtenHref }); } catch { /* ignore */ }
        return {
          ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'ledger-write-failed',
          state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
          message: '外部写入已回读，但台账未能确认落盘；已按 uncertain 锁定，请先只读 reconcile 核实。',
        };
      }
    } catch {
      try { await markUncertain(db, proposal.dedupeKey, { at: nowValue(), code: 'internal-error', etag, href }); } catch { /* ignore */ }
      return {
        ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'internal-error',
        state: 'uncertain', dedupeKey: proposal.dedupeKey, uid: effectiveUid,
        message: '日历写入遇到异常，结果未确认；已按 uncertain 锁定，不会自动重发。',
      };
    }
  }

  async function reconcileCalendarWrite(dedupeKey) {
    const blocked = gate();
    if (blocked) return blocked;
    const checkedKey = validateDedupeKey(dedupeKey);
    if (!checkedKey.ok) return checkedKey;
    const key = checkedKey.value;
    const client = adapterClient();
    if (!client) return failure(CALENDAR_WRITE_CODES.unconfigured, '未配置可用的 CalDAV 读取适配器。');
    const opened = openLedger({ create: false });
    if (!opened.ok) {
      if (opened.missing) return failure(CALENDAR_WRITE_CODES.notFound, '未找到对应的日历写入台账记录。', { dedupeKey: key });
      return opened;
    }
    const db = opened.db;
    let entry;
    try { entry = readEntry(db, key); } catch {
      return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '日历写入台账暂时不可用。');
    }
    if (!entry) return failure(CALENDAR_WRITE_CODES.notFound, '未找到对应的日历写入台账记录。', { dedupeKey: key });
    if (entry.status === 'applied' || entry.status === 'cancelled') {
      return recordedResponse(entry, { reconciled: false });
    }
    if (entry.status === 'failed') {
      return {
        ok: true, reconciled: false, state: 'failed', applied: false, dedupeKey: key, uid: entry.uid,
        message: entry.lastError || '该写入已标记 failed，可重新发起。',
      };
    }
    if (!entry.uid) {
      return lockedResponse(entry, '台账缺少事件 UID，无法只读核实，保持 uncertain 锁定。');
    }
    const at = nowValue();
    let readback;
    try { readback = await callAdapter(payload => client.getEvent(payload), { uid: entry.uid, ...(entry.href ? { href: entry.href } : {}) }); } catch {
      readback = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '只读回读异常。' };
    }
    if (!readback || typeof readback !== 'object') {
      readback = { ok: false, uncertain: true, code: 'caldav-uncertain', message: '只读回读无有效结果。' };
    }

    const mismatchMessage = '只读回读与台账目标不一致，保持 uncertain 锁定；不会自动重发。';
    if (entry.action === 'cancel') {
      let cancelled = false;
      if (readback.ok) {
        const event = readback.event;
        cancelled = Boolean(event && event.uid === entry.uid && String(event.status || '').toUpperCase() === 'CANCELLED');
      } else if (readback.uncertain !== true && readback.code === 'caldav-not-found') {
        cancelled = true;
      }
      if (cancelled) {
        try {
          const result = {
            ok: true, action: 'cancel', state: 'cancelled', status: 'cancelled', dedupeKey: key,
            uid: entry.uid, etag: readback.etag ?? null, href: entry.href, title: entry.title,
            startAt: entry.startAt, endAt: entry.endAt, verified: true, idempotent: false, reconciled: true,
          };
          const saved = markSuccess(db, key, {
            at, status: 'cancelled', etag: readback.etag ?? null, href: entry.href, result,
          });
          if (!saved || saved.status !== 'cancelled') throw new Error('ledger not saved');
          return result;
        } catch {
          return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '回读已确认取消，但台账暂不可更新。', { state: 'uncertain', dedupeKey: key });
        }
      }
      if (!readback.ok && readback.uncertain !== true && ['caldav-auth', 'caldav-http', 'caldav-invalid-response'].includes(readback.code)) {
        try { await markUncertain(db, key, { at, code: 'reconcile-' + readback.code }); } catch { /* ignore */ }
        return {
          ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertain, reason: 'reconcile-unavailable',
          state: 'uncertain', dedupeKey: key, uid: entry.uid, causeCode: readback.code, message: mismatchMessage,
        };
      }
      try { await markUncertain(db, key, { at, code: readback.ok ? 'reconcile-mismatch' : 'reconcile-unavailable' }); } catch { /* ignore */ }
      return {
        ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertainLocked,
        reason: readback.ok ? 'reconcile-mismatch' : 'reconcile-unavailable',
        state: 'uncertain', dedupeKey: key, uid: entry.uid,
        ...(readback.ok ? { mismatches: ['status'] } : readback.code ? { causeCode: readback.code } : {}),
        message: readback.ok ? mismatchMessage : '只读回读暂不可用，保持 uncertain 锁定。',
      };
    }

    if (readback.ok) {
      const mismatches = verifyEvent(readback.event, {
        uid: entry.uid, startAt: entry.startAt, endAt: entry.endAt, title: entry.title,
      });
      if (!mismatches.length) {
        try {
          const etag = readback.etag ?? entry.etag ?? null;
          const result = {
            ok: true, action: entry.action, state: 'applied', status: 'applied', dedupeKey: key,
            uid: entry.uid, etag, href: entry.href, title: entry.title,
            startAt: entry.startAt, endAt: entry.endAt, verified: true, idempotent: false, reconciled: true,
          };
          const saved = markSuccess(db, key, { at, status: 'applied', etag, href: entry.href, result });
          if (!saved || saved.status !== 'applied') throw new Error('ledger not saved');
          return result;
        } catch {
          return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '回读已确认事件，但台账暂不可更新。', { state: 'uncertain', dedupeKey: key });
        }
      }
      try { await markUncertain(db, key, { at, code: 'reconcile-mismatch' }); } catch { /* ignore */ }
      return {
        ok: false, uncertain: true, code: CALENDAR_WRITE_CODES.uncertainLocked, reason: 'reconcile-mismatch',
        state: 'uncertain', dedupeKey: key, uid: entry.uid, mismatches,
        message: '只读回读与台账目标不一致，保持 uncertain 锁定；不会自动重发。',
      };
    }
    if (readback.uncertain !== true && readback.code === 'caldav-not-found') {
      try {
        const saved = await markFailed(db, key, { at, code: 'reconcile-not-found' });
        return {
          ok: true, reconciled: true, state: saved?.status || 'failed', applied: false, dedupeKey: key, uid: entry.uid,
          reason: 'not-found', message: '只读回读未找到该事件，已标记 failed 并解锁，可重新发起。',
        };
      } catch {
        return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '回读未找到事件，但台账暂不可更新。', { state: 'uncertain', dedupeKey: key });
      }
    }
    try { await markUncertain(db, key, { at, code: 'reconcile-' + (readback.code || 'unavailable') }); } catch { /* ignore */ }
    return {
      ok: false, uncertain: true, code: readback.uncertain === true ? CALENDAR_WRITE_CODES.uncertain : CALENDAR_WRITE_CODES.uncertainLocked,
      reason: 'reconcile-unavailable', state: 'uncertain', dedupeKey: key, uid: entry.uid,
      ...(readback.code ? { causeCode: readback.code } : {}),
      message: '只读回读暂不可用，保持 uncertain 锁定。',
    };
  }

  function readLedgerEntry(dedupeKey) {
    const checkedKey = validateDedupeKey(dedupeKey);
    if (!checkedKey.ok) return checkedKey;
    if (!enabled) return failure(CALENDAR_WRITE_CODES.disabled, '日历写入默认关闭。');
    const opened = openLedger({ create: false });
    if (!opened.ok) {
      if (opened.missing) return failure(CALENDAR_WRITE_CODES.notFound, '未找到对应的日历写入台账记录。');
      return opened;
    }
    try {
      const entry = readEntry(opened.db, checkedKey.value);
      return entry ? { ok: true, entry } : failure(CALENDAR_WRITE_CODES.notFound, '未找到对应的日历写入台账记录。');
    } catch {
      return failure(CALENDAR_WRITE_CODES.ledgerUnavailable, '日历写入台账暂时不可用。');
    }
  }

  return {
    previewCalendarWrite,
    applyCalendarWrite,
    reconcileCalendarWrite,
    readLedgerEntry,
    close() { closeLedger(false); },
  };
}

function wrapperArgs(context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const config = ctx.config && typeof ctx.config === 'object' ? ctx.config : ctx;
  return [config, ctx];
}

export function previewCalendarWrite(input, context = {}) {
  const [config, options] = wrapperArgs(context);
  const writer = createCalendarWrite(config, options);
  try {
    return writer.previewCalendarWrite(input, context?.busy ?? context?.busyWindows ?? []);
  } finally {
    writer.close();
  }
}

export async function applyCalendarWrite(input, context = {}) {
  const [config, options] = wrapperArgs(context);
  const writer = createCalendarWrite(config, options);
  try {
    return await writer.applyCalendarWrite(input);
  } finally {
    writer.close();
  }
}

export async function reconcileCalendarWrite(dedupeKey, context = {}) {
  const [config, options] = wrapperArgs(context);
  const writer = createCalendarWrite(config, options);
  try {
    return await writer.reconcileCalendarWrite(dedupeKey);
  } finally {
    writer.close();
  }
}
