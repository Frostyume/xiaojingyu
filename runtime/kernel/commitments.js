// 承诺（commitments）：明确委托的事项跟进。
//
// 只处理「帮我跟一下周五要交的项目，周四晚问我一次」这类明确委托：
//   · 普通倾诉不建事项；未经授权不做主动关心；
//   · 持久化真相复用 jobs 表：commitment 放在 payload_json，
//     dedupe_key = `commitment:<id>:v<调度版本>`；
//   · 改期 / 取消会递增调度版本并取消旧任务；旧版本晚到在执行前会被拦下；
//   · 完成必须有用户确认或工具回执，模型自述不算证据；
//   · 通知只能用注入的 notify（或 outbox）发出，本模块不直接碰传输层。
//
// 状态机：proposed → active → waiting_user / waiting_external → done / cancelled / expired，
// 必要时 failed / blocked。没有单独建表、没有改 SCHEMA_VERSION。

import crypto from 'node:crypto';
import { privateQuietWindow } from './notification-policy.js';
import { consumeDesktopDaily } from './schedule-approvals.js';
import { consumeTrack, TRACK_SOURCE } from './workspace-track.js';
import {
  STEP_SCHEMA, hasGoalSteps, validGoalSteps, goalSteps, checkedGoalStepView,
  existingSteps, advanceGoalStep, canFinishSteps, persistGoalStepChange
} from './goal-steps.js';
import {
  DIGEST_KIND, DIGEST_SCHEMA, DIGEST_SOURCE, DIGEST_PLACEHOLDER,
  digestPlan, validDigestPlan, isDigest, validDigestGrant, nextDigestAt,
  digestDelay, digestTaken, claimDigest, digestReceiptMatches, followingDigest
} from './today-digest.js';
import { WATCH_KIND, WATCH_SCHEMA, pollInterval, validWatchPlan, validWatchGrant, watchDelivery, readObservation, watchNotice } from './project-watch.js';
import { normalizeQuietHours, isQuietNow, quietEndAt } from '../../services/persona/quiet-hours.js';

export const COMMITMENT_STATUS = Object.freeze({
  PROPOSED: 'proposed',
  ACTIVE: 'active',
  WAITING_USER: 'waiting_user',
  WAITING_EXTERNAL: 'waiting_external',
  DONE: 'done',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
  FAILED: 'failed',
  PAUSED: 'paused',
  BLOCKED: 'blocked'
});

export const COMMITMENT_KIND = Object.freeze({
  EXPLICIT_REMINDER: 'explicit_reminder',
  OPTIONAL_FOLLOWUP: 'optional_followup'
});

const STATUS = COMMITMENT_STATUS;
const TERMINAL = new Set([STATUS.DONE, STATUS.CANCELLED, STATUS.EXPIRED, STATUS.FAILED]);
// waiting_user 不再主动发第二条：用户没回就停在这里，等用户自己开口。
const NOTIFIABLE = new Set([STATUS.ACTIVE, STATUS.WAITING_EXTERNAL]);

const TRANSITIONS = {
  proposed: [STATUS.ACTIVE, STATUS.CANCELLED],
  active: [STATUS.WAITING_USER, STATUS.WAITING_EXTERNAL, STATUS.DONE, STATUS.CANCELLED, STATUS.EXPIRED, STATUS.FAILED, STATUS.BLOCKED],
  waiting_user: [STATUS.ACTIVE, STATUS.WAITING_EXTERNAL, STATUS.DONE, STATUS.CANCELLED, STATUS.EXPIRED, STATUS.FAILED],
  waiting_external: [STATUS.ACTIVE, STATUS.WAITING_USER, STATUS.DONE, STATUS.CANCELLED, STATUS.EXPIRED, STATUS.FAILED, STATUS.BLOCKED],
  paused: [STATUS.ACTIVE, STATUS.CANCELLED, STATUS.DONE, STATUS.EXPIRED],
  blocked: [STATUS.ACTIVE, STATUS.CANCELLED, STATUS.EXPIRED, STATUS.FAILED],
  failed: [STATUS.ACTIVE, STATUS.CANCELLED],
  done: [],
  cancelled: [],
  expired: []
};

const JOB_TYPE = 'commitment.check';
const KEY_PREFIX = 'commitment:';
const PAYLOAD_SCHEMA = 'commitment/v1';
const digestResume = Symbol('digest-resume');
function schemaFor(task) {
  if (hasGoalSteps(task)) return STEP_SCHEMA;
  if (isDigest(task)) return DIGEST_SCHEMA;
  return task?.watch || task?.notification_kind === WATCH_KIND ? WATCH_SCHEMA : PAYLOAD_SCHEMA;
}
const MAX_HISTORY = 30;
const DEFAULT_ACCEPTANCE = '用户确认完成，或可核验的工具回执';

function str(value) {
  return String(value ?? '').trim();
}

