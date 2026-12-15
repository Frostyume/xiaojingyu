// 预算与账本（按天、按会话）。
//
// 数据来源：DSH 的 provider usage（assistant/message 等事件），按 (session, turn, step, retry) 幂等落库。
// 预算单位是 **token 总量**（cacheHit 也算上下文规模）；费用由价目表估算，仅用于展示。
//
// 超预算时的策略由调用方决定：桥接默认只压制「非显式」唤醒（概率/任意消息/主动机会），
// @/引用/私聊/提问/关键词永远不被预算挡住 —— 钱可以省，被叫必回不能丢。

export function shanghaiDayKey(at = Date.now()) {
  const d = new Date(at + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function dayStartMs(at = Date.now()) {
  const shifted = at + 8 * 3600 * 1000;
  const d = new Date(shifted);
  const localMidnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0);
  return localMidnightUtc - 8 * 3600 * 1000;
}

function sampleCharge({ key, sessionId, turn, step, retry, model, provider, buckets, t: at, cost, tier, repairOf }) {
  return { key, sessionId, turn, step, retry, model, provider, at,
    tokensIn: buckets.cacheMiss + buckets.cacheHit + buckets.cacheWrite,
    tokensOut: buckets.output, cost, tier, replaceSample: true, repairOf };
}

const readCharge = (db, dedupe) => db.get('SELECT * FROM usage_ledger WHERE dedupe_key=?', dedupe);

// Both recovery checks and the writer use the same identity, old-value and time checks.
// The retry coordinate is part of dedupe_key, not a separate column.
function classifyCharge(row, { key, sessionId, turn, step, model, provider, tokensIn, tokensOut, cost, tier, at, repairOf }, verifyQuote = true) {
  if (!row) return 'missingCharges';
  if (row.session_id !== (sessionId || null) || row.turn !== turn || row.step !== step) return 'conflicts';
  if ((!key || row.key === key) && (!model || row.model === model) && (!provider || row.provider === provider)
      && row.tokens_in === tokensIn && row.tokens_out === tokensOut && row.created_at === at
      && (!verifyQuote || (row.cost === cost && row.tier === (tier || null)))) return 'matched';
  if (repairOf && row.created_at <= at && row.created_at === repairOf.at && row.key === (repairOf.key || null)
      && row.tokens_in === repairOf.input && row.tokens_out === repairOf.output) return 'replacements';
  return 'conflicts';
}

export class BudgetStore {
  constructor({ db, now = () => Date.now(), logger = () => {} } = {}) {
    if (!db) throw new Error('BudgetStore 需要 db');
    this.db = db;
    this.now = now;
    this.logger = logger;
  }

  recordSample(sample) {
    return this.record(sampleCharge(sample));
  }

  reviewSample(sample) {
    const { sessionId, turn, step, retry } = sample;
    const row = readCharge(this.db, [sessionId, turn, step, retry].join(':'));
    // A successful live correction carries only its original buckets and time.
    // A retry also preserves the quoted price, which must match exactly.
    return classifyCharge(row, sampleCharge(sample), sample.cost !== undefined);
  }

  record({ key = '', sessionId = '', turn = null, step = null, retry = null, model = '', provider = '', tokensIn = 0, tokensOut = 0, cost = 0, tier = '', at = null, dedupeKey = '', replaceSample = false, repairOf = undefined } = {}) {
    const atMs = at != null && Number.isFinite(Number(at)) ? Number(at) : this.now();
    const coord = value => value != null && String(value).trim() && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    const t = coord(turn), s = coord(step), r = coord(retry ?? 0);
    const dedupe = dedupeKey || (sessionId && t != null && s != null && r != null
      ? `${sessionId}:${t}:${s}:${r}` : '');
    // Only the ledger can authorize a replacement after folding retry and sequence.
    const conflict = replaceSample ? [
      'DO UPDATE SET key = COALESCE(excluded.key, usage_ledger.key),',
      'model = COALESCE(excluded.model, usage_ledger.model), provider = COALESCE(excluded.provider, usage_ledger.provider),',
      'tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out, cost = excluded.cost,',
      'tier = excluded.tier, created_at = excluded.created_at WHERE excluded.created_at >= usage_ledger.created_at',
      'AND usage_ledger.session_id IS excluded.session_id AND usage_ledger.turn IS excluded.turn AND usage_ledger.step IS excluded.step'
    ].join(' ') : 'DO NOTHING';
    if (!dedupe) return false;
    try {
      const input = Math.max(0, Number(tokensIn) || 0), output = Math.max(0, Number(tokensOut) || 0);
      const amount = Math.max(0, Number(cost) || 0);
      const values = [key || null, sessionId || null, t, s,
        model || null, provider || null,
        input, output, amount, tier || null, dedupe, atMs];
      const write = () => this.db.run(
        `INSERT INTO usage_ledger(key, session_id, turn, step, model, provider, tokens_in, tokens_out, cost, tier, dedupe_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) ${conflict}`, ...values
      );
      if (!replaceSample) return write().changes > 0;
      // The journal may retire a pending charge only after verifying the
      // persisted result. A trigger can discard the row after a successful SQL write.
      const charge = { key, sessionId, turn: t, step: s, model, provider,
        tokensIn: input, tokensOut: output, cost: amount, tier, at: atMs, repairOf };
      const compare = () => classifyCharge(readCharge(this.db, dedupe), charge);
      return this.db.transaction(() => {
        if (repairOf !== undefined) {
          const state = compare();
          if (state === 'matched') return true;
          if (state === 'conflicts') return false;
        }
        if (write().changes !== 1 || compare() !== 'matched') throw new Error('预算记录未能核实');
        return true;
      });
    } catch {
      if (repairOf === undefined) this.logger('预算记录尚未确认，请检查用量账本');
      return false;
    }
  }

  usageSince(since, { key = '', until = null } = {}) {
    const filters = ['created_at >= ?'];
    const args = [since];
    if (until != null) { filters.push('created_at < ?'); args.push(until); }
    if (key) { filters.push('key = ?'); args.push(key); }
    const row = this.db.get(
      'SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens, COALESCE(SUM(cost), 0) AS cost, ' +
      'COUNT(DISTINCT CASE WHEN session_id IS NULL OR turn IS NULL THEN id ELSE json_array(session_id,turn) END) AS turns, ' +
      'COUNT(*) AS steps FROM usage_ledger WHERE ' + filters.join(' AND '), ...args
    );
    return { tokens: Number(row?.tokens ?? 0), cost: Number(row?.cost ?? 0), turns: Number(row?.turns ?? 0), steps: Number(row?.steps ?? 0) };
  }

  dayUsage({ key = '', at = null } = {}) {
    const atMs = at != null && Number.isFinite(Number(at)) ? Number(at) : this.now();
    const start = dayStartMs(atMs);
    return { day: shanghaiDayKey(atMs), ...this.usageSince(start, { key, until: start + 86400000 }) };
  }

  /**
   * @param {string} key
   * @param {{dailyTokensPerKey?:number,dailyTokensGlobal?:number}} limits 0 = 不限
   * @returns {{allowed:boolean, scope:'', used:number, limit:number, day:string, globalUsed:number}}
   */
  check(key, limits = {}) {
    const at = this.now();
    const day = shanghaiDayKey(at);
    const keyLimit = Math.max(0, Number(limits.dailyTokensPerKey) || 0);
    const globalLimit = Math.max(0, Number(limits.dailyTokensGlobal) || 0);
    const own = this.dayUsage({ key, at });
    const global = this.dayUsage({ at });
    if (keyLimit > 0 && own.tokens >= keyLimit) {
      return { allowed: false, scope: 'key', used: own.tokens, limit: keyLimit, day, globalUsed: global.tokens };
    }
    if (globalLimit > 0 && global.tokens >= globalLimit) {
      return { allowed: false, scope: 'global', used: global.tokens, limit: globalLimit, day, globalUsed: global.tokens };
    }
    return { allowed: true, scope: '', used: own.tokens, limit: keyLimit, day, globalUsed: global.tokens };
  }

  stats() {
    const day = this.dayUsage();
    return { day: day.day, tokens: day.tokens, cost: Number(day.cost.toFixed(6)), turns: day.turns, steps: day.steps };
  }

  recent({ limit = 20 } = {}) {
    return this.db.all(
      'SELECT key, session_id, model, provider, tokens_in, tokens_out, cost, tier, created_at FROM usage_ledger ORDER BY created_at DESC, id DESC LIMIT ?',
      Math.min(200, Math.max(1, Number(limit) || 20))
    ).map((r) => ({
      key: r.key,
      sessionId: r.session_id,
      model: r.model,
      provider: r.provider,
      tokensIn: Number(r.tokens_in),
      tokensOut: Number(r.tokens_out),
      cost: Number(r.cost),
      tier: r.tier,
      at: Number(r.created_at)
    }));
  }
}
