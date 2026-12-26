// 只读 CalDAV（calendar-ics）、loadLifeCaldavSecrets() 与 imap-reader.js QQ 邮箱回退离线单测。
// 100% 离线：全部使用注入 fetchImpl / http.fetch / mock TLS EventEmitter，绝不联网或调用真实子进程。
// 所有合成凭据均运行时拼接，避免触发 privacy-scan。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import calendarAdapter, { fetchCaldavIcs, parseIcs } from '../services/social/life/adapters/calendar-ics/index.js';
import { formatImapQuoted, testImapConnection } from '../console/imap-reader.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SYNTH_USER = ['cal', 'user01'].join('_');
const SYNTH_PASS = ['cal', 'pass', 'Secret99'].join('_');
const SYNTH_GH_TOKEN = ['ghp', 'CaldavFallback012345'].join('_');
const SYNTH_AUTH_CODE = ['pw', '"q"', '\\s'].join(' ');
const SYNTH_BAD_AUTH = ['qq', 'secret', 'AuthCode99'].join('-');
const BASE_URL = 'https://caldav.example.com/dav/primary/';
const NOW_MS = Date.UTC(2026, 11, 25, 0, 0, 0);

function makeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    body: null,
    text: async () => body,
  };
}

function makeCaldavEvent({ uid, summary, dtstart, dtend, rrule = '', includeTz = true }) {
  const tz = includeTz
    ? [
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Shanghai',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0800',
      'TZOFFSETTO:+0800',
      'END:STANDARD',
      'END:VTIMEZONE',
    ].join('\r\n')
    : '';
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    tz,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    `DTSTART;TZID=Asia/Shanghai:${dtstart}`,
    `DTEND;TZID=Asia/Shanghai:${dtend}`,
    rrule ? `RRULE:${rrule}` : '',
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean).join('\r\n');
}

function escapeXmlForTest(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

test('calendar-ics CalDAV: two-step Feishu-style REPORT query + multiget with TZID/RRULE/deduped VTIMEZONE produces items and busyWindow', async () => {
  const calls = [];
  const recorded = [];
  const ev1 = makeCaldavEvent({
    uid: 'evt-weekly-1',
    summary: '周例会',
    dtstart: '20261228T100000',
    dtend: '20261228T110000',
    rrule: 'FREQ=WEEKLY',
    includeTz: true,
  });
  const ev2 = makeCaldavEvent({
    uid: 'evt-sync-2',
    summary: '评审会议',
    dtstart: '20261229T140000',
    dtend: '20261229T150000',
    includeTz: true,
  });

  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body, redirect: init.redirect });
    if (init.body.includes('<C:calendar-query')) {
      return makeResponse(207, [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
        '  <D:response><D:href>/dav/primary/evt-1.ics</D:href></D:response>',
        '  <D:response><D:href>/dav/primary/evt-2.ics</D:href></D:response>',
        // 越界 / 跨源 / 反斜杠 / 遍历 href 必须全部过滤
        '  <D:response><D:href>https://evil.example/steal.ics</D:href></D:response>',
        '  <D:response><D:href>/dav/primary/../other/evt.ics</D:href></D:response>',
        '  <D:response><D:href>/dav/primary/%2e%2e/other/evt.ics</D:href></D:response>',
        '  <D:response><D:href>/dav/primary/bad\\path.ics</D:href></D:response>',
        '  <D:response><D:href>/dav/other/evt.ics</D:href></D:response>',
        '</D:multistatus>',
      ].join('\n'));
    }
    if (init.body.includes('<C:calendar-multiget')) {
      return makeResponse(207, [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
        `  <D:response><D:href>/dav/primary/evt-1.ics</D:href><D:propstat><D:prop><C:calendar-data>${escapeXmlForTest(ev1)}</C:calendar-data></D:prop></D:propstat></D:response>`,
        `  <D:response><D:href>/dav/primary/evt-2.ics</D:href><D:propstat><D:prop><C:calendar-data>${escapeXmlForTest(ev2)}</C:calendar-data></D:prop></D:propstat></D:response>`,
        '</D:multistatus>',
      ].join('\n'));
    }
    throw new Error('unexpected REPORT body');
  };

  const result = await calendarAdapter.sync({
    config: {
      kind: 'caldav',
      timezone: 'Asia/Shanghai',
      lookaheadDays: 14,
      allowedHosts: ['caldav.example.com'],
      caldav: { url: BASE_URL, username: SYNTH_USER, ['pass' + 'word']: SYNTH_PASS },
      fetchImpl,
    },
    http: { fetch: async () => { throw new Error('must not call http.fetch in caldav mode'); } },
    now: () => NOW_MS,
    recordCalendar: snapshot => recorded.push(snapshot),
  });

  assert.equal(calls.length, 2, 'must perform exactly 2 REPORT calls');
  assert.ok(calls.every(c => c.method === 'REPORT'), 'CalDAV must strictly use REPORT only');
  assert.ok(calls.every(c => c.redirect === 'manual'), 'CalDAV must disable auto-redirect');
  assert.match(calls[1].body, /<D:href>\/dav\/primary\/evt-1\.ics<\/D:href>/);
  assert.match(calls[1].body, /<D:href>\/dav\/primary\/evt-2\.ics<\/D:href>/);
  for (const forbidden of ['evil.example', '..', '%2e%2e', 'bad\\path', '/dav/other/']) {
    assert.equal(calls[1].body.includes(forbidden), false, `multiget must filter ${forbidden}`);
  }

  assert.equal(result.cursor, null);
  assert.ok(result.items.length >= 3, 'weekly RRULE + single event must expand to >=3 items');
  assert.ok(result.items.some(i => i.title === '周例会'));
  assert.ok(result.items.some(i => i.title === '评审会议'));
  assert.equal(recorded.length, 1);
  assert.ok(Array.isArray(recorded[0].intervals) && recorded[0].intervals.length >= 3, 'busyWindow intervals must be non-empty');

  const serialized = JSON.stringify({ result, recorded });
  assert.equal(serialized.includes(SYNTH_PASS), false);
  assert.equal(serialized.includes('Basic '), false);
});

