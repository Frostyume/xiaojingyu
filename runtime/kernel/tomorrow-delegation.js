// Only the two built-in readers are reachable. They never receive a database,
// an outbox, credentials, an arbitrary operation or each other's input.
import { createHash } from 'node:crypto';
import { isDigest } from './today-digest.js';
import { tomorrowPlan } from './tomorrow-plan.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxAge = 300000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;

function busyWindow(source) {
  if (!source || typeof source.revision !== 'string' || !source.revision.trim() ||
      !Array.isArray(source.intervals) || source.intervals.length > 10000) return null;
  const { revision, at, coverage, intervals } = source;
  return { revision, at, coverage: { from: coverage?.from, until: coverage?.until },
    intervals: intervals.map(i => ({ start: i?.start, end: i?.end })) };
}

function reminders(rows, principal, session, at) {
  if (!Array.isArray(rows) || rows.length > 10000) return null;
  const selected = [];
  for (const task of rows) {
    if (task?.owner !== principal || task.target_session !== session ||
        typeof task.id !== 'string' || !/^c_[0-9a-f]{16}$/.test(task.id)) return null;
    const { id, status, updated_at, schedule_version, notification_kind, next_check_at, expires_at } = task;
    const explicit = task.authorization?.explicit === true;
    const revoked = task.authorization?.revoked !== false;
    const digest = isDigest(task);
    const watch = !!task.watch || task.authorization?.source === 'qq_github_confirmed' || notification_kind === 'github_watch';
    selected.push({ id, status, updated_at, schedule_version, notification_kind, next_check_at, expires_at,
      watch, authorization: { explicit, revoked },
      ...(digest && { recurrence: { kind: 'today_digest' } }),
      goal: explicit && !revoked && !digest && !watch && notification_kind === 'explicit_reminder' &&
        (['waiting_user', 'blocked'].includes(status) || (Number.isSafeInteger(next_check_at) && next_check_at < at)) &&
        typeof task.goal === 'string' ? task.goal : '' });
  }
  return selected.sort((a, b) => a.id.localeCompare(b.id));
}

// A new call is required for delivery. A receipt binds the original calculation
// time, private session, source versions and derived result, never a bearer grant.
export function delegateTomorrow({ calendar, ownerRows, allowed, owner, target, now, at }) {
  try {
    const begin = now();
    if (!time(at) || !time(begin) || at > begin || begin - at >= maxAge || !allowed()) return null;
    const principal = owner(), session = target();
    if (!/^owner:[1-9]\d*$/.test(principal) || session !== 'private:' + principal.slice(6)) return null;
    const midnight = new Date(at).setHours(24, 0, 0, 0);
    const current = () => {
      if (!allowed() || principal !== owner() || session !== target()) return false;
      const t = now();
      return time(t) && t >= begin && t < midnight && t < at + maxAge;
    };
    if (!current()) return null;
    const tasks = reminders(ownerRows(), principal, session, at);
    if (!tasks || !current()) return null;
    const busy = busyWindow(calendar());
    if (!current()) return null;
    const plan = tomorrowPlan({ calendar: busy, tasks, now: at });
    if (!plan || plan.state === 'unavailable' || plan.at !== at ||
        !time(plan.expires) || plan.expires > Math.min(at + maxAge, midnight)) return null;
    const revision = hash(['tomorrow/1', principal, session, tasks, busy, plan]);
    if (!current() || hash(busyWindow(calendar())) !== hash(busy) || !current() || now() >= plan.expires) return null;
    return { plan, revision };
  } catch { return null; }
}
