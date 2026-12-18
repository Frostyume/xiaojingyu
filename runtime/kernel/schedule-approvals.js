// Durable approvals for bounded local scheduling. Reserve other operations until
// a connector implements its own scoped executor and reconciliation contract.
import { createPendingAction, hashActionArgs, pendingActionUsable, PENDING_ACTION_TTL_MS } from '../control/control-tiers.js';

import { WATCH_KIND, currentPlan, watchSeal } from './project-watch.js';
import { activeStepPlan } from './goal-steps.js';
import { DIGEST_KIND, DIGEST_SOURCE, digestSeal, isDigest } from './today-digest.js';
import { randomBytes } from 'node:crypto';
import { scheduleRoute as routeFor, validSchedulePlan as validPlan, validApprovalId, validApprovalCode,
  desktopDailyReceipt, verifyScheduleReceipt } from './schedule-receipt.js';

const prefix = 'whale-approval:';
const keyFor = (owner, code) => prefix + hashActionArgs({ owner, code });
const scopeFor = (owner, session, plan) => hashActionArgs({ owner, session, route: routeFor(plan) });
const validPrincipal = (owner, session) => /^owner:[1-9]\d*$/.test(owner) && session === 'private:' + owner.slice(6);
const refusal = { ok: false, reason: 'invalid_or_expired' };

// A source label alone cannot authorize a recurring desktop reminder.
// Only the exact input of a verified settlement may pass CommitmentService.
const creating = new WeakMap();
export function consumeDesktopDaily(input, db) {
  return !!db && creating.get(input) === db && creating.delete(input);
}

function createDailyOrWeekly(tasks, input, desktop, db) {
  if (!desktop) return tasks.create(input);
  Object.freeze(input.authorization);
  Object.freeze(input.notification_budget);
  Object.freeze(input.recurrence);
  creating.set(Object.freeze(input), db);
  try {
    const result = tasks.create(input);
    if (result.created && (creating.has(input) || !result.commitment || result.job?.state !== 'pending' ||
        result.job.existed)) throw new Error('桌面委托登记未核实');
    return result;
  }
  finally { creating.delete(input); }
}

function decode(row) {
  try { return JSON.parse(row.value); } catch { return null; }
}

