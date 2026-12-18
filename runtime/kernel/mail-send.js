// 受控邮件发送核心：默认关闭、收件白名单、草稿 SHA256 版本锁、消费式台账、
// 每日上限、transport 注入；超时/异常一律 uncertain 并拒绝自动重发。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mailAddress, displayMailText } from './mail-api.js';

const MAX_TIMESTAMP = 253402300799999;
const MAX_TO = 5;
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
const FILE_OR_ATTACHMENT = /(?:^|[\s,;])(?:file:\/\/|cid:|data:[^,\s]+;base64|content-disposition|attachment;|local(?:path)?[:=]|path[:=]|(?:[A-Za-z]:[\\/]|\\\\)|\/(?:Users|home|var|tmp|private|root|appdata)\b)/iu;
const HTML_TAG = /<(?:\/?[a-z][a-z0-9-]*(?:\s|\/?>)|!doctype|\?xml)/iu;
const HEADER_LINE = /^[ \t]*(?:bcc|cc|from|reply-to|subject|content-type|content-disposition|mime-version|x-[a-z0-9-]+)[ \t]*:/iu;
const DEDUPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ALLOWED_DRAFT_KEYS = new Set(['to', 'subject', 'text', 'dedupeKey']);

export const DEFAULT_MAIL_SEND = Object.freeze({
  enabled: false,
  allowlist: Object.freeze([]),
  dailyLimit: 10,
  maxSubjectChars: 160,
  maxBodyChars: 4000,
  maxRecipients: MAX_TO,
  timeZone: 'Asia/Shanghai',
});

export const MAIL_SEND_STATUSES = Object.freeze(['pending', 'sent', 'uncertain', 'failed']);

export const MAIL_SEND_CODES = Object.freeze({
  disabled: 'mail-send-disabled',
  unconfigured: 'mail-send-unconfigured',
  invalid: 'mail-draft-invalid',
  injection: 'mail-header-injection',
  blocked: 'mail-recipient-blocked',
  revisionMismatch: 'mail-revision-mismatch',
  dedupeConflict: 'mail-dedupe-conflict',
  dailyLimit: 'mail-send-daily-limit',
  uncertain: 'mail-send-uncertain',
  uncertainLocked: 'mail-send-uncertain-locked',
  notFound: 'mail-send-not-found',
  ledgerUnavailable: 'mail-send-ledger-unavailable',
  transportUnconfigured: 'mail-transport-unconfigured',
  failed: 'mail-send-failed',
  acknowledgeInvalid: 'mail-acknowledge-invalid',
});

