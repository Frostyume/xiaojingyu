import { createHash } from 'node:crypto';
import { latestTodayTasks, todayRows } from './today-plan.js';
import { reminderTimes } from './calendar-slots.js';

export const todayBriefQuery = /^(?:(?:请)?(?:(?:帮我)?(?:查看|看看|查一下)|给我(?:一份)?|来一份)?今[天日]的?简报|(?:请)?(?:帮我)?(?:看看|看一下|查一下|查看|查查)?(?:我今[天日]|今[天日]我?)有(?:什么|哪些)(?:要紧事(?:情)?|(?:事(?:情)?|待办)(?:需要|要)我?处理|(?:需要|要)我?处理的(?:事(?:情)?|待办)?)(?:呢)?)[？?。！!]?$/u;

const day = 86400000;
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 253402300799999;

// The bridge formatter is authoritative, including when its time zone differs
// from the viewer's. Avoid a fixed 24-hour assumption across a clock change.
function dayWindow(now, date, formatTime) {
  const from = new Date(now).setHours(0, 0, 0, 0);
  const until = new Date(now).setHours(24, 0, 0, 0);
  const same = ms => formatTime(ms).slice(0, 10) === date;
  if (same(from) && !same(from - 1) && same(until - 1) && !same(until)) return { from, until };
  function boundary(low, high, inside) {
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (same(mid) === inside) high = mid;
      else low = mid;
    }
    return high;
  }
  return { from: boundary(now - 2 * day, now, true), until: boundary(now, now + 2 * day, false) };
}

function dailyWindows(calendar, now, from, until) {
  if (typeof calendar?.revision !== 'string' || !calendar.revision.trim() ||
      !time(calendar.at) || calendar.at > now || now - calendar.at >= day ||
      !time(calendar.coverage?.from) || !time(calendar.coverage.until) ||
      calendar.coverage.from > from || calendar.coverage.until < until ||
      !Array.isArray(calendar.intervals)) return null;
  const windows = [];
  for (const interval of calendar.intervals) {
    if (!time(interval?.start) || !time(interval.end) || interval.end <= interval.start) return null;
    if (interval.start < until && interval.end > from) windows.push([interval.start, interval.end]);
  }
  windows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { revision: calendar.revision, at: calendar.at, from: calendar.coverage.from,
    until: calendar.coverage.until, windows };
}

// Only a trusted, current full-day projection can contribute busy counts.
// Snapshot callbacks are local. Never retain or reuse an earlier day's data.
function source(read, now, from, until, recheck) {
  try {
    const first = dailyWindows(read(), now, from, until);
    if (!first || !recheck) return first;
    const latest = dailyWindows(read(), now, from, until);
    return JSON.stringify(first) === JSON.stringify(latest) ? latest : null;
  } catch { return null; }
}

// One overlapping reminder counts once even inside nested busy intervals.
// Separate reminders at the same instant still count separately.
function conflicts(windows, reminders) {
  let index = 0, end = -Infinity, count = 0;
  for (const at of reminders.sort((a, b) => a - b)) {
    while (index < windows.length && windows[index][0] <= at) end = Math.max(end, windows[index++][1]);
    if (at < end) count++;
  }
  return count;
}

export function todayBrief({ tasks, calendar, now, formatTime }) {
  return projectBrief(tasks, () => calendar, now, formatTime, false);
}

export function currentTodayBrief({ tasks, calendar, now, formatTime }) {
  return projectBrief(tasks, calendar, now, formatTime, true);
}

function projectBrief(tasks, calendar, now, formatTime, recheck) {
  const latest = latestTodayTasks(tasks);
  const { date, rows } = todayRows(latest, now, formatTime);
  const { from, until } = dayWindow(now, date, formatTime);
  const records = [...latest.values()].sort((a, b) => a.id.localeCompare(b.id));
  // Include actual subscription reminders, excluding their final cleanup check.
  const reminders = reminderTimes(records.filter(t => t.expires_at == null || t.expires_at > now))
    .filter(at => at >= from && at < until);
  const total = rows.length;
  const items = rows.slice(0, 3);
  const plan = { date, total, more: total - items.length, items };
  let expires = Math.min(now + 300000, until);
  let waiting = 0, overdue = 0;
  for (const item of rows) {
    if (item.kind === 'waiting') waiting++;
    else if (item.kind === 'overdue') overdue++;
    else expires = Math.min(expires, Math.max(item.at, now + 1));
  }
  for (const row of records) {
    if (time(row.expires_at) && row.expires_at > now) expires = Math.min(expires, row.expires_at);
  }
  const scheduled = total - waiting - overdue;
  const snapshot = source(calendar, now, from, until, recheck);
  const windows = snapshot?.windows;
  if (snapshot) expires = Math.min(expires, snapshot.at + day);
  const counts = { at: now, until: expires, date, total, waiting, overdue, scheduled,
    events: windows?.length ?? null, reminders: reminders.length,
    overlaps: windows ? conflicts(windows, reminders) : null };
  const line = [
    '今日简报 · ' + date,
    '待办共 ' + total + ' 项，待你处理 ' + waiting + ' 项，已逾期 ' + overdue + ' 项，今日待提醒 ' + scheduled + ' 项。',
    '今日计划提醒 ' + reminders.length + ' 项（含有效订阅）。' + (windows
      ? '日历忙段 ' + counts.events + ' 个，提醒冲突 ' + counts.overlaps + ' 项。'
      : '缺少有效的全天日历快照，无法核对忙段和提醒冲突。'),
  ].join('\n');
  // No wall-clock sample, display expiry or calendar text in the signature.
  const revision = createHash('sha256').update(JSON.stringify([
    line, rows, records.map(t => [t.id, t.schedule_version, t.updated_at, t.status, t.goal, t.next_check_at,
      t.expires_at, t.notification_kind, t.authorization?.explicit, t.authorization?.revoked]),
    snapshot,
  ])).digest('hex');
  return { plan, line, revision, expires, counts };
}