export function createScheduleApprovals(db, now = Date.now, transaction = fn => db.transaction(fn)) {
  // Keep consumed codes reserved, without retaining expired application bodies.
  // Requests are few and notifications share one writer with the command.
  const rows = () => db.all("SELECT key, value FROM meta WHERE key GLOB 'whale-approval:*' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.status')='pending' ELSE 0 END");
  function live(item, key, owner, session, time) {
    const body = item?.body;
    return !!body && validApprovalId(item.id) && validApprovalCode(item.code) && keyFor(owner, item.code) === key &&
      item.status === 'pending' && Number.isSafeInteger(item.createdAt) && item.createdAt <= time &&
      item.expiresAt === item.createdAt + PENDING_ACTION_TTL_MS &&
      body.owner === owner && body.session === session && body.scope === scopeFor(owner, session, body.plan) &&
      validPlan(body.plan, time) && body.plan.first > time &&
      pendingActionUsable(item, { route: routeFor(body.plan), argsHash: hashActionArgs(body), now: time }).ok;
  }
  // Persist an observed deadline. Reading the list may already be inside the
  // command transaction, so use a single conditional write, never nested BEGIN.
  function read(row, key, owner, session, time) {
    const item = decode(row);
    if (item?.status !== 'pending' || item.body?.owner !== owner || item.body.session !== session ||
        !validApprovalCode(item.code) || keyFor(owner, item.code) !== key || !Number.isSafeInteger(time)) return null;
    if (item.expiresAt <= time || item.createdAt + PENDING_ACTION_TTL_MS <= time || item.body.plan?.first <= time) {
      const audit = { status: 'expired', decidedAt: time, id: item.id, argsHash: item.argsHash };
      db.run('UPDATE meta SET value=? WHERE key=? AND value=?', JSON.stringify(audit), key, row.value);
      return null;
    }
    return live(item, key, owner, session, time) ? item : null;
  }
  const pending = (owner, session) => {
    if (!validPrincipal(owner, session)) return [];
    const time = now();
    return rows().map(row => read(row, row.key, owner, session, time)).filter(Boolean);
  };

  function propose(owner, session, plan) {
    if (!validPrincipal(owner, session) || !validPlan(plan, now()) || plan.first <= now()) return refusal;
    const scope = scopeFor(owner, session, plan);
    const body = { scope, owner, session, plan };
    return transaction(() => {
      const other = pending(owner, session);
      const same = other.find(p => p.body?.plan?.eventId === plan.eventId);
      if (same) return same.argsHash === hashActionArgs(body) ? { ok: true, code: same.code, id: same.id } : refusal;
      if (plan.kind === DIGEST_KIND && other.some(p => p.body.plan.kind === DIGEST_KIND)) return { ok: false, reason: 'digest_pending' };
      if (other.length >= 8) return { ok: false, reason: 'too_many' };
      for (let tries = 0; tries < 8; tries++) {
        const detail = createPendingAction({ route: routeFor(plan), body, now: now() });
        const result = db.run('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)',
          keyFor(owner, detail.code), JSON.stringify(detail));
        if (result.changes === 1) return { ok: true, code: detail.code, id: detail.id };
      }
      return { ok: false, reason: 'busy' };
    });
  }

  // Proofs live only in this instance. Public selection ids, copies and QQ
  // codes cannot stand in for the exact preview handed to a desktop grant.
  const proofs = new WeakMap();
  function desktopPreview({ owner, session, outbox, formatTime }) {
    const result = [];
    for (const item of pending(owner, session)) {
      const at = now();
      const receipt = desktopDailyReceipt({ pending: item, outbox, db, at, formatTime });
      if (!receipt) continue;
      const proof = Object.freeze({});
      proofs.set(proof, { owner, session, outbox, formatTime, code: item.code, seen: at, fingerprint: receipt.fingerprint });
      const { goal, count } = item.body.plan;
      result.push({ id: randomBytes(16).toString('hex'), goal, first: receipt.first, count,
        expiresAt: receipt.expiresAt, proof });
    }
    return result.sort((a, b) => a.expiresAt - b.expiresAt);
  }

  function matchesDesktop(entry, item, at) {
    if (!item || at < entry.seen || item.code !== entry.code ||
        item.body.owner !== entry.owner || item.body.session !== entry.session) return false;
    const current = desktopDailyReceipt({ pending: item, outbox: entry.outbox, db, at, formatTime: entry.formatTime });
    if (current?.fingerprint !== entry.fingerprint) return false;
    entry.seen = at;
    return true;
  }

  function desktopCurrent({ owner, session, proof }) {
    const entry = proofs.get(proof);
    if (!entry || owner !== entry.owner || session !== entry.session) return false;
    try {
      const key = keyFor(owner, entry.code);
      const row = db.get('SELECT value FROM meta WHERE key=?', key);
      const at = now();
      if (matchesDesktop(entry, read(row, key, owner, session, at), at)) return true;
    } catch { /* A damaged or unavailable original invalidates this preview. */ }
    proofs.delete(proof);
    return false;
  }

  function desktopDecide({ owner, session, proof, accept, eventId, tasks }) {
    const entry = proofs.get(proof);
    if (!entry || entry.owner !== owner || entry.session !== session || typeof accept !== 'boolean' ||
        (accept && tasks?.db !== db)) return refusal;
    proofs.delete(proof);
    return decide({ owner, session, code: entry.code, accept, eventId, tasks }, entry);
  }

  // The approved operation and consumption share the same SQLite transaction.
  // External I/O is forbidden here. The only operation is a local jobs insert.
  function settle(options) {
    return decide(options, null);
  }
  function decide({ owner, session, code, accept, eventId, tasks, github, digestReceipt, scheduleReceipt }, desktop) {
    if (!validPrincipal(owner, session) || !validApprovalCode(code) || typeof eventId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(eventId)) return refusal;
    const key = keyFor(owner, code);
    return transaction(() => {
      const row = db.get('SELECT value FROM meta WHERE key=?', key);
      const time = now();
      const item = read(row, key, owner, session, time);
      if (!item || item.code !== code || item.body.plan.eventId === eventId) return refusal;
      if (desktop && !matchesDesktop(desktop, item, time)) return refusal;
      const { body } = item, { plan } = body;
      let task = null;
      let conflict = null;
      if (accept === true && !desktop && plan.kind !== DIGEST_KIND &&
          !verifyScheduleReceipt(scheduleReceipt, item, eventId, time, db)) return refusal;
      if (accept === true && plan.kind === 'weekly' && activeStepPlan(tasks, owner, session, plan)) {
        // A desktop decision can land after QQ delivered this proposal.
        // Consume the old code so cancelling the existing task can't revive it.
        conflict = 'track_exists';
      } else if (accept === true && plan.kind === DIGEST_KIND) {
        const { messageId, sentAt, reference } = digestReceipt ?? {};
        if (!(Number.isSafeInteger(messageId) || typeof messageId === 'string') || !/^-?[1-9]\d*$/.test(String(messageId)) ||
            !Number.isSafeInteger(sentAt) || sentAt < item.createdAt || !Number.isSafeInteger(reference) ||
            reference <= sentAt || reference > time) return refusal;
        if (tasks.activeDigest(owner, session)) conflict = 'digest_exists';
        else {
          const result = tasks.create({
            owner, target_session: session, goal: plan.goal, source_event_id: plan.eventId, kind: DIGEST_KIND,
            authorization: { explicit: true, granted_by: 'user', source: DIGEST_SOURCE, scope: 'this_item' },
            next_check_at: plan.first, expires_at: plan.expiresAt,
            recurrence: { kind: DIGEST_KIND, count: plan.count, approval: item.id, ledger: key },
            notification_budget: { explicitReminders: plan.count }
          });
          if (!result.created) return refusal;
          task = result.commitment;
        }
      } else if (accept === true) {
        const observing = plan.kind === WATCH_KIND;
        if (observing && (!github || !currentPlan(plan, github, time))) return { ok: false, reason: 'watch_changed' };
        if (observing && tasks.activeWatch(owner, session, plan.watch)) return { ok: false, reason: 'watch_exists' };
        const result = observing ? tasks.create({
          owner, target_session: session, goal: plan.goal, source_event_id: plan.eventId, kind: WATCH_KIND,
          authorization: { explicit: true, granted_by: 'user', source: 'qq_github_confirmed', scope: 'this_item' },
          acceptance_condition: '在授权期内按同步计数变化提醒，最终由你确认完成。',
          next_check_at: Math.min(time + 1000, plan.first), expires_at: plan.first,
          notification_budget: { explicitReminders: plan.count },
          watch: { ...plan.watch, approval: item.id, ledger: key },
        }) : createDailyOrWeekly(tasks, {
          owner, target_session: session, goal: plan.goal, source_event_id: plan.eventId,
          authorization: { explicit: true, granted_by: 'user', scope: 'this_item',
            source: desktop ? 'dsh_daily_confirmed' : plan.kind === 'weekly' ? 'qq_weekly_confirmed' : 'qq_daily_confirmed' },
          acceptance_condition: plan.acceptance,
          ...(plan.steps && { steps: plan.steps }),
          next_check_at: plan.first, recurrence: { kind: plan.kind || 'daily', count: plan.count, approval: item.id },
          notification_budget: { explicitReminders: plan.count },
        }, desktop, db);
        if (!result.created) return refusal;
        task = result.commitment;
      }
      const audit = {
        status: task ? 'used' : 'rejected', decidedAt: time, id: item.id, eventId,
        scope: body.scope, argsHash: item.argsHash, taskId: task?.id ?? null,
        ...(desktop ? { source: 'dsh_daily_confirmed' } : {}),
        ...(task?.watch ? { watchSeal: watchSeal(task), retainUntil: task.expires_at } : {}),
        ...(isDigest(task) ? { digestSeal: digestSeal(task), retainUntil: task.expires_at } : {}),
      };
      if (db.run('UPDATE meta SET value=? WHERE key=? AND value=?', JSON.stringify(audit), key, row.value).changes !== 1) {
        throw new Error('委托审批状态已变化');
      }
      // A trigger or a slow write can invalidate the original even after a
      // successful update. Throw so the job and decision roll back together.
      if (desktop && (db.get('SELECT value FROM meta WHERE key=?', key)?.value !== JSON.stringify(audit) ||
          (task && (task.authorization.source !== 'dsh_daily_confirmed' ||
            JSON.stringify(tasks.get(task.id)) !== JSON.stringify(task))) ||
          !matchesDesktop(desktop, item, now()))) throw new Error('桌面审批已变化');
      return conflict ? { ok: false, reason: conflict } : { ok: true, task };
    });
  }
  return { propose, settle, pending, desktopPreview, desktopCurrent, desktopDecide };
}
