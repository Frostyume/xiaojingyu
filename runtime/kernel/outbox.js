// 持久化出站队列（outbox）。
//
// 核心不变量：
//   1. 副作用之前先落盘：任何一条要发出去的消息，先有 outbox 行，再调用传输层；
//   2. 同一逻辑消息只落一行（dedupe_key 唯一），启动重放走同一行，不会重复发；
//   3. 进程在发送途中退出（state=sending）→ 启动后标 uncertain，**永不自动重发**，
//      因为无法确认 QQ 侧是否已经收到；由 doctor/控制台提示人工确认。
//
// 语义：sendNow() 会等待「第一次尝试」的结果。
//   · 成功 → { ok: true, sent: true }
//   · 失败 → { ok: false, queued: true }，行留在 pending 由后台按退避重试。
//   调用方必须把 queued 当作「现在没送达」，但**不要**再自行重发同一条内容。

import crypto from 'node:crypto';
import { isBudgetedNotification } from './notification-usage.js';
import { JobQueue } from './jobs.js';

function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

const invalidReceipt = Symbol('invalidReceipt');

// A legacy late completion could overwrite the state after a successful
// receipt without clearing sent_at or result_json. Neither resubmit the
// message nor use contradictory evidence to settle another record.
function conflictingReceipt(row, result = parseJson(row.result_json, invalidReceipt)) {
  const hasResult = row.result_json != null;
  if (row.state === 'sent') {
    return row.locked_until != null || (hasResult && (result === invalidReceipt || result?.pendingAttempt !== undefined));
  }
  if (row.state === 'sending') {
    return row.sent_at != null || (hasResult && (!uuid(result?.pendingAttempt) || Object.keys(result).length !== 1));
  }
  return ['pending', 'dead', 'failed', 'uncertain'].includes(row.state)
    && (row.sent_at != null || row.locked_until != null || hasResult);
}

function rowToItem(row) {
  if (!row) return null;
  const result = parseJson(row.result_json, invalidReceipt);
  return {
    id: Number(row.id),
    key: row.key,
    kind: row.kind,
    payload: parseJson(row.payload_json, {}),
    dedupeKey: row.dedupe_key,
    state: row.state,
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at === null ? null : Number(row.next_attempt_at),
    lockedUntil: row.locked_until === null ? null : Number(row.locked_until),
    lastError: row.last_error,
    result: result === invalidReceipt ? null : result,
    ...(conflictingReceipt(row, result) && { receiptConflict: true }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    sentAt: row.sent_at === null ? null : Number(row.sent_at)
  };
}

// A transaction must verify the row after the last related write. SQLite's
// change count alone does not account for a trigger reverting that write.
function verifyOutboxRow(db, expected) {
  const saved = rowToItem(db.get('SELECT * FROM outbox WHERE id=?', expected.id));
  if (JSON.stringify(saved) !== JSON.stringify(expected)) throw new Error('发件箱投递记录已变化');
}

export function hashDedupe(...parts) {
  return crypto.createHash('sha1').update(parts.map((p) => String(p ?? '')).join('\u0000')).digest('hex');
}

const DEAD_PREVIEW_CHARS = 80;

/** 死信预览：压成单行、去掉 URL 查询串（可能带签名/token），再截断。 */
export function outboxPreview(payload) {
  const raw = typeof payload?.text === 'string'
    ? payload.text
    : (typeof payload?.summary === 'string' ? payload.summary : '');
  const oneLine = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.split(/[?#]/)[0])
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.slice(0, DEAD_PREVIEW_CHARS);
}

/** 控制台只读视图：死信行 → 公开字段（不带正文全文与投递结果）。 */
export function deadEntry(item) {
  return {
    id: item.id,
    at: item.updatedAt,
    target: item.key,
    kind: item.kind,
    attempts: item.attempts,
    lastError: String(item.lastError ?? '').slice(0, 200),
    preview: outboxPreview(item.payload)
  };
}

// A restored DB may predate a send that has already been observed by the
// conversation file. Keep one opaque position per target, independent of
// transcript eviction, delivery IDs, wall clocks and outbox row retention.
// The position precedes transport. It is not proof of successful delivery.
const checkpointPrefix = 'reply-checkpoint:';
const targetHash = key => crypto.createHash('sha256').update(key).digest('hex');
export const directReminderMarker = id => 'reminder-direct:' + targetHash(String(id));
const directReminderDigest = r => targetHash(JSON.stringify([r.id, r.key, r.text, r.dueAt]));
// Share the same conservative validity check between live diagnostics,
// offline backup review and retention. Never age out a damaged record.
export const settledDirectReminderSql = `CASE WHEN json_valid(value) THEN COALESCE(
  length(key)=length('reminder-direct:')+64 AND substr(key,length('reminder-direct:')+1) NOT GLOB '*[^0-9a-f]*'
  AND json_extract(value,'$.state') IN ('sent','cancelled') AND json_type(value,'$.at')='integer'
  AND json_extract(value,'$.at')>0 AND length(json_extract(value,'$.digest'))=64
  AND (json_type(value,'$.dueAt') IS NULL OR (json_type(value,'$.dueAt')='integer'
    AND json_extract(value,'$.dueAt') BETWEEN 1 AND 8640000000000000))
  AND json_extract(value,'$.digest') NOT GLOB '*[^0-9a-f]*'
  AND json_extract(value,'$.token') GLOB '????????-????-????-????-????????????'
  AND length(replace(json_extract(value,'$.token'),'-',''))=32
  AND replace(json_extract(value,'$.token'),'-','') NOT GLOB '*[^0-9a-f]*', 0) ELSE 0 END`;
const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const isPosition = value => value && uuid(value.head)
  && (value.base === null || uuid(value.base)) && value.head !== value.base
  && (Object.keys(value).length === 2 || (Object.keys(value).length === 3
    && uuid(value.prior) && value.prior !== value.base && value.prior !== value.head));

export class ReplyCheckpoints {
  constructor(db) {
    this.db = db;
    this.records = new Map();
    this.conflicts = new Set();
    this.saved = null;
  }

  // Accept only the exact head or a known file position. A local cleanup
  // can follow the transport checkpoint before the next file rewrite.
  // Two independent restorations cannot establish ancestry by comparing counts.
  load(saved = {}) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)
        || Object.entries(saved).some(([id, head]) => !/^[a-f0-9]{64}$/.test(id) || !uuid(head))) {
      throw new Error('回复进度文件格式无效');
    }
    const records = this.db?.all("SELECT key,value FROM meta WHERE key GLOB 'reply-checkpoint:*'") ?? [];
    let matched = 0, databaseAhead = 0;
    for (const row of records) {
      const id = row.key.slice(checkpointPrefix.length);
      const current = parseJson(row.value);
      if (!/^[a-f0-9]{64}$/.test(id) || !isPosition(current)) {
        this.conflicts.add(id);
        continue;
      }
      const previous = saved[id] ?? null;
      if (previous === current.head) matched++;
      else if (previous === current.base || previous === current.prior) databaseAhead++;
      else this.conflicts.add(id);
      this.records.set(id, { raw: row.value, head: current.head, base: current.base });
    }
    for (const id of Object.keys(saved)) {
      if (!this.records.has(id)) this.conflicts.add(id);
    }
    this.saved = saved;
    return { matched, conflicts: this.conflicts.size, databaseAhead };
  }

  get conflictCount() {
    return this.saved ? this.conflicts.size : null;
  }

  blocked(key) {
    return !this.saved || this.conflicts.has(targetHash(key));
  }

  // A startup rewrite or an unrelated message must not erase the original
  // evidence of a conflict, even when that target has no conversation left.
  snapshot() {
    const heads = { ...this.saved };
    for (const [id, record] of this.records) {
      if (!this.conflicts.has(id)) heads[id] = record.head;
    }
    return Object.keys(heads).length ? heads : undefined;
  }

  didSave(heads) {
    this.saved = heads ?? {};
  }

  // Multiple attempts during a JSON outage retain the last successfully
  // saved base. Compare-and-swap the DB value before calling transport.
  advance(key, claim = null, { cleanup = false, verifyClaim = null } = {}) {
    if (this.blocked(key)) throw new Error('回复进度冲突，请核对备份');
    if (!this.db) return false;
    const id = targetHash(key);
    const marker = checkpointPrefix + id;
    const previous = this.records.get(id);
    const head = crypto.randomUUID();
    const base = this.saved[id] ?? null;
    // After the chat file records a receipt, retiring its repair marker
    // allows the next file save to omit the cursor. Give that state a new
    // head, retaining the exact pre-delivery base for a one-step repair.
    const prior = cleanup && previous?.head === base && previous.base != null ? previous.base : undefined;
    const raw = JSON.stringify({ base, head, prior });
    const write = () => {
      if (claim && !claim()) return false;
      const result = previous
        ? this.db.run('UPDATE meta SET value=? WHERE key=? AND value=?', raw, marker, previous.raw)
        : this.db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING', marker, raw);
      const stored = this.db.get('SELECT value FROM meta WHERE key=?', marker)?.value;
      if (result.changes !== 1 || stored !== raw) {
        // An ignored cleanup is retryable only if the old position is intact.
        if (!cleanup || stored !== previous?.raw) this.conflicts.add(id);
        throw new Error('未能保存回复进度');
      }
      verifyClaim?.();
      return true;
    };
    // Direct claims and repair-marker removals commit with the position.
    // A queued attempt has already claimed the row as sending.
    if (!(claim ? this.db.transaction(write) : write())) return false;
    this.records.set(id, { head, raw, base });
    return true;
  }
}

const digestText = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const lifeKinds = new Set(['life-brief-morning', 'life-brief-evening', 'life-push-paper',
  'life-push-github', 'life-push-calendarMorning', 'life-push-rssDigest', 'life-push-weeklyReview']);

function replyOutcome(parts) {
  if (parts.every(x => x === 'sent')) return 'sent';
  if (parts.every(x => x === 'failed')) return 'failed';
  return 'uncertain';
}

// A checksum catches accidental edits or a receipt restored under a different
// identity. Historical rows lack one and still have to pass the shape checks.
function encodeDirectReceipt(marker, proof) {
  return JSON.stringify({ ...proof, seal: targetHash(JSON.stringify([marker, proof])) });
}

function directReceipt(marker, value) {
  const raw = parseJson(value);
  if (!raw || !digestText(raw.fingerprint) || !Number.isSafeInteger(raw.at)
      || raw.at <= 0 || raw.at > 8640000000000000) return null;
  const { seal, ...row } = raw;
  if (seal !== undefined && seal !== targetHash(JSON.stringify([marker, row]))) return null;
  if (/^life-direct:life-notice:[a-f0-9]{64}$/.test(marker)) {
    return typeof row.sent === 'boolean' && row.state === undefined && row.outcomes === undefined
      && row.report === undefined ? row : null;
  }
  if (!/^reply-direct:[a-f0-9]{64}$/.test(marker) || row.sent !== undefined) return null;
  if (row.report !== undefined) {
    return digestText(row.report) && marker === 'reply-direct:' + row.report && uuid(row.nonce)
      && row.outcomes === undefined && ['sent', 'sending'].includes(row.state) ? row : null;
  }
  if (row.state === 'sending') return uuid(row.nonce) && row.outcomes === undefined ? row : null;
  const parts = row.outcomes;
  return Array.isArray(parts) && parts.length && parts.every(x => ['sent', 'failed', 'uncertain'].includes(x))
    && row.state === replyOutcome(parts) ? row : null;
}

function confirmDirectReceipt(db, marker, intent, done) {
  return db.transaction(() => {
    if (db.run('UPDATE meta SET value=? WHERE key=? AND value=?', done, marker, intent).changes !== 1
        || db.get('SELECT value FROM meta WHERE key=?', marker)?.value !== done) {
      // Roll back a lost terminal write, preserving the pre-send reservation.
      throw new Error('无法确认直发回执已保存，请核对聊天记录');
    }
    return true;
  });
}

