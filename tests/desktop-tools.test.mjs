import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as flush } from 'node:timers/promises';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { CommitmentService } from '../runtime/kernel/commitments.js';
import { parseDelegationTime } from '../runtime/kernel/owner-commitments.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { createPkmIndex } from '../runtime/kernel/pkm-index.js';
import { createCalendarWrite } from '../runtime/kernel/calendar-write.js';
import { createMailSend } from '../runtime/kernel/mail-send.js';
import { answerFile, createIdentity, postRequest, validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';

const pad = n => String(n).padStart(2, '0');
function formatTime(value) {
  const d = new Date(value);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
const at = (offsetDays, hour = 0, minute = 0) => new Date(2026, 11, 18 + offsetDays, hour, minute, 0, 0).getTime();
const hex = n => n.toString(16).padStart(32, '0').slice(-32);
const ID = 'c_' + '1'.repeat(16);

function fixture(t, { memory = true, mail = false, live = false, pkmIndex = null, calendarWrite = null, mailSend = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-tools-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir);
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-keys-'));
  const keyFile = path.join(keyDir, 'memory.key');
  fs.writeFileSync(keyFile, randomBytes(32));
  const f = { dir, stateDir, keyFile, at: at(0, 8, 0), owner: 'owner:10001', target: 'private:10001', sent: 0 };
  const clock = live ? () => Date.now() : () => f.at;
  const db = openDatabase({ file: ':memory:' });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(keyDir, { recursive: true, force: true }); });
  const jobs = new JobQueue({ db, now: clock });
  let command = false;
  const runCommand = fn => { command = true; try { return fn(); } finally { command = false; } };
  const tasks = new CommitmentService({ db, jobs, now: clock, quietHours: { enabled: false },
    transaction: fn => command ? fn() : db.transaction(fn), notify() { f.sent++; throw new Error('unexpected delivery'); } });
  f.db = db; f.tasks = tasks; f.pending = [];
  f.calendar = { revision: 'rev-1', at: f.at - 60000, coverage: { from: at(0), until: at(2) }, intervals: [
    { start: at(1, 9, 0), end: at(1, 10, 0) },
    { start: at(1, 14, 0), end: at(1, 15, 30) },
  ] };
  const mailMock = mail ? {
    accounts: () => [{ alias: 'qq', provider: 'qq', grant: 'a'.repeat(32), until: f.at + 900000 }],
    fetch: async () => ({ items: [
      { id: 'm_123456abcdef', from: 'notice@example.com', replyTo: 'notice@example.com', subject: '明天会议安排', at: f.at - 1000 },
      { id: 'm_654321fedcba', from: 'alerts@example.org', replyTo: 'reply@example.org', subject: '周报提醒', at: f.at - 2000 },
    ], more: false, until: f.at + 120000 }),
    drafts: () => ({ items: [], more: false, until: f.at + 120000 }),
    save: () => ({ items: [], more: false, until: f.at + 120000 }),
    delete: () => ({ items: [], more: false, until: f.at + 120000 }),
  } : undefined;
  f.ws = createTaskWorkspace({ persona: () => '小鲸鱼', db, tasks, owner: () => f.owner, target: () => f.target,
    cfg: { ownerQQ: '10001' }, allowed: () => true, mine: task => task?.owner === f.owner && task.target_session === f.target,
    now: clock, runCommand, invalidate: () => {}, parseTime: parseDelegationTime, formatTime,
    calendar: () => f.calendar, approvalSource: { approvals: { pending: () => f.pending } },
    ...(memory ? { memoryOptions: { stateDir, keyFile, checkKey: () => true } } : {}),
    ...(mailMock ? { mail: mailMock } : {}),
    ...(pkmIndex ? { pkmIndex } : {}), ...(calendarWrite ? { calendarWrite } : {}), ...(mailSend ? { mailSend } : {}) });
  f.peer = createIdentity();
  const exchange = body => {
    const nonce = randomBytes(16).toString('hex');
    assert.equal(validRequest(body, true), true);
    postRequest(f.stateDir, f.peer.seal(f.ws.publicKey(), { at: f.at, nonce, body }));
    const polled = f.ws.poll(f.stateDir, () => true);
    const read = () => {
      const envelope = JSON.parse(fs.readFileSync(path.join(f.stateDir, answerFile), 'utf8'));
      fs.unlinkSync(path.join(f.stateDir, answerFile));
      const opened = f.peer.open(envelope);
      assert.equal(opened.nonce, nonce);
      return opened.reply;
    };
    return polled && typeof polled.then === 'function' ? polled.then(read) : read();
  };
  f.rpc = body => {
    const reply = exchange(body);
    assert.equal(typeof reply?.then, 'undefined', 'sync RPC unexpectedly became async');
    return reply;
  };
  f.arpc = async body => await exchange(body);
  f.query = (tool, fields = {}) => f.rpc({ op: 'desktopToolQuery', tool, ...fields }).result;
  f.apply = (tool, proposal, fields = {}) => f.rpc({ op: 'desktopToolApply', tool, proposal, ...fields }).result;
  f.aquery = async (tool, fields = {}) => (await f.arpc({ op: 'desktopToolQuery', tool, ...fields })).result;
  f.aapply = async (tool, proposal, fields = {}) => (await f.arpc({ op: 'desktopToolApply', tool, proposal, ...fields })).result;
  f.seed = (goal, when, opts = {}) => tasks.create({ owner: f.owner, target_session: f.target, goal, next_check_at: when,
    source_event_id: 'seed-' + randomBytes(8).toString('hex'),
    authorization: { explicit: true, source: 'qq_owner_private', granted_by: 'user', scope: 'this_item' }, ...opts }).commitment;
  t.after(() => assert.equal(f.sent, 0));
  return f;
}

function pkmServiceFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'p3b-pkm-'));
  const root = path.join(base, 'notes');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'knowledge.md'), '# 桌面知识\n受控知识关键词 alpha。\n');
  const index = createPkmIndex({ enabled: true, allowlist: [{ id: 'notes', path: root, label: '笔记' }] });
  assert.equal(index.sync().ok, true);
  t.after(() => { try { index.close(); } catch { /* ignore */ } fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { index, root };
}

function calendarServiceFixture(t, { mode = 'success', now = () => Date.now() } = {}) {
  const db = new DatabaseSync(':memory:');
  const state = { mode };
  const events = new Map();
  const calls = [];
  let seq = 0;
  const adapter = {
    calendarUrl: 'https://dav.example.test/cal/',
    async getEvent({ uid }) {
      calls.push({ method: 'GET', uid });
      const event = events.get(uid);
      if (!event) return { ok: false, code: 'caldav-not-found', status: 404 };
      return { ok: true, etag: '"e' + event.version + '"', event };
    },
    async createEvent(event) {
      calls.push({ method: 'PUT', uid: event.uid, kind: 'create' });
      const version = ++seq;
      events.set(event.uid, {
        uid: event.uid, title: event.title, startAt: event.startAt, endAt: event.endAt,
        description: event.description ?? event.note ?? '', location: event.location ?? '',
        status: 'CONFIRMED', version,
      });
      if (state.mode === 'timeout') return new Promise(() => {});
      return { ok: true, uid: event.uid, etag: '"e' + version + '"', href: event.uid + '.ics', status: 201 };
    },
    async updateEvent(event) {
      calls.push({ method: 'PUT', uid: event.uid, kind: 'update' });
      if (state.mode === 'conflict') return { ok: false, code: 'caldav-conflict', status: 412 };
      const version = ++seq;
      const previous = events.get(event.uid) ?? {};
      events.set(event.uid, {
        ...previous, uid: event.uid, title: event.title, startAt: event.startAt, endAt: event.endAt,
        description: event.description ?? event.note ?? previous.description ?? '',
        location: event.location ?? previous.location ?? '', status: 'CONFIRMED', version,
      });
      return { ok: true, uid: event.uid, etag: '"e' + version + '"', href: event.uid + '.ics', status: 204 };
    },
    async cancelEvent({ uid }) {
      calls.push({ method: 'DELETE', uid });
      if (state.mode === 'conflict') return { ok: false, code: 'caldav-conflict', status: 412 };
      events.delete(uid);
      return { ok: true, uid, etag: null, href: uid + '.ics', status: 204 };
    },
    async listRange() { return { ok: true, events: [...events.values()] }; },
  };
  const service = createCalendarWrite({ enabled: true, calendarUrl: adapter.calendarUrl, dailyLimit: 10, timeoutMs: 30 }, { adapter, db, now });
  t.after(() => { try { service.close(); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } });
  return { service, events, calls, state };
}

function mailServiceFixture(t, { mode = 'success' } = {}) {
  const db = new DatabaseSync(':memory:');
  const state = { mode };
  const sends = [];
  const lookups = [];
  let seq = 0;
  const transport = {
    async sendMail(input) {
      sends.push(input);
      if (state.mode === 'timeout') return new Promise(() => {});
      if (state.mode === 'reject') return { ok: false, code: 'auth', message: 'SMTP 454 authentication failed' };
      return { ok: true, messageId: 'msg-' + (++seq) };
    },
    async lookupMessage(input) {
      lookups.push(input);
      if (state.mode === 'lookup-sent') return { ok: true, found: true, messageId: 'msg-lookup' };
      return { ok: true, found: false };
    },
  };
  const service = createMailSend({ enabled: true, allowlist: ['@example.com'], dailyLimit: 10, sendTimeoutMs: 30 }, { transport, db });
  t.after(() => { try { service.close(); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } });
  return { service, sends, lookups, state };
}

test('task-link: desktop tool protocol accepts only strict flat payloads', () => {
  const valid = [
    { op: 'desktopToolQuery', tool: 'query_agenda', day: 'today' },
    { op: 'desktopToolQuery', tool: 'query_agenda', day: 'tomorrow' },
    { op: 'desktopToolQuery', tool: 'query_commitments' },
    { op: 'desktopToolQuery', tool: 'search_memory', query: '咖啡' },
    { op: 'desktopToolQuery', tool: 'search_papers', query: '' },
    { op: 'desktopToolQuery', tool: 'search_papers', query: 'arxiv' },
    { op: 'desktopToolQuery', tool: 'list_mail_headers' },
    { op: 'desktopToolQuery', tool: 'search_pkm', query: '知识笔记' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'create', title: '团队同步', start: '2026-12-19 10:00', end: '2026-12-19 11:00' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'create', title: '团队同步', note: '准备投影', start: '2026-12-19 10:00', end: '2026-12-19 11:00' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'reschedule', uid: 'evt-1', title: '团队同步', start: '2026-12-19 14:00', end: '2026-12-19 15:00' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'cancel', uid: 'evt-1' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com', subject: '周报确认', text: '请核对本周进度。\n谢谢。' },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'create', goal: '提交材料', when: '明天 10:00' },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'reschedule', id: ID, when: '2026-12-19 10:00' },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'pause', id: ID },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'complete', id: ID },
    { op: 'desktopToolQuery', tool: 'propose_memory_save', text: '我喜欢咖啡', kind: 'preference', days: 30, sensitivity: 'private' },
    { op: 'desktopToolQuery', tool: 'propose_reading_save', url: 'https://arxiv.org/abs/2401.00001' },
    { op: 'desktopToolApply', tool: 'propose_reading_save', proposal: '2'.repeat(32), url: 'https://github.com/Frostyume/xiaojingyu' },
    { op: 'desktopToolApply', tool: 'propose_commitment', proposal: '2'.repeat(32), action: 'pause', id: ID },
    { op: 'desktopToolApply', tool: 'propose_calendar_event', proposal: '2'.repeat(32), action: 'create', title: '团队同步', start: '2026-12-19 10:00', end: '2026-12-19 11:00' },
    { op: 'desktopToolApply', tool: 'propose_calendar_event', proposal: '2'.repeat(32), action: 'cancel', uid: 'evt-1' },
    { op: 'desktopToolApply', tool: 'propose_mail_draft', proposal: '2'.repeat(32), to: 'alice@example.com', subject: '周报确认', text: '请核对。' },
  ];
  for (const body of valid) assert.equal(validRequest(body, true), true, JSON.stringify(body));
  const invalid = [
    null, [], {}, { op: 'desktopToolQuery' }, { op: 'desktopToolQuery', tool: 'query_agenda' },
    { op: 'desktopToolQuery', tool: 'query_agenda', day: 'yesterday' },
    { op: 'desktopToolQuery', tool: 'query_agenda', day: 'today', extra: true },
    { op: 'desktopToolQuery', tool: 'query_commitments', query: '' },
    { op: 'desktopToolQuery', tool: 'search_memory', query: '' },
    { op: 'desktopToolQuery', tool: 'search_memory', query: 'a'.repeat(61) },
    { op: 'desktopToolQuery', tool: 'search_memory', query: 'a\nb' },
    { op: 'desktopToolApply', tool: 'query_agenda', proposal: '2'.repeat(32), day: 'today' },
    { op: 'desktopToolApply', tool: 'propose_commitment', action: 'pause', id: ID },
    { op: 'desktopToolApply', tool: 'propose_commitment', proposal: 'xyz', action: 'pause', id: ID },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'create', goal: 'x', when: '刚才' },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'create', goal: 'x', when: '明天 10:00', id: ID },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'pause', goal: 'x' },
    { op: 'desktopToolQuery', tool: 'propose_commitment', action: 'delete', id: ID },
    { op: 'desktopToolQuery', tool: 'propose_memory_save', text: '我喜欢咖啡', kind: 'secret', days: 30, sensitivity: 'private' },
    { op: 'desktopToolQuery', tool: 'propose_memory_save', text: '我喜欢咖啡', kind: 'preference', days: 2, sensitivity: 'private' },
    { op: 'desktopToolQuery', tool: 'propose_memory_save', text: '我喜欢咖啡', kind: 'preference', days: 30, sensitivity: 'public' },
    { op: 'desktopToolQuery', tool: 'propose_memory_save', text: '我喜欢咖啡', kind: 'preference', days: 30, sensitivity: 'private', extra: true },
    { op: 'desktopToolQuery', tool: 'propose_reading_save', url: 'http://github.com/a/b' },
    { op: 'desktopToolQuery', tool: 'propose_reading_save', url: 'https://example.com/a' },
    { op: 'desktopToolQuery', tool: 'unknown' },
    { op: 'desktopToolQuery', tool: 'search_pkm', query: 'a'.repeat(81) },
    { op: 'desktopToolQuery', tool: 'search_pkm', query: 'a\nb' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'delete', uid: 'evt-1' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'create', title: '团队同步', start: '2026-13-19 10:00', end: '2026-12-19 11:00' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'create', title: '团队同步', start: '2026-12-19 11:00', end: '2026-12-19 10:00' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'create', title: '团队同步', start: '2026-12-19 10:00', end: '2026-12-20 11:00' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'cancel', uid: 'bad/uid' },
    { op: 'desktopToolQuery', tool: 'propose_calendar_event', action: 'reschedule', title: '团队同步', start: '2026-12-19 10:00', end: '2026-12-19 11:00' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: '<Alice> alice@example.com', subject: 'x', text: 'y' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com,bob@example.com', subject: 'x', text: 'y' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com', subject: 'x', text: '请核对\r\nBcc: evil@example.com' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com', subject: 'x', text: '请核对\nBcc: evil@example.com' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com', subject: 'x', text: '见附件 file:///C:/Temp/report.pdf' },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com', subject: 'x', text: 'a'.repeat(1201) },
    { op: 'desktopToolQuery', tool: 'propose_mail_draft', to: 'alice@example.com', subject: 'x', text: '请核对', attachment: '/tmp/report.pdf' },
  ];
  for (const body of invalid) assert.equal(validRequest(body, true), false, JSON.stringify(body));
});

