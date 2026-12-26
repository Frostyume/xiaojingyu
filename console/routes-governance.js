// 信任治理与主权工具控制台路由：单实例状态 / .whale 头查验 / 行动台账与急停 / 微技能干跑沙箱。
// 遵循 routes-personal.js 相同的 deps 可覆写模式；全部路由位于控制台强鉴权之后（/api/* 必带令牌）。
import { createFeishuAdapter as defaultCreateFeishuAdapter } from '../channels/feishu/index.js';
import { inspectWhaleBundleHeader as defaultInspectWhaleBundleHeader } from '../runtime/kernel/memory-sovereignty.js';
import { createActionLedger as defaultCreateActionLedger } from '../runtime/kernel/action-envelope.js';
import {
  compileMicroSkill as defaultCompileMicroSkill,
  dryRunMicroSkill as defaultDryRunMicroSkill,
} from '../runtime/kernel/skill-studio.js';

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createGovernanceRouteHandler(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const pick = (name, fallback) => (source[name] !== undefined && source[name] !== null ? source[name] : fallback);
  const createFeishuAdapter = pick('createFeishuAdapter', defaultCreateFeishuAdapter);
  const inspectWhaleBundleHeader = pick('inspectWhaleBundleHeader', defaultInspectWhaleBundleHeader);
  const createActionLedger = pick('createActionLedger', defaultCreateActionLedger);
  const compileMicroSkill = pick('compileMicroSkill', defaultCompileMicroSkill);
  const dryRunMicroSkill = pick('dryRunMicroSkill', defaultDryRunMicroSkill);
  const callback = (name, fallback) => (typeof source[name] === 'function' ? source[name] : fallback);
  const getCfg = callback('getCfg', () => ({}));
  const getActionLedger = callback('getActionLedger', () => null);
  const getProviderSummary = callback('getProviderSummary', () => []);
  const getInstanceLockInfo = callback('getInstanceLockInfo', () => null);
  const getDailyTokenCost = callback('getDailyTokenCost', () => 0);
  const getDailyTokenUsage = typeof source.getDailyTokenUsage === 'function' ? source.getDailyTokenUsage : null;
  const getTokenLedgerSummary = callback('getTokenLedgerSummary', () => null);
  const getTokenGovernor = callback('getTokenGovernor', () => null);
  const skillToolRunner = typeof source.skillToolRunner === 'function' ? source.skillToolRunner : null;

  // 台账实例闭包内懒创建：优先用宿主注入；否则建内存台账（绝不往 state/ 写任何文件）。
  let ledgerClient = null;
  const getLedger = () => {
    if (ledgerClient) return ledgerClient;
    const provided = getActionLedger();
    if (provided && typeof provided.buildDailyReceipt === 'function') {
      ledgerClient = provided;
      return ledgerClient;
    }
    ledgerClient = createActionLedger({ dbPath: ':memory:' });
    return ledgerClient;
  };

  // 纯内存安全只读桩：干跑沙箱默认工具实现，绝不执行任何真实读写或外网请求。
  const defaultSafeStubRunner = async (tool) => ({ ok: true, stub: true, tool });

  // Feishu adapter 按配置签名单例化：状态页每次刷新都 new 一个 adapter 会反复重建内部
  // 去重/限额表；配置没变就复用同一个实例。未启用时明确标注「未接线/规划中」。
  let feishuClient = null;
  let feishuCfgKey = null;
  const feishuStatusFor = () => {
    let cfg = null;
    try { cfg = getCfg(); } catch { cfg = null; }
    const channels = cfg && typeof cfg === 'object' && cfg.channels && typeof cfg.channels === 'object' ? cfg.channels : {};
    const feishuCfg = channels.feishu && typeof channels.feishu === 'object' && !Array.isArray(channels.feishu) ? channels.feishu : {};
    const unplanned = { ok: true, id: 'feishu', enabled: false, note: '飞书通道未接线（规划中）：当前仅干跑占位，不会真实外发' };
    try {
      const key = JSON.stringify(feishuCfg);
      if (!feishuClient || feishuCfgKey !== key) {
        feishuClient = createFeishuAdapter(feishuCfg);
        feishuCfgKey = key;
      }
      const status = feishuClient.status();
      const base = status && typeof status === 'object' ? status : { ok: true, id: 'feishu' };
      return base.enabled === true ? base : { ...base, note: unplanned.note };
    } catch {
      return unplanned;
    }
  };

  return async function handleGovernanceRequest({ req, url, readBody, sendJson }) {
    const method = req.method;
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/api/governance/token-bill') {
      const ledger = getLedger();
      const rawDay = url.searchParams.get('day');
      const day = rawDay === null || rawDay === '' ? ledger.dayKey() : String(rawDay).trim();
      if (!DAY_KEY_RE.test(day)) {
        sendJson({ ok: false, error: 'day 必须是 YYYY-MM-DD 格式' }, 400);
        return true;
      }
      const daily = getDailyTokenUsage ? (() => { try { return getDailyTokenUsage(day); } catch { return null; } })() : null;
      const summary = daily ? null : (() => { try { return getTokenLedgerSummary(); } catch { return null; } })();
      const srcTotals = daily || summary?.totals || summary || {};
      const buckets = srcTotals?.buckets && typeof srcTotals.buckets === 'object' ? srcTotals.buckets : srcTotals;
      const promptTokens = Number(
        srcTotals.promptTokens ?? srcTotals.inputTokens ?? srcTotals.prompt ??
        ((Number(buckets.cacheMiss) || 0) + (Number(buckets.cacheHit) || 0) + (Number(buckets.cacheWrite) || 0))
      ) || 0;
      const completionTokens = Number(
        srcTotals.completionTokens ?? srcTotals.outputTokens ?? srcTotals.completion ?? buckets.output ?? 0
      ) || 0;
      const totalTokens = Number(srcTotals.totalTokens ?? (promptTokens + completionTokens)) || 0;
      let estimatedCostCny = Number(srcTotals.cost ?? 0) || 0;
      let scope = daily ? 'daily' : (summary ? 'lifetime' : 'daily');
      if (!daily && estimatedCostCny <= 0) {
        try {
          const fallbackCost = Number(getDailyTokenCost(day));
          if (Number.isFinite(fallbackCost) && fallbackCost > 0) {
            estimatedCostCny = fallbackCost;
            scope = 'daily';
          }
        } catch { estimatedCostCny = 0; }
      }
      const gov = (() => { try { return getTokenGovernor() || {}; } catch { return {}; } })();
      const mailSummaryCacheHits = Number(gov.mailSummaryCacheHits ?? gov.byReason?.['mail-summary-cache'] ?? 0) || 0;
      sendJson({
        ok: true,
        dayKey: day,
        actualUsage: {
          scope,
          promptTokens,
          completionTokens,
          totalTokens,
          estimatedCostCny: Number(estimatedCostCny.toFixed(6)),
          source: daily ? 'token-ledger-daily' : (summary ? 'token-ledger-lifetime' : (estimatedCostCny > 0 ? 'daily-cost-fallback' : 'no-usage-recorded')),
        },
        savedByLocal: {
          deterministicCommands: Number(gov.deterministicCommands) || 0,
          zeroTokenSyncs: Number(gov.zeroTokenSyncs) || 0,
          skippedIdleLlmCalls: Number(gov.skippedIdleLlmCalls) || 0,
          mailSummaryCacheHits,
          estimatedTokensAvoided: Number(gov.estimatedTokensSaved ?? gov.estimatedTokensAvoided) || 0,
        },
        disclaimer: scope === 'lifetime'
          ? 'actualUsage 当前为账本全周期累计值（scope=lifetime），请勿等同单日实扣；savedByLocal 为确定性快路径、空转跳过与缓存命中估算的避免消耗量。'
          : 'actualUsage 来自本机指定日期（scope=daily）真实用量账本；savedByLocal 为确定性快路径、空转跳过与缓存命中估算的避免消耗量，不等同于模型平台账单实扣减免。',
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/governance/status') {
      const ledger = getLedger();
      let emergencyStop = false;
      try { emergencyStop = ledger.isEmergencyStop() === true; } catch { emergencyStop = false; }
      let providers = [];
      try {
        const summary = getProviderSummary();
        providers = Array.isArray(summary) ? summary : [];
      } catch { providers = []; }
      let instanceLock = null;
      try { instanceLock = getInstanceLockInfo(); } catch { instanceLock = null; }
      let tokenGovernor = null;
      try { tokenGovernor = getTokenGovernor() ?? null; } catch { tokenGovernor = null; }
      sendJson({
        ok: true,
        feishu: feishuStatusFor(),
        providers,
        emergencyStop,
        instanceLock: instanceLock ?? null,
        tokenGovernor,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/governance/memory/inspect-bundle') {
      const body = await readBody(1024 * 1024);
      const base64 = body && typeof body === 'object' && typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
      if (!base64) {
        sendJson({ ok: false, code: 'bundle-invalid' }, 400);
        return true;
      }
      // 只读查验 .whale 元数据头：绝不解密、绝不写盘。兼容二进制主权包与桌面对话加密归档（whale-desktop JSON）。
      const rawBuf = Buffer.from(base64, 'base64');
      let inspected = inspectWhaleBundleHeader(rawBuf);
      if (!inspected || inspected.ok !== true) {
        try {
          const text = rawBuf.toString('utf8');
          if (text.trimStart().startsWith('{')) {
            const parsed = JSON.parse(text);
            const hasUnsafe = k => Object.prototype.hasOwnProperty.call(parsed, k);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
                !hasUnsafe('__proto__') && !hasUnsafe('constructor') && !hasUnsafe('prototype') &&
                parsed.format === 'whale-desktop') {
              inspected = {
                ok: true,
                header: {
                  format: 'whale-desktop',
                  kind: 'desktop-chat-archive',
                  version: Number.isSafeInteger(parsed.version) ? parsed.version : 1,
                  exportedAt: Number.isFinite(Number(parsed.exportedAt)) ? Number(parsed.exportedAt) : 0,
                  cipher: typeof parsed.cipher === 'string' && parsed.cipher ? parsed.cipher : 'aes-256-gcm',
                  kdf: {
                    alg: typeof parsed.kdf === 'string' && parsed.kdf ? parsed.kdf : 'PBKDF2-SHA256',
                    N: Number.isSafeInteger(parsed.iterations) ? parsed.iterations : 0,
                    r: 0,
                    p: 0,
                  },
                  counts: { memories: 0, relationships: 0, preferences: 0 },
                },
              };
            }
          }
        } catch { /* 非 JSON 或结构不合法时保持原错误返回 */ }
      }
      sendJson(inspected, inspected && inspected.ok === true ? 200 : 400);
      return true;
    }

    if (method === 'GET' && pathname === '/api/governance/audit/receipt') {
      const ledger = getLedger();
      const day = url.searchParams.get('day') || ledger.dayKey();
      if (!DAY_KEY_RE.test(day)) {
        sendJson({ ok: false, error: 'day 必须是 YYYY-MM-DD 格式' }, 400);
        return true;
      }
      const format = url.searchParams.get('format') || 'json';
      if (format === 'csv') {
        sendJson({ ok: true, format: 'csv', dayKey: day, csv: ledger.exportReceiptCsv(day) });
        return true;
      }
      let extraTokenCostCny = 0;
      try {
        const rawCost = Number(getDailyTokenCost(day));
        if (Number.isFinite(rawCost) && rawCost > 0) extraTokenCostCny = rawCost;
      } catch { extraTokenCostCny = 0; }
      sendJson(ledger.buildDailyReceipt({ dayKey: day, extraTokenCostCny }));
      return true;
    }

    if (method === 'POST' && pathname === '/api/governance/audit/emergency-stop') {
      const body = await readBody();
      if (!body || typeof body !== 'object' || typeof body.active !== 'boolean') {
        sendJson({ ok: false, error: 'active 必须是布尔值' }, 400);
        return true;
      }
      const ledger = getLedger();
      ledger.setEmergencyStop(body.active);
      sendJson({ ok: true, emergencyStop: ledger.isEmergencyStop() });
      return true;
    }

    if (method === 'POST' && pathname === '/api/governance/skills/dry-run') {
      const body = await readBody();
      let spec = body && typeof body === 'object' && !Array.isArray(body) ? body.spec : undefined;
      // 跨 realm（VM 夹具等）传入的普通对象在宿主 realm 的纯对象判定下会被误判；规整为宿主 realm 纯数据后再校验。
      if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        try { spec = JSON.parse(JSON.stringify(spec)); } catch { /* 保持原样交给校验器拒绝 */ }
      }
      const compiled = compileMicroSkill(spec);
      if (!compiled || compiled.ok !== true || !compiled.plan) {
        sendJson(compiled && typeof compiled === 'object' ? compiled : { ok: false, code: 'skill-invalid-spec' }, 400);
        return true;
      }
      const ledger = getLedger();
      const runner = skillToolRunner ?? defaultSafeStubRunner;
      const dry = await dryRunMicroSkill(compiled.plan, { toolRunner: runner, actionLedger: ledger });
      const ok = Boolean(dry && dry.ok === true);
      sendJson({ ...dry, permissions: compiled.plan.permissions }, ok ? 200 : 400);
      return true;
    }

    return false;
  };
}
