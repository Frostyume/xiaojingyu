// CalDAV 写适配器（纯 Node，可注入 fetchImpl）。默认只允许 HTTPS 公网端点，
// 拒绝 URL 内嵌凭据、私网/回环字面量及解析到内网的域名。每次操作至多发起
// 一次外部请求：超时/网络异常返回 uncertain，绝不隐式重试。
import dns from 'node:dns';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { isPrivateIp } from '../../../safe-fetch.js';

const MAX_TIMESTAMP = 253402300799999;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 2000;
const MAX_LOCATION = 300;
const MAX_UID = 200;
const MAX_ETAG = 512;
const MAX_URL = 2048;
const MAX_ICS_RESPONSE = 512 * 1024;
const MAX_RANGE_DAYS = 366;
const MAX_RANGE_EVENTS = 200;
const UID_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$/;
const UNSAFE_FIELD = /[\p{Cc}\p{Cs}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
const UNSAFE_URL = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

const failure = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
const safeTime = value => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_TIMESTAMP ? n : null;
};
const charLength = value => Array.from(String(value ?? '')).length;

export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/[\\;,]/g, '\\$&')
    .replace(/\r\n|\r|\n/g, '\\n');
}

export function unescapeIcsText(value) {
  return String(value ?? '').replace(/\\([\\,;nN])/g, (_, ch) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

export function isValidEventUid(uid) {
  return typeof uid === 'string' && UID_RE.test(uid);
}

function foldIcsLine(line) {
  const chars = Array.from(String(line));
  let out = '';
  let bytes = 0;
  for (const ch of chars) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > 75) {
      out += '\r\n ';
      bytes = 1;
    }
    out += ch;
    bytes += size;
  }
  return out;
}

export function formatIcsUtc(ms) {
  const d = new Date(ms);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function parseIcsUtc(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_TIMESTAMP) return null;
  const round = new Date(ms);
  if (round.getUTCFullYear() !== y || round.getUTCMonth() + 1 !== mo || round.getUTCDate() !== d ||
      round.getUTCHours() !== h || round.getUTCMinutes() !== mi || round.getUTCSeconds() !== s) return null;
  return ms;
}

function validateIcsField(value, { name, required = false, max }) {
  if (value == null) value = '';
  if (typeof value !== 'string') return failure('caldav-invalid-input', `${name} 必须是字符串。`, { field: name });
  if (UNSAFE_FIELD.test(value)) {
    return failure('caldav-ics-injection', `${name} 含有换行、控制字符或双向控制符，已拒绝。`, { field: name, reason: 'ics-injection' });
  }
  const text = value.trim();
  if (required && !text) return failure('caldav-invalid-input', `${name} 不能为空。`, { field: name });
  if (charLength(text) > max) return failure('caldav-invalid-input', `${name} 超过长度上限。`, { field: name });
  return { ok: true, value: text };
}

function validateUidField(uid, { required = false } = {}) {
  if (uid == null || uid === '') {
    return required
      ? failure('caldav-invalid-input', '缺少事件 UID。', { field: 'UID' })
      : { ok: true, value: null };
  }
  if (typeof uid !== 'string') return failure('caldav-invalid-input', 'UID 必须是字符串。', { field: 'UID' });
  if (UNSAFE_FIELD.test(uid)) return failure('caldav-ics-injection', 'UID 含有换行或控制字符，已拒绝。', { field: 'UID', reason: 'ics-injection' });
  if (!UID_RE.test(uid)) return failure('caldav-invalid-input', 'UID 含有不支持或不安全字符。', { field: 'UID' });
  return { ok: true, value: uid };
}

function validateEtag(etag) {
  if (typeof etag !== 'string') return failure('caldav-invalid-input', '缺少有效的 ETag。', { field: 'etag' });
  if (UNSAFE_FIELD.test(etag)) return failure('caldav-invalid-input', 'ETag 含有换行或控制字符，已拒绝。', { field: 'etag' });
  const value = etag.trim();
  if (!value || value.length > MAX_ETAG) return failure('caldav-invalid-input', 'ETag 无效。', { field: 'etag' });
  return { ok: true, value };
}

