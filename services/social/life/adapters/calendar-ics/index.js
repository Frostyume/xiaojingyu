// 只读 ICS / CalDAV 日历适配器。
// 支持 VEVENT 的 UID/SUMMARY/DTSTART/DTEND/STATUS/LOCATION/DESCRIPTION、TZID 与 DAILY/WEEKLY RRULE；
// 全天事件（VALUE=DATE 或 8 位日期）标 allDay；按 lookaheadDays 截取未来窗口。
// kind: 'caldav' 严格只读（仅发 REPORT calendar-query + 必要的 calendar-multiget），零 PUT/DELETE/POST。
// 畸形日历抛错（由熔断记录），单个缺字段的事件跳过；合法的空日历返回 []。

import dns from 'node:dns';
import net from 'node:net';
import { busyWindow } from './busy-window.js';
import { checkCalendarUrlShape } from '../calendar-caldav/index.js';
import { isPrivateIp } from '../../../safe-fetch.js';
import { zonedParts } from '../../kernel/time.js';
import { sanitizeTitle } from '../../kernel/redact.js';

const DAY = 24 * 60 * 60 * 1000;
const MAX_EVENTS = 200;
const MAX_RRULE_CYCLES = 2000;
const MAX_MULTIGET_HREFS = 100;
const CALDAV_TIMEOUT_MS = 15000;
const CALDAV_QUERY_MAX_BYTES = 512 * 1024;
const CALDAV_MULTIGET_MAX_BYTES = 1024 * 1024;
const UNSAFE_CRED_RE = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const XML_ENTITIES = Object.freeze({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' });

function unfold(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

function unescapeIcs(text) {
  return String(text ?? '')
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseLine(line) {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const [name, ...rawParams] = head.split(';');
  const params = {};
  for (const item of rawParams) {
    const eq = item.indexOf('=');
    if (eq > 0) params[item.slice(0, eq).toUpperCase()] = item.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name.trim().toUpperCase(), params, value };
}

function wallToMs(y, mo, d, h, mi, s, timeZone) {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  const p = zonedParts(naive, timeZone);
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - naive;
  return naive - offset;
}

function resolveWall(y, mo, d, h, mi, s, tzid, timeZone) {
  if (tzid) {
    try { return wallToMs(y, mo, d, h, mi, s, tzid); }
    catch { return wallToMs(y, mo, d, h, mi, s, timeZone); }
  }
  return wallToMs(y, mo, d, h, mi, s, timeZone);
}

function cleanTzid(params) {
  const raw = params?.TZID;
  return raw ? String(raw).replace(/^"|"$/g, '').trim() : '';
}

function parseIcsParts(value) {
  const text = String(value ?? '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(text);
  if (m) {
    return {
      y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
      h: Number(m[4]), mi: Number(m[5]), s: Number(m[6]),
      isUtc: m[7] === 'Z', isDate: false,
    };
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (m) {
    return {
      y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
      h: 0, mi: 0, s: 0,
      isUtc: false, isDate: true,
    };
  }
  return null;
}

export function parseIcsDate(value, params = {}, timeZone = 'Asia/Shanghai') {
  const parts = parseIcsParts(value);
  if (!parts) return null;
  if (parts.isUtc) return Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s);
  return resolveWall(parts.y, parts.mo, parts.d, parts.h, parts.mi, parts.s, cleanTzid(params), timeZone);
}

function expandRrule(rruleValue, startField, startMs, endMs, exdates, since, until, timeZone) {
  const parts = new Map();
  for (const field of String(rruleValue ?? '').trim().toUpperCase().split(';')) {
    if (!field) continue;
    const eq = field.indexOf('=');
    if (eq <= 0) return null;
    const k = field.slice(0, eq).trim();
    const v = field.slice(eq + 1).trim();
    if (!k || !v || parts.has(k)) return null;
    parts.set(k, v);
  }
  const freq = parts.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY') return null;

  const startParts = parseIcsParts(startField.value);
  if (!startParts) return null;
  const tzid = cleanTzid(startField.params);

  let interval = 1;
  if (parts.has('INTERVAL')) {
    const n = Number(parts.get('INTERVAL'));
    if (!Number.isInteger(n) || n < 1 || n > 3650) return null;
    interval = n;
  }

  let count = Infinity;
  if (parts.has('COUNT')) {
    const n = Number(parts.get('COUNT'));
    if (!Number.isInteger(n) || n < 1) return null;
    count = n;
  }

  let untilMs = null;
  if (parts.has('UNTIL')) {
    const rawUntil = parts.get('UNTIL');
    untilMs = parseIcsDate(rawUntil, rawUntil.endsWith('Z') ? {} : startField.params, timeZone);
    if (untilMs == null) return null;
  }

  const startDayMs = Date.UTC(startParts.y, startParts.mo - 1, startParts.d);
  const startWeekday = (new Date(startDayMs).getUTCDay() + 6) % 7; // 0=MO .. 6=SU
  let offsets = [startWeekday];
  if (parts.has('BYDAY')) {
    if (freq !== 'WEEKLY') return null;
    const list = parts.get('BYDAY').split(',').map((d) => WEEKDAYS.indexOf(d.trim()));
    if (!list.length || list.includes(-1)) return null;
    offsets = [...new Set(list)].sort((a, b) => a - b);
  }

  const duration = endMs != null && endMs >= startMs ? endMs - startMs : null;
  const spanDays = interval * (freq === 'WEEKLY' ? 7 : 1);
  const skipped = freq === 'WEEKLY' ? offsets.filter((o) => o < startWeekday).length : 0;
  const searchFrom = since - (duration || 0) - DAY;
  const firstCycle = Math.max(0, Math.floor((searchFrom - startMs) / (spanDays * DAY)) - 1);

  const occs = [];
  for (let i = firstCycle; i < firstCycle + MAX_RRULE_CYCLES; i++) {
    const stepOffsets = freq === 'WEEKLY' ? offsets : [startWeekday];
    let pastWindow = false;
    for (let j = 0; j < stepOffsets.length; j++) {
      const k = i * stepOffsets.length + j - skipped;
      if (k < 0) continue;
      if (k >= count) { pastWindow = true; break; }
      const dayOffset = freq === 'WEEKLY'
        ? i * spanDays + stepOffsets[j] - startWeekday
        : i * spanDays;
      let occStart;
      if (startParts.isUtc) {
        occStart = Date.UTC(startParts.y, startParts.mo - 1, startParts.d + dayOffset, startParts.h, startParts.mi, startParts.s);
      } else {
        const occDay = new Date(Date.UTC(startParts.y, startParts.mo - 1, startParts.d + dayOffset));
        occStart = resolveWall(
          occDay.getUTCFullYear(), occDay.getUTCMonth() + 1, occDay.getUTCDate(),
          startParts.h, startParts.mi, startParts.s, tzid, timeZone,
        );
      }
      if (untilMs != null && occStart > untilMs) { pastWindow = true; break; }
      if (occStart > until + DAY) { pastWindow = true; break; }
      if (exdates.has(occStart)) continue;
      const occEnd = duration != null ? occStart + duration : null;
      if (occEnd != null && occEnd < since) continue;
      if (occStart > until) continue;
      if (occStart < since && !(occEnd && occEnd > since)) continue;
      occs.push({ start: occStart, end: occEnd });
      if (occs.length >= MAX_EVENTS) { pastWindow = true; break; }
    }
    if (pastWindow) break;
  }
  return occs;
}

/** 返回归一化草稿；解析失败抛错。 */
export function parseIcs(text, { timeZone = 'Asia/Shanghai', nowMs = Date.now(), lookaheadDays = 14 } = {}) {
  const body = unfold(text);
  if (!body.trim()) throw new Error('ICS 内容为空');
  if (!/BEGIN:VCALENDAR/i.test(body)) throw new Error('不是有效的 ICS（缺少 BEGIN:VCALENDAR）');
  const rawEvents = body.split(/BEGIN:VEVENT/i).slice(1);
  if (!rawEvents.length) return []; // 合法但暂时没有事件：不是故障
  const since = nowMs - DAY;
  const until = nowMs + Math.max(1, Math.min(60, Number(lookaheadDays) || 14)) * DAY;
  const items = [];
  let invalidEvents = 0;
  for (const chunk of rawEvents.slice(0, MAX_EVENTS * 2)) {
    const block = chunk.split(/END:VEVENT/i)[0];
    const fields = {};
    const exdates = new Set();
    let subDepth = 0;
    for (const line of block.split('\n')) {
      const parsed = parseLine(line.trim());
      if (!parsed) continue;
      // 跳过 VEVENT 内部嵌套子组件（如 VALARM），防止 DESCRIPTION:Event Reminder 覆盖事件正文。
      if (parsed.name === 'BEGIN') { subDepth += 1; continue; }
      if (parsed.name === 'END') { subDepth = Math.max(0, subDepth - 1); continue; }
      if (subDepth > 0) continue;
      if (parsed.name === 'EXDATE') {
        for (const rawDate of String(parsed.value ?? '').split(',')) {
          const ex = parseIcsDate(rawDate, parsed.params, timeZone);
          if (ex != null) exdates.add(ex);
        }
      } else {
        fields[parsed.name] = parsed;
      }
    }
    if (!fields.DTSTART) { invalidEvents += 1; continue; }
    const start = parseIcsDate(fields.DTSTART.value, fields.DTSTART.params, timeZone);
    if (!start) { invalidEvents += 1; continue; }
    const end = fields.DTEND ? parseIcsDate(fields.DTEND.value, fields.DTEND.params, timeZone) : null;
    const summary = sanitizeTitle(unescapeIcs(fields.SUMMARY?.value ?? ''), 120);
    const uidBase = unescapeIcs(fields.UID?.value ?? '').trim();
    const cancelled = /CANCELLED/i.test(fields.STATUS?.value ?? '');
    const allDay = /^DATE$/i.test(fields.DTSTART.params?.VALUE ?? '')
      || /^\d{8}$/.test(String(fields.DTSTART.value ?? '').trim());
    const location = sanitizeTitle(unescapeIcs(fields.LOCATION?.value ?? ''), 120);
    const rawDesc = sanitizeTitle(unescapeIcs(fields.DESCRIPTION?.value ?? ''), 200);
    const description = /^event\s+reminder$/i.test(rawDesc.trim()) ? '' : rawDesc;
    const meta = {};
    if (location) meta.location = location;
    if (description) meta.description = description;
    if (allDay) meta.allDay = true;

    let windows = null;
    if (fields.RRULE?.value) {
      windows = expandRrule(fields.RRULE.value, fields.DTSTART, start, end, exdates, since, until, timeZone);
    }
    if (windows === null) {
      if (end != null && end < since) continue;
      if (start > until) continue;
      if (start < since && !(end && end > since)) continue;
      windows = [{ start, end }];
    }
    if (!summary) continue;
    for (const occ of windows) {
      const uid = uidBase || `${summary}:${occ.start}`;
      items.push({
        kind: 'calendar',
        externalId: uid.slice(0, 200),
        title: summary,
        startsAt: occ.start,
        endsAt: occ.end,
        status: cancelled ? 'dismissed' : 'open',
        dedupeKey: `ics:${uid}:${occ.start}`,
        sourceRef: 'ics',
        source: 'calendar',
        ...(Object.keys(meta).length ? { meta } : {})
      });
      if (items.length >= MAX_EVENTS) break;
    }
    if (items.length >= MAX_EVENTS) break;
  }
  if (!items.length && invalidEvents) throw new Error(`ICS 事件全部无法解析（${invalidEvents} 条）`);
  return items;
}

export function allowedHosts(config = {}) {
  const hosts = [];
  for (const raw of [config?.url, config?.caldav?.url]) {
    try {
      const url = new URL(String(raw ?? ''));
      if (url.hostname) hosts.push(url.hostname.toLowerCase());
    } catch { /* 未配置或非法 URL：跳过 */ }
  }
  for (const host of Array.isArray(config.allowedHosts) ? config.allowedHosts : []) {
    const clean = String(host ?? '').trim().toLowerCase();
    if (clean) hosts.push(clean);
  }
  return [...new Set(hosts)];
}

function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (whole, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return XML_ENTITIES[entity] ?? whole;
  });
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlTagText(block, tag) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`, 'i');
  const match = re.exec(block);
  if (!match) return '';
  const inner = match[1];
  let out = '';
  let last = 0;
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let m;
  while ((m = cdataRe.exec(inner)) !== null) {
    out += decodeXmlEntities(inner.slice(last, m.index));
    out += m[1];
    last = cdataRe.lastIndex;
  }
  out += decodeXmlEntities(inner.slice(last));
  return out;
}

export function extractCaldavCalendarData(xml) {
  const body = String(xml ?? '');
  const calendarDataList = [];
  const missingHrefs = [];
  if (!/<(?:[\w.-]+:)?multistatus\b/i.test(body)) return { calendarDataList, missingHrefs };
  const responseRe = /<(?:[\w.-]+:)?response\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?response>/gi;
  const responses = body.match(responseRe) ?? [];
  for (const block of responses) {
    const data = xmlTagText(block, 'calendar-data').trim();
    if (data) {
      calendarDataList.push(data);
    } else {
      const href = xmlTagText(block, 'href').trim();
      if (href) missingHrefs.push(href);
    }
  }
  return { calendarDataList, missingHrefs };
}

export function mergeVCalendarsToSingleIcs(icsList) {
  const list = Array.isArray(icsList) ? icsList : [];
  const tzSeen = new Set();
  const timezones = [];
  const events = [];
  for (const raw of list) {
    const body = unfold(raw);
    if (!body.trim()) continue;
    const tzMatches = body.match(/BEGIN:VTIMEZONE\b[\s\S]*?END:VTIMEZONE/gi) ?? [];
    for (const block of tzMatches) {
      const tzMatch = /^TZID(?:;[^:]*)?:(.+)$/im.exec(block);
      const tzid = tzMatch ? tzMatch[1].trim().replace(/^"|"$/g, '').toLowerCase() : '';
      if (!tzid || tzSeen.has(tzid)) continue;
      tzSeen.add(tzid);
      timezones.push(block.trim());
    }
    const evMatches = body.match(/BEGIN:VEVENT\b[\s\S]*?END:VEVENT/gi) ?? [];
    for (const block of evMatches) {
      events.push(block.trim());
      if (events.length >= MAX_EVENTS * 2) break;
    }
    if (events.length >= MAX_EVENTS * 2) break;
  }
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...timezones, ...events, 'END:VCALENDAR'].join('\n');
}

function formatCaldavUtc(ms) {
  const d = new Date(ms);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function filterMultigetHrefs(rawHrefs, baseUrl) {
  const basePath = baseUrl.pathname;
  const seen = new Set();
  const out = [];
  for (const href of rawHrefs) {
    if (typeof href !== 'string' || !href || href.length > 512 || href.includes('\\') || UNSAFE_CRED_RE.test(href)) continue;
    let url;
    try { url = new URL(href, baseUrl); } catch { continue; }
    if (url.origin !== baseUrl.origin || url.username || url.password || url.search || url.hash) continue;
    if (!url.pathname.startsWith(basePath) || url.pathname === basePath) continue;
    const rel = url.pathname.slice(basePath.length);
    let decoded;
    try { decoded = decodeURIComponent(rel); } catch { continue; }
    if (!rel || decoded.includes('\\') || UNSAFE_CRED_RE.test(decoded)) continue;
    if (decoded.split('/').some((part) => !part || part === '.' || part === '..')) continue;
    const pathname = url.pathname;
    if (seen.has(pathname)) continue;
    seen.add(pathname);
    out.push(pathname);
    if (out.length >= MAX_MULTIGET_HREFS) break;
  }
  return out;
}

async function readBoundedText(response, maxBytes) {
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('CalDAV 响应超出大小上限');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('CalDAV 响应超出大小上限');
  return text;
}

async function caldavReport(fetchImpl, url, authHeader, xmlBody, maxBytes, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, CALDAV_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'REPORT',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        authorization: authHeader,
        'content-type': 'application/xml; charset=utf-8',
        accept: 'application/xml, text/xml;q=0.9',
        depth: '1',
      },
      body: xmlBody,
    });
    const status = Number(response?.status ?? 0);
    if (status !== 207 && status !== 200) {
      throw new Error(`CalDAV ${label}失败（HTTP ${status || '未知'}）`);
    }
    return await readBoundedText(response, maxBytes);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchCaldavIcs(config = {}, { nowMs = Date.now(), lookaheadDays = 14 } = {}) {
  const collectionUrl = String(config?.caldav?.url || config?.url || '').trim();
  const username = String(config?.caldav?.username || '');
  const password = String(config?.caldav?.password || '');
  if (!collectionUrl) throw new Error('未配置 CalDAV 地址');
  if (!username || !password) throw new Error('未配置 CalDAV 凭据');
  if (UNSAFE_CRED_RE.test(username) || UNSAFE_CRED_RE.test(password)) {
    throw new Error('CalDAV 凭据包含非法控制字符');
  }

  const checked = checkCalendarUrlShape(collectionUrl, { allowedHosts: config?.allowedHosts, collection: true });
  if (!checked.ok) throw new Error(checked.message || 'CalDAV 地址不安全');

  const hasCustomFetch = typeof config?.fetchImpl === 'function';
  const fetchImpl = hasCustomFetch ? config.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境缺少 fetch 实现');

  if (!hasCustomFetch && !net.isIP(checked.host)) {
    const records = await dns.promises.lookup(checked.host, { all: true, verbatim: true });
    if (!Array.isArray(records) || !records.length) {
      throw new Error('CalDAV 域名解析失败');
    }
    if (records.some((entry) => isPrivateIp(entry.address))) {
      throw new Error('CalDAV 域名解析到私网或回环地址，已拒绝');
    }
  }

  const authHeader = 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  const startMs = nowMs - DAY;
  const endMs = nowMs + Math.max(1, Math.min(60, Number(lookaheadDays) || 14)) * DAY;
  const queryXml =
    '<?xml version="1.0" encoding="utf-8" ?>\n' +
    '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">\n' +
    '  <D:prop><D:getetag/><C:calendar-data/></D:prop>\n' +
    '  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">' +
    `<C:time-range start="${formatCaldavUtc(startMs)}" end="${formatCaldavUtc(endMs)}"/>` +
    '</C:comp-filter></C:comp-filter></C:filter>\n' +
    '</C:calendar-query>';

  const queryResp = await caldavReport(fetchImpl, checked.url.toString(), authHeader, queryXml, CALDAV_QUERY_MAX_BYTES, '查询');
  const step1 = extractCaldavCalendarData(queryResp);
  const allData = [...step1.calendarDataList];

  if (step1.missingHrefs.length > 0) {
    const hrefs = filterMultigetHrefs(step1.missingHrefs, checked.url);
    if (hrefs.length > 0) {
      const multigetXml =
        '<?xml version="1.0" encoding="utf-8" ?>\n' +
        '<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">\n' +
        '  <D:prop><C:calendar-data/></D:prop>\n' +
        hrefs.map((href) => `  <D:href>${escapeXml(href)}</D:href>`).join('\n') + '\n' +
        '</C:calendar-multiget>';
      const multigetResp = await caldavReport(fetchImpl, checked.url.toString(), authHeader, multigetXml, CALDAV_MULTIGET_MAX_BYTES, '拉取');
      const step2 = extractCaldavCalendarData(multigetResp);
      allData.push(...step2.calendarDataList);
    }
  }

  return mergeVCalendarsToSingleIcs(allData);
}

export default {
  id: 'calendar-ics',
  maxBytes: 256 * 1024,
  allowedHosts,
  async sync({ config, http, now, recordCalendar }) {
    const options = { timeZone: config?.timezone || 'Asia/Shanghai', nowMs: now(), lookaheadDays: config?.lookaheadDays };
    if (config?.kind === 'caldav') {
      const icsText = await fetchCaldavIcs(config, options);
      const items = parseIcs(icsText, options);
      recordCalendar?.(busyWindow(unfold(icsText), options));
      return { items, cursor: null };
    }
    const url = String(config?.url ?? '').trim();
    if (!url) throw new Error('未配置 ICS 地址（simulation.lifeButler.adapters.calendar-ics.url）');
    const response = await http.fetch(url, { headers: { accept: 'text/calendar, text/plain;q=0.5' } });
    const items = parseIcs(response.body, options);
    recordCalendar?.(busyWindow(unfold(response.body), options));
    return {
      items,
      // Full-feed reads need no cursor. Subscription URLs can be private.
      cursor: null
    };
  }
};
