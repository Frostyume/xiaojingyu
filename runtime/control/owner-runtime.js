// 增量变化监听运行时（Wave 2）：
// 1) 邮件增量监听：持久化 per-alias maxUid 游标；首次仅建基线不刷屏；OTP 硬过滤；0-Token 合并私聊推送。
// 2) 飞书/ICS 日程监听：持久化 48h 事件指纹与 remindedKeys；临近提醒（绝不补发过期日程）+ 变更提醒。
// 3) GitHub 增量监听：按 watchIntervalMinutes 轮询，仅真实变化时 0-Token 私聊推送。
// 4) 主动认知追问调度：按 quietHours/每日上限/最小间隔调用 curiosityLoop.tick。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isSensitiveMailHeader, isSensitiveMailBody, summarizeMailFallback } from '../../services/social/life/kernel/mail-digest.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function readJson(filePath, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data, log = null) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (typeof log === 'function') log(`[owner-runtime] 状态落盘失败 ${path.basename(filePath)}：${err?.message || err}`);
  }
}

function eventKey(ev) {
  const base = String(ev?.externalId || ev?.uid || ev?.title || '').trim();
  const occ = ev?.recurrenceId ? String(ev.recurrenceId).trim() : (Number.isFinite(Number(ev?.startsAt)) ? String(Number(ev.startsAt)) : '');
  return `${base}@${occ}`.slice(0, 160);
}

function eventFp(ev) {
  return createHash('sha1').update(`${ev.uid || ev.title}|${ev.recurrenceId || ''}|${ev.startsAt}|${ev.endsAt || ''}|${ev.status || 'open'}`).digest('hex').slice(0, 16);
}

