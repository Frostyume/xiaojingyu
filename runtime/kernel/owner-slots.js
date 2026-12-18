import { createHash } from 'node:crypto';
import { calendarSlots } from './calendar-slots.js';

const placeholder = '请在主人私聊重新核对日历空档。';
const help = '可以问“帮我找明天 30 分钟空档”或“今天有一小时空闲时间吗？”支持今天或明天的 30、60 分钟空档，按本机时间 09:00–18:00 核对，不预约。';
const unavailable = '当前无法核对空档。请检查日历授权、最近 24 小时的同步和当天 09:00–18:00 的覆盖范围。未预约。';
const required = '空档查询暂不可用，请检查委托、提醒、主人私聊权限和消息存储。未预约。';
const stale = '消息时间或编号无法核实，请重新发送空档查询。未预约。';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const lifetime = 5 * 60000;
const duration = new Map([
  ['半小时', 30], ['半个小时', 30], ['三十分钟', 30], ['30分钟', 30],
  ['一小时', 60], ['一个小时', 60], ['1小时', 60], ['1个小时', 60], ['六十分钟', 60], ['60分钟', 60],
]);

// Match a request for an interval, not a general conversation about free time.
export function slotRequest(text) {
  if (typeof text !== 'string' || text.length > 256) return null;
  const compact = text.normalize('NFKC').replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[?。！!]$/, '');
  if (/^(?:(?:查|找|查询|查看)(?:日历)?空档|(?:日历)?空档(?:查询)?帮助|空档查询)$/.test(compact)) return { help: true };
  const explicit = /^(?:请)?(?:帮我|给我|替我)?(?:找找|找|查查|查询|查看|查|看看|看)(?:一下|一个|一段|个)?/;
  const direct = /^(?:查|找|查询|查看)空档(今天|明天|后天)(.+)$/.exec(compact);
  const phrase = direct ? direct[1] + direct[2] + '空档' : compact.replace(explicit, '');
  const match = /^(今天|明天|后天)?(?:的|我)?(?:是否有|有没有|什么时候有|还能找出|有)?(?:一个|一段)?((?:\d{1,3}|[一二三四五六七八九十半两]{1,3})(?:分钟|个?小时))?的?(?:空档|空闲时间|空闲时段|空余时间|空闲|空)(?:吗|么|呢)?$/.exec(phrase);
  if (!match || (!match[1] && compact === phrase) || (!match[2] && compact === phrase && !phrase.includes('空档'))) return null;
  const minutes = duration.get(match[2]);
  if (!minutes || !['今天', '明天'].includes(match[1]) || /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(text)) return { help: true };
  return { day: match[1] === '今天' ? 'today' : 'tomorrow', minutes };
}

export const slotReply = payload => !!payload &&
  (Object.hasOwn(payload, 'slotRef') || payload.text === placeholder);

function render(result) {
  const day = result.day === 'today' ? '今天' : '明天';
  const header = day + ' ' + result.date + ' · ' + result.minutes + ' 分钟候选空档（本机时间 09:00–18:00）';
  const choices = result.rows.length ? result.rows.map(({ start, end }) => start + '–' + end).join('、')
    : '在核对范围内没有找到符合条件的空档。';
  return [header, choices, '日历同步于 ' + result.syncedText + '。仅核对已同步的忙碌时段和委托下次提醒，未预约。'].join('\n');
}

export function createOwnerSlots({ calendar, ownerRows, allowed, owner, target, now }) {
  function source() {
    const snapshot = calendar();
    if (!snapshot) return null;
    const tasks = ownerRows();
    const reminders = tasks.filter(t => !t.watch && ['active', 'waiting_external'].includes(t.status))
      .map(t => [t.id, t.schedule_version, t.status, t.next_check_at, t.expires_at, t.notification_kind,
        t.authorization?.revoked, t.authorization?.explicit]).sort(([a], [b]) => a.localeCompare(b));
    const revision = hash([snapshot.revision, snapshot.at, snapshot.coverage?.from, snapshot.coverage?.until,
      snapshot.intervals.map(i => [i.start, i.end]), reminders]);
    return { calendar: snapshot, tasks, revision };
  }
  const proof = (marker, revision, at, until, day, minutes) =>
    hash([owner(), target(), marker, revision, at, until, day, minutes, new Date(at).getTimezoneOffset()]);

  function prepare(request, marker, reference) {
    if (request.help) return { text: help };
    const at = now();
    if (!reference || reference > at || at - reference >= lifetime ||
        new Date(at).toDateString() !== new Date(reference).toDateString()) return { text: stale };
    if (!allowed()) return { text: required };
    try {
      const input = source();
      if (!input) return { text: unavailable };
      const { day, minutes } = request;
      const result = calendarSlots({ ...input, day, minutes, now: at });
      if (result.state !== 'ready') return { text: unavailable };
      const until = result.expires;
      return { text: placeholder, slotRef: { at, until, proof: proof(marker, input.revision, at, until, day, minutes) } };
    } catch { return { text: unavailable }; }
  }

  function delivery(item) {
    const p = item.payload, ref = p.slotRef;
    const current = now();
    if (!ref || p.text !== placeholder || Object.keys(p).sort().join(',') !== 'owner,slotRef,text,type' ||
        Object.keys(ref).sort().join(',') !== 'at,proof,until' || !/^[a-f0-9]{64}$/.test(ref.proof) ||
        !Number.isSafeInteger(item.createdAt) || item.createdAt > current || !Number.isSafeInteger(ref.at) ||
        ref.at <= 0 || ref.at > item.createdAt || !Number.isSafeInteger(ref.until) || ref.until <= current ||
        ref.until > ref.at + lifetime || new Date(ref.at).toDateString() !== new Date(current).toDateString() ||
        !allowed()) return null;
    const input = source();
    if (!input) return null;
    // Only four possible requests. Recover the match without storing the
    // requested day, duration, calendar revision or the suggested intervals.
    for (const day of ['today', 'tomorrow']) for (const minutes of [30, 60]) {
      if (ref.proof !== proof(item.dedupeKey, input.revision, ref.at, ref.until, day, minutes)) continue;
      const result = calendarSlots({ ...input, day, minutes, now: ref.at });
      if (result.state === 'ready' && result.expires === ref.until && now() < ref.until) return render(result);
    }
    return null;
  }
  return { prepare, delivery };
}