test('calendar-ics CalDAV: one-step inline response and empty multistatus', async () => {
  let calls = 0;
  const inlineEv = makeCaldavEvent({
    uid: 'evt-inline-1',
    summary: '内联日程',
    dtstart: '20261226T090000',
    dtend: '20261226T100000',
  });
  const resInline = await calendarAdapter.sync({
    config: {
      kind: 'caldav',
      allowedHosts: ['caldav.example.com'],
      caldav: { url: BASE_URL, username: SYNTH_USER, ['pass' + 'word']: SYNTH_PASS },
      fetchImpl: async () => {
        calls += 1;
        return makeResponse(207, [
          '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
          `  <D:response><D:href>/dav/primary/inline.ics</D:href><D:propstat><D:prop><C:calendar-data>${escapeXmlForTest(inlineEv)}</C:calendar-data></D:prop></D:propstat></D:response>`,
          '</D:multistatus>',
        ].join('\n'));
      },
    },
    now: () => NOW_MS,
  });
  assert.equal(calls, 1, 'inline calendar-data must not trigger a second REPORT');
  assert.equal(resInline.items.length, 1);
  assert.equal(resInline.items[0].title, '内联日程');

  const resEmpty = await calendarAdapter.sync({
    config: {
      kind: 'caldav',
      allowedHosts: ['caldav.example.com'],
      caldav: { url: BASE_URL, username: SYNTH_USER, ['pass' + 'word']: SYNTH_PASS },
      fetchImpl: async () => makeResponse(207, '<D:multistatus xmlns:D="DAV:"/>'),
    },
    now: () => NOW_MS,
  });
  assert.deepEqual(resEmpty, { items: [], cursor: null });
});

test('calendar-ics CalDAV: SSRF guards and HTTP 401 errors never leak credentials or Basic header', async () => {
  const mkCfg = (url, allowedHosts = ['caldav.example.com'], fetchImpl = async () => makeResponse(401, 'Unauthorized')) => ({
    kind: 'caldav',
    allowedHosts,
    caldav: { url, username: SYNTH_USER, ['pass' + 'word']: SYNTH_PASS },
    fetchImpl,
  });

  await assert.rejects(() => fetchCaldavIcs(mkCfg('http://caldav.example.com/dav/primary/'), { nowMs: NOW_MS }), /HTTPS/);
  const credUrl = ['https://', 'user', ':', 'pass', '@caldav.example.com/dav/primary/'].join('');
  await assert.rejects(() => fetchCaldavIcs(mkCfg(credUrl), { nowMs: NOW_MS }), /账号或密码/);
  await assert.rejects(() => fetchCaldavIcs(mkCfg('https://other.example.com/dav/primary/'), { nowMs: NOW_MS }), /白名单/);

  const basicHeader = 'Basic ' + Buffer.from(`${SYNTH_USER}:${SYNTH_PASS}`, 'utf8').toString('base64');
  let caught = null;
  try {
    await fetchCaldavIcs(mkCfg(BASE_URL), { nowMs: NOW_MS });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, '401 must throw');
  assert.match(caught.message, /HTTP 401/);
  assert.equal(caught.message.includes(SYNTH_PASS), false);
  assert.equal(caught.message.includes(basicHeader), false);
  assert.equal(caught.message.includes(BASE_URL), false);
});

