import { calendarWindows, reminderTimes } from './calendar-slots.js';
import { isDigest } from './today-digest.js';

const time = n => Number.isSafeInteger(n) && n > 0 && n <= 253402300799999;
const pad = n => String(n).padStart(2, '0');
const localDate = d => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
const id = value => typeof value === 'string' && /^c_[a-f0-9]{16}$/.test(value);

function titleOf(goal) {
  if (typeof goal !== 'string') return '';
  return goal.replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ').trim()
    .replaceAll('[', '［').replaceAll(']', '］').replaceAll('<', '＜').replaceAll('>', '＞')
    .slice(0, 72).replace(/[\uD800-\uDBFF]$/, '').trim();
}

// The caller already filters by current owner and private session. Select
// the newest version before testing status, revocation or eligibility.
function commitments(tasks, now, earliestEnd) {
  const latest = new Map();
  for (const task of tasks) {
    if (!id(task?.id)) continue;
    const old = latest.get(task.id);
    if (old) {
      const diff = (task.schedule_version ?? 0) - (old.schedule_version ?? 0);
      if (diff < 0 || (!diff && (task.updated_at ?? 0) <= (old.updated_at ?? 0))) continue;
    }
    latest.set(task.id, task);
  }

  const candidates = [], timing = [];
  let nextChange = Infinity;
  for (const task of latest.values()) {
    const auth = task.authorization;
    if (task.watch || task.notification_kind === 'github_watch' || auth?.source === 'qq_github_confirmed' ||
        auth?.revoked || auth?.explicit === false) continue;
    const { status, next_check_at: due, expires_at: expiry } = task;
    // A subscription can reserve its next reminder time but is not a to-do.
    timing.push({ status, next_check_at: due, expires_at: expiry });
    if (isDigest(task) || (task.notification_kind != null && task.notification_kind !== 'explicit_reminder') ||
        (expiry != null && (!time(expiry) || expiry < earliestEnd))) continue;
    const waiting = status === 'waiting_user' || status === 'blocked';
    if (!waiting) {
      if (!['active', 'waiting_external'].includes(status) || !time(due)) continue;
      if (due >= now) {
        nextChange = Math.min(nextChange, due + 1);
        continue;
      }
    }
    const title = titleOf(task.goal);
    if (title) candidates.push({ id: task.id, title, kind: waiting ? 'waiting' : 'overdue',
      due: waiting ? 0 : due, deadline: expiry ?? Infinity });
  }
  candidates.sort((a, b) => Number(b.kind === 'waiting') - Number(a.kind === 'waiting') ||
    a.deadline - b.deadline || a.due - b.due || a.id.localeCompare(b.id));
  return { total: candidates.length, selected: candidates.slice(0, 3), reminders: reminderTimes(timing), nextChange };
}

// Independent time-only worker. It never receives task titles, IDs, owners
// or progress and never returns the raw calendar or its revision.
function availability(calendar, reminders, deadlines, now) {
  const result = calendarWindows({ calendar, reminders, deadlines, day: 'tomorrow', minutes: 30, now, includeConflicts: true });
  return result.state === 'ready' ? result : null;
}

export function tomorrowPlan({ calendar, tasks, now } = {}) {
  const at = time(now) ? now : 0;
  const midnight = new Date(at).setHours(24, 0, 0, 0);
  const date = localDate(new Date(time(midnight) ? midnight : 0));
  if (!at || !time(midnight) || !Array.isArray(tasks)) {
    return { state: 'unavailable', date, at, expires: at && time(midnight) ? Math.min(at + 30000, midnight) : at,
      syncedText: '', total: 0, items: [], conflicts: [], conflictCount: 0 };
  }
  const earliestEnd = new Date(midnight).setHours(9, 30, 0, 0);
  const { selected, total, reminders, nextChange } = commitments(tasks, at, earliestEnd);
  const window = availability(calendar, reminders, selected.map(item => item.deadline), at);
  const items = selected.map(({ id, title, kind }, position) => {
    const row = window?.rows.find(slot => slot.position === position);
    return { id, title, kind, start: row?.start ?? '', end: row?.end ?? '' };
  });
  return {
    state: window ? 'ready' : 'no_calendar', date, at,
    expires: Math.min(at + 300000, midnight, nextChange, window?.expires ?? Infinity),
    syncedText: window?.syncedText ?? '', total, items,
    conflicts: window?.conflicts.slice(0, 3) ?? [], conflictCount: window?.conflicts.length ?? 0
  };
}
