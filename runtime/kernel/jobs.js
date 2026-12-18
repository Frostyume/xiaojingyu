// 持久化任务队列（jobs）。
//
// 用来替代「各自 setTimeout/setInterval + 内存状态」的调度：
//   · 任务先落盘再执行，进程重启后仍能继续；
//   · 同一时刻只执行一个任务（桥接里的任务都有副作用，串行最安全）；
//   · 失败按指数退避重试，超过 max_attempts 进 dead，doctor/控制台可见；
//   · dedupe_key 唯一：重复登记（例如同一个提醒被同步两次）不会产生两条任务。

import { randomUUID } from 'node:crypto';

// One metadata row per running job. A deadline alone is not an ownership
// token: a cancelled job may be claimed again within the same millisecond.
const leaseKey = id => 'job-claim:' + id;

// The worker writes live:<UUID v4>. Use the same format in JS and SQLite.
// A truncated token is damaged evidence, not permission to re-run a handler.
const hex = '[0-9a-fA-F]';
const claimGlob = 'live:' + hex.repeat(8) + '-' + hex.repeat(4) + '-4' + hex.repeat(3)
  + '-[89abAB]' + hex.repeat(3) + '-' + hex.repeat(12);
const claimPattern = new RegExp('^' + claimGlob + '$');
const invalidLease = "(typeof(value) <> 'text' OR length(CAST(value AS BLOB)) <> 41 OR value NOT GLOB ?)";

// Keep the existing dead-letter reason so older stopped jobs stay protected.
// Never let registration, cleanup or a payload refresh erase this decision.
const reviewStop = '任务结果记录异常，请人工核对后再操作';
const reviewedStop = '任务结果记录异常，已核对并保持停止';
const notStopped = "NOT (state='dead' AND (last_error IS ? OR last_error IS ?))";
// node:sqlite can return a text prefix up to an embedded NUL. Reject such
// records before parsing and compare the original bytes during recovery.
const claimFields = "CASE WHEN typeof(m.value)='text' AND instr(m.value,char(0))=0 THEN m.value END AS value";

function savedResult(row) {
  if (typeof row.value !== 'string') return null;
  const plan = parseJson(row.value);
  const pending = plan?.state === 'pending';
  if (plan?.id === row.id && plan.lockedUntil === row.locked_until
      && typeof plan.token === 'string' && claimPattern.test(plan.token)
      && Number.isSafeInteger(plan.lockedUntil) && Number.isSafeInteger(row.attempts) && row.attempts > 0
      && Number.isSafeInteger(plan.at) && Number.isSafeInteger(plan.attempts)
      && (plan.attempts === row.attempts || (pending && plan.attempts === row.attempts - 1))
      && (pending ? Number.isSafeInteger(plan.runAfter) && plan.runAfter > plan.at
        : plan.state === 'done' || plan.state === 'dead')) {
    return { state: plan.state, attempts: plan.attempts, at: plan.at,
      runAfter: pending ? plan.runAfter : null,
      error: plan.state === 'dead' ? '已恢复失败任务的结果，详情请核对原始记录' : null };
  }
  return null;
}

function claimState(row) {
  if (row.legacy) return 'legacy';
  if (typeof row.value === 'string' && claimPattern.test(row.value)) return 'live';
  return savedResult(row)?.state ?? 'invalid';
}

function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function rowToJob(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    type: row.type,
    key: row.job_key,
    payload: parseJson(row.payload_json, {}),
    dedupeKey: row.dedupe_key,
    state: row.state,
    runAfter: Number(row.run_after),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    lockedUntil: row.locked_until === null ? null : Number(row.locked_until),
    lastError: row.last_error,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at)
  };
}

export class JobQueue {
  constructor({
    db,
    handlers = {},
    now = () => Date.now(),
    logger = () => {},
    tickMs = 5000,
    jobTimeoutMs = 10 * 60 * 1000,
    retryBaseMs = 30000,
    retryMaxMs = 60 * 60 * 1000
  } = {}) {
    if (!db) throw new Error('JobQueue 需要 db');
    this.db = db;
    this.handlers = new Map(Object.entries(handlers));
    this.now = now;
    this.logger = logger;
    this.tickMs = Math.max(1000, Number(tickMs) || 5000);
    this.jobTimeoutMs = Math.max(10000, Number(jobTimeoutMs) || 10 * 60 * 1000);
    this.retryBaseMs = Math.max(1000, Number(retryBaseMs) || 30000);
    this.retryMaxMs = Math.max(this.retryBaseMs, Number(retryMaxMs) || 60 * 60 * 1000);
    this.timer = null;
    this.running = false;
    this.executing = false;
    this.activeId = null;
    this.unwritten = null;
    this.nextRecovery = -Infinity;
  }

