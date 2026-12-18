import { WATCH_KIND } from './project-watch.js';
import { isDigest } from './today-digest.js';

const validTime = at => Number.isSafeInteger(at) && at > 0 && at <= 253402300799999;
const priority = { waiting: 0, overdue: 1, today: 2 };

// Both callers supply the current owner's private commitments. Select the
// latest schedule before filtering so an old reminder cannot reappear.
export function latestTodayTasks(tasks) {
  const latest = new Map();
  for (const task of tasks) {
    if (typeof task?.id !== 'string' || !/^c_[a-f0-9]{16}$/.test(task.id)) continue;
    const previous = latest.get(task.id);
    if (previous) {
      const version = (task.schedule_version ?? 0) - (previous.schedule_version ?? 0);
      if (version < 0 || (version === 0 && (task.updated_at ?? 0) <= (previous.updated_at ?? 0))) continue;
    }
    latest.set(task.id, task);
  }
  return latest;
}

// Counts and ordinal lists must use the same filters and order, even when
// the display limit hides some of today's work.
export function todayRows(latest, now, formatTime) {
  const date = formatTime(now).slice(0, 10);
  const rows = [];
  for (const task of latest.values()) {
    // A subscription is a delivery preference, never one of its own to-dos.
    if (isDigest(task)) continue;
    const { id, status, goal, expires_at: expires } = task;
    if (typeof goal !== 'string' || task.authorization?.revoked || task.authorization?.explicit === false ||
        (expires != null && (!validTime(expires) || expires <= now))) continue;
    const waiting = status === 'waiting_user' || status === 'blocked';
    // A watch poll is internal. A receipt or a blocked delivery may still
    // need the owner, but neither supplies a new reminder time.
    if (!waiting && (task.watch || task.notification_kind === WATCH_KIND ||
        !['active', 'waiting_external'].includes(status))) continue;
    const at = waiting ? null : task.next_check_at;
    if (!waiting && (!validTime(at) || (expires != null && at >= expires))) continue;
    const timeText = waiting ? '' : formatTime(at);
    const kind = waiting ? 'waiting' : at < now ? 'overdue' : 'today';
    if (kind === 'today' && timeText.slice(0, 10) !== date) continue;

    const title = goal.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim().slice(0, 72).replace(/[\uD800-\uDBFF]$/, '');
    if (title) rows.push({ id, title, at, timeText, kind, status });
  }
  rows.sort((a, b) => priority[a.kind] - priority[b.kind] || a.at - b.at || a.id.localeCompare(b.id));
  return { date, rows };
}

export function todayPlan({ tasks, now, formatTime }) {
  const { date, rows } = todayRows(latestTodayTasks(tasks), now, formatTime);
  const items = rows.slice(0, 8);
  return { date, total: rows.length, more: rows.length - items.length, items };
}
