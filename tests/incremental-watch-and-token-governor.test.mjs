// 2.0.0 完工验收套件 #2：增量监听（邮件/日历/论文格式与去重）与 tokenGovernor 零空闲 LLM 治理。
// 100% 离线：临时目录 + 内存 SQLite + 可控假时钟 + mock 邮件/日历/论文适配器，绝不联网或发送真实消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterAndDedupMailDigest, parseMailDigestCursor } from '../services/social/life/kernel/mail-digest.js';
import paperAdapter from '../services/social/life/adapters/paper/index.js';
import { createIncrementalWatchers } from '../runtime/control/owner-runtime.js';
import { createTokenGovernor } from '../runtime/kernel/token-governor.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { CuriosityLoop } from '../runtime/persona/cognition/curiosity-loop.js';

const NOW_MS = Date.parse('2026-12-26T09:00:00+08:00');
const MINUTE = 60_000;

test('incremental mail watch: first run builds baseline (zero spam); subsequent new UID pushes and hard-filters OTP', () => {
  const existingUnread = [
    { uid: '10', subject: '存量周报邮件', from: 'lead@example.com', at: NOW_MS - 3 * 3600_000 },
    { uid: '11', subject: '存量会议纪要', from: 'pm@example.com', at: NOW_MS - 2 * 3600_000 },
  ];
  const mod = {
    enabled: true,
    maxPerAccount: 10,
    importantOnly: false,
    keywords: ['紧急', '截止'],
    accounts: [],
  };

  const first = filterAndDedupMailDigest({
    accountsResult: [{ alias: 'work', ok: true, items: existingUnread }],
    cursor: null,
    module: mod,
    nowMs: NOW_MS,
    timeZone: 'Asia/Shanghai',
  });
  assert.ok(first.nextCursor, 'must return cursor for next incremental poll');
  const parsedCursor = parseMailDigestCursor(first.nextCursor);
  assert.ok(parsedCursor && Object.keys(parsedCursor.seen || {}).length >= 2, 'baseline cursor must record existing UIDs');

  const noNew = filterAndDedupMailDigest({
    accountsResult: [{ alias: 'work', ok: true, items: existingUnread }],
    cursor: first.nextCursor,
    module: mod,
    nowMs: NOW_MS + 5 * MINUTE,
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(noNew.count, 0, 'no new mail must produce 0 pushed items');
  assert.equal(noNew.text, '', 'no new mail must produce empty text');

  const withNew = filterAndDedupMailDigest({
    accountsResult: [{
      alias: 'work',
      ok: true,
      items: [
        ...existingUnread,
        { uid: '12', subject: '紧急：请确认下午评审', from: 'boss@example.com', at: NOW_MS + 6 * MINUTE },
        { uid: '13', subject: '您的登录验证码是 482910，5分钟内有效', from: 'noreply@example.com', at: NOW_MS + 6 * MINUTE },
      ],
    }],
    cursor: noNew.nextCursor,
    module: mod,
    nowMs: NOW_MS + 6 * MINUTE,
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(withNew.count, 1, 'must push only new non-OTP UID 12');
  assert.equal(withNew.filteredSensitive, 1, 'must record 1 filtered OTP mail');
  assert.match(withNew.text, /下午评审/);
  assert.doesNotMatch(withNew.text, /482910|登录验证码/, 'OTP content must be hard-filtered');
});

test('incremental mail & calendar watchers: baseline no-spam, single proximity reminder, no stale replay, change alerts', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-watch-qa-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let time = NOW_MS;
  const sent = [];
  let mailRows = [
    { uid: 10, subject: '存量未读邮件', from: 'a@example.com', at: time - 2 * 3600_000 },
  ];
  let calEvents = [
    { uid: 'ev-past', title: '已过去会议', startsAt: time - 30 * MINUTE, endsAt: time - 5 * MINUTE, status: 'open' },
    { uid: 'ev-soon', title: '即将开始站会', startsAt: time + 10 * MINUTE, endsAt: time + 40 * MINUTE, status: 'open' },
    { uid: 'ev-later', title: '晚间评审', startsAt: time + 180 * MINUTE, endsAt: time + 240 * MINUTE, status: 'open' },
  ];

  const cfg = {
    simulation: {
      lifeButler: {
        enabled: true,
        modules: {
          mailDigest: { enabled: true, watchEnabled: true, watchIntervalMinutes: 5, freshnessHours: 24, maxAlertItems: 5 },
          calendarMorning: { enabled: true, eventReminderEnabled: true, changeAlertEnabled: true, reminderLeadMinutes: 15 },
        },
      },
    },
  };
  const gov = createTokenGovernor({ now: () => time });
  const watchers = createIncrementalWatchers({
    getCfg: () => cfg,
    getStateDir: () => tmpDir,
    getTokenGovernor: () => gov,
    readMailImapAccounts: () => [{ alias: 'qq' }],
    fetchImapUnread: async () => ({ ok: true, items: mailRows }),
    fetchCalendarEvents: async () => calEvents,
    sendOwnerPrivate: async text => { sent.push(text); return { ok: true }; },
    now: () => time,
  });

  // 1) 邮件首次运行仅建立 maxUid 基线，不刷屏推送存量邮件
  const m1 = await watchers.refreshMail({ force: true, notify: true });
  assert.equal(m1.ok, true);
  assert.equal(sent.length, 0, 'mail baseline must not spam existing unread messages');

  // 2) 邮件新增 UID（含 OTP 验证码）只推正常邮件
  mailRows = [
    ...mailRows,
    { uid: 11, subject: '登录验证码 991122', from: 'noreply@example.com', at: time + MINUTE },
    { uid: 12, subject: '评审通知：下午三点', from: 'pm@example.com', at: time + MINUTE },
  ];
  await watchers.refreshMail({ force: true, notify: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /评审通知/);
  assert.doesNotMatch(sent[0], /991122/);

  // 3) 日历首次运行：不刷屏变更，已过去事件绝不补发，临近事件提醒 1 次（通过 tick 触发 scanEventReminders）
  sent.length = 0;
  await watchers.refreshCalendar({ force: true, notify: true });
  await watchers.tick();
  assert.equal(sent.some(txt => txt.includes('已过去会议')), false, 'past events must NEVER emit stale reminder');
  const soonCount1 = sent.filter(txt => txt.includes('即将开始站会')).length;
  assert.equal(soonCount1, 1, 'upcoming event within lead window must emit 1 proximity reminder');

  // 4) 再次运行无重复提醒
  time += MINUTE;
  await watchers.refreshCalendar({ force: true, notify: true });
  await watchers.tick();
  assert.equal(sent.filter(txt => txt.includes('即将开始站会')).length, 1, 'proximity reminder must fire only once');

  // 5) 新增与改期日程触发变更提醒
  calEvents = [
    calEvents[0],
    calEvents[1],
    { ...calEvents[2], startsAt: time + 210 * MINUTE, endsAt: time + 270 * MINUTE },
    { uid: 'ev-new', title: '临时加开同步会', startsAt: time + 120 * MINUTE, endsAt: time + 150 * MINUTE, status: 'open' },
  ];
  time += MINUTE;
  const c3 = await watchers.refreshCalendar({ force: true, notify: true });
  assert.equal(c3.ok, true);
  assert.ok(sent.some(txt => txt.includes('临时加开同步会') || txt.includes('晚间评审')), 'added/rescheduled events must trigger change alerts');
});

test('paper push: seenPaperKeys cursor prevents duplicate summarizer calls and pushes', async () => {
  const fixturePath = new URL('../services/social/life/adapters/paper/fixtures/openalex.json', import.meta.url);
  const openalexJson = fs.readFileSync(fixturePath, 'utf8');
  const paperNow = Date.parse('2026-11-01T09:00:00+08:00');
  let summarizerCalls = 0;

  const first = await paperAdapter.sync({
    config: { topics: ['agent'], count: 5, windowDays: 14, source: 'openalex' },
    http: { fetch: async () => ({ body: openalexJson }) },
    now: () => paperNow,
    limit: 5,
    summarizer: async () => {
      summarizerCalls += 1;
      return '测试用一句话总结';
    },
  });
  assert.ok(first.items.length >= 1, 'OpenAlex fixture must yield at least one paper');
  assert.ok(summarizerCalls >= 1, 'first run must summarize unseen papers');
  assert.ok(first.cursor?.seenPaperKeys, 'cursor must record seenPaperKeys');

  const firstCalls = summarizerCalls;
  const second = await paperAdapter.sync({
    config: { topics: ['agent'], count: 5, windowDays: 14, source: 'openalex' },
    cursor: first.cursor,
    http: { fetch: async () => ({ body: openalexJson }) },
    now: () => paperNow + 3600_000,
    limit: 5,
    summarizer: async () => {
      summarizerCalls += 1;
      return '不应重复调用';
    },
  });
  assert.equal(summarizerCalls, firstCalls, 'seenPaperKeys/cursor must prevent duplicate summarizer calls (0 extra calls)');
  assert.equal(second.items.length, 0, 'seen papers must not be pushed again');
  assert.ok(second.meta.skippedSeen >= first.items.length);
});

test('tokenGovernor: skips idle reflection LLM calls and tracks skippedIdleLlmCalls / deterministicCommands / estimatedTokensSaved', () => {
  const gov = createTokenGovernor({
    now: () => NOW_MS,
    config: { enabled: true, skipIdleReflection: true, idleCooldownMinutes: 30 },
  });
  const idleDecision = gov.shouldSkipIdleReflection({
    lastIncomingAt: NOW_MS - 3 * 3600_000,
    lastReflectionAt: NOW_MS - 5 * MINUTE,
    hasNewEvents: false,
  });
  assert.equal(idleDecision?.skip, true, 'idle state with zero new messages/events must skip reflection LLM call');
  gov.recordSkippedIdle('idle-reflection', 1800);
  gov.recordDeterministic('universal-control', 1200);

  const snap = gov.snapshot();
  assert.equal(snap.skippedIdleLlmCalls, 1);
  assert.equal(snap.deterministicCommands, 1);
  assert.equal(snap.estimatedTokensSaved, 3000);
});

test('B-05 baseline isolation: first run with historical urgent/error/deadline mails and conflicts emits 0 pushes and 0 curiosity enqueues', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-b05-qa-'));
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let time = NOW_MS;
  const sent = [];
  const loop = new CuriosityLoop({
    db,
    now: () => time,
    ownerKey: 'private:123',
    config: { enabled: true, maxAsksPerDay: 5, minGapMinutes: 0, followUpHours: 2, maxFollowUps: 3, respectQuietHours: false },
  });

  let mailRows = [
    { uid: 101, subject: 'Build error in prod pipeline', from: 'ci@example.com', at: time - 4 * 3600_000 },
    { uid: 102, subject: 'Urgent deadline: 请待确认报销单', from: 'finance@example.com', at: time - 2 * 3600_000 },
  ];
  const calEvents = [
    { uid: 'c1', title: '重叠会议A', startsAt: time + 3 * 3600_000, endsAt: time + 4 * 3600_000, status: 'open' },
    { uid: 'c2', title: '重叠会议B', startsAt: time + 3.5 * 3600_000, endsAt: time + 4.5 * 3600_000, status: 'open' },
  ];
  const cfg = {
    simulation: {
      lifeButler: {
        enabled: true,
        modules: {
          mailDigest: { enabled: true, watchEnabled: true, watchIntervalMinutes: 5, freshnessHours: 24, maxAlertItems: 5 },
          calendarMorning: { enabled: true, eventReminderEnabled: true, changeAlertEnabled: true, reminderLeadMinutes: 15 },
        },
      },
    },
  };
  const watchers = createIncrementalWatchers({
    getCfg: () => cfg,
    getStateDir: () => tmpDir,
    getCuriosityLoop: () => loop,
    readMailImapAccounts: () => [{ alias: 'work' }],
    fetchImapUnread: async () => ({ ok: true, items: mailRows }),
    fetchCalendarEvents: async () => calEvents,
    sendOwnerPrivate: async text => { sent.push(text); return { ok: true }; },
    now: () => time,
  });

  // 首轮建立基线 + 同轮运行 curiosityLoop.tick()：必须 0 外发、0 追问入队
  await watchers.refreshMail({ force: true, notify: true });
  await watchers.refreshCalendar({ force: true, notify: true });
  const tick1 = await loop.tick({ nowMs: time, isQuietHours: false, sendPrivate: async text => { sent.push(text); return { ok: true }; } });
  assert.equal(sent.length, 0, 'first baseline run must emit 0 outbound QQ messages');
  assert.equal(tick1.asked, false, 'first baseline run must not ask any historical item');
  assert.equal(loop.list().length, 0, 'first baseline run must enqueue 0 curiosity items');

  // 第二轮新增一封含 deadline/待确认 的新 UID 邮件：必须触发提醒推送与追问入队
  time += 6 * MINUTE;
  mailRows = [
    ...mailRows,
    { uid: 103, subject: 'Urgent deadline: 新邮件待确认', from: 'boss@example.com', at: time - MINUTE },
  ];
  await watchers.refreshMail({ force: true, notify: true });
  assert.equal(sent.length, 1, 'round 2 new UID mail must push 1 alert');
  assert.match(sent[0], /新邮件待确认/);
  assert.ok(db.all('SELECT id FROM cognition_curiosity_queue').length >= 1, 'round 2 new UID anomaly mail must enqueue curiosity');
});