  register(type, handler) {
    if (typeof handler !== 'function') throw new Error('handler 必须是函数');
    this.handlers.set(String(type), handler);
    return this;
  }

  findByDedupe(dedupeKey) {
    if (!dedupeKey) return null;
    return rowToJob(this.db.get('SELECT * FROM jobs WHERE dedupe_key = ?', String(dedupeKey)));
  }

  /** Case-sensitive literal prefix. IDs may include underscores and differ only in case. */
  listByDedupePrefix(prefix, limit = 50) {
    if (!prefix) return [];
    const capped = Math.min(500, Math.max(1, Math.floor(Number(limit) || 50)));
    return this.db.all(
      'SELECT * FROM jobs WHERE substr(dedupe_key, 1, length(?)) = ? ORDER BY id DESC LIMIT ?',
      prefix, prefix, capped
    ).map(rowToJob);
  }

  latestByDedupePrefix(prefix) {
    return this.listByDedupePrefix(prefix, 1)[0] ?? null;
  }

  updatePayload(dedupeKey, payload) {
    if (!dedupeKey) return 0;
    return this.db.run(
      'UPDATE jobs SET payload_json = ?, updated_at = ? WHERE dedupe_key = ? AND ' + notStopped,
      JSON.stringify(payload ?? {}), this.now(), String(dedupeKey), reviewStop, reviewedStop
    ).changes;
  }

  cancelByDedupePrefix(prefix, note = '已取消') {
    if (!prefix) return 0;
    const at = this.now();
    return this.db.run(
      "UPDATE jobs SET state = 'cancelled', last_error = ?, updated_at = ?, finished_at = ? " +
      "WHERE substr(dedupe_key, 1, length(?)) = ? AND state IN ('pending', 'running')",
      String(note).slice(0, 200), at, at, prefix, prefix
    ).changes;
  }

  /**
   * 登记任务。
   * dedupeKey 已存在时复用该行：pending 更新触发时间；running 直接返回；普通终态重置为 pending。结果异常的任务保留待核对。
   */
  enqueue({ type, key = null, payload = {}, dedupeKey = null, runAfter = 0, maxAttempts = 3 }) {
    const at = this.now();
    const due = Math.max(at, Number(runAfter) || 0);
    const max = Math.max(1, Number(maxAttempts) || 3);
    if (dedupeKey) {
      const existing = this.db.get('SELECT * FROM jobs WHERE dedupe_key = ?', dedupeKey);
      if (existing) {
        if (existing.state === 'running') {
          return { id: Number(existing.id), existed: true, running: true, state: 'running' };
        }
        if (existing.state === 'dead' && [reviewStop, reviewedStop].includes(existing.last_error)) {
          return { id: Number(existing.id), existed: true, running: false, state: 'dead' };
        }
        const updated = this.db.run(
          `UPDATE jobs SET type = ?, job_key = ?, payload_json = ?, state = 'pending', run_after = ?,
           attempts = 0, max_attempts = ?, locked_until = NULL, last_error = NULL, updated_at = ?, finished_at = NULL
           WHERE id = ? AND dedupe_key = ? AND state <> 'running' AND ` + notStopped,
          String(type), key, JSON.stringify(payload ?? {}), due, max, at, existing.id, dedupeKey, reviewStop, reviewedStop
        );
        if (updated.changes !== 1) {
          const latest = this.findByDedupe(dedupeKey);
          if (latest?.state === 'running') return { id: latest.id, existed: true, running: true, state: 'running' };
          throw new Error('任务排期已变化，未覆盖当前任务');
        }
        return { id: Number(existing.id), existed: true, running: false, state: 'pending' };
      }
    }
    const result = this.db.run(
      `INSERT INTO jobs(type, job_key, payload_json, dedupe_key, state, run_after, attempts, max_attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?)`,
      String(type), key, JSON.stringify(payload ?? {}), dedupeKey, due, max, at, at
    );
    // A trigger can ignore a write and leave lastInsertRowid pointing at an unrelated job.
    if (result.changes !== 1) throw new Error('任务登记未写入');
    return { id: Number(result.lastInsertRowid), existed: false, running: false, state: 'pending' };
  }