export function validateEventDraft(input, { requireUid = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure('caldav-invalid-input', '事件参数必须是对象。');
  }
  const uid = validateUidField(input.uid, { required: requireUid });
  if (!uid.ok) return uid;
  const title = validateIcsField(input.title ?? input.summary, { name: 'SUMMARY', required: true, max: MAX_TITLE });
  if (!title.ok) return title;
  const description = validateIcsField(input.description ?? input.note ?? '', { name: 'DESCRIPTION', required: false, max: MAX_DESCRIPTION });
  if (!description.ok) return description;
  const location = validateIcsField(input.location ?? '', { name: 'LOCATION', required: false, max: MAX_LOCATION });
  if (!location.ok) return location;
  const startAt = safeTime(input.startAt);
  const endAt = safeTime(input.endAt);
  if (startAt === null || endAt === null) return failure('caldav-invalid-input', '事件起止时间必须是有效的毫秒时间戳。', { field: 'startAt' });
  if (endAt <= startAt) return failure('caldav-invalid-input', '事件结束时间必须晚于开始时间。', { field: 'endAt' });
  if (endAt - startAt > MAX_DURATION_MS) return failure('caldav-invalid-input', '单个事件时长不能超过 24 小时。', { field: 'endAt' });
  return { ok: true, uid: uid.value, title: title.value, description: description.value,
    location: location.value, startAt, endAt };
}

function buildEventIcs(draft, { nowMs }) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//xiaojingyu//calendar-caldav 0.1//ZH',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(draft.uid)}`,
    `DTSTAMP:${formatIcsUtc(nowMs)}`,
    `DTSTART:${formatIcsUtc(draft.startAt)}`,
    `DTEND:${formatIcsUtc(draft.endAt)}`,
    `SUMMARY:${escapeIcsText(draft.title)}`,
    ...(draft.description ? [`DESCRIPTION:${escapeIcsText(draft.description)}`] : []),
    ...(draft.location ? [`LOCATION:${escapeIcsText(draft.location)}`] : []),
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

function resultText(value, max) {
  return Array.from(String(value ?? '').replace(UNSAFE_FIELD, ' ').replace(/\s+/gu, ' ').trim())
    .slice(0, max).join('');
}

function parseVEventsIcs(text) {
  const unfolded = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
  if (!/BEGIN:VCALENDAR/i.test(unfolded)) return null;
  const chunks = unfolded.split(/BEGIN:VEVENT/i).slice(1);
  if (!chunks.length) return [];
  const events = [];
  for (const chunk of chunks) {
    const block = chunk.split(/END:VEVENT/i)[0];
    const fields = new Map();
    let alarmDepth = 0;
    for (const rawLine of block.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const upper = line.toUpperCase();
      if (upper === 'BEGIN:VALARM') { alarmDepth++; continue; }
      if (upper === 'END:VALARM') { alarmDepth = Math.max(0, alarmDepth - 1); continue; }
      if (alarmDepth > 0) continue;
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const head = line.slice(0, colon);
      const name = head.split(';')[0].toUpperCase();
      if (!fields.has(name)) fields.set(name, line.slice(colon + 1));
    }
    const startAt = parseIcsUtc(fields.get('DTSTART'));
    const endAt = parseIcsUtc(fields.get('DTEND'));
    const rawUid = fields.get('UID');
    if (!rawUid || startAt === null || endAt === null || endAt <= startAt) continue;
    const uid = unescapeIcsText(rawUid).trim();
    if (!isValidEventUid(uid)) continue;
    const title = resultText(unescapeIcsText(fields.get('SUMMARY') ?? ''), MAX_TITLE);
    if (!title) continue;
    events.push({
      uid,
      title,
      startAt,
      endAt,
      description: resultText(unescapeIcsText(fields.get('DESCRIPTION') ?? ''), MAX_DESCRIPTION),
      location: resultText(unescapeIcsText(fields.get('LOCATION') ?? ''), MAX_LOCATION),
      status: (resultText(unescapeIcsText(fields.get('STATUS') ?? 'CONFIRMED'), 32) || 'CONFIRMED').toUpperCase(),
    });
  }
  return events;
}