// Direct text sends never enter the retry queue. A receipt contains only
// fingerprints, timing and outcomes. Switching the worker on must not cause
// a previously attempted direct request to be admitted as a new batch.
export class DirectReplyLog {
  constructor(db, checkpoints = null) {
    this.checkpoints = checkpoints;
    this.db = db;
    this.memory = db ? null : new Map();
  }

  static marker(batch) {
    return 'reply-direct:' + crypto.createHash('sha256').update(batch).digest('hex');
  }

  static has(db, batch) {
    return Boolean(db.get('SELECT 1 FROM meta WHERE key=?', DirectReplyLog.marker(batch)));
  }

  lookup(batch, fingerprint, count) {
    const marker = DirectReplyLog.marker(batch);
    const value = this.db ? this.db.get('SELECT value FROM meta WHERE key=?', marker)?.value : this.memory.get(marker);
    if (value === undefined) return null;
    const row = directReceipt(marker, value);
    if (!row || row.report || row.fingerprint !== fingerprint) return { conflict: true };
    if (row.state === 'sending') return { outcomes: Array(count).fill('uncertain'), review: true };
    const parts = row.outcomes;
    if (parts.length !== count) return { conflict: true };
    return { outcomes: parts, review: row.state === 'uncertain' };
  }

  begin(key, id, fingerprint) {
    const batch = 'reply:' + key + ':' + id;
    const marker = DirectReplyLog.marker(batch);
    const intent = encodeDirectReceipt(marker, { fingerprint, at: Date.now(), state: 'sending', nonce: crypto.randomUUID() });
    if (this.db) {
      // Quote lookup can yield between the route check and this write.
      // Claim and exclude the queue under the same SQLite writer lock.
      const claim = () => {
        if (Outbox.replyRecords(this.db, key, id, 0)?.length !== 0) return false;
        return this.db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING', marker, intent).changes === 1;
      };
      // Check after the last write of the transaction, including a checkpoint
      // update. Throwing rolls back both writes before any transport call.
      const verifyClaim = () => {
        if (this.db.get('SELECT value FROM meta WHERE key=?', marker)?.value !== intent
            || Outbox.replyRecords(this.db, key, id, 0)?.length !== 0) {
          throw new Error('未能核实直发预留');
        }
      };
      const claimed = this.checkpoints
        ? this.checkpoints.advance(key, claim, { verifyClaim })
        : this.db.transaction(() => {
          if (!claim()) return false;
          verifyClaim();
          return true;
        });
      if (!claimed) return null;
    } else {
      if (this.memory.has(marker)) return null;
      // In JSON-only mode never displace a live or unresolved claim.
      if (this.memory.size >= 4096) {
        const settled = [...this.memory].find(([key, value]) => ['sent','failed'].includes(directReceipt(key, value)?.state));
        if (!settled) return null;
        this.memory.delete(settled[0]);
      }
      this.memory.set(marker, intent);
    }
    return outcomes => {
      const result = encodeDirectReceipt(marker, { fingerprint, at: Date.now(), state: replyOutcome(outcomes), outcomes });
      if (this.db) return confirmDirectReceipt(this.db, marker, intent, result);
      if (this.memory.get(marker) !== intent) return false;
      this.memory.set(marker, result);
      return true;
    };
  }

  unconfirmedInMemory() {
    return [...this.memory].filter(([key, value]) => !['sent','failed'].includes(directReceipt(key, value)?.state)).length;
  }
}

export class Outbox {
  // HTTP and WebSocket must agree on negative acknowledgements. A message
  // id conflicts with rejection, even when the status and error code agree.
  static isExplicitRejection(response) {
    return response?.status === 'failed' && Number.isSafeInteger(response.retcode)
      && response.retcode !== 0 && response.retcode !== 1
      && response.message_id == null && response.data?.message_id == null;
  }

  // A missing receipt is not a negative receipt. The WS SDK uses its own
  // error names, while fetch often puts the transport code on error.cause.
  static isUncertainDelivery(error) {
    const uncertainCodes = ['REPLY_LEDGER_CONFLICT', 'REMINDER_LEDGER_CONFLICT', 'OUTBOX_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE',
      'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_ABORTED'];
    for (let e = error, depth = 0; e && depth < 4; e = e.cause, depth++) {
      if (uncertainCodes.includes(e.code)) return true;
      if (['TimeoutError', 'AbortError', 'SnowLumaTimeoutError', 'SnowLumaParseError', 'SnowLumaAbortError'].includes(e.name)) return true;
      if (e.name === 'SnowLumaConnectionError') {
        // These SDK paths run before socket.send. Closing with a pending echo
        // can mean that the action was accepted but its reply never arrived.
        return !['No WebSocket implementation is available', 'SnowLuma WebSocket closed before opening',
          'SnowLuma WebSocket is not open'].includes(e.message);
      }
      if (['SnowLumaApiError', 'SnowLumaAuthError'].includes(e.name) && !Outbox.isExplicitRejection(e.response)) return true;
    }
    return false;
  }

