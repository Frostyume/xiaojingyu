// 入站事件日志（inbox）。
//
// 作用有两个：
//   1. 去重：SnowLuma/OneBot 在重连、补发时可能把同一条消息投递两次；
//      dedupe_key = 会话 + message_id，唯一约束保证只处理一次。
//   2. 恢复：消息已落盘但处理未完成时（进程崩溃/DSH 重启），启动后可以按时间窗重放。
//
// 注意：重放只处理「未标记 processed」且足够新的消息（默认 2 分钟）。更旧的消息
// 只保留为审计记录，不自动回复 —— 隔了很久再突然回复旧消息比丢一条更糟。

import crypto from 'node:crypto';

function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

// Older databases can contain integers above the JS safe range. Reading one
// as Number would abort the whole page before replay could inspect its payload.
const eventColumns = 'id,direction,key,kind,message_id,CAST(seq AS TEXT) AS seq,payload_json,dedupe_key,created_at,processed_at,error';
function rowToEvent(row) {
  if (!row) return null;
  const payload = parseJson(row.payload_json, {});
  return {
    id: Number(row.id),
    direction: row.direction,
    key: row.key,
    kind: row.kind,
    messageId: row.message_id,
    seq: row.seq !== null && Number.isSafeInteger(Number(row.seq)) ? Number(row.seq) : inboundMessageRefs(payload).gatewaySeq,
    payload,
    dedupeKey: row.dedupe_key,
    createdAt: Number(row.created_at),
    processedAt: row.processed_at === null ? null : Number(row.processed_at),
    error: row.error
  };
}

// The gateway can send a zero/empty placeholder next to an alternate ID.
// Keep IDs as strings (including negative IDs and values above 2^53).
// A sequence is a lookup fallback, never a QQ quote target.
export function inboundMessageRefs(event = {}) {
  const valid = raw => {
    if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return null;
    const text = String(raw ?? '').trim();
    return text && text !== '0' ? text : null;
  };
  const messageId = valid(event?.message_id) ?? valid(event?.msg_id);
  const gatewaySeq = valid(event?.message_seq);
  return { messageId, gatewaySeq, lookup: messageId ?? gatewaySeq };
}

