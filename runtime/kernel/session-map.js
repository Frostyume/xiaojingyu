// QQ 会话 ↔ DSH sessionId 的持久化备份。
//
// `state/sessions.json` 仍是主读路径（人可读、可手工修）；SQLite 只是**影子副本**：
//   · 每次 saveState() 同步写入；
//   · 主文件不可用时用镜像恢复。主文件可用时只合并同一版本，避免旧镜像复活已退役的会话。
//   · 镜像写入失败时保留主文件，涉及后台静默保护的新请求暂停提交。
//
// 这不是确定性 UUID 映射（DSH 的 sessionId 由 DSH 创建），但能把「状态文件丢了
// ⇒ 每个会话都开新上下文」降级成「只有最后几条没来得及落盘的映射丢失」。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function rowToEntry(row) {
  if (!row) return null;
  return {
    key: row.key,
    sessionId: row.session_id,
    policy: (() => { try { return row.policy_json ? JSON.parse(row.policy_json) : null; } catch { return null; } })(),
    updatedAt: Number(row.updated_at)
  };
}

export class SessionMapStore {
  constructor({ db, now = () => Date.now(), logger = () => {} } = {}) {
    if (!db) throw new Error('SessionMapStore 需要 db');
    this.db = db;
    this.now = now;
    this.logger = logger;
  }

  readPrivateTurns() {
    const row = this.db.get('SELECT value FROM meta WHERE key = ?', guardsKey);
    if (!row) return {};
    try { return checkGuards(JSON.parse(row.value)); }
    catch { throw invalidPrivateTurns(); }
  }

  saveAll(sessions = {}, policies = {}, revision = null, guards = {}) {
    return this.db.transaction(() => {
      const written = this._replace(sessions, policies);
      writeGuards(this.db, checkGuards(guards, sessions));
      if (revision) {
        this.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('session-map-revision', ?)", revision);
      } else {
        this.db.run("DELETE FROM meta WHERE key = 'session-map-revision'");
      }
      return written;
    });
  }

  canRestore(revision) {
    const stored = this.db.get("SELECT value FROM meta WHERE key = 'session-map-revision'");
    return (revision ?? null) === (stored?.value ?? null);
  }