test('desktop tool bus: read queries cover agenda, commitments, memory, papers and degrade safely', t => {
  const f = fixture(t);
  const seeded = f.seed('准备周报', at(1, 11, 0));
  f.pending = [{ id: 'x', expiresAt: f.at + 300000, code: 'abcdef123456',
    body: { plan: { kind: 'daily', goal: '每日复盘', first: f.at + 600000, count: 3 } } }];

  const agenda = f.query('query_agenda', { day: 'tomorrow' });
  assert.equal(agenda.ok, true);
  assert.equal(agenda.date, '2026-12-19');
  assert.deepEqual(agenda.busy, [{ start: '09:00', end: '10:00' }, { start: '14:00', end: '15:30' }]);
  assert.ok(agenda.gaps.length > 0);
  assert.ok(agenda.gaps[0].start >= '10:00');
  assert.equal(agenda.partial, false);
  assert.equal(JSON.stringify(agenda).includes('准备周报'), false);

  const list = f.query('query_commitments');
  assert.equal(list.ok, true);
  assert.equal(list.counts.pending, 1);
  assert.equal(list.pending[0].title, '每日复盘');
  assert.equal(JSON.stringify(list).includes('abcdef123456'), false);
  assert.ok(list.active.some(row => row.id === seeded.id && row.title === '准备周报' && row.status === 'active'));
  assert.equal(JSON.stringify(list).includes(f.owner), false);

  const emptyMemory = f.query('search_memory', { query: '咖啡' });
  assert.deepEqual({ ok: emptyMemory.ok, count: emptyMemory.count, items: emptyMemory.items }, { ok: true, count: 0, items: [] });
  const preview = f.query('propose_memory_save', { text: '我喜欢在早上喝手冲咖啡', kind: 'preference', days: 30, sensitivity: 'private' });
  assert.equal(preview.ok, true); assert.equal(preview.kind, 'memory');
  assert.equal(f.query('search_memory', { query: '咖啡' }).count, 0, 'preview must not write');
  assert.equal(f.apply('propose_memory_save', hex(101), preview.action).ok, true);
  const localPreview = f.query('propose_memory_save', { text: '受限咖啡记录', kind: 'fact', days: 7, sensitivity: 'local' });
  assert.equal(f.apply('propose_memory_save', hex(102), localPreview.action).ok, true);
  const found = f.query('search_memory', { query: '咖啡' });
  assert.equal(found.ok, true);
  assert.equal(found.count, 1, 'restricted local rows never enter search results');
  assert.ok(found.items[0].text.includes('手冲咖啡'));
  assert.equal(JSON.stringify(found).includes('受限咖啡记录'), false);
  const secret = f.query('propose_memory_save', { text: '密码是 sk-abcdef123456', kind: 'fact', days: 1, sensitivity: 'private' });
  assert.equal(secret.ok, false); assert.equal(secret.code, 'invalid-input');

  const readingPreview = f.query('propose_reading_save', { url: 'https://arxiv.org/abs/2401.00001' });
  assert.equal(readingPreview.ok, true); assert.equal(readingPreview.detail, 'arXiv 2401.00001');
  assert.equal(f.query('search_papers', { query: '2401' }).total, 0, 'preview must not add to library');
  assert.equal(f.apply('propose_reading_save', hex(103), readingPreview.action).ok, true);
  const papers = f.query('search_papers', { query: '2401' });
  assert.equal(papers.ok, true); assert.equal(papers.total, 1);
  assert.equal(papers.items[0].title, 'arXiv 2401.00001');
  assert.equal(papers.items[0].link, 'https://arxiv.org/abs/2401.00001');
  assert.equal(f.query('search_papers', { query: '' }).total, 1);
  const duplicate = f.apply('propose_reading_save', hex(103), readingPreview.action);
  assert.equal(duplicate.ok, false); assert.equal(duplicate.code, 'duplicate');
  const github = f.query('propose_reading_save', { url: 'https://github.com/Frostyume/xiaojingyu' });
  assert.equal(f.apply('propose_reading_save', hex(104), github.action).ok, true);
  assert.equal(f.query('search_papers', { query: '' }).total, 1, 'GitHub bookmarks are not papers');
  const badUrl = f.query('propose_reading_save', { url: 'https://github.com/about/repo' });
  assert.equal(badUrl.ok, false); assert.equal(badUrl.code, 'invalid-input');

  const mail = f.query('list_mail_headers');
  assert.equal(mail.ok, false); assert.equal(mail.code, 'mail-not-authorized');

  const other = fixture(t, { memory: false });
  assert.equal(other.query('search_memory', { query: '咖啡' }).ok, false);
  assert.equal(other.query('query_agenda', { day: 'tomorrow' }).ok, true);
});

