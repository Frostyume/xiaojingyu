// 控制台个人助理路由（从 app/whale.js 迁出）：开箱向导 / 跨源主动简报 / 文档与图片净化 / 零显卡轻量语音。
// 零行为变化：URL、状态码、响应体与配置读取写法与原 bridge.js 逐字一致；未命中时立即返回 false。
import path from 'node:path';
import {
  ONBOARDING_PRESETS as defaultOnboardingPresets,
  getOnboardingPreset as defaultGetOnboardingPreset,
  probePkmDirectory as defaultProbePkmDirectory,
  probeCalendarSource as defaultProbeCalendarSource,
  probeMailRule as defaultProbeMailRule,
  buildOnboardingSummary as defaultBuildOnboardingSummary,
} from '../runtime/kernel/onboarding.js';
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

  // ── 跨源主动简报：只读采集。每路独立 try/catch，未开启/报错降级为 null → unconfigured ──
  function collectProactiveAgenda(now) {
    const cfg = getCfg();
    const summary = getOwnerCommitments()?.summary?.() ?? null;
    const counts = summary?.agenda;
    if (!counts || !counts.today) return null;
    let intervals = [];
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
      sendJson({
        ok: true,
        presets: ONBOARDING_PRESETS,
        summary: buildOnboardingSummary({
          cfg,
          status: { mode: getCurrentMode(), dshReady: Boolean(isDshReady()), snowluma: snowlumaHealthSnapshot() }
        })
      });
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
      const result = validateConfigPatch(cfg, preset.patch);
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
