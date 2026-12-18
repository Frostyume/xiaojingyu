import { createHash } from 'node:crypto';

export const DIGEST_KIND = 'today_digest';
export const DIGEST_SCHEMA = 'commitment/today-digest/v1';
export const DIGEST_SOURCE = 'qq_today_digest_confirmed';
export const DIGEST_PLACEHOLDER = '请在发送前重新核对今日待办总数。';
const goal = '每日待办总数';
const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 253402300799999;
const day = time => {
  const date = new Date(time);
  return date.setHours(0, 0, 0, 0);
};
const tomorrow = time => {
  const date = new Date(day(time));
  return date.setDate(date.getDate() + 1);
};

export function digestPlan({ first, count, eventId } = {}) {
  if (!positive(first) || first % 60000 !== 0 || !Number.isInteger(count) || count < 2 || count > 14 ||
      typeof eventId !== 'string' || !/^[a-f0-9]{64}$/.test(eventId)) return null;
  const end = new Date(day(first));
  const expiresAt = end.setDate(end.getDate() + count);
  if (!positive(expiresAt)) return null;
  return { version: 4, kind: DIGEST_KIND, goal, first, count, eventId, expiresAt };
}

export function validDigestPlan(plan, now) {
  const expected = digestPlan(plan);
  return expected && Object.keys(expected).every(key => plan[key] === expected[key]) &&
    Object.keys(plan).length === Object.keys(expected).length &&
    plan.first > now && plan.first < tomorrow(tomorrow(now));
}

// A damaged digest must not fall back to an ordinary daily reminder.
export function isDigest(task) {
  return task?.notification_kind === DIGEST_KIND || task?.recurrence?.kind === DIGEST_KIND ||
    task?.authorization?.source === DIGEST_SOURCE || task?.recurrence?.ledger !== undefined;
}

function atAnchor(task, time) {
  const anchor = new Date(task.recurrence.anchor);
  const next = new Date(time);
  return next.setHours(anchor.getHours(), anchor.getMinutes(), 0, 0);
}

export function nextDigestAt(task, now) {
  const anchor = task?.recurrence?.anchor;
  if (!isDigest(task) || !positive(now) || !positive(anchor) || !positive(task.expires_at)) return null;
  let next = atAnchor(task, now);
  if (next <= now) next = atAnchor(task, tomorrow(now));
  next = Math.max(anchor, next);
  return next < task.expires_at ? next : null;
}

// Choose by actual delivery date, not by adding one day to the last receipt.
// E.g. a 23:55 subscription can legitimately deliver every morning at 08:30.
export function followingDigest(task, settledAt, notice) {
  let date = day(task.recurrence.anchor);
  const stop = { requested: task.expires_at, effective: task.expires_at, warnings: [] };
  for (let i = 0; i < task.recurrence.count; i++, date = tomorrow(date)) {
    const requested = atAnchor(task, date);
    if (requested <= task.requested_next_check_at) continue;
    const due = notice(requested);
    if (due.effective >= task.expires_at) break;
    if (day(due.effective) > day(task.last_notified_at) && day(due.effective) >= day(settledAt)) {
      return { requested, ...due };
    }
  }
  return stop;
}

// If a pending send slept overnight, wait for today's approved local time.
// An intentional quiet-hours deferral to this morning is already due.
export function digestDelay(task, now) {
  if (!positive(task?.next_check_at) || !positive(task.recurrence?.anchor) || now >= task.expires_at) return 0;
  const scheduled = new Date(task.next_check_at);
  const due = day(task.next_check_at) < day(now)
    ? new Date(now).setHours(scheduled.getHours(), scheduled.getMinutes(), 0, 0)
    : task.next_check_at;
  return Math.max(0, due - now);
}

export function digestSeal(task) {
  const repeat = task.recurrence;
  return createHash('sha256').update(JSON.stringify([
    DIGEST_SCHEMA, task.id, task.owner, task.target_session, task.source_event_id, task.created_at,
    task.goal, task.expires_at, repeat.count, repeat.anchor, repeat.approval, repeat.ledger
  ])).digest('hex');
}