function xmlDecode(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16) || 32))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec) || 32));
}

function xmlField(block, tag) {
  const escaped = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<(?:[\\w.-]+:)?${escaped}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${escaped}>`, 'i').exec(block);
  if (!match) return '';
  const raw = match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return xmlDecode(raw);
}

function parseMultistatus(xml, baseUrl, range) {
  const body = String(xml ?? '');
  if (!/<(?:[\w.-]+:)?multistatus\b/i.test(body)) return null;
  const responseRe = /<(?:[\w.-]+:)?response\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?response>/gi;
  const responses = body.match(responseRe) ?? [];
  const out = [];
  for (const block of responses) {
    const href = xmlField(block, 'href').trim();
    const etag = resultText(xmlField(block, 'getetag').trim(), MAX_ETAG) || null;
    const data = xmlField(block, 'calendar-data');
    if (!data) continue;
    const events = parseVEventsIcs(data);
    if (!events) continue;
    let safeHref = null;
    if (href) {
      const resolved = resolveResource(baseUrl, null, href);
      if (resolved.ok) safeHref = resolved.href;
    }
    for (const event of events) {
      if (!(event.startAt < range.endAt && event.endAt > range.startAt)) continue;
      const item = { ...event, etag, ...(safeHref ? { href: safeHref } : {}) };
      out.push({ ...item, description: resultText(item.description, MAX_DESCRIPTION), location: resultText(item.location, MAX_LOCATION) });
      if (out.length >= MAX_RANGE_EVENTS) break;
    }
    if (out.length >= MAX_RANGE_EVENTS) break;
  }
  out.sort((a, b) => a.startAt - b.startAt || a.uid.localeCompare(b.uid));
  return out;
}

function hostAllowed(hostname, patterns) {
  const host = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  for (const raw of patterns) {
    const pattern = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern) return true;
  }
  return false;
}

export function checkCalendarUrlShape(raw, { allowedHosts = [], collection = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_URL || UNSAFE_URL.test(raw)) {
    return failure('caldav-unsafe-url', 'CalDAV 地址无效或包含控制字符。');
  }
  let url;
  try { url = new URL(raw.trim()); } catch {
    return failure('caldav-unsafe-url', 'CalDAV 地址无法解析。');
  }
  if (url.protocol !== 'https:') return failure('caldav-unsafe-url', 'CalDAV 仅允许 HTTPS 端点。');
  if (url.username || url.password) return failure('caldav-unsafe-url', 'CalDAV 地址不能内嵌账号或密码。');
  if (url.search || url.hash) return failure('caldav-unsafe-url', 'CalDAV 地址不能包含查询串或片段。');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) return failure('caldav-unsafe-url', 'CalDAV 地址缺少主机名。');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return failure('caldav-unsafe-url', 'CalDAV 禁止访问本机或内网域名。');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) return failure('caldav-unsafe-url', 'CalDAV 禁止访问私网或回环地址。');
  } else if (!host.includes('.')) {
    return failure('caldav-unsafe-url', 'CalDAV 主机名必须是完整的公网域名或 IP。');
  }
  const patterns = Array.isArray(allowedHosts) ? allowedHosts : [];
  if (patterns.length && !hostAllowed(host, patterns)) {
    return failure('caldav-unsafe-url', `CalDAV 域名不在白名单：${host}`);
  }
  if (collection && !url.pathname.endsWith('/')) url.pathname += '/';
  return { ok: true, url, host };
}

function resolveResource(baseUrl, uid, href) {
  const basePath = baseUrl.pathname;
  let url;
  if (href != null) {
    if (typeof href !== 'string' || !href || href.length > 512 || UNSAFE_URL.test(href) || href.includes('\\')) {
      return failure('caldav-invalid-input', '事件资源位置无效。', { field: 'href' });
    }
    try { url = new URL(href, baseUrl); } catch {
      return failure('caldav-invalid-input', '事件资源位置无法解析。', { field: 'href' });
    }
    if (url.origin !== baseUrl.origin || url.username || url.password || url.search || url.hash) {
      return failure('caldav-invalid-input', '事件资源位置必须位于当前 CalDAV 日历集合内。', { field: 'href' });
    }
  } else {
    url = new URL(encodeURIComponent(uid) + '.ics', baseUrl);
  }
  if (url.origin !== baseUrl.origin || !url.pathname.startsWith(basePath) || url.pathname === basePath) {
    return failure('caldav-invalid-input', '事件资源位置越出当前 CalDAV 日历集合。', { field: 'href' });
  }
  const hrefValue = url.pathname.slice(basePath.length);
  let decoded = '';
  try { decoded = decodeURIComponent(hrefValue); } catch {
    return failure('caldav-invalid-input', '事件资源位置编码无效。', { field: 'href' });
  }
  if (!hrefValue || decoded.includes('\\') || UNSAFE_FIELD.test(decoded) ||
      decoded.split('/').some(part => !part || part === '.' || part === '..')) {
    return failure('caldav-invalid-input', '事件资源位置无效。', { field: 'href' });
  }
  return { ok: true, url, href: hrefValue };
}

function headerOf(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value == null ? '' : String(value);
  }
  const key = Object.keys(headers).find(item => item.toLowerCase() === name.toLowerCase());
  if (!key) return '';
  const value = headers[key];
  return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
}

function safeHeaderValue(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || UNSAFE_FIELD.test(value)) return null;
  return value;
}

function buildBaseHeaders(options = {}) {
  const headers = {};
  const entries = options.headers && typeof options.headers === 'object' && !Array.isArray(options.headers)
    ? Object.entries(options.headers) : [];
  for (const [name, raw] of entries.slice(0, 20)) {
    if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) continue;
    const value = safeHeaderValue(String(raw ?? ''));
    if (value) headers[name] = value;
  }
  const auth = options.credentials && typeof options.credentials === 'object'
    ? options.credentials : options.username ? { username: options.username, password: options.password } : null;
  if (auth && typeof auth.username === 'string' && typeof auth.password === 'string' && !UNSAFE_FIELD.test(auth.username + auth.password)) {
    headers.Authorization = 'Basic ' + Buffer.from(auth.username + ':' + auth.password, 'utf8').toString('base64');
  } else if (typeof options.token === 'string' && safeHeaderValue(options.token)) {
    headers.Authorization = 'Bearer ' + options.token;
  } else if (typeof options.authorization === 'string') {
    const value = safeHeaderValue(options.authorization);
    if (value) headers.Authorization = value;
  }
  return headers;
}

function mapHttpFailure(status) {
  if (status === 409 || status === 412) {
    return failure('caldav-conflict', `日历资源版本冲突（HTTP ${status}），请重新读取后再试。`, { status });
  }
  if (status === 401 || status === 403) return failure('caldav-auth', `CalDAV 认证失败（HTTP ${status}）。`, { status });
  if (status === 404) return failure('caldav-not-found', '未找到日历事件或集合（HTTP 404）。', { status });
  if (status === 429) return failure('caldav-rate-limited', 'CalDAV 服务限流（HTTP 429）。', { status });
  if (status >= 300 && status < 400) return failure('caldav-redirect', `CalDAV 不允许未校验重定向（HTTP ${status}）。`, { status });
  if (status === 408 || status >= 500) {
    return failure('caldav-uncertain', `CalDAV 服务响应异常（HTTP ${status}），结果未确认，未自动重试。`, { uncertain: true, status });
  }
  return failure('caldav-http', `CalDAV 请求失败（HTTP ${status}）。`, { status });
}

export function createCalendarDavAdapter(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const config = opts.config && typeof opts.config === 'object' ? { ...opts.config, ...opts } : opts;
  const calendarUrlRaw = String(config.calendarUrl ?? config.url ?? config.baseUrl ?? config.endpoint ?? '').trim();
  const fetchImpl = typeof config.fetchImpl === 'function' ? config.fetchImpl : globalThis.fetch;
  const timeoutMs = Number.isSafeInteger(Number(config.timeoutMs))
    ? Math.min(60000, Math.max(10, Number(config.timeoutMs))) : 15000;
  const allowedHosts = Array.isArray(config.allowedHosts) ? config.allowedHosts : [];
  const customFetch = typeof config.fetchImpl === 'function';
  const resolver = typeof config.resolve === 'function'
    ? config.resolve
    : (customFetch ? null : async host => dns.promises.lookup(host, { all: true, verbatim: true }));
  const baseHeaders = buildBaseHeaders(config);
  const clock = typeof config.now === 'function' ? config.now : Date.now;

  function baseEndpoint() {
    if (!calendarUrlRaw) return failure('caldav-unconfigured', '未配置 CalDAV 日历集合地址。');
    return checkCalendarUrlShape(calendarUrlRaw, { allowedHosts, collection: true });
  }

  async function validateRemoteUrl(raw) {
    const shape = checkCalendarUrlShape(raw, { allowedHosts });
    if (!shape.ok) return shape;
    if (resolver && !net.isIP(shape.host)) {
      let addresses;
      try { addresses = await resolver(shape.host); } catch {
        return failure('caldav-unsafe-url', 'CalDAV 域名解析失败，已拒绝。');
      }
      const list = Array.isArray(addresses) ? addresses : [addresses];
      if (!list.length) return failure('caldav-unsafe-url', 'CalDAV 域名没有解析结果，已拒绝。');
      for (const item of list) {
        const ip = typeof item === 'string' ? item : item?.address;
        if (!ip || isPrivateIp(ip)) return failure('caldav-unsafe-url', 'CalDAV 域名解析到内网或回环地址，已拒绝。');
      }
    }
    return shape;
  }

  async function requestOnce(method, targetUrl, { headers = {}, body } = {}) {
    if (typeof fetchImpl !== 'function') return failure('caldav-unconfigured', 'CalDAV fetch 实现不可用。');
    const checked = await validateRemoteUrl(targetUrl.toString());
    if (!checked.ok) return checked;
    const controller = new AbortController();
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
        resolve({ timeout: true });
      }, timeoutMs);
      timer.unref?.();
    });
    let outcome;
    try {
      const pending = Promise.resolve().then(() => fetchImpl(checked.url.toString(), {
        method, headers: { ...baseHeaders, ...headers },
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual', signal: controller.signal,
      }));
      outcome = await Promise.race([
        pending.then(value => ({ response: value }), error => ({ error })),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome?.timeout) return failure('caldav-uncertain', 'CalDAV 请求超时，结果未知，未自动重试。', { uncertain: true });
    if (outcome?.error || !outcome?.response || typeof outcome.response !== 'object') {
      return failure('caldav-uncertain', 'CalDAV 网络异常或响应无效，结果未知，未自动重试。', { uncertain: true });
    }
    const response = outcome.response;
    const status = Number(response.status) || 0;
    if (status <= 0) {
      return failure('caldav-uncertain', 'CalDAV 响应状态未知，结果未确认，未自动重试。', { uncertain: true });
    }
    const rawEtag = headerOf(response.headers, 'etag').trim();
    const etag = rawEtag && rawEtag.length <= MAX_ETAG && !UNSAFE_FIELD.test(rawEtag) ? rawEtag : null;
    return { ok: true, response, status, etag };
  }

  async function readResponseText(response) {
    let timer;
    try {
      const reading = Promise.resolve().then(() => typeof response.text === 'function' ? response.text() : '');
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      });
      const raw = await Promise.race([reading, timeout]);
      if (raw == null) return failure('caldav-uncertain', 'CalDAV 响应读取超时，结果未知，未自动重试。', { uncertain: true });
      const value = String(raw);
      if (Buffer.byteLength(value, 'utf8') > MAX_ICS_RESPONSE) {
        return failure('caldav-invalid-response', 'CalDAV 返回内容超过大小上限。');
      }
      return { ok: true, text: value };
    } catch {
      return failure('caldav-invalid-response', 'CalDAV 响应读取失败。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function createEvent(input) {
    const base = baseEndpoint();
    if (!base.ok) return base;
    const draft = validateEventDraft(input, { requireUid: false });
    if (!draft.ok) return draft;
    const uid = draft.uid || `cal-${randomUUID()}`;
    const resource = resolveResource(base.url, uid, null);
    if (!resource.ok) return resource;
    const ics = buildEventIcs({ ...draft, uid }, { nowMs: safeTime(clock()) ?? Date.now() });
    const sent = await requestOnce('PUT', resource.url, {
      headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' }, body: ics,
    });
    if (!sent.ok) return sent;
    if (sent.status < 200 || sent.status >= 300) return mapHttpFailure(sent.status);
    const location = headerOf(sent.response.headers, 'location').trim();
    const located = location ? resolveResource(base.url, null, location) : null;
    return { ok: true, action: 'create', uid, etag: sent.etag, status: sent.status,
      href: located?.ok ? located.href : resource.href };
  }

  async function updateEvent(input) {
    const base = baseEndpoint();
    if (!base.ok) return base;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return failure('caldav-invalid-input', '更新参数必须是单个事件对象。');
    }
    const draft = validateEventDraft(input, { requireUid: true });
    if (!draft.ok) return draft;
    const etag = validateEtag(input.etag);
    if (!etag.ok) return etag;
    const resource = resolveResource(base.url, draft.uid, input.href ?? null);
    if (!resource.ok) return resource;
    const ics = buildEventIcs(draft, { nowMs: safeTime(clock()) ?? Date.now() });
    const sent = await requestOnce('PUT', resource.url, {
      headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-Match': etag.value }, body: ics,
    });
    if (!sent.ok) return sent;
    if (sent.status < 200 || sent.status >= 300) return mapHttpFailure(sent.status);
    return { ok: true, action: 'update', uid: draft.uid, etag: sent.etag, status: sent.status, href: resource.href };
  }

  async function cancelEvent(input) {
    const base = baseEndpoint();
    if (!base.ok) return base;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Array.isArray(input.uid)) {
      return failure('caldav-invalid-input', '取消参数必须是单个事件对象，禁止批量取消。');
    }
    const uid = validateUidField(input.uid, { required: true });
    if (!uid.ok) return uid;
    const etag = validateEtag(input.etag);
    if (!etag.ok) return etag;
    const resource = resolveResource(base.url, uid.value, input.href ?? null);
    if (!resource.ok) return resource;
    const sent = await requestOnce('DELETE', resource.url, {
      headers: { 'Accept': 'application/xml, text/calendar; charset=utf-8, */*;q=0.5', 'If-Match': etag.value },
    });
    if (!sent.ok) return sent;
    if (sent.status < 200 || sent.status >= 300) return mapHttpFailure(sent.status);
    return { ok: true, action: 'cancel', uid: uid.value, etag: sent.etag, status: sent.status, href: resource.href };
  }

  async function getEvent(input) {
    const base = baseEndpoint();
    if (!base.ok) return base;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return failure('caldav-invalid-input', '读取参数必须是单个事件对象。');
    }
    const uid = validateUidField(input.uid, { required: true });
    if (!uid.ok) return uid;
    const resource = resolveResource(base.url, uid.value, input.href ?? null);
    if (!resource.ok) return resource;
    const sent = await requestOnce('GET', resource.url, {
      headers: { 'Accept': 'text/calendar, application/octet-stream;q=0.5' },
    });
    if (!sent.ok) return sent;
    if (sent.status !== 200) return mapHttpFailure(sent.status);
    const body = await readResponseText(sent.response);
    if (!body.ok) return body;
    const events = parseVEventsIcs(body.text);
    if (!events || !events.length) return failure('caldav-invalid-response', 'CalDAV 返回的日历内容无效。', { status: sent.status });
    const event = events.find(item => item.uid === uid.value) || events[0];
    return { ok: true, etag: sent.etag, status: sent.status, event };
  }

  async function listRange(input = {}) {
    const base = baseEndpoint();
    if (!base.ok) return base;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return failure('caldav-invalid-input', '时间范围参数必须是对象。');
    }
    const startAt = safeTime(input.startAt ?? input.start);
    const endAt = safeTime(input.endAt ?? input.end);
    if (startAt === null || endAt === null || endAt <= startAt) {
      return failure('caldav-invalid-input', '时间范围无效。', { field: 'range' });
    }
    if (endAt - startAt > MAX_RANGE_DAYS * MAX_DURATION_MS) {
      return failure('caldav-invalid-input', '时间范围不能超过 366 天。', { field: 'range' });
    }
    const query = [
      '<?xml version="1.0" encoding="utf-8" ?>',
      '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
      '  <D:prop><D:getetag/><C:calendar-data/></D:prop>',
      '  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">',
      `    <C:time-range start="${formatIcsUtc(startAt)}" end="${formatIcsUtc(endAt)}"/>`,
      '  </C:comp-filter></C:comp-filter></C:filter>',
      '</C:calendar-query>',
    ].join('\n');
    const sent = await requestOnce('REPORT', base.url, {
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Depth': '1', 'Accept': 'application/xml, text/xml;q=0.5' },
      body: query,
    });
    if (!sent.ok) return sent;
    if (sent.status !== 207 && sent.status !== 200) return mapHttpFailure(sent.status);
    const body = await readResponseText(sent.response);
    if (!body.ok) return body;
    const events = parseMultistatus(body.text, base.url, { startAt, endAt });
    if (!events) return failure('caldav-invalid-response', 'CalDAV 多状态响应无效。', { status: sent.status });
    return { ok: true, count: events.length, events, status: sent.status };
  }

  return {
    id: 'calendar-caldav',
    calendarUrl: calendarUrlRaw,
    createEvent, updateEvent, cancelEvent, getEvent, listRange,
    checkUrl: () => baseEndpoint(),
  };
}

const asClient = target => target && typeof target.createEvent === 'function' &&
  typeof target.updateEvent === 'function' && typeof target.cancelEvent === 'function' &&
  typeof target.getEvent === 'function' && typeof target.listRange === 'function'
  ? target : createCalendarDavAdapter(target);

export function createEvent(optionsOrClient, input) {
  return asClient(optionsOrClient).createEvent(input);
}

export function updateEvent(optionsOrClient, input) {
  return asClient(optionsOrClient).updateEvent(input);
}

export function cancelEvent(optionsOrClient, input) {
  return asClient(optionsOrClient).cancelEvent(input);
}

export function getEvent(optionsOrClient, input) {
  return asClient(optionsOrClient).getEvent(input);
}

export function listRange(optionsOrClient, input) {
  return asClient(optionsOrClient).listRange(input);
}

export default {
  id: 'calendar-caldav',
  create: createCalendarDavAdapter,
  checkCalendarUrlShape,
  createEvent,
  updateEvent,
  cancelEvent,
  getEvent,
  listRange,
};
