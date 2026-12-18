// A title or a saved summary is not proof that a time range is free. Build
// this time-only projection from the complete feed, before display filtering.
// On unsupported or malformed input the existing agenda can still be used.
const DAY = 86400000;
const LIMIT = 200;
const weekdays = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const check = ok => { if (!ok) throw new Error('incomplete availability'); };

function clock(defaultZone, embedded) {
  const zones = new Map();
  function at(wall, zone) {
    if (zone === 'UTC') return wall;
    // An identically named custom zone may override the system time zone.
    if (embedded.has(zone)) {
      const offset = embedded.get(zone);
      check(Number.isFinite(offset));
      return wall - offset;
    }
    if (!zones.has(zone)) {
      check(zones.size < 12);
      zones.set(zone, new Intl.DateTimeFormat('en-CA', {
        timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }));
    }
    const local = ms => {
      const p = Object.fromEntries(zones.get(zone).formatToParts(ms).map(x => [x.type, x.value]));
      return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    };
    // Check both sides of any transition. A missing or ambiguous local time
    // cannot be used to assert availability.
    const options = new Set([wall - DAY, wall + DAY].map(ms => wall - (local(ms) - ms)));
    const actual = [...options].filter(ms => local(ms) === wall);
    check(actual.length === 1);
    return actual[0];
  }
  function date({ params = '', value }) {
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
    check(match);
    const [, y, m, d, h, min, s, utc] = match;
    const allDay = h == null;
    let zone = utc ? 'UTC' : defaultZone;
    const seen = new Set();
    for (const field of params.split(';').slice(1)) {
      const [, key, raw] = /^(TZID|VALUE)=(.+)$/i.exec(field) || [];
      const name = key?.toUpperCase();
      check(name && !seen.has(name));
      seen.add(name);
      if (name === 'TZID') {
        check(!utc);
        zone = raw.replace(/^"(.*)"$/, '$1');
      } else check(raw.toUpperCase() === (allDay ? 'DATE' : 'DATE-TIME'));
    }
    const wall = Date.UTC(+y, +m - 1, +d, +(h || 0), +(min || 0), +(s || 0));
    check(Number.isFinite(wall) && new Date(wall).toISOString().slice(0, 19).replace(/[-:]/g, '') ===
      y + m + d + 'T' + (h || '00') + (min || '00') + (s || '00'));
    return { wall, zone, allDay, ms: at(wall, zone) };
  }
  return { at, date };
}

function occurrences(start, rule, dates, from, until, emit) {
  if (!rule) return emit(0);
  const parts = new Map();
  for (const field of rule.toUpperCase().split(';')) {
    const [, name, value] = /^(FREQ|INTERVAL|COUNT|UNTIL|BYDAY|WKST)=([^=]+)$/.exec(field) || [];
    check(name && !parts.has(name));
    parts.set(name, value);
  }
  const weekly = parts.get('FREQ') === 'WEEKLY';
  check(weekly || parts.get('FREQ') === 'DAILY');
  check(!parts.has('WKST') || parts.get('WKST') === 'MO');
  check(!parts.has('COUNT') || !parts.has('UNTIL'));
  const number = name => {
    const n = parts.get(name);
    check(/^[1-9]\d*$/.test(n) && Number.isSafeInteger(+n));
    return +n;
  };
  const count = parts.has('COUNT') ? number('COUNT') : Infinity;
  const step = parts.has('INTERVAL') ? number('INTERVAL') : 1;
  const last = parts.has('UNTIL') ? dates.date({ value: parts.get('UNTIL'),
    params: parts.get('UNTIL').endsWith('Z') ? '' : ';TZID=' + start.zone }) : null;
  check(!last || (last.allDay === start.allDay && last.ms >= start.ms));
  const weekday = (new Date(start.wall).getUTCDay() + 6) % 7;
  const offsets = parts.has('BYDAY')
    ? parts.get('BYDAY').split(',').map(day => weekdays.indexOf(day)).sort((a, b) => a - b)
    : [weekday];
  check((weekly || !parts.has('BYDAY')) && !offsets.includes(-1) && offsets.includes(weekday) &&
    offsets.length === new Set(offsets).size);
  const span = step * (weekly ? 7 : 1);
  const skipped = offsets.filter(d => d < weekday).length;
  // Skip historical cycles in constant time. Preserve COUNT in the first
  // partial week. DST and the query boundaries are checked in absolute time.
  const first = Math.max(0, Math.floor((from - start.wall) / DAY / span) - 1);
  for (let i = first; start.wall + (i * span - 7) * DAY < until + DAY; i++) {
    for (let j = 0; j < offsets.length; j++) {
      const k = i * offsets.length + j - skipped;
      if (k < 0) continue;
      if (k >= count) return;
      const days = i * span + offsets[j] - weekday;
      const wall = start.wall + days * DAY;
      if (wall > until + DAY) return;
      if (last && dates.at(wall, start.zone) > last.ms) return;
      emit(days);
    }
  }
}