  constructor({
    db,
    deliver,
    now = () => Date.now(),
    maxAttempts = 5,
    retryBaseMs = 5000,
    retryMaxMs = 10 * 60 * 1000,
    sendTimeoutMs = 30000,
    isReady = () => true,
    acceptsKey = () => true,
    authorizeShare = null,
    replyCheckpoints = null,
    canReconcileReply = () => true,
    onReadUpdate = null,
    onHistoryUpdate = null,
    onTerminal = null,
    logger = () => {}
  } = {}) {
    if (!db) throw new Error('Outbox 需要 db');
    if (typeof deliver !== 'function') throw new Error('Outbox 需要 deliver');
    this.db = db;
    this.deliver = deliver;
    this.now = now;
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 5);
    this.retryBaseMs = Math.max(500, Number(retryBaseMs) || 5000);
    this.retryMaxMs = Math.max(this.retryBaseMs, Number(retryMaxMs) || 10 * 60 * 1000);
    this.sendTimeoutMs = Math.max(1000, Number(sendTimeoutMs) || 30000);
    this.isReady = isReady;
    this.acceptsKey = acceptsKey;
    this.authorizeShare = authorizeShare;
    this.replyCheckpoints = replyCheckpoints;
    this.canReconcileReply = canReconcileReply;
    this.onReadUpdate = onReadUpdate;
    this.onHistoryUpdate = onHistoryUpdate;
    this.onTerminal = onTerminal;
    this.logger = logger;
    this.chain = Promise.resolve();
    this.reserved = new Set();
    this.nextRecovery = Infinity;
    this.nextReceiptRecovery = Infinity;
    this.sending = false;
    this.timer = null;
    this.stopped = true;
  }

  enqueue({ key, kind = 'text', payload = {}, dedupeKey = null, notBefore = 0 }) {
    const at = this.now();
    const due = Math.max(at, Number(notBefore) || 0);
    // A key identifies an entire logical reply. Never mix new segments with old receipts.
    if (payload?.batch && payload?.digest) {
      const first = this.findByDedupe(payload.batch + '#0');
      if (first && (first.key !== key || first.payload.digest !== payload.digest)) {
        throw new Error('同一投递标识不能绑定不同内容或已读范围');
      }
    }
    try {
      const result = this.db.run(
        `INSERT INTO outbox(key, kind, payload_json, dedupe_key, state, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        String(key), String(kind), JSON.stringify(payload ?? {}), dedupeKey, due, at, at
      );
      // An ignored INSERT leaves lastInsertRowid pointing at an unrelated row.
      if (result.changes !== 1) throw new Error('发件箱记录未写入');
      return { id: Number(result.lastInsertRowid), duplicate: false, state: 'pending' };
    } catch (error) {
      // dedupe_key 唯一约束：取回已有行，按已有状态返回（绝不新建第二条）。
      if (/UNIQUE/i.test(String(error?.message ?? ''))) {
        const existing = dedupeKey ? this.db.get('SELECT * FROM outbox WHERE dedupe_key = ?', dedupeKey) : null;
        if (existing) {
          if (payload?.digest && rowToItem(existing).payload.digest !== payload.digest) {
            throw new Error('投递标识已被占用');
          }
          return { id: Number(existing.id), duplicate: true, state: existing.state };
        }
      }
      throw error;
    }
  }

  // A message is either fully durable or has never reached the transport.
  // Reserve fresh rows until the foreground finishes its typing delays. A new
  // process has no reservations and can safely continue from the first gap.
  prepareBatch({ key, kind = 'text', dedupeKey, digest, parts, reservation = null }) {
    if (!Array.isArray(parts) || !parts.length) throw new Error('不能登记空消息');
    const batch = dedupeKey || (parts.length > 1 ? 'parts:' + crypto.randomUUID() : null);
    if (reservation && (kind !== 'text' || !batch?.startsWith('reply:' + key + ':')
        || !/^[a-f0-9-]{36}$/i.test(reservation.id) || !Number.isSafeInteger(reservation.at))) {
      throw new Error('会话记录预留无效');
    }
    const fingerprint = digest || (batch ? Outbox.batchDigest(key, kind, parts) : null);
    const proof = reservation ? Outbox.replyProof(key, batch, fingerprint, reservation, parts) : null;
    const entries = this.db.transaction(() => {
      if (reservation && DirectReplyLog.has(this.db, batch)) {
        throw Object.assign(new Error('已有直发记录，禁止重复入队'), { code: 'REPLY_CLAIM_CONFLICT' });
      }
      if (batch?.startsWith('dailyReport-send:')) {
        const date = parts[0].dailyReportDate;
        if (batch !== 'dailyReport-send:' + key + ':' + date || Outbox.dailyReportReceipt(this.db, key, date)) {
          throw new Error('日报已有投递记录或批次不匹配，停止重新登记');
        }
      }
      if (kind === 'notice' && this.db.get('SELECT 1 FROM meta WHERE key=?', 'life-direct:' + batch)) {
        throw new Error('生活通知已有直发记录，请先核对');
      }
      const rows = parts.map((part, index) => {
        const payload = { ...part, batch, digest: fingerprint, partCount: parts.length };
        if (reservation) {
          payload.reservation = reservation;
          payload.replyProof = proof;
        }
        return this.enqueue({ key, kind, payload, dedupeKey: batch ? batch + '#' + index : null });
      });
      if (kind === 'notice' && rows.some(entry => entry.duplicate)) {
        if (rows.some(entry => !entry.duplicate) || !this.validLifeNotice(this.get(rows[0].id))) {
          throw new Error('生活通知的原分段不完整，已停止补建');
        }
      }
      if (reservation) {
        if (rows.some(entry => entry.duplicate)) {
          if (!rows.every(entry => entry.duplicate)) throw new Error('投递分段不完整，已停止补建');
        } else {
          // A foreground transcript repair never grants read access. Keep its
          // marker distinct from background replies, including on downgrades.
          const saved = this.db.run('INSERT INTO meta(key, value) VALUES (?, ?)', 'outbox-history:' + batch, reservation.id);
          if (saved.changes !== 1) throw new Error('无法登记会话记录更新');
        }
      }
      return rows;
    });
    for (const entry of entries) if (!entry.duplicate) this.reserved.add(entry.id);
    let closed = false;
    return {
      managesHistory: Boolean(reservation && !entries[0].duplicate),
      send: index => {
        if (closed || !entries[index]) throw new Error('分段投递已结束或序号无效');
        return this._sendEntry(entries[index]);
      },
      cancelUnsent: () => {
        for (const { id, duplicate } of entries) {
          if (!duplicate) this.db.run(
            "UPDATE outbox SET state='cancelled', next_attempt_at=NULL, updated_at=?, last_error='发送条件已变化' WHERE id=? AND state='pending' AND attempts=0",
            this.now(), id);
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const entry of entries) if (!entry.duplicate) this.reserved.delete(entry.id);
      }
    };
  }

  _previousState(item) {
    if (!item.payload?.batch && !item.dedupeKey?.startsWith('reminder:')) return 'sent';
    const match = /^(.*)#(\d+)$/.exec(item.dedupeKey || '');
    if (!match || Number(match[2]) === 0) return 'sent';
    const prev = this.findByDedupe(match[1] + '#' + (Number(match[2]) - 1));
    if (!prev || prev.key !== item.key || (item.payload?.digest && prev.payload?.digest !== item.payload.digest)) {
      return 'missing';
    }
    return prev.receiptConflict ? 'uncertain' : prev.state;
  }

  get(id) {
    return rowToItem(this.db.get('SELECT * FROM outbox WHERE id = ?', Number(id)));
  }

  // A disabled worker does not erase existing delivery evidence. Look up
  // receipts directly on the active database even in direct-send mode.
  static reminderParts(db, id) {
    if (!db) return [];
    const base = 'reminder:' + id;
    return db.all(
      "SELECT * FROM outbox WHERE dedupe_key = ? OR (dedupe_key >= ? AND dedupe_key < ?) ORDER BY id",
      base, base + '#', base + '$'
    ).map(rowToItem);
  }

  reminderParts(id) {
    return Outbox.reminderParts(this.db, id);
  }

  // A key from an older bridge can spell the same QQ target with leading
  // zeros. Its session fingerprint belongs to that old spelling and cannot
  // prove permission to send into the current conversation.
  static legacyReplyTarget(item) {
    return /^(group|private):0\d+$/.test(item.key) && ['text', 'reply'].includes(item.kind)
      && !item.dedupeKey?.startsWith('reminder:') && !item.payload?.reminderId;
  }

  // The request digest includes the original text. The transport can strip
  // punctuation, so bind the actual outbound segments separately. Exclude
  // fields added after a successful send (history and foreground receipts).
  static replyProof(key, batch, digest, reservation, parts) {
    const messages = parts.map(p => [p.text, p.transport, p.replyToMessageId, p.atUserId, p.ack, p.guardId]);
    return Outbox.batchDigest(key, 'reply', [batch, digest, reservation?.id, reservation?.at, messages]);
  }

  static intactReply(rows) {
    const first = rows[0];
    if (!first?.payload || Outbox.legacyReplyTarget(first) || rows.some(row => row.receiptConflict)) return false;
    const { batch, digest, reservation, replyProof, guardId, ack } = first.payload;
    if (typeof batch !== 'string' || !batch.startsWith('reply:' + first.key + ':') || !digest || !guardId) return false;
    if (!rows.every(({ key, kind, state, dedupeKey, payload: p }, i) =>
        key === first.key && kind === 'text' && dedupeKey === batch + '#' + i
        && p?.batch === batch && p.digest === digest && p.partCount === rows.length
        && p.transport === 'http' && typeof p.text === 'string' && p.guardId === guardId
        && p.replyProof === replyProof && p.reservation?.id === reservation?.id && p.reservation?.at === reservation?.at
        && (p.foregroundReceipt == null || (state === 'sent' && p.historyReceipt == null
          && uuid(p.foregroundReceipt) && p.foregroundReceipt === reservation?.id))
        && (p.historyReceipt == null || (state === 'sent' && uuid(p.historyReceipt)))
        && JSON.stringify(p.ack) === JSON.stringify(ack))) return false;
    // Older batches only support structural checks. Do not reconstruct a
    // fingerprint from unverified data and silently bless a modified row.
    return replyProof === undefined || replyProof === Outbox.replyProof(
      first.key, batch, digest, reservation, rows.map(r => r.payload));
  }

  static validReplyMarkers(db, batch, parts) {
    const delayed = db.get('SELECT value FROM meta WHERE key=?', 'outbox-reply:' + batch);
    if (delayed && !parts.some(p => p.state === 'sent' && String(p.id) === delayed.value)) return false;
    const foreground = db.get('SELECT value FROM meta WHERE key=?', 'outbox-history:' + batch);
    return !foreground || (uuid(foreground.value) && foreground.value === parts[0]?.payload?.reservation?.id);
  }

  // Review each unfinished batch once. Include completed rows with pending
  // local updates and orphaned pointers, even when no part remains pending.
  static reviewReplyBatches(db) {
    const active = db.all("SELECT dedupe_key, payload_json FROM outbox WHERE state IN ('pending','sending','uncertain')" +
      " AND (kind IN ('text','reply') OR dedupe_key GLOB 'reply:*')");
    const batches = new Set();
    let invalidBatches = 0, legacyBatches = 0;
    const named = /^reply:(?:group|private):/;
    for (const row of active) {
      const ref = row.dedupe_key || '';
      const payload = parseJson(row.payload_json);
      if (!named.test(ref) && !named.test(payload?.batch) && payload?.replyProof === undefined) continue;
      if (!named.test(ref) || !/#\d+$/.test(ref)) { invalidBatches++; continue; }
      batches.add(ref.slice(0, ref.lastIndexOf('#')));
    }
    const markers = db.all("SELECT key FROM meta WHERE key GLOB 'outbox-reply:*' OR key GLOB 'outbox-history:*'");
    for (const { key } of markers) batches.add(key.slice(key.indexOf(':') + 1));
    for (const batch of batches) {
      const parts = db.all('SELECT * FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id',
        batch + '#', batch + '$').map(rowToItem);
      if (!Outbox.intactReply(parts) || DirectReplyLog.has(db, batch) || !Outbox.validReplyMarkers(db, batch, parts)) {
        invalidBatches++;
      } else if (parts[0].payload.replyProof === undefined) legacyBatches++;
    }
    return { invalidBatches, legacyBatches };
  }

  replyBlock(item) {
    if (Outbox.noticeConflict(this.db, item)) return '生活通知直发和发件箱回执冲突，请核对聊天记录和备份';
    if (Outbox.legacyReplyTarget(item)) return '旧回复会话编号待核对，请检查聊天记录后丢弃旧项';
    const ref = item.dedupeKey ?? '';
    const prefix = /^reply:(?:group|private):/;
    if (!prefix.test(ref) && !prefix.test(item.payload?.batch) && item.payload?.replyProof === undefined) return '';
    if (this.replyCheckpoints?.blocked(item.key)) return '回复进度与会话副本冲突，请核对投递记录和备份';
    const invalid = '回复分段或回执不一致，请核对聊天记录和备份';
    const { batch, partCount } = item.payload ?? {};
    if (typeof batch !== 'string' || !batch.startsWith('reply:' + item.key + ':')
        || !Number.isSafeInteger(partCount) || partCount <= 0 || partCount >= Number.MAX_SAFE_INTEGER) return invalid;
    if (DirectReplyLog.has(this.db, batch)) return '直发和发件箱回执冲突，请核对聊天记录和备份';
    const rows = this.db.all('SELECT * FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id LIMIT ?',
      batch + '#', batch + '$', partCount + 1).map(rowToItem);
    return rows.some(r => r.id === item.id) && Outbox.intactReply(rows)
      && Outbox.validReplyMarkers(this.db, batch, rows) ? '' : invalid;
  }

  // Read durable evidence even when the worker is disabled. Both lookups
  // use bounded ranges on dedupe_key. A surviving tail is still evidence.
  static replyRecords(db, key, id, expected) {
    if (!db) return [];
    const [kind, number] = key.split(':');
    const prefix = 'reply:' + kind + ':0';
    const alias = db.get("SELECT 1 FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? "
      + "AND ltrim(substr(key, ?), '0')=? AND dedupe_key GLOB ? LIMIT 1",
      prefix, 'reply:' + kind + ':1', kind.length + 2, number, prefix + '*:' + id + '#*');
    if (alias) return null;
    const batch = 'reply:' + key + ':' + id;
    return db.all('SELECT * FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id LIMIT ?',
      batch + '#', batch + '$', expected + 1).map(rowToItem);
  }

  static batchDigest(key, kind, parts) {
    return crypto.createHash('sha256').update(JSON.stringify([key, kind, parts])).digest('hex');
  }

  static isDailyReport(row) {
    return row?.dedupeKey?.startsWith('dailyReport-send:') || row?.payload?.dailyReportDate != null
      || String(row?.payload?.batch ?? '').startsWith('dailyReport-send:');
  }

  // One batch per destination and Shanghai day. A delivery retry must consult
  // the original text, even when the outbox is disabled or the chat has moved on.
  static dailyReportReceipt(db, key, date, item = null) {
    const batch = 'dailyReport-send:' + key + ':' + date;
    const conflict = { state: 'conflict' };
    if (!db || !/^group:[1-9]\d*$/.test(key) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return conflict;
    const direct = db.get('SELECT value FROM meta WHERE key=?', DirectReplyLog.marker(batch));
    const raw = db.all('SELECT * FROM outbox WHERE dedupe_key=? OR (dedupe_key>=? AND dedupe_key<?) ORDER BY id',
      batch, batch + '#', batch + '$');
    if (direct) {
      const proof = directReceipt(DirectReplyLog.marker(batch), direct.value);
      if (raw.length || item || proof?.report !== targetHash(batch)) return conflict;
      return { state: proof.state === 'sent' ? 'sent' : 'uncertain', direct: true };
    }
    if (!raw.length) return item ? conflict : null;
    const first = rowToItem(raw[0]);
    const guardId = first.payload?.guardId;
    if (first.kind !== 'text' || first.key !== key || first.payload?.batch !== batch
        || !/^[a-f0-9]{64}$/.test(guardId) || (item && item.payload?.batch !== batch)
        || !Outbox.intactBatch(item || first, () => raw, part => part.guardId === guardId
          && part.dailyReportDate === first.payload.dailyReportDate
          && (part.dailyReportDate == null || part.dailyReportDate === date)
          && part.transport === 'ws' && typeof part.text === 'string' && part.text.trim()
          && !part.reminderId && !part.lifeNotice && !part.shareGuard && !part.replyToMessageId && !part.atUserId)) return conflict;
    for (const state of ['uncertain', 'cancelled', 'dead', 'failed', 'sending', 'pending']) {
      if (raw.some(row => row.state === state)) return { state };
    }
    if (raw.some(row => row.state !== 'sent')) return conflict;
    return { state: 'sent', guardId, text: raw.map(row => rowToItem(row).payload.text).join('') };
  }

  // Share the direct-text diagnostics and retention policy. Never store a
  // second copy of group conversations in a direct receipt.
  static beginDirectDailyReport(db, key, date, parts, at) {
    const batch = 'dailyReport-send:' + key + ':' + date;
    const marker = DirectReplyLog.marker(batch);
    const proof = { report: targetHash(batch), fingerprint: Outbox.batchDigest(key, batch, parts),
      at, nonce: crypto.randomUUID(), state: 'sending' };
    const intent = encodeDirectReceipt(marker, proof);
    db.transaction(() => {
      if (Outbox.dailyReportReceipt(db, key, date)
          || db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING', marker, intent).changes !== 1
          || db.get('SELECT value FROM meta WHERE key=?', marker)?.value !== intent) {
        throw new Error('日报已有投递记录或无法登记直发');
      }
    });
    return {
      rejectFirst(error) {
        // Only a negative gateway acknowledgement for part zero proves
        // that releasing the claim cannot repeat an accepted part.
        if (!Outbox.isUncertainDelivery(error)
            && (error?.code === 'ONEBOT_REJECTED' || Outbox.isExplicitRejection(error?.response))) {
          db.run('DELETE FROM meta WHERE key=? AND value=?', marker, intent);
        }
      },
      confirm() {
        const done = encodeDirectReceipt(marker, { ...proof, state: 'sent' });
        confirmDirectReceipt(db, marker, intent, done);
      }
    };
  }

  static reminderDigest(key, id, text) {
    return crypto.createHash('sha256').update(JSON.stringify([key, id, text])).digest('hex');
  }

  // Store the same fresh attempt ID in both ledgers immediately before each
  // gateway call. A retry after a definite failure has a matching predecessor.
  // An older pending snapshot cannot satisfy the newer JSON receipt (or vice versa).
  static startReminderAttempt(db, item, reminder, save) {
    const attemptId = crypto.randomUUID();
    const priorId = reminder.outboxAttemptId;
    const priorAt = reminder.outboxAt;
    let written = false;
    try {
      db.transaction(() => {
        const result = db.run(
          "UPDATE outbox SET payload_json=json_set(payload_json,'$.outboxAttemptId',?) " +
          "WHERE id=? AND key=? AND state='sending' AND dedupe_key=?",
          attemptId, item.id, item.key, item.dedupeKey
        );
        if (result.changes !== 1) throw new Error('提醒投递标记未保存');
        verifyOutboxRow(db, { ...item, payload: { ...item.payload, outboxAttemptId: attemptId } });
        reminder.outboxAttemptId = attemptId;
        reminder.outboxAt = priorAt || Date.now();
        if (!save()) throw new Error('提醒文件未保存');
        written = true;
      });
      // The durable reminder attempt is the only allowed payload change
      // during delivery. Include it in subsequent ownership checks.
      item.payload.outboxAttemptId = attemptId;
    } catch {
      if (written) {
        throw Object.assign(new Error('提醒投递标记提交未确认'), { code: 'REMINDER_LEDGER_CONFLICT' });
      }
      if (priorId) reminder.outboxAttemptId = priorId;
      else delete reminder.outboxAttemptId;
      if (priorAt) reminder.outboxAt = priorAt;
      else delete reminder.outboxAt;
      throw Object.assign(new Error('无法保存提醒投递标记'), { holdMs: 60000 });
    }
  }

  // Direct delivery also needs evidence on the SQLite side of a mixed restore.
  // Write both intents before any gateway call. Keep the intent on a lost ACK,
  // a partial multi-part send, or a failed commit after publishing the JSON.
  static beginDirectReminder(db, reminder, save) {
    const at = Date.now();
    const key = directReminderMarker(reminder.id);
    const proof = { at, token: crypto.randomUUID(), digest: directReminderDigest(reminder), state: 'uncertain' };
    const intent = JSON.stringify(proof);
    let written = false;
    const reserve = () => {
      if (db) {
        const { receipt, hold } = Outbox.reminderReview(db, reminder);
        if (receipt || hold || db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING', key, intent).changes !== 1
            || db.get('SELECT value FROM meta WHERE key=?', key)?.value !== intent) throw new Error('提醒投递标记冲突');
      }
      reminder.unconfirmedAt = at;
      if (!save()) throw new Error('提醒文件未保存');
      written = true;
    };
    try {
      if (db) db.transaction(reserve);
      else reserve();
    } catch {
      if (!written) delete reminder.unconfirmedAt;
      throw new Error('直发提醒的投递标记保存失败，已停止发送');
    }
    if (!db) return;
    return () => {
      const receipt = JSON.stringify({ ...proof, state: 'sent' });
      db.transaction(() => {
        if (db.run('UPDATE meta SET value=? WHERE key=? AND value=?', receipt, key, intent).changes !== 1
            || db.get('SELECT value FROM meta WHERE key=?', key)?.value !== receipt) {
          throw new Error('直发提醒的回执未保存');
        }
      });
    };
  }

  // A cancellation before the first delivery may have neither a job nor an
  // outbox row. Never overwrite evidence of a possible external effect.
  static recordReminderStop(db, reminder) {
    if (!db || reminder.outboxAt || reminder.unconfirmedAt || Outbox.reminderParts(db, reminder.id).length) return;
    const key = directReminderMarker(reminder.id);
    const proof = JSON.stringify({ at: Date.now(), dueAt: reminder.dueAt, token: crypto.randomUUID(),
      digest: directReminderDigest(reminder), state: 'cancelled' });
    db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING', key, proof);
    if (db.get('SELECT value FROM meta WHERE key=?', key)?.value !== proof) throw new Error('提醒取消记录未保存');
  }

  // Read once for a list or sweep. Never keep the result between requests
  // or pass it across the final delivery / manual confirmation boundary.
  static displacedReminderIds(db) {
    if (!db) return new Set();
    const rows = db.all("SELECT DISTINCT rid FROM (SELECT dedupe_key, " +
      "CASE WHEN json_valid(payload_json) THEN CAST(json_extract(payload_json,'$.reminderId') AS TEXT) END AS rid " +
      "FROM jobs WHERE type='reminder.due') WHERE rid IS NOT NULL AND dedupe_key IS NOT 'reminder:'||rid");
    return new Set(rows.map(row => row.rid));
  }

  // Keep actual receipts separate from permission to dispatch. The poller
  // cannot recover the worker's lease or consume its retry budget. A queued
  // part has its own deadline but must respect a stop or damaged claim.
  static reminderReview(db, reminder, { polling = false, now = Date.now(), displaced } = {}) {
    const { id, key } = reminder;
    const job = JobQueue.dispatchRecord(db, 'reminder:' + id);
    const receipt = Outbox.reminderState(db, id, key, reminder, { job, displaced });
    let hold = null;
    if (job && (!receipt || receipt === 'pending' || receipt === 'sending')) {
      if (job.type !== 'reminder.due' || job.key !== key || job.payload?.reminderId !== id
          || job.state === 'cancelled' || job.claim === 'invalid' || JobQueue.needsReview(job)) hold = 'review';
      else if (JobQueue.isStopped(job)) hold = 'stopped';
      else if (!receipt) {
        if (job.state === 'dead' || job.state === 'failed') hold = 'exhausted';
        else if (job.state === 'running' && (polling || job.claim !== 'live')) hold = 'running';
        else if (job.state === 'pending' && job.runAfter > now && polling) hold = 'scheduled';
      }
    }
    return { receipt, hold };
  }

  // A human retry of a stopped task must not release an unverifiable legacy
  // batch. reminderState already checks order, digests, keys and attempt IDs.
  static resumableReminder(db, reminder) {
    const parts = Outbox.reminderParts(db, reminder.id);
    return parts.length > 0 && parts.every(({ kind, payload, state }) =>
      kind === 'reminder' && ['sent', 'pending'].includes(state)
      && payload?.reminderId === reminder.id && payload.reminderDigest && payload.digest
      && typeof payload.text === 'string' && payload.text.trim());
  }

  static reminderState(db, id, key = null, reminder = null, { job: existingJob, displaced } = {}) {
    const rows = Outbox.reminderParts(db, id);
    const direct = db?.get('SELECT value FROM meta WHERE key=?', directReminderMarker(id));
    if (direct) {
      const proof = parseJson(direct.value);
      if (!reminder || rows.length || reminder.id !== id || reminder.key !== key || reminder.outboxAt
          || !Number.isSafeInteger(proof?.at) || proof.at < 1 || !uuid(proof.token)
          || (proof.dueAt !== undefined && proof.dueAt !== reminder.dueAt)
          || proof.digest !== directReminderDigest(reminder)
          || (reminder.unconfirmedAt && reminder.unconfirmedAt !== proof.at)) return 'conflict';
      if (proof.state === 'sent' || (proof.state === 'cancelled' && !reminder.unconfirmedAt)) return proof.state;
      return proof.state === 'uncertain' && reminder.unconfirmedAt ? 'uncertain' : 'conflict';
    }
    // A damaged dedupe key can hide the original job, including an operator
    // stop. Check the other direction before allowing a new send. A complete
    // receipt still settles the reminder even if its schedule is corrupt.
    if (db && reminder && (!rows.length || rows.some(r => r.state === 'pending' || r.state === 'sending'))
        && (displaced ?? Outbox.displacedReminderIds(db)).has(id)) return 'conflict';
    if (!rows.length) {
      // Older versions could finish a job after an ambiguous direct send.
      // Without a receipt, 'done' alone neither permits replay nor proves delivery.
      const job = existingJob === undefined && reminder
        ? JobQueue.dispatchRecord(db, 'reminder:' + id) : existingJob;
      if (!job) return null;
      if (job.type !== 'reminder.due' || job.key !== key || job.payload?.reminderId !== id) return 'conflict';
      if (job.state === 'cancelled' && !reminder.unconfirmedAt && !reminder.outboxAt) return 'cancelled';
      // A durable outcome is as binding before recovery as the state it will write.
      if (job.claim === 'done' || !['pending', 'running', 'failed', 'dead'].includes(job.state)) return 'conflict';
      return null;
    }
    if (rows.some(row => row.receiptConflict)) return 'conflict';
    if (reminder?.unconfirmedAt && rows.every(r => r.state === 'sent')) return 'conflict';
    if (key && rows.some(row => row.key !== key)) return 'conflict';
    if (reminder) {
      // Check the complete set before dispatch as well as before closing the
      // reminder. A missing tail must not release a truncated first segment.
      const batch = 'reminder:' + id;
      const fingerprint = rows[0].payload?.digest;
      const segmented = rows.some(r => r.payload?.partCount != null);
      if (segmented && rows.some((row, i) => row.dedupeKey !== batch + '#' + i
          || row.payload?.partCount !== rows.length)) return 'incomplete';
      const original = Outbox.reminderDigest(reminder.key, reminder.id, reminder.text);
      if (rows.some(({ payload }) =>
        (payload?.reminderId != null && payload.reminderId !== id) ||
        (payload?.reminderDigest != null && payload.reminderDigest !== original))) return 'conflict';
      if (rows.some(row => row.payload?.reminderDigest != null || row.payload?.digest != null)) {
        if (!segmented || !fingerprint || rows.some(r => r.kind !== rows[0].kind
            || r.payload?.batch !== batch || r.payload.digest !== fingerprint)) return 'conflict';
        const parts = rows.map(({ payload }) => {
          const { batch, digest, partCount, outboxAttemptId, ...part } = payload;
          return part;
        });
        if (Outbox.batchDigest(rows[0].key, rows[0].kind, parts) !== fingerprint) return 'conflict';
      }
      // Segments are inserted in order. The latest started segment carries
      // the last attempt. A complete receipt can still settle an older JSON.
      if (rows.some(r => r.state !== 'sent')) {
        const latest = rows.findLast(r => r.payload?.outboxAttemptId != null)?.payload.outboxAttemptId;
        if (latest !== reminder.outboxAttemptId || (reminder.outboxAt && !latest)) return 'conflict';
      }
    }
    for (const state of ['uncertain', 'sending', 'dead', 'failed', 'cancelled', 'pending']) {
      if (rows.some(r => r.state === state)) return state;
    }
    const expected = Math.max(1, ...rows.map(r => Number(r.payload?.partCount) || 1));
    if (rows.some(row => row.state !== 'sent') || rows.length < expected) return 'incomplete';
    if (rows.some(row => row.payload?.partCount != null)) {
      const base = 'reminder:' + id + '#';
      const keys = new Set(rows.map(row => row.dedupeKey));
      if (rows.length !== expected || rows.some((row, index) => !keys.has(base + index))) return 'incomplete';
    }
    return 'sent';
  }

  reminderState(id, key = null) {
    return Outbox.reminderState(this.db, id, key);
  }

  // Reset only pending chat text. Independent scheduled reminders retain
  // their own cancellation rules. Never change a claimed or ambiguous send.
  static cancelChatForReset(db, key, at = Date.now()) {
    const target = /^(group|private):([1-9]\d*)$/.exec(key);
    const chat = "kind IN ('text','reply','share') AND (dedupe_key IS NULL OR dedupe_key NOT GLOB 'reminder:*')"
      + (key == null ? '' : target ? " AND (key=? OR (key GLOB ? AND ltrim(substr(key, ?), '0')=?))" : " AND key=?");
    const params = key == null ? [] : target ? [key, target[1] + ':0*', target[1].length + 2, target[2]] : [key];
    if (db.get("SELECT 1 FROM outbox WHERE state='sending' AND " + chat + " LIMIT 1", ...params)) {
      throw Object.assign(new Error('聊天消息投递中'), { code: 'CHAT_SENDING' });
    }
    const pending = "state='pending' AND " + chat;
    const ids = db.all('SELECT id FROM outbox WHERE ' + pending, ...params).map(row => row.id);
    if (!ids.length) return 0;
    const result = db.run("UPDATE outbox SET state='cancelled', next_attempt_at=NULL, updated_at=?, last_error='聊天会话已重置' "
      + 'WHERE ' + pending, at, ...params);
    if (result.changes !== ids.length || db.get(
      "SELECT COUNT(*) n FROM outbox WHERE id IN (SELECT value FROM json_each(?)) " +
      "AND state='cancelled' AND updated_at=?", JSON.stringify(ids), at
    ).n !== ids.length) throw Error('出站重置回执未确认');
    return result.changes;
  }

  // All text calls for one proactive share have a common delivery id but
  // separate batches. Never infer ownership from the destination or text.
  static retireShare(db, key, id, legacyBatch = '', at = Date.now()) {
    if (!db) return true;
    if (!key || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return false;
    const prefix = 'share-delivery:' + id;
    const where = "key=? AND ((kind='share' AND dedupe_key >= ? AND dedupe_key < ?)" +
      " OR (kind='text' AND dedupe_key >= ? AND dedupe_key < ?))";
    const bounds = [key, prefix + ':', prefix + ';', legacyBatch + '#', legacyBatch ? legacyBatch + '$' : '#'];
    return db.transaction(() => {
      if (db.get("SELECT 1 FROM outbox WHERE state='sending' AND " + where + " LIMIT 1", ...bounds)) return false;
      db.run("UPDATE outbox SET state='cancelled', next_attempt_at=NULL, updated_at=?, last_error='分享核对已关闭' WHERE state='pending' AND " +
        where, at, ...bounds);
      return true;
    });
  }

  // One pointer per logical share, regardless of the number of calls or parts.
  // Keep the original receipt as evidence. A text ACK is not a completed post.
  static shareQuotaReceipts(db) {
    if (!db) return [];
    const rows = db.all(
      "SELECT m.key AS marker, o.key, o.sent_at, o.dedupe_key, CASE WHEN json_valid(o.payload_json) THEN json_extract(o.payload_json,'$.shareGuard') END AS guard " +
      "FROM meta m LEFT JOIN outbox o ON o.id=CAST(m.value AS INTEGER) AND m.value=CAST(o.id AS TEXT) AND o.kind='share' AND o.state='sent' " +
      "WHERE m.key GLOB 'share-quota:*'"
    );
    const receipts = rows.map(row => {
      const guard = parseJson(row.guard);
      const id = row.marker.slice('share-quota:'.length);
      if (!/^[a-f0-9-]{36}$/i.test(id) || guard?.deliveryId !== id || !row.dedupe_key?.startsWith('share-delivery:' + id + ':')
          || !Number.isSafeInteger(row.sent_at) || row.sent_at < 0 || row.sent_at > 8640000000000000
          || !row.key || !['module', 'group'].includes(guard.source)
          || typeof guard.moduleId !== 'string' || Boolean(guard.moduleId) !== (guard.source === 'module')) {
        throw new Error('Invalid share quota receipt');
      }
      return { id, key: row.key, at: row.sent_at, moduleId: guard.moduleId };
    });
    // A lost ACK (including a failed receipt transaction) may already have
    // reached the group. Hold capacity only while the matching review is open.
    const unsettled = db.all(
      "SELECT key, updated_at, dedupe_key, json_extract(payload_json,'$.shareGuard') AS guard FROM outbox " +
      "WHERE state IN ('uncertain','sending') AND kind='share' AND json_valid(payload_json)"
    );
    for (const row of unsettled) {
      const guard = parseJson(row.guard);
      if (!['module', 'group'].includes(guard?.source) || !guard.deliveryId
          || !row.dedupe_key?.startsWith('share-delivery:' + guard.deliveryId + ':')) continue;
      receipts.push({ id: guard.deliveryId, key: row.key, at: row.updated_at, moduleId: guard.moduleId, unsettled: true });
    }
    return receipts;
  }

  // Both the live worker and offline preflight must check every segment,
  // including those that are already settled. A digest alone is not approval.
  static shareBatchStatus(item, readBatch) {
    const guard = item.payload?.shareGuard;
    const marker = String(item.dedupeKey || '');
    if (marker.startsWith('lifeShare:')) return 'legacy';
    if (item.kind !== 'share' && !marker.startsWith('share-delivery:') && !guard) return 'ordinary';
    if (item.kind !== 'share' || !guard || !['life', 'module', 'group'].includes(guard.source)
        || typeof guard.deliveryId !== 'string' || !/^[a-f0-9-]{36}$/i.test(guard.deliveryId)
        || typeof guard.moduleId !== 'string' || Boolean(guard.moduleId) !== (guard.source === 'module')
        || typeof guard.force !== 'boolean' || !/^[a-f0-9]{64}$/.test(guard.fingerprint)
        || !marker.startsWith('share-delivery:' + guard.deliveryId + ':')) return 'invalid';
    const { batch, partCount } = item.payload;
    if (typeof batch !== 'string' || !batch.startsWith('share-delivery:' + guard.deliveryId + ':')
        || !Number.isSafeInteger(partCount) || partCount < 1) return 'invalid';
    return Outbox.intactBatch(item, readBatch, part => JSON.stringify(part.shareGuard) === JSON.stringify(guard)) ? 'intact' : 'invalid';
  }

  static lifeNoticeBatch(kind, noticeId) {
    return 'life-notice:' + targetHash(JSON.stringify([kind, noticeId]));
  }

  static noticeConflict(db, item) {
    const ref = item.dedupeKey?.split('#', 1)[0];
    const batch = item.payload?.batch;
    for (const name of new Set([ref, batch])) {
      if (typeof name === 'string' && name.startsWith('life-notice:')
          && db.get('SELECT 1 FROM meta WHERE key=?', 'life-direct:' + name)) return true;
    }
    return false;
  }

  static validLifeNotice(db, item) {
    const { lifeNotice, batch, guardId, lifeIssuedAt } = item.payload ?? {};
    if (item.kind !== 'notice' || !lifeKinds.has(lifeNotice) || !/^private:[1-9]\d*$/.test(item.key)
        || !/^life-notice:[a-f0-9]{64}$/.test(batch) || !digestText(guardId)
        || (lifeIssuedAt !== undefined && (!Number.isSafeInteger(lifeIssuedAt) || lifeIssuedAt <= 0 || lifeIssuedAt > item.createdAt))
        || Outbox.noticeConflict(db, item)) return false;
    return Outbox.intactBatch(item, (lower, upper) => db.all(
      'SELECT * FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id', lower, upper
    ), part => part.lifeNotice === lifeNotice && part.guardId === guardId && part.lifeIssuedAt === lifeIssuedAt
      && part.transport === 'ws' && typeof part.text === 'string' && part.text.trim()
      && !part.shareGuard && !part.reminderId && !part.replyToMessageId && !part.atUserId && !part.dailyReportDate);
  }

  validLifeNotice(item) {
    return Outbox.validLifeNotice(this.db, item);
  }

  static reviewLifeBatches(db) {
    const seen = new Set();
    let invalid = 0;
    const open = db.all("SELECT id,key,kind,dedupe_key,payload_json FROM outbox WHERE state IN ('pending','sending','uncertain') " +
      "AND (kind='notice' OR dedupe_key GLOB 'life-notice:*' OR CASE WHEN json_valid(payload_json) " +
      "THEN json_extract(payload_json,'$.lifeNotice') IS NOT NULL OR json_extract(payload_json,'$.batch') GLOB 'life-notice:*' END)");
    for (const row of open) {
      const item = rowToItem(row);
      const batch = item.dedupeKey?.split('#', 1)[0] || item.id;
      if (seen.has(batch)) continue;
      seen.add(batch);
      if (!Outbox.validLifeNotice(db, item)) invalid++;
    }
    return invalid;
  }

  // Deferred jobs retain the original noticeId. A sync job can resolve to a
  // different module after a config change, so cover every permitted kind.
  static retainedLifeBatches(db) {
    const batches = new Set();
    const jobs = db.all("SELECT dedupe_key,payload_json FROM jobs WHERE type IN ('life.brief','life.push','life.notify','life.sync') " +
      "AND state IN ('pending','running','dead','failed')");
    for (const job of jobs) {
      const id = parseJson(job.payload_json)?.noticeId || job.dedupe_key;
      if (id) for (const kind of lifeKinds) batches.add(Outbox.lifeNoticeBatch(kind, id));
    }
    return batches;
  }

  // Direct mode keeps only a fingerprint and an intent, never a second copy
  // of the text. A missing confirmation after a crash forbids automatic replay.
  static beginLifeNotice(db, { key, text, batch, direct, maxPerHour, at = Date.now(), admit }) {
    const marker = 'life-direct:' + batch;
    const fingerprint = Outbox.batchDigest(key, 'notice', [batch, text]);
    const unknown = { ok: false, state: 'uncertain' };
    const queued = () => db.get('SELECT 1 FROM outbox WHERE dedupe_key=? OR (dedupe_key >= ? AND dedupe_key < ?)',
      batch, batch + '#', batch + '$');
    const inspect = () => {
      const saved = db.get('SELECT value FROM meta WHERE key=?', marker);
      if ((saved || direct) && queued()) return unknown;
      if (saved) {
        const row = directReceipt(marker, saved.value);
        return row?.fingerprint === fingerprint && row.sent === true
          ? { ok: true, state: 'sent' } : unknown;
      }
      // A prior receipt still settles during a pause. Check before creating
      // a new direct intent, inside the same SQLite write transaction.
      // Existing queued batches are checked against their original digest.
      // A duplicate can read the receipt, never initiate a new attempt.
      if (admit && !admit() && (direct || !queued())) return { ok: false, state: 'blocked' };
      if (!direct) return null;
      const wait = Outbox.lifeNoticeDelay(db, maxPerHour, at);
      if (wait) return { ok: false, state: 'deferred', retryAfterMs: wait };
      const intent = encodeDirectReceipt(marker, { fingerprint, at, sent: false });
      const created = db.run('INSERT INTO meta(key,value) VALUES (?,?)', marker, intent);
      if (created.changes !== 1 || db.get('SELECT value FROM meta WHERE key=?', marker)?.value !== intent || queued()) {
        throw new Error('生活通知直发预留失败');
      }
      return { confirm() {
        const done = encodeDirectReceipt(marker, { fingerprint, at: Date.now(), sent: true });
        return confirmDirectReceipt(db, marker, intent, done);
      } };
    };
    return direct ? db.transaction(inspect) : inspect();
  }

  // The scheduler limits admissions. Recheck actual releases after downtime
  // or a config reload. Count each logical message once, including a first
  // part with an unknown outcome. Later parts must not spend another slot.
  static lifeNoticeDelay(db, maxPerHour, at, currentId = 0) {
    const cap = Math.trunc(Number(maxPerHour ?? 6));
    if (!(cap > 0)) return 0;
    const hour = 3600000;
    const row = db.get(
      "SELECT stamp FROM (" +
      "SELECT COALESCE(sent_at, updated_at) AS stamp FROM outbox WHERE kind='notice' " +
      "AND dedupe_key GLOB 'life-notice:*#0' AND state IN ('sent','sending','uncertain') AND id<>? " +
      "UNION ALL SELECT CASE WHEN json_valid(value) THEN CASE WHEN json_type(value,'$.at')='integer' " +
      "AND json_extract(value,'$.at') BETWEEN 1 AND 8640000000000000 THEN json_extract(value,'$.at') END END " +
      "FROM meta WHERE key GLOB 'life-direct:*'" +
      ') WHERE stamp>? ORDER BY stamp DESC LIMIT 1 OFFSET ?',
      currentId, at - hour, cap - 1);
    return row ? Math.max(1000, Number(row.stamp) + hour - at) : 0;
  }

  static intactBatch(item, readBatch, validPart) {
    const { batch, digest, partCount } = item.payload;
    const rows = readBatch(batch + '#', batch + '$').map(rowToItem);
    if (rows.length !== partCount || !rows.some(row => row.id === item.id)
        || rows.some(row => row.receiptConflict)) return false;
    const parts = [];
    for (const row of rows) {
      const { batch: ref, digest: signature, partCount: count, ...part } = row.payload || {};
      if (row.key !== item.key || row.kind !== item.kind || ref !== batch || signature !== digest
          || count !== partCount || row.dedupeKey !== batch + '#' + parts.length
          || !validPart(part)) return false;
      if (row.id === item.id && JSON.stringify(row.payload) !== JSON.stringify(item.payload)) return false;
      parts.push(part);
    }
    return Outbox.batchDigest(item.key, item.kind, parts) === digest;
  }

  static reviewShareRows(rows, readBatch, compareDraft) {
    const report = { openParts: 0, legacy: 0, invalid: 0, unchecked: 0, unavailable: 0,
      mismatch: 0, matched: 0, unclassifiedText: 0 };
    for (const row of rows) {
      const item = rowToItem(row);
      const status = Outbox.shareBatchStatus(item, readBatch);
      if (status === 'ordinary') {
        if (item.kind === 'text' && !/^(reply|reminder):/.test(item.dedupeKey || '')) report.unclassifiedText++;
        continue;
      }
      report.openParts++;
      if (status !== 'intact') report[status]++;
      else if (!compareDraft) report.unchecked++;
      else report[compareDraft(item.key, item.payload.shareGuard)]++;
    }
    return report;
  }

  _shareAllowed(item) {
    try {
      const status = Outbox.shareBatchStatus(item, (lower, upper) => this.db.all(
        'SELECT * FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id', lower, upper
      ));
      return status === 'ordinary' || (status === 'intact' && this.authorizeShare?.(item.key, item.payload.shareGuard) === true);
    } catch { return false; }
  }

  static cancelReminder(db, id, key = null, now = Date.now()) {
    if (!db) return false;
    const base = 'reminder:' + id;
    db.run(
      "UPDATE outbox SET state='cancelled', next_attempt_at=NULL, updated_at=?, last_error='提醒已取消' " +
      "WHERE state='pending' AND (? IS NULL OR key=?) AND (dedupe_key=? OR (dedupe_key >= ? AND dedupe_key < ?))",
      now, key, key, base, base + '#', base + '$'
    );
    const rows = Outbox.reminderParts(db, id).filter(r => !key || r.key === key);
    if (rows.some(r => r.state === 'pending')) throw new Error('队列仍有待投递的提醒分段');
    return rows.some(r => ['sent','sending','uncertain'].includes(r.state));
  }

  cancelReminder(id, key = null) {
    return Outbox.cancelReminder(this.db, id, key, this.now());
  }

  findByDedupe(dedupeKey) {
    if (!dedupeKey) return null;
    return rowToItem(this.db.get('SELECT * FROM outbox WHERE dedupe_key = ?', String(dedupeKey)));
  }

  /** 只读：最近的死信（state=dead），按「变成死信的时间」倒序。 */
  listDead({ limit = 50 } = {}) {
    const capped = Math.min(500, Math.max(1, Number(limit) || 50));
    const rows = this.db.all(
      'SELECT * FROM outbox WHERE state = \'dead\' ORDER BY updated_at DESC, id DESC LIMIT ?',
      capped
    );
    return rows.map((row) => ({ ...rowToItem(row), maxAttempts: this.maxAttempts }));
  }

  /** 尝试一次投递（串行链内）。返回 'sent' | 'retry' | 'dead' | 'skipped'。 */
  // Manual review authorizes immediate processing of this one row. Do not
  // start a general drain or preempt other pending items on its behalf.
  async dispatchRetry(id) {
    const pending = this.get(id);
    if (!pending || pending.state !== 'pending') return 'skipped';
    const run = this.chain.then(() => this._attempt(id, true, null, pending));
    this.chain = run.catch(() => {});
    return run;
  }

  async _attempt(id, background = false, receipt = null, expected = null) {
    const item = this.get(id);
    if (!item || item.state !== 'pending' || !this.acceptsKey(item.key) || (background && this.reserved.has(id))) return 'skipped';
    if (expected && JSON.stringify(item) !== JSON.stringify(expected)) return 'skipped';
    if (this._receiptConflict(item)) {
      // Keep both sides for review, including an unexpected lock on a
      // pending item. A verified discard can still close this record.
      return this.db.transaction(() => {
        if (JSON.stringify(this.get(id)) !== JSON.stringify(item) || !this._receiptConflict(item)) return 'skipped';
        const at = this.now();
        const lastError = '发件箱状态与投递凭据冲突，请核对聊天记录和备份';
        const changed = this.db.run("UPDATE outbox SET state='uncertain', updated_at=?, last_error=? WHERE id=? AND state='pending'",
          at, lastError, id);
        if (changed.changes !== 1) throw new Error('投递冲突未能登记');
        verifyOutboxRow(this.db, { ...item, state: 'uncertain', updatedAt: at, lastError });
        return 'uncertain';
      });
    }
    const previous = this._previousState(item);
    if (['pending', 'sending', 'uncertain'].includes(previous)) return 'skipped';
    if (previous !== 'sent') {
      const reason = previous === 'missing' ? '分段回执缺失，需人工核对' : '前一段未送达';
      const state = previous === 'missing' && item.dedupeKey?.startsWith('reminder:') ? 'uncertain'
        : previous === 'cancelled' ? 'cancelled' : 'dead';
      const result = this.db.run("UPDATE outbox SET state=?, " + (state === 'uncertain' ? '' : 'next_attempt_at=NULL, ') +
        "updated_at=?, last_error=? WHERE id=? AND state='pending'",
        state, this.now(), reason, id);
      if (result.changes) this._terminal({ ...item, state, lastError: reason }, state);
      return state;
    }
    if (item.nextAttemptAt && item.nextAttemptAt > this.now()) return 'skipped';
    if (!this.isReady()) return 'skipped';

    const at = this.now();
    // While sending, result_json holds only the unique identity of this
    // attempt. Two workers may share a clock, deadline and attempt count.
    // Recovery or a final outcome consumes the identity with the transition.
    const claim = { ...item, state: 'sending', attempts: item.attempts + 1,
      lockedUntil: at + this.sendTimeoutMs, updatedAt: at, result: { pendingAttempt: crypto.randomUUID() } };
    const claimed = this.db.transaction(() => {
      if (JSON.stringify(this.get(id)) !== JSON.stringify(item) || this._receiptConflict(item)) return false;
      const changed = this.db.run(
        "UPDATE outbox SET state = 'sending', attempts = attempts + 1, locked_until = ?, updated_at = ?, result_json = ? " +
        "WHERE id = ? AND state = 'pending'",
        claim.lockedUntil, at, JSON.stringify(claim.result), id);
      if (changed.changes !== 1) return false;
      verifyOutboxRow(this.db, claim);
      return true;
    });
    if (!claimed) return 'skipped';

    try {
      return await this._deliverClaimed(item, claim, background, receipt);
    } catch (error) {
      // Both receipt persistence and the fallback state write can fail. Keep
      // the lease until expiry and recover it on this worker's next sweep.
      this.nextRecovery = Math.min(this.nextRecovery, at + this.sendTimeoutMs);
      this.logger('outbox #' + id + ' 投递状态写入失败，等待锁到期后核对，禁止自动重发');
      return 'uncertain';
    }
  }

  // A late completion may no longer own this row, even if its state has
  // returned to sending. Keep the receipt, its bookkeeping and the final
  // readback in the same writer transaction. Never notify before commit.
  _settleAttempt(claim, delta, write, extra = null) {
    this.db.transaction(() => {
      verifyOutboxRow(this.db, claim);
      if (write().changes !== 1) throw new Error('投递回执未写入');
      extra?.();
      verifyOutboxRow(this.db, { ...claim, lockedUntil: null, result: null, ...delta });
    });
  }

  async _deliverClaimed(item, claim, background, receipt) {
    const id = item.id;
    const attempt = item.attempts + 1;
    this.sending = true;
    let confirmed = false;
    let timeoutTimer = null;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => {
          const blocked = this.replyBlock(item);
          if (blocked) throw Object.assign(new Error(blocked), { code: 'REPLY_LEDGER_CONFLICT' });
          if (!this._shareAllowed(item)) throw Object.assign(new Error('分享审批失效或无法核实，已拦截投递'), { permanent: true });
          if (item.payload?.batch?.startsWith('reply:' + item.key + ':')) {
            try { this.replyCheckpoints?.advance(item.key); }
            catch { throw Object.assign(new Error('回复进度无法核验，已阻止发送'), { code: 'REPLY_LEDGER_CONFLICT' }); }
          }
          verifyOutboxRow(this.db, claim);
          return this.deliver(item.payload, { ...claim });
        }),
        new Promise((_, reject) => {
          // 不能 unref：事件循环一旦空转，Node 会直接退出，超时永远不会触发，
          // 这一行就永久停在 sending（Node 22 实测）。
          timeoutTimer = setTimeout(() => {
            const error = new Error(`投递超时（${this.sendTimeoutMs}ms）`);
            error.code = 'OUTBOX_TIMEOUT';
            reject(error);
          }, this.sendTimeoutMs);
        })
      ]);
      confirmed = true;
      const done = this.now();
      const batch = item.payload?.batch;
      const delayedReply = background && typeof batch === 'string' && batch.startsWith('reply:');
      // A recovery worker must distinguish foreground and background receipts
      // even when the same batch passed through both send paths.
      const history = delayedReply && item.payload?.transport === 'http' && item.payload?.guardId
        ? { historyReceipt: crypto.randomUUID() }
        : !background && item.payload?.reservation?.id
          ? { foregroundReceipt: item.payload.reservation.id } : null;
      const payload = history ? { ...claim.payload, ...history } : claim.payload;
      const raw = JSON.stringify(result ?? null);
      const guard = item.payload?.shareGuard;
      this._settleAttempt(claim, { state: 'sent', sentAt: done, updatedAt: done, lastError: null, nextAttemptAt: null,
        payload, result: JSON.parse(raw) }, () => this.db.run(
        "UPDATE outbox SET state = 'sent', sent_at=?, updated_at=?, locked_until=NULL, next_attempt_at=NULL, " +
        (history ? 'payload_json=?, ' : '') + "result_json=?, last_error=NULL WHERE id=? AND state='sending'",
        done, done, ...(history ? [JSON.stringify(payload)] : []), raw, id
      ), () => {
        if (item.kind === 'share' && (guard?.source === 'module' || guard?.source === 'group')) {
          const marker = 'share-quota:' + guard.deliveryId;
          this.db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING', marker, String(id));
          if (!this.db.get('SELECT 1 FROM meta WHERE key=?', marker)) throw new Error('分享额度回执未写入');
        } else if (delayedReply) {
          this._saveLocalUpdate('outbox-reply:' + batch, String(id));
        }
      });
      if (receipt) receipt.sentAt = done;
      this._terminal({ ...item, background, attempts: attempt, state: 'sent', sentAt: done }, 'sent');
      return 'sent';
    } catch (error) {
      const detail = String(error?.message ?? error).slice(0, 500);
      const done = this.now();
      // 业务性「稍后再试」（例如静默模式）：不消耗重试次数，按调用方给的间隔挂起。
      if (confirmed || Outbox.isUncertainDelivery(error)) {
        const message = detail + '；可能已送达，需人工确认';
        this._settleAttempt(claim, { state: 'uncertain', updatedAt: done, lastError: message }, () => this.db.run(
          "UPDATE outbox SET state = 'uncertain', updated_at = ?, locked_until = NULL, " +
          "result_json = NULL, last_error = ? WHERE id = ? AND state='sending'", done, message, id
        ));
        this._terminal({ ...item, attempts: attempt, state: 'uncertain', lastError: detail }, 'uncertain');
        this.logger(`⚠️ outbox #${id}（${item.key}）投递或写回未确认，已标 uncertain，不自动重发`);
        return 'uncertain';
      }
      // 业务性「稍后再试」（例如静默模式）：不消耗重试次数，按调用方给的间隔挂起。
      if (error?.holdMs) {
        const hold = Math.max(1000, Number(error.holdMs) || 60000);
        this._settleAttempt(claim, { state: 'pending', updatedAt: done, lastError: detail,
          attempts: item.attempts, nextAttemptAt: done + hold }, () => this.db.run(
          "UPDATE outbox SET state = 'pending', updated_at = ?, locked_until = NULL, result_json = NULL, " +
          "attempts = MAX(0, attempts - 1), next_attempt_at = ?, last_error = ? WHERE id = ? AND state='sending'",
          done, done + hold, detail, id
        ));
        this.logger(`outbox 暂缓 #${id}（${item.key}），${Math.round(hold / 1000)}s 后再试：${detail}`);
        return 'retry';
      }
      if (attempt >= this.maxAttempts || error?.permanent) {
        this._settleAttempt(claim, { state: 'dead', updatedAt: done, lastError: detail, nextAttemptAt: null }, () => this.db.run(
          "UPDATE outbox SET state = 'dead', updated_at = ?, locked_until = NULL, next_attempt_at = NULL, " +
          "result_json = NULL, last_error = ? WHERE id = ? AND state='sending'", done, detail, id
        ));
        this._terminal({ ...item, attempts: attempt, state: 'dead', lastError: detail }, 'dead');
        this.logger(`outbox 放弃投递 #${id}（${item.key}，${attempt} 次）：${detail}`);
        return 'dead';
      }
      const backoff = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (attempt - 1));
      this._settleAttempt(claim, { state: 'pending', updatedAt: done, nextAttemptAt: done + backoff,
        lastError: detail }, () => this.db.run(
        "UPDATE outbox SET state = 'pending', updated_at = ?, locked_until = NULL, result_json = NULL, " +
        "next_attempt_at = ?, last_error = ? WHERE id = ? AND state='sending'", done, done + backoff, detail, id
      ));
      this.logger(`outbox 投递失败 #${id}（${item.key}，第 ${attempt}/${this.maxAttempts} 次），${Math.round(backoff / 1000)}s 后重试：${detail}`);
      return 'retry';
    } finally {
      this.sending = false;
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }

  _saveLocalUpdate(marker, value) {
    const saved = this.db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', marker, value);
    if (saved.changes !== 1 || this.db.get('SELECT value FROM meta WHERE key=?', marker)?.value !== value) {
      throw new Error('会话更新凭据未写入');
    }
  }

  needsReplyUpdate(batch) {
    return Boolean(this.db.get('SELECT 1 FROM meta WHERE key = ?', 'outbox-reply:' + batch));
  }

  _finishLocalUpdate(target, marker, proof) {
    const remove = () => {
      const deleted = proof === undefined
        ? this.db.run('DELETE FROM meta WHERE key=?', marker)
        : this.db.run('DELETE FROM meta WHERE key=? AND value=?', marker, proof);
      if (deleted.changes !== 1 || this.db.get('SELECT 1 FROM meta WHERE key=?', marker)) {
        throw new Error('会话记录更新未清理');
      }
      return true;
    };
    if (!this.replyCheckpoints) return this.db.transaction(remove);
    if (!this.replyCheckpoints.advance(target, remove, { cleanup: true })) {
      throw new Error('会话记录清理进度未保存');
    }
  }

  finishReplyUpdate(batch, target) {
    this._finishLocalUpdate(target, 'outbox-reply:' + batch);
  }

  // A confirmed foreground send must never enter the transport queue again.
  deferReadUpdate(key, through, proof) {
    this._saveLocalUpdate('outbox-read:' + proof, JSON.stringify({ key, through }));
    this._scheduleReplyUpdate();
  }

  finishHistoryUpdate(batch, proof, target) {
    this._finishLocalUpdate(target, 'outbox-history:' + batch, proof);
  }

  deferHistoryUpdate() {
    this._scheduleReplyUpdate();
  }

  _resumeHistoryUpdates() {
    if (!this.onHistoryUpdate) return;
    for (const row of this.db.all("SELECT key, value FROM meta WHERE key GLOB 'outbox-history:*'")) {
      const batch = row.key.slice('outbox-history:'.length);
      try {
        const parts = this.db.all('SELECT * FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id',
          batch + '#', batch + '$').map(rowToItem);
        // The live handler still owns both the reservation and the transcript.
        if (parts.some(part => this.reserved.has(part.id))) {
          this._scheduleReplyUpdate();
          continue;
        }
        if (parts.length && this.replyCheckpoints?.blocked(parts[0].key)) continue;
        if (this.onHistoryUpdate(batch, row.value, parts) === true) continue;
      } catch { /* Retain the marker. Other conversations can still recover. */ }
      this._scheduleReplyUpdate();
      this.logger('outbox 前台会话记录尚未恢复，稍后重试');
    }
  }

  _resumeReadUpdates() {
    if (!this.onReadUpdate) return;
    for (const row of this.db.all("SELECT key, value FROM meta WHERE key GLOB 'outbox-read:*'")) {
      try {
        const receipt = parseJson(row.value);
        if (typeof receipt?.key === 'string' && this.replyCheckpoints?.blocked(receipt.key)) continue;
        if (this.onReadUpdate(receipt, row.key.slice('outbox-read:'.length)) === true) {
          // Retire only the proof we checked. An ignored delete must keep
          // the local worker scheduled even when the read itself is done.
          const deleted = this.db.run('DELETE FROM meta WHERE key=? AND value=?', row.key, row.value);
          if (deleted.changes === 1) continue;
        }
      } catch { /* Leave the proof intact for the next local attempt. */ }
      this._scheduleReplyUpdate();
      this.logger('outbox 本地已读更新失败，稍后重试');
    }
  }

  _resumeReplyUpdates() {
    // A boot-time placeholder mode must never invalidate a committed receipt.
    // This check is independent of gateway connectivity: the write is local.
    if (!this.canReconcileReply()) {
      this.nextReceiptRecovery = 0;
      return;
    }
    this.nextReceiptRecovery = Infinity;
    try {
      this._resumeHistoryUpdates();
      this._resumeReadUpdates();
      for (const row of this.db.all("SELECT key, value FROM meta WHERE key GLOB 'outbox-reply:*'")) {
        const item = this.get(row.value);
        if (item?.state === 'sent' && !this._receiptConflict(item) && row.key === 'outbox-reply:' + item.payload?.batch) {
          this._terminal({ ...item, background: true }, 'sent');
        }
      }
    } catch (error) {
      this._scheduleReplyUpdate();
      this.logger('outbox 读取待销账回执失败，稍后重试');
    }
  }

  _scheduleReplyUpdate() {
    // A steady stream of later failures must not postpone the oldest retry.
    this.nextReceiptRecovery = Math.min(this.nextReceiptRecovery, this.now() + 60000);
  }

  _terminal(item, state) {
    if (typeof this.onTerminal !== 'function') return;
    try {
      if (state === 'sent' && typeof item.payload?.batch === 'string'
          && item.payload.batch.startsWith('reply:') && !this.canReconcileReply()) {
        this.nextReceiptRecovery = 0;
        return;
      }
      this.onTerminal(item, state);
    } catch (error) {
      if (state === 'sent' && item.payload?.batch) this._scheduleReplyUpdate();
      this.logger(`outbox onTerminal 回调异常：${error?.message ?? error}`);
    }
  }

  /**
   * 入队并立即尝试一次；调用方等待第一次尝试的结果。
   * 返回 { id, duplicate, state, ok, queued }。
   */
  sendNow(options) {
    let entry;
    try {
      entry = this.enqueue(options);
    } catch (error) {
      return Promise.reject(error);
    }
    return this._sendEntry(entry);
  }

  // The command and its reply must survive a crash together. build runs
  // synchronously on this database and never touches the network.
  async sendCommandReply(dedupeKey, build) {
    let committed;
    const entry = this.db.transaction(() => {
      if (this.findByDedupe(dedupeKey)) return { duplicate: true };
      const reply = build(this.db);
      if (reply == null) return null;
      if (!reply.key || !reply.kind || !reply.payload) throw new Error('指令回复不完整');
      committed = reply.committed;
      const row = this.enqueue({ key: reply.key, kind: reply.kind, payload: reply.payload, dedupeKey });
      if (row.duplicate) throw new Error('指令回复记录冲突');
      return row;
    });
    if (entry && !entry.duplicate) {
      committed?.();
      await this._sendEntry(entry);
    }
    return !!entry;
  }

  _sendEntry(entry) {
    const run = this.chain.then(async () => {
      // The entry was already committed. A read/claim outage cannot turn it
      // into a rejection: the worker may still pick it up after recovery.
      const receipt = {};
      let state;
      try {
        const outcome = !entry.duplicate && this.isReady() ? await this._attempt(entry.id, false, receipt) : null;
        // Never require a second read to acknowledge a completed transport.
        if (outcome === 'sent' || outcome === 'uncertain') state = outcome;
        else {
          const current = this.get(entry.id);
          state = current && this._receiptConflict(current) ? 'uncertain' : current?.state;
        }
      } catch {
        this.logger('outbox #' + entry.id + ' 已入队，当前无法核实投递结果，请勿重复发送');
      }
      // Only the caller's view is uncertain. Do not rewrite the durable row,
      // cancel its pending retry or release the original send reservation.
      state ??= 'uncertain';
      return { ...entry, ...receipt, state, ok: state === 'sent', queued: state === 'pending' };
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /** 启动恢复：sending 且锁过期的行标 uncertain（可能已送达，绝不自动重发）。 */
  recover() {
    const at = this.now();
    // On an interrupted recovery, try again before the next drain. A missing
    // deadline must not leave a row stranded or eligible for auto-replay.
    this.nextRecovery = -Infinity;
    const uncertain = this.db.transaction(() => {
      const expired = this.db.all("SELECT * FROM outbox WHERE state='sending' " +
        "AND (locked_until IS NULL OR locked_until < ?)", at).map(rowToItem);
      const expected = [];
      for (const row of expired) {
        const owned = uuid(row.result?.pendingAttempt) && Object.keys(row.result).length === 1;
        const lastError = row.lastError ?? '进程在发送过程中退出，需人工确认是否已送达';
        const changed = this.db.run(
          "UPDATE outbox SET state = 'uncertain', updated_at=?, locked_until=NULL, last_error=?, " +
          "result_json=CASE WHEN ? THEN NULL ELSE result_json END WHERE id=? AND state='sending'",
          at, lastError, owned ? 1 : 0, row.id);
        if (changed.changes !== 1) throw new Error('发送中记录未能转入人工核对');
        expected.push({ ...row, state: 'uncertain', updatedAt: at, lockedUntil: null,
          lastError, result: owned ? null : row.result });
      }
      for (const row of expected) verifyOutboxRow(this.db, row);
      return expected.length;
    });
    const pending = this.db.get(
      'SELECT COUNT(*) AS n FROM outbox WHERE state = \'pending\' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)',
      at
    )?.n ?? 0;
    if (uncertain) this.logger(`⚠️ outbox 有 ${uncertain} 条发送中记录因进程退出而无法确认，已标为 uncertain（不会自动重发）`);
    if (pending) this.logger(`outbox 启动重放：${pending} 条待发送`);
    this.nextRecovery = this.db.get("SELECT MIN(locked_until) AS deadline FROM outbox WHERE state = 'sending'")?.deadline ?? Infinity;
    this._resumeReplyUpdates();
    return { uncertain, pending: Number(pending) };
  }

  /** 处理一条到期行（后台 worker 用）。 */
  async drainOnce() {
    if (this.nextReceiptRecovery <= this.now()) this._resumeReplyUpdates();
    // Serialize lease recovery with delivery. Never reclaim a send still owned by this worker.
    if (this.now() > this.nextRecovery) {
      const recovery = this.chain.then(() => this.recover());
      this.chain = recovery.catch(() => {});
      await recovery;
    }
    const at = this.now();
    if (!this.isReady()) {
      // 记录 not-ready 跳过：面板能看到「为什么没发」，而不是只看到积压变老。
      this.notReadySkips = (this.notReadySkips || 0) + 1;
      this.lastNotReadyAt = at;
      return Promise.resolve('not-ready');
    }
    // Skip blocked siblings without starving later, unrelated messages.
    let row, cursor = 0;
    while (!row) {
      const page = this.db.all(
        "SELECT * FROM outbox WHERE state='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) AND id > ? ORDER BY id LIMIT 32",
        at, cursor);
      for (const candidate of page) {
        if (this.reserved.has(candidate.id) || !this.acceptsKey(candidate.key)) continue;
        const previous = this._previousState(rowToItem(candidate));
        if (['pending', 'sending', 'uncertain'].includes(previous)) continue;
        row = candidate;
        break;
      }
      if (!row && page.length < 32) return 'idle';
      cursor = page.at(-1).id;
    }
    const run = this.chain.then(() => this._attempt(Number(row.id), true));
    this.chain = run.catch(() => {});
    return run;
  }

  async drain(maxItems = 20) {
    let done = 0;
    for (let i = 0; i < maxItems; i += 1) {
      const outcome = await this.drainOnce();
      if (outcome === 'idle' || outcome === 'not-ready' || outcome === 'skipped') break;
      done += 1;
    }
    return done;
  }

  start({ tickMs = 10000 } = {}) {
    if (!this.stopped) return;
    this.recover();
    this.stopped = false;
    const tick = () => { void this.drain().catch((error) => this.logger(`outbox worker 异常：${error?.message ?? error}`)); };
    tick();
    this.timer = setInterval(tick, Math.max(1000, Number(tickMs) || 10000));
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // Snapshot review, live counters and expiry must agree. Only aggregated
  // counts leave the ledger. Keep both sides of any conflicting batch.
  static directEvidence(db, cutoff = null, retained = new Set()) {
    const stats = { unconfirmedDirectReplies: 0, unconfirmedLifeNotices: 0 };
    const removable = [];
    const rows = db.all("SELECT key,value FROM meta WHERE key GLOB 'reply-direct:*' OR key GLOB 'life-direct:*'");
    if (!rows.length) return { stats, removable };
    const occupied = new Set();
    const markers = new Set(rows.map(row => row.key));
    const batches = db.all("SELECT DISTINCT CASE WHEN instr(dedupe_key,'#') > 0 " +
      "THEN substr(dedupe_key,1,instr(dedupe_key,'#')-1) ELSE dedupe_key END AS batch FROM outbox " +
      "WHERE dedupe_key GLOB 'reply:*' OR dedupe_key GLOB 'dailyReport-send:*' OR dedupe_key GLOB 'life-notice:*'");
    for (const { batch } of batches) {
      const key = batch.startsWith('life-notice:') ? 'life-direct:' + batch : DirectReplyLog.marker(batch);
      if (markers.has(key)) {
        occupied.add(key);
        retained.add(batch);
      }
    }
    for (const { key, value } of rows) {
      const life = key.startsWith('life-direct:');
      const row = directReceipt(key, value);
      if (!row || occupied.has(key) || (life ? !row.sent : !['sent', 'failed'].includes(row.state))) {
        if (life) stats.unconfirmedLifeNotices++;
        else stats.unconfirmedDirectReplies++;
      } else if (cutoff != null && row.at < cutoff && !(life && retained.has(key.slice('life-direct:'.length)))) {
        removable.push(key);
      }
    }
    return { stats, removable };
  }

  static conflictingReceipts(db) {
    // Filter ordinary receipts in SQLite. Avoid loading message bodies or
    // returning any message ids to the console or recovery report.
    const rows = db.all("SELECT id,state,dedupe_key,locked_until,sent_at,result_json FROM outbox WHERE " +
      "(state='sent' AND (locked_until IS NOT NULL OR (result_json IS NOT NULL AND " +
        "CASE WHEN json_valid(result_json) THEN json_type(result_json,'$.pendingAttempt') IS NOT NULL ELSE 1 END))) " +
      "OR (state IN ('pending','dead','failed','uncertain','sending') AND " +
        "(locked_until IS NOT NULL OR sent_at IS NOT NULL OR result_json IS NOT NULL))");
    return rows.filter(row => conflictingReceipt(row)).map(row => ({ id: row.id, key: row.dedupe_key }));
  }

  static localUpdateStats(db) {
    if (!db) return {};
    return {
      ...Outbox.directEvidence(db).stats,
      conflictingReceipts: Outbox.conflictingReceipts(db).length,
      unconfirmedDirectReminders: Number(db.get(`SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reminder-direct:*' AND NOT (${settledDirectReminderSql})`).n),
      pendingHistoryUpdates: Number(db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'outbox-history:*'").n),
      pendingReadUpdates: Number(db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'outbox-read:*' OR key GLOB 'outbox-reply:*'").n)
    };
  }

  stats() {
    const rows = this.db.all('SELECT state, COUNT(*) AS n FROM outbox GROUP BY state');
    const byState = Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
    const oldest = this.db.get('SELECT MIN(created_at) AS t FROM outbox WHERE state = \'pending\'');
    return {
      byState,
      ...Outbox.localUpdateStats(this.db),
      pending: byState.pending ?? 0,
      uncertain: byState.uncertain ?? 0,
      dead: byState.dead ?? 0,
      oldestPendingAgeMs: oldest?.t ? Math.max(0, this.now() - Number(oldest.t)) : 0,
      notReadySkips: this.notReadySkips || 0,
      lastNotReadyAt: this.lastNotReadyAt || 0
    };
  }

  list({ state = '', limit = 50, review = false, before = Number.MAX_SAFE_INTEGER } = {}) {
    const capped = Math.min(500, Math.max(1, Number(limit) || 50));
    const rows = review
      ? this.db.all("SELECT * FROM outbox WHERE state IN ('dead','failed','uncertain') AND id < ? ORDER BY id DESC LIMIT ?", before, capped)
      : state
      ? this.db.all('SELECT * FROM outbox WHERE state = ? ORDER BY id DESC LIMIT ?', state, capped)
      : this.db.all('SELECT * FROM outbox ORDER BY id DESC LIMIT ?', capped);
    return rows.map((row) => ({ ...rowToItem(row), maxAttempts: this.maxAttempts }));
  }

  // The operator decision may release or stop dependent segments. Bind the
  // displayed revision to the entire batch, including already settled parts.
  reviewParts(item) {
    const batch = item.payload?.batch;
    if (typeof batch !== 'string' || !batch || !item.dedupeKey?.startsWith(batch + '#')) return [];
    return this.db.all('SELECT * FROM outbox WHERE dedupe_key>=? AND dedupe_key<? ORDER BY id',
      batch + '#', batch + '$').map(rowToItem);
  }

  _reviewTail(item, discard) {
    const { batch, digest, partCount } = item.payload ?? {};
    const match = /^(.*)#(\d+)$/.exec(item.dedupeKey || '');
    if (!batch || match?.[1] !== batch || !digest || !Number.isSafeInteger(partCount)) return [];
    const tail = [];
    for (let i = Number(match[2]) + 1; i < partCount; i++) {
      const part = this.findByDedupe(batch + '#' + i);
      if (!part || part.key !== item.key || part.kind !== item.kind || part.payload?.digest !== digest
          || part.payload.batch !== batch || part.payload.partCount !== partCount || part.attempts !== 0
          || !((discard && part.state === 'pending') || (part.state === 'dead' && part.lastError === '前一段未送达'))) break;
      tail.push(part);
    }
    return tail;
  }

  _receiptConflict(item) {
    return item.receiptConflict || (item.payload?.partCount > 1
      && this.reviewParts(item).some(row => row.receiptConflict));
  }

  retryBlock(item) {
    if (item?.state === 'uncertain' && isBudgetedNotification(item)) {
      return '主动通知回执不明，已预留名额。请核对原消息，避免重复打扰';
    }
    if (this._receiptConflict(item)) {
      return '发件箱状态与投递凭据冲突，请核对聊天记录和备份';
    }
    const conflict = this.replyBlock(item);
    if (conflict) return conflict;
    if ((item.kind === 'notice' || item.payload?.lifeNotice || item.dedupeKey?.startsWith('life-notice:'))
        && !this.validLifeNotice(item)) return '生活通知分段不完整或内容不一致，请先核对';
    return '';
  }

  /** 人工重试 uncertain/dead 行。这是唯一会把 uncertain 重新发出的入口。 */
  retry(id, allow = null) {
    return this.db.transaction(() => {
      const item = this.get(id);
      if (!item || !['uncertain', 'dead', 'failed'].includes(item.state) || (allow && !allow(item))
          || this.retryBlock(item) || this._previousState(item) !== 'sent' || !this._shareAllowed(item)) return false;
      const at = this.now();
      const selected = [item, ...this._reviewTail(item, false)];
      for (const part of selected) {
        const changed = this.db.run(
          "UPDATE outbox SET state='pending', attempts=0, next_attempt_at=?, updated_at=?, last_error=NULL, locked_until=NULL WHERE id=? AND state=?",
          at, at, part.id, part.state);
        if (changed.changes !== 1) throw new Error('投递重试未能登记');
      }
      for (const part of selected) verifyOutboxRow(this.db, { ...part, state: 'pending',
        attempts: 0, nextAttemptAt: at, updatedAt: at, lastError: null, lockedUntil: null });
      return true;
    });
  }

  static replyTarget(item) {
    if (typeof item?.key !== 'string' || item.kind !== 'text') return null;
    const prefix = 'reply:' + item.key + ':';
    return item.dedupeKey?.startsWith(prefix) || String(item.payload?.batch ?? '').startsWith(prefix) ? item.key : null;
  }

  discard(id, note = '人工丢弃', allow = null) {
    // Use the first read only to select the checkpoint. Validate the target,
    // full operator revision and state inside the same writer transaction.
    const target = this.replyCheckpoints && Outbox.replyTarget(this.get(id));
    const expected = [];
    const verifyClaim = () => {
      for (const part of expected) verifyOutboxRow(this.db, part);
    };
    const cancel = () => {
      const item = this.get(id);
      if (!item || !['pending', 'dead', 'failed', 'uncertain'].includes(item.state)
          || (this.replyCheckpoints && Outbox.replyTarget(item) !== target) || (allow && !allow(item))) return false;
      // Closing an unresolved notification must not move its reservation
      // into the operator's day, or free it for another send today.
      const at = item.state === 'uncertain' && isBudgetedNotification(item) ? item.updatedAt : this.now();
      const message = (item.state === 'uncertain' ? '原投递结果未知，' : '') + String(note).slice(0, 180);
      for (const part of [item, ...this._reviewTail(item, true)]) {
        const lastError = part.id === item.id ? message : '前一段已人工丢弃';
        const changed = this.db.run(
          "UPDATE outbox SET state='cancelled', next_attempt_at=NULL, updated_at=?, last_error=?, locked_until=NULL WHERE id=? AND state=?",
          at, lastError, part.id, part.state);
        if (changed.changes !== 1) throw new Error('投递停止未能登记');
        expected.push({ ...part, state: 'cancelled', nextAttemptAt: null, updatedAt: at, lastError, lockedUntil: null, receiptConflict: undefined });
      }
      return true;
    };
    // A conflict must not prevent a stop decision or bless a stale pair.
    if (!target || this.replyCheckpoints.blocked(target)) return this.db.transaction(() => {
      if (!cancel()) return false;
      verifyClaim();
      return true;
    });
    return this.replyCheckpoints.advance(target, cancel, { verifyClaim });
  }
}
