import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createCalendarDavAdapter, checkCalendarUrlShape, escapeIcsText, unescapeIcsText,
  createEvent, updateEvent, cancelEvent, getEvent, listRange,
} from '../services/social/life/adapters/calendar-caldav/index.js';
import {
  createCalendarWrite, previewCalendarWrite, applyCalendarWrite, reconcileCalendarWrite,
  DEFAULT_CALENDAR_WRITE, CALENDAR_WRITE_CODES,
} from '../runtime/kernel/calendar-write.js';

const BASE = 'https://dav.example.test/cal/';
const NOW = Date.UTC(2026, 11, 20, 1, 0, 0); // 2026-12-20 09:00 Asia/Shanghai
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function xmlEscape(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function response(status, body = '', headers = {}) {
  return { status, headers, text: async () => String(body), arrayBuffer: async () => Buffer.from(String(body)) };
}

function createCalDavMock() {
  const resources = new Map();
  const calls = [];
  let tamper = null;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = String(value);
    const rel = parsed.origin === 'https://dav.example.test' && parsed.pathname.startsWith('/cal/')
      ? parsed.pathname.slice('/cal/'.length) : null;
    calls.push({ method, rel, url: parsed.toString(), headers, body: init.body == null ? null : String(init.body) });
    if (rel === null) return response(404);
    if (method === 'PUT') {
      const existing = resources.get(rel);
      const ifNone = headers['if-none-match'];
      const ifMatch = headers['if-match'];
      if (ifNone && ifMatch) return response(400);
      if (ifNone && ifNone !== '*') return response(400);
      if (!ifNone && !ifMatch) return response(400);
      if (ifNone === '*' && existing) return response(412);
      if (ifMatch && (!existing || existing.etag !== ifMatch)) return response(412);
      let ics = String(init.body ?? '');
      if (tamper) ics = String(tamper(ics, rel, existing));
      const version = existing ? existing.version + 1 : 1;
      const etag = `"v${version}-${rel}"`;
      resources.set(rel, { ics, etag, version });
      return response(existing ? 204 : 201, '', { etag });
    }
    if (method === 'GET') {
      const existing = resources.get(rel);
      if (!existing) return response(404);
      return response(200, existing.ics, { etag: existing.etag, 'content-type': 'text/calendar; charset=utf-8' });
    }
    if (method === 'DELETE') {
      const existing = resources.get(rel);
      if (!existing) return response(404);
      if (headers['if-match'] !== existing.etag) return response(412);
      resources.delete(rel);
      return response(204);
    }
    if (method === 'REPORT') {
      const items = [...resources.entries()].map(([key, entry]) =>
        `<d:response><d:href>/cal/${key}</d:href><d:propstat><d:prop>` +
        `<d:getetag>${xmlEscape(entry.etag)}</d:getetag>` +
        `<cal:calendar-data>${xmlEscape(entry.ics)}</cal:calendar-data>` +
        `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('');
      return response(207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">${items}</d:multistatus>`,
        { 'content-type': 'application/xml' });
    }
    return response(405);
  };
  return {
    resources,
    calls,
    fetch,
    setTamper(fn) { tamper = fn; },
    count(method) { return calls.filter(call => call.method === method).length; },
  };
}

