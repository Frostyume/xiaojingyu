// 调度：复用桥接的 jobs 表（dedupe_key / run_after / attempts / locked_until）。
//
// 特性：
//   · 抖动：每次排程在 cron 时间点 ±jitterSec 内随机；
//   · 静默时段：同步照常，通知顺延到静默结束（不消耗重试次数）；
//   · 补跑：进程重启后每个适配器当天最多补一次；
//   · 并发：单适配器并发 1，全局默认 3；
//   · 超时：单次同步硬超时，记为失败并按健康策略退避；
//   · 模块（论文推送 / GitHub 监控）：按用户频率排程，同步后单独推送；
//     首次 GitHub 只建基线不刷历史；项目论文仅在当日例行同步后尝试，静默或超限跳过。
// 内核不直接操作 jobs 表：只通过 port.scheduler 入队/注册。

import { randomUUID } from 'node:crypto';
import { appendWindow, hasWindowSource, NOTICE_TYPE, verifyWindow } from '../ports/notice-window.js';
import { isQuietNow, quietEndAt } from '../../../persona/quiet-hours.js';
import {
  nextCronAt, nextDailyAt, nextModuleRun, jitterMs, dayKey, startOfDay
} from './time.js';
import { LifeAuthError, LifeQuotaError } from './fetch-guard.js';
import { buildBrief, buildPromptSection } from './brief.js';
import {
  LIFE_MODULE_IDS, LIFE_MODULE_ADAPTERS, moduleEnabled, moduleIdForAdapter
} from '../config.js';
import { buildCalendarMorning, buildRssDigest, buildWeeklyReview } from './modules.js';
import { filterAndDedupMailDigest } from './mail-digest.js';

const SYNC_TYPE = 'life.sync';
const BRIEF_TYPE = 'life.brief';
const PUSH_TYPE = 'life.push';
const MODULE_IDS = new Set(LIFE_MODULE_IDS);
const ADAPTER_OF_MODULE = LIFE_MODULE_ADAPTERS;
// 首次开启时立即抓取一次（低优先级摘要仍按配置合并）：论文/GitHub 给首轮状态，日历晨报给「今天没有日程」这类明确状态；
// RSS 摘要首次只建基线，不推历史；每周回顾等到下一个固定时间。
const INITIAL_PUSH_MODULES = new Set(['paper', 'github', 'calendarMorning']);
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MAX_PUSH_CHARS = 3600;
const MAX_PUSH_ATTEMPTS = 3;
// Collect low-priority summaries only. Calendar, mail digest, weekly review and timed digests keep their deadlines.
const WINDOW_MODULES = new Set(['paper', 'github', 'githubDiscover', 'rssDigest']);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    // This deadline must keep an awaited sync alive even when no other handles remain.
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isAuthError(error) {
  return error instanceof LifeAuthError || Number(error?.status) === 401;
}

function clipMessage(text) {
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= MAX_PUSH_CHARS) return chars.join('');
  return `${chars.slice(0, MAX_PUSH_CHARS - 1).join('')}…`;
}

function formatNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? String(Math.round(n)) : '—';
}

function deltaText(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return '';
  return `（${n > 0 ? '+' : ''}${Math.round(n)}）`;
}

function formatPaperVenueTag(payload = {}) {
  const venue = String(payload.venue || '').trim();
  const dateStr = String(payload.publicationDate || '').trim();
  const ym = /^(\d{4})-(\d{2})/.exec(dateStr);
  if (!venue || /^arxiv$/i.test(venue)) {
    if (ym) return `Arxiv ${ym[1]}.${ym[2]}`;
    return payload.year ? `Arxiv ${payload.year}` : 'Arxiv';
  }
  return payload.year && !venue.includes(String(payload.year)) ? `${venue} ${payload.year}` : venue;
}

function paperMessage(items, module) {
  const count = Math.max(1, Math.min(20, Number(module.count) || 5));
  const list = items.slice(0, count);
  const topics = Array.isArray(module.topics) && module.topics.length ? module.topics.join('、') : '默认主题';
  const windowDays = Math.max(1, Number(module.windowDays) || 7);
  const lines = [`论文推送 · 近 ${windowDays} 天 · ${topics}`];
  list.forEach((item, index) => {
    const payload = item.payload || {};
    const url = String(payload.url || payload.htmlUrl || '');
    const title = String(item.title || '');
    const venueTag = formatPaperVenueTag(payload);
    const authors = Array.isArray(payload.authors) ? payload.authors.filter(Boolean) : [];
    const affiliation = Array.isArray(payload.institutions) && payload.institutions.length
      ? payload.institutions[0]
      : '';
    const lastAuthor = authors.length ? authors[authors.length - 1] : '';
    const credit = affiliation
      ? [affiliation, lastAuthor && lastAuthor !== affiliation ? `· ${lastAuthor}` : ''].filter(Boolean).join(' ')
      : (authors[0]
        ? `首作 ${authors[0]}${lastAuthor && lastAuthor !== authors[0] ? ` · 末作 ${lastAuthor}` : ''}`
        : '—');
    lines.push(`${index + 1}. ${title}【${venueTag}】${credit}`);
    const tldr = payload.tldrSource === 'title-only'
      ? '仅标题'
      : (item.summary || '仅标题');
    lines.push(`TL;DR：${tldr}`);
    if (url) lines.push(url);
  });
  if (items.length > list.length) lines.push(`其余 ${items.length - list.length} 篇可在生活库查看`);
  return clipMessage(lines.join('\n'));
}

function repoChangeCount(repo, metrics = {}) {
  let n = 0;
  n += Array.isArray(repo.issues) ? repo.issues.length : 0;
  n += Array.isArray(repo.pulls) ? repo.pulls.length : 0;
  n += Array.isArray(repo.releases) ? repo.releases.length : 0;
  if (metrics.stars !== false) n += Math.abs(Number(repo.starDelta) || 0);
  if (metrics.forks !== false) n += Math.abs(Number(repo.forkDelta) || 0);
  return n;
}