function formatHm(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function createIncrementalWatchers(deps = {}) {
  const getCfg = typeof deps.getCfg === 'function' ? deps.getCfg : () => ({});
  const getStateDir = typeof deps.getStateDir === 'function' ? deps.getStateDir : () => process.cwd();
  const getLifeButler = typeof deps.getLifeButler === 'function' ? deps.getLifeButler : () => null;
  const getCuriosityLoop = typeof deps.getCuriosityLoop === 'function' ? deps.getCuriosityLoop : () => null;
  const getTokenGovernor = typeof deps.getTokenGovernor === 'function' ? deps.getTokenGovernor : () => null;
  const getOwnerCommitments = typeof deps.getOwnerCommitments === 'function' ? deps.getOwnerCommitments : () => null;
  const isNightQuietNow = typeof deps.isNightQuietNow === 'function' ? deps.isNightQuietNow : () => false;
  const readMailImapAccounts = typeof deps.readMailImapAccounts === 'function' ? deps.readMailImapAccounts : () => [];
  const fetchImapUnread = typeof deps.fetchImapUnread === 'function' ? deps.fetchImapUnread : null;
  const summarizeMailItems = typeof deps.summarizeMailItems === 'function' ? deps.summarizeMailItems : null;
  const fetchCalendarEvents = typeof deps.fetchCalendarEvents === 'function' ? deps.fetchCalendarEvents : null;
  const sendOwnerPrivate = typeof deps.sendOwnerPrivate === 'function' ? deps.sendOwnerPrivate : async () => ({ ok: false });
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const lifeSection = () => (typeof deps.getLifeSection === 'function' ? deps.getLifeSection() : (getCfg()?.simulation?.lifeButler || {}));

  let timer = null;
  let running = false;
  let lastMailPollAt = 0;
  let lastCalSyncAt = 0;
  let lastGhPollAt = 0;
  let liveMailHeaders = [];
  let liveCalendarEvents = [];
  const alertTimestamps = [];
  const MAX_ALERTS_PER_HOUR = Math.max(1, Number(deps.maxAlertsPerHour) || 8);

  async function sendAlertGuarded(text, atMs = Number(now()) || Date.now()) {
    const cutoff = atMs - HOUR_MS;
    while (alertTimestamps.length && alertTimestamps[0] < cutoff) alertTimestamps.shift();
    if (alertTimestamps.length >= MAX_ALERTS_PER_HOUR) {
      log(`[owner-runtime] 告警频控生效（近 1 小时已发 ${alertTimestamps.length} 条），暂缓发送`);
      return { ok: false, rateLimited: true };
    }
    const res = await sendOwnerPrivate(text);
    if (res !== false && res?.ok !== false) alertTimestamps.push(atMs);
    return res;
  }

  const mailCursorFile = () => path.join(getStateDir(), 'mail-watch-cursor.json');
  const calStateFile = () => path.join(getStateDir(), 'calendar-watch-state.json');

  async function refreshMail({ force = false, notify = true } = {}) {
    const life = lifeSection();
    const mailCfg = life?.modules?.mailDigest || {};
    if (!force && (life?.enabled !== true || mailCfg.enabled !== true || mailCfg.watchEnabled === false)) {
      return { ok: true, skipped: 'disabled', items: [] };
    }
    if (!fetchImapUnread) return { ok: true, skipped: 'no-fetcher', items: [] };
    const accounts = readMailImapAccounts(getStateDir());
    if (!Array.isArray(accounts) || !accounts.length) return { ok: true, skipped: 'no-accounts', items: [] };

    const at = Number(now()) || Date.now();
    const cursor = readJson(mailCursorFile(), { v: 1, accounts: {} });
    if (!cursor.accounts || typeof cursor.accounts !== 'object') cursor.accounts = {};
    const freshnessMs = Math.max(1, Math.min(168, Number(mailCfg.freshnessHours) || 24)) * HOUR_MS;
    const maxAlerts = Math.max(1, Math.min(20, Number(mailCfg.maxAlertItems) || 5));

    const freshAll = [];
    const alerts = [];
    let baselineBuilt = false;
    const prevAccountsSnapshot = {};

    for (const acc of accounts) {
      if (!acc || !acc.alias) continue;
      let res;
      try {
        res = await fetchImapUnread(acc, {
          limit: 20,
          includeBody: mailCfg.summarizeBody !== false,
          shouldSkipBody: isSensitiveMailHeader,
          maxBodyItems: Math.min(8, maxAlerts),
        });
      } catch (err) {
        log(`[mail-watch] ${acc.alias} 拉取失败：${err?.message || err}`);
        continue;
      }
      if (!res?.ok || !Array.isArray(res.items)) continue;
      const items = res.items.filter((m) => !isSensitiveMailHeader(m) && !isSensitiveMailBody(m?.snippet || ''));
      const nextUidValidity = res.uidValidity != null && Number.isFinite(Number(res.uidValidity)) ? Number(res.uidValidity) : null;
      const uvField = nextUidValidity != null ? { uidValidity: nextUidValidity } : {};
      for (const m of items) freshAll.push({ ...m, alias: acc.alias, ...uvField });
      const maxUid = items.reduce((mx, m) => Math.max(mx, Number(m.uid) || 0), 0);
      const prev = cursor.accounts[acc.alias];
      prevAccountsSnapshot[acc.alias] = prev ? { ...prev, seenUids: Array.isArray(prev.seenUids) ? [...prev.seenUids] : [] } : null;
      const validityChanged = nextUidValidity != null && prev?.uidValidity != null && Number(prev.uidValidity) !== nextUidValidity;
      if (!prev || prev.initialized !== true || validityChanged) {
        // 首次启动或 UIDVALIDITY 变化时只建立基线，绝不把存量未读灌给主人。
        cursor.accounts[acc.alias] = { initialized: true, uidValidity: nextUidValidity, maxUid, seenUids: items.map((m) => Number(m.uid) || 0).slice(-100), updatedAt: at };
        baselineBuilt = true;
        continue;
      }
      const prevMax = Number(prev.maxUid) || 0;
      const seenSet = new Set(Array.isArray(prev.seenUids) ? prev.seenUids.map(Number) : []);
      for (const m of items) {
        const uid = Number(m.uid) || 0;
        const msgAt = Number(m.at) || at;
        if (uid > prevMax && !seenSet.has(uid) && at - msgAt <= freshnessMs) {
          alerts.push({ ...m, alias: acc.alias, ...uvField });
          seenSet.add(uid);
        }
      }
      cursor.accounts[acc.alias] = {
        initialized: true,
        uidValidity: nextUidValidity ?? prev.uidValidity ?? null,
        maxUid: Math.max(prevMax, maxUid),
        seenUids: [...seenSet].slice(-200),
        updatedAt: at,
      };
    }

    liveMailHeaders = freshAll.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)).slice(0, 20);
    const maxSummaryChars = Math.max(30, Math.min(240, Math.round(Number(mailCfg.maxSummaryChars) || 90)));
    const wantSummary = mailCfg.summarizeBody !== false;

    const enrichWithSummaries = async (list) => {
      if (!wantSummary || !Array.isArray(list) || !list.length) return list;
      let generated = null;
      if (summarizeMailItems) {
        try {
          generated = await summarizeMailItems(list, { maxChars: maxSummaryChars });
        } catch (err) {
          log(`[mail-watch] 邮件核心摘要生成失败，回退确定性截断：${err?.message || err}`);
        }
      }
      return list.map((m, idx) => {
        const cand = Array.isArray(generated) && typeof generated[idx] === 'string' && generated[idx].trim()
          ? generated[idx].trim()
          : summarizeMailFallback(m?.snippet || '', maxSummaryChars);
        const safe = cand && !isSensitiveMailBody(cand) ? cand : '';
        return safe ? { ...m, summary: safe } : m;
      });
    };

    if (force && liveMailHeaders.length > 0) {
      liveMailHeaders = await enrichWithSummaries(liveMailHeaders);
    }

    // 仅对基线建立后新到达且非静默/投递成功的邮件推送通知与入队追问（严禁首轮刷屏存量邮件！）。
    const deliveredAlerts = [];
    if (notify && alerts.length > 0 && !isNightQuietNow()) {
      const shown = await enrichWithSummaries(alerts.slice(0, maxAlerts));
      const lines = [`📬 新邮件提醒（${alerts.length} 封）`];
      for (let i = 0; i < shown.length; i++) {
        const fromText = String(shown[i].from || '').trim().slice(0, 36);
        const fromSuffix = fromText ? `（${fromText}）` : '';
        lines.push(`${i + 1}. [${shown[i].alias}] ${String(shown[i].subject || '（无主题）').slice(0, 80)}${fromSuffix}`);
        if (shown[i].summary) lines.push(`   摘要：${shown[i].summary}`);
      }
      if (alerts.length > shown.length) lines.push(`其余 ${alerts.length - shown.length} 封可在桌面端邮件中心查看`);
      const sent = await sendAlertGuarded(lines.join('\n'), at);
      if (sent !== false && sent?.ok !== false) {
        deliveredAlerts.push(...alerts);
        const summaryByKey = new Map(shown.map((m) => [`${m.alias}:${m.uid}`, m.summary || '']));
        const safeMailHeaders = alerts.map((m) => {
          const s = summaryByKey.get(`${m.alias}:${m.uid}`) || '';
          const safeSnippet = m.snippet && !isSensitiveMailBody(m.snippet) ? m.snippet : '';
          return {
            ...m,
            ...(s && !isSensitiveMailBody(s) ? { summary: s } : {}),
            ...(safeSnippet ? { snippet: safeSnippet } : {}),
          };
        });
        getCuriosityLoop()?.scanSignals?.({ mailHeaders: safeMailHeaders, nowMs: at });
      }
    } else if (alerts.length === 0) {
      getTokenGovernor()?.recordZeroTokenSync?.('mail-watch-quiet', 600);
    }

    // 若本次处于静默期或发送失败，回滚触发告警账户的游标到本轮前状态，避免丢信。
    if (alerts.length > 0 && deliveredAlerts.length === 0) {
      const alertAliases = new Set(alerts.map((a) => a.alias));
      for (const alias of alertAliases) {
        if (prevAccountsSnapshot[alias]) cursor.accounts[alias] = prevAccountsSnapshot[alias];
      }
    }
    writeJson(mailCursorFile(), cursor, log);

    return { ok: true, baselineBuilt, total: liveMailHeaders.length, alerted: deliveredAlerts.length, items: liveMailHeaders };
  }

  async function refreshCalendar({ force = false, notify = true } = {}) {
    const life = lifeSection();
    const calCfg = life?.modules?.calendarMorning || {};
    if (!force && (life?.enabled !== true || calCfg.enabled !== true)) {
      return { ok: true, skipped: 'disabled', events: [] };
    }
    if (!fetchCalendarEvents) return { ok: true, skipped: 'no-fetcher', events: [] };
    const at = Number(now()) || Date.now();
    let events = [];
    try {
      const fetched = await fetchCalendarEvents(at);
      events = Array.isArray(fetched) ? fetched : [];
    } catch (err) {
      log(`[cal-watch] 日程同步失败：${err?.message || err}`);
      return { ok: false, error: String(err?.message || err), events: liveCalendarEvents };
    }
    liveCalendarEvents = events;

    const state = readJson(calStateFile(), { v: 1, initialized: false, fingerprints: {}, remindedKeys: {} });
    const horizon = at + 48 * HOUR_MS;
    const nextFp = {};
    const added = [];
    const changed = [];
    const removed = [];
    const upcoming = events.filter((e) => Number.isFinite(Number(e.startsAt)) && Number(e.startsAt) >= at - HOUR_MS && Number(e.startsAt) <= horizon);

    for (const ev of upcoming) {
      const key = eventKey(ev);
      if (!key || key === '@') continue;
      const fp = eventFp(ev);
      nextFp[key] = { fp, title: String(ev.title || '').slice(0, 60), startsAt: Number(ev.startsAt) };
      if (state.initialized) {
        const old = state.fingerprints?.[key];
        if (!old) added.push(ev);
        else if (old.fp !== fp) changed.push(ev);
      }
    }
    const prevKeys = Object.keys(state.fingerprints || {});
    // 防空响应误报取消：上游返回空列表且原有多条日程时，不判定为全部取消。
    const suspectEmpty = events.length === 0 && prevKeys.length > 0;
    if (state.initialized && state.fingerprints && !suspectEmpty) {
      for (const [key, old] of Object.entries(state.fingerprints)) {
        if (!nextFp[key] && Number(old?.startsAt) > at) removed.push(old);
      }
    }

    const wasInitialized = state.initialized === true;
    const changeLines = [];
    let changeDelivered = true;
    if (wasInitialized && calCfg.changeAlertEnabled !== false && notify) {
      for (const ev of added.slice(0, 5)) changeLines.push(`• 新增：${String(ev.title || '未命名').slice(0, 50)}（${formatHm(ev.startsAt)}）`);
      for (const ev of changed.slice(0, 5)) changeLines.push(`• 变更：${String(ev.title || '未命名').slice(0, 50)}（${formatHm(ev.startsAt)}）`);
      for (const ev of removed.slice(0, 5)) changeLines.push(`• 取消：${String(ev.title || '未命名').slice(0, 50)}`);
      if (changeLines.length) {
        if (isNightQuietNow()) {
          changeDelivered = false;
        } else {
          const sent = await sendAlertGuarded(`📅 日程变更提醒\n${changeLines.join('\n')}`, at);
          if (sent === false || sent?.ok === false) changeDelivered = false;
        }
      }
    }

    if ((!wasInitialized || changeDelivered) && !suspectEmpty) {
      state.initialized = true;
      state.fingerprints = nextFp;
      state.updatedAt = at;
      writeJson(calStateFile(), state, log);
    }

    // 首轮基线期严禁把存量日程冲突送入主动追问队列（防首轮刷屏）。
    if (wasInitialized) {
      getCuriosityLoop()?.scanSignals?.({ calendarEvents: upcoming, nowMs: at });
    }
    return { ok: true, count: events.length, added: added.length, changed: changed.length, removed: removed.length, events };
  }

  async function scanEventReminders(at) {
    const life = lifeSection();
    const calCfg = life?.modules?.calendarMorning || {};
    if (life?.enabled !== true || calCfg.eventReminderEnabled === false) return 0;
    if (isNightQuietNow()) return 0;
    if (!liveCalendarEvents.length) return 0;
    const leadMs = Math.max(5, Math.min(180, Number(calCfg.reminderLeadMinutes) || 20)) * MINUTE_MS;
    const state = readJson(calStateFile(), { v: 1, initialized: true, fingerprints: {}, remindedKeys: {} });
    if (!state.remindedKeys || typeof state.remindedKeys !== 'object') state.remindedKeys = {};
    let sentCount = 0;

    for (const ev of liveCalendarEvents) {
      if (ev.status === 'dismissed') continue;
      const startMs = Number(ev.startsAt);
      if (!Number.isFinite(startMs)) continue;
      const delta = startMs - at;
      // 严禁补发已过期日程：必须严格满足 0 < startMs - nowMs <= leadMs
      if (delta <= 0 || delta > leadMs) continue;
      const rKey = `${ev.externalId || ev.uid || ev.title}@${new Date(startMs).toISOString()}`;
      if (state.remindedKeys[rKey]) continue;
      const minsLeft = Math.max(1, Math.ceil(delta / MINUTE_MS));
      const text = `⏰ 日程临近提醒：${String(ev.title || '日程').slice(0, 60)}（${formatHm(startMs)}，约 ${minsLeft} 分钟后开始）`;
      const res = await sendAlertGuarded(text, at);
      if (res !== false && res?.ok !== false) {
        state.remindedKeys[rKey] = at;
        sentCount += 1;
      }
    }

    if (sentCount > 0) {
      const cutoff = at - 7 * 24 * HOUR_MS;
      for (const [k, ts] of Object.entries(state.remindedKeys)) {
        if (Number(ts) < cutoff) delete state.remindedKeys[k];
      }
      writeJson(calStateFile(), state, log);
    }
    return sentCount;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const at = Number(now()) || Date.now();
      const life = lifeSection();
      const mailIntervalMs = Math.max(2, Math.min(120, Number(life?.modules?.mailDigest?.watchIntervalMinutes) || 10)) * MINUTE_MS;
      const calIntervalMs = Math.max(5, Math.min(180, Number(life?.modules?.calendarMorning?.syncIntervalMinutes) || 15)) * MINUTE_MS;
      const ghIntervalMs = Math.max(5, Math.min(240, Number(life?.modules?.github?.watchIntervalMinutes) || 30)) * MINUTE_MS;

      if (at - lastMailPollAt >= mailIntervalMs) {
        lastMailPollAt = at;
        await refreshMail({ force: false, notify: true });
      }
      if (at - lastCalSyncAt >= calIntervalMs) {
        lastCalSyncAt = at;
        await refreshCalendar({ force: false, notify: true });
      }
      await scanEventReminders(at);

      if (life?.enabled === true && life?.modules?.github?.enabled === true && life?.modules?.github?.watchEnabled !== false && at - lastGhPollAt >= ghIntervalMs) {
        lastGhPollAt = at;
        const lb = getLifeButler();
        if (lb?.scheduler?.runPush) {
          try { await lb.scheduler.runPush('github', 'watch'); } catch { /* ignore */ }
        }
      }

      // 逾期委托扫描并送入主动追问队列
      const tasks = getOwnerCommitments()?.tasks?.list?.() || [];
      const overdue = tasks.filter((t) => t && t.status === 'active' && Number(t.next_check_at) > 0 && Number(t.next_check_at) < at - 15 * MINUTE_MS);
      if (overdue.length) getCuriosityLoop()?.scanSignals?.({ overdueCommitments: overdue.slice(0, 10), nowMs: at });

      // 主动追问调度 tick
      const loop = getCuriosityLoop();
      if (loop) {
        await loop.tick({
          nowMs: at,
          isQuietHours: isNightQuietNow(),
          sendPrivate: async (text) => sendOwnerPrivate(text),
        });
      }
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { void tick(); }, MINUTE_MS);
    timer.unref?.();
    setTimeout(() => { void tick(); }, 15_000).unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    tick,
    refreshMail,
    refreshCalendar,
    getLiveMailHeaders: () => liveMailHeaders,
    getLiveCalendarEvents: () => liveCalendarEvents,
  };
}