function makeWriter(t, {
  config = {}, server = null, fetchImpl = null, adapter = null, ledgerDbPath = null, db = null,
  now = NOW, extraOptions = {},
} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-write-test-'));
  const ledgerFile = ledgerDbPath ?? path.join(base, 'calendar-write.sqlite');
  let clock = now;
  const options = {
    ledgerDbPath: ledgerFile,
    now: () => clock,
    timeoutMs: 40,
    ...(adapter ? { adapter } : {}),
    ...(fetchImpl ? { fetchImpl } : server ? { fetchImpl: server.fetch } : {}),
    ...(db ? { db } : {}),
    ...extraOptions,
  };
  const writer = createCalendarWrite({
    enabled: true, calendarUrl: BASE, dailyLimit: 10, timeZone: 'Asia/Shanghai', ...config,
  }, options);
  t.after(() => {
    try { writer.close(); } catch { /* ignore */ }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    writer, base, ledgerFile,
    setNow(value) { clock = value; },
    advance(ms) { clock += ms; },
  };
}

function eventInput(overrides = {}) {
  return {
    action: 'create',
    title: '项目周会',
    startAt: NOW + 2 * HOUR,
    endAt: NOW + 3 * HOUR,
    note: '核对进度，准备材料',
    dedupeKey: 'create-1',
    ...overrides,
  };
}

test('manifest 与默认关闭/未配置/不安全目标门禁：零外部调用且不建账', async t => {
  const manifest = JSON.parse(fs.readFileSync(
    new URL('../services/social/life/adapters/calendar-caldav/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.id, 'calendar-caldav');
  assert.deepEqual(manifest.capabilities, ['write:calendar']);
  assert.ok(manifest.actions.some(action => action.id === 'createEvent'));
  assert.ok(manifest.actions.some(action => action.id === 'updateEvent'));
  assert.ok(manifest.actions.some(action => action.id === 'cancelEvent'));
  assert.equal(manifest.risk.max, 'L2');
  assert.equal(manifest.retention.rawDays, 0);
  assert.equal(manifest.configSchema.enabled.default, false);
  assert.equal(DEFAULT_CALENDAR_WRITE.enabled, false);
  assert.equal(DEFAULT_CALENDAR_WRITE.maxDurationMs, 24 * HOUR);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-write-gate-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ledger = path.join(base, 'ledger.sqlite');
  let externalCalls = 0;
  const fetchSpy = async () => { externalCalls++; return response(200); };
  const input = eventInput({ startAt: NOW + HOUR, endAt: NOW + 2 * HOUR });

  const disabled = createCalendarWrite({ calendarUrl: BASE }, { ledgerDbPath: ledger, fetchImpl: fetchSpy, now: () => NOW });
  assert.equal(disabled.previewCalendarWrite(input).code, CALENDAR_WRITE_CODES.disabled);
  assert.equal((await disabled.applyCalendarWrite(input)).code, CALENDAR_WRITE_CODES.disabled);
  assert.equal((await disabled.reconcileCalendarWrite('create-1')).code, CALENDAR_WRITE_CODES.disabled);
  disabled.close();
  assert.equal(externalCalls, 0);
  assert.equal(fs.existsSync(ledger), false);

  const unconfigured = createCalendarWrite({ enabled: true }, { ledgerDbPath: ledger, fetchImpl: fetchSpy, now: () => NOW });
  assert.equal(unconfigured.previewCalendarWrite(input).code, CALENDAR_WRITE_CODES.unconfigured);
  assert.equal((await unconfigured.applyCalendarWrite(input)).code, CALENDAR_WRITE_CODES.unconfigured);
  assert.equal((await unconfigured.reconcileCalendarWrite('create-1')).code, CALENDAR_WRITE_CODES.unconfigured);
  unconfigured.close();
  assert.equal(externalCalls, 0);
  assert.equal(fs.existsSync(ledger), false);

  const unsafe = createCalendarWrite({ enabled: true, calendarUrl: 'http://127.0.0.1/cal/' }, {
    ledgerDbPath: ledger, fetchImpl: fetchSpy, now: () => NOW,
  });
  assert.equal(unsafe.previewCalendarWrite(input).code, CALENDAR_WRITE_CODES.unconfigured);
  assert.equal((await unsafe.applyCalendarWrite(input)).code, CALENDAR_WRITE_CODES.unconfigured);
  unsafe.close();
  assert.equal(externalCalls, 0);
  assert.equal(fs.existsSync(ledger), false);

  assert.equal(previewCalendarWrite(input).code, CALENDAR_WRITE_CODES.disabled);
  assert.equal((await applyCalendarWrite(input)).code, CALENDAR_WRITE_CODES.disabled);
  assert.equal((await reconcileCalendarWrite('create-1')).code, CALENDAR_WRITE_CODES.disabled);
});

test('提案校验、冲突预览与禁止批量/注入', t => {
  const mock = createCalDavMock();
  const { writer } = makeWriter(t, { server: mock, now: NOW });
  const start = NOW + 2 * HOUR;
  const end = NOW + 3 * HOUR;
  const snapshot = {
    intervals: [
      { start: start + 30 * MINUTE, end: start + 50 * MINUTE, title: '秘密会议' },
      { start: end, end: end + 30 * MINUTE },
    ],
  };
  const preview = writer.previewCalendarWrite(eventInput({ startAt: start, endAt: end }), snapshot);
  assert.equal(preview.ok, true);
  assert.equal(preview.durationMs, HOUR);
  assert.equal(preview.hasConflict, true);
  assert.deepEqual(preview.conflicts, [{ startAt: start + 30 * MINUTE, endAt: start + 50 * MINUTE }]);
  assert.ok(!JSON.stringify(preview).includes('秘密会议'));

  const adjacent = writer.previewCalendarWrite(eventInput({
    startAt: end, endAt: end + 30 * MINUTE, dedupeKey: 'adjacent-1',
  }), [{ start, end }]);
  assert.equal(adjacent.ok, true);
  assert.equal(adjacent.hasConflict, false);
  assert.deepEqual(adjacent.conflicts, []);

  const rescheduled = writer.previewCalendarWrite({
    action: 'reschedule', uid: 'evt-1', title: '改期周会', startAt: start, endAt: end,
    note: '新资料', dedupeKey: 'resched-preview',
  }, [{ start: start + MINUTE, end: start + 20 * MINUTE }]);
  assert.equal(rescheduled.ok, true);
  assert.equal(rescheduled.hasConflict, true);
  assert.equal(rescheduled.conflicts.length, 1);

  const cancelled = writer.previewCalendarWrite({
    action: 'cancel', uid: 'evt-1', title: '项目周会', startAt: start, endAt: end, dedupeKey: 'cancel-preview',
  }, [{ start: start + MINUTE, end: start + 20 * MINUTE }]);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.hasConflict, false);
  assert.deepEqual(cancelled.conflicts, []);

  const base = eventInput({ startAt: start, endAt: end });
  assert.equal(writer.previewCalendarWrite({ ...base, endAt: base.startAt }).code, CALENDAR_WRITE_CODES.invalid);
  assert.equal(writer.previewCalendarWrite({ ...base, endAt: base.startAt + 24 * HOUR + 1 }).code, CALENDAR_WRITE_CODES.invalid);
  assert.equal(writer.previewCalendarWrite({ ...base, startAt: NOW, endAt: NOW + HOUR }).code, CALENDAR_WRITE_CODES.invalid);
  assert.equal(writer.previewCalendarWrite({ ...base, dedupeKey: '' }).code, CALENDAR_WRITE_CODES.invalid);
  assert.equal(writer.previewCalendarWrite({ ...base, action: 'cancelAll' }).code, CALENDAR_WRITE_CODES.batchForbidden);
  assert.equal(writer.previewCalendarWrite({ ...base, uid: ['a', 'b'] }).code, CALENDAR_WRITE_CODES.batchForbidden);
  assert.equal(writer.previewCalendarWrite({ ...base, uids: ['a'] }).code, CALENDAR_WRITE_CODES.batchForbidden);
  assert.equal(writer.previewCalendarWrite({ ...base, items: [{}] }).code, CALENDAR_WRITE_CODES.batchForbidden);
  assert.equal(writer.previewCalendarWrite({ ...base, title: '周会\r\nATTENDEE:mailto:evil@example.test' }).code, CALENDAR_WRITE_CODES.injection);
  assert.equal(writer.previewCalendarWrite({ ...base, note: '正常\n注入' }).code, CALENDAR_WRITE_CODES.injection);
  assert.equal(writer.previewCalendarWrite({ ...base, action: 'reschedule', uid: undefined }).code, CALENDAR_WRITE_CODES.invalid);
  assert.equal(writer.previewCalendarWrite({ ...base, action: 'cancel' }).code, CALENDAR_WRITE_CODES.invalid);
  assert.equal(writer.previewCalendarWrite(base).ok, true);
  assert.equal(mock.calls.length, 0);
});

test('CalDAV 安全边界：HTTPS、私网/凭据/白名单/DNS 与 ICS 注入/折行', async t => {
  const ok = checkCalendarUrlShape(BASE);
  assert.equal(ok.ok, true);
  assert.equal(ok.url.href, BASE);
  assert.equal(checkCalendarUrlShape('https://8.8.8.8/cal/').ok, true);
  const unsafeUrls = [
    'http://dav.example.test/cal/',
    'https://user:pass@dav.example.test/cal/',
    'https://user@dav.example.test/cal/',
    'https://localhost/cal/',
    'https://foo.localhost/cal/',
    'https://printer.local/cal/',
    'https://metadata.google.internal/cal/',
    'https://127.0.0.1/cal/',
    'https://[::1]/cal/',
    'https://10.0.0.8/cal/',
    'https://172.16.0.1/cal/',
    'https://192.168.1.20/cal/',
    'https://169.254.169.254/cal/',
    'https://2130706433/cal/',
    'https://dav.example.test/cal/?token=secret',
    'https://dav.example.test/cal/#frag',
    '/cal/relative',
    ' https://dav.example.test/cal/\u0000',
  ];
  for (const url of unsafeUrls) assert.equal(checkCalendarUrlShape(url).ok, false, url);
  assert.equal(checkCalendarUrlShape(BASE, { allowedHosts: ['other.example.test'] }).ok, false);
  assert.equal(checkCalendarUrlShape(BASE, { allowedHosts: ['*.example.test'] }).ok, true);

  let calls = 0;
  const fetchSpy = async () => { calls++; return response(200); };
  const good = { uid: 'evt-safe', title: '安全标题', startAt: NOW + HOUR, endAt: NOW + 2 * HOUR };
  for (const url of ['http://dav.example.test/cal/', 'https://user:pass@dav.example.test/cal/', 'https://127.0.0.1/cal/']) {
    const adapter = createCalendarDavAdapter({ calendarUrl: url, fetchImpl: fetchSpy });
    const result = await adapter.createEvent(good);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'caldav-unsafe-url');
  }
  const blockedHost = createCalendarDavAdapter({ calendarUrl: BASE, allowedHosts: ['other.example.test'], fetchImpl: fetchSpy });
  assert.equal((await blockedHost.createEvent(good)).code, 'caldav-unsafe-url');
  assert.equal(calls, 0);

  const privateDns = createCalendarDavAdapter({
    calendarUrl: 'https://dns.example.test/cal/', fetchImpl: fetchSpy,
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const dnsResult = await privateDns.createEvent(good);
  assert.equal(dnsResult.code, 'caldav-unsafe-url');
  assert.equal(calls, 0);

  const mock = createCalDavMock();
  const publicDns = createCalendarDavAdapter({
    calendarUrl: BASE, fetchImpl: mock.fetch, resolve: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal((await publicDns.createEvent(good)).ok, true);

  const injections = [
    ['title', '周会\r\nATTENDEE:mailto:evil@example.test'],
    ['title', '周会\nX-INJECT: 1'],
    ['title', '周会\rX-INJECT: 1'],
    ['title', '周会\u0000'],
    ['title', '周会\u2028注入'],
    ['description', '说明\r\nBEGIN:VALARM'],
    ['note', '备注\n折叠'],
    ['location', '会议室\u202e伪装'],
    ['uid', 'evt-1\r\nX: y'],
  ];
  let injectionCalls = 0;
  const injectionMock = createCalDavMock();
  const injectionFetch = async (...args) => { injectionCalls++; return injectionMock.fetch(...args); };
  const injectionAdapter = createCalendarDavAdapter({ calendarUrl: BASE, fetchImpl: injectionFetch, now: () => NOW });
  for (const [field, value] of injections) {
    const payload = { uid: 'evt-inject', title: '标题', startAt: NOW + HOUR, endAt: NOW + 2 * HOUR, ...{ [field]: value } };
    const result = await injectionAdapter.createEvent(payload);
    assert.equal(result.ok, false, `${field}: ${JSON.stringify(value)}`);
    assert.equal(result.code, 'caldav-ics-injection', `${field}: ${JSON.stringify(value)}`);
  }
  const badUid = await injectionAdapter.createEvent({ ...good, uid: 'bad/uid' });
  assert.equal(badUid.ok, false);
  const badEtag = await injectionAdapter.updateEvent({ ...good, etag: '"v1"\r\nX: y' });
  assert.equal(badEtag.ok, false);
  assert.equal(badEtag.code, 'caldav-invalid-input');
  assert.equal(injectionCalls, 0);

  assert.equal(escapeIcsText('A, B; C\\D'), 'A\\, B\\; C\\\\D');
  assert.equal(unescapeIcsText('A\\, B\\; C\\\\D'), 'A, B; C\\D');
  assert.equal(escapeIcsText('line1\nline2'), 'line1\\nline2');
  assert.equal(unescapeIcsText('line1\\nline2'), 'line1\nline2');

  const longTitle = '长标题内容'.repeat(20);
  const longNote = '包含逗号,分号;反斜杠\\以及空格的内容';
  const folded = await publicDns.createEvent({
    uid: 'evt-fold', title: longTitle, note: longNote, startAt: NOW + HOUR, endAt: NOW + 2 * HOUR,
  });
  assert.equal(folded.ok, true);
  const putCall = mock.calls.find(call => call.method === 'PUT' && call.rel === 'evt-fold.ics');
  assert.ok(putCall);
  const ics = putCall.body;
  assert.ok(ics.endsWith('\r\n'));
  assert.doesNotMatch(ics.replace(/\r\n/g, ''), /[\r\n]/);
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75, line);
  assert.ok(ics.includes('\\,') && ics.includes('\\;') && ics.includes('\\\\'));
  const read = await publicDns.getEvent({ uid: 'evt-fold' });
  assert.equal(read.ok, true);
  assert.equal(read.event.title, longTitle);
  assert.equal(read.event.description, longNote);
});

test('CalDAV 协议：条件请求、409/412 冲突、超时/网络 uncertain 不重试与 listRange', async t => {
  const mock = createCalDavMock();
  const adapter = createCalendarDavAdapter({ calendarUrl: BASE, fetchImpl: mock.fetch, timeoutMs: 40, now: () => NOW });
  const event = { uid: 'evt-1', title: '初始日程', note: '说明', startAt: NOW + 2 * HOUR, endAt: NOW + 3 * HOUR };

  const created = await adapter.createEvent(event);
  assert.equal(created.ok, true);
  assert.equal(created.uid, 'evt-1');
  assert.ok(created.etag);
  assert.equal(created.href, 'evt-1.ics');
  const firstPut = mock.calls.find(call => call.method === 'PUT');
  assert.equal(firstPut.headers['if-none-match'], '*');

  const duplicate = await adapter.createEvent(event);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'caldav-conflict');
  assert.equal(duplicate.status, 412);

  const updated = await adapter.updateEvent({ ...event, etag: created.etag, title: '更新日程', startAt: NOW + 4 * HOUR, endAt: NOW + 5 * HOUR });
  assert.equal(updated.ok, true);
  assert.notEqual(updated.etag, created.etag);
  const updatePut = mock.calls.filter(call => call.method === 'PUT').at(-1);
  assert.equal(updatePut.headers['if-match'], created.etag);

  const stale = await adapter.updateEvent({ ...event, etag: '"stale"', title: '陈旧更新' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'caldav-conflict');
  const beforeMissingEtag = mock.calls.length;
  const missingEtag = await adapter.updateEvent({ ...event, title: '缺少 ETag' });
  assert.equal(missingEtag.ok, false);
  assert.equal(missingEtag.code, 'caldav-invalid-input');
  assert.equal(mock.calls.length, beforeMissingEtag);

  const status409 = createCalendarDavAdapter({
    calendarUrl: BASE, timeoutMs: 40,
    fetchImpl: async () => response(409, 'conflict'),
  });
  const conflict409 = await status409.updateEvent({ ...event, etag: '"x"', title: '冲突' });
  assert.equal(conflict409.code, 'caldav-conflict');
  assert.equal(conflict409.status, 409);

  const read = await adapter.getEvent({ uid: 'evt-1' });
  assert.equal(read.ok, true);
  assert.equal(read.event.title, '更新日程');
  assert.equal(read.event.startAt, NOW + 4 * HOUR);
  assert.equal(read.etag, updated.etag);

  const wrongCancel = await adapter.cancelEvent({ uid: 'evt-1', etag: '"wrong"' });
  assert.equal(wrongCancel.ok, false);
  assert.equal(wrongCancel.code, 'caldav-conflict');
  const beforeBatch = mock.calls.length;
  const batchCancel = await adapter.cancelEvent({ uid: ['evt-1', 'evt-2'], etag: updated.etag });
  assert.equal(batchCancel.ok, false);
  assert.equal(batchCancel.code, 'caldav-invalid-input');
  assert.equal(mock.calls.length, beforeBatch);
  const cancelled = await adapter.cancelEvent({ uid: 'evt-1', etag: updated.etag });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.action, 'cancel');
  const deleteCall = mock.calls.filter(call => call.method === 'DELETE').at(-1);
  assert.equal(deleteCall.headers['if-match'], updated.etag);
  assert.equal((await adapter.getEvent({ uid: 'evt-1' })).code, 'caldav-not-found');

  const second = await adapter.createEvent({ uid: 'evt-2', title: '区间内', startAt: NOW + 6 * HOUR, endAt: NOW + 7 * HOUR });
  const third = await adapter.createEvent({ uid: 'evt-3', title: '区间外', startAt: NOW + 100 * HOUR, endAt: NOW + 101 * HOUR });
  assert.equal(second.ok && third.ok, true);
  const ranged = await adapter.listRange({ startAt: NOW + 5 * HOUR, endAt: NOW + 8 * HOUR });
  assert.equal(ranged.ok, true);
  assert.deepEqual(ranged.events.map(item => item.uid), ['evt-2']);
  assert.equal(ranged.events[0].etag, second.etag);
  const reportCall = mock.calls.find(call => call.method === 'REPORT');
  assert.ok(reportCall);
  assert.equal(reportCall.headers.depth, '1');
  assert.match(reportCall.body, /<C:time-range start="\d{8}T\d{6}Z" end="\d{8}T\d{6}Z"\/>/);

  let timeoutCalls = 0;
  const hanging = createCalendarDavAdapter({
    calendarUrl: BASE, timeoutMs: 25, now: () => NOW,
    fetchImpl: () => { timeoutCalls++; return new Promise(() => {}); },
  });
  const timedOut = await hanging.createEvent({ uid: 'evt-timeout', title: '超时', startAt: NOW + HOUR, endAt: NOW + 2 * HOUR });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.uncertain, true);
  assert.equal(timedOut.code, 'caldav-uncertain');
  assert.equal(timeoutCalls, 1);

  let networkCalls = 0;
  const broken = createCalendarDavAdapter({
    calendarUrl: BASE, timeoutMs: 40, now: () => NOW,
    fetchImpl: async () => { networkCalls++; throw new Error('socket reset'); },
  });
  const network = await broken.updateEvent({ uid: 'evt-2', etag: second.etag, title: '断网', startAt: NOW + 6 * HOUR, endAt: NOW + 7 * HOUR });
  assert.equal(network.ok, false);
  assert.equal(network.uncertain, true);
  assert.equal(network.code, 'caldav-uncertain');
  assert.equal(networkCalls, 1);

  const wrappers = createCalendarDavAdapter({ calendarUrl: BASE, fetchImpl: mock.fetch, now: () => NOW });
  const viaWrapper = await createEvent(wrappers, { uid: 'evt-4', title: '包装函数', startAt: NOW + 8 * HOUR, endAt: NOW + 9 * HOUR });
  assert.equal(viaWrapper.ok, true);
  assert.equal((await getEvent(wrappers, { uid: 'evt-4' })).ok, true);
  assert.equal((await updateEvent(wrappers, { uid: 'evt-4', etag: viaWrapper.etag, title: '包装更新', startAt: NOW + 8 * HOUR, endAt: NOW + 9 * HOUR })).ok, true);
  assert.equal((await listRange(wrappers, { startAt: NOW + 7 * HOUR, endAt: NOW + 10 * HOUR })).ok, true);
  assert.equal((await cancelEvent(wrappers, { uid: 'evt-4', etag: viaWrapper.etag })).code, 'caldav-conflict');
});

test('create 回读闭环、幂等零二次请求、reschedule If-Match/冲突、cancel 单条取消', async t => {
  const mock = createCalDavMock();
  const { writer } = makeWriter(t, { server: mock, now: NOW });
  const input = eventInput();

  const created = await writer.applyCalendarWrite(input);
  assert.equal(created.ok, true);
  assert.equal(created.state, 'applied');
  assert.equal(created.status, 'applied');
  assert.equal(created.verified, true);
  assert.equal(created.idempotent, false);
  assert.match(created.uid, /^cal-[a-f0-9-]+$/);
  assert.ok(created.etag);
  assert.equal(mock.count('PUT'), 1);
  assert.equal(mock.count('GET'), 1);
  assert.equal(mock.calls[0].headers['if-none-match'], '*');
  const entry = writer.readLedgerEntry('create-1');
  assert.equal(entry.ok, true);
  assert.equal(entry.entry.status, 'applied');
  assert.equal(entry.entry.uid, created.uid);

  const callsAfterCreate = mock.calls.length;
  const repeat = await writer.applyCalendarWrite(input);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.idempotent, true);
  assert.equal(repeat.state, 'applied');
  assert.equal(repeat.uid, created.uid);
  assert.equal(mock.calls.length, callsAfterCreate);

  const reuse = await writer.applyCalendarWrite({ ...input, title: '完全不同的内容' });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.code, CALENDAR_WRITE_CODES.dedupeConflict);
  assert.equal(mock.calls.length, callsAfterCreate);

  const conflict = await writer.applyCalendarWrite({
    action: 'reschedule', uid: created.uid, etag: '"stale-etag"', title: '冲突改期',
    startAt: created.startAt + 4 * HOUR, endAt: created.endAt + 4 * HOUR, dedupeKey: 'conflict-1',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.code, CALENDAR_WRITE_CODES.conflict);
  assert.equal(conflict.state, 'failed');
  assert.equal(writer.readLedgerEntry('conflict-1').entry.status, 'failed');
  assert.equal(mock.count('PUT'), 2);

  const reschedInput = {
    action: 'reschedule', uid: created.uid, title: '改期后的周会',
    startAt: created.startAt + 2 * HOUR, endAt: created.endAt + 2 * HOUR,
    note: '新资料，准备投影', dedupeKey: 'resched-1',
  };
  const rescheduled = await writer.applyCalendarWrite(reschedInput);
  assert.equal(rescheduled.ok, true);
  assert.equal(rescheduled.state, 'applied');
  assert.equal(rescheduled.verified, true);
  assert.notEqual(rescheduled.etag, created.etag);
  const putCalls = mock.calls.filter(call => call.method === 'PUT');
  assert.equal(putCalls.at(-1).headers['if-match'], created.etag);
  assert.equal(mock.count('PUT'), 3);
  assert.equal(writer.readLedgerEntry('resched-1').entry.status, 'applied');
  const callsAfterResched = mock.calls.length;
  assert.equal((await writer.applyCalendarWrite(reschedInput)).idempotent, true);
  assert.equal(mock.calls.length, callsAfterResched);

  const cancelInput = {
    action: 'cancel', uid: created.uid, etag: rescheduled.etag, title: '改期后的周会',
    startAt: rescheduled.startAt, endAt: rescheduled.endAt, dedupeKey: 'cancel-1',
  };
  const cancelled = await writer.applyCalendarWrite(cancelInput);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.verified, true);
  assert.equal(mock.count('DELETE'), 1);
  assert.equal(mock.calls.find(call => call.method === 'DELETE').headers['if-match'], rescheduled.etag);
  assert.equal(mock.resources.size, 0);
  assert.equal(writer.readLedgerEntry('cancel-1').entry.status, 'cancelled');
  const callsAfterCancel = mock.calls.length;
  const repeatCancel = await writer.applyCalendarWrite(cancelInput);
  assert.equal(repeatCancel.ok, true);
  assert.equal(repeatCancel.idempotent, true);
  assert.equal(repeatCancel.state, 'cancelled');
  assert.equal(mock.calls.length, callsAfterCancel);
  assert.ok(mock.calls.every(call => !/batch|all/i.test(call.rel || '') && ['PUT', 'GET', 'DELETE'].includes(call.method)));
});

test('uncertain 超时锁定拒绝重发；只读 reconcile 核实恢复且不自动重发', async t => {
  const mock = createCalDavMock();
  let dropResponses = true;
  let putAttempts = 0;
  const fetchImpl = async (url, init = {}) => {
    if (dropResponses && String(init.method || 'GET').toUpperCase() === 'PUT') {
      putAttempts++;
      await mock.fetch(url, init);
      return new Promise(() => {});
    }
    return mock.fetch(url, init);
  };
  const { writer } = makeWriter(t, { config: { timeoutMs: 30 }, fetchImpl, now: NOW });
  const input = eventInput({ dedupeKey: 'uncertain-1' });

  const first = await writer.applyCalendarWrite(input);
  assert.equal(first.ok, false);
  assert.equal(first.uncertain, true);
  assert.equal(first.code, CALENDAR_WRITE_CODES.uncertain);
  assert.equal(first.reason, 'adapter-uncertain');
  assert.equal(first.state, 'uncertain');
  assert.equal(putAttempts, 1);
  assert.equal(mock.resources.size, 1);
  assert.equal(writer.readLedgerEntry('uncertain-1').entry.status, 'uncertain');

  const callsBeforeLocked = mock.calls.length;
  const locked = await writer.applyCalendarWrite(input);
  assert.equal(locked.ok, false);
  assert.equal(locked.uncertain, true);
  assert.equal(locked.code, CALENDAR_WRITE_CODES.uncertainLocked);
  assert.equal(locked.state, 'uncertain');
  assert.equal(putAttempts, 1);
  assert.equal(mock.calls.length, callsBeforeLocked);

  const callsBeforeReconcile = mock.calls.length;
  const reconciled = await writer.reconcileCalendarWrite('uncertain-1');
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.state, 'applied');
  assert.equal(reconciled.verified, true);
  assert.equal(reconciled.uid, first.uid);
  const reconcileCalls = mock.calls.slice(callsBeforeReconcile);
  assert.ok(reconcileCalls.length >= 1);
  assert.ok(reconcileCalls.every(call => call.method === 'GET'));
  assert.equal(putAttempts, 1);
  assert.equal(writer.readLedgerEntry('uncertain-1').entry.status, 'applied');

  const callsAfterReconcile = mock.calls.length;
  const idempotent = await writer.applyCalendarWrite(input);
  assert.equal(idempotent.ok, true);
  assert.equal(idempotent.idempotent, true);
  assert.equal(idempotent.state, 'applied');
  assert.equal(mock.calls.length, callsAfterReconcile);
  assert.equal(putAttempts, 1);
});