test('desktop tool bus: commitment proposals are preview-only until one-time confirmation', t => {
  const f = fixture(t);
  const seeded = f.seed('原定事项', at(1, 12, 0));
  assert.equal(f.tasks.list().length, 1);

  const preview = f.query('propose_commitment', { action: 'create', goal: '提交材料', when: '明天 10:00' });
  assert.equal(preview.ok, true);
  assert.equal(preview.kind, 'commitment');
  assert.equal(preview.title, '新建委托');
  assert.match(preview.detail, /提交材料/);
  assert.match(preview.detail, /2026-12-19 10:00/);
  assert.equal(f.tasks.list().length, 1, 'preview must not create a task');

  const created = f.apply('propose_commitment', hex(201), preview.action);
  assert.equal(created.ok, true);
  assert.match(created.detail, /已创建委托/);
  const rows = f.tasks.list().filter(task => task.owner === f.owner);
  assert.equal(rows.length, 2);
  const saved = rows.find(task => task.goal === '提交材料');
  assert.ok(saved);
  assert.equal(saved.next_check_at, at(1, 10, 0));
  assert.equal(saved.authorization.explicit, true);
  assert.equal(saved.authorization.granted_by, 'user');
  const replay = f.apply('propose_commitment', hex(201), preview.action);
  assert.equal(replay.ok, false); assert.equal(replay.code, 'duplicate');
  assert.equal(f.tasks.list().length, 2);
  assert.equal(f.query('query_commitments').active.some(row => row.title === '提交材料'), true);

  const past = f.query('propose_commitment', { action: 'create', goal: '过去', when: '2026-12-17 10:00' });
  assert.equal(past.ok, false); assert.equal(past.code, 'invalid-time');

  const movePreview = f.query('propose_commitment', { action: 'reschedule', id: seeded.id, when: '明天 17:00' });
  assert.equal(movePreview.ok, true);
  assert.match(movePreview.detail, /原定事项/);
  const before = f.tasks.get(seeded.id);
  assert.equal(f.apply('propose_commitment', hex(202), movePreview.action).ok, true);
  const moved = f.tasks.get(seeded.id);
  assert.equal(moved.next_check_at, at(1, 17, 0));
  assert.equal(moved.schedule_version, before.schedule_version + 1);

  const pausePreview = f.query('propose_commitment', { action: 'pause', id: seeded.id });
  assert.equal(pausePreview.ok, true);
  assert.equal(f.apply('propose_commitment', hex(203), pausePreview.action).ok, true);
  assert.equal(f.tasks.get(seeded.id).status, 'paused');

  const completePreview = f.query('propose_commitment', { action: 'complete', id: seeded.id });
  assert.equal(completePreview.ok, true);
  assert.equal(f.apply('propose_commitment', hex(204), completePreview.action).ok, true);
  const done = f.tasks.get(seeded.id);
  assert.equal(done.status, 'done');
  assert.equal(done.evidence.at(-1).type, 'user_confirmation');
  assert.equal(done.evidence.at(-1).confirmed_by, f.owner);

  const closed = f.query('propose_commitment', { action: 'reschedule', id: seeded.id, when: '明天 18:00' });
  assert.equal(closed.ok, false); assert.equal(closed.code, 'closed');
  const foreign = f.seed('别人的事', at(1, 12, 0), { owner: 'owner:20002', target_session: 'private:20002' });
  assert.equal(f.query('propose_commitment', { action: 'pause', id: foreign.id }).ok, false);
  assert.equal(f.query('propose_commitment', { action: 'complete', id: 'c_' + '9'.repeat(16) }).ok, false);
});

test('desktop tool bus: list_mail_headers follows the explicit mail grant and masks addresses', async t => {
  const f = fixture(t, { mail: true });
  assert.equal(f.query('list_mail_headers').code, 'mail-not-authorized');
  const connected = f.rpc({ op: 'mailConnect' });
  assert.equal(connected.state, 'ready');
  assert.equal(f.query('list_mail_headers').code, 'mail-not-authorized', 'connect alone exposes no headers');
  const fetched = f.rpc({ op: 'mailFetch', alias: 'qq', turn: 'f'.repeat(32) });
  assert.equal(fetched.state, 'ready');
  await new Promise(resolve => setImmediate(resolve));
  const listed = f.rpc({ op: 'mailRead' });
  assert.equal(listed.state, 'ready');
  assert.equal(listed.mail.status, 'headers');
  const headers = f.query('list_mail_headers');
  assert.equal(headers.ok, true);
  assert.equal(headers.headers.length, 2);
  assert.equal(headers.headers[0].subject, '明天会议安排');
  assert.equal(headers.headers[1].replyDiffers, true);
  assert.equal(JSON.stringify(headers).includes('notice@example.com'), false);
  assert.equal(headers.headers[0].sender, 'n***@example.com');
  f.rpc({ op: 'mailClose' });
  assert.equal(f.query('list_mail_headers').code, 'mail-not-authorized');
});

