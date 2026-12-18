import { WATCH_KIND } from './project-watch.js';

const minute = 60_000;
const dayMs = 24 * 60 * minute;
const timestamp = n => Number.isSafeInteger(n) && n >= 0 && n <= 253402300799999;
const pad = n => String(n).padStart(2, '0');
const date = d => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
const clock = d => pad(d.getHours()) + ':' + pad(d.getMinutes());

function reminder(task) {
  // A watch poll or an expiry check is not a planned reminder.
  return task && !task.watch && task.notification_kind !== WATCH_KIND &&
    !task.authorization?.revoked && task.authorization?.explicit !== false &&
    ['active', 'waiting_external'].includes(task.status) && timestamp(task.next_check_at) &&
    (task.expires_at == null || (timestamp(task.expires_at) && task.next_check_at < task.expires_at));
}

export function reminderTimes(tasks) {
  return tasks.filter(reminder).map(task => task.next_check_at);
}

// Sweep in time order. A point is busy iff a window that already started
// has an end strictly after the point. Nested intervals need no extra pass.
function conflictMinutes(intervals, reminders, from, until) {
  const points = reminders.filter(at => at >= from && at < until).sort((a, b) => a - b);
  if (!points.length) return [];
  const windows = intervals.filter(e => e.start < until && e.end > from).sort((a, b) => a.start - b.start);
  const conflicts = new Set();
  let index = 0, end = -Infinity;
  for (const at of points) {
    while (index < windows.length && windows[index].start <= at) end = Math.max(end, windows[index++].end);
    if (at < end) conflicts.add(clock(new Date(at)));
  }
  return [...conflicts].sort();
}

// At most 35 starts and depth three. Prefer more choices, task priority,
// distinct three-hour periods and finally the earliest starts.
function choose(slots, deadlines) {
  let best = [], periods = 0, priority = 0;
  function visit(index, picked, distinct, rank) {
    if (picked.length > best.length || (picked.length === best.length &&
        (rank > priority || (rank === priority && distinct > periods)))) {
      best = picked;
      periods = distinct;
      priority = rank;
    }
    if (picked.length === deadlines.length) return;
    const last = picked.at(-1);
    let position = last ? last.position + 1 : 0;
    for (let i = index; i < slots.length && periods < deadlines.length; i++) {
      const slot = slots[i];
      if (last && slot.start < last.end) continue;
      // Once a deadline is too early, no later start can serve this item.
      while (position < deadlines.length && slot.end > deadlines[position]) position++;
      if (position === deadlines.length) break;
      visit(i + 1, [...picked, { ...slot, position }], distinct + Number(slot.period !== last?.period),
        rank + (4 >> position));
    }
  }
  visit(0, [], 0, 0);
  return best;
}

// Only timestamps cross into the calendar calculation. No commitment text,
// owner identifier or evidence is needed to allocate a slot.
export function calendarWindows({ calendar, reminders, day, minutes, now, deadlines = [Infinity, Infinity, Infinity],
  includeConflicts = false } = {}) {
  const validDay = day === 'today' || day === 'tomorrow';
  const validDuration = minutes === 30 || minutes === 60;
  const midnight = timestamp(now) ? new Date(now).setHours(24, 0, 0, 0) : 0;
  const unavailable = () => ({
    state: 'unavailable', day: validDay ? day : null, minutes: validDuration ? minutes : null,
    at: timestamp(now) ? now : 0, expires: timestamp(now) ? Math.min(now + 30_000, midnight) : 0, rows: []
  });
  if (!validDay || !validDuration || !timestamp(now) || !timestamp(midnight) ||
      !Array.isArray(reminders) || !Array.isArray(deadlines) || deadlines.length > 3 ||
      !Array.isArray(calendar?.intervals) ||
      typeof calendar.revision !== 'string' || !calendar.revision.trim() ||
      !timestamp(calendar.at) || calendar.at > now || now - calendar.at >= dayMs) return unavailable();

  const localDay = day === 'today' ? now : midnight;
  const from = new Date(localDay).setHours(9, 0, 0, 0);
  const until = new Date(localDay).setHours(18, 0, 0, 0);
  const coverage = calendar.coverage;
  if (!timestamp(from) || !timestamp(until) || until - from !== 9 * 60 * minute ||
      !timestamp(coverage?.from) || !timestamp(coverage.until) || coverage.from > from || coverage.until < until) {
    return unavailable();
  }
  for (const event of calendar.intervals) {
    if (!timestamp(event?.start) || !timestamp(event.end) || event.end <= event.start) return unavailable();
  }

  const conflicts = includeConflicts ? conflictMinutes(calendar.intervals, reminders, from, until) : [];
  const slots = [];
  for (let start = from; start + minutes * minute <= until; start += 15 * minute) {
    const end = start + minutes * minute;
    if (start <= now || calendar.intervals.some(e => e.start < end && e.end > start) ||
        reminders.some(at => at >= start && at < end)) continue;
    slots.push({ start, end, period: Math.floor((start - from) / (180 * minute)) });
  }

  const selected = choose(slots, deadlines);
  const synced = new Date(calendar.at);
  return {
    state: 'ready', day, minutes, date: date(new Date(localDay)), at: now,
    syncedText: date(synced) + ' ' + clock(synced),
    expires: Math.min(now + 5 * minute, midnight, calendar.at + dayMs, selected[0]?.start ?? Infinity),
    conflicts, rows: selected.map(({ start, end, position }) =>
      ({ position, start: clock(new Date(start)), end: clock(new Date(end)) }))
  };
}

export function calendarSlots({ calendar, tasks, day, minutes, now } = {}) {
  const reminders = Array.isArray(tasks) ? reminderTimes(tasks) : null;
  const { conflicts, rows, ...result } = calendarWindows({ calendar, reminders, day, minutes, now });
  return { ...result, rows: rows.map(({ start, end }) => ({ start, end })) };
}