  _replace(sessions, policies) {
    const at = this.now();
    let written = 0;
    for (const [key, sessionId] of Object.entries(sessions ?? {})) {
      if (!key || !sessionId) continue;
      const policy = policies?.[key] ?? null;
      this.db.run(
        `INSERT INTO session_map(key, session_id, policy_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET session_id = excluded.session_id,
           policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
        key, String(sessionId), policy ? JSON.stringify(policy) : null, at
      );
      written += 1;
    }
    // 清掉已经不在 sessions.json 里的 key（例如会话被重置/退役）。
    const keys = Object.keys(sessions ?? {});
    if (keys.length) {
      const placeholders = keys.map(() => '?').join(',');
      this.db.run(`DELETE FROM session_map WHERE key NOT IN (${placeholders})`, ...keys);
    } else {
      this.db.run('DELETE FROM session_map');
    }
    return written;
  }

  loadAll() {
    return this.db.all('SELECT * FROM session_map ORDER BY updated_at DESC').map(rowToEntry);
  }

  get(key) {
    return rowToEntry(this.db.get('SELECT * FROM session_map WHERE key = ?', String(key)));
  }

  remove(key) {
    return this.db.run('DELETE FROM session_map WHERE key = ?', String(key)).changes > 0;
  }

  stats() {
    return { keys: Number(this.db.get('SELECT COUNT(*) AS n FROM session_map')?.n ?? 0) };
  }
}

const resetKey = 'pending-chat-reset';
const checkpointKey = 'chat-reset-checkpoint';
const isGeneration = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const sameEpochs = (a, b) => isRecord(a) && Object.keys(a).length === Object.keys(b).length
  && Object.entries(b).every(([key, value]) => a[key] === value);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isChatKey = key => typeof key === 'string' && /^(group|private):\d+$/.test(key);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// A queued DSH prompt has no turn number yet. Persist only enough to keep
// private output off QQ across a crash: turn fingerprints, and one bit per
// waiting request up to the last private one. No prompt, reply or credential.
const guardsKey = 'private-turns-v1';
const fingerprint = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const promptTurnId = (sid, turn) => digest(JSON.stringify([sid, String(turn)]));

function invalidPrivateTurns() {
  return Object.assign(new Error('后台静默保护记录无效，请核对同一恢复点的会话文件和数据库'), { code: 'PRIVATE_TURNS_INVALID' });
}

function checkGuards(guards, sessions) {
  if (!isRecord(guards)) throw invalidPrivateTurns();
  for (const [key, record] of Object.entries(guards)) {
    if (!isChatKey(key) || !isRecord(record) || !fingerprint(record.session)
        || Object.keys(record).some(field => !['session', 'held', 'prior', 'waiting'].includes(field))
        || (sessions && (!sessions[key] || digest(sessions[key]) !== record.session))
        || !Array.isArray(record.held) || !Array.isArray(record.prior) || !Array.isArray(record.waiting)
        || !record.held.every(fingerprint) || !record.prior.every(fingerprint)
        || !record.waiting.every(bit => typeof bit === 'boolean')
        || (record.waiting.length ? record.waiting.at(-1) !== true : !record.held.length || record.prior.length)
        || new Set([...record.held, ...record.prior]).size !== record.held.length + record.prior.length) throw invalidPrivateTurns();
  }
  return guards;
}

function writeGuards(db, guards) {
  if (Object.keys(guards).length) {
    db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', guardsKey, JSON.stringify(guards));
  } else {
    db.run('DELETE FROM meta WHERE key = ?', guardsKey);
  }
}

export function capturePrivateTurns(sid, queue) {
  const waiting = [], held = [], prior = [];
  for (const item of queue ?? []) {
    if (!item.turnId) waiting.push(!!item.silent);
    else (item.silent ? held : prior).push(item.turnId);
  }
  waiting.length = waiting.lastIndexOf(true) + 1;
  if (!waiting.length && !held.length) return null;
  return { session: digest(sid), held, prior: waiting.length ? prior : [], waiting };
}

// A mismatched mirror must never resurrect a retired session. For the same
// session, either copy can prohibit forwarding. Only trust an ordinary turn
// exemption where both copies with pending reservations agree.
export function mergePrivateTurns(state, mirror) {
  const result = { ...state.privateTurns };
  for (const [key, saved] of Object.entries(mirror)) {
    const sid = state.sessions[key];
    if (!sid || saved.session !== digest(sid)) continue;
    const primary = result[key];
    if (!primary) { result[key] = saved; continue; }
    const held = new Set([...primary.held, ...saved.held]);
    const confirmed = new Set(saved.prior);
    const prior = primary.waiting.length && saved.waiting.length
      ? primary.prior.filter(id => confirmed.has(id))
      : primary.waiting.length ? primary.prior : saved.prior;
    const waiting = Array.from({ length: Math.max(primary.waiting.length, saved.waiting.length) },
      (_, i) => !!(primary.waiting[i] || saved.waiting[i]));
    result[key] = { session: saved.session, held: [...held], prior: prior.filter(id => !held.has(id)), waiting };
  }
  if (JSON.stringify(result) === JSON.stringify(state.privateTurns ?? {})) return false;
  state.privateTurns = result;
  return true;
}

export function restorePrivateTurns(state, now) {
  const restored = new Map();
  for (const [key, { held, prior, waiting }] of Object.entries(state.privateTurns ?? {})) {
    restored.set(state.sessions[key], [
      ...held.map(turnId => ({ turnId, silent: true, ts: now })),
      ...prior.map(turnId => ({ turnId, silent: false, ts: now })),
      ...waiting.map(silent => ({ silent, uncertain: true, ts: now }))
    ]);
  }
  return restored;
}

// Shared by live startup and the offline snapshot inspector. These helpers
// never publish a checkpoint, repair an unread window on disk or write a map.
export function validateSessionMap(loaded) {
  if (!isRecord(loaded?.sessions) || Object.values(loaded.sessions).some(id => typeof id !== 'string' || !id.trim())
      || (loaded.sessionPolicies !== undefined && !isRecord(loaded.sessionPolicies))
      || (loaded.deliveryEpochs !== undefined && (!isRecord(loaded.deliveryEpochs)
        || Object.entries(loaded.deliveryEpochs).some(([key, value]) =>
          (key !== '*' && !/^(group|private):\d+$/.test(key)) || typeof value !== 'string' || !value)))
      || (loaded.sessionMapRevision !== undefined && typeof loaded.sessionMapRevision !== 'string')) {
    throw new Error('invalid session map');
  }
  if (loaded.privateTurns !== undefined) checkGuards(loaded.privateTurns, loaded.sessions);
}

// A saved window is a contiguous suffix of the incoming stream. Startup must
// neither acknowledge it nor trim it to a different limit. Older snapshots
// may predate sequence numbers: infer only positions anchored by the suffix.
export function restoreMessageWindow(val) {
  const unread = val.unread ?? [];
  const recent = val.recentMessages ?? [];
  const isRecord = m => m && typeof m === 'object' && !Array.isArray(m);
  if (!Array.isArray(unread) || !Array.isArray(recent) || !unread.every(isRecord) || !recent.every(isRecord)) return null;
  const lastReadThroughSeq = val.lastReadThroughSeq === undefined ? 0 : val.lastReadThroughSeq;
  const lastUnreadSeq = val.lastUnreadSeq === undefined
    ? (unread.at(-1)?.seq ?? lastReadThroughSeq + unread.length) : val.lastUnreadSeq;
  if (!Number.isSafeInteger(lastReadThroughSeq) || lastReadThroughSeq < 0
      || !Number.isSafeInteger(lastUnreadSeq) || lastUnreadSeq < lastReadThroughSeq
      || lastUnreadSeq - lastReadThroughSeq < unread.length) return null;
  const firstSeq = lastUnreadSeq - unread.length + 1;
  const restored = [];
  for (const [index, entry] of unread.entries()) {
    const seq = firstSeq + index;
    if (entry.seq !== undefined && entry.seq !== seq) return null;
    const msg = { ...entry, seq };
    if (msg.ref == null && msg.messageId == null && msg.id == null) msg.ref = crypto.randomUUID();
    restored.push(msg);
  }
  return { unread: restored, lastUnreadSeq, lastReadThroughSeq };
}

export function readResetCheckpoint(db) {
  const raw = db?.get('SELECT value FROM meta WHERE key = ?', checkpointKey)?.value;
  if (raw == null) return null;
  const fence = JSON.parse(raw);
  if (!isRecord(fence) || !isGeneration(fence.resetRevision)
      || !isRecord(fence.deliveryEpochs)
      || Object.entries(fence.deliveryEpochs).some(([key, id]) =>
        (key !== '*' && !isChatKey(key)) || typeof id !== 'string' || !id)) {
    throw new Error('重置版本记录无效');
  }
  return fence;
}

export function validateResetVersion(state, fence) {
  const revision = state.resetRevision;
  if (revision !== undefined && !isGeneration(revision)) throw new Error('映射重置版本无效');
  if (fence && (revision !== fence.resetRevision || !sameEpochs(state.deliveryEpochs, fence.deliveryEpochs))) {
    throw new Error('映射与队列的重置版本不一致');
  }
  return revision;
}

function readImage(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('重置文件类型异常');
  return fs.readFileSync(file);
}

function inspectImage(file, section) {
  const bytes = readImage(file);
  const value = bytes === null ? { [section]: {} } : JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!isRecord(value) || !isRecord(value[section])
      || (section === 'sessions' && (
        (value.sessionPolicies !== undefined && !isRecord(value.sessionPolicies))
        || (value.deliveryEpochs !== undefined && !isRecord(value.deliveryEpochs))))) {
    throw new Error('重置文件内容无效');
  }
  if (section === 'sessions' && value.privateTurns !== undefined) checkGuards(value.privateTurns, value.sessions);
  return { value, hash: bytes === null ? null : digest(bytes) };
}

// Only record the scope and original file fingerprints. Never copy messages,
// session credentials or the old JSON into SQLite or the fallback journal.
export class SessionResetJournal {
  constructor({ db, sessionsFile, chatFile, writeJson }) {
    this.db = db;
    this.sessionsFile = sessionsFile;
    this.chatFile = chatFile;
    this.file = path.join(path.dirname(sessionsFile), 'session-reset.json');
    this.writeJson = writeJson;
    this.pending = null;
  }

  // A completed reset must still be distinguishable from an older backup.
  // Keep this checkpoint independent of the session-map mirror (which may be
  // empty) and never use a conflicting copy as authority to delete data.
  checkpoint() { return readResetCheckpoint(this.db); }

  verify(state, primaryUnavailable) {
    const fence = this.checkpoint();
    if (fence && primaryUnavailable) {
      state.resetRevision = fence.resetRevision;
      state.deliveryEpochs = fence.deliveryEpochs;
    }
    const revision = validateResetVersion(state, fence);
    // Check for a split JSON pair before publishing either copy to the mirror.
    // Malformed files are handled by the existing read-only loader.
    let chat;
    try {
      const bytes = readImage(this.chatFile);
      if (bytes) chat = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (isRecord(chat?.conversations) && chat.resetRevision !== revision) {
      throw new Error('会话记录与映射的重置版本不一致');
    }
    if (this.db && !fence && revision !== undefined) {
      // A fresh database can adopt a matching JSON pair. Never stamp an older
      // live queue as current when restoring a pre-reset database.
      if (!isRecord(state.deliveryEpochs) || this.db.get("SELECT 1 FROM meta WHERE key='session-map-revision'")
          || this.db.get('SELECT 1 FROM session_map LIMIT 1') || this.db.get('SELECT 1 FROM outbox LIMIT 1')
          || this.db.get('SELECT 1 FROM events LIMIT 1')) throw new Error('无法核对旧队列与会话的重置版本');
      this.db.run('INSERT INTO meta(key, value) VALUES (?, ?)', checkpointKey,
        JSON.stringify({ resetRevision: revision, deliveryEpochs: state.deliveryEpochs }));
    }
  }

  begin(keys, generation, resetPause, previous, cancelQueues) {
    if (this.pending || (keys && !keys.every(isChatKey))) throw new Error('重置范围无效或已有未完成的重置');
    const plan = {
      generation, keys, resetPause,
      sessions: inspectImage(this.sessionsFile, 'sessions').hash,
      chat: inspectImage(this.chatFile, 'conversations').hash
    };
    const epochs = nextDeliveryEpochs(previous, keys, generation);
    const record = { plan, hash: digest(JSON.stringify(plan)) };
    if (this.db) {
      this.db.transaction(() => {
        cancelQueues();
        if (keys === null) this.db.run('DELETE FROM session_map');
        else for (const key of keys) this.db.run('DELETE FROM session_map WHERE key = ?', key);
        const guards = keys === null ? {} : new SessionMapStore({ db: this.db }).readPrivateTurns();
        for (const key of keys ?? []) delete guards[key];
        writeGuards(this.db, guards);
        const journal = JSON.stringify(record);
        const fence = JSON.stringify({ resetRevision: generation, deliveryEpochs: epochs });
        this.db.run('INSERT INTO meta(key, value) VALUES (?, ?)', resetKey, journal);
        this.db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', checkpointKey, fence);
        // The caller will dispose live sessions and may start upstream cleanup
        // as soon as this transaction commits. Verify all recovery evidence first.
        const read = key => this.db.get('SELECT value FROM meta WHERE key=?', key)?.value;
        const leftover = keys === null ? this.db.get('SELECT 1 FROM session_map LIMIT 1')
          : this.db.get('SELECT 1 FROM session_map WHERE key IN (SELECT value FROM json_each(?)) LIMIT 1', JSON.stringify(keys));
        if (leftover || read(resetKey) !== journal || read(checkpointKey) !== fence
            || read(guardsKey) !== (Object.keys(guards).length ? JSON.stringify(guards) : undefined)) {
          throw new Error('会话重置记录写入未确认');
        }
      });
    } else {
      if (readImage(this.file)) throw new Error('已有待恢复的重置');
      this.writeJson(this.file, record);
      const saved = readImage(this.file);
      if (!saved || JSON.stringify(JSON.parse(saved)) !== JSON.stringify(record)) throw new Error('会话重置记录写入未确认');
    }
    this.pending = record;
    return epochs;
  }

  finish() {
    if (!this.pending) return;
    // A successful writer return alone cannot prove that both files advanced.
    // Check the generation rather than requiring the reset keys to stay empty:
    // valid new messages may already exist when an interrupted reset resumes.
    const { generation, keys } = this.pending.plan;
    const sessions = inspectImage(this.sessionsFile, 'sessions').value;
    const chat = inspectImage(this.chatFile, 'conversations').value;
    if (sessions.resetRevision !== generation || chat.resetRevision !== generation
        || !isRecord(sessions.deliveryEpochs)
        || (keys ?? ['*']).some(key => sessions.deliveryEpochs[key] !== generation)) {
      throw new Error('会话重置文件尚未同步');
    }
    if (this.db) {
      this.db.transaction(() => {
        const fence = this.checkpoint();
        if (!fence || validateResetVersion(sessions, fence) !== generation) throw new Error('会话重置版本未确认');
        const result = this.db.run('DELETE FROM meta WHERE key = ? AND value = ?', resetKey, JSON.stringify(this.pending));
        if (result.changes !== 1 || this.db.get('SELECT 1 FROM meta WHERE key = ?', resetKey)) {
          throw new Error('重置记录已改变');
        }
      });
    } else {
      const raw = readImage(this.file);
      if (!raw || JSON.stringify(JSON.parse(raw)) !== JSON.stringify(this.pending)) throw new Error('重置记录已改变');
      fs.unlinkSync(this.file);
    }
    this.pending = null;
  }

  // Run under the instance lock, before restoring session_map, timers or tokens.
  // Validate BOTH files before changing either. A newer write with the same
  // generation already includes the reset and may contain brand new messages.
  recover() {
    const sidecar = readImage(this.file);
    if (sidecar && this.db) throw new Error('请在原 JSON 存储模式下完成未完成的会话重置');
    const raw = this.db ? this.db.get('SELECT value FROM meta WHERE key = ?', resetKey)?.value : sidecar;
    if (raw == null) return false;
    const record = JSON.parse(raw);
    const plan = record?.plan;
    if (!isRecord(plan) || record.hash !== digest(JSON.stringify(plan))
        || !isGeneration(plan.generation)
        || (plan.keys !== null && (!Array.isArray(plan.keys) || !plan.keys.every(isChatKey)))
        || typeof plan.resetPause !== 'boolean') throw new Error('重置记录无效，已保留原始文件');
    const sessions = inspectImage(this.sessionsFile, 'sessions');
    const chat = inspectImage(this.chatFile, 'conversations');
    const done = image => image.value.resetRevision === plan.generation;
    if ((!done(sessions) && sessions.hash !== plan.sessions) || (!done(chat) && chat.hash !== plan.chat)) {
      throw new Error('重置记录与状态文件版本不一致，请核对同一时点的备份');
    }
    const epochs = done(sessions) ? sessions.value.deliveryEpochs
      : nextDeliveryEpochs(sessions.value.deliveryEpochs, plan.keys, plan.generation);
    const fence = this.checkpoint();
    if (!isRecord(epochs) || (this.db && (fence?.resetRevision !== plan.generation
        || !sameEpochs(epochs, fence.deliveryEpochs)))) throw new Error('待恢复的会话重置版本不一致');
    this.pending = record;
    const clear = map => {
      if (plan.keys === null) return {};
      for (const key of plan.keys) delete map[key];
      return map;
    };
    if (!done(sessions)) {
      const data = sessions.value;
      data.sessions = clear(data.sessions);
      data.sessionPolicies = clear(data.sessionPolicies ?? {});
      if (data.privateTurns) data.privateTurns = clear(data.privateTurns);
      data.deliveryEpochs = epochs;
      data.sessionMapRevision = crypto.randomUUID();
      data.resetRevision = plan.generation;
      this.writeJson(this.sessionsFile, data);
    }
    if (!done(chat)) {
      const data = chat.value;
      data.conversations = clear(data.conversations);
      if (plan.resetPause) data.paused = false;
      data.resetRevision = plan.generation;
      this.writeJson(this.chatFile, data);
    }
    this.finish();
    return true;
  }
}

function nextDeliveryEpochs(previous, keys, generation) {
  if (keys === null) return { '*': generation };
  const epochs = { ...previous };
  for (const key of keys) epochs[key] = generation;
  return epochs;
}