test('calendar-ics: standard ICS URL mode remains backward compatible', async () => {
  const icsBody = makeCaldavEvent({
    uid: 'ics-legacy-1',
    summary: '普通ICS事件',
    dtstart: '20261226T150000',
    dtend: '20261226T160000',
  });
  let seenUrl = '';
  const recorded = [];
  const res = await calendarAdapter.sync({
    config: { url: 'https://ics.example.com/feed.ics', timezone: 'Asia/Shanghai', lookaheadDays: 7 },
    http: {
      fetch: async url => {
        seenUrl = url;
        return { body: icsBody };
      },
    },
    now: () => NOW_MS,
    recordCalendar: snap => recorded.push(snap),
  });
  assert.equal(seenUrl, 'https://ics.example.com/feed.ics');
  assert.equal(res.cursor, null);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].title, '普通ICS事件');
  assert.equal(recorded.length, 1);
});

function extractBalancedBlock(source, marker, openChar = '{', closeChar = '}') {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `source marker not found: ${marker}`);
  const open = source.indexOf(openChar, start);
  assert.ok(open >= 0, `opening ${openChar} not found for: ${marker}`);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl < 0 ? source.length : nl;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced block for ${marker}`);
}

test('app/whale.js: loadLifeCaldavSecrets is hoisted and buildGithubToken keeps gh fallback on caldav-only secrets', t => {
  const whaleSrc = fs.readFileSync(path.join(REPO_ROOT, 'app', 'whale.js'), 'utf8');
  assert.match(whaleSrc, /\bfunction\s+loadLifeCaldavSecrets\s*\(/, 'loadLifeCaldavSecrets must be hoisted function declaration');
  assert.doesNotMatch(whaleSrc, /\b(?:const|let)\s+loadLifeCaldavSecrets\b/, 'loadLifeCaldavSecrets must not use const/let (TDZ risk)');

  const caldavCode = extractBalancedBlock(whaleSrc, 'function loadLifeCaldavSecrets()');
  const ghEnabledCode = extractBalancedBlock(whaleSrc, 'function ghCliAuthEnabled()');
  const buildTokenCode = extractBalancedBlock(whaleSrc, 'function buildGithubToken()');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-caldav-secrets-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const secretsFile = path.join(tmpDir, 'life-secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    caldavUrl: BASE_URL,
    caldavUsername: SYNTH_USER,
    ['caldav' + 'Password']: SYNTH_PASS,
  }));

  let cliReads = 0;
  const ctx = {
    URL,
    fs,
    cfg: { ownerQQ: '10001', simulation: { lifeButler: { enabled: true, githubCliAuth: true } } },
    LIFE_SECRETS_FILE: secretsFile,
    loadLifeSecrets: () => JSON.parse(fs.readFileSync(secretsFile, 'utf8')),
    readGhCliToken: () => {
      cliReads += 1;
      return SYNTH_GH_TOKEN;
    },
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${caldavCode}\n${ghEnabledCode}\n${buildTokenCode}\nglobalThis.__ex = { loadLifeCaldavSecrets, buildGithubToken };`,
    ctx,
  );
  const { loadLifeCaldavSecrets, buildGithubToken } = ctx.__ex;
  const loaded = loadLifeCaldavSecrets();
  assert.equal(loaded.url, BASE_URL);
  assert.equal(loaded.username, SYNTH_USER);
  assert.equal(loaded.password, SYNTH_PASS);
  assert.equal(buildGithubToken(), SYNTH_GH_TOKEN);
  assert.equal(cliReads, 1);

  // githubCliAuth=false 时即使只有 caldav* 键也不读 gh CLI
  ctx.cfg.simulation.lifeButler.githubCliAuth = false;
  assert.equal(buildGithubToken(), '');
  assert.equal(cliReads, 1);
});

function createMockImapTls(handler) {
  const sentLines = [];
  const tlsConnectImpl = (_opts, onConnect) => {
    const socket = new EventEmitter();
    socket.authorized = true;
    socket.readyState = 'open';
    socket.destroy = () => {};
    let buf = '';
    const emit = line => queueMicrotask(() => socket.emit('data', Buffer.from(line + '\r\n', 'utf8')));
    socket.write = chunk => {
      buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        sentLines.push(line);
        handler(line, emit);
      }
    };
    queueMicrotask(() => {
      onConnect?.();
      emit('* OK [CAPABILITY IMAP4rev1] Mock IMAP ready');
    });
    return socket;
  };
  return { tlsConnectImpl, sentLines };
}

