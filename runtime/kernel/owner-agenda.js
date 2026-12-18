// Owner-only availability. Use only time windows from the latest calendar
// refresh. Do not copy event titles, participants or links into the outbox.
function localHHMM(value) {
  const d = new Date(value);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function agendaDay({ calendar, tasks, day, now }) {
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  if (day === '明天') from.setDate(from.getDate() + 1);
  const until = new Date(from);
  until.setDate(until.getDate() + 1);
  const events = calendar.intervals.filter(e => e.start < until && e.end > from).sort((a, b) => a.start - b.start);
  const upcoming = tasks.filter(c => !c.watch && ['active', 'waiting_external'].includes(c.status) &&
    Number.isSafeInteger(c.next_check_at) && c.next_check_at >= from && c.next_check_at < until &&
    // A final housekeeping job at the exclusive expiry cannot send a reminder.
    (c.expires_at == null || (Number.isSafeInteger(c.expires_at) && c.next_check_at < c.expires_at)));
  const clashes = upcoming.filter(t => events.some(e => t.next_check_at >= e.start && t.next_check_at < e.end));
  return { from, until, events, upcoming, clashes };
}

export function agendaCounts(calendar, tasks, now) {
  const summarize = day => {
    const { events, upcoming, clashes } = agendaDay({ calendar, tasks, day, now });
    return { events: events.length, reminders: upcoming.length, overlaps: clashes.length };
  };
  const tomorrow = new Date(now);
  tomorrow.setHours(24, 0, 0, 0);
  return { at: calendar.at, until: Math.min(tomorrow.getTime(), calendar.at + 86_400_000),
    today: summarize('今天'), tomorrow: summarize('明天') };
}

export function ownerAgenda({ calendar, tasks, day, now }) {
  const { from, until, events, upcoming, clashes } = agendaDay({ calendar, tasks, day, now });
  const window = e => (e.start < from ? '00:00' : localHHMM(e.start)) + '–' +
    (e.end >= until ? '24:00' : localHHMM(e.end));
  const lines = [
    day + ' · 日历 ' + events.length + ' 项，计划提醒 ' + upcoming.length + ' 项。',
    events.length ? '忙碌时段 ' + events.slice(0, 8).map(window).join('、') + (events.length > 8 ? '…' : '') : '',
    clashes.length ? '提醒时间重叠 ' + clashes.length + ' 项。' : '本次同步范围内未发现提醒重叠。',
    ...clashes.slice(0, 6).map(c => localHHMM(c.next_check_at) + ' · ' + c.id),
    '依据本机 ' + new Date(calendar.at).toLocaleString('zh-CN') + ' 的日历快照，仅供核对。',
  ];
  return lines.filter(Boolean).join('\n');
}