// ── DSH plugin host end-to-end: scripted model stream + real encrypted mailbox ──
const VIEW = 'a'.repeat(32);
const frameStart = { type: 'block-start', index: 0, blockType: 'text' };
const answerFrame = text => [frameStart, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'usage', usage: { outputTokens: 80 } }, { type: 'finish', reason: { kind: 'stop' } }];
function toolCall(name, args, id = 'call-1') {
  return [
    { type: 'block-start', blockType: 'tool-call', index: 0 },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id, argumentsDelta: args },
    { type: 'block-end', index: 0, block: { type: 'tool-call', name, arguments: args, id } },
    { type: 'usage', usage: { outputTokens: 19 } }, { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
}

async function hostFixture(t, options = {}) {
  const f = fixture(t, { ...options, live: true });
  const real = Date.now();
  f.at = real;
  const midnight = new Date(real).setHours(0, 0, 0, 0);
  f.calendar.at = real - 60000;
  f.calendar.revision = 'rev-real';
  f.calendar.coverage = { from: midnight, until: midnight + 2 * 86400000 };
  f.calendar.intervals = [
    { start: midnight + 86400000 + 9 * 3600000, end: midnight + 86400000 + 10 * 3600000 },
    { start: midnight + 86400000 + 14 * 3600000, end: midnight + 86400000 + 15.5 * 3600000 },
  ];
  const healthFile = path.join(f.stateDir, 'runtime-health.json');
  const lockFile = path.join(f.stateDir, 'bridge.lock');
  const publish = () => {
    const now = Date.now();
    fs.writeFileSync(healthFile, JSON.stringify({
      protocol: 2, at: now, startedAt: now - 1000, pid: process.pid, instance: '11111111-2222-3333-4444-555555555555',
      storage: true, stateWritable: true, workspaceTasks: true, workspacePublic: f.ws.publicKey(),
      delegations: { enabled: true, active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 },
      receive: 'ok', qq: true, dsh: true, policyReady: true, console: false, consolePort: 0,
      backupError: false, volatileJobResult: false, privateStateUnverified: false,
    }));
  };
  fs.writeFileSync(lockFile, String(process.pid));
  publish();
  const timer = setInterval(() => { try { f.ws.poll(f.stateDir, () => true); } catch { /* test loop */ } }, 10);
  t.after(() => clearInterval(timer));
  const lifetime = new AbortController();
  const h = { ...f, lifetime, peer: { principal: { kind: 'owner' }, signal: lifetime.signal }, requests: [], queue: [], turnIndex: 0 };
  Object.defineProperty(h, 'script', { set(list) { h.queue = list; h.turnIndex = 0; } });
  const entry = { options: { id: 'ref', name: '@deepseek-ai/dsh-llm-deepseek-account' }, fiber: { state: 2, ctx: { fiber: {} } } };
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    loader: { entries: () => [entry] },
    credentials: { async describeRecord() { return { kind: 'grant', configured: true }; } },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }],
      listConfigurableProviders: () => [{ provider: 'deepseek-account', settingsNs: 'ref', settingsPath: [] }],
      async prepareCall(config) {
        return { config: { ...config }, stream(options) {
          h.requests.push(options);
          const step = h.queue[h.turnIndex++];
          return (async function* () { yield* (step ?? answerFrame('好的。')); })();
        } };
      },
    },
  };
  const ctx = {
    on() {}, effect(fn) { h.unload = fn(); return () => {}; },
    connection: { rpc: { handle(channel, cb) { h.dispatch = cb; } } },
    get(name) { return new Proxy(services[name], {}); },
  };
  apply(ctx, { bridgeRoot: f.dir, consolePort: 0 });
  t.after(() => { lifetime.abort(); h.unload?.(); });
  h.raw = body => h.dispatch('desktop', body, new AbortController().signal, h.peer);
  h.rpc = body => h.raw(body.op === 'read' ? body : { epoch: h.epoch, view: VIEW, ...body });
  h.read = async () => {
    const reply = await h.raw({ op: 'read', view: VIEW });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  };
  h.send = async (text, turn) => {
    const reply = await h.rpc({ op: 'send', turn, text });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  };
  h.waitReady = async () => {
    for (let i = 0; i < 300; i++) {
      await flush();
      const frame = await h.read();
      if (frame.state !== 'streaming') return frame;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('desktop turn did not finish');
  };
  h.decide = (turn, id, accept) => h.rpc({ op: 'decide', turn, id, accept });
  const first = await h.raw({ op: 'read', view: VIEW });
  assert.equal(first.ok, true);
  h.epoch = first.value.epoch;
  return h;
}