const LEDGER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mail_send_ledger (
    dedupe_key TEXT PRIMARY KEY,
    revision TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','sent','uncertain','failed')),
    to_json TEXT NOT NULL,
    subject TEXT NOT NULL,
    message_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    day_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_error TEXT,
    result_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_mail_send_day ON mail_send_ledger(day_key);
`;

const failure = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const charLength = value => Array.from(String(value ?? '')).length;
const safeTime = value => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_TIMESTAMP ? n : null;
};
const clampInt = (value, fallback, min, max) =>
  Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
const parseJson = text => {
  if (text == null || text === '') return null;
  try { return JSON.parse(text); } catch { return null; }
};

function dayKey(ms, timeZone) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(ms)).map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function unsafeControl(text, { allowNewline = false, allowTab = false } = {}) {
  let value = String(text ?? '');
  if (allowNewline) value = value.replace(/\n/g, '');
  if (allowTab) value = value.replace(/\t/g, '');
  return UNSAFE_TEXT.test(value);
}

function hasHeaderLikeLine(text) {
  return String(text ?? '').split('\n').some(line => HEADER_LINE.test(line));
}

function validDomain(value) {
  const domain = String(value ?? '').trim().toLowerCase();
  const labels = domain.split('.');
  return domain.includes('.') && labels.length >= 2 &&
    labels.every(label => DOMAIN_LABEL.test(label)) && /[a-z]{2,63}$/i.test(labels.at(-1) ?? '');
}

function normalizeLedgerPath(input) {
  if (input === undefined || input === null || input === '' || input === ':memory:') {
    return { ok: true, path: ':memory:', persistent: false };
  }
  if (typeof input !== 'string' || input.length > 1024 || unsafeControl(input)) return { ok: false };
  if (process.platform === 'win32') {
    if (/^[\\/]{2}/.test(input) || !/^[A-Za-z]:[\\/]/.test(input)) return { ok: false };
  } else if (!input.startsWith('/') || input.startsWith('//')) return { ok: false };
  if (input.split(/[\\/]+/).some(part => part === '..') || !path.isAbsolute(input)) return { ok: false };
  const resolved = path.resolve(input);
  return resolved === path.parse(resolved).root ? { ok: false } : { ok: true, path: resolved, persistent: true };
}

function normalizeAllowlist(input) {
  const exact = [];
  const domains = [];
  const seenExact = new Set();
  const seenDomain = new Set();
  let rejected = 0;
  const source = Array.isArray(input) ? input.slice(0, 200) : [];
  for (const entry of source) {
    let email = null;
    let domain = null;
    if (typeof entry === 'string') {
      let value = entry.trim().toLowerCase();
      if (value.startsWith('mailto:')) value = value.slice(7);
      if (value.startsWith('@')) domain = value.slice(1);
      else if (value.includes('@')) email = mailAddress(value);
      else domain = value;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      if (typeof entry.email === 'string') email = mailAddress(entry.email.trim().toLowerCase());
      else if (typeof entry.domain === 'string') domain = String(entry.domain).trim().toLowerCase().replace(/^@/, '');
    }
    if (email) {
      if (!seenExact.has(email)) {
        seenExact.add(email);
        exact.push(email);
      }
    } else if (domain && validDomain(domain) && !seenDomain.has(domain)) {
      seenDomain.add(domain);
      domains.push(domain);
    } else rejected++;
  }
  return { exact, domains, valid: exact.length + domains.length > 0, rejected };
}

function recipientAllowed(address, rules) {
  return rules.exact.includes(address) || rules.domains.some(domain => address.endsWith('@' + domain));
}

function validateString(value, field, { max, required = false, multiline = false } = {}) {
  const text = value == null ? '' : String(value);
  if (multiline) {
    if (/\r/.test(text) || unsafeControl(text, { allowNewline: true, allowTab: true })) {
      return failure(MAIL_SEND_CODES.injection, `${field} 含有危险控制字符或 CRLF 注入。`, { field });
    }
  } else if (unsafeControl(text)) {
    return failure(MAIL_SEND_CODES.injection, `${field} 含有换行、控制或双向控制符。`, { field });
  }
  const normalized = multiline ? text.replace(/\n{3,}/g, '\n\n').trim() : text.trim();
  if (required && !normalized) return failure(MAIL_SEND_CODES.invalid, `${field} 不能为空。`, { field });
  if (charLength(normalized) > max) return failure(MAIL_SEND_CODES.invalid, `${field} 超过长度上限。`, { field });
  return { ok: true, value: normalized };
}

function normalizeDraft(draft, config, rules) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    return failure(MAIL_SEND_CODES.invalid, '邮件草稿必须是对象。');
  }
  for (const key of Object.keys(draft)) {
    if (!ALLOWED_DRAFT_KEYS.has(key)) {
      return failure(MAIL_SEND_CODES.invalid, `邮件草稿字段 ${key} 不在允许范围内（禁止 HTML/附件/额外头部）。`, { field: key });
    }
  }
  if (typeof draft.dedupeKey !== 'string' || !DEDUPE_RE.test(draft.dedupeKey)) {
    return failure(MAIL_SEND_CODES.invalid, 'dedupeKey 缺失或格式无效。', { field: 'dedupeKey' });
  }
  const rawTo = Array.isArray(draft.to) ? draft.to : typeof draft.to === 'string' ? [draft.to] : [];
  if (!Array.isArray(draft.to) && typeof draft.to !== 'string') {
    return failure(MAIL_SEND_CODES.invalid, 'to 必须是邮箱字符串或数组。', { field: 'to' });
  }
  if (!rawTo.length || rawTo.length > config.maxRecipients) {
    return failure(MAIL_SEND_CODES.invalid, `收件人数必须为 1–${config.maxRecipients} 个。`, { field: 'to' });
  }
  const to = [];
  const invalid = [];
  for (const item of rawTo) {
    if (typeof item !== 'string' || unsafeControl(item) || /[\r\n,;]/.test(item)) {
      invalid.push(String(item ?? ''));
      continue;
    }
    const address = mailAddress(String(item).trim());
    if (!address || to.includes(address)) invalid.push(item);
    else to.push(address);
  }
  if (invalid.length) return failure(MAIL_SEND_CODES.invalid, '收件人含非法、重复或注入格式。', { field: 'to', invalid: invalid.map(displayMailText) });
  const blocked = to.filter(address => !recipientAllowed(address, rules));
  if (blocked.length) {
    return { ok: false, code: MAIL_SEND_CODES.blocked, message: '存在未列入发件白名单的收件人，未发送。', blocked };
  }
  const subject = validateString(draft.subject, 'subject', { max: config.maxSubjectChars, required: false });
  if (!subject.ok) return subject;
  const textResult = validateString(draft.text, 'text', { max: config.maxBodyChars, required: false, multiline: true });
  if (!textResult.ok) return textResult;
  if (HTML_TAG.test(textResult.value) || /<html|<body|<head|text\/html/i.test(textResult.value)) {
    return failure(MAIL_SEND_CODES.injection, '正文疑似包含 HTML 标签或 MIME，已拒绝。', { field: 'text', reason: 'html' });
  }
  if (FILE_OR_ATTACHMENT.test(textResult.value) || /multipart\/alternative|boundary=/i.test(textResult.value)) {
    return failure(MAIL_SEND_CODES.injection, '正文包含文件路径或附件/MIME 参数，已拒绝。', { field: 'text', reason: 'attachment' });
  }
  if (hasHeaderLikeLine(textResult.value)) {
    return failure(MAIL_SEND_CODES.injection, '正文包含疑似邮件头注入，已拒绝。', { field: 'text', reason: 'header-injection' });
  }
  const revision = sha256(JSON.stringify({ to, subject: subject.value, text: textResult.value, dedupeKey: draft.dedupeKey }));
  const requestHash = sha256(JSON.stringify({ to, subject: subject.value, text: textResult.value }));
  return {
    ok: true,
    draft: { to, subject: subject.value, text: textResult.value, dedupeKey: draft.dedupeKey },
    revision,
    requestHash,
    charCount: charLength(textResult.value),
  };
}

function safeMessageId(value) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, 200).join('') : null;
}

function recordedResponse(entry, extra = {}) {
  const stored = entry.result && typeof entry.result === 'object' ? entry.result : {};
  const base = {
    ok: true, action: 'mail-send', state: entry.status, status: entry.status,
    dedupeKey: entry.dedupeKey, revision: entry.revision, to: entry.to, subject: entry.subject,
    messageId: entry.messageId, verified: true,
    ...stored,
  };
  return { ...base, ok: true, state: entry.status, status: entry.status, dedupeKey: entry.dedupeKey, idempotent: true, ...extra };
}

function lockedResponse(entry, message) {
  return {
    ok: false, uncertain: true, code: MAIL_SEND_CODES.uncertainLocked, state: 'uncertain',
    dedupeKey: entry.dedupeKey, revision: entry.revision, message,
  };
}

function rowEntry(row) {
  if (!row) return null;
  return {
    dedupeKey: row.dedupe_key,
    revision: row.revision,
    requestHash: row.request_hash,
    status: row.status,
    to: parseJson(row.to_json) ?? [],
    subject: row.subject ?? '',
    messageId: row.message_id ?? null,
    attempts: Number(row.attempts),
    dayKey: row.day_key,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastError: row.last_error ?? null,
    result: parseJson(row.result_json),
  };
}

function hasLedgerTable(db) {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='mail_send_ledger'").get());
}

function readEntry(db, dedupeKey) {
  return rowEntry(db.prepare('SELECT * FROM mail_send_ledger WHERE dedupe_key = ?').get(dedupeKey));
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
  db.prepare(`UPDATE mail_send_ledger SET ${keys.map(key => `${key} = ?`).join(', ')} WHERE dedupe_key = ?`)
    .run(...keys.map(key => fields[key]), dedupeKey);
}

function dayUsage(db, day) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM mail_send_ledger WHERE day_key = ?').get(day).n);
}

export function createMailSend(config = {}, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const opts = options && typeof options === 'object' ? options : {};
  const enabled = cfg.enabled === true;
  const allowlist = cfg.allowlist ?? opts.allowlist;
  const dailyLimit = clampInt(cfg.dailyLimit ?? opts.dailyLimit, DEFAULT_MAIL_SEND.dailyLimit, 1, 100);
  const maxSubjectChars = clampInt(cfg.maxSubjectChars ?? opts.maxSubjectChars, DEFAULT_MAIL_SEND.maxSubjectChars, 1, 512);
  const maxBodyChars = clampInt(cfg.maxBodyChars ?? opts.maxBodyChars, DEFAULT_MAIL_SEND.maxBodyChars, 0, 20000);
  const maxRecipients = clampInt(cfg.maxRecipients ?? opts.maxRecipients, DEFAULT_MAIL_SEND.maxRecipients, 1, 100);
  const sendTimeoutMs = clampInt(
    cfg.sendTimeoutMs ?? opts.sendTimeoutMs ?? cfg.timeoutMs ?? opts.timeoutMs, 30000, 10, 60000
  );
  const timeZone = typeof (cfg.timeZone ?? opts.timeZone) === 'string' && (cfg.timeZone ?? opts.timeZone).trim()
    ? (cfg.timeZone ?? opts.timeZone).trim() : DEFAULT_MAIL_SEND.timeZone;
  const transport = opts.transport ?? cfg.transport ?? null;
  const ledgerDbOption = opts.db ?? cfg.db ?? null;
  const ledgerPathInfo = normalizeLedgerPath(
    opts.ledgerDbPath ?? cfg.ledgerDbPath ?? opts.dbPath ?? cfg.dbPath ?? opts.ledgerPath ?? cfg.ledgerPath ?? ':memory:'
  );
  const nowOption = opts.now ?? cfg.now;
  const clock = typeof nowOption === 'function' ? nowOption : Date.now;
  let ledger = null;

  function nowValue() {
    try { return safeTime(clock()) ?? safeTime(Date.now()) ?? 1; } catch { return safeTime(Date.now()) ?? 1; }
  }

  function callWithTimeout(fn, args, timeoutCode) {
    let timer;
    return Promise.race([
      Promise.resolve().then(() => fn(args)).then(value => ({ value }), error => ({ error })),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), sendTimeoutMs);
        timer.unref?.();
      }),
    ]).then(race => {
      clearTimeout(timer);
      if (race.timeout) return { ok: false, uncertain: true, code: timeoutCode, message: 'transport 操作超时，状态未知。' };
      if (race.error) return { ok: false, uncertain: true, code: 'transport-error', message: 'transport 异常，状态未知。' };
      return race.value;
    });
  }

  function gate() {
    if (!enabled) return failure(MAIL_SEND_CODES.disabled, '邮件发送默认关闭；需显式开启并配置收件人白名单。');
    const rules = normalizeAllowlist(allowlist);
    if (!rules.valid) return failure(MAIL_SEND_CODES.unconfigured, '未配置有效的精确邮箱或 @domain 收件白名单。');
    return { rules };
  }

  function transportClient() {
    return transport && typeof transport.sendMail === 'function' ? transport : null;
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
          return failure(MAIL_SEND_CODES.ledgerUnavailable, '传入的邮件发送台账句柄不可用。');
        }
        if (create) ledgerDbOption.exec(LEDGER_SCHEMA);
        else if (!hasLedgerTable(ledgerDbOption)) return { ok: false, missing: true };
        ledger = { db: ledgerDbOption, owned: false };
        return { ok: true, db: ledger.db };
      }
      if (!ledgerPathInfo.ok) return failure(MAIL_SEND_CODES.ledgerUnavailable, '邮件发送台账路径无效。');
      if (!create) {
        if (!ledgerPathInfo.persistent || !fs.existsSync(ledgerPathInfo.path)) return { ok: false, missing: true };
        const db = new DatabaseSync(ledgerPathInfo.path);
        if (!hasLedgerTable(db)) { try { db.close(); } catch { /* ignore */ } return { ok: false, missing: true }; }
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
      return failure(MAIL_SEND_CODES.ledgerUnavailable, '邮件发送台账数据库不可用。');
    }
  }

  function previewMailDraft(draft) {
    const blocked = gate();
    if (blocked && blocked.ok === false) return blocked;
    const checked = normalizeDraft(draft, { maxRecipients, maxSubjectChars, maxBodyChars }, blocked.rules);
    if (!checked.ok) return checked;
    const { to, subject, text, dedupeKey } = checked.draft;
    return {
      ok: true,
      preview: {
        to,
        subject,
        bodyPreview: displayMailText(text, Math.min(240, Math.max(20, maxBodyChars))),
        charCount: checked.charCount,
        revision: checked.revision,
        dedupeKey,
      },
    };
  }

  async function markSent(db, dedupeKey, { at, messageId, result }) {
    return withTransaction(db, () => {
      updateEntry(db, dedupeKey, {
        status: 'sent', updated_at: at, message_id: messageId, last_error: null,
        result_json: JSON.stringify(result),
      });
      return readEntry(db, dedupeKey);
    });
  }

  async function markUncertain(db, dedupeKey, { at, code, message }) {
    return withTransaction(db, () => {
      updateEntry(db, dedupeKey, {
        status: 'uncertain', updated_at: at, message_id: null, result_json: null,
        last_error: String(code || message || 'uncertain').slice(0, 500),
      });
      return readEntry(db, dedupeKey);
    });
  }

  async function markFailed(db, dedupeKey, { at, code, message }) {
    return withTransaction(db, () => {
      updateEntry(db, dedupeKey, {
        status: 'failed', updated_at: at, message_id: null, result_json: null,
        last_error: String(code || message || 'failed').slice(0, 500),
      });
      return readEntry(db, dedupeKey);
    });
  }

  async function sendApprovedMail({ draft, expectedRevision } = {}, _ignoredOptions = {}) {
    const blocked = gate();
    if (blocked.ok === false) return blocked;
    const checked = normalizeDraft(draft, { maxRecipients, maxSubjectChars, maxBodyChars }, blocked.rules);
    if (!checked.ok) return checked;
    if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision) ||
        expectedRevision !== checked.revision) {
      return failure(MAIL_SEND_CODES.revisionMismatch, 'expectedRevision 与草稿当前内容不一致，已拒绝。', {
        field: 'expectedRevision', dedupeKey: checked.draft.dedupeKey,
      });
    }
    const client = transportClient();
    if (!client) return failure(MAIL_SEND_CODES.transportUnconfigured, '未注入可用 transport.sendMail，未发送。', { state: 'rejected' });

    const at = nowValue();
    const today = dayKey(at, timeZone);
    const opened = openLedger({ create: true });
    if (!opened.ok) return opened;
    const db = opened.db;
    const { to, subject, text, dedupeKey } = checked.draft;

    let claim;
    try {
      claim = withTransaction(db, () => {
        const existing = readEntry(db, dedupeKey);
        if (existing) {
          if (existing.requestHash !== checked.requestHash) return { kind: 'dedupe-conflict' };
          if (existing.revision !== checked.revision) return { kind: 'revision-mismatch' };
          if (existing.status === 'sent') return { kind: 'done', entry: existing };
          if (existing.status === 'uncertain') return { kind: 'locked', entry: existing };
          if (existing.status === 'pending') {
            updateEntry(db, dedupeKey, { status: 'uncertain', updated_at: at, last_error: '遗留 pending，需 reconcile 或人工确认' });
            return { kind: 'locked', entry: readEntry(db, dedupeKey) };
          }
          if (existing.status === 'failed') {
            if (existing.dayKey !== today && dayUsage(db, today) >= dailyLimit) return { kind: 'limit', used: dayUsage(db, today) };
            updateEntry(db, dedupeKey, {
              status: 'pending', revision: checked.revision, request_hash: checked.requestHash, to_json: JSON.stringify(to),
              subject, message_id: null, attempts: existing.attempts + 1, day_key: today, updated_at: at,
              last_error: null, result_json: null,
            });
            return { kind: 'claimed', entry: readEntry(db, dedupeKey), retried: true, used: dayUsage(db, today) };
          }
          return { kind: 'dedupe-conflict' };
        }
        const used = dayUsage(db, today);
        if (used >= dailyLimit) return { kind: 'limit', used };
        db.prepare(
          'INSERT INTO mail_send_ledger(dedupe_key, revision, request_hash, status, to_json, subject, message_id, ' +
          "attempts, day_key, created_at, updated_at, last_error, result_json) VALUES (?, ?, ?, 'pending', ?, ?, NULL, 1, ?, ?, ?, NULL, NULL)"
        ).run(dedupeKey, checked.revision, checked.requestHash, JSON.stringify(to), subject, today, at, at);
        const entry = readEntry(db, dedupeKey);
        if (!entry || entry.status !== 'pending') throw new Error('邮件台账登记失败');
        return { kind: 'claimed', entry, retried: false, used: used + 1 };
      });
    } catch {
      return failure(MAIL_SEND_CODES.ledgerUnavailable, '邮件发送台账暂时不可用，未发送。');
    }

    if (claim.kind === 'done') return recordedResponse(claim.entry);
    if (claim.kind === 'locked') return lockedResponse(claim.entry, '上次投递结果未确认，已锁定；请先 reconcileMailSend 或人工确认，不会自动重发。');
    if (claim.kind === 'revision-mismatch') return failure(MAIL_SEND_CODES.revisionMismatch, '台账版本与当前草稿不一致，已拒绝。', { state: 'rejected', dedupeKey });
    if (claim.kind === 'dedupe-conflict') return failure(MAIL_SEND_CODES.dedupeConflict, '同一 dedupeKey 已用于不同草稿，已拒绝。', { state: 'rejected', dedupeKey });
    if (claim.kind === 'limit') {
      return failure(MAIL_SEND_CODES.dailyLimit, '已达到今日邮件发送上限，本次未投递。', {
        state: 'rejected', dayKey: today, dailyLimit, dailyUsed: claim.used, remaining: 0, dedupeKey,
      });
    }

    let result;
    try {
      result = await callWithTimeout(
        payload => client.sendMail(payload),
        { to, subject, text, dedupeKey, revision: checked.revision },
        'transport-timeout',
      );
    } catch {
      result = { ok: false, uncertain: true, code: 'transport-error', message: 'transport 异常，投递状态未知。' };
    }
    if (!result || typeof result !== 'object') {
      result = { ok: false, uncertain: true, code: 'transport-invalid', message: 'transport 未返回有效结果。' };
    }
    const finalAt = nowValue();
    const uncertain = result.uncertain === true || result.state === 'uncertain' ||
      ['timeout', 'network', 'transport-uncertain', 'etimedout', 'transport-error', 'transport-invalid'].includes(String(result.code || '').toLowerCase());
    if (result.ok === true || result.state === 'sent' || result.sent === true) {
      const messageId = safeMessageId(result.messageId ?? result.message_id ?? result.id);
      const usage = dayUsage(db, today);
      const response = {
        ok: true, action: 'mail-send', state: 'sent', status: 'sent', idempotent: false, verified: true,
        dedupeKey, revision: checked.revision, messageId, to, subject,
        daily: { dayKey: today, limit: dailyLimit, used: usage, remaining: Math.max(0, dailyLimit - usage) },
      };
      try {
        const saved = await markSent(db, dedupeKey, { at: finalAt, messageId, result: response });
        if (!saved || saved.status !== 'sent') throw new Error('ledger not saved');
        return response;
      } catch {
        try { await markUncertain(db, dedupeKey, { at: finalAt, code: 'ledger-write-failed' }); } catch { /* ignore */ }
        return { ok: false, uncertain: true, code: MAIL_SEND_CODES.uncertain, state: 'uncertain', reason: 'ledger-write-failed', dedupeKey, revision: checked.revision };
      }
    }
    if (uncertain) {
      try { await markUncertain(db, dedupeKey, { at: finalAt, code: result.code || 'transport-uncertain' }); } catch { /* ignore */ }
      return {
        ok: false, uncertain: true, code: MAIL_SEND_CODES.uncertain, state: 'uncertain', reason: result.code || 'transport-uncertain',
        dedupeKey, revision: checked.revision, message: result.message || '投递结果未知，已锁定且不会自动重发。',
      };
    }
    try { await markFailed(db, dedupeKey, { at: finalAt, code: result.code || 'mail-send-failed' }); } catch { /* ignore */ }
    return {
      ok: false, state: 'failed', code: result.code || MAIL_SEND_CODES.failed, dedupeKey, revision: checked.revision,
      messageId: null, message: result.message || '邮件发送被 transport 拒绝。',
    };
  }

  async function reconcileMailSend(dedupeKey) {
    const blocked = gate();
    if (blocked.ok === false) return blocked;
    if (typeof dedupeKey !== 'string' || !DEDUPE_RE.test(dedupeKey)) {
      return failure(MAIL_SEND_CODES.invalid, 'dedupeKey 缺失或格式无效。', { field: 'dedupeKey' });
    }
    const opened = openLedger({ create: false });
    if (!opened.ok) {
      if (opened.missing) return failure(MAIL_SEND_CODES.notFound, '未找到对应的邮件发送台账记录。', { dedupeKey });
      return opened;
    }
    let entry;
    try { entry = readEntry(opened.db, dedupeKey); } catch {
      return failure(MAIL_SEND_CODES.ledgerUnavailable, '邮件发送台账暂时不可用。');
    }
    if (!entry) return failure(MAIL_SEND_CODES.notFound, '未找到对应的邮件发送台账记录。', { dedupeKey });
    if (entry.status === 'sent' || entry.status === 'failed') {
      return recordedResponse(entry, { reconciled: false, idempotent: false, applied: entry.status === 'sent' });
    }
    const lookup = transport && typeof transport.lookupMessage === 'function' ? transport.lookupMessage.bind(transport) : null;
    if (!lookup) {
      return { ...lockedResponse(entry, 'transport 未提供只读 lookupMessage，保持 uncertain 锁定；可人工 acknowledgeMailUncertain 解锁。'), reason: 'lookup-unavailable' };
    }
    let lookupResult;
    try {
      lookupResult = await callWithTimeout(
        payload => lookup(payload),
        { dedupeKey, revision: entry.revision, to: entry.to, subject: entry.subject },
        'lookup-timeout',
      );
    } catch {
      lookupResult = { ok: false, uncertain: true, code: 'lookup-error' };
    }
    if (!lookupResult || typeof lookupResult !== 'object') lookupResult = { ok: false, uncertain: true, code: 'lookup-invalid' };
    const at = nowValue();
    const sentLike = lookupResult.ok === true && (lookupResult.found === true || lookupResult.sent === true ||
      (lookupResult.state === 'sent' && lookupResult.messageId != null));
    const failedLike = lookupResult.ok === true && (lookupResult.found === false || lookupResult.sent === false ||
      lookupResult.state === 'failed' || lookupResult.code === 'not-found');
    if (sentLike) {
      const messageId = safeMessageId(lookupResult.messageId ?? lookupResult.message_id ?? lookupResult.id);
      const usage = dayUsage(opened.db, entry.dayKey);
      const result = {
        ok: true, action: 'mail-send', state: 'sent', status: 'sent', dedupeKey, revision: entry.revision,
        messageId, to: entry.to, subject: entry.subject, verified: true, reconciled: true, idempotent: false,
        daily: { dayKey: entry.dayKey, limit: dailyLimit, used: usage, remaining: Math.max(0, dailyLimit - usage) },
      };
      try {
        const saved = await markSent(opened.db, dedupeKey, { at, messageId, result });
        if (!saved || saved.status !== 'sent') throw new Error('ledger not saved');
        return result;
      } catch {
        return failure(MAIL_SEND_CODES.ledgerUnavailable, '回读已确认投递，但台账暂不可更新。', { state: 'uncertain', dedupeKey });
      }
    }
    if (failedLike) {
      try {
        const saved = await markFailed(opened.db, dedupeKey, { at, code: 'reconcile-not-found' });
        return {
          ok: true, reconciled: true, state: saved?.status || 'failed', applied: false, dedupeKey, revision: entry.revision,
          message: '只读回读确认邮件未投递，已解锁为 failed；同 dedupeKey 可重试。',
        };
      } catch {
        return failure(MAIL_SEND_CODES.ledgerUnavailable, '回读确认未投递，但台账暂不可更新。', { state: 'uncertain', dedupeKey });
      }
    }
    try { await markUncertain(opened.db, dedupeKey, { at, code: lookupResult.code || 'lookup-uncertain' }); } catch { /* ignore */ }
    return {
      ok: false, uncertain: true, code: MAIL_SEND_CODES.uncertainLocked, state: 'uncertain', reason: lookupResult.code || 'lookup-uncertain',
      dedupeKey, revision: entry.revision, message: '只读回读结果仍不确定，保持锁定；不会自动重发。',
    };
  }

  async function acknowledgeMailUncertain(dedupeKey, context = {}) {
    const blocked = gate();
    if (blocked.ok === false) return blocked;
    if (typeof dedupeKey !== 'string' || !DEDUPE_RE.test(dedupeKey)) {
      return failure(MAIL_SEND_CODES.invalid, 'dedupeKey 缺失或格式无效。', { field: 'dedupeKey' });
    }
    const opened = openLedger({ create: false });
    if (!opened.ok) {
      if (opened.missing) return failure(MAIL_SEND_CODES.notFound, '未找到对应的邮件发送台账记录。', { dedupeKey });
      return opened;
    }
    let entry;
    try { entry = readEntry(opened.db, dedupeKey); } catch {
      return failure(MAIL_SEND_CODES.ledgerUnavailable, '邮件发送台账暂时不可用。');
    }
    if (!entry) return failure(MAIL_SEND_CODES.notFound, '未找到对应的邮件发送台账记录。', { dedupeKey });
    if (entry.status === 'sent') return recordedResponse(entry, { acknowledged: false, idempotent: true });
    if (entry.status === 'failed') return { ok: true, acknowledged: false, state: 'failed', applied: false, dedupeKey };
    const decision = String(context.decision ?? context.result ?? 'not-sent').toLowerCase();
    const note = displayMailText(context.note ?? '', 200);
    const at = nowValue();
    if (decision === 'sent') {
      const messageId = safeMessageId(context.messageId ?? context.message_id ?? null);
      const usage = dayUsage(opened.db, entry.dayKey);
      const result = { ok: true, state: 'sent', status: 'sent', dedupeKey, revision: entry.revision, messageId, acknowledged: true, reconciled: false };
      try {
        const saved = await markSent(opened.db, dedupeKey, { at, messageId, result });
        if (!saved || saved.status !== 'sent') throw new Error('ledger not saved');
        return { ...result, daily: { dayKey: entry.dayKey, limit: dailyLimit, used: usage, remaining: Math.max(0, dailyLimit - usage) } };
      } catch {
        return failure(MAIL_SEND_CODES.ledgerUnavailable, '人工确认已发送，但台账暂不可更新。', { state: 'uncertain', dedupeKey });
      }
    }
    if (decision === 'not-sent' || decision === 'failed' || decision === 'retry') {
      try {
        const saved = await markFailed(opened.db, dedupeKey, { at, code: 'human-not-sent', message: note });
        return {
          ok: true, acknowledged: true, state: saved?.status || 'failed', applied: false, dedupeKey,
          message: '已人工确认未投递并解锁；若此前可能已发出，请优先使用新 dedupeKey，避免重复发送。',
        };
      } catch {
        return failure(MAIL_SEND_CODES.ledgerUnavailable, '人工确认未投递，但台账暂不可更新。', { state: 'uncertain', dedupeKey });
      }
    }
    return failure(MAIL_SEND_CODES.acknowledgeInvalid, '人工解锁 decision 必须是 sent、not-sent、failed 或 retry。', { dedupeKey });
  }

  function readLedgerEntry(dedupeKey) {
    if (typeof dedupeKey !== 'string' || !DEDUPE_RE.test(dedupeKey)) {
      return failure(MAIL_SEND_CODES.invalid, 'dedupeKey 缺失或格式无效。', { field: 'dedupeKey' });
    }
    if (!enabled) return failure(MAIL_SEND_CODES.disabled, '邮件发送默认关闭。');
    const opened = openLedger({ create: false });
    if (!opened.ok) {
      if (opened.missing) return failure(MAIL_SEND_CODES.notFound, '未找到对应的邮件发送台账记录。');
      return opened;
    }
    try {
      const entry = readEntry(opened.db, dedupeKey);
      return entry ? { ok: true, entry } : failure(MAIL_SEND_CODES.notFound, '未找到对应的邮件发送台账记录。');
    } catch {
      return failure(MAIL_SEND_CODES.ledgerUnavailable, '邮件发送台账暂时不可用。');
    }
  }

  return {
    previewMailDraft,
    sendApprovedMail,
    reconcileMailSend,
    acknowledgeMailUncertain,
    readLedgerEntry,
    close() { closeLedger(false); },
  };
}

function wrapperArgs(context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const config = ctx.config && typeof ctx.config === 'object' ? ctx.config : ctx;
  return [config, ctx];
}

export function previewMailDraft(draft, context = {}) {
  const [config, options] = wrapperArgs(context);
  const service = createMailSend(config, options);
  try { return service.previewMailDraft(draft); } finally { service.close(); }
}

export async function sendApprovedMail(input, context = {}) {
  const [config, options] = wrapperArgs(context);
  const service = createMailSend(config, options);
  try { return await service.sendApprovedMail(input, context); } finally { service.close(); }
}

export async function reconcileMailSend(dedupeKey, context = {}) {
  const [config, options] = wrapperArgs(context);
  const service = createMailSend(config, options);
  try { return await service.reconcileMailSend(dedupeKey); } finally { service.close(); }
}

export async function acknowledgeMailUncertain(dedupeKey, context = {}) {
  const [config, options] = wrapperArgs(context);
  const service = createMailSend(config, options);
  try { return await service.acknowledgeMailUncertain(dedupeKey, context); } finally { service.close(); }
}