export function inboundDedupeKey(kind, id, event = {}) {
  const { messageId, gatewaySeq } = inboundMessageRefs(event);
  if (messageId) return `${kind}:${id}:msg:${messageId}`;
  if (gatewaySeq) return sequenceKey(kind + ':' + id, gatewaySeq, event);
  const stamp = String(event?.time ?? event?.timestamp ?? '');
  const sender = String(event?.user_id ?? event?.sender?.user_id ?? '');
  // String(segment) collapses every structured segment to "[object Object]".
  // Preserve segment order but normalize object key order across reconnects.
  const body = event?.raw_message || event?.message || '';
  const fingerprint = JSON.stringify([sender, stamp, body], (_name, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return kind + ':' + id + ':h:' + crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 32);
}

const senderOf = event => String(event?.user_id ?? event?.sender?.user_id ?? '').trim();
const sequenceKey = (key, seq, event) => key + ':seq:' + seq + ':' + senderOf(event);
const safeSeq = value => value != null && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const duplicate = row => ({ id: Number(row.id), duplicate: true, processed: row.processed_at != null });

// A memory question never gets an events row. Keep its opaque receipt and
// ordinary inbox writes in the same SQLite serialization domain instead.
const markerHash = value => crypto.createHash('sha256').update(value).digest('hex');
const questionMarker = (key, id) => 'memory-question:' + markerHash(key + '/' + id);
const sequenceMarker = (key, seq, event) => 'memory-seq:' + markerHash(sequenceKey(key, seq, event));

export function claimMemoryQuestion(db, key, event, messageId, at) {
  const { gatewaySeq } = inboundMessageRefs(event);
  const primary = key + ':msg:' + messageId;
  const fallback = gatewaySeq ? sequenceKey(key, gatewaySeq, event) : primary;
  return db.transaction(() => {
    // Never supersede an ordinary message, including one awaiting recovery.
    if (db.get("SELECT 1 FROM events WHERE direction='in' AND key=? AND dedupe_key IN (?,?) LIMIT 1",
      key, primary, fallback)) return false;
    // Legacy sequence-only rows also used :msg:. Do not confuse another
    // genuine message with a sequence that merely has the same number.
    if (gatewaySeq && db.get("SELECT 1 FROM events WHERE direction='in' AND key=? AND dedupe_key=? " +
      "AND (message_id IS NULL OR message_id IN ('','0')) LIMIT 1", key, key + ':msg:' + gatewaySeq)) return false;
    db.run("DELETE FROM meta WHERE (key GLOB 'memory-question:*' OR key GLOB 'memory-seq:*') AND CAST(value AS INTEGER) <= ?", at);
    const id = questionMarker(key, messageId), until = String(at + 15 * 60000);
    if (db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING', id, until).changes !== 1) return false;
    if (gatewaySeq) {
      const alias = sequenceMarker(key, gatewaySeq, event);
      db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', alias, until);
      if (db.get('SELECT value FROM meta WHERE key=?', alias)?.value !== until) throw Error('入站序号未保存');
    }
    if (db.get('SELECT value FROM meta WHERE key=?', id)?.value !== until) throw Error('入站编号未保存');
    return true;
  });
}

export class Inbox {
  constructor({ db, now = () => Date.now(), logger = () => {} } = {}) {
    if (!db) throw new Error('Inbox 需要 db');
    this.db = db;
    this.now = now;
    this.logger = logger;
    this.active = new Set();
  }

  /** 落盘一条入站事件。重复返回 { duplicate: true, id: 已有行 }。 */
  record({ key, kind = '', messageId = '', seq = null, payload = {}, dedupeKey = null, createdAt = null }) {
    const args = { key, kind, messageId, seq, payload, dedupeKey, createdAt };
    const refs = inboundMessageRefs(payload);
    const gateway = dedupeKey && (refs.messageId || refs.gatewaySeq)
      && dedupeKey === (refs.messageId ? key + ':msg:' + refs.messageId : sequenceKey(key, refs.gatewaySeq, payload));
    // Resolve aliases, write and verify even a fallback hash in one transaction.
    const commit = () => gateway ? this.recordGateway(args, refs) : this.insert(args);
    return this.db.raw?.isTransaction ? commit() : this.db.transaction(commit);
  }

  recordGateway(args, { messageId, gatewaySeq }) {
    const { key, payload, dedupeKey } = args;
    if (key.startsWith('private:')) {
      // Only fall back to the sequence if this delivery lost its real QQ id.
      const marker = messageId ? questionMarker(key, messageId) : sequenceMarker(key, gatewaySeq, payload);
      if (Number(this.db.get('SELECT value FROM meta WHERE key=?', marker)?.value) > this.now()) {
        return { blocked: true, duplicate: true, processed: true };
      }
    }
    const byKey = name => this.db.get("SELECT id,message_id,processed_at,payload_json FROM events WHERE direction='in' AND key=? AND dedupe_key=?", key, name);
    const rekey = (row, name, id) => {
      const result = this.db.run('UPDATE events SET dedupe_key=?,message_id=? WHERE id=?', name, id, row.id);
      if (result.changes !== 1) throw Error('入站事件关联未保存');
    };
    // Legacy versions put sequence-only receipts in the QQ id namespace.
    // Move only a proven sequence-only row, never a genuine QQ id.
    const lookup = id => {
      const row = byKey(key + ':msg:' + id);
      if (!row || (row.message_id && row.message_id !== '0')) return row;
      const original = parseJson(row.payload_json);
      const refs = inboundMessageRefs(original);
      if (!refs.messageId && refs.gatewaySeq === id) {
        rekey(row, sequenceKey(key, id, original), '');
        return null;
      }
      return row;
    };
    if (messageId) {
      const known = lookup(messageId);
      if (known) {
        const original = parseJson(known.payload_json);
        if (safeSeq(gatewaySeq) !== null && !inboundMessageRefs(original).gatewaySeq && senderOf(original) === senderOf(payload)) {
          this.db.run('UPDATE events SET seq=? WHERE id=? AND seq IS NULL', safeSeq(gatewaySeq), known.id);
        }
        return duplicate(known);
      }
    }
    if (gatewaySeq) {
      if (gatewaySeq !== messageId) lookup(gatewaySeq);
      const prior = byKey(sequenceKey(key, gatewaySeq, payload));
      if (prior) {
        if (messageId) rekey(prior, dedupeKey, messageId);
        return duplicate(prior);
      }
      if (!messageId) {
        // A reconnect can drop the QQ id. Only this path needs a reverse
        // lookup. The optional index contains no payloads and is rebuildable.
        if (!this.sequenceIndex) {
          this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_gateway_seq ON events(key,seq) WHERE direction='in'");
          this.sequenceIndex = true;
        }
        const n = safeSeq(gatewaySeq);
        // Legacy unsafe sequences were rounded in the integer column. Filter
        // in SQL first so we don't load every unrelated payload with a NULL seq.
        const where = n !== null ? 'seq=?' : "(seq IS NULL OR seq=?) AND instr(payload_json, '\"message_seq\"')>0";
        const rows = this.db.all("SELECT id,processed_at,payload_json FROM events WHERE direction='in' AND key=? AND " +
          where + " AND message_id<>'' ORDER BY id DESC", key, n ?? (Number(gatewaySeq) || null));
        for (const row of rows) {
          const old = parseJson(row.payload_json);
          const refs = inboundMessageRefs(old);
          if (old && senderOf(old) === senderOf(payload) && (refs.gatewaySeq ?? (n === null ? null : String(n))) === gatewaySeq) return duplicate(row);
        }
      }
    }
    return this.insert({ ...args, messageId: messageId ?? '', seq: gatewaySeq });
  }

  insert({ key, kind, messageId, seq, payload, dedupeKey, createdAt }) {
    const at = Number(createdAt) || this.now();
    try {
      const values = [String(key), String(kind ?? ''), messageId === null ? null : String(messageId),
        safeSeq(seq), JSON.stringify(payload ?? {}), dedupeKey, at];
      const result = this.db.run(
        `INSERT INTO events(direction, key, kind, message_id, seq, payload_json, dedupe_key, created_at)
         VALUES ('in', ?, ?, ?, ?, ?, ?, ?)`, ...values
      );
      // lastInsertRowid can still point to a different event after an ignored insert.
      // Verify the stored row before exposing its id or retiring a buffered copy.
      if (result.changes !== 1 || !this.db.get(
        `SELECT 1 FROM events WHERE id=? AND direction='in' AND key=? AND kind=? AND message_id IS ?
         AND seq IS ? AND payload_json=? AND dedupe_key IS ? AND created_at=? AND processed_at IS NULL AND error IS NULL`,
        result.lastInsertRowid, ...values
      )) throw Error('入站事件写入未确认');
      return { id: Number(result.lastInsertRowid), duplicate: false, createdAt: at };
    } catch (error) {
      if (/UNIQUE/i.test(String(error?.message ?? ''))) {
        const existing = dedupeKey
          ? this.db.get("SELECT id, processed_at FROM events WHERE direction='in' AND key=? AND dedupe_key=?", String(key), dedupeKey)
          : null;
        if (!existing) throw error;
        return duplicate(existing);
      }
      throw error;
    }
  }

  // processed_at is a terminal disposition, not proof that QQ received a reply.
  // Keep each outcome distinct without persisting exceptions or private message text.
  markProcessed(id, { error = null } = {}) {
    if (!id) return false;
    const changed = this.db.run(
      "UPDATE events SET processed_at = ?, error = ? WHERE direction = 'in' AND id = ? AND processed_at IS NULL",
      this.now(), error ? String(error).slice(0, 500) : null, Number(id)
    ).changes > 0;
    if (error && changed) this.outcomes = null;
    return changed;
  }

  get(id) {
    return rowToEvent(this.db.get(`SELECT ${eventColumns} FROM events WHERE direction = 'in' AND id = ?`, Number(id)));
  }

  // Use durable arrival order, including live handlers and other replay pages.
  // The existing index narrows this lookup to unfinished inbound events.
  earlierPending(key, id) {
    return this.db.get(
      "SELECT MIN(id) AS id FROM events WHERE direction='in' AND processed_at IS NULL AND key=? AND id<?",
      key, Number(id)
    )?.id ?? null;
  }

  beginDispatch(id) {
    const claim = () => {
      const result = this.db.run(
        "UPDATE events SET error='inbox:dispatching' WHERE id=? AND direction='in' AND processed_at IS NULL " +
        "AND (error IS NULL OR error='inbox:retry' OR error GLOB 'inbox:unread:*' OR error GLOB 'inbox:prompt:*')", Number(id)
      );
      if (result.changes !== 1) return false;
      // A missing dispatch marker would allow a second submission on recovery.
      // Roll back before returning to the live handler so the input stays retryable.
      if (!this.db.get("SELECT 1 FROM events WHERE id=? AND direction='in' AND processed_at IS NULL " +
          "AND error='inbox:dispatching'", Number(id))) throw Error('入站提交标记写入未确认');
      return true;
    };
    return this.db.raw?.isTransaction ? claim() : this.db.transaction(claim);
  }

  parkPrompt(id, guard) {
    return this.db.run(
      "UPDATE events SET error=? WHERE id=? AND direction='in' AND processed_at IS NULL AND error='inbox:dispatching'",
      'inbox:prompt:' + guard, Number(id)
    ).changes === 1;
  }

  // Called inside the reset transaction, before cancelPending. Retain only
  // the identity needed by recordGateway, never copy the buffered body here.
  recordForReset(entry) {
    const { messageId, gatewaySeq } = inboundMessageRefs(entry.payload);
    const payload = {};
    if (messageId) payload.message_id = messageId;
    if (gatewaySeq) payload.message_seq = gatewaySeq;
    if (messageId || gatewaySeq) payload.user_id = senderOf(entry.payload);
    return this.record({ ...entry, payload });
  }

  cancelPending(key = null) {
    const scope = "direction='in' AND processed_at IS NULL AND (error IS NULL OR error <> 'inbox:dispatching')"
      + (key == null ? '' : ' AND key=?');
    const args = key == null ? [] : [key];
    const ids = this.db.all('SELECT id FROM events WHERE ' + scope, ...args).map(row => row.id);
    if (!ids.length) return 0;
    const at = this.now();
    const result = this.db.run("UPDATE events SET error='inbox:cancelled', processed_at=? WHERE " + scope, at, ...args);
    // A missing terminal receipt would let a reconnect submit old input again.
    if (result.changes !== ids.length || this.db.get(
      "SELECT COUNT(*) n FROM events WHERE id IN (SELECT value FROM json_each(?)) " +
      "AND direction='in' AND error='inbox:cancelled' AND processed_at=?", JSON.stringify(ids), at
    ).n !== ids.length) throw Error('入站重置回执未确认');
    return result.changes;
  }

  defer(id, unreadGuard = null) {
    return this.db.run(
      "UPDATE events SET error=? WHERE id=? AND direction='in' AND processed_at IS NULL " +
      "AND (? OR error IS NULL OR error <> 'inbox:dispatching')",
      unreadGuard ? 'inbox:unread:' + unreadGuard : 'inbox:retry', Number(id), unreadGuard ? 1 : 0
    ).changes === 1;
  }

  isExpired(createdAt, maxAgeMs, at = this.now()) {
    return createdAt < at - Math.max(1000, Number(maxAgeMs) || 2 * 60 * 1000);
  }

  isProcessed(id) {
    return this.db.get('SELECT processed_at FROM events WHERE id = ?', id)?.processed_at != null;
  }

  // Freeze the replay horizon so live traffic and slow handlers cannot change eligibility.
  *replayPages({ maxAgeMs, limit = 20 } = {}) {
    const at = this.now();
    const lastId = this.db.get("SELECT MAX(id) AS id FROM events WHERE direction = 'in'")?.id ?? 0;
    let after = 0;
    while (after < lastId) {
      const rows = this.pending({ maxAgeMs, limit, at, after, lastId });
      if (!rows.length) break;
      after = rows.at(-1).id;
      yield rows;
    }
  }

  /** 未处理且在 maxAgeMs 内的入站事件（旧的先标 expired，避免每次启动都扫）。 */
  pending({ maxAgeMs = 2 * 60 * 1000, limit = 20, at = this.now(), after = 0, lastId = Number.MAX_SAFE_INTEGER } = {}) {
    const cutoff = at - Math.max(1000, Number(maxAgeMs) || 2 * 60 * 1000);
    const expired = after ? 0 : this.markExpired(cutoff);
    const rows = this.db.all(
      `SELECT ${eventColumns} FROM events WHERE direction = 'in' AND processed_at IS NULL AND created_at >= ? AND id > ? AND id <= ?
       ORDER BY id LIMIT ?`,
      cutoff, after, lastId, Math.min(100, Math.max(1, Number(limit) || 20))
    );
    if (expired) this.logger(`inbox：${expired} 条过旧消息未处理（不重放）`);
    return rows.map(rowToEvent);
  }

  markExpired(cutoff = this.now()) {
    // Never expire a live handler while a startup scan overlaps it.
    const expired = this.db.run(
      "UPDATE events SET processed_at=?, error=CASE WHEN error='inbox:dispatching' THEN 'inbox:uncertain' " +
      "ELSE 'inbox:expired' END WHERE direction='in' AND processed_at IS NULL AND created_at < ? " +
      "AND id NOT IN (SELECT value FROM json_each(?))",
      this.now(), cutoff, JSON.stringify([...this.active])
    ).changes;
    if (expired) this.outcomes = null;
    return expired;
  }

  stats() {
    const at = this.now();
    // The queue has an index. Avoid scanning historical outcomes on every console poll.
    if (!this.outcomes || this.outcomes.until <= at) {
      const rows = this.db.all(
        "SELECT error, COUNT(*) AS n FROM events WHERE direction='in' AND processed_at IS NOT NULL " +
        "AND error IN ('inbox:expired','inbox:uncertain','inbox:rejected') GROUP BY error");
      const byError = Object.fromEntries(rows.map(r => [r.error, Number(r.n)]));
      this.outcomes = { until: at + 60000, expired: byError['inbox:expired'] ?? 0, uncertain: byError['inbox:uncertain'] ?? 0,
        rejected: byError['inbox:rejected'] ?? 0 };
    }
    const unprocessed = Number(this.db.get(
      "SELECT COUNT(*) AS n FROM events WHERE direction='in' AND processed_at IS NULL"
    )?.n ?? 0);
    const total = Number(this.db.get('SELECT COUNT(*) AS n FROM events')?.n ?? 0);
    return { unprocessed, total, expired: this.outcomes.expired, uncertain: this.outcomes.uncertain, rejected: this.outcomes.rejected };
  }

  recent({ key = '', limit = 50 } = {}) {
    const capped = Math.min(500, Math.max(1, Number(limit) || 50));
    const rows = key
      ? this.db.all(`SELECT ${eventColumns} FROM events WHERE key = ? ORDER BY id DESC LIMIT ?`, key, capped)
      : this.db.all(`SELECT ${eventColumns} FROM events ORDER BY id DESC LIMIT ?`, capped);
    return rows.map(rowToEvent);
  }
}