function githubMessage(meta, module, items) {
  const metrics = module.metrics || {};
  const repos = Array.isArray(meta?.repos) ? meta.repos : [];
  const lines = ['GitHub 监控'];
  if (repos.length) {
    for (const repo of repos.slice(0, 10)) {
      if (repo.error) {
        lines.push((repo.repo || '未知仓库') + ' · 本轮未能核对');
        continue;
      }
      const bits = [];
      if (metrics.stars !== false) bits.push(`★ ${formatNum(repo.stars)}${deltaText(repo.starDelta)}`);
      if (metrics.forks !== false) bits.push(`Fork ${formatNum(repo.forks)}${deltaText(repo.forkDelta)}`);
      if (metrics.issues !== false) bits.push('Issue ' + (repo.openIssues == null ? '待核对' : formatNum(repo.openIssues)));
      if (metrics.pulls !== false) bits.push('PR ' + (repo.openPulls == null ? '待核对' :
        (repo.pullsLimited ? '≥' : '') + formatNum(repo.openPulls)));
      lines.push(`${repo.repo || '未知仓库'}${bits.length ? ` · ${bits.join(' · ')}` : ''}`);
      for (const item of (repo.issues || []).slice(0, 5)) {
        lines.push(`  · Issue #${item.number ?? '—'} ${item.title || ''}（@${item.author || '—'}，${item.state || 'open'}）${item.url ? ` ${item.url}` : ''}`);
      }
      for (const item of (repo.pulls || []).slice(0, 5)) {
        lines.push(`  · PR #${item.number ?? '—'} ${item.title || ''}（@${item.author || '—'}，${item.state || 'open'}）${item.url ? ` ${item.url}` : ''}`);
      }
      for (const item of (repo.releases || []).slice(0, 3)) {
        const label = item.tag || item.name || '新版本';
        const when = Number.isFinite(Number(item.publishedAt)) ? new Date(Number(item.publishedAt)).toISOString().slice(0, 10) : '';
        lines.push(`  · 新版本 ${label}${item.name && item.name !== item.tag ? ` ${item.name}` : ''}${when ? `（${when}）` : ''}${item.url ? ` ${item.url}` : ''}`);
      }
    }
  } else if (items.length) {
    for (const item of items.slice(0, 20)) {
      const payload = item.payload || {};
      lines.push(`· ${payload.repo ? `${payload.repo} ` : ''}${payload.number ? `#${payload.number} ` : ''}${item.title}`);
    }
  } else {
    lines.push('本轮无新变化');
  }
  return clipMessage(lines.join('\n'));
}

export function githubDiscoverMessage(items = [], module = {}) {
  const maxCount = Math.max(1, Math.min(10, Number(module?.count) || 4));
  const list = (Array.isArray(items) ? items : []).slice(0, maxCount);
  const lines = [`GitHub 兴趣发现 · 本期推荐 ${list.length} 个项目`];
  list.forEach((item, index) => {
    const meta = (item?.payload && typeof item.payload === 'object')
      ? item.payload
      : (item?.meta && typeof item.meta === 'object' ? item.meta : {});
    const repo = String(meta.repo || item?.title || '').trim();
    const bits = [];
    if (Number.isFinite(Number(meta.stars))) bits.push(`★ ${formatNum(meta.stars)}`);
    if (meta.language) bits.push(String(meta.language));
    lines.push(`${index + 1}. ${repo}${bits.length ? ` · ${bits.join(' · ')}` : ''}`);
    if (item?.summary) lines.push(`   ${String(item.summary).trim()}`);
    const url = String(meta.url || meta.htmlUrl || '').trim();
    if (url) lines.push(`   ${url}`);
  });
  return clipMessage(lines.join('\n'));
}

export function createScheduler({
  port,
  config,
  clock,
  logger = () => {},
  audit = null,
  health,
  pipeline,
  adapters,
  random = Math.random,
  onBrief = null,
  reminders = null
}) {
  const now = () => Number(clock.now());
  const tz = config?.digest?.timezone || 'Asia/Shanghai';
  const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const inFlight = new Set();
  const notifyLog = [];
  let notifying = 0;
  let globalInFlight = 0;
  let running = false;
  let generation = 0;
  const rate = new Map(); // adapterId -> {minute:[], day:[]}

  function enqueue(input) {
    return port.scheduler.enqueue(input);
  }

  function moduleSchedule(moduleId) {
    return config?.modules?.[moduleId] && typeof config.modules[moduleId] === 'object'
      ? config.modules[moduleId]
      : {};
  }

  function moduleAdapterId(moduleId) {
    return ADAPTER_OF_MODULE[moduleId] ?? null;
  }

  /** 适配器当前由哪个已启用模块接管；没有则返回 null（独立同步）。 */
  function activeModuleForAdapter(adapterId) {
    const moduleId = moduleIdForAdapter(adapterId);
    return moduleId && moduleEnabled(config, moduleId) ? moduleId : null;
  }

  function moduleReady(moduleId) {
    if (!moduleEnabled(config, moduleId)) return false;
    const adapterId = moduleAdapterId(moduleId);
    if (!adapterId) return true;
    return Boolean(byId.get(adapterId)?.enabled);
  }

  /** 模块的健康/游标行：有适配器的落在适配器 id 上，周报落在模块 id 上。 */
  function healthIdFor(moduleId) {
    return moduleAdapterId(moduleId) ?? moduleId;
  }

  function nextModuleAt(moduleId, fromMs = now()) {
    const from = Math.max(now(), Number(fromMs) || now());
    const schedule = moduleSchedule(moduleId);
    if (moduleId === 'weeklyReview') {
      return nextModuleRun({ frequency: 'weekly', time: schedule.time || '20:00', weekday: schedule.weekday }, from, tz);
    }
    if (moduleId === 'calendarMorning') {
      return nextModuleRun({
        frequency: 'daily',
        time: schedule.time || '07:30',
        weekdaysOnly: schedule.weekdaysOnly === true
      }, from, tz);
    }
    const snapshot = health.snapshot(healthIdFor(moduleId));
    const anchor = schedule.frequency === 'interval' && Number(snapshot.lastSuccess)
      ? Number(snapshot.lastSuccess)
      : from;
    return nextModuleRun(schedule, from, tz, anchor);
  }

  function nextAtFor(id, fromMs = now()) {
    if (MODULE_IDS.has(id)) {
      if (!moduleReady(id)) return null;
      return nextModuleAt(id, fromMs);
    }
    const moduleId = activeModuleForAdapter(id);
    if (moduleId) return nextModuleAt(moduleId, fromMs);
    const adapter = byId.get(id);
    if (!adapter || !adapter.enabled) return null;
    const from = Math.max(now(), Number(fromMs) || now());
    return nextCronAt(adapter.manifest.schedule.sync, from, tz);
  }

  function scheduleModule(moduleId, fromMs = now()) {
    if (!moduleReady(moduleId)) return null;
    const next = nextModuleAt(moduleId, fromMs);
    if (!next) return null;
    const adapterId = moduleAdapterId(moduleId);
    return enqueue({
      type: PUSH_TYPE,
      payload: {
        module: moduleId,
        ...(adapterId ? { adapter: adapterId } : {}),
        reason: 'schedule',
        slot: dayKey(next, tz)
      },
      dedupeKey: `life:push:${moduleId}:${next}`,
      runAfter: Math.max(now() + 1000, next),
      maxAttempts: 1
    });
  }

  function scheduleNext(adapterId, fromMs = now()) {
    const adapter = byId.get(adapterId);
    if (!adapter || !adapter.enabled) return null;
    const moduleId = activeModuleForAdapter(adapterId);
    if (moduleId) return scheduleModule(moduleId, fromMs);
    const next = nextAtFor(adapterId, fromMs);
    if (!next) return null;
    const jitter = jitterMs(adapter.manifest.schedule.jitterSec, random);
    const at = Math.max(now() + 1000, next + jitter);
    const slot = dayKey(next, tz);
    return enqueue({
      type: SYNC_TYPE,
      payload: { adapter: adapterId, reason: 'schedule', slot },
      dedupeKey: `life:sync:${adapterId}:${next}`,
      runAfter: at,
      maxAttempts: 1
    });
  }

  function scheduleRetry(adapterId, delayMs, reason) {
    const adapter = byId.get(adapterId);
    if (!adapter || !adapter.enabled) return null;
    const moduleId = activeModuleForAdapter(adapterId);
    const at = Math.max(now() + 1000, now() + Math.max(1000, Number(delayMs) || 60000));
    return enqueue({
      type: moduleId ? PUSH_TYPE : SYNC_TYPE,
      payload: moduleId
        ? { module: moduleId, adapter: adapterId, reason }
        : { adapter: adapterId, reason },
      dedupeKey: `${moduleId ? 'life:push' : 'life:sync'}:${moduleId || adapterId}:retry:${at}`,
      runAfter: at,
      maxAttempts: 1
    });
  }

  const DAILY_SNAPSHOT_MODULES = new Set(['calendarMorning', 'weeklyReview']);
  const deliveredDaySlotMem = new Map();
  const pendingDeferKeys = new Map();

  function readDeliveredDaySlot(moduleId) {
    if (deliveredDaySlotMem.has(moduleId)) return deliveredDaySlotMem.get(moduleId);
    try {
      const row = port.db?.get?.('SELECT value FROM meta WHERE key = ?', `life:delivered-slot:${moduleId}`);
      if (row?.value) {
        deliveredDaySlotMem.set(moduleId, String(row.value));
        return String(row.value);
      }
    } catch { /* ignore */ }
    return '';
  }

  function writeDeliveredDaySlot(moduleId, slot) {
    deliveredDaySlotMem.set(moduleId, slot);
    try {
      port.db?.run?.(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        `life:delivered-slot:${moduleId}`,
        slot
      );
    } catch { /* ignore */ }
  }

  function schedulePushDelivery(moduleId, text, { count = 0, noticeId, recipient, attempts = 0, at = null, paperIssuedAt, issuedAt } = {}) {
    const runAfter = Math.max(now() + 1000, Number(at) || now() + 1000);
    // 每日快照型模块（如日历晨报/周报）：同日新快照顺延覆盖旧顺延，杜绝静默期结束后连发多条。
    if (DAILY_SNAPSHOT_MODULES.has(moduleId)) {
      const slotKey = dayKey(runAfter, tz);
      const dedupeKey = `life:push:deliver:${moduleId}:slot:${slotKey}`;
      const prevKey = pendingDeferKeys.get(moduleId);
      if (prevKey) {
        try { port.scheduler?.cancel?.(prevKey); } catch { /* ignore */ }
      }
      try { port.scheduler?.cancel?.(dedupeKey); } catch { /* ignore */ }
      pendingDeferKeys.set(moduleId, dedupeKey);
      return enqueue({
        type: PUSH_TYPE,
        payload: { module: moduleId, text, count, noticeId, recipient, attempts, issuedAt, slotKey, ...(paperIssuedAt ? { paperIssuedAt } : {}) },
        dedupeKey,
        runAfter,
        maxAttempts: 1
      });
    }
    return enqueue({
      type: PUSH_TYPE,
      payload: { module: moduleId, text, count, noticeId, recipient, attempts, issuedAt, ...(paperIssuedAt ? { paperIssuedAt } : {}) },
      dedupeKey: `life:push:deliver:${moduleId}:${noticeId}:${runAfter}`,
      runAfter,
      maxAttempts: 1
    });
  }

  function scheduleBrief(kind, fromMs = now(), { deferred = false, noticeId, attempts = 0, issuedAt } = {}) {
    if (!config.digest?.enabled) return null;
    const time = kind === 'evening' ? config.digest.evening : config.digest.morning;
    const at = deferred
      ? Math.max(now() + 1000, Number(fromMs) || now())
      : nextDailyAt(time, Math.max(now(), fromMs), tz);
    return enqueue({
      type: BRIEF_TYPE,
      payload: { kind, slot: dayKey(at, tz), deferred, ...(deferred ? { noticeId, attempts, issuedAt } : {}) },
      dedupeKey: deferred
        ? `life:brief:defer:${kind}:${noticeId}:${at}`
        : `life:brief:${kind}:${dayKey(at, tz)}`,
      runAfter: at,
      maxAttempts: 1
    });
  }

  function rateLimited(adapterId) {
    const adapter = byId.get(adapterId);
    if (!adapter) return true;
    const at = now();
    const bucket = rate.get(adapterId) ?? { minute: [], day: [] };
    bucket.minute = bucket.minute.filter((t) => at - t < 60000);
    bucket.day = bucket.day.filter((t) => at - t < 24 * HOUR);
    const limited = bucket.minute.length >= adapter.manifest.rateLimit.perMinute
      || bucket.day.length >= adapter.manifest.rateLimit.perDay;
    rate.set(adapterId, bucket);
    return limited;
  }

  function markUsed(adapterId) {
    const at = now();
    const bucket = rate.get(adapterId) ?? { minute: [], day: [] };
    bucket.minute.push(at);
    bucket.day.push(at);
    rate.set(adapterId, bucket);
  }

  function canNotify() {
    const cap = Math.max(0, Number(config.notify?.maxPerHour) || 0);
    if (!cap) return true;
    const at = now();
    while (notifyLog.length && at - notifyLog[0] >= HOUR) notifyLog.shift();
    return notifyLog.length + notifying < cap;
  }

  function noteNotify() {
    notifyLog.push(now());
    if (notifyLog.length > 240) notifyLog.splice(0, notifyLog.length - 240);
  }

  // Reserve before the first await. An accepted outbox entry may still
  // reach QQ, but does not count as a delivery receipt for the operator.
  async function notifyOnce(send, project = false) {
    notifying++;
    let deliveryState = 'uncertain';
    try {
      const result = await send();
      if (result?.ok === false && result.state === 'deferred' && Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0) {
        return { delivered: false, deliveryState: 'deferred', retryAfterMs: result.retryAfterMs };
      }
      if (result?.ok === true && ((!project && result.state == null) || result.state === 'sent')) deliveryState = 'sent';
      else if (project && result?.ok === false && result.state === 'empty') deliveryState = 'empty';
      else if (result?.ok === false && ['pending', 'blocked', 'failed', 'not-sent'].includes(result.state)) {
        deliveryState = result.state;
      }
    } catch {
      // Losing a response does not prove that the message never left.
      logger('warn', '生活通知回执不可用，暂停自动重发，请核对发件箱');
    } finally {
      notifying--;
    }
    if (['sent', 'pending', 'uncertain'].includes(deliveryState)) noteNotify();
    return { delivered: deliveryState === 'sent', deliveryState };
  }

  function reminderList() {
    try {
      if (typeof reminders === 'function') return reminders() || [];
      if (Array.isArray(reminders)) return reminders;
      if (typeof reminders?.list === 'function') return reminders.list() || [];
    } catch (error) {
      logger('warn', `读取提醒失败：${error?.message ?? error}`);
    }
    return [];
  }

  // Keep GitHub and paper evidence private to this attempt. Only the winner of
  // withTimeout can publish it, after the scheduler accepts the sync.
  function syncRequest(adapter, reason, epoch) {
    const options = { reason };
    let staged;
    if (adapter.id === 'github') options.stageGithub = publish => { staged = publish; };
    if (adapter.id === 'calendar-ics') options.stageCalendar = publish => { staged = publish; };
    if (adapter.id === 'paper') options.stagePaper = publish => { staged = publish; };
    return {
      options,
      publish() {
        if (staged && generation === epoch && adapter.enabled) return staged();
      }
    };
  }

  async function syncOnce(adapterId, reason) {
    const epoch = generation;
    const adapter = byId.get(adapterId);
    if (!adapter || !adapter.enabled) return { skipped: 'disabled' };
    if (inFlight.has(adapterId)) return { skipped: 'adapter-busy', retryAfterMs: 5000 };
    if (globalInFlight >= Math.max(1, config.concurrency?.global ?? 3)) return { skipped: 'global-busy', retryAfterMs: 5000 };
    const gate = health.canRun(adapterId, adapter.manifest);
    if (!gate.allowed) {
      if (gate.reason === 'auth') return { skipped: 'auth' };
      if (gate.retryAfterMs) scheduleRetry(adapterId, gate.retryAfterMs, `health:${gate.reason}`);
      return { skipped: gate.reason };
    }
    if (rateLimited(adapterId)) {
      scheduleRetry(adapterId, 60000, 'rate-limit');
      return { skipped: 'rate-limit' };
    }

    inFlight.add(adapterId);
    globalInFlight += 1;
    markUsed(adapterId);
    try {
      const request = syncRequest(adapter, reason, epoch);
      const summary = await withTimeout(
        pipeline.syncAdapter(adapter, request.options),
        adapter.manifest.schedule.timeoutMs,
        `同步 ${adapterId}`
      );
      if (generation !== epoch || !adapter.enabled) return { skipped: 'stopped' };
      health.recordSuccess(adapterId, { latencyMs: summary.latencyMs, items: summary.inserted + summary.updated, cursor: summary.cursor });
      scheduleNext(adapterId, now());
      request.publish();
      return summary;
    } catch (error) {
      if (generation !== epoch || !adapter.enabled) return { skipped: 'stopped' };
      const auth = isAuthError(error);
      const quota = error instanceof LifeQuotaError;
      const result = health.recordFailure(adapterId, error, { auth, manifest: adapter.manifest });
      if (!auth) scheduleNext(adapterId, now() + (quota ? 6 * HOUR : 0));
      return { error: String(error?.message ?? error), ...result };
    } finally {
      inFlight.delete(adapterId);
      globalInFlight = Math.max(0, globalInFlight - 1);
    }
  }

  function buildPush(moduleId, summary) {
    const module = moduleSchedule(moduleId);
    const meta = summary?.meta && typeof summary.meta === 'object' ? summary.meta : {};
    if (meta.baseline && moduleId !== 'github') return { baseline: true, count: 0, text: '' };
    if (moduleId === 'github') {
      if (meta.baseline) return { baseline: true, count: 0, text: '' };
      const repos = Array.isArray(meta.repos) ? meta.repos : [];
      const items = Array.isArray(summary?.items) ? summary.items : [];
      if (!repos.length && !items.length) return { noChange: true, forceSkip: true, count: 0, text: '' };
      const changes = repos.reduce((sum, repo) => sum + repoChangeCount(repo, module.metrics), 0);
      if (!changes && module.notifyNoChanges !== true) return { noChange: true, count: 0, text: '' };
      return { count: changes, text: githubMessage(meta, module, items), data: meta };
    }
    if (moduleId === 'githubDiscover') {
      const items = Array.isArray(summary?.items) ? summary.items : [];
      if (meta.unconfigured || !items.length) return { noChange: true, forceSkip: true, count: 0, text: '' };
      return { count: items.length, text: githubDiscoverMessage(items, module), data: null };
    }
    if (moduleId === 'paper') {
      const items = Array.isArray(summary?.items) ? summary.items : [];
      if (!items.length) return { noChange: true, count: 0, text: '' };
      return { count: items.length, text: paperMessage(items, module), data: null };
    }
    if (moduleId === 'calendarMorning') {
      const allCalItems = Array.isArray(summary?.allItems)
        ? summary.allItems
        : (Array.isArray(summary?.items) ? summary.items : []);
      const built = buildCalendarMorning({
        items: allCalItems,
        module,
        nowMs: now(),
        timeZone: tz
      });
      return { count: built.count, text: built.text, data: null };
    }
    if (moduleId === 'rssDigest') {
      const items = Array.isArray(summary?.items) ? summary.items : [];
      if (!items.length) return { noChange: true, count: 0, text: '' };
      const built = buildRssDigest({ items, module, meta, nowMs: now(), timeZone: tz });
      return { count: built.count, text: built.text, data: null };
    }
    return { noChange: true, count: 0, text: '' };
  }

  function paperRoute() {
    if (port.paperRoute === undefined && port.projectPapers === undefined) return { mode: 'standard', since: 0 };
    try {
      const { mode, grant, since = 0 } = port.paperRoute();
      if (Number.isSafeInteger(since) && since >= 0 && since <= now()) {
        if (mode === 'standard') return { mode, since };
        if (mode === 'project' && since > 0 && typeof grant === 'string' && /^[a-f0-9]{32}$/.test(grant)
            && typeof port.projectPapers === 'function') return { mode, grant, since };
      }
    } catch { /* A missing or unreadable choice cannot authorize either channel. */ }
    return { mode: 'blocked' };
  }

  function standardPaperBody(payload) {
    const route = paperRoute();
    const origin = payload.opened ?? payload.paperIssuedAt;
    return route.mode === 'standard' && (!route.since ||
      (Number.isSafeInteger(origin) && origin > route.since && origin <= now()));
  }

  // Only the queue's daily occurrence qualifies. A manual sync, catch-up,
  // deferred body or retry can still refresh the sample for owner queries.
  let lastProject = null;
  function projectOccurrence(job, route) {
    if (route.mode !== 'project' || job?.type !== PUSH_TYPE || typeof job.dedupeKey !== 'string') return null;
    const schedule = moduleSchedule('paper');
    const { module, adapter, reason, slot, ...extra } = job.payload ?? {};
    if (module !== 'paper' || adapter !== 'paper' || reason !== 'schedule' || Object.keys(extra).length ||
        schedule.frequency !== 'daily' || !schedule.keywords?.length ||
        (job.attempts !== undefined && job.attempts !== 1)) return null;
    const scheduledAt = Number(/^life:push:paper:([1-9]\d*)$/.exec(job.dedupeKey)?.[1]);
    const at = now();
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt <= route.since || scheduledAt > at ||
        (job.runAfter !== undefined && (!Number.isSafeInteger(job.runAfter) ||
          job.runAfter < scheduledAt || job.runAfter >= scheduledAt + 1000 || job.runAfter > at)) ||
        slot !== dayKey(at, tz) || slot !== dayKey(scheduledAt, tz) || (lastProject && slot <= lastProject.slot) ||
        scheduledAt !== nextDailyAt(schedule.time, scheduledAt - 1, tz)) return null;
    lastProject = { slot, noticeId: job.dedupeKey };
    return { scheduledAt, ...lastProject, grant: route.grant,
      quiet: isQuietNow(config.quietHours, new Date(scheduledAt)) || isQuietNow(config.quietHours, new Date(at)) };
  }

  async function projectDelivery(occurrence, route, recipient, revision) {
    const blocked = { delivered: false, deliveryState: 'blocked' };
    if (!occurrence || typeof revision !== 'string' || !revision || !running || !moduleReady('paper')) return blocked;
    const live = paperRoute();
    const { grant, noticeId, slot, scheduledAt, quiet } = occurrence;
    const at = now();
    if (live.mode !== 'project' || live.grant !== grant || live.since !== route.since ||
        (port.noticeRecipient && (!recipient || recipient !== port.noticeRecipient())) ||
        scheduledAt > at || slot !== dayKey(at, tz)) return blocked;
    if (quiet || isQuietNow(config.quietHours, new Date(at))) return { ...blocked, quiet: true };
    if (!canNotify()) return { ...blocked, rateLimited: true };
    const outcome = await notifyOnce(() => port.projectPapers({ revision, grant, noticeId, slot, scheduledAt }), true);
    // Even a definite non-submission must not schedule a second daily opportunity.
    return outcome.deliveryState === 'deferred' ? blocked : outcome;
  }

  async function deliverStoredPush(payload = {}, windowJob = false) {
    const moduleId = String(payload.module || payload.adapter || '');
    if (!moduleReady(moduleId)) return { skipped: 'disabled' };
    if (moduleId === 'paper' && !standardPaperBody(payload)) return { skipped: 'paper-route', delivered: false };
    const text = String(payload.text || '').trim();
    if (!text) return { skipped: 'empty' };
    // A stored body can outlive both its source fetch and the owner setting.
    // Never assign legacy text to whoever happens to be configured on release.
    if (port.noticeRecipient && (!payload.recipient || payload.recipient !== port.noticeRecipient())) {
      throw new Error('无法确认生活推送的原接收人，已停止投递，请人工核对');
    }
    const noticeId = payload.noticeId || randomUUID();
    const slotNow = dayKey(now(), tz);
    // 每日快照型模块同日自动排程/顺延最多成功送达 1 次，放行显式手动触发（manual=true）。
    if (!windowJob && payload.manual !== true && DAILY_SNAPSHOT_MODULES.has(moduleId) && readDeliveredDaySlot(moduleId) === slotNow) {
      return { skipped: 'already-delivered-today', delivered: false };
    }
    // Keep the original business date across quiet hours, merged windows
    // and retries so the bridge can retire stale work after a resume.
    const issuedAt = payload.opened ?? payload.issuedAt ?? now();
    const defer = (at, attempts = payload.attempts) => schedulePushDelivery(moduleId, text, {
      count: payload.count, attempts, at, noticeId, issuedAt, recipient: payload.recipient, paperIssuedAt: payload.paperIssuedAt
    });
    const quiet = isQuietNow(config.quietHours, new Date(now()));
    if (quiet || !canNotify()) {
      const at = quiet ? quietEndAt(config.quietHours, now()) + 1000 : now() + HOUR;
      if (!windowJob) defer(at);
      const reason = quiet ? 'quiet-hours' : 'maxPerHour';
      if (audit) audit.record({ actor: 'scheduler', action: 'push.deferred', decision: 'suppressed', result: { module: moduleId, reason } });
      return { deferred: true, delivered: false, deliveryState: 'deferred', quiet, rateLimited: !quiet,
        ...(windowJob ? { retryAfterMs: Math.max(1000, at - now()) } : {}) };
    }
    const outcome = await notifyOnce(() => port.notify(text, {
      channel: config.notify?.channel ?? 'owner-private', kind: 'life-push-' + moduleId, noticeId, issuedAt
    }));
    if (!windowJob && payload.manual !== true && outcome.delivered === true && DAILY_SNAPSHOT_MODULES.has(moduleId)) {
      writeDeliveredDaySlot(moduleId, slotNow);
      pendingDeferKeys.delete(moduleId);
    }
    const attempts = (Number(payload.attempts) || 0) + 1;
    if (!windowJob) {
      if (outcome.deliveryState === 'deferred') defer(now() + outcome.retryAfterMs);
      else if (outcome.deliveryState === 'not-sent' && attempts < MAX_PUSH_ATTEMPTS) defer(now() + 5 * 60 * 1000, attempts);
    }
    // The source cursor belongs to sync, never to a late notification.
    if (audit) audit.record({
      actor: 'scheduler', action: 'push.' + outcome.deliveryState,
      decision: outcome.delivered ? 'executed' : outcome.deliveryState,
      result: { module: moduleId, attempts, count: payload.count || 0 }
    });
    // Reuse the original durable row for holds and definite non-submission.
    // Once the outbox owns a batch the scheduler must never initiate another.
    if (windowJob && outcome.deliveryState === 'not-sent') throw new Error('合并生活通知尚未提交');
    if (windowJob) return { ...outcome, attempts, count: payload.count || 0 };
    return { delivered: outcome.delivered, deliveryState: outcome.deliveryState, attempts, count: payload.count || 0 };
  }

  /** 无适配器的模块（邮箱巡检 / 每周回顾）：走本地逻辑或端口，构建文本后走同一套投递。 */
  async function runLocalPush(moduleId, reason = 'schedule', noticeId, recipient) {
    if (!moduleReady(moduleId)) return { skipped: 'disabled' };
    if (moduleId === 'mailDigest') {
      if (typeof port.mailDigest !== 'function') return { skipped: 'unconfigured', delivered: false };
      const module = moduleSchedule('mailDigest');
      const started = now();
      const cursor = health.snapshot('mailDigest').cursor ?? null;
      let fetched;
      try {
        fetched = await port.mailDigest({
          aliases: module.accounts,
          maxPerAccount: module.maxPerAccount,
          includeBody: module.summarizeBody !== false,
          maxSummaryChars: module.maxSummaryChars || 90,
          preview: false
        });
      } catch (error) {
        health.recordFailure('mailDigest', error);
        scheduleModule('mailDigest', now());
        return { error: '邮箱巡检拉取失败', delivered: false };
      }
      const latencyMs = Math.max(0, now() - started);
      const result = filterAndDedupMailDigest({
        accountsResult: fetched?.accounts ?? [],
        cursor,
        module,
        nowMs: now(),
        timeZone: tz,
        preview: false
      });
      if (audit) {
        audit.record({
          actor: 'scheduler',
          action: 'push.local',
          decision: result.unconfigured || result.noChange ? 'suppressed' : 'generated',
          result: { module: 'mailDigest', reason, count: result.count, filteredSensitive: result.filteredSensitive }
        });
      }
      if (result.unconfigured || result.noChange) {
        health.recordSuccess('mailDigest', { latencyMs, items: 0, cursor: result.nextCursor });
        scheduleModule('mailDigest', now());
        return {
          skipped: result.unconfigured ? 'unconfigured' : 'noChange',
          delivered: false,
          count: 0,
          filteredSensitive: result.filteredSensitive
        };
      }
      const delivery = await deliverStoredPush({
        module: 'mailDigest',
        text: result.text,
        count: result.count,
        noticeId,
        recipient
      });
      // 仅在投递成功后推进游标，静默/失败时保留未读待下次重试。
      if (delivery?.delivered === true || delivery?.deliveryState === 'sent') {
        health.recordSuccess('mailDigest', { latencyMs, items: result.count, cursor: result.nextCursor });
      }
      scheduleModule('mailDigest', now());
      return { ...delivery, text: result.text, count: result.count, filteredSensitive: result.filteredSensitive };
    }
    const module = moduleSchedule(moduleId);
    const since = now() - 7 * DAY;
    const sections = module.sections && typeof module.sections === 'object' ? module.sections : {};
    const paperItems = sections.paper === false ? [] : pipeline.moduleFeed({ adapter: 'paper', since, limit: 10 });
    const githubItems = sections.github === false ? [] : pipeline.moduleFeed({ adapter: 'github', since, limit: 10 });
    const reminderItems = sections.reminders === false ? [] : reminderList();
    const digestItems = sections.digest === false
      ? []
      : pipeline.moduleFeed({ since, limit: 40 })
        .filter((item) => item.adapter !== 'paper' && item.adapter !== 'github')
        .slice(0, 10);
    const built = buildWeeklyReview({
      paperItems,
      paperTotal: sections.paper === false ? 0 : pipeline.countSince('paper', since),
      githubItems,
      githubTotal: sections.github === false ? 0 : pipeline.countSince('github', since),
      reminderItems,
      digestItems,
      digestTotal: digestItems.length,
      module,
      nowMs: now(),
      timeZone: tz
    });
    health.recordSuccess(moduleId, { latencyMs: 0, items: built.count });
    scheduleModule(moduleId, now());
    if (audit) audit.record({ actor: 'scheduler', action: 'push.local', decision: 'generated', result: { module: moduleId, reason, count: built.count } });
    const delivery = await deliverStoredPush({ module: moduleId, text: built.text, count: built.count, noticeId, recipient });
    return { ...delivery, text: built.text, count: built.count };
  }

  async function runPush(moduleId, reason = 'schedule', noticeId, job) {
    const recipient = port.noticeRecipient?.();
    if (!moduleReady(moduleId)) return { skipped: 'disabled' };
    const adapterId = moduleAdapterId(moduleId);
    if (!adapterId) return runLocalPush(moduleId, reason, noticeId, recipient);
    const epoch = generation;
    const canMerge = WINDOW_MODULES.has(moduleId);
    if (canMerge && noticeId && hasWindowSource(port.db, moduleId, noticeId)) {
      return { skipped: 'already-recorded', delivered: false };
    }
    if (moduleId === 'paper' && lastProject && job?.dedupeKey === lastProject.noticeId) {
      return { skipped: 'already-recorded', delivered: false };
    }
    const route = moduleId === 'paper' ? paperRoute() : null;
    const adapter = byId.get(adapterId);
    if (inFlight.has(adapterId)) return { skipped: 'adapter-busy', retryAfterMs: 5000 };
    if (globalInFlight >= Math.max(1, config.concurrency?.global ?? 3)) return { skipped: 'global-busy', retryAfterMs: 5000 };
    const gate = health.canRun(adapterId, adapter.manifest);
    if (!gate.allowed) {
      if (gate.reason === 'auth') return { skipped: 'auth' };
      if (gate.retryAfterMs) scheduleRetry(adapterId, gate.retryAfterMs, `health:${gate.reason}`);
      return { skipped: gate.reason };
    }
    if (rateLimited(adapterId)) {
      scheduleRetry(adapterId, 60000, 'rate-limit');
      return { skipped: 'rate-limit' };
    }

    const occurrence = route && projectOccurrence(job, route);
    inFlight.add(adapterId);
    globalInFlight += 1;
    markUsed(adapterId);
    const request = syncRequest(adapter, reason, epoch);
    let summary;
    try {
      summary = await withTimeout(
        pipeline.syncAdapter(adapter, request.options),
        adapter.manifest.schedule.timeoutMs,
        `同步 ${adapterId}`
      );
    } catch (error) {
      if (generation !== epoch || !moduleReady(moduleId)) return { skipped: 'stopped' };
      const auth = isAuthError(error);
      const quota = error instanceof LifeQuotaError;
      const result = health.recordFailure(adapterId, error, { auth, manifest: adapter.manifest });
      if (!auth) scheduleNext(adapterId, now() + (quota ? 6 * HOUR : 0));
      return { error: String(error?.message ?? error), ...result };
    } finally {
      inFlight.delete(adapterId);
      globalInFlight = Math.max(0, globalInFlight - 1);
    }

    if (generation !== epoch || !moduleReady(moduleId)) return { skipped: 'stopped' };
    if (route) {
      const live = paperRoute();
      const due = reason === 'schedule' ? Number(/^life:push:paper:(\d+)$/.exec(noticeId)?.[1]) : job?.createdAt;
      if (route.mode !== 'standard' || live.mode !== 'standard' || route.since !== live.since ||
          (route.since && job && !(due > route.since))) {
        // Project mode has its own owner-bound receipt. Never put its text in
        // a normal window or defer an old opportunity to a different day.
        const { inserted, updated, latencyMs, cursor } = summary;
        health.recordSuccess(adapterId, { latencyMs, items: inserted + updated, cursor });
        scheduleNext(adapterId, now());
        audit?.record({ actor: 'scheduler', action: 'push.paper-sync', decision: 'executed', result: { inserted, updated } });
        const revision = request.publish();
        const current = live.mode === 'project' && live.grant === route.grant && live.since === route.since;
        const delivery = await projectDelivery(current && occurrence, route, recipient, revision);
        audit?.record({ actor: 'scheduler', action: 'push.project', decision: delivery.delivered ? 'executed' : delivery.deliveryState,
          result: { state: delivery.deliveryState, quiet: !!delivery.quiet, rateLimited: !!delivery.rateLimited } });
        return { ...delivery, inserted, updated };
      }
    }
    const built = buildPush(moduleId, summary);
    const items = summary.inserted + summary.updated;
    if (built.baseline) {
      health.recordSuccess(adapterId, { latencyMs: summary.latencyMs, items, cursor: summary.cursor });
      scheduleNext(adapterId, now());
      if (audit) audit.record({ actor: 'scheduler', action: 'push.baseline', decision: 'executed', result: { module: moduleId } });
      request.publish();
      return { baseline: true, sent: false, inserted: summary.inserted, updated: summary.updated };
    }
    if (built.noChange && (built.forceSkip || !built.text || moduleSchedule(moduleId).notifyNoChanges !== true)) {
      health.recordSuccess(adapterId, { latencyMs: summary.latencyMs, items, cursor: summary.cursor });
      scheduleNext(adapterId, now());
      request.publish();
      return { noChange: true, sent: false, inserted: summary.inserted, updated: summary.updated };
    }

    const progress = { latencyMs: summary.latencyMs, items, cursor: summary.cursor };
    scheduleNext(adapterId, now());
    const input = { module: moduleId, text: built.text, count: built.count, noticeId: noticeId || randomUUID(), recipient, manual: reason === 'manual' };
    if (route?.since) {
      input.paperSince = route.since;
      input.paperIssuedAt = now();
    }
    const duration = Number(config.notify?.coalesceMs);
    let delivery;
    if (canMerge && duration > 0) {
      if (port.noticeRecipient && (!recipient || recipient !== port.noticeRecipient())) {
        throw new Error('无法确认生活推送的原接收人，未合并此次同步');
      }
      const window = port.db.transaction(() => {
        const saved = appendWindow(port, input, now(), duration);
        if (saved) health.recordSuccess(adapterId, progress);
        return saved;
      });
      if (!window) return { skipped: 'already-recorded', delivered: false };
      if (audit) audit.record({ actor: 'scheduler', action: 'push.coalesced', decision: 'queued', result: { module: moduleId, ...window } });
      request.publish();
      delivery = { delivered: false, deliveryState: 'coalescing', ...window };
    } else {
      if (moduleId !== 'paper') request.publish();
      delivery = await deliverStoredPush(input);
      // 仅在确认投递成功（或非可重试的静默期/限流交由 outbox 托管外）才推进适配器游标，避免发送失败永久漏报。
      if (delivery?.delivered === true || delivery?.deliveryState === 'sent' || delivery?.deliveryState === 'deferred') {
        health.recordSuccess(adapterId, progress);
      }
      if (moduleId === 'paper') request.publish();
    }
    return {
      ...delivery,
      text: built.text,
      count: built.count,
      inserted: summary.inserted,
      updated: summary.updated
    };
  }

  async function runBrief(kind, noticeId = randomUUID(), priorAttempts = 0, issuedAt = now()) {
    const sections = config.digest?.sections ?? {};
    const dayStart = startOfDay(now(), tz);
    const items = sections.calendar === false
      ? []
      : pipeline.briefCandidates({ nowMs: now() }).filter((item) => !MODULE_IDS.has(item.adapter));
    const paperItems = sections.paper
      ? pipeline.moduleFeed({ adapter: 'paper', since: dayStart, limit: 5 })
      : [];
    const githubItems = sections.github
      ? pipeline.moduleFeed({ adapter: 'github', since: dayStart, limit: 10 })
      : [];
    const reminderItems = sections.reminders ? reminderList() : [];
    const brief = buildBrief({
      items,
      reminders: reminderItems,
      paperItems,
      githubItems,
      sections,
      paperWindowDays: Math.max(1, Number(moduleSchedule('paper')?.windowDays) || 7),
      nowMs: now(),
      timeZone: tz,
      kind
    });
    const quiet = isQuietNow(config.quietHours, new Date(now()));
    let outcome = { delivered: false, deliveryState: 'deferred' };
    const defer = (at, attempts = priorAttempts) => scheduleBrief(kind, at, { deferred: true, noticeId, attempts, issuedAt });
    if (quiet || !canNotify()) {
      defer(quiet ? quietEndAt(config.quietHours, now()) + 1000 : now() + HOUR);
      const reason = quiet ? 'quiet-hours' : 'maxPerHour';
      if (audit) audit.record({ actor: 'scheduler', action: `brief.${kind}`, decision: 'suppressed', result: { reason, count: brief.count } });
    } else {
      outcome = await notifyOnce(() => port.notify(brief.text, {
        channel: config.notify?.channel ?? 'owner-private', kind: 'life-brief-' + kind, brief, noticeId, issuedAt
      }));
      const attempts = (Number(priorAttempts) || 0) + 1;
      if (outcome.deliveryState === 'deferred') {
        defer(now() + outcome.retryAfterMs);
      } else if (outcome.deliveryState === 'not-sent' && attempts < MAX_PUSH_ATTEMPTS) {
        defer(now() + 5 * 60 * 1000, attempts);
      }
      if (audit) audit.record({
        actor: 'scheduler', action: `brief.${kind}`, decision: outcome.delivered ? 'executed' : outcome.deliveryState,
        result: { count: brief.count, tokens: brief.tokens, attempts }
      });
    }
    if (typeof onBrief === 'function') {
      try { onBrief({ kind, brief, ...outcome, quiet }); } catch { /* 观察者失败不影响调度 */ }
    }
    return { ...brief, ...outcome, quiet };
  }

  async function handleJob(job) {
    if (!running) return { skipped: 'stopped' };
    if (!job || !job.type) return { skipped: 'bad-job' };
    const noticeId = job.payload?.noticeId || job.dedupeKey || randomUUID();
    if (job.type === SYNC_TYPE) {
      const adapterId = String(job.payload?.adapter ?? '');
      if (!byId.has(adapterId)) return { skipped: 'unknown-adapter' };
      const reason = String(job.payload?.reason ?? 'schedule');
      const moduleId = activeModuleForAdapter(adapterId);
      if (moduleId) return runPush(moduleId, reason, noticeId);
      return syncOnce(adapterId, reason);
    }
    if (job.type === NOTICE_TYPE) {
      const payload = verifyWindow(job);
      if (!WINDOW_MODULES.has(payload.module)) throw new Error('生活通知类型不支持合并');
      if (payload.module === 'paper' && !standardPaperBody(payload)) return { skipped: 'paper-route', delivered: false };
      if (payload.closes > now()) return { retryAfterMs: payload.closes - now() };
      return deliverStoredPush({ ...payload, attempts: Math.max(0, Number(job.attempts || 1) - 1) }, true);
    }
    if (job.type === PUSH_TYPE) {
      const moduleId = String(job.payload?.module || job.payload?.adapter || '');
      if (!job.payload?.text) {
        if (!MODULE_IDS.has(moduleId) && !byId.has(moduleId)) return { skipped: 'unknown-adapter' };
        const target = MODULE_IDS.has(moduleId) ? moduleId : (activeModuleForAdapter(moduleId) ?? moduleId);
        return runPush(target, String(job.payload?.reason ?? 'schedule'), noticeId, job);
      }
      return deliverStoredPush({ ...job.payload, noticeId, issuedAt: job.payload.issuedAt ?? job.createdAt ?? job.runAfter });
    }
    if (job.type === BRIEF_TYPE) {
      // 简报开关可能在排程后被关掉；已入队的简报只跳过这一次，不再续排。
      if (!config.digest?.enabled) return { skipped: 'brief-disabled' };
      const kind = job.payload?.kind === 'evening' ? 'evening' : 'morning';
      const result = await runBrief(kind, noticeId, job.payload?.attempts,
        job.payload?.issuedAt ?? (job.payload?.deferred ? job.createdAt : Math.min(job.runAfter ?? now(), now())));
      scheduleBrief(kind, now());
      return { count: result.count, delivered: result.delivered, deliveryState: result.deliveryState, quiet: result.quiet };
    }
    return { skipped: 'unknown-type' };
  }

  function start() {
    if (running) return { adapters: 0, briefs: 0 };
    running = true;
    let count = 0;
    const moduleDriven = new Set();
    for (const moduleId of LIFE_MODULE_IDS) {
      if (!moduleReady(moduleId)) continue;
      const adapterId = moduleAdapterId(moduleId);
      if (adapterId) moduleDriven.add(adapterId);
      count += 1;
      const healthId = healthIdFor(moduleId);
      health.ensure(healthId);
      const snapshot = health.snapshot(healthId);
      if (!snapshot.lastSuccess && INITIAL_PUSH_MODULES.has(moduleId)) {
        enqueue({
          type: PUSH_TYPE,
          payload: { module: moduleId, ...(adapterId ? { adapter: adapterId } : {}), reason: 'initial', slot: dayKey(now(), tz) },
          dedupeKey: `life:push:initial:${moduleId}:${dayKey(now(), tz)}`,
          runAfter: now() + 5000,
          maxAttempts: 1
        });
      }
      scheduleModule(moduleId, now());
    }
    for (const adapter of adapters) {
      if (!adapter.enabled || moduleDriven.has(adapter.id)) continue;
      count += 1;
      health.ensure(adapter.id);
      const snapshot = health.snapshot(adapter.id);
      const todayStart = startOfDay(now(), tz);
      const caughtUp = Number(snapshot.lastSuccess) > todayStart;
      if (adapter.manifest.schedule.catchUp === 'once' && !caughtUp) {
        const at = Math.max(now() + 5000, now() + jitterMs(adapter.manifest.schedule.jitterSec, random));
        enqueue({
          type: SYNC_TYPE,
          payload: { adapter: adapter.id, reason: 'catchup', slot: dayKey(now(), tz) },
          dedupeKey: `life:catchup:${adapter.id}:${dayKey(now(), tz)}`,
          runAfter: at,
          maxAttempts: 1
        });
      }
      scheduleNext(adapter.id, now());
    }
    if (config.digest?.enabled) {
      scheduleBrief('morning', now());
      scheduleBrief('evening', now());
    }
    logger('info', `生活管家调度已启动：${count} 个任务${config.digest?.enabled ? '，简报开启' : ''}`);
    return { adapters: count, briefs: config.digest?.enabled ? 2 : 0 };
  }

  function stop() {
    generation++;
    running = false;
    pipeline?.paperSelection?.(null);
  }

  function nextRunFor(id) {
    try {
      const at = nextAtFor(id, now());
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  }

  function status() {
    return {
      running,
      inFlight: [...inFlight],
      globalInFlight,
      adapters: adapters.map((adapter) => ({
        id: adapter.id,
        enabled: adapter.enabled,
        nextRun: nextRunFor(adapter.id),
        ...health.snapshot(adapter.id)
      }))
    };
  }

  return {
    start, stop, handleJob, status, nextRunFor,
    syncOnce, scheduleNext, scheduleBrief, runBrief,
    runPush: (moduleId, reason, noticeId) => runPush(moduleId, reason, noticeId),
    SYNC_TYPE, BRIEF_TYPE, PUSH_TYPE,
    promptSection: ({ maxTokens = 300 } = {}) => buildPromptSection({
      brief: buildBrief({ items: pipeline.briefCandidates({ nowMs: now() }), nowMs: now(), timeZone: tz }),
      maxTokens
    })
  };
}
