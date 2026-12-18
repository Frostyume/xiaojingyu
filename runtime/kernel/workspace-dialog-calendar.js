import { createHash, randomBytes } from 'node:crypto';
import { ownerAgenda } from './owner-agenda.js';
import { dayAgenda, dayAgendaQuery, dayLookupText } from './day-agenda.js';
import { calendarSlots, reminderTimes } from './calendar-slots.js';
import { slotRequest } from './owner-slots.js';

const reply = (text, cards = []) => ({ text, cards });
const unavailable = () => reply('当前无法核对日历，请检查日历授权、最近 24 小时的同步和查询范围。未预约。');
const time = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 253402300799999;
const clock = ms => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
};

function agenda(snapshot, tasks, day, at) {
  const from = new Date(at).setHours(day === '今天' ? 0 : 24, 0, 0, 0);
  const until = new Date(from).setHours(24, 0, 0, 0);
  const events = snapshot.intervals.filter(e => e.start < until && e.end > from).sort((a, b) => a.start - b.start);
  // The QQ formatter includes task identifiers. Neither these nor the actual
  // reminder text are needed for the desktop overview.
  const reminders = reminderTimes(tasks).map(next_check_at =>
    ({ id: '计划提醒', next_check_at, status: 'active' }));
  const text = ownerAgenda({ calendar: snapshot, tasks: reminders, day, now: at });
  const coverage = snapshot.coverage;
  const partial = !time(coverage?.from) || !time(coverage.until) || coverage.from > from || coverage.until < until;
  const cards = events.slice(0, 3).map(({ start, end }) => ({
    kind: 'calendar', title: day + ' · ' + (start < from ? '00:00' : clock(start)) + '–' + (end >= until ? '24:00' : clock(end)),
    detail: '日历忙碌时段（本机时间）。',
  }));
  return reply(partial ? '日历未覆盖全天，仅列出已同步的部分，不能据此判断其余时段空闲。\n' + text : text, cards);
}

// Recheck the whole source as well as the visible result. A replaced feed,
// changed reminder or a new busy period may leave the first three rows intact.
function fingerprint(snapshot, tasks, result) {
  const reminders = tasks.filter(t => !t.watch && ['active', 'waiting_external'].includes(t.status))
    .map(t => JSON.stringify([t.id, t.status, t.schedule_version, t.next_check_at, t.expires_at,
      t.notification_kind, t.authorization?.explicit, t.authorization?.revoked])).sort();
  return createHash('sha256').update(JSON.stringify([
    snapshot.revision, snapshot.at, snapshot.coverage.from, snapshot.coverage.until,
    snapshot.intervals.map(i => [i.start, i.end]), reminders, result, new Date(result.at).getTimezoneOffset(),
  ])).digest('hex');
}

// A dialog owns one batch or one selected preview. Only the start time may
// become a reminder, and only after the separate preview has been confirmed.
export function createDialogCalendar({ calendar, ownerRows, now, allowed }) {
  let batch, selected;
  function source(at) {
    if (!time(at) || allowed() !== true) return null;
    const snapshot = calendar();
    if (typeof snapshot?.revision !== 'string' || !snapshot.revision.trim() || !time(snapshot.at) ||
        snapshot.at > at || at - snapshot.at >= 86400000 || !Array.isArray(snapshot.intervals) ||
        snapshot.intervals.some(i => !time(i?.start) || !time(i.end) || i.start >= i.end)) return null;
    const tasks = ownerRows();
    return Array.isArray(tasks) && allowed() === true ? { calendar: snapshot, tasks } : null;
  }

  function ask(text) {
    batch = selected = null;
    if (typeof text !== 'string') return null;
    const day = /^(今天|明天)(?:的)?日程(?:和委托冲突吗)?[？?。]?$/.exec(text.trim())?.[1];
    const natural = dayAgendaQuery.exec(dayLookupText(text))?.[1];
    const request = slotRequest(text);
    if (!day && !natural && !request) return null;
    if (request?.help) return reply('可以问“帮我找明天 30 分钟空档”。支持今天或明天的 30、60 分钟空档，按本机 09:00–18:00 核对。');
    try {
      const at = now();
      const input = source(at);
      if (!input) return unavailable();
      if (natural) {
        const result = dayAgenda({ ...input, day: natural, now: at });
        const t = now();
        return result && time(t) && t >= at && t < result.cards[0].timeline.expires &&
          allowed() === true ? result : unavailable();
      }
      if (day) {
        const result = agenda(input.calendar, input.tasks, day, at);
        const t = now();
        return allowed() === true && time(t) && t >= at && t < new Date(at).setHours(24, 0, 0, 0) &&
          t - input.calendar.at < 86400000 ? result : unavailable();
      }
      const result = calendarSlots({ ...input, ...request, now: at });
      const { expires, rows } = result;
      if (result.state !== 'ready') return unavailable();
      const proof = fingerprint(input.calendar, input.tasks, result);
      const choices = new Map();
      const cards = rows.map(({ start, end }) => {
        const slot = randomBytes(16).toString('hex');
        choices.set(slot, start);
        return { kind: 'calendar', title: result.date + ' · ' + start + '–' + end,
          detail: '本机时间，' + result.minutes + ' 分钟。可预览起点提醒，不会预约或占用日历。', slot, expires };
      });
      const t = now();
      if (allowed() !== true || !time(t) || t < at || t >= expires) return unavailable();
      if (cards.length) batch = { request, at, expires, proof, choices, seen: t };
      return reply((cards.length ? '可选择一段空档，确认后只在起点提醒一次。' : '没有找到符合条件的空档。') +
        '按本机 09:00–18:00 已同步的忙碌时段和委托下次提醒核对，日历同步于 ' + result.syncedText + '。未预约。', cards);
    } catch { return unavailable(); }
  }

  function check(entry) {
    try {
      const { at, expires, request, proof, start } = entry;
      const t = now();
      if (!time(t) || t < entry.seen || t >= expires) return null;
      const input = source(at);
      if (!input) return null;
      // Repeat the original query at its original instant. In particular a
      // later check must never extend the five-minute deadline.
      const result = calendarSlots({ ...input, ...request, now: at });
      if (result.state !== 'ready' || result.expires !== expires || !result.rows.some(r => r.start === start) ||
          proof !== fingerprint(input.calendar, input.tasks, result)) return null;
      const due = new Date(result.date + 'T' + start + ':00').getTime();
      const checked = now();
      if (!time(due) || due < expires || !time(checked) || checked < t || checked >= expires || allowed() !== true) return null;
      entry.seen = checked;
      return due;
    } catch { return null; }
  }

  function select(slot) {
    const group = batch;
    batch = null;
    if (!group?.choices.has(slot)) return null;
    const entry = { ...group, start: group.choices.get(slot) };
    const due = check(entry);
    if (due === null) return null;
    const selection = Object.freeze({ due, expires: entry.expires });
    selected = { entry, selection };
    return selection;
  }

  function valid(selection) {
    if (!selected || selected.selection !== selection) return false;
    if (check(selected.entry) === selection.due) return true;
    selected = null;
    return false;
  }
  return { ask, select, valid };
}
