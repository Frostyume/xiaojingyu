// 控制台个人助理路由（从 app/whale.js 迁出）：开箱向导 / 跨源主动简报 / 文档与图片净化 / 零显卡轻量语音。
// 零行为变化：URL、状态码、响应体与配置读取写法与原 bridge.js 逐字一致；未命中时立即返回 false。
import fs from 'node:fs';
import path from 'node:path';
import {
  ONBOARDING_PRESETS as defaultOnboardingPresets,
  getOnboardingPreset as defaultGetOnboardingPreset,
  probePkmDirectory as defaultProbePkmDirectory,
  probeCalendarSource as defaultProbeCalendarSource,
  probeMailRule as defaultProbeMailRule,
  buildOnboardingSummary as defaultBuildOnboardingSummary,
  readOnboardingState as defaultReadOnboardingState,
  writeOnboardingState as defaultWriteOnboardingState,
  isAlreadyConfigured as defaultIsAlreadyConfigured,
  detectLocalModels as defaultDetectLocalModels,
  buildQuickValuePreview as defaultBuildQuickValuePreview,
} from '../runtime/kernel/onboarding.js';
import { validateMobileChannelConfig as defaultValidateMobileChannelConfig } from '../channels/notify/webhook.js';
import {
  buildProactiveBrief as defaultBuildProactiveBrief,
  selectPkmKeywords as defaultSelectPkmKeywords,
} from '../runtime/kernel/proactive-brief.js';
import { extractDocument as defaultExtractDocument } from '../runtime/kernel/doc-ingest.js';
import { sanitizeImageBuffer as defaultSanitizeImageBuffer } from '../runtime/kernel/image-ingest.js';
import { createLiteTts as defaultCreateLiteTts, TTS_LITE_DEFAULTS as defaultTtsLiteDefaults } from '../runtime/kernel/tts-lite.js';
import { latestTodayTasks as defaultLatestTodayTasks, todayRows as defaultTodayRows } from '../runtime/kernel/today-plan.js';
import { mailBrief as defaultMailBrief } from '../runtime/kernel/mail-brief.js';
import { createMailVault as defaultCreateMailVault } from '../runtime/kernel/mail-vault.js';
import { createPkmIndex as defaultCreatePkmIndex } from '../runtime/kernel/pkm-index.js';
import {
  validateConfigPatch as defaultValidateConfigPatch,
  applyConfigPatch as defaultApplyConfigPatch,
  CONFIG_VERSION as defaultConfigVersion,
} from '../runtime/kernel/config-schema.js';
import { featureEnabled as defaultFeatureEnabled } from '../runtime/control/feature-switches.js';
import { deepMerge as defaultDeepMergeConfig } from '../runtime/kernel/health.js';
import { parseDelegationTime as defaultParseDelegationTime } from '../runtime/kernel/owner-commitments.js';

const DELEGATION_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function readExampleConfigObject(root) {
  try {
    const raw = fs.readFileSync(path.join(root, 'config.example.json'), 'utf8').replace(/^\uFEFF/, '');
    return asPlainObject(JSON.parse(raw));
  } catch {
    return {};
  }
}

function normalizeMailRecipients(value) {
  let entries = [];
  if (Array.isArray(value)) {
    entries = value.map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim())).filter(Boolean);
  } else if (typeof value === 'string') {
    entries = value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
  }
  const output = [];
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    output.push(entry);
  }
  return output;
}

function resolvePkmPath(dirPath) {
  if (typeof dirPath !== 'string') return '';
  const trimmed = dirPath.trim();
  const raw = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  if (!raw) return '';
  return path.resolve(raw);
}