test('uncertain 回读未找到经 reconcile 解锁为 failed 后可重试；回读不匹配保持锁定', async t => {
  const mock = createCalDavMock();
  let dropBeforeStore = true;
  let writes = 0;
  const fetchImpl = async (url, init = {}) => {
    if (dropBeforeStore && String(init.method || 'GET').toUpperCase() === 'PUT') {
      writes++;
      return new Promise(() => {});
    }
    if (String(init.method || 'GET').toUpperCase() === 'PUT') writes++;
    return mock.fetch(url, init);
  };
  const { writer } = makeWriter(t, { config: { timeoutMs: 30 }, fetchImpl, now: NOW });
  const input = eventInput({ dedupeKey: 'retry-after-reconcile' });
  const first = await writer.applyCalendarWrite(input);
  assert.equal(first.uncertain, true);
  assert.equal(writes, 1);
  assert.equal((await writer.applyCalendarWrite(input)).code, CALENDAR_WRITE_CODES.uncertainLocked);
  assert.equal(writes, 1);
  const reconciled = await writer.reconcileCalendarWrite('retry-after-reconcile');
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.state, 'failed');
  assert.equal(reconciled.applied, false);
  assert.equal(reconciled.reason, 'not-found');
  assert.equal(writer.readLedgerEntry('retry-after-reconcile').entry.status, 'failed');
  dropBeforeStore = false;
  const retried = await writer.applyCalendarWrite(input);
  assert.equal(retried.ok, true);
  assert.equal(retried.state, 'applied');
  assert.equal(retried.idempotent, false);
  assert.equal(writes, 2);
  assert.equal(writer.readLedgerEntry('retry-after-reconcile').entry.status, 'applied');

  const mismatchMock = createCalDavMock();
  mismatchMock.setTamper(ics => ics.replace('SUMMARY:项目周会', 'SUMMARY:被篡改的标题'));
  const mismatch = makeWriter(t, { server: mismatchMock, now: NOW });
  const mismatchInput = eventInput({ dedupeKey: 'mismatch-1' });
  const tampered = await mismatch.writer.applyCalendarWrite(mismatchInput);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.uncertain, true);
  assert.equal(tampered.code, CALENDAR_WRITE_CODES.uncertain);
  assert.equal(tampered.reason, 'readback-mismatch');
  assert.equal(tampered.state, 'uncertain');
  assert.ok(tampered.mismatches.includes('title'));
  assert.equal(mismatch.writer.readLedgerEntry('mismatch-1').entry.status, 'uncertain');
  const putsAfterMismatch = mismatchMock.count('PUT');
  const again = await mismatch.writer.applyCalendarWrite(mismatchInput);
  assert.equal(again.code, CALENDAR_WRITE_CODES.uncertainLocked);
  assert.equal(mismatchMock.count('PUT'), putsAfterMismatch);
  const reconcileMismatch = await mismatch.writer.reconcileCalendarWrite('mismatch-1');
  assert.equal(reconcileMismatch.ok, false);
  assert.equal(reconcileMismatch.uncertain, true);
  assert.equal(reconcileMismatch.code, CALENDAR_WRITE_CODES.uncertainLocked);
  assert.equal(reconcileMismatch.reason, 'reconcile-mismatch');
  assert.equal(mismatchMock.count('PUT'), putsAfterMismatch);
  assert.equal(mismatchMock.count('DELETE'), 0);
});