function readEvent(event, dates, from, until, intervals) {
  const field = name => event.get(name)?.value;
  if (field('STATUS')?.toUpperCase() === 'CANCELLED') return;
  check(!event.has('RDATE') && !event.has('EXRULE') && event.has('DTSTART'));
  const begin = dates.date(event.get('DTSTART'));
  const end = event.has('DTEND') ? dates.date(event.get('DTEND')) : null;
  let days = begin.allDay ? 1 : 0, elapsed = 0;
  if (end) {
    check(!event.has('DURATION') && end.allDay === begin.allDay && end.ms > begin.ms);
    if (begin.allDay) {
      check(begin.zone === end.zone);
      days = (end.wall - begin.wall) / DAY;
    } else elapsed = end.ms - begin.ms;
  } else if (event.has('DURATION')) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(field('DURATION'));
    check(m);
    days = +(m[1] || 0);
    elapsed = ((+(m[2] || 0) * 60 + +(m[3] || 0)) * 60 + +(m[4] || 0)) * 1000;
    check(!begin.allDay || elapsed === 0);
  } else check(begin.allDay);
  const duration = days * DAY + elapsed;
  check(duration > 0 && duration <= 366 * DAY);
  const rule = field('RRULE');
  check(!event.has('RRULE') || rule);
  const exceptions = new Set();
  for (const row of event.get('EXDATE') || []) {
    for (const value of row.value.split(',')) {
      const exception = dates.date({ ...row, value });
      check(exception.allDay === begin.allDay && exceptions.size < LIMIT);
      exceptions.add(exception.ms);
    }
  }
  occurrences(begin, rule, dates, from - duration - DAY, until, offset => {
    const wall = begin.wall + offset * DAY;
    const start = dates.at(wall, begin.zone);
    if (start >= until || exceptions.has(start)) return;
    const finish = (days ? dates.at(wall + days * DAY, begin.zone) : start) + elapsed;
    check(Number.isSafeInteger(finish) && finish > start);
    if (finish > from) {
      check(intervals.length < LIMIT);
      intervals.push({ start, end: finish });
    }
  });
}

export function busyWindow(unfolded, { timeZone, nowMs, lookaheadDays }) {
  try {
    const embedded = new Map();
    const dates = clock(timeZone, embedded);
    const from = nowMs - DAY;
    const until = nowMs + Math.max(1, Math.min(60, Number(lookaheadDays) || 14)) * DAY;
    check(Number.isSafeInteger(from) && Number.isSafeInteger(until));
    const lines = unfolded.trim().split('\n');
    check(/^BEGIN:VCALENDAR$/i.test(lines[0]) && /^END:VCALENDAR$/i.test(lines.at(-1)));
    const stack = [], intervals = [], events = [];
    let event, zone;
    for (const raw of lines.slice(1, -1)) {
      if (!raw.trim()) continue;
      const [, property, params, value] = /^([a-z0-9-]+)((?:;[^:]*)?):(.*)$/i.exec(raw) || [];
      check(property);
      const name = property.toUpperCase(), component = value.toUpperCase();
      if (name === 'BEGIN') {
        if (!stack.length && component === 'VEVENT') {
          check(events.length < LIMIT * 2);
          event = new Map();
        } else if (!stack.length && component === 'VTIMEZONE') {
          zone = { offsets: [], fixed: true };
        } else check((!stack.length && ['VTODO', 'VJOURNAL', 'VTIMEZONE'].includes(component)) ||
          (stack.length === 1 && (stack[0] === 'VTIMEZONE' ? ['STANDARD', 'DAYLIGHT'].includes(component) :
            ['VEVENT', 'VTODO'].includes(stack[0]) && component === 'VALARM')));
        stack.push(component);
      } else if (name === 'END') {
        check(stack.pop() === component);
        if (component === 'VEVENT') {
          events.push(event);
          event = null;
        } else if (component === 'VTIMEZONE') {
          check(zone.id && !embedded.has(zone.id));
          const [offset] = zone.offsets;
          embedded.set(zone.id, zone.fixed && offset && zone.offsets.every(item => item === offset)
            ? (offset[0] === '-' ? -1 : 1) * (+offset.slice(1, 3) * 60 + +offset.slice(3)) * 60000 : null);
          zone = null;
        }
      } else if (zone) {
        if (name === 'TZID') { check(!zone.id); zone.id = value; }
        if (name === 'TZOFFSETTO' || name === 'TZOFFSETFROM') {
          check(/^[+-](?:[01]\d|2[0-3])[0-5]\d$/.test(value));
          zone.offsets.push(value);
        }
        if (name === 'RRULE' || name === 'RDATE') zone.fixed = false;
      } else if (event && stack.length === 1) {
        check(name !== 'RECURRENCE-ID');
        if (name === 'EXDATE') {
          if (!event.has(name)) event.set(name, []);
          event.get(name).push({ params, value });
        } else if (['DTSTART','DTEND','STATUS','DURATION','RRULE','RDATE','EXRULE'].includes(name)) {
          check(!event.has(name));
          event.set(name, { params, value });
        }
      } else if (!stack.length && name === 'METHOD') check(component === 'PUBLISH');
    }
    check(!stack.length);
    for (const row of events) readEvent(row, dates, from, until, intervals);
    return { coverage: { from, until }, intervals };
  } catch {
    return null;
  }
}