export function createPersonalRouteHandler(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  // 可覆写依赖：默认用各 core 模块实现；bridgeHarness({ globals }) 在 VM 中覆写的同名符号经此透传。
  const pick = (name, fallback) => (source[name] !== undefined && source[name] !== null ? source[name] : fallback);
  const ONBOARDING_PRESETS = pick('ONBOARDING_PRESETS', defaultOnboardingPresets);
  const getOnboardingPreset = pick('getOnboardingPreset', defaultGetOnboardingPreset);
  const probePkmDirectory = pick('probePkmDirectory', defaultProbePkmDirectory);
  const probeCalendarSource = pick('probeCalendarSource', defaultProbeCalendarSource);
  const probeMailRule = pick('probeMailRule', defaultProbeMailRule);
  const buildOnboardingSummary = pick('buildOnboardingSummary', defaultBuildOnboardingSummary);
  const readOnboardingState = pick('readOnboardingState', defaultReadOnboardingState);
  const writeOnboardingState = pick('writeOnboardingState', defaultWriteOnboardingState);
  const isAlreadyConfigured = pick('isAlreadyConfigured', defaultIsAlreadyConfigured);
  const detectLocalModels = pick('detectLocalModels', defaultDetectLocalModels);
  const buildQuickValuePreview = pick('buildQuickValuePreview', defaultBuildQuickValuePreview);
  const validateMobileChannelConfig = pick('validateMobileChannelConfig', defaultValidateMobileChannelConfig);
  const buildProactiveBrief = pick('buildProactiveBrief', defaultBuildProactiveBrief);
  const selectPkmKeywords = pick('selectPkmKeywords', defaultSelectPkmKeywords);
  const extractDocument = pick('extractDocument', defaultExtractDocument);
  const sanitizeImageBuffer = pick('sanitizeImageBuffer', defaultSanitizeImageBuffer);
  const createLiteTts = pick('createLiteTts', defaultCreateLiteTts);
  const TTS_LITE_DEFAULTS = pick('TTS_LITE_DEFAULTS', defaultTtsLiteDefaults);
  const latestTodayTasks = pick('latestTodayTasks', defaultLatestTodayTasks);
  const todayRows = pick('todayRows', defaultTodayRows);
  const mailBrief = pick('mailBrief', defaultMailBrief);
  const createMailVault = pick('createMailVault', defaultCreateMailVault);
  const createPkmIndex = pick('createPkmIndex', defaultCreatePkmIndex);
  const validateConfigPatch = pick('validateConfigPatch', defaultValidateConfigPatch);
  const applyConfigPatch = pick('applyConfigPatch', defaultApplyConfigPatch);
  const CONFIG_VERSION = pick('CONFIG_VERSION', defaultConfigVersion);
  const featureEnabled = pick('featureEnabled', defaultFeatureEnabled);
  const deepMergeConfig = pick('deepMergeConfig', defaultDeepMergeConfig);
  const parseDelegationTime = pick('parseDelegationTime', defaultParseDelegationTime);

  // 状态与宿主能力统一走 getter/回调（不在模块顶层缓存 cfg 或 liteTtsClient）。
  const callback = (name, fallback) => (typeof source[name] === 'function' ? source[name] : fallback);
  const getCfg = callback('getCfg', () => ({}));
  const getRoot = callback('getRoot', () => process.cwd());
  const getStateDir = callback('getStateDir', () => path.join(getRoot(), 'state'));
  const getDb = callback('getDb', () => null);
  const isStorageReady = callback('isStorageReady', () => false);
  const getCurrentMode = callback('getCurrentMode', () => 'unknown');
  const isDshReady = callback('isDshReady', () => false);
  const snowlumaHealthSnapshot = callback('snowlumaHealthSnapshot', () => ({ connected: false }));
  const getOwnerCommitments = callback('getOwnerCommitments', () => null);
  const getLifeButler = callback('getLifeButler', () => null);
  const isNightQuietNow = callback('isNightQuietNow', () => false);
  const readConfigObject = callback('readConfigObject', () => { throw new Error('readConfigObject 不可用'); });
  const writeConfigFile = callback('writeConfigFile', () => { throw new Error('writeConfigFile 不可用'); });
  const resyncFeatureSchedules = callback('resyncFeatureSchedules', () => {});
  const log = callback('log', () => {});
  const getProcessEnv = callback('getProcessEnv', () => process.env);
  const getLiveMailHeaders = typeof source.getLiveMailHeaders === 'function' ? source.getLiveMailHeaders : null;
  const getLiveCalendarEvents = typeof source.getLiveCalendarEvents === 'function' ? source.getLiveCalendarEvents : null;
  let liveMailCache = { at: 0, value: null };
  let liveCalCache = { at: 0, value: null };
  const LIVE_CACHE_MS = 120_000;

  // ── 跨源主动简报：只读采集。每路独立 try/catch，未开启/报错降级为 null → unconfigured ──
  function collectProactiveAgenda(now) {
    const cfg = getCfg();
    const summary = getOwnerCommitments()?.summary?.() ?? null;
    const counts = summary?.agenda;
    let intervals = [];
    if (getLiveCalendarEvents) {
      if (now - liveCalCache.at >= LIVE_CACHE_MS || liveCalCache.value === null) {
        try { liveCalCache = { at: now, value: getLiveCalendarEvents(now) }; } catch { liveCalCache = { at: now, value: [] }; }
      }
      if (Array.isArray(liveCalCache.value) && liveCalCache.value.length > 0) {
        const shNow = new Date(now + 8 * 3600_000);
        const dayStart = Date.UTC(shNow.getUTCFullYear(), shNow.getUTCMonth(), shNow.getUTCDate()) - 8 * 3600_000;
        const dayEnd = dayStart + 86_400_000;
        const todayEvents = liveCalCache.value.filter(e => {
          if (!e || e.status === 'dismissed') return false;
          const s = e.start ?? e.startsAt;
          const en = e.end ?? e.endsAt;
          if (!Number.isSafeInteger(s)) return false;
          const endMs = Number.isSafeInteger(en) && en > s ? en : s + 3600_000;
          return s < dayEnd && endMs > dayStart;
        }).slice(0, 20);
        const dayIntervals = todayEvents
          .filter(e => Number.isSafeInteger(e?.start ?? e?.startsAt) && Number.isSafeInteger(e?.end ?? e?.endsAt) && (e.end ?? e.endsAt) > (e.start ?? e.startsAt))
          .map(e => ({ start: Math.max(e.start ?? e.startsAt, dayStart), end: Math.min(e.end ?? e.endsAt, dayEnd), title: e.title }));
        let conflictCount = 0;
        const sorted = [...dayIntervals].sort((a, b) => a.start - b.start);
        for (let i = 0; i < sorted.length - 1; i++) if (sorted[i].end > sorted[i + 1].start) conflictCount += 1;
        const delegationOverlaps = Math.max(0, Number(counts?.today?.overlaps) || 0);
        conflictCount += delegationOverlaps;
        const busyCount = todayEvents.length;
        const freeHint = conflictCount > 0 ? '今日日程存在时间冲突，建议核对调整' : busyCount > 0 ? '已从实时日历同步今日安排' : '今日暂无日程安排';
        return { enabled: true, busyCount, conflictCount, freeHint, intervals: dayIntervals, source: 'live-calendar' };
      }
    }
    if (!counts || !counts.today) return null;
    try {
      const life = getLifeButler();
      const lifeCfg = cfg.simulation?.lifeButler;
      const adapter = lifeCfg?.adapters?.['calendar-ics'];
      const module = lifeCfg?.modules?.calendarMorning;
      const source = module?.enabled === true && module.url ? module.url : adapter?.url;
      const eligible = !!(life?.started && lifeCfg?.enabled === true && life.config?.enabled === true &&
        life.ownerKey === String(cfg.ownerQQ ?? '') && source &&
        life.adapters?.some(a => a.id === 'calendar-ics' && a.enabled) &&
        (adapter?.enabled === true || module?.enabled === true));
      if (eligible) {
        const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
        const dayEnd = new Date(dayStart.getTime()); dayEnd.setDate(dayEnd.getDate() + 1);
        const snapshot = life.pipeline?.calendarBusy?.(source, { adapter, module });
        for (const slot of Array.isArray(snapshot?.intervals) ? snapshot.intervals : []) {
          if (Number.isSafeInteger(slot?.start) && Number.isSafeInteger(slot?.end) && slot.end > slot.start &&
              slot.start < dayEnd.getTime() && slot.end > dayStart.getTime()) {
            intervals.push({ start: Math.max(slot.start, dayStart.getTime()), end: Math.min(slot.end, dayEnd.getTime()) });
          }
        }
      }
    } catch { intervals = []; }
    const busyCount = Math.max(0, Number(counts.today.events) || 0);
    const conflictCount = Math.max(0, Number(counts.today.overlaps) || 0);
    const freeHint = conflictCount > 0 ? '建议核对重叠提醒并顺延' : busyCount > 0 ? '提醒与日程尚未见冲突' : '今日暂无日历忙段';
    return { enabled: true, busyCount, conflictCount, freeHint, intervals };
  }

  function collectProactiveCommitments(now) {
    const cfg = getCfg();
    if (cfg?.simulation?.commitments?.enabled !== true) return null;
    const service = getOwnerCommitments()?.tasks;
    if (!service || typeof service.list !== 'function') return null;
    const ownerKey = /^[1-9]\d*$/.test(String(cfg.ownerQQ)) ? 'owner:' + cfg.ownerQQ : '';
    if (!ownerKey) return null;
    const targetKey = 'private:' + cfg.ownerQQ;
    const rows = service.list().filter(task => task && task.owner === ownerKey && task.target_session === targetKey);
    const pad = n => String(n).padStart(2, '0');
    const formatTime = at => {
      const d = new Date(at);
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    };
    const { rows: todayList } = todayRows(latestTodayTasks(rows), now, formatTime);
    const buckets = { overdue: [], today: [], waiting: [] };
    for (const row of todayList) {
      const bucket = buckets[row.kind];
      if (bucket) bucket.push({ title: row.title, time: row.timeText, status: row.status });
    }
    return { enabled: true, overdue: buckets.overdue, today: buckets.today, waiting: buckets.waiting };
  }

  function collectProactiveMail(now) {
    const cfg = getCfg();
    if (getLiveMailHeaders) {
      if (now - liveMailCache.at >= LIVE_CACHE_MS || liveMailCache.value === null) {
        try { liveMailCache = { at: now, value: getLiveMailHeaders(now) }; } catch { liveMailCache = { at: now, value: null }; }
      }
      if (Array.isArray(liveMailCache.value) && liveMailCache.value.length > 0) {
        const brief = mailBrief(liveMailCache.value.slice(0, 5), liveMailCache.value.length > 5, now);
        const priority = Array.isArray(brief?.priority)
          ? brief.priority.slice(0, 5).map(entry => ({
            subject: entry?.row?.subject ?? entry?.subject ?? '',
            from: entry?.row?.from ?? entry?.from ?? '',
            at: entry?.row?.at ?? entry?.at ?? null,
            time: entry?.time ?? '',
            reason: entry?.reason ?? '',
          }))
          : liveMailCache.value.slice(0, 5).map(m => ({ subject: m.subject ?? '', from: m.from ?? '', at: m.at ?? null }));
        return { enabled: true, priority, source: 'live-imap' };
      }
    }
    const db = getDb();
    if (!db || !isStorageReady()) return null;
    const ownerKey = /^[1-9]\d*$/.test(String(cfg.ownerQQ)) ? 'owner:' + cfg.ownerQQ : '';
    const keyFile = getProcessEnv().WHALE_MAIL_KEY_FILE;
    if (!ownerKey || !keyFile) return null;
    const vault = createMailVault({ stateDir: getStateDir(), keyFile, now: () => now });
    const accounts = vault.list(ownerKey);
    if (!Array.isArray(accounts) || !accounts.length) return null;
    const byGrant = new Map();
    for (const account of accounts) {
      try {
        const full = vault.get(ownerKey, account.alias);
        if (full?.grant) byGrant.set(full.grant, full);
      } catch { /* 单个账户不可读时跳过 */ }
    }
    if (!byGrant.size) return { enabled: true, priority: [] };
    const rows = db.all("SELECT key, value FROM meta WHERE key LIKE 'whale-mail:m_%'") || [];
    const items = [];
    for (const row of rows) {
      try {
        const id = String(row.key || '').slice('whale-mail:'.length);
        if (!/^m_[a-f0-9]{12}$/.test(id)) continue;
        const meta = JSON.parse(row.value);
        if (!meta || typeof meta !== 'object' || !Number.isSafeInteger(meta.until) || meta.until <= now) continue;
        const account = byGrant.get(meta.grant);
        if (!account) continue;
        const item = vault.unbox(account, id, meta.sealed);
        if (!item || item.id !== id || typeof item.subject !== 'string' ||
            !Number.isSafeInteger(item.at) || !Number.isSafeInteger(item.until) || item.until <= now || item.until > meta.until) continue;
        items.push({ from: item.from, replyTo: item.replyTo, subject: item.subject, at: item.at });
      } catch { /* 单条解密/解析失败只跳过该条 */ }
    }
    if (!items.length) return { enabled: true, priority: [] };
    const brief = mailBrief(items.slice(0, 5), items.length > 5, now);
    return {
      enabled: true,
      priority: (brief.priority || []).slice(0, 5).map(entry => ({
        subject: entry.row.subject,
        from: entry.row.from,
        time: entry.time,
        reason: entry.reason,
      })),
    };
  }

  function collectProactivePapers() {
    const cfg = getCfg();
    const life = getLifeButler();
    const lifeCfg = cfg.simulation?.lifeButler;
    const module = lifeCfg?.modules?.paper;
    if (!life?.started || lifeCfg?.enabled !== true || life.config?.enabled !== true ||
        life.ownerKey !== String(cfg.ownerQQ ?? '') || module?.enabled !== true ||
        !life.adapters?.some(a => a.id === 'paper' && a.enabled === true)) return null;
    const sample = life.pipeline?.paperSelection?.(module);
    if (!sample || !Array.isArray(sample.items)) return { enabled: true, recent: [] };
    const recent = [];
    for (const item of sample.items.slice(0, 5)) {
      const title = typeof item?.title === 'string' ? item.title : '';
      if (!title) continue;
      const arxivId = typeof item?.arxivId === 'string' && /^[A-Za-z0-9./-]{4,40}$/.test(item.arxivId) ? item.arxivId : '';
      const doi = typeof item?.doi === 'string' && /^10\.\d{4,9}\/[A-Za-z0-9./()_-]{1,80}$/.test(item.doi) ? item.doi : '';
      recent.push({
        id: arxivId || doi || title.slice(0, 64),
        title,
        topic: item?.projectMatch === true ? '项目相关' : (typeof item?.topic === 'string' ? item.topic : ''),
        url: arxivId ? 'https://arxiv.org/abs/' + arxivId : doi ? 'https://doi.org/' + doi : '',
      });
    }
    return { enabled: true, recent };
  }

  function collectProactivePkm(keywords) {
    try {
      const cfg = getCfg();
      const pkmCfg = cfg?.pkm && typeof cfg.pkm === 'object' && !Array.isArray(cfg.pkm) ? cfg.pkm : null;
      if (!pkmCfg || pkmCfg.enabled !== true || !Array.isArray(pkmCfg.allowlist) || !pkmCfg.allowlist.length) return null;
      if (!Array.isArray(keywords) || !keywords.length) return { enabled: true, hits: [] };
      const index = createPkmIndex({
        ...pkmCfg,
        enabled: true,
        indexDbPath: typeof pkmCfg.indexDbPath === 'string' && pkmCfg.indexDbPath ? pkmCfg.indexDbPath : path.join(getStateDir(), 'pkm-index.db'),
      });
      try {
        const hits = [];
        const seen = new Set();
        for (const query of keywords.slice(0, 3)) {
          const result = index.search({ query, limit: 3 });
          if (!result?.ok || !Array.isArray(result.items)) continue;
          for (const item of result.items) {
            const refId = String(item?.refId ?? item?.id ?? item?.ref_id ?? '');
            if (!refId || seen.has(refId)) continue;
            seen.add(refId);
            hits.push({
              refId,
              relPath: String(item?.relPath ?? item?.rel_path ?? ''),
              heading: String(item?.heading ?? ''),
              snippet: String(item?.snippet ?? ''),
            });
            if (hits.length >= 5) break;
          }
          if (hits.length >= 5) break;
        }
        return { enabled: true, hits };
      } finally {
        try { index.close(); } catch { /* ignore */ }
      }
    } catch { return null; }
  }

  // 零显卡轻量语音：懒创建，仅本机试听；实例留在本闭包内，保证各 handler/夹具实例互相隔离。
  let liteTtsClient = null;
  function getLiteTtsClient() {
    if (!liteTtsClient) {
      const env = getProcessEnv() || {};
      const engine = String(env.WHALE_TTS_LITE_ENGINE || '').trim();
      liteTtsClient = createLiteTts(
        { engine: engine || TTS_LITE_DEFAULTS.engine },
        { onnxBin: String(env.WHALE_TTS_ONNX_BIN || '').trim() }
      );
    }
    return liteTtsClient;
  }

  return async function handlePersonalRequest({ req, url, readBody, sendJson }) {
    if (req.method === 'GET' && url.pathname === '/api/onboarding/status') {
      const cfg = getCfg();
      const status = { mode: getCurrentMode(), dshReady: Boolean(isDshReady()), snowluma: snowlumaHealthSnapshot() };
      const state = readOnboardingState(getStateDir());
      const detectedHint = {
        hasReadyLlm: Boolean(
          status.dshReady
          || cfg?.dsh?.baseUrl || cfg?.dsh?.apiKey || cfg?.dsh?.authToken || cfg?.dsh?.model
          || (Array.isArray(cfg?.providers) && cfg.providers.some((p) => p && (p.baseUrl || p.apiKeyEnv)))
        ),
      };
      const alreadyConfigured = isAlreadyConfigured({ cfg, status, detected: detectedHint });
      const shouldShowWizard = !(state.completed || state.dismissed || alreadyConfigured);
      sendJson({
        ok: true,
        presets: ONBOARDING_PRESETS,
        summary: buildOnboardingSummary({ cfg, status }),
        state,
        alreadyConfigured,
        shouldShowWizard,
        previewModeAvailable: true,
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/detect-models') {
      const body = await readBody(16 * 1024).catch(() => ({}));
      const detected = await detectLocalModels({
        cfg: getCfg(),
        ollamaBaseUrl: typeof body?.ollamaBaseUrl === 'string' ? body.ollamaBaseUrl : undefined,
        timeoutMs: 1500,
      });
      sendJson(detected);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/quick-value') {
      const body = await readBody(64 * 1024);
      const preview = await buildQuickValuePreview({
        homepageUrl: typeof body?.homepageUrl === 'string' ? body.homepageUrl : '',
        interests: Array.isArray(body?.interests) ? body.interests : [],
        githubOwner: typeof body?.githubOwner === 'string' ? body.githubOwner : '',
        mode: body?.mode === 'live' ? 'live' : 'preview',
      });
      if (!preview.ok) {
        sendJson(preview, 400);
        return true;
      }
      let savedKeywords = false;
      if (body?.save === true && preview.keywords.length > 0) {
        try {
          const cfgFile = path.join(getRoot(), 'config.json');
          const disk = readConfigObject(cfgFile);
          const sim = asPlainObject(disk.simulation);
          const life = asPlainObject(sim.lifeButler);
          const mods = asPlainObject(life.modules);
          const paper = asPlainObject(mods.paper);
          paper.keywords = [...preview.keywords].slice(0, 20);
          mods.paper = paper;
          life.modules = mods;
          sim.lifeButler = life;
          disk.simulation = sim;
          writeConfigFile(disk, { tag: 'onboarding-quick-value' });
          const cfg = getCfg();
          if (cfg && typeof cfg === 'object') {
            const cSim = asPlainObject(cfg.simulation);
            const cLife = asPlainObject(cSim.lifeButler);
            const cMods = asPlainObject(cLife.modules);
            cMods.paper = { ...asPlainObject(cMods.paper), keywords: [...paper.keywords] };
            cLife.modules = cMods;
            cSim.lifeButler = cLife;
            cfg.simulation = cSim;
          }
          savedKeywords = true;
        } catch (err) {
          sendJson({ ...preview, savedKeywords: false, saveError: String(err?.message || err) }, 500);
          return true;
        }
      }
      sendJson({ ...preview, savedKeywords });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/complete') {
      const body = await readBody(16 * 1024);
      const nextState = writeOnboardingState(getStateDir(), {
        ...(body?.completed !== undefined ? { completed: body.completed === true } : { completed: true }),
        ...(body?.dismissed !== undefined ? { dismissed: body.dismissed === true } : {}),
        ...(body?.previewMode !== undefined ? { previewMode: body.previewMode === true } : {}),
      });
      sendJson({ ok: true, state: nextState, shouldShowWizard: false });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/probe') {
      const body = await readBody();
      const kind = String(body.kind ?? '');
      if (kind === 'pkm') {
        sendJson(probePkmDirectory(body.dirPath));
        return true;
      }
      if (kind === 'calendar') {
        sendJson(probeCalendarSource({ kind: body.calendarKind || 'ics', url: body.url }));
        return true;
      }
      if (kind === 'mail') {
        sendJson(probeMailRule({ allowedRecipients: body.allowedRecipients, dailyLimit: body.dailyLimit }));
        return true;
      }
      if (kind === 'ollama') {
        const detected = await detectLocalModels({
          cfg: {},
          ollamaBaseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          timeoutMs: 1500,
        });
        sendJson({
          ok: detected.ollama.reachable,
          kind: 'ollama',
          ollama: detected.ollama,
          message: detected.ollama.reachable
            ? `本机 Ollama 可用，检测到 ${detected.ollama.models.length} 个模型`
            : '未检测到本机 Ollama（127.0.0.1:11434）',
        });
        return true;
      }
      if (kind === 'llm') {
        const detected = await detectLocalModels({ cfg: getCfg(), timeoutMs: 1500 });
        sendJson({
          ok: detected.hasReadyLlm || Boolean(isDshReady()),
          kind: 'llm',
          dshReady: Boolean(isDshReady()),
          hasReadyLlm: detected.hasReadyLlm,
          providersCount: detected.providers.length,
          message: isDshReady() ? 'DSH 思考引擎已就绪' : (detected.hasReadyLlm ? '已检测到可用模型提供方' : '暂未检测到可用模型'),
        });
        return true;
      }
      if (kind === 'qq') {
        const qq = snowlumaHealthSnapshot() || {};
        sendJson({
          ok: Boolean(qq.connected),
          kind: 'qq',
          connected: Boolean(qq.connected),
          message: qq.connected ? 'QQ 网关已连接' : 'QQ 网关未连接（免 QQ 预览/桌面模式仍可正常使用）',
        });
        return true;
      }
      if (kind === 'mobile-channel') {
        const check = validateMobileChannelConfig(body.config || body);
        sendJson({
          ok: check.ok,
          kind: 'mobile-channel',
          dryRun: true,
          ...(check.ok ? { provider: check.provider, endpointHost: check.endpointHost, message: '手机推送通道参数与白名单校验通过（纯干跑，未外发）' } : { code: check.code, message: check.message }),
        }, check.ok ? 200 : 400);
        return true;
      }
      sendJson({ ok: false, code: 'probe-kind-invalid', message: '不支持的试检类型' }, 400);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/preset') {
      const body = await readBody();
      const preset = getOnboardingPreset(String(body.presetId ?? ''));
      if (!preset) {
        sendJson({ ok: false, code: 'preset-not-found', error: '未知的预设场景' }, 400);
        return true;
      }
      const cfg = getCfg();
      const exampleCfg = readExampleConfigObject(getRoot());
      const referenceCfg = deepMergeConfig(exampleCfg, cfg);
      const result = validateConfigPatch(referenceCfg, preset.patch);
      if (!result.ok) {
        sendJson({ ok: false, code: 'preset-invalid', errors: result.errors }, 400);
        return true;
      }
      // 默认干跑预览：只有显式 dryRun === false 才真正落盘。
      if (body.dryRun !== false) {
        sendJson({
          ok: true,
          dryRun: true,
          presetId: preset.id,
          name: preset.name,
          changes: Object.entries(result.values).map(([key, value]) => ({ key, value })),
          cautions: preset.cautions
        });
        return true;
      }
      const onboardingConfigFile = path.join(getRoot(), 'config.json');
      let onboardingFile;
      try {
        onboardingFile = readConfigObject(onboardingConfigFile);
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
        return true;
      }
      const onboardingNext = applyConfigPatch(onboardingFile, result.values);
      onboardingNext.configVersion = CONFIG_VERSION;
      try {
        writeConfigFile(onboardingNext, { tag: 'onboarding' });
      } catch (error) {
        sendJson({ ok: false, error: `写入 config.json 失败：${error?.message ?? error}` }, 500);
        return true;
      }
      const onboardingNested = applyConfigPatch({}, result.values);
      const onboardingMerged = deepMergeConfig(cfg, onboardingNested);
      for (const key of Object.keys(cfg)) delete cfg[key];
      Object.assign(cfg, onboardingMerged);
      resyncFeatureSchedules(Object.keys(result.values));
      log(`控制台：开箱向导已应用预设「${preset.name}」${Object.keys(result.values).length} 项`);
      sendJson({ ok: true, dryRun: false, presetId: preset.id, applied: Object.keys(result.values) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/delegations/create') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, code: 'bad-request', error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      if (typeof body.goal !== 'string' || DELEGATION_CONTROL_RE.test(body.goal)) {
        sendJson({ ok: false, code: 'invalid-goal', error: '委托内容必须是 1–200 字且不含控制字符' }, 400);
        return true;
      }
      const goal = body.goal.trim();
      if (!goal || goal.length > 200) {
        sendJson({ ok: false, code: 'invalid-goal', error: '委托内容必须是 1–200 字且不含控制字符' }, 400);
        return true;
      }
      const now = Date.now();
      let targetAt = null;
      const hasTimeText = body.timeText !== undefined && body.timeText !== null && body.timeText !== '';
      if (hasTimeText) {
        if (typeof body.timeText !== 'string' || !body.timeText.trim()) {
          sendJson({ ok: false, code: 'invalid-time', error: '请填写有效的提醒时间' }, 400);
          return true;
        }
        const parsed = parseDelegationTime(body.timeText.trim(), now);
        if (!Number.isSafeInteger(parsed)) {
          sendJson({ ok: false, code: 'invalid-time', error: '时间格式无效，请使用例如“明天 09:00”或“30分钟后”' }, 400);
          return true;
        }
        targetAt = parsed;
      } else if (body.nextCheckAt !== undefined && body.nextCheckAt !== null) {
        const raw = body.nextCheckAt;
        if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || !Number.isSafeInteger(raw)) {
          sendJson({ ok: false, code: 'invalid-time', error: 'nextCheckAt 必须是有限整数时间戳' }, 400);
          return true;
        }
        targetAt = raw;
      }
      if (!Number.isSafeInteger(targetAt) || targetAt < now + 30_000 || targetAt > now + 365 * 86400_000) {
        sendJson({ ok: false, code: 'invalid-time', error: '提醒时间必须在当前时间 30 秒后至 365 天内' }, 400);
        return true;
      }
      const ownerCommitments = getOwnerCommitments?.();
      const taskService = ownerCommitments?.tasks;
      if (!taskService || typeof taskService.create !== 'function') {
        sendJson({ ok: false, code: 'commitments-unavailable', error: '委托服务尚未就绪，请稍后重试' }, 503);
        return true;
      }
      const cfg = getCfg() || {};
      const ownerQQ = String(cfg.ownerQQ ?? '').trim();
      if (!/^[1-9]\d*$/.test(ownerQQ)) {
        sendJson({ ok: false, code: 'owner-unavailable', error: '尚未配置合法的管理员 QQ' }, 503);
        return true;
      }
      let created;
      try {
        created = taskService.create({
          owner: 'owner:' + ownerQQ,
          target_session: 'private:' + ownerQQ,
          goal,
          next_check_at: targetAt,
          authorization: { explicit: true, granted_by: 'user', scope: 'this_item', source: 'desktop_console', granted_at: now },
        });
      } catch (error) {
        log(`控制台：创建委托失败：${error?.message ?? error}`);
        sendJson({ ok: false, code: 'create-failed', error: '创建委托失败，请稍后重试' }, 503);
        return true;
      }
      if (created?.created !== true && !(created?.reason === 'duplicate' && created?.commitment?.id)) {
        sendJson({ ok: false, code: String(created?.reason || 'create-failed'), error: '委托未能创建，请核对内容与时间' }, 400);
        return true;
      }
      const id = String(created?.commitment?.id || '');
      if (!id) {
        sendJson({ ok: false, code: 'create-failed', error: '委托创建回执无效' }, 503);
        return true;
      }
      sendJson({
        ok: true,
        id,
        goal,
        nextCheckAt: Number.isFinite(created?.commitment?.next_check_at) ? created.commitment.next_check_at : targetAt,
        requestedNextCheckAt: targetAt,
        warnings: Array.isArray(created?.warnings) ? created.warnings : [],
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/save') {
      const body = await readBody(64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson({ ok: false, code: 'bad-request', error: '请求体必须是 JSON 对象' }, 400);
        return true;
      }
      const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
      if (!['pkm', 'calendar', 'mail'].includes(kind)) {
        sendJson({ ok: false, code: 'onboarding-kind-invalid', error: '不支持的保存类型' }, 400);
        return true;
      }
      let probe;
      let resolvedPkmPath = '';
      let calendarUrl = '';
      let normalizedRecipients = [];
      let dailyLimit;
      if (kind === 'pkm') {
        probe = probePkmDirectory(body.dirPath);
        if (!probe || probe.ok !== true) {
          sendJson({ ok: false, code: probe?.code || 'probe-failed', error: probe?.message || '目录试检未通过，未保存' }, 400);
          return true;
        }
        resolvedPkmPath = resolvePkmPath(body.dirPath);
        if (!resolvedPkmPath) {
          sendJson({ ok: false, code: 'pkm-path-invalid', error: '目录路径无效，未保存' }, 400);
          return true;
        }
      } else if (kind === 'calendar') {
        calendarUrl = typeof body.url === 'string' ? body.url.trim() : '';
        probe = probeCalendarSource({ kind: body.calendarKind || 'ics', url: body.url });
        if (!probe || probe.ok !== true) {
          sendJson({ ok: false, code: probe?.code || 'probe-failed', error: probe?.message || '日历源试检未通过，未保存' }, 400);
          return true;
        }
      } else {
        probe = probeMailRule({ allowedRecipients: body.allowedRecipients, dailyLimit: body.dailyLimit });
        if (!probe || probe.ok !== true) {
          sendJson({ ok: false, code: probe?.code || 'probe-failed', error: probe?.message || '邮件规则试检未通过，未保存' }, 400);
          return true;
        }
        normalizedRecipients = normalizeMailRecipients(body.allowedRecipients);
        dailyLimit = probe.dailyLimit;
      }
      const configFile = path.join(getRoot(), 'config.json');
      let file;
      try {
        file = readConfigObject(configFile);
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
        return true;
      }
      let applied = [];
      let note = '';
      if (kind === 'pkm') {
        const previousPkm = asPlainObject(file.pkm);
        const allowlist = [];
        const seen = new Set();
        for (const item of [...(Array.isArray(previousPkm.allowlist) ? previousPkm.allowlist : []), resolvedPkmPath]) {
          const value = typeof item === 'string' ? item.trim() : '';
          if (!value || seen.has(value)) continue;
          seen.add(value);
          allowlist.push(value);
        }
        file.pkm = { ...previousPkm, enabled: true, allowlist };
        applied = ['pkm.enabled', 'pkm.allowlist'];
        note = '已保存并启用本地知识库目录（试检通过），其余配置保持不变。';
      } else if (kind === 'calendar') {
        const previousSimulation = asPlainObject(file.simulation);
        const previousLife = asPlainObject(previousSimulation.lifeButler);
        const previousAdapters = asPlainObject(previousLife.adapters);
        const previousModules = asPlainObject(previousLife.modules);
        file.simulation = {
          ...previousSimulation,
          lifeButler: {
            ...previousLife,
            enabled: true,
            adapters: {
              ...previousAdapters,
              'calendar-ics': { ...asPlainObject(previousAdapters['calendar-ics']), enabled: true, url: calendarUrl },
            },
            modules: {
              ...previousModules,
              calendarMorning: { ...asPlainObject(previousModules.calendarMorning), enabled: true, url: calendarUrl },
            },
          },
        };
        applied = ['simulation.lifeButler.enabled', 'simulation.lifeButler.adapters.calendar-ics', 'simulation.lifeButler.modules.calendarMorning'];
        note = '已保存并启用日历源（试检通过），生活管家排程已同步刷新。';
      } else {
        file.mailSend = {
          ...asPlainObject(file.mailSend),
          allowedRecipients: [...normalizedRecipients],
          dailyLimit,
        };
        applied = ['mailSend.allowedRecipients', 'mailSend.dailyLimit'];
        note = '已保存收件白名单与每日上限；邮件发送开关仍默认关闭，需在设置中另行显式开启。';
      }
      try {
        writeConfigFile(file, { tag: 'onboarding-save' });
      } catch (error) {
        sendJson({ ok: false, error: `写入 config.json 失败：${error?.message ?? error}` }, 500);
        return true;
      }
      const cfg = getCfg() || {};
      if (kind === 'pkm') {
        cfg.pkm = { ...asPlainObject(cfg.pkm), enabled: true, allowlist: [...file.pkm.allowlist] };
      } else if (kind === 'calendar') {
        const currentSimulation = asPlainObject(cfg.simulation);
        const currentLife = asPlainObject(currentSimulation.lifeButler);
        const currentAdapters = asPlainObject(currentLife.adapters);
        const currentModules = asPlainObject(currentLife.modules);
        cfg.simulation = {
          ...currentSimulation,
          lifeButler: {
            ...currentLife,
            enabled: true,
            adapters: {
              ...currentAdapters,
              'calendar-ics': { ...asPlainObject(currentAdapters['calendar-ics']), enabled: true, url: calendarUrl },
            },
            modules: {
              ...currentModules,
              calendarMorning: { ...asPlainObject(currentModules.calendarMorning), enabled: true, url: calendarUrl },
            },
          },
        };
        try { resyncFeatureSchedules(['simulation.lifeButler']); } catch (error) {
          log(`控制台：向导保存后刷新生活管家排程失败：${error?.message ?? error}`);
        }
      } else {
        cfg.mailSend = { ...asPlainObject(cfg.mailSend), allowedRecipients: [...normalizedRecipients], dailyLimit };
      }
      sendJson({ ok: true, kind, applied, note });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/brief/proactive') {
      const nowMs = Date.now();
      const briefInput = { now: nowMs, quietActive: false, agenda: null, commitments: null, mail: null, papers: null, pkm: null };
      try { briefInput.quietActive = isNightQuietNow(new Date(nowMs)) === true; } catch { /* 静默状态不可读时按 false 处理 */ }
      try { briefInput.agenda = collectProactiveAgenda(nowMs); } catch { briefInput.agenda = null; }
      try { briefInput.commitments = collectProactiveCommitments(nowMs); } catch { briefInput.commitments = null; }
      try { briefInput.mail = collectProactiveMail(nowMs); } catch { briefInput.mail = null; }
      try { briefInput.papers = collectProactivePapers(); } catch { briefInput.papers = null; }
      try {
        const keywords = selectPkmKeywords({ commitments: briefInput.commitments, papers: briefInput.papers });
        briefInput.pkm = collectProactivePkm(keywords);
      } catch { briefInput.pkm = null; }
      sendJson(buildProactiveBrief(briefInput));
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/doc/extract') {
      const body = await readBody(3 * 1024 * 1024);
      const result = extractDocument(body);
      sendJson(result, result.ok ? 200 : 400);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/media/sanitize-image') {
      const body = await readBody(3 * 1024 * 1024);
      const result = sanitizeImageBuffer(body);
      sendJson(result, result.ok ? 200 : 400);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/voice/lite/status') {
      sendJson(getLiteTtsClient().status());
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/voice/lite/preview') {
      const body = await readBody();
      const result = await getLiteTtsClient().synthesize({
        text: typeof body.text === 'string' ? body.text : '',
        mood: typeof body.mood === 'string' ? body.mood : '',
        rate: body.rate
      });
      const status = result.ok ? 200
        : (result.code === 'tts-lite-empty' || result.code === 'tts-lite-too-long') ? 400 : 503;
      sendJson(result, status);
      return true;
    }
    return false;
  };
}