test('每日上限拦截、幂等重放不占新额度与跨日恢复', async t => {
  const mock = createCalDavMock();
  const { writer, advance } = makeWriter(t, { server: mock, config: { dailyLimit: 2 }, now: NOW });
  const input = i => ({
    action: 'create', title: '限额日程 ' + i,
    startAt: NOW + (48 + i * 2) * HOUR, endAt: NOW + (49 + i * 2) * HOUR,
    dedupeKey: 'limit-' + i,
  });
  const first = await writer.applyCalendarWrite(input(0));
  assert.equal(first.ok, true);
  assert.deepEqual(first.daily, { dayKey: '2026-12-20', limit: 2, used: 1, remaining: 1 });
  const second = await writer.applyCalendarWrite(input(1));
  assert.equal(second.ok, true);
  assert.equal(second.daily.used, 2);
  assert.equal(second.daily.remaining, 0);
  assert.equal(mock.count('PUT'), 2);

  const rejected = await writer.applyCalendarWrite(input(2));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, CALENDAR_WRITE_CODES.dailyLimit);
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.dailyLimit, 2);
  assert.equal(rejected.dailyUsed, 2);
  assert.equal(rejected.remaining, 0);
  assert.equal(mock.count('PUT'), 2);
  assert.equal(writer.readLedgerEntry('limit-2').ok, false);

  const replay = await writer.applyCalendarWrite(input(0));
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(mock.count('PUT'), 2);

  advance(24 * HOUR);
  const nextDay = await writer.applyCalendarWrite(input(2));
  assert.equal(nextDay.ok, true);
  assert.equal(nextDay.state, 'applied');
  assert.equal(nextDay.daily.dayKey, '2026-12-21');
  assert.equal(nextDay.daily.used, 1);
  assert.equal(mock.count('PUT'), 3);
});