test('desktop host: read -> pending card -> cancel zero write -> confirm writes once -> stale cards', async t => {
  const h = await hostFixture(t);
  const turn1 = hex(301);
  h.script = [
    toolCall('query_agenda', '{"day":"tomorrow"}', 'a1'),
    toolCall('propose_commitment', JSON.stringify({ action: 'create', goal: '提交材料', when: '明天 10:00' }), 'a2'),
    answerFrame('已查到明天空档，并生成待确认提案，请点击“确认执行”。'),
  ];
  const started = await h.send('看看明天日程，并帮我新建明天 10:00 的委托「提交材料」。', turn1);
  assert.equal(started.state, 'streaming');
  const frame = await h.waitReady();
  assert.equal(frame.state, 'ready');
  assert.deepEqual(frame.tools.map(tool => [tool.name, tool.state]), [['agenda', 'done'], ['commitment_proposal', 'done']]);
  const last = frame.messages.at(-1);
  assert.equal(last.role, 'assistant');
  assert.equal(last.text, '已查到明天空档，并生成待确认提案，请点击“确认执行”。');
  assert.equal(last.cards.length, 1);
  const card = last.cards[0];
  assert.match(card.id, /^[0-9a-f]{32}$/);
  assert.equal(card.turn, turn1);
  assert.equal(card.kind, 'commitment');
  assert.equal(card.title, '新建委托');
  assert.match(card.detail, /提交材料/);
  assert.equal(card.status, 'pending');
  assert.ok(card.expiresInMs > 0 && card.expiresInMs <= 120000);
  assert.deepEqual(h.requests[0].tools.map(tool => tool.name), ['whale_time', 'query_agenda', 'query_commitments',
    'search_memory', 'search_papers', 'list_mail_headers', 'search_pkm', 'propose_commitment', 'propose_memory_save',
    'propose_reading_save', 'propose_calendar_event', 'propose_mail_draft']);
  assert.match(h.requests[1].system, /确认执行/);
  assert.equal(h.tasks.list().length, 0, 'pending proposal must not write');
  const queryReceipt = JSON.parse(h.requests[1].messages.at(-1).content[0].text);
  assert.equal(queryReceipt.ok, true);
  assert.ok(Array.isArray(queryReceipt.gaps) && queryReceipt.gaps.length > 0);
  assert.equal(queryReceipt.partial, false);
  const proposalReceipt = JSON.parse(h.requests[2].messages.at(-1).content[0].text);
  assert.equal(proposalReceipt.status, 'pending_confirmation');
  assert.equal(proposalReceipt.proposal.title, '新建委托');
  assert.equal(/action":/.test(JSON.stringify(proposalReceipt)), false, 'internal action payload is never sent to the model');

  // Confirmations must bind the current epoch and the card's own turn.
  assert.equal((await h.raw({ op: 'decide', view: VIEW, epoch: 'f'.repeat(32), turn: turn1, id: card.id, accept: true })).error.code, 'session-changed');
  assert.equal((await h.raw({ op: 'decide', view: VIEW, epoch: h.epoch, turn: hex(999), id: card.id, accept: true })).error.code, 'stale');
  const cancelled = await h.decide(turn1, card.id, false);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.value.messages.at(-1).cards[0].status, 'cancelled');
  assert.equal(h.tasks.list().length, 0, 'cancel must write nothing');
  assert.equal((await h.decide(turn1, card.id, false)).error.code, 'stale');

  const turn2 = hex(302);
  h.script = [
    toolCall('propose_commitment', JSON.stringify({ action: 'create', goal: '交报告', when: '明天 15:00' }), 'b1'),
    answerFrame('已生成新的待确认提案。'),
  ];
  await h.send('明天 15:00 提醒我交报告。', turn2);
  const frame2 = await h.waitReady();
  const card2 = frame2.messages.at(-1).cards[0];
  assert.equal(card2.status, 'pending');
  const confirmed = await h.decide(turn2, card2.id, true);
  assert.equal(confirmed.ok, true);
  const doneCard = confirmed.value.messages.at(-1).cards[0];
  assert.equal(doneCard.status, 'done');
  assert.match(doneCard.detail, /已创建委托/);
  const rows = h.tasks.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].goal, '交报告');
  assert.equal(rows[0].owner, h.owner);
  assert.equal(rows[0].target_session, h.target);
  assert.equal(rows[0].status, 'active');
  assert.equal((await h.decide(turn2, card2.id, true)).error.code, 'stale', 'one-time confirmation');
  assert.equal(h.tasks.list().length, 1);

  const turn3 = hex(303);
  h.script = [
    toolCall('propose_commitment', JSON.stringify({ action: 'create', goal: '第三项', when: '明天 16:00' }), 'c1'),
    answerFrame('已生成第三项提案。'),
  ];
  await h.send('明天 16:00 提醒我处理第三项。', turn3);
  const frame3 = await h.waitReady();
  const card3 = frame3.messages.at(-1).cards[0];
  assert.equal(card3.status, 'pending');
  const turn4 = hex(304);
  h.script = [answerFrame('好的，先聊别的。')];
  await h.send('先聊点别的。', turn4);
  const frame4 = await h.waitReady();
  assert.equal(frame4.messages.flatMap(message => message.cards || []).find(c => c.id === card3.id).status, 'expired');
  assert.equal((await h.decide(turn3, card3.id, true)).error.code, 'stale');
  assert.equal(h.tasks.list().length, 1);
});

test('desktop host: failed writes and lost bridge access degrade without leaking internals', async t => {
  const h = await hostFixture(t);
  const turn1 = hex(401);
  h.script = [
    toolCall('propose_commitment', JSON.stringify({ action: 'create', goal: '待删除事项', when: '明天 10:00' }), 'd1'),
    answerFrame('已生成提案。'),
  ];
  await h.send('明天 10:00 提醒我待删除事项。', turn1);
  const frame1 = await h.waitReady();
  const card1 = frame1.messages.at(-1).cards[0];
  assert.equal(card1.status, 'pending');
  const created = await h.decide(turn1, card1.id, true);
  assert.equal(created.ok, true);
  const task = h.tasks.list()[0];
  assert.equal(task.goal, '待删除事项');

  // Proposal for a task that closes before confirmation -> friendly failure card.
  const turn2 = hex(402);
  h.script = [
    toolCall('propose_commitment', JSON.stringify({ action: 'complete', id: task.id }), 'd2'),
    answerFrame('已生成完成提案。'),
  ];
  await h.send('把待删除事项标记完成。', turn2);
  const frame2 = await h.waitReady();
  assert.equal(frame2.messages.at(-1).role, 'assistant', JSON.stringify({ state: frame2.state, tools: frame2.tools,
    last: frame2.messages.at(-1), calls: h.requests.length, tasks: h.tasks.list().map(row => [row.id, row.status]) }));
  const card2 = frame2.messages.at(-1).cards[0];
  h.tasks.cancel(task.id);
  const failed = await h.decide(turn2, card2.id, true);
  assert.equal(failed.ok, true);
  const failedCard = failed.value.messages.at(-1).cards[0];
  assert.equal(failedCard.status, 'failed');
  assert.match(failedCard.code, /^[a-z][a-z0-9-]{0,39}$/i);
  assert.doesNotMatch(failedCard.code, /error/i);
  assert.equal(typeof failedCard.reason, 'string');
  assert.ok(failedCard.reason.length > 0 && failedCard.reason.length <= 200);
  const serialized = JSON.stringify(failed.value);
  assert.doesNotMatch(serialized, /Error|stack|private:10001|owner:10001|\.sqlite/i);
  assert.equal(h.tasks.get(task.id).status, 'cancelled');

  // Proposal while the bridge is healthy, then the bridge heartbeat vanishes.
  const turn3 = hex(403);
  h.script = [
    toolCall('propose_commitment', JSON.stringify({ action: 'create', goal: '离线提案', when: '明天 11:00' }), 'd3'),
    answerFrame('已生成离线待确认提案。'),
  ];
  await h.send('明天 11:00 提醒我离线提案。', turn3);
  const frame3 = await h.waitReady();
  const card3 = frame3.messages.at(-1).cards[0];
  assert.equal(card3.status, 'pending');
  fs.unlinkSync(path.join(h.stateDir, 'runtime-health.json'));
  const offline = await h.decide(turn3, card3.id, true);
  assert.equal(offline.ok, true);
  const offlineCard = offline.value.messages.at(-1).cards[0];
  assert.equal(offlineCard.status, 'failed');
  assert.match(offlineCard.code, /^[a-z][a-z0-9-]{0,39}$/i);
  assert.doesNotMatch(offlineCard.code, /error/i);
  assert.equal(typeof offlineCard.reason, 'string');
  assert.ok(offlineCard.reason.length > 0 && offlineCard.reason.length <= 200);
  assert.equal(h.tasks.list().length, 1, 'no write happened while the bridge was unreachable');
  assert.doesNotMatch(JSON.stringify(offline.value), /Error|stack|EDENIED|ENOENT|\.sqlite/i);
});