  cancel(dedupeKey) {
    return this.db.run(
      'UPDATE jobs SET state = \'cancelled\', last_error = ?, updated_at = ?, finished_at = ? WHERE dedupe_key = ? AND state IN (\'pending\', \'running\')',
      '已取消', this.now(), this.now(), String(dedupeKey)
    ).changes;
  }

  /** 丢弃某类型的待执行任务（正在执行的不动）；用于「重新排下一次」的单例任务。 */
  clearPending(type, note = '已被新的排程取代', { keepStoredText = false } = {}) {
    const at = this.now();
    // Some queues contain both schedules and already accepted notifications.
    // Only discard identifiable schedules on reload. A full stop still clears both.
    const filter = keepStoredText
      ? " AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.text') IS NULL ELSE 0 END"
      : '';
    return this.db.run(
      "UPDATE jobs SET state = 'cancelled', last_error = ?, updated_at = ?, finished_at = ? WHERE type = ? AND state = 'pending'" + filter,
      note, at, at, String(type)
    ).changes;
  }

  /** 丢弃某类型的历史失败任务（dead）；用于「主人明确停止后不要再自动重试」。 */
  clearDead(type, note = '已放弃的历史失败任务') {
    const at = this.now();
    return this.db.run(
      "UPDATE jobs SET state='cancelled', last_error=?, updated_at=?, finished_at=? " +
      "WHERE type=? AND state='dead' AND " + notStopped,
      note, at, at, String(type), reviewStop, reviewedStop
    ).changes;
  }

  recover() {
    const at = this.now();
    // Retry a local write before considering expired leases, even when
    // both the regular write and its fallback previously failed.
    if (this.unwritten) this._finish(this.unwritten);
    const waiting = this.db.all(
      "SELECT j.id,j.locked_until,j.updated_at,j.attempts," + claimFields +
      ", typeof(m.value) AS format, CAST(m.value AS BLOB) AS bytes FROM meta m JOIN jobs j " +
      "ON j.id=CAST(substr(m.key,11) AS INTEGER) AND m.key='job-claim:'||j.id WHERE m.key GLOB 'job-claim:*' AND " +
      invalidLease + " AND j.state='running'", claimGlob);
    let delayed = false;
    for (const row of waiting) {
      try {
        const plan = savedResult(row) ?? { state: 'dead', attempts: row.attempts, at: row.updated_at,
          error: reviewStop };
        this._apply({ id: row.id, lockedUntil: row.locked_until, evidence: row, plan });
      } catch {
        delayed = true;
        this.logger('jobs #' + row.id + ' 结果暂未写入，仅重试本地记录');
      }
    }
    const stale = this.db.transaction(() => {
      const result = this.db.run(
        "UPDATE jobs SET state = 'pending', locked_until = NULL, updated_at = ?, " +
        "last_error = COALESCE(last_error, '进程在任务执行中退出，已重新排队') " +
        "WHERE state = 'running' AND (locked_until IS NULL OR locked_until < ?) AND id IS NOT ? " +
        "AND NOT EXISTS (SELECT 1 FROM meta WHERE key='job-claim:'||jobs.id AND " + invalidLease + ")",
        at, at, this.activeId, claimGlob);
      this.db.run("DELETE FROM meta WHERE key GLOB 'job-claim:*' AND NOT EXISTS (" +
        "SELECT 1 FROM jobs j WHERE j.id=CAST(substr(meta.key,11) AS INTEGER) AND j.state='running')");
      return result.changes;
    });
    if (stale) this.logger('⚠️ jobs 有 ' + stale + ' 个任务因进程退出而重新排队');
    const due = Number(this.db.get(
      "SELECT COUNT(*) AS n FROM jobs WHERE state = 'pending' AND run_after <= ?", at
    )?.n ?? 0);
    const next = this.db.get("SELECT MIN(locked_until) AS deadline FROM jobs WHERE state='running' " +
      "AND NOT EXISTS (SELECT 1 FROM meta WHERE key='job-claim:'||jobs.id AND " + invalidLease + ")", claimGlob)?.deadline;
    this.nextRecovery = Math.min(next ?? Infinity, delayed ? at + this.tickMs - 1 : Infinity);
    return { stale, due };
  }