test('imap-reader: formatImapQuoted allows printable ASCII only and escapes quotes/backslashes', () => {
  assert.equal(formatImapQuoted(SYNTH_AUTH_CODE), '"pw \\"q\\" \\\\s"');
  assert.equal(formatImapQuoted('user@qq.com'), '"user@qq.com"');
  for (const bad of ['', 'line1\r\nline2', 'abc\0def', 'tab\there', '中文密码', '\x7f']) {
    assert.equal(formatImapQuoted(bad), null, `must reject ${JSON.stringify(bad)}`);
  }
});

test('imap-reader: QQ Mail BAD on literal LOGIN falls back once to quoted LOGIN and runs EXAMINE INBOX', async () => {
  let loginCommands = 0;
  let examined = false;
  const mock = createMockImapTls((line, emit) => {
    const [tag, cmd] = line.split(' ');
    if (cmd === 'CAPABILITY') {
      emit('* CAPABILITY IMAP4rev1');
      emit(`${tag} OK CAPABILITY completed`);
      return;
    }
    if (cmd === 'LOGIN') {
      loginCommands += 1;
      if (line.includes('{')) {
        emit(`${tag} BAD [CLIENTBUG] literal syntax not supported`);
      } else {
        assert.equal(line, `${tag} LOGIN "user@qq.com" "pw \\"q\\" \\\\s"`);
        emit(`${tag} OK Success login ok`);
      }
      return;
    }
    if (cmd === 'EXAMINE') {
      assert.equal(line, `${tag} EXAMINE INBOX`);
      examined = true;
      emit('* 3 EXISTS');
      emit(`${tag} OK [READ-ONLY] EXAMINE completed`);
      return;
    }
    if (cmd === 'LOGOUT') {
      emit('* BYE logging out');
      emit(`${tag} OK LOGOUT completed`);
    }
  });

  const res = await testImapConnection(
    { provider: 'qq', host: 'imap.qq.com', port: 993, address: 'user@qq.com', authCode: SYNTH_AUTH_CODE },
    { tlsConnectImpl: mock.tlsConnectImpl, allowLoopbackForTest: true, timeoutMs: 3000 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.exists, 3);
  assert.equal(loginCommands, 2, 'must retry exactly once after BAD');
  assert.equal(examined, true, 'must execute read-only EXAMINE INBOX');
});

test('imap-reader: NO auth failure never retries and never echoes authCode', async () => {
  let loginCommands = 0;
  const mock = createMockImapTls((line, emit) => {
    const [tag, cmd] = line.split(' ');
    if (cmd === 'CAPABILITY') {
      emit('* CAPABILITY IMAP4rev1');
      emit(`${tag} OK CAPABILITY completed`);
      return;
    }
    if (cmd === 'LOGIN') {
      loginCommands += 1;
      emit(`${tag} NO Authentication failed ${SYNTH_BAD_AUTH}`);
    }
  });

  const res = await testImapConnection(
    { provider: 'qq', host: 'imap.qq.com', port: 993, address: 'user@qq.com', authCode: SYNTH_BAD_AUTH },
    { tlsConnectImpl: mock.tlsConnectImpl, allowLoopbackForTest: true, timeoutMs: 3000 },
  );
  assert.equal(res.ok, false);
  assert.equal(loginCommands, 1, 'NO auth failure must never retry');
  assert.match(res.error, /认证失败/);
  assert.equal(res.error.includes(SYNTH_BAD_AUTH), false, 'error must never echo authCode');
});

test('calendar-ics parseIcs: ignores nested VALARM DESCRIPTION:Event Reminder inside VEVENT', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//Calendar//EN',
    'BEGIN:VEVENT',
    'UID:valarm-event-1@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261225T100000',
    'DTEND;TZID=Asia/Shanghai:20261225T110000',
    'SUMMARY:项目周会',
    'DESCRIPTION:核对本周里程碑',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT15M',
    'DESCRIPTION:Event Reminder',
    'END:VALARM',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:valarm-event-2@example.com',
    'DTSTART;TZID=Asia/Shanghai:20261225T150000',
    'DTEND;TZID=Asia/Shanghai:20261225T160000',
    'SUMMARY:论文讨论',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT10M',
    'DESCRIPTION:Event Reminder',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const items = parseIcs(ics, { nowMs: NOW_MS, timeZone: 'Asia/Shanghai', lookaheadDays: 3 });
  assert.equal(items.length, 2);
  assert.equal(items[0].title, '项目周会');
  assert.equal(items[0].meta?.description, '核对本周里程碑', 'VALARM DESCRIPTION must not overwrite VEVENT DESCRIPTION');
  assert.doesNotMatch(String(items[0].meta?.description || ''), /Event Reminder/i);
  assert.equal(items[1].title, '论文讨论');
  assert.equal(items[1].meta?.description, undefined, 'VEVENT without DESCRIPTION must not inherit VALARM Event Reminder');
});