test('desktop host: malformed personal-tool arguments stop the batch before dispatch', async t => {
  const h = await hostFixture(t);
  const turn = hex(501);
  h.script = [
    toolCall('propose_commitment', '{"action":"create","goal":"缺少时间"}', 'bad1'),
    answerFrame('不应到达。'),
  ];
  await h.send('帮我建一个委托。', turn);
  const frame = await h.waitReady();
  assert.equal(frame.state, 'error');
  assert.equal(h.tasks.list().length, 0);
  assert.equal(frame.messages.flatMap(message => message.cards || []).length, 0);
  assert.equal(h.requests.length, 1, 'invalid arguments never reach the model or bridge a second time');
});

test('desktop tool bus: pkm, calendar and mail fail closed before external work when disabled or unconfigured', t => {
  const defaults = fixture(t);
  const calFuture = { action: 'create', title: '团队同步', start: formatTime(at(1, 10, 0)), end: formatTime(at(1, 11, 0)) };
  const mailDraft = { to: 'alice@example.com', subject: '周报确认', text: '请核对。' };
  assert.equal(defaults.query('search_pkm', { query: '知识' }).code, 'pkm-disabled');
  assert.equal(defaults.query('propose_calendar_event', calFuture).code, 'calendar-write-disabled');
  assert.equal(defaults.query('propose_mail_draft', mailDraft).code, 'mail-send-disabled');

  let calendarCalls = 0;
  const calendarAdapter = {
    async getEvent() { calendarCalls++; return { ok: false }; },
    async createEvent() { calendarCalls++; return { ok: false }; },
    async updateEvent() { calendarCalls++; return { ok: false }; },
    async cancelEvent() { calendarCalls++; return { ok: false }; },
    async listRange() { calendarCalls++; return { ok: false }; },
  };
  const calendarOnly = createCalendarWrite({ enabled: true, dailyLimit: 1 }, { adapter: calendarAdapter });
  const unconfiguredCalendar = fixture(t, { calendarWrite: calendarOnly });
  assert.equal(unconfiguredCalendar.query('propose_calendar_event', calFuture).code, 'calendar-write-unconfigured');
  assert.equal(calendarCalls, 0);
  calendarOnly.close();

  const unconfiguredMail = createMailSend({ enabled: true, allowlist: [] }, {
    transport: { async sendMail() { throw new Error('must not send'); } },
  });
  const mailFixture = fixture(t, { mailSend: unconfiguredMail });
  assert.equal(mailFixture.query('propose_mail_draft', mailDraft).code, 'mail-send-unconfigured');
  unconfiguredMail.close();
});

test('desktop tool bus: search_pkm returns sanitized knowledge references', t => {
  const pkm = pkmServiceFixture(t);
  const f = fixture(t, { pkmIndex: pkm.index });
  const result = f.query('search_pkm', { query: '知识' });
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.equal(result.items[0].relPath, 'knowledge.md');
  assert.equal(result.items[0].label, '笔记');
  assert.match(result.items[0].snippet, /alpha/u);
  assert.ok(!JSON.stringify(result).includes(pkm.root));
});

test('desktop tool bus: calendar preview, one-time confirmed write and cancel zero repeat', async t => {
  const clock = { value: Date.now() };
  const cal = calendarServiceFixture(t, { mode: 'success', now: () => clock.value });
  const f = fixture(t, { calendarWrite: cal.service });
  clock.value = f.at;
  const fields = {
    action: 'create', title: '团队同步', note: '准备投影',
    start: formatTime(at(1, 9, 30)), end: formatTime(at(1, 10, 30)),
  };
  const preview = f.query('propose_calendar_event', fields);
  assert.equal(preview.ok, true);
  assert.equal(preview.kind, 'calendar');
  assert.equal(preview.title, '新建日程');
  assert.match(preview.detail, /1 段现有日程冲突/u);
  assert.deepEqual(Object.keys(preview.action).sort(), ['action', 'end', 'note', 'start', 'title']);
  assert.equal(cal.events.size, 0);

  const applied = await f.aapply('propose_calendar_event', hex(601), preview.action);
  assert.equal(applied.ok, true);
  assert.match(applied.detail, /已回读确认写入/u);
  assert.equal(cal.events.size, 1);
  assert.ok(cal.calls.some(call => call.method === 'PUT' && call.kind === 'create'));
  assert.ok(cal.calls.filter(call => call.method === 'GET').length >= 1);
  const stored = [...cal.events.values()][0];
  assert.equal(stored.title, '团队同步');
  assert.equal(stored.startAt, at(1, 9, 30));
  assert.equal(stored.endAt, at(1, 10, 30));
  const duplicate = await f.aapply('propose_calendar_event', hex(601), preview.action);
  assert.equal(duplicate.code, 'duplicate');
  assert.equal(cal.events.size, 1);

  const direct = { action: 'create', title: '直接重放', startAt: at(2, 11, 0), endAt: at(2, 12, 0), dedupeKey: 'direct-cal-replay' };
  assert.equal(cal.service.previewCalendarWrite(direct, []).ok, true);
  await cal.service.applyCalendarWrite(direct);
  const callsBeforeReplay = cal.calls.length;
  const replay = await cal.service.applyCalendarWrite(direct);
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(cal.calls.length, callsBeforeReplay);

  const uid = [...cal.events.keys()].find(key => key !== stored.uid);
  const cancelPreview = f.query('propose_calendar_event', { action: 'cancel', uid });
  assert.equal(cancelPreview.ok, true);
  assert.deepEqual(Object.keys(cancelPreview.action).sort(), ['action', 'uid']);
  const cancelled = await f.aapply('propose_calendar_event', hex(602), cancelPreview.action);
  assert.equal(cancelled.ok, true);
  assert.match(cancelled.detail, /已回读确认取消/u);
  assert.equal(cal.events.has(uid), false);
  assert.ok(cal.calls.some(call => call.method === 'DELETE' && call.uid === uid));
});