  _claimDue() {
    const at = this.now();
    // No write transaction on an idle tick. Recheck the deadline inside
    // the transaction in case this schedule changed after the first read.
    const row = this.db.get(
      "SELECT id FROM jobs WHERE state = 'pending' AND run_after <= ? ORDER BY run_after, id LIMIT 1", at);
    if (!row) return null;
    return this.db.transaction(() => {
      const job = rowToJob(this.db.get(
        "UPDATE jobs SET state = 'running', attempts = attempts + 1, locked_until = ?, updated_at = ? " +
        "WHERE id = ? AND state = 'pending' AND run_after <= ? RETURNING *",
        at + this.jobTimeoutMs, at, row.id, at));
      if (!job) return null;
      const token = 'live:' + randomUUID();
      const acquired = this.db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', leaseKey(job.id), token);
      if (acquired.changes !== 1) throw new Error('未能登记任务领取记录');
      return { job, token };
    });
  }

  _apply({ id, lockedUntil, token, evidence, plan }) {
    return this.db.transaction(() => {
      const owned = evidence
        ? this.db.run('DELETE FROM meta WHERE key=? AND typeof(value)=? AND CAST(value AS BLOB)=?',
          leaseKey(id), evidence.format, evidence.bytes)
        : this.db.run('DELETE FROM meta WHERE key=? AND value=?', leaseKey(id), token);
      if (owned.changes !== 1) {
        if (evidence) throw new Error('任务结果记录已变化或未能清理');
        if (this.db.get('SELECT value FROM meta WHERE key=?', leaseKey(id))?.value === token) {
          throw new Error('未能清理任务领取记录');
        }
        return 'cancelled';
      }
      const changed = this.db.run(
        "UPDATE jobs SET state=?, updated_at=?, finished_at=?, locked_until=NULL, attempts=?, " +
        "run_after=COALESCE(?,run_after), last_error=COALESCE(?,last_error) " +
        "WHERE id=? AND state='running' AND locked_until IS ?",
        plan.state, plan.at, plan.state === 'pending' ? null : plan.at, plan.attempts,
        plan.runAfter ?? null, plan.error ?? null, id, lockedUntil);
      if (changed.changes !== 1) {
        if (evidence || this.db.get("SELECT 1 FROM jobs WHERE id=? AND state='running' AND locked_until IS ?", id, lockedUntil)) {
          throw new Error('任务结果未能写入');
        }
        return 'cancelled';
      }
      return plan.state === 'pending' ? 'retry' : plan.state;
    });
  }

  _finish(entry) {
    try {
      const result = this._apply(entry);
      this.unwritten = null;
      return result;
    } catch (error) {
      // A failed completion is not a handler failure. If the jobs row
      // cannot be updated, record only the transition, never payload or
      // exception text. Another process can finish it without re-dispatch.
      const { id, lockedUntil, token, plan: { state, at, attempts, runAfter } } = entry;
      this.nextRecovery = -Infinity;
      this.unwritten = entry;
      try {
        const saved = this.db.run('UPDATE meta SET value=? WHERE key=? AND value=?',
          JSON.stringify({ id, lockedUntil, token, state, at, attempts, runAfter }), leaseKey(id), token);
        if (saved.changes === 1 || this.db.get('SELECT value FROM meta WHERE key=?', leaseKey(id))?.value !== token) {
          this.unwritten = null;
        }
      } catch { /* while the entire database is unavailable, keep the result in memory */ }
      throw error;
    }
  }

  get hasVolatileSettlement() { return this.unwritten !== null; }

  // Only retry the outcome we already have. No recovery scan, new claim or
  // handler invocation is safe while preparing to exit. _finish can throw after
  // the fallback journal was committed, in which case the result is durable.
  flushSettlement() {
    if (!this.unwritten) return true;
    try { this._finish(this.unwritten); }
    catch { /* only the remaining in-memory result blocks shutdown */ }
    return !this.unwritten;
  }