export function validDigestGrant(db, task) {
  const r = task?.recurrence, b = task?.notification_budget, auth = task?.authorization;
  const plan = digestPlan({ first: r?.anchor, count: r?.count, eventId: task?.source_event_id });
  if (!plan || task.notification_kind !== DIGEST_KIND || r.kind !== DIGEST_KIND || task.watch ||
      !/^owner:[1-9]\d*$/.test(task.owner) || task.target_session !== 'private:' + task.owner.slice(6) ||
      !/^whale-approval:[a-f0-9]{64}$/.test(r.ledger) || !/^[a-f0-9]{18}$/.test(r.approval) ||
      auth?.source !== DIGEST_SOURCE || auth.scope !== 'this_item' || auth.granted_by !== 'user' ||
      auth.explicit !== true || auth.revoked !== false || task.goal !== goal || task.expires_at !== plan.expiresAt ||
      !positive(task.created_at) || task.created_at >= plan.first || !positive(task.schedule_version) ||
      b?.explicitReminders !== plan.count || !Number.isInteger(b.explicitRemindersSent) ||
      b.explicitRemindersSent < 0 || b.explicitRemindersSent >= plan.count || !Array.isArray(task.evidence) ||
      task.evidence.length !== b.explicitRemindersSent) return false;
  let previous = 0;
  for (const entry of task.evidence) {
    if (entry?.type !== 'notification' || entry.kind !== DIGEST_KIND || entry.delivered !== true ||
        !positive(entry.at) || entry.at < plan.first || entry.at >= plan.expiresAt || day(entry.at) <= previous) return false;
    previous = day(entry.at);
  }
  const row = db.get('SELECT value FROM meta WHERE key=?', r.ledger);
  if ((task.evidence.at(-1)?.at ?? null) !== task.last_notified_at) return false;
  if (task.status === 'active' && task.next_check_at !== task.expires_at) {
    const requested = task.requested_next_check_at;
    if (!positive(requested) || requested < r.anchor || requested !== atAnchor(task, requested) ||
        !positive(task.next_check_at) || task.next_check_at < requested ||
        task.next_check_at >= task.expires_at || day(task.next_check_at) <= previous) return false;
  }
  let approval;
  try { approval = JSON.parse(row?.value); } catch { return false; }
  return approval?.status === 'used' && approval.taskId === task.id && approval.id === r.approval &&
    approval.retainUntil === task.expires_at && approval.digestSeal === digestSeal(task);
}

// One durable claim per owner, even across cancellation and a new subscription.
// Keep the last claim when a transport result is missing or uncertain.
const marker = owner => 'commitment:today-digest:' + owner;
function lastClaim(db, owner) {
  const row = db.get('SELECT value FROM meta WHERE key=?', marker(owner));
  if (!row) return null;
  try {
    const claim = JSON.parse(row.value);
    if (positive(claim?.at) && positive(claim.id) &&
        /^commitment:c_[a-f0-9]{16}:notify:v[1-9]\d*$/.test(claim.key)) return claim;
  } catch { /* damaged markers block further sends */ }
  return { at: Infinity };
}

export function digestTaken(db, outbox, owner, time) {
  const claim = lastClaim(db, owner);
  if (!claim) return false;
  if (claim.at >= day(time)) return true;
  // A transport started yesterday may have completed only after midnight.
  const receipt = outbox?.findByDedupe?.(claim.key);
  return receipt?.state === 'sending' || receipt?.sentAt >= day(time) ||
    (receipt?.state === 'uncertain' && receipt.updatedAt >= day(time));
}

export function claimDigest(db, outbox, item, now) {
  if (!positive(item?.id) || !positive(item.createdAt) || item.createdAt > now ||
      item.state !== 'sending' || item.receiptConflict || digestTaken(db, outbox, item.payload.owner, now)) return false;
  const claim = { id: item.id, key: item.dedupeKey, at: now };
  return db.run('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    marker(item.payload.owner), JSON.stringify(claim)).changes === 1;
}

export function digestReceiptMatches(db, task, row, now) {
  const claim = lastClaim(db, task.owner), id = row?.result?.message_id;
  return !!claim && claim.key === row?.dedupeKey && claim.id === row.id && !row.receiptConflict &&
    positive(row.createdAt) && row.createdAt >= task.created_at && claim.at >= row.createdAt &&
    claim.at >= task.next_check_at && claim.at < task.expires_at && positive(row.sentAt) &&
    row.sentAt >= claim.at && row.sentAt <= now && row.updatedAt === row.sentAt &&
    (Number.isSafeInteger(id) || typeof id === 'string') && /^-?[1-9]\d*$/.test(String(id));
}
