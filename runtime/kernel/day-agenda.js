import { calendarSlots, reminderTimes } from './calendar-slots.js';
import { latestTodayTasks } from './today-plan.js';
import { todayBriefQuery } from './today-brief.js';

export const dayAgendaQuery = /^(?:请)?(?:帮我)?(?:看看|看一下|查一下|查看|查查)?我?(今天|明天)我?有(?:什么|哪些)(?:日程|安排)(?:呢)?[？?。！!]?$/u;
export const pastedDayAgenda = /(?:今天|明天)日程·\d{4}-\d\d-\d\d|日历忙段\d+段,委托提醒\d+次|按本机时间核对,冲突提醒\d+次|日历未覆盖全天,仅列已核实部分|(?:今天|明天)·日历\d+项,计划提醒\d+项|忙碌时段\d\d:\d\d–\d\d:\d\d|提醒时间重叠\d+项/u;
export const partialAgenda = '日历未覆盖全天，仅列已核实部分，不推荐空档。';

// Match the desktop draft destination, but never normalize an authorization,
// reminder or other operation into a new command.
export function dayLookupText(text) {
  if (typeof text !== 'string' || text.length > 512) return '';
  const query = text.normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[!?。]+$/u, '');
  return dayAgendaQuery.test(query) || todayBriefQuery.test(query) ? query : '';
}

const time = n => Number.isSafeInteger(n) && n >= 0 && n <= 253402300799999;
const pad = n => String(n).padStart(2, '0');
const clock = minute => pad(Math.floor(minute / 60)) + ':' + pad(minute % 60);
function minute(ms) {
  const time = new Date(ms);
  return time.getHours() * 60 + time.getMinutes();
}

// The caller has already checked the current owner and private session. Carry
// only the latest schedule, never task content or calendar metadata, forward.
export function agendaWindow({ calendar, tasks, day, now }) {
  if (!time(now) || !['今天', '明天'].includes(day) || !Array.isArray(tasks) ||
      typeof calendar?.revision !== 'string' || !calendar.revision.trim() ||
      !time(calendar.at) || calendar.at > now || now - calendar.at >= 86400000 ||
      !Array.isArray(calendar.intervals)) return null;
  const midnight = new Date(now).setHours(24, 0, 0, 0);
  const from = day === '今天' ? new Date(now).setHours(0, 0, 0, 0) : midnight;
  const until = new Date(from).setHours(24, 0, 0, 0);
  if (!time(from) || !time(until) || until <= from) return null;
  const coverage = calendar.coverage;
  const partial = !time(coverage?.from) || !time(coverage.until) || coverage.from > from || coverage.until < until;
  const intervals = [];
  for (const e of calendar.intervals) {
    if (!time(e?.start) || !time(e.end) || e.end <= e.start) return null;
    if (e.start < until && e.end > from) intervals.push({ start: e.start, end: e.end });
  }
  intervals.sort((a, b) => a.start - b.start);
  const reminders = [];
  let expires = Math.min(now + 300000, midnight, calendar.at + 86400000);
  for (const task of latestTodayTasks(tasks).values()) {
    const at = task.next_check_at;
    if (at < from || at >= until || (task.expires_at != null && task.expires_at <= now) ||
        !reminderTimes([task]).length) continue;
    reminders.push({ id: task.id, next_check_at: at, status: task.status });
    if (task.expires_at != null) expires = Math.min(expires, task.expires_at);
  }
  reminders.sort((a, b) => a.next_check_at - b.next_check_at || a.id.localeCompare(b.id));
  return { day, now, from, until, partial, expires, tasks: reminders,
    calendar: { at: calendar.at, revision: calendar.revision, intervals, coverage } };
}

// Compute overlap at full precision. Round occupied times outward only for the
// display. Separate reminders can legitimately be in the same minute.
export function dayAgenda(input) {
  const window = agendaWindow(input);
  if (!window) return null;
  const { day, now, from, until, calendar, tasks, partial } = window;
  const d = new Date(from);
  const date = [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
  const busy = [];
  let crossDay = false;
  for (const e of calendar.intervals) {
    if (e.start < from || e.end > until) crossDay = true;
    const start = e.start <= from ? 0 : minute(e.start);
    const end = e.end >= until ? 1440 : minute(e.end - 1) + 1;
    const last = busy.at(-1);
    // A repeated wall-clock hour can make a range ambiguous on a DST change.
    if (end <= start || (last && start < last.start)) return null;
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else busy.push({ start, end });
  }
  const rows = [];
  let i = 0, end = -Infinity, conflicts = 0, range = 0;
  for (const { id, next_check_at: at } of tasks) {
    while (i < calendar.intervals.length && calendar.intervals[i].start <= at) {
      end = Math.max(end, calendar.intervals[i++].end);
    }
    const conflict = at < end, start = minute(at);
    if (conflict) {
      conflicts++;
      while (range < busy.length && busy[range].end <= start) range++;
      if (!busy[range] || busy[range].start > start) return null;
      busy[range].highlight = true;
    }
    rows.push({ at, priority: conflict ? 0 : 2, row: { type: 'reminder', start: clock(start), conflict, id } });
  }
  for (const { start, end, highlight } of busy) {
    rows.push({ at: 0, priority: highlight ? 1 : 2, row: { type: 'busy', start: clock(start), end: clock(end) } });
  }
  const chronological = (a, b) => a.row.start.localeCompare(b.row.start) || a.at - b.at;
  rows.sort((a, b) => a.priority - b.priority || chronological(a, b));
  const shown = rows.slice(0, 8).sort(chronological).map(({ row }) => row);
  const slots = !partial && calendarSlots({ calendar, tasks, now, day: day === '今天' ? 'today' : 'tomorrow', minutes: 30 });
  if (!partial && slots.state !== 'ready') return null;
  const gaps = slots ? slots.rows : [];
  const expires = slots ? Math.min(window.expires, slots.expires) : window.expires;
  const title = day + '日程 · ' + date;
  const detail = '日历忙段 ' + busy.length + ' 段，委托提醒 ' + tasks.length + ' 次，冲突 ' + conflicts + ' 次。' +
    (rows.length > shown.length ? '仅展示其中 8 条，优先列出冲突。' : '') +
    (crossDay ? '跨日忙段仅列当天部分。' : '') +
    (partial ? partialAgenda : gaps.length ? '空档仅供参考，未预约。' : '未找到可推荐的空档。');
  return {
    text: title + '\n按本机时间核对，冲突提醒 ' + conflicts + ' 次。' + (partial ? partialAgenda : ''),
    cards: [{ kind: 'calendar', title, detail, timeline: { day, date, partial, rows: shown, gaps, expires } }],
  };
}