test('传入专用 db 自管 calendar_write_ledger 且不破坏既有表/跨实例幂等', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-write-db-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dedicated = new DatabaseSync(':memory:');
  dedicated.exec('CREATE TABLE keep_me(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  dedicated.prepare('INSERT INTO keep_me(value) VALUES(?)').run('keep');
  const mock = createCalDavMock();
  const config = { enabled: true, calendarUrl: BASE, dailyLimit: 5, timeZone: 'Asia/Shanghai' };
  const options = { db: dedicated, fetchImpl: mock.fetch, timeoutMs: 40, now: () => NOW };

  const first = createCalendarWrite(config, options);
  const input = eventInput({ dedupeKey: 'dedicated-db-1' });
  const applied = await first.applyCalendarWrite(input);
  assert.equal(applied.ok, true);
  assert.equal(applied.state, 'applied');
  assert.deepEqual(dedicated.prepare('SELECT value FROM keep_me').all().map(row => row.value), ['keep']);
  assert.equal(dedicated.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'calendar_write_ledger'").get().n, 1);
  assert.equal(dedicated.prepare("SELECT status FROM calendar_write_ledger WHERE dedupe_key = 'dedicated-db-1'").get().status, 'applied');
  first.close();
  assert.equal(dedicated.prepare('SELECT 1 AS x').get().x, 1);

  const second = createCalendarWrite(config, options);
  const callsBefore = mock.calls.length;
  const replay = await second.applyCalendarWrite(input);
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.state, 'applied');
  assert.equal(mock.calls.length, callsBefore);
  second.close();
  assert.equal(dedicated.prepare('SELECT 1 AS x').get().x, 1);
  dedicated.close();
});