  async _execute({ job, token }) {
    const { id, type, attempts, maxAttempts, lockedUntil } = job;
    const handler = this.handlers.get(type);
    let plan;
    if (!handler) {
      plan = { state: 'dead', at: this.now(), attempts, error: '未注册的任务类型 ' + type };
    } else {
      try {
        const outcome = await handler(job);
        const at = this.now();
        plan = outcome?.retryAfterMs
          ? { state: 'pending', at, attempts: Math.max(0, attempts - 1),
              runAfter: at + Math.max(1000, Number(outcome.retryAfterMs)) }
          : { state: 'done', at, attempts };
      } catch (error) {
        const at = this.now();
        const detail = String(error?.message ?? error).slice(0, 500);
        const backoff = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (attempts - 1));
        plan = attempts >= maxAttempts
          ? { state: 'dead', at, attempts, error: detail }
          : { state: 'pending', at, attempts, error: detail, runAfter: at + backoff };
      }
    }
    const result = this._finish({ id, lockedUntil, token, plan });
    if (result === 'dead') this.logger('job 放弃 #' + id + ' ' + type + '（' + attempts + ' 次）：' + plan.error);
    if (result === 'retry' && plan.error) this.logger('job 失败 #' + id + ' ' + type + '（第 ' + attempts + '/' +
      maxAttempts + ' 次），' + Math.round((plan.runAfter - plan.at) / 1000) + 's 后重试：' + plan.error);
    return result;
  }

  async runDueOnce() {
    if (this.executing) return 'busy';
    this.executing = true;
    try {
      if (this.now() > this.nextRecovery) this.recover();
      const claim = this._claimDue();
      if (!claim) return 'idle';
      this.activeId = claim.job.id;
      return await this._execute(claim);
    } finally {
      this.activeId = null;
      this.executing = false;
    }
  }

  async runDue(maxJobs = 20) {
    let count = 0;
    for (let i = 0; i < maxJobs; i += 1) {
      const outcome = await this.runDueOnce();
      if (outcome === 'idle' || outcome === 'busy') break;
      count += 1;
    }
    return count;
  }

  start() {
    if (this.running) return;
    this.recover();
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      void this.runDue().catch((error) => this.logger(`jobs worker 异常：${error?.message ?? error}`));
    };
    tick();
    this.timer = setInterval(tick, this.tickMs);
    this.timer.unref?.();
  }

  stop() {
    this.running = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  static get reviewStopReason() { return reviewStop; }

  static hasOutstanding(db, type) {
    return Boolean(db.get("SELECT 1 FROM jobs WHERE type=? AND (state IN ('pending','running') " +
      "OR (state='dead' AND last_error IN (?,?))) LIMIT 1", type, reviewStop, reviewedStop));
  }

  static needsReview(job) {
    return job?.state === 'dead' && job.lastError === reviewStop;
  }

  static isStopped(job) {
    return job?.state === 'dead' && [reviewStop, reviewedStop].includes(job.lastError);
  }

  // A disabled worker still owns its unfinished work. Read only the job
  // and the claim classification, never expose a lease token to callers.
  static dispatchRecord(db, dedupeKey) {
    if (!db) return null;
    const row = db.get("SELECT j.*,m.key IS NULL AS legacy," + claimFields + " FROM jobs j " +
      "LEFT JOIN meta m ON m.key='job-claim:'||j.id WHERE j.dedupe_key=?", dedupeKey);
    if (!row) return null;
    const job = rowToJob(row);
    if (job.state === 'running') job.claim = claimState(row);
    return job;
  }

  // A scheduler switch only pauses dispatch. A cancellation still needs to
  // reach the stored job, without overwriting a different task or its result.
  static cancelReminder(db, { id, key }, now = Date.now()) {
    if (!db) return;
    const dedupe = 'reminder:' + id;
    db.transaction(() => {
      const job = JobQueue.dispatchRecord(db, dedupe);
      if (!job) return;
      if (job.type !== 'reminder.due' || job.key !== key || job.payload?.reminderId !== id
          || JobQueue.needsReview(job) || (job.state === 'running' && job.claim !== 'live')) {
        throw new Error('提醒任务身份或结果待核对');
      }
      if (job.state !== 'pending' && job.state !== 'running') return;
      const changed = db.run("UPDATE jobs SET state='cancelled', last_error='已取消', updated_at=?, finished_at=? " +
        "WHERE id=? AND state=?", now, now, job.id, job.state).changes;
      const saved = JobQueue.dispatchRecord(db, dedupe);
      if (changed !== 1 || saved?.id !== job.id || saved.state !== 'cancelled'
          || saved.type !== job.type || saved.key !== key || saved.payload?.reminderId !== id) {
        throw new Error('提醒任务取消未写入');
      }
    });
  }

  static settlementStats(db, unwritten = null) {
    let pendingSettlements = 0, invalidSettlements = 0, unconfirmedRunning = 0, stoppedSettlements = 0;
    if (db) {
      stoppedSettlements = db.get("SELECT COUNT(*) AS n FROM jobs WHERE state='dead' AND last_error=?", reviewStop).n;
      const rows = db.all(
        "SELECT j.id,j.locked_until,j.attempts,m.key IS NULL AS legacy," + claimFields + " FROM jobs j " +
        "LEFT JOIN meta m ON m.key='job-claim:'||j.id WHERE j.state='running'");
      for (const row of rows) {
        const claim = claimState(row);
        if (claim === 'legacy' || claim === 'live') {
          if (unwritten && row.value === unwritten.token) pendingSettlements++;
          unconfirmedRunning++;
        } else if (claim === 'invalid') {
          invalidSettlements++;
          unconfirmedRunning++;
        } else {
          pendingSettlements++;
        }
      }
    }
    return { pendingSettlements, invalidSettlements, stoppedSettlements, unconfirmedRunning };
  }

  static pendingSettlements(db, unwritten = null) {
    return JobQueue.settlementStats(db, unwritten).pendingSettlements;
  }

  stats() {
    const rows = this.db.all('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state');
    const byState = Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
    const next = this.db.get('SELECT MIN(run_after) AS t FROM jobs WHERE state = \'pending\'');
    return { byState, volatileSettlements: this.hasVolatileSettlement ? 1 : 0,
      ...JobQueue.settlementStats(this.db, this.unwritten),
      pending: byState.pending ?? 0, dead: byState.dead ?? 0, nextRunAt: next?.t ?? null };
  }

  list({ state = '', limit = 50, review = false, before = Number.MAX_SAFE_INTEGER } = {}) {
    const capped = Math.min(500, Math.max(1, Number(limit) || 50));
    const rows = review
      ? this.db.all("SELECT * FROM jobs WHERE state IN ('dead','failed') AND id < ? ORDER BY id DESC LIMIT ?", before, capped)
      : state
      ? this.db.all('SELECT * FROM jobs WHERE state = ? ORDER BY run_after, id LIMIT ?', state, capped)
      : this.db.all('SELECT * FROM jobs ORDER BY id DESC LIMIT ?', capped);
    return rows.map(rowToJob);
  }

  _verifyDecision(expected, changed) {
    const saved = rowToJob(this.db.get('SELECT * FROM jobs WHERE id=?', expected.id));
    if (changed.changes !== 1 || JSON.stringify(saved) !== JSON.stringify(expected)) {
      throw new Error('任务操作结果未能核实');
    }
    return true;
  }

  // Acknowledgment records an operator decision, never a successful delivery.
  // A later retry still needs a fresh, explicitly reviewed row.
  acknowledge(id, allow) {
    return this.db.transaction(() => {
      const job = rowToJob(this.db.get('SELECT * FROM jobs WHERE id=?', Number(id)));
      if (!JobQueue.needsReview(job) || !allow?.(job)) return false;
      const at = this.now();
      const changed = this.db.run("UPDATE jobs SET last_error=?,updated_at=? WHERE id=? AND state='dead' AND last_error=?",
        reviewedStop, at, job.id, reviewStop);
      return this._verifyDecision({ ...job, lastError: reviewedStop, updatedAt: at }, changed);
    });
  }

  retry(id, allow = null) {
    return this.db.transaction(() => {
      const job = rowToJob(this.db.get('SELECT * FROM jobs WHERE id=?', Number(id)));
      if (!job || !['dead', 'failed'].includes(job.state) || (JobQueue.isStopped(job) && !allow)
          || (allow && !allow(job))) return false;
      const at = this.now();
      const changed = this.db.run(
        "UPDATE jobs SET state='pending', attempts=0, run_after=?, locked_until=NULL, " +
        "last_error=NULL, updated_at=?, finished_at=NULL WHERE id=? AND state=?",
        at, at, job.id, job.state
      );
      return this._verifyDecision({ ...job, state: 'pending', attempts: 0, runAfter: at,
        lockedUntil: null, lastError: null, updatedAt: at, finishedAt: null }, changed);
    });
  }
}