test('desktop tool bus: calendar uncertain locks without replay', async t => {
  const clock = { value: Date.now() };
  const cal = calendarServiceFixture(t, { mode: 'timeout', now: () => clock.value });
  const f = fixture(t, { calendarWrite: cal.service });
  clock.value = f.at;
  const preview = f.query('propose_calendar_event', {
    action: 'create', title: '未知结果', start: formatTime(at(1, 11, 0)), end: formatTime(at(1, 12, 0)),
  });
  assert.equal(preview.ok, true);
  const applied = await f.aapply('propose_calendar_event', hex(611), preview.action);
  assert.equal(applied.ok, false);
  assert.equal(applied.code, 'calendar-uncertain-locked');
  assert.equal(cal.calls.length, 1);
  const duplicate = await f.aapply('propose_calendar_event', hex(611), preview.action);
  assert.equal(duplicate.code, 'duplicate');
  assert.equal(cal.calls.length, 1);

  const direct = { action: 'create', title: '直接锁定', startAt: at(2, 11, 0), endAt: at(2, 12, 0), dedupeKey: 'direct-cal-uncertain' };
  const first = await cal.service.applyCalendarWrite(direct);
  assert.equal(first.uncertain, true);
  assert.equal(first.code, 'calendar-write-uncertain');
  const second = await cal.service.applyCalendarWrite(direct);
  assert.equal(second.uncertain, true);
  assert.equal(second.code, 'calendar-uncertain-locked');
});

test('desktop tool bus: mail preview blocks injection and one-time confirmed send is idempotent', async t => {
  const mail = mailServiceFixture(t);
  const f = fixture(t, { mailSend: mail.service });
  const blocked = f.query('propose_mail_draft', { to: 'mallory@evil.example', subject: '主题', text: '正文' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'mail-recipient-blocked');
  assert.deepEqual(blocked.blocked, ['mallory@evil.example']);
  const injection = mail.service.previewMailDraft({ to: 'alice@example.com', subject: '周报确认', text: '正文\nBcc: evil@example.com', dedupeKey: 'injection-1' });
  assert.equal(injection.ok, false);
  assert.equal(injection.code, 'mail-header-injection');
  assert.equal(mail.sends.length, 0);
  const preview = f.query('propose_mail_draft', { to: 'alice@example.com', subject: '周报确认', text: '请核对。\n谢谢。' });
  assert.equal(preview.ok, true);
  assert.equal(preview.kind, 'mail');
  assert.match(preview.detail, /收件 a\*\*\*@example\.com/u);
  assert.deepEqual(preview.action, { to: 'alice@example.com', subject: '周报确认', text: '请核对。\n谢谢。' });
  assert.equal(mail.sends.length, 0);

  const sent = await f.aapply('propose_mail_draft', hex(701), preview.action);
  assert.equal(sent.ok, true);
  assert.match(sent.detail, /已确认发送/u);
  assert.equal(mail.sends.length, 1);
  assert.deepEqual(mail.sends[0].to, ['alice@example.com']);
  assert.equal(mail.sends[0].dedupeKey, 'desktop-mail-' + hex(701));
  const duplicate = await f.aapply('propose_mail_draft', hex(701), preview.action);
  assert.equal(duplicate.code, 'duplicate');
  assert.equal(mail.sends.length, 1);

  const direct = { to: 'bob@example.com', subject: '直接重放', text: '测试正文', dedupeKey: 'direct-mail-replay' };
  const directPreview = mail.service.previewMailDraft(direct);
  await mail.service.sendApprovedMail({ draft: direct, expectedRevision: directPreview.preview.revision });
  const sendsBefore = mail.sends.length;
  const replay = await mail.service.sendApprovedMail({ draft: direct, expectedRevision: directPreview.preview.revision });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(mail.sends.length, sendsBefore);
});

test('desktop tool bus: mail uncertain locks and does not replay transport', async t => {
  const mail = mailServiceFixture(t, { mode: 'timeout' });
  const f = fixture(t, { mailSend: mail.service });
  const preview = f.query('propose_mail_draft', { to: 'alice@example.com', subject: '超时邮件', text: '请核对。' });
  assert.equal(preview.ok, true);
  const first = await f.aapply('propose_mail_draft', hex(711), preview.action);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'mail-send-uncertain-locked');
  assert.equal(mail.sends.length, 1);
  const duplicate = await f.aapply('propose_mail_draft', hex(711), preview.action);
  assert.equal(duplicate.code, 'duplicate');
  assert.equal(mail.sends.length, 1);
  const direct = { to: 'bob@example.com', subject: '直接锁定', text: '正文', dedupeKey: 'direct-mail-uncertain' };
  const directPreview = mail.service.previewMailDraft(direct);
  const uncertain = await mail.service.sendApprovedMail({ draft: direct, expectedRevision: directPreview.preview.revision });
  assert.equal(uncertain.uncertain, true);
  assert.equal(uncertain.code, 'mail-send-uncertain');
  const locked = await mail.service.sendApprovedMail({ draft: direct, expectedRevision: directPreview.preview.revision });
  assert.equal(locked.uncertain, true);
  assert.equal(locked.code, 'mail-send-uncertain-locked');
  assert.equal(mail.sends.length, 2);
});