function num(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function hashId(...parts) {
  return crypto.createHash('sha1').update(parts.map((p) => String(p ?? '')).join('\u0000')).digest('hex').slice(0, 16);
}

function dayKey(at) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function hhmm(at) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function canTransition(from, to) {
  if (from === to) return true;
  return (TRANSITIONS[from] || []).includes(to);
}

function appendHistory(commitment, entry) {
  return [...(commitment.history || []), { at: entry.at, ...entry }].slice(-MAX_HISTORY);
}

function normalizeAuthorization(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return {
    explicit: raw.explicit === true,
    granted_by: raw.granted_by ?? null,
    source: raw.source ?? null,
    scope: raw.scope ?? 'this_item',
    allow_optional_care: raw.allow_optional_care === true,
    revoked: raw.revoked === true
  };
}

function ownerOneOff(task) {
  return task.notification_kind === COMMITMENT_KIND.EXPLICIT_REMINDER && !task.recurrence && !task.watch &&
    ['qq_owner_private', 'workspace_dialog_confirmed'].includes(task.authorization?.source) &&
    task.authorization.explicit === true && !task.authorization.revoked &&
    task.authorization.scope === 'this_item' && task.authorization.granted_by === 'user' &&
    /^owner:[1-9]\d*$/.test(task.owner) && task.target_session === 'private:' + task.owner.slice(6);
}

// The paired preview and both writers compare the same clocks. An event
// can have an early alert, or two requested times can share a quiet-hours
// release. Do not turn either case into two notifications for one goal.
export function reminderConflict(rows, candidate) {
  return rows.find(task => task.id !== candidate.id && /^c_[a-f0-9]{16}$/.test(task.id) &&
    task.owner === candidate.owner && task.target_session === candidate.target_session &&
    !TERMINAL.has(task.status) && task.goal === candidate.goal &&
    !task.watch && !task.recurrence && !task.authorization?.revoked &&
    (task.requested_next_check_at === candidate.requested_next_check_at ||
      task.next_check_at === candidate.next_check_at ||
      (task.event_at ?? task.requested_next_check_at) === (candidate.event_at ?? candidate.requested_next_check_at)));
}

// An advance notice changes only the delivery clock, never the task identity
// or notification budget. Keep a separate event clock for later corrections.
function validEventClock(task, at, now) {
  const due = task.requested_next_check_at;
  return ownerOneOff(task) && task.authorization.source === 'workspace_dialog_confirmed' &&
    Number.isSafeInteger(at) && at <= 253402300799999 && task.next_check_at === due && due > now &&
    at > due && at - due <= 86400000 && (at - due) % 60000 === 0;
}

function normalizeBudget(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return {
    optionalCarePerDay: Math.max(1, Math.floor(num(raw.optionalCarePerDay, 1))),
    explicitReminders: Math.max(1, Math.floor(num(raw.explicitReminders, 1))),
    explicitRemindersSent: Math.max(0, Math.floor(num(raw.explicitRemindersSent, 0)))
  };
}

/**
 * 完成证据只认两类：用户确认、工具回执。
 * 模型自述（model_claim / assistant_claim）明确拒绝，并计入拒绝次数。
 */
function normalizeCompletionEvidence(evidence, at) {
  const raw = evidence && typeof evidence === 'object' ? evidence : {};
  if (raw.source === 'user_confirmation') {
    const messageId = str(raw.message_id);
    const confirmedBy = str(raw.confirmed_by);
    if (!messageId && !confirmedBy && !str(raw.note)) return null;
    return { type: 'user_confirmation', at, message_id: messageId || null, confirmed_by: confirmedBy || null, note: str(raw.note) || null };
  }
  if (raw.source === 'tool_receipt') {
    const receiptId = str(raw.receipt_id ?? raw.receipt);
    if (!receiptId) return null;
    return { type: 'tool_receipt', at, receipt_id: receiptId, tool: str(raw.tool) || null };
  }
  return null;
}

export function commitmentsEnabled(cfg) {
  return cfg?.simulation?.commitments?.enabled === true;
}

export class CommitmentService {
  constructor({
    db,
    transaction = fn => db.transaction(fn),
    jobs,
    outbox = null,
    now = () => Date.now(),
    notify = null,
    quietHours = {},
    privateQuiet = null,
    privateQuotaDelay = null,
    privatePause = null,
    logger = () => {},
    github = () => null,
    verifyReceipt = null,
    hooks = {}
  } = {}) {
    if (!db) throw new Error('CommitmentService 需要 db');
    if (!jobs) throw new Error('CommitmentService 需要 jobs');
    this.db = db;
    this.transaction = transaction;
    this.jobs = jobs;
    this.outbox = outbox;
    this.now = now;
    this.logger = logger;
    this.hooks = hooks;
    this.github = github;
    this.verifyReceipt = verifyReceipt;
    this.quiet = normalizeQuietHours(quietHours);
    this.privateQuiet = privateQuiet;
    this.privateQuotaDelay = privateQuotaDelay;
    this.privatePause = privatePause;
    this.notify = typeof notify === 'function'
      ? notify
      : (outbox && typeof outbox.sendNow === 'function'
        ? (payload) => outbox.sendNow({
          key: payload.target_session,
          kind: 'commitment',
          payload,
          dedupeKey: payload.dedupe_key
        })
        : null);
    if (!this.notify) throw new Error('CommitmentService 需要 notify 或 outbox');
    jobs.register(JOB_TYPE, (job) => this.handleJob(job));
  }

  _prefix(id) { return `${KEY_PREFIX}${id}:`; }
  _scheduleKey(id, version) { return `${KEY_PREFIX}${id}:v${version}`; }

  _latest(id) {
    const job = this.jobs.latestByDedupePrefix(this._prefix(id));
    return job?.type === JOB_TYPE && job.key === id && job.payload?.schema === schemaFor(job.payload?.commitment) &&
      job.payload?.commitment?.id === id ? job.payload.commitment : null;
  }

  _allLatest() {
    // A heavily rescheduled item must never push another item out of the list.
    const rows = this.db.all(
      'SELECT job_key, payload_json FROM jobs WHERE id IN (' +
      'SELECT MAX(id) FROM jobs WHERE type=? GROUP BY job_key) ORDER BY id DESC', JOB_TYPE
    );
    const result = [];
    for (const row of rows) {
      const payload = parseJson(row.payload_json);
      if (payload?.schema === schemaFor(payload?.commitment) && payload.commitment?.id === row.job_key) result.push(payload.commitment);
    }
    return result;
  }

  _writeLatest(id, commitment) {
    const job = this.jobs.latestByDedupePrefix(this._prefix(id));
    if (job?.type !== JOB_TYPE || job.key !== id || job.payload?.commitment?.id !== id) {
      throw new Error('委托状态无法确认，请核对任务记录');
    }
    persistGoalStepChange(this.db, job.payload.commitment, commitment, () => {
      if (this.jobs.updatePayload(job.dedupeKey, { ...job.payload, commitment }) !== 1) {
        throw new Error('委托状态无法确认，请核对任务记录');
      }
    });
  }

  _enqueue(commitment, previous = null) {
    return persistGoalStepChange(this.db, previous, commitment, () => {
      const job = this.jobs.enqueue({
        type: JOB_TYPE, key: commitment.id, payload: { schema: schemaFor(commitment), commitment },
        dedupeKey: this._scheduleKey(commitment.id, commitment.schedule_version),
        runAfter: commitment.next_check_at, maxAttempts: 3
      });
      if ((previous || commitment.watch || isDigest(commitment) || hasGoalSteps(commitment)) &&
          (job.existed || job.state !== 'pending')) throw new Error('委托任务登记冲突');
      return job;
    });
  }

  _scheduleNotice(requestedAt) {
    if (!this.quiet.enabled || !isQuietNow(this.quiet, new Date(requestedAt))) {
      return { effective: requestedAt, warnings: [] };
    }
    const effective = quietEndAt(this.quiet, requestedAt);
    return {
      effective,
      warnings: [{
        code: 'quiet_hours_conflict',
        requested_at: requestedAt,
        effective_at: effective,
        message: `这个时间落在静默时段（${this.quiet.start}–${this.quiet.end}），我会改到 ${hhmm(effective)} 之后再说；如果你想准点提醒，需要先调整静默时段。`
      }]
    };
  }

  _budgetKey(owner, at) {
    return `commitment:optional-care:${owner}:${dayKey(at)}`;
  }

  _optionalBudgetUsed(owner, at = this.now()) {
    const row = this.db.get('SELECT value FROM meta WHERE key = ?', this._budgetKey(owner, at));
    return Math.max(0, Math.floor(num(parseJson(row?.value, {})?.count, 0)));
  }

  _consumeOptionalBudget(owner, at = this.now()) {
    const key = this._budgetKey(owner, at);
    const used = this._optionalBudgetUsed(owner, at);
    this.db.run(
      'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key, JSON.stringify({ count: used + 1, at })
    );
    return used + 1;
  }

  _nextDaySameTime(at) {
    const d = new Date(at);
    d.setDate(d.getDate() + 1);
    const next = d.getTime();
    if (this.quiet.enabled && isQuietNow(this.quiet, new Date(next))) return quietEndAt(this.quiet, next);
    return next;
  }

  _expire(commitment) {
    const now = this.now();
    const version = Number(commitment.schedule_version || 1) + 1;
    const next = {
      ...commitment,
      schedule_version: version,
      status: STATUS.EXPIRED,
      next_check_at: null,
      expired_at: now,
      status_changed_at: now,
      updated_at: now,
      last_outcome: 'expired',
      history: appendHistory(commitment, { type: 'expired', at: now })
    };
    this.transaction(() => this._stopSchedule(commitment, next, '承诺已过期'));
    return next;
  }

  /**
   * 建立承诺。authorization.explicit 必须为 true（明确委托），否则只返回拒绝原因。
   * source_event_id 相同视为同一条消息重放，幂等返回已有事项。
   */
  create(input = {}) {
    const now = this.now();
    const owner = str(input.owner);
    const targetSession = str(input.target_session);
    const goal = str(input.goal);
    const nextCheckAt = num(input.next_check_at);
    if (!owner || !targetSession || !goal) return { created: false, reason: 'missing_fields' };
    if (!Number.isSafeInteger(nextCheckAt) || nextCheckAt <= 0) return { created: false, reason: 'missing_next_check_at' };

    const authorization = normalizeAuthorization(input.authorization);
    if (!authorization.explicit || authorization.revoked) return { created: false, reason: 'not_explicit_delegation' };

    const observing = input.kind === WATCH_KIND;
    const digest = input.kind === DIGEST_KIND;
    if (digest || input.recurrence?.kind === DIGEST_KIND || input.recurrence?.ledger !== undefined || authorization.source === DIGEST_SOURCE) {
      const plan = digestPlan({ first: nextCheckAt, count: input.recurrence?.count, eventId: input.source_event_id });
      if (!digest || !plan || !validDigestPlan(plan, now) || input.watch || input.id ||
          !/^owner:[1-9]\d*$/.test(owner) || targetSession !== 'private:' + owner.slice(6) ||
          authorization.source !== DIGEST_SOURCE || authorization.scope !== 'this_item' || authorization.granted_by !== 'user' ||
          input.expires_at !== plan.expiresAt || goal !== plan.goal || input.recurrence.kind !== DIGEST_KIND ||
          !/^whale-approval:[a-f0-9]{64}$/.test(input.recurrence.ledger) || !/^[a-f0-9]{18}$/.test(input.recurrence.approval) ||
          input.notification_budget?.explicitReminders !== plan.count || input.notification_budget.explicitRemindersSent) {
        return { created: false, reason: 'invalid_digest' };
      }
      if (this.activeDigest(owner, targetSession)) return { created: false, reason: 'digest_exists' };
    }
    if (observing || input.watch || authorization.source === 'qq_github_confirmed') {
      if (!observing || input.recurrence || authorization.source !== 'qq_github_confirmed' ||
          authorization.scope !== 'this_item' || !/^owner:[1-9]\d*$/.test(owner) ||
          targetSession !== 'private:' + owner.slice(6) || !/^[a-f0-9]{18}$/.test(input.watch?.approval) ||
          !/^whale-approval:[a-f0-9]{64}$/.test(input.watch.ledger) ||
          !(input.expires_at > now && input.expires_at <= now + 30 * 86400000) ||
          !validWatchPlan({ kind: WATCH_KIND, version: 3, goal, watch: input.watch, first: input.expires_at,
            eventId: input.source_event_id, count: input.notification_budget?.explicitReminders })) {
        return { created: false, reason: 'invalid_watch' };
      }
    }
    const kind = digest ? DIGEST_KIND : observing ? WATCH_KIND : input.kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP
      ? COMMITMENT_KIND.OPTIONAL_FOLLOWUP
      : COMMITMENT_KIND.EXPLICIT_REMINDER;
    if (kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP && !authorization.allow_optional_care) {
      return { created: false, reason: 'optional_care_not_authorized' };
    }

    const repeat = input.recurrence;
    const weekly = repeat?.kind === 'weekly';
    const desktopDaily = authorization.source === 'dsh_daily_confirmed';
    if (desktopDaily && (repeat?.kind !== 'daily' || !consumeDesktopDaily(input, this.db))) {
      return { created: false, reason: 'invalid_recurrence' };
    }
    const stepped = input.steps !== undefined;
    const desktopWeekly = authorization.source === TRACK_SOURCE;
    if (desktopWeekly && (!stepped || !weekly || nextCheckAt <= now || !consumeTrack(input, this.db))) {
      return { created: false, reason: 'invalid_recurrence' };
    }
    if (stepped && (!weekly || !validGoalSteps(input.steps) || !/^owner:[1-9]\d*$/.test(owner) ||
        targetSession !== 'private:' + owner.slice(6) || input.id || authorization.granted_by !== 'user' ||
        authorization.scope !== 'this_item' || typeof input.source_event_id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.source_event_id))) return { created: false, reason: 'invalid_steps' };
    if (weekly && (!str(input.acceptance_condition) || str(input.acceptance_condition).length > 120)) return { created: false, reason: 'invalid_acceptance' };
    if (!digest && repeat && (!['daily', 'weekly'].includes(repeat.kind) || !Number.isInteger(repeat.count) || repeat.count < 2 ||
        repeat.count > (weekly ? 26 : 31) || kind !== COMMITMENT_KIND.EXPLICIT_REMINDER ||
        (!desktopDaily && !desktopWeekly && authorization.source !== (weekly ? 'qq_weekly_confirmed' : 'qq_daily_confirmed')) ||
        !/^[a-f0-9]{18}$/.test(repeat.approval) || repeat.count !== input.notification_budget?.explicitReminders)) {
      return { created: false, reason: 'invalid_recurrence' };
    }
    const sourceEventId = str(input.source_event_id) || null;
    const customId = str(input.id);
    if (customId && !/^[A-Za-z0-9_-]{1,64}$/.test(customId)) return { created: false, reason: 'invalid_id' };
    const id = customId || (sourceEventId
      ? `c_${hashId(owner, targetSession, sourceEventId)}`
      : `c_${crypto.randomBytes(8).toString('hex')}`);

    const existing = this.get(id);
    if (existing) return { created: false, reason: 'duplicate', commitment: existing };
    if (stepped && existingSteps(this.db, id, repeat.approval)) return { created: false, reason: 'duplicate' };

    let first = nextCheckAt;
    let notice = observing ? { effective: first, warnings: [] } : this._scheduleNotice(first);
    if (digest && dayKey(notice.effective) === dayKey(now) && digestTaken(this.db, this.outbox, owner, now)) {
      const date = new Date(first);
      first = date.setDate(date.getDate() + 1);
      notice = this._scheduleNotice(first);
    }
    const { effective, warnings } = notice;
    const commitment = {
      id,
      owner,
      target_session: targetSession,
      goal,
      acceptance_condition: digest ? '到期自动结束，可提前取消' : str(input.acceptance_condition) || DEFAULT_ACCEPTANCE,
      source_event_id: sourceEventId,
      ...(stepped && { steps: goalSteps(input.steps) }),
      recurrence: repeat ? { kind: repeat.kind, count: repeat.count, approval: repeat.approval, anchor: nextCheckAt,
        ...(stepped && { stepCount: input.steps.length }),
        ...(digest ? { ledger: repeat.ledger } : {}) } : null,
      authorization,
      next_check_at: effective,
      requested_next_check_at: first,
      expires_at: num(input.expires_at),
      status: observing ? STATUS.WAITING_EXTERNAL : STATUS.ACTIVE,
      ...(observing ? { watch: { ...input.watch, checkedAt: input.watch.at,
        last: { at: input.watch.at, value: input.watch.value }, candidate: null } } : {}),
      status_changed_at: now,
      schedule_version: 1,
      notification_kind: kind,
      notification_budget: normalizeBudget(input.notification_budget),
      evidence: [],
      warnings,
      last_notified_at: null,
      completion_claims_rejected: 0,
      created_at: now,
      updated_at: now,
      last_outcome: 'created',
      history: [{ type: 'created', at: now, kind, requested_next_check_at: nextCheckAt, effective_next_check_at: effective }]
    };

    if (input.event_at !== undefined) {
      if (!validEventClock(commitment, input.event_at, now)) return { created: false, reason: 'invalid_event_time' };
      commitment.event_at = input.event_at;
    }
    if (ownerOneOff(commitment)) {
      const conflict = reminderConflict(this.list(), commitment);
      if (conflict) return { created: false, reason: 'duplicate', commitment: conflict };
    }
    const job = this._enqueue(commitment);
    return { created: true, commitment, job, warnings };
  }

  get(id) {
    return this._latest(str(id));
  }

  list({ status = '' } = {}) {
    const all = this._allLatest();
    return status ? all.filter((c) => c.status === status) : all;
  }

  activeWatch(owner, session, watch) {
    return this.list().find(c => c.watch && c.owner === owner && c.target_session === session &&
      c.watch.metric === watch.metric && c.watch.name.toLowerCase() === watch.name.toLowerCase() &&
      c.expires_at > this.now() && (NOTIFIABLE.has(c.status) || c.status === STATUS.PAUSED));
  }

  activeDigest(owner, session) {
    return this.list().find(c => isDigest(c) && c.owner === owner && c.target_session === session &&
      !TERMINAL.has(c.status) && c.expires_at > this.now());
  }

  digestDelay(task) {
    return isDigest(task) ? digestDelay(task, this.now()) : 0;
  }

  privateNotificationDelay(task, claim = null) {
    if (!(isDigest(task) ||
        (task.watch && task.notification_kind === WATCH_KIND) ||
        task.notification_kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP)) return 0;
    const now = this.now();
    if (this.privatePause) {
      // Only an explicit absence of a saved pause permits the other gates.
      // The temporary desktop editing grant is independent of this setting.
      let paused;
      try { paused = this.privatePause(task); } catch { /* An unreadable pause is a temporary hold. */ }
      if (paused !== null) return Math.max(1, Math.min(60000, (task.expires_at ?? Infinity) - now));
    }
    const window = this.privateQuiet ? privateQuietWindow(() => this.privateQuiet(task), now) : { active: false };
    if (window && !window.active) {
      const delay = this.privateQuotaDelay?.(task, claim) ?? 0;
      return delay ? Math.max(1, Math.min(delay, (task.expires_at ?? Infinity) - now)) : 0;
    }
    // Preserve the requested schedule and version. A changed rule or a
    // repaired record can unblock the same job without a new task or receipt.
    return Math.max(1, Math.min(60000, (task.expires_at ?? Infinity) - now,
      window ? quietEndAt(window, now) - now : Infinity));
  }

  claimDigestDelivery(item, beforeClaim = null) {
    if (item?.payload?.kind !== DIGEST_KIND) return false;
    // The caller already checked the original row. A midnight rollover
    // while rendering is a temporary hold, not a rejected subscription.
    return this.transaction(() => (!beforeClaim || beforeClaim() === true) &&
      this.matchesDelivery(item) && claimDigest(this.db, this.outbox, item, this.now()));
  }

  // A sent but unsettled notification still belongs to this schedule.
  // Moving it to a new version could cause a second delivery after restart.
  deliveryInProgress(task) {
    if (!NOTIFIABLE.has(task.status)) return false;
    const delivery = this.outbox?.findByDedupe?.(this._notification(task).dedupe_key);
    // Closing an uncertain outbox row is not evidence of non-delivery.
    // Allow cancellation, but never re-arm that same one-off via a move.
    if (ownerOneOff(task) && delivery?.state === 'cancelled' &&
        (delivery.sentAt != null || delivery.result != null || delivery.lockedUntil != null ||
         String(delivery.lastError).startsWith('原投递结果未知，'))) return true;
    return !!delivery && (!!delivery.receiptConflict || !['pending', 'cancelled'].includes(delivery.state));
  }

  _changeSchedule(current, write) {
    // Direct callers may not hold the command transaction. Compare the whole
    // stored snapshot under the write lock: audit updates can share a version
    // and timestamp with the original, and another job may now be latest.
    return this.transaction(() => {
      if (JSON.stringify(this.get(current.id)) !== JSON.stringify(current)) {
        return { ok: false, reason: 'changed' };
      }
      return write();
    });
  }

  reschedule(id, { next_check_at, event_at, reason = '', actor = 'user', automatic = false } = {}) {
    const current = this.get(id);
    if (!current) return { ok: false, reason: 'not_found' };
    if (this.goalStepView(current)?.invalid) return { ok: false, reason: 'step_unavailable' };
    if (isDigest(current)) {
      if (reason !== digestResume || current.status !== STATUS.PAUSED || !validDigestGrant(this.db, current) ||
          next_check_at !== nextDigestAt(current, this.now())) return { ok: false, reason: 'digest_fixed_schedule' };
      reason = 'resumed';
      automatic = true;
    }
    if (TERMINAL.has(current.status)) return { ok: false, reason: `terminal:${current.status}` };
    if (this.deliveryInProgress(current)) return { ok: false, reason: 'delivery_in_progress' };
    const requested = num(next_check_at);
    if (!Number.isSafeInteger(requested) || requested <= 0) return { ok: false, reason: 'missing_next_check_at' };
    if (!canTransition(current.status, STATUS.ACTIVE)) {
      return { ok: false, reason: `cannot_reschedule:${current.status}` };
    }

    const now = this.now();
    const version = Number(current.schedule_version || 1) + 1;
    if (current.watch && (requested <= now || requested >= current.expires_at ||
        ![STATUS.PAUSED, STATUS.WAITING_EXTERNAL].includes(current.status) ||
        !validWatchGrant(this.db, current))) return { ok: false, reason: 'invalid_watch_schedule' };
    const notice = current.watch ? { effective: requested, warnings: [] } : this._scheduleNotice(requested);
    const { warnings } = notice;
    const effective = notice.effective;
    if (isDigest(current) && effective >= current.expires_at) return { ok: false, reason: 'digest_fixed_schedule' };
    const next = {
      ...current,
      schedule_version: version,
      status: current.watch ? STATUS.WAITING_EXTERNAL : STATUS.ACTIVE,
      ...(current.watch ? { watch: { ...current.watch, candidate: null } } : {}),
      status_changed_at: now,
      next_check_at: effective,
      paused_until_resume: null,
      ...(automatic || !current.recurrence ? {} : { recurrence: { ...current.recurrence, anchor: requested } }),
      requested_next_check_at: requested,
      updated_at: now,
      last_outcome: automatic ? `rescheduled:${reason || 'auto'}` : 'rescheduled',
      warnings: [...(current.warnings || []), ...warnings].slice(-10),
      history: appendHistory(current, {
        type: 'rescheduled', at: now, reason, actor, automatic,
        requested_next_check_at: requested, effective_next_check_at: effective
      })
    };

    if (event_at !== undefined) {
      if (actor !== 'user' || automatic || current.status !== STATUS.ACTIVE || !validEventClock(next, event_at, now)) {
        return { ok: false, reason: 'invalid_event_time' };
      }
      next.event_at = event_at;
    } else if (!automatic && requested !== current.requested_next_check_at) {
      // A new absolute time from another authorized surface replaces the
      // old schedule. A quiet-hours delay or a plain resume keeps its event.
      delete next.event_at;
    }
    const manualReminder = !automatic && ownerOneOff(current);
    if (manualReminder && current.status === STATUS.ACTIVE && current.requested_next_check_at === requested &&
        current.next_check_at === effective && next.event_at === current.event_at) {
      return { ok: true, already: true, commitment: current, warnings: [] };
    }
    return this._changeSchedule(current, () => {
      if (this.deliveryInProgress(current)) return { ok: false, reason: 'delivery_in_progress' };
      if (manualReminder) {
        const conflict = reminderConflict(this.list(), next);
        if (conflict) return { ok: false, reason: 'duplicate', commitment: conflict };
      }
      this._retirePendingReminder(current);
      this.jobs.cancelByDedupePrefix(this._prefix(id), '旧调度版本已失效（改期）');
      const job = this._enqueue(next, current);
      return { ok: true, commitment: next, job, warnings };
    });
  }

  pause(id, { actor = 'user' } = {}) {
    const current = this.get(id);
    if (!current) return { ok: false, reason: 'not_found' };
    if (this.goalStepView(current)?.invalid) return { ok: false, reason: 'step_unavailable' };
    if (current.status === STATUS.PAUSED) return { ok: true, already: true, commitment: current };
    if (!NOTIFIABLE.has(current.status)) return { ok: false, reason: 'not_active' };
    if (this.deliveryInProgress(current)) return { ok: false, reason: 'delivery_in_progress' };
    const now = this.now();
    if (isDigest(current) && (now >= current.expires_at || current.next_check_at >= current.expires_at ||
        !validDigestGrant(this.db, current))) return { ok: false, reason: 'invalid_digest' };
    const next = {
      ...current, schedule_version: current.schedule_version + 1, status: STATUS.PAUSED,
      paused_until_resume: current.next_check_at, next_check_at: null, updated_at: now,
      status_changed_at: now, last_outcome: 'paused',
      history: appendHistory(current, { type: 'paused', at: now, actor }),
    };
    return this._changeSchedule(current, () => {
      if (this.deliveryInProgress(current)) return { ok: false, reason: 'delivery_in_progress' };
      if (!current.watch && !isDigest(current)) {
        this._stopSchedule(current, next, '已暂停');
        return { ok: true, commitment: next };
      }
      this.jobs.cancelByDedupePrefix(this._prefix(id), '已暂停');
      // Pausing does not extend a grant. This job only records expiry.
      if (current.watch) next.watch = { ...current.watch, candidate: null };
      next.paused_until_resume = null;
      const queued = this.jobs.enqueue({
        type: JOB_TYPE, key: id, payload: { schema: schemaFor(next), commitment: next },
        dedupeKey: this._scheduleKey(id, next.schedule_version), runAfter: next.expires_at, maxAttempts: 3,
      });
      if (queued.existed || queued.state !== 'pending') throw new Error('委托暂停冲突');
      return { ok: true, commitment: next };
    });
  }

  resume(id, { next_check_at, actor = 'user' } = {}) {
    const current = this.get(id);
    if (current?.status !== STATUS.PAUSED) return { ok: false, reason: 'not_paused' };
    if (isDigest(current)) {
      const next = nextDigestAt(current, this.now());
      if (next_check_at != null || !next) return { ok: false, reason: 'digest_fixed_schedule' };
      return this.reschedule(id, { next_check_at: next, reason: digestResume, actor });
    }
    const due = next_check_at ?? (current.watch ? this.now() + 1000 : current.paused_until_resume);
    if (!Number.isSafeInteger(due) || due <= this.now()) return { ok: false, reason: 'new_time_required' };
    return this.reschedule(id, { next_check_at: due, reason: 'resumed', actor });
  }

  // A due job may already have staged a notification while offline. Retire
  // only its exact untouched envelope in the schedule change transaction.
  // Never relabel claimed, attempted, damaged or unresolved deliveries.
  _retirePendingReminder(task) {
    if (!ownerOneOff(task)) return;
    const payload = this._notification(task);
    this.db.run(
      "UPDATE outbox SET state='cancelled', updated_at=?, last_error='提醒排程已停止' " +
      "WHERE kind='commitment' AND key=? AND dedupe_key=? AND payload_json=? AND state='pending' AND attempts=0 " +
      "AND locked_until IS NULL AND sent_at IS NULL AND result_json IS NULL",
      this.now(), task.target_session, payload.dedupe_key, JSON.stringify(payload)
    );
  }

  // The caller holds the transaction for both the old envelope and the job.
  _stopSchedule(current, next, reason) {
    this._retirePendingReminder(current);
    this._writeLatest(current.id, next);
    return this.jobs.cancelByDedupePrefix(this._prefix(current.id), reason);
  }

  cancel(id, { reason = '', actor = 'user' } = {}) {
    const current = this.get(id);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.status === STATUS.CANCELLED) return { ok: true, already: true, commitment: current };
    if (current.status === STATUS.DONE) return { ok: false, reason: 'already_done' };
    if (TERMINAL.has(current.status)) return { ok: false, reason: `terminal:${current.status}` };
    if (!canTransition(current.status, STATUS.CANCELLED)) return { ok: false, reason: `cannot_cancel:${current.status}` };

    const now = this.now();
    const version = Number(current.schedule_version || 1) + 1;
    const next = {
      ...current,
      schedule_version: version,
      status: STATUS.CANCELLED,
      status_changed_at: now,
      next_check_at: null,
      paused_until_resume: null,
      cancelled_at: now,
      updated_at: now,
      last_outcome: 'cancelled',
      cancellation: { reason: str(reason) || null, by: actor, at: now },
      history: appendHistory(current, { type: 'cancelled', at: now, reason, actor })
    };
    return this._changeSchedule(current, () => {
      const cancelledJobs = this._stopSchedule(current, next, '承诺已取消');
      return { ok: true, commitment: next, cancelledJobs };
    });
  }

  /**
   * 完成。evidence 只接受 user_confirmation / tool_receipt；
   * 模型自述会记一次 completion_claims_rejected，事项保持原状态。
   */
  complete(id, { evidence = null, actor = 'user' } = {}) {
    const current = this.get(id);
    if (!current) return { ok: false, reason: 'not_found' };
    if (isDigest(current)) return { ok: false, reason: 'digest_cancel_only' };
    const steps = this.goalStepView(current);
    if (steps && (steps.invalid || steps.accepted !== steps.items.length)) return { ok: false, reason: 'steps_incomplete' };
    if (current.status === STATUS.DONE) return { ok: true, already: true, commitment: current };
    if (TERMINAL.has(current.status)) return { ok: false, reason: `terminal:${current.status}` };
    if (!canTransition(current.status, STATUS.DONE)) return { ok: false, reason: `cannot_complete:${current.status}` };

    const now = this.now();
    if (steps && !canFinishSteps(current, evidence, now)) return { ok: false, reason: 'step_unavailable' };
    const normalized = normalizeCompletionEvidence(evidence, now);
    if (!normalized) {
      const rejected = {
        ...current,
        updated_at: now,
        completion_claims_rejected: Math.max(0, Number(current.completion_claims_rejected) || 0) + 1,
        last_outcome: 'completion_rejected_missing_evidence',
        history: appendHistory(current, { type: 'completion_rejected', at: now, actor, evidence_source: evidence?.source ?? null })
      };
      return this._changeSchedule(current, () => {
        this._writeLatest(id, rejected);
        return { ok: false, reason: 'evidence_required', commitment: rejected };
      });
    }

    const version = Number(current.schedule_version || 1) + 1;
    const next = {
      ...current,
      schedule_version: version,
      status: STATUS.DONE,
      status_changed_at: now,
      next_check_at: null,
      completed_at: now,
      completed_by: actor,
      updated_at: now,
      last_outcome: 'done',
      evidence: [...(current.evidence || []), normalized],
      history: appendHistory(current, { type: 'done', at: now, actor, evidence_type: normalized.type })
    };
    return this._changeSchedule(current, () => {
      this._stopSchedule(current, next, '承诺已完成');
      return { ok: true, commitment: next };
    });
  }

  goalStepView(task) {
    return checkedGoalStepView(this.db, task);
  }

  step(id, input = {}) {
    return this.transaction(() => {
      const task = this.get(id);
      const view = this.goalStepView(task);
      if (!view || view.invalid || input?.owner !== task.owner) return { ok: false, reason: 'step_unavailable' };
      const at = this.now();
      const result = advanceGoalStep(task, input, at);
      if (!result.ok) return result;
      const next = { ...task, steps: result.steps, updated_at: at,
        history: appendHistory(task, { type: 'step_' + input.action, step: input.step, at, actor: 'user' }) };
      this._writeLatest(id, next);
      return { ok: true, commitment: next, ...(result.revision && { revision: result.revision }) };
    });
  }

  recordProgress(id, { owner, eventId, note } = {}) {
    const text = str(note);
    if (!text || text.length > 200 || !/^[a-f0-9]{64}$/.test(eventId)) return { ok: false };
    return this.transaction(() => {
      const task = this.get(id);
      if (!task || task.owner !== owner || task.authorization?.revoked || task.recurrence?.kind !== 'weekly' ||
          !['qq_weekly_confirmed', TRACK_SOURCE].includes(task.authorization?.source) || TERMINAL.has(task.status) ||
          this.goalStepView(task)?.invalid) return { ok: false };
      const updates = task.progress || [];
      if (updates.some(item => item.eventId === eventId)) return { ok: true, commitment: task };
      const at = this.now();
      const next = { ...task, updated_at: at,
        progress: [...updates, { at, eventId, note: text }].slice(-12),
        history: appendHistory(task, { type: 'progress', at, actor: 'user' }) };
      this._writeLatest(id, next);
      return { ok: true, commitment: next };
    });
  }

  markWaitingExternal(id, { note = '', actor = 'system' } = {}) {
    const current = this.get(id);
    if (!current || !NOTIFIABLE.has(current.status)) return { ok: false, reason: 'not_waitable' };
    const now = this.now();
    const next = {
      ...current,
      status: STATUS.WAITING_EXTERNAL,
      status_changed_at: now,
      updated_at: now,
      last_outcome: 'waiting_external',
      evidence: [...(current.evidence || []), { type: 'external_wait', at: now, note: str(note) || null, actor }],
      history: appendHistory(current, { type: 'waiting_external', at: now, note, actor })
    };
    this._writeLatest(id, next);
    return { ok: true, commitment: next };
  }

  watchReadiness(task) {
    if (!task.watch || !NOTIFIABLE.has(task.status) || this.now() >= task.expires_at ||
        !validWatchGrant(this.db, task)) return 'stale';
    return watchDelivery(task, this.github, this.now());
  }

  _watchBlocked(task) {
    const at = this.now();
    const next = { ...task, next_check_at: null, status: STATUS.BLOCKED, status_changed_at: at,
      updated_at: at, last_outcome: 'watch_revoked',
      history: appendHistory(task, { type: 'watch_revoked', at }) };
    this._writeLatest(task.id, next);
    return next.last_outcome;
  }

  _waitForWatch(task, sample, quietUntil) {
    const at = this.now();
    const due = Math.min(task.expires_at, quietUntil || at + pollInterval);
    const reason = quietUntil ? 'watch_quiet' : sample ? 'watch_checked' : 'watch_unavailable';
    // Reuse this job's lease. An unchanged count never consumes a notification
    // or a retry, and does not create another job version.
    const watch = { ...task.watch, candidate: null };
    if (sample) watch.checkedAt = Math.max(watch.checkedAt, sample.at);
    this._writeLatest(task.id, { ...task, watch, next_check_at: due, last_outcome: reason,
      updated_at: at });
    return { retryAfterMs: Math.max(1000, due - at) };
  }

  _prepareWatch(task, at) {
    if (!validWatchGrant(this.db, task)) return this._watchBlocked(task);
    const change = readObservation(task, this.github, at);
    if (change?.revoked) return this._watchBlocked(task);
    if (!change || change.at <= task.watch.checkedAt || change.value === task.watch.last.value) {
      return this._waitForWatch(task, change);
    }
    if (this.quiet.enabled && isQuietNow(this.quiet, new Date(at))) {
      return this._waitForWatch(task, null, quietEndAt(this.quiet, at));
    }
    // Save the exact observation before enqueue. A pending outbox item is
    // checked against this record again at the point of delivery.
    const retryAfterMs = this.privateNotificationDelay(task);
    if (retryAfterMs) return { retryAfterMs };
    this._writeLatest(task.id, { ...task, watch: { ...task.watch, candidate: change },
      updated_at: at, last_outcome: 'watch_changed' });
    return null;
  }

  _nextWatch(notified, at) {
    const candidate = notified.watch.candidate;
    const watch = { ...notified.watch, candidate: null, last: candidate, checkedAt: candidate.at };
    const evidence = [...notified.evidence, { type: 'github_observation', at: candidate.at,
      before: notified.watch.last.value, after: candidate.value, version: notified.schedule_version }];
    const settled = { ...notified, evidence, watch };
    const budget = settled.notification_budget;
    if (budget.explicitRemindersSent >= budget.explicitReminders) {
      this._writeLatest(settled.id, settled);
      return 'notified';
    }
    if (at >= settled.expires_at) {
      this._expire(settled);
      return 'expired';
    }
    const version = settled.schedule_version + 1;
    const due = Math.min(settled.expires_at, at + pollInterval);
    const next = { ...settled, status: STATUS.WAITING_EXTERNAL, schedule_version: version,
      next_check_at: due, requested_next_check_at: due, last_outcome: 'watch_scheduled',
      history: appendHistory(settled, { type: 'watch_scheduled', at, due }) };
    this.transaction(() => {
      this._writeLatest(settled.id, settled);
      const queued = this.jobs.enqueue({
        type: JOB_TYPE, key: next.id, payload: { schema: WATCH_SCHEMA, commitment: next },
        dedupeKey: this._scheduleKey(next.id, version), runAfter: due, maxAttempts: 3,
      });
      if (queued.existed || queued.state !== 'pending') throw new Error('项目关注调度冲突');
    });
    return 'watch_scheduled';
  }

  _notification(beforeSend) {
    const kind = beforeSend.notification_kind;
    const version = Number(beforeSend.schedule_version || 1);
    if (isDigest(beforeSend)) return {
      type: 'commitment_notification', kind: DIGEST_KIND, commitment_id: beforeSend.id,
      owner: beforeSend.owner, target_session: beforeSend.target_session, text: DIGEST_PLACEHOLDER,
      dedupe_key: this._prefix(beforeSend.id) + 'notify:v' + version
    };
    return {
      type: 'commitment_notification',
      kind,
      commitment_id: beforeSend.id,
      owner: beforeSend.owner,
      target_session: beforeSend.target_session,
      goal: beforeSend.goal,
      acceptance_condition: beforeSend.acceptance_condition,
      text: beforeSend.watch ? watchNotice(beforeSend) : beforeSend.recurrence?.kind === 'weekly'
        ? '这周「' + beforeSend.goal + '」有什么进展？验收条件为' + beforeSend.acceptance_condition +
          '。\n可以回复“记录进展 ' + beforeSend.id + ' 进展内容”或“完成委托 ' + beforeSend.id + '”。'
        : kind === COMMITMENT_KIND.EXPLICIT_REMINDER
        ? `你让我跟一下「${beforeSend.goal}」，现在提醒你一次。`
        : `之前提过「${beforeSend.goal}」，现在方便说下进展吗？不方便就先放着。`,
      dedupe_key: `${KEY_PREFIX}${beforeSend.id}:notify:v${version}`
    };
  }

  matchesDelivery(item) {
    const p = item?.payload;
    if (!p?.commitment_id || item.kind !== 'commitment') return false;
    const task = this.get(p.commitment_id);
    if (!task || task.authorization?.explicit !== true || task.authorization.revoked ||
        !NOTIFIABLE.has(task.status) || item.key !== task.target_session ||
        !Number.isSafeInteger(task.next_check_at) || task.next_check_at > this.now() ||
        (task.expires_at && task.expires_at <= this.now())) return false;
    if (task.notification_kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP && !task.authorization.allow_optional_care) return false;
    if (task.notification_kind === WATCH_KIND && (!task.watch || this.watchReadiness(task) !== 'ready')) return false;
    if (this.goalStepView(task)?.invalid) return false;
    const expected = this._notification(task);
    if (isDigest(task)) {
      const now = this.now();
      const job = this.jobs.latestByDedupePrefix(this._prefix(task.id));
      if (task.status !== STATUS.ACTIVE || !validDigestGrant(this.db, task) ||
          job?.dedupeKey !== this._scheduleKey(task.id, task.schedule_version) ||
          !['pending', 'running'].includes(job.state) || task.next_check_at < task.recurrence.anchor ||
          task.next_check_at >= task.expires_at || task.updated_at > now || digestDelay(task, now) ||
          digestTaken(this.db, this.outbox, task.owner, now) || Object.keys(expected).length !== Object.keys(p).length) return false;
    }
    return item.dedupeKey === expected.dedupe_key && Object.keys(expected).every(key => expected[key] === p[key]);
  }

  /**
   * jobs handler。执行前依次检查：版本、状态、授权、过期、预算、静默；
   * 通知前（以及 await 之后）再读一次状态，取消/改期与发送并发时不会发出旧动作。
   */
  async handleJob(job) {
    const snapshot = job?.payload?.commitment;
    if (!snapshot?.id) return 'invalid_job';
    const latest = this._latest(snapshot.id);
    if (!latest) return 'missing_commitment';

    const expectedKey = this._scheduleKey(latest.id, latest.schedule_version);
    if (job.dedupeKey !== expectedKey || Number(snapshot.schedule_version) !== Number(latest.schedule_version)) {
      return 'stale_version';
    }
    const digest = isDigest(latest);
    if (digest && (job.payload.schema !== DIGEST_SCHEMA || !isDigest(snapshot))) return 'invalid_job';
    if ((latest.watch || digest) && latest.status === STATUS.PAUSED && this.now() >= latest.expires_at) {
      this._expire(latest);
      return 'expired';
    }
    if (!NOTIFIABLE.has(latest.status)) return `skipped:${latest.status}`;
    if (latest.authorization?.revoked || latest.authorization?.explicit !== true) return 'not_authorized';
    if (this.goalStepView(latest)?.invalid) return 'invalid_steps';

    // Settle a durable notification before considering a deferral. Moving the
    // job first would detach its receipt and allow the same reminder twice.
    const observed = this.outbox?.findByDedupe?.(this._notification(latest).dedupe_key);
    const now = this.now();
    if (observed?.state !== 'sent' && !(latest.watch && ['uncertain', 'sending'].includes(observed?.state)) && latest.expires_at && now >= latest.expires_at) {
      this._expire(latest);
      return 'expired';
    }

    if (!observed && latest.next_check_at > now) return { retryAfterMs: latest.next_check_at - now };
    const kind = latest.notification_kind;
    if (digest) {
      if (latest.status !== STATUS.ACTIVE || !validDigestGrant(this.db, latest) || latest.updated_at > now ||
          !Number.isSafeInteger(latest.next_check_at) || latest.next_check_at < latest.recurrence.anchor) return 'invalid_digest';
      if (!observed) {
        const delay = digestDelay(latest, now);
        if (delay > 0) return { retryAfterMs: delay };
        if (digestTaken(this.db, this.outbox, latest.owner, now)) {
          const next = new Date(now);
          next.setHours(24, 0, 0, 0);
          return { retryAfterMs: Math.max(1, Math.min(next.getTime(), latest.expires_at) - now) };
        }
      }
    }
    if (latest.watch || kind === WATCH_KIND) {
      if (!latest.watch || kind !== WATCH_KIND) return this._watchBlocked(latest);
      if (!observed) {
        const result = this._prepareWatch(latest, now);
        if (result) return result;
      }
    }
    if (kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP) {
      if (latest.authorization?.allow_optional_care !== true) return 'optional_not_authorized';
      const optionalCap = Math.max(1, Math.floor(Number(latest.notification_budget?.optionalCarePerDay) || 1));
      if (!observed && this._optionalBudgetUsed(latest.owner, now) >= optionalCap) {
        this.reschedule(latest.id, {
          next_check_at: this._nextDaySameTime(latest.next_check_at || now),
          reason: 'optional_budget_exhausted',
          actor: 'system',
          automatic: true
        });
        return 'deferred_budget';
      }
    } else {
      const budget = latest.notification_budget || {};
      if (Number(budget.explicitRemindersSent || 0) >= Number(budget.explicitReminders || 1)) {
        const stopped = {
          ...latest,
          status: STATUS.WAITING_USER,
          status_changed_at: now,
          updated_at: now,
          last_outcome: 'explicit_budget_exhausted'
        };
        this._writeLatest(latest.id, stopped);
        return 'budget_exhausted';
      }
    }

    // 运行期间刚好进入静默时段：改到静默结束后，不在夜里追加消息。
    if (!observed && !latest.watch && this.quiet.enabled && isQuietNow(this.quiet, new Date(now))) {
      if (digest) return { retryAfterMs: Math.min(quietEndAt(this.quiet, now), latest.expires_at) - now };
      this.reschedule(latest.id, {
        next_check_at: quietEndAt(this.quiet, now),
        reason: 'quiet_hours',
        actor: 'system',
        automatic: true
      });
      return 'deferred_quiet';
    }

    if (typeof this.hooks.beforeNotify === 'function') {
      await this.hooks.beforeNotify({ commitment: latest });
    }

    // 并发窗口后复核：版本、状态、任务行都必须仍然有效。
    const beforeSend = this._latest(latest.id);
    const row = this.db.get('SELECT state FROM jobs WHERE id = ? AND dedupe_key = ? AND type = ?', Number(job.id), expectedKey, JOB_TYPE);
    if (!beforeSend
      || Number(beforeSend.schedule_version) !== Number(latest.schedule_version)
      || !NOTIFIABLE.has(beforeSend.status)) {
      return 'cancelled_before_send';
    }
    if (!row || !['pending', 'running'].includes(row.state)) return 'cancelled_before_send';

    const version = beforeSend.schedule_version;
    const payload = this._notification(beforeSend);
    const receipt = observed ?? this.outbox?.findByDedupe?.(payload.dedupe_key);
    if (digest && !receipt && !this.matchesDelivery({
      kind: 'commitment', key: beforeSend.target_session, dedupeKey: payload.dedupe_key, payload
    })) return 'invalid_digest';
    // Existing outbox entries, including a sent notification recovered on
    // restart, must take the normal receipt path even after quiet hours begin.
    if (!receipt) {
      const retryAfterMs = this.privateNotificationDelay(beforeSend);
      if (retryAfterMs) return { retryAfterMs };
    }
    const matches = row => row?.state === 'sent' && !row.receiptConflict &&
      row.dedupeKey === payload.dedupe_key && row.key === payload.target_session &&
      row.kind === 'commitment' && Object.keys(payload).every(key => row.payload?.[key] === payload[key]);
    const result = receipt ? { state: receipt.state, ok: matches(receipt) } : await this.notify(payload);

    // notify 期间又发生取消/改期：不覆盖新状态，但不把这次通知当成失败重试。
    const afterSend = this._latest(latest.id);
    if (!afterSend
      || Number(afterSend.schedule_version) !== version
      || afterSend.status !== beforeSend.status) {
      return 'notified_but_state_changed';
    }

    if (result?.state === 'pending' || result?.state === 'sending') {
      // The outbox is the only sender. Poll the same dedupe key for a receipt.
      return { retryAfterMs: 30000 };
    }
    // Reconcile the actual outbox receipt even when this attempt is a
    // recovery after a restart. A terminal flag alone is not delivery evidence.
    const proof = (digest || this.verifyReceipt) && result?.ok === true
      ? receipt ?? this.outbox?.findByDedupe?.(payload.dedupe_key) : null;
    if (result?.ok !== true || (result.state != null && result.state !== 'sent') ||
        (digest && (!matches(proof) || Object.keys(proof.payload).length !== Object.keys(payload).length ||
          !validDigestGrant(this.db, afterSend) || !digestReceiptMatches(this.db, afterSend, proof, this.now()))) ||
        (this.verifyReceipt && (!matches(proof) || !this.verifyReceipt(proof, beforeSend, this.now())))) {
      const failedAt = this.now();
      const reason = result?.state === 'dead' ? 'delivery_failed' : 'delivery_unconfirmed';
      this._writeLatest(latest.id, {
        ...afterSend, status: STATUS.BLOCKED, status_changed_at: failedAt, updated_at: failedAt,
        next_check_at: null, last_outcome: reason,
        history: appendHistory(afterSend, { type: reason, at: failedAt }),
      });
      return reason;
    }
    const settledAt = this.now();
    const sentAt = this.verifyReceipt ? proof.sentAt : settledAt;
    if (kind === COMMITMENT_KIND.OPTIONAL_FOLLOWUP) this._consumeOptionalBudget(afterSend.owner, sentAt);
    const budget = normalizeBudget(afterSend.notification_budget);
    if (kind === COMMITMENT_KIND.EXPLICIT_REMINDER || kind === WATCH_KIND || digest) budget.explicitRemindersSent += 1;

    const notified = {
      ...afterSend,
      status: STATUS.WAITING_USER,
      status_changed_at: settledAt,
      next_check_at: null,
      last_notified_at: sentAt,
      updated_at: settledAt,
      last_outcome: 'notified',
      notification_budget: budget,
      evidence: [...(afterSend.evidence || []), {
        type: 'notification',
        kind,
        at: sentAt,
        delivered: true
      }],
      history: appendHistory(afterSend, { type: 'notified', at: sentAt, kind, ok: true })
    };
    if (kind === WATCH_KIND) return this._nextWatch(notified, settledAt);
    const series = afterSend.recurrence;
    if (digest && settledAt >= notified.expires_at) {
      this._expire(notified);
      return 'expired';
    }
    if (digest || (['daily', 'weekly'].includes(series?.kind) && budget.explicitRemindersSent < series.count)) {
      // Schedule at most once per local day. Never catch up missed days in a burst.
      const next = new Date(settledAt);
      const anchor = new Date(series.anchor);
      const days = series.kind === 'weekly' ? (anchor.getDay() - next.getDay() + 7) % 7 || 7 : 1;
      next.setDate(next.getDate() + days);
      next.setHours(anchor.getHours(), anchor.getMinutes(), 0, 0);
      const due = digest ? followingDigest(notified, settledAt, time => this._scheduleNotice(time))
        : this._scheduleNotice(next.getTime());
      const nextVersion = version + 1;
      const scheduled = digest ? 'digest_scheduled' : series.kind + '_scheduled';
      const renewed = {
        ...notified, status: STATUS.ACTIVE, schedule_version: nextVersion,
        next_check_at: due.effective, requested_next_check_at: digest ? due.requested : next.getTime(),
        last_outcome: scheduled, warnings: due.warnings,
        history: appendHistory(notified, { type: scheduled, at: settledAt, due: due.effective }),
      };
      this.transaction(() => {
        this._writeLatest(latest.id, notified);
        this._enqueue(renewed, notified);
      });
      return scheduled;
    }
    this._writeLatest(latest.id, notified);
    return 'notified';
  }

  stats() {
    const all = this._allLatest();
    const byStatus = {};
    let rejected = 0;
    let doneWithoutEvidence = 0;
    for (const c of all) {
      byStatus[c.status] = (byStatus[c.status] || 0) + 1;
      rejected += Math.max(0, Number(c.completion_claims_rejected) || 0);
      if (c.status === STATUS.DONE) {
        const hasEvidence = (c.evidence || []).some((e) => e.type === 'user_confirmation' || e.type === 'tool_receipt');
        if (!hasEvidence) doneWithoutEvidence += 1;
      }
    }
    return {
      total: all.length,
      byStatus,
      completionClaimsRejected: rejected,
      completedWithoutEvidence: doneWithoutEvidence
    };
  }
}

/** 开关默认关闭：只有 cfg.simulation.commitments.enabled === true 才创建实例。 */
export function createCommitmentService({ cfg, ...ports } = {}) {
  if (!commitmentsEnabled(cfg)) return null;
  return new CommitmentService(ports);
}
