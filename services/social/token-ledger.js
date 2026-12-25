// Token 用量账本：把 DSH 会话事件里的 provider usage 落成「按会话 × 按回合」的可查明细，
// 并在读取时用价目表折算成金额。
//
// 为什么这样设计（三条约束决定了实现形态）：
//
// 1. **权威总量来自 DSH 的 tokenUsage 投影，不来自桥接自己累加。**
//    `session/follow` 的 snapshot 帧带 `projections.values.tokenUsage`，是**整条会话日志**的
//    累计桶（含桥接启动之前的历史）。桥接只补「基线之后」的增量，所以总量是精确的，
//    不需要重放全部历史。
//
// 2. **逐轮明细靠事件折叠，且必须幂等。**
//    snapshot 帧的 `records` 是最多 maxMessages 条历史事件，重连时会**重新下发**；
//    因此同一 (session, turn, step, retry) 的采样必须「后到覆盖先到」，而不是累加。
//    这与 DSH `dsh-token-meter` 的 tokenUsage 折叠语义一致：
//      - `assistant/message` / `assistant/attempt` 带 usage 时，同 (turn, step) 覆盖上一次采样；
//      - `llm/retry-started` 结束该覆盖作用域，于是重试的第二次请求**另算一次**（retry 轴 +1）。
//
// 3. **不能把唯一副本放在会被重连清空的内存里。**
//    `pumpMux` 的 finally 会清掉所有 per-turn Map（否则重连后回复会重复累加）。
//    所以每条采样一到就 append 到 JSONL 日志，内存只是它的投影。
//
// 存储：`state/token-usage.jsonl`。除累计、明细和淘汰汇总外，保留预算待补记和补记确认。
//   {"k":"base", t, sid, key, seq, model, provider, b:{cacheMiss,cacheHit,cacheWrite,output,reasoning}}
//   {"k":"turn", t, sid, key, seq, turn, step, retry, model, provider, b:{...}}
// 行数超过上限时按内存态重写（自动去重 + 丢弃被覆盖的旧采样）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_PRICE_TABLE,
  ZERO_BUCKETS,
  addBuckets,
  costOfBuckets,
  isPeakAt,
  normalizeUsage,
  priceUsage,
  ratesAt,
  totalTokensOf
} from './model-prices.js';

function budgetSample({ sid, t, key, turn, step, retry, seq, model, provider, b, budget }, repair) {
  return { sessionId: sid, t, key, turn, step, retry, seq, model, provider,
    buckets: { ...b }, cost: budget.cost, tier: budget.tier,
    repairOf: repair ? budget.previous ?? null : undefined };
}

const hasBudget = row => row.budget !== undefined || (typeof row.k === 'string' && row.k.startsWith('budget-'));
const isCount = n => Number.isSafeInteger(n) && n >= 0;
const validBuckets = b => ['cacheMiss', 'cacheHit', 'cacheWrite', 'output'].every(k => isCount(b?.[k]))
  && (b.reasoning === undefined || isCount(b.reasoning)) && isCount(totalTokensOf(b));

function replayBudget(row, pending, receipts) {
  const { sid, turn, step, retry, budget } = row;
  if (typeof sid !== 'string' || !sid || ![turn, step, retry].every(isCount)) return false;
  const sk = sampleKeyOf(sid, turn, step, retry);
  if (row.k === 'budget-saved') {
    if (Object.keys(row).some(k => !['k', 'sid', 'turn', 'step', 'retry'].includes(k))) return false;
    receipts?.set(sk, pending.get(sk));
    pending.delete(sk);
    return true;
  }
  if (!['turn', 'budget-pending'].includes(row.k) || !Number.isSafeInteger(row.t) || row.t < 1
      || !Number.isFinite(row.seq) || ![row.key, row.model, row.provider].every(v => v == null || typeof v === 'string')
      || !validBuckets(row.b) || !(totalTokensOf(row.b) > 0)) return false;
  const prior = pending.get(sk);
  if (prior && prior.seq >= 0 && prior.seq >= row.seq) return false;
  if (row.k === 'turn' && budget === 'saved') {
    receipts?.set(sk, row);
    pending.delete(sk);
    return true;
  }
  if (!budget || !Number.isFinite(budget.cost) || budget.cost < 0 || !['peak', 'off'].includes(budget.tier)) return false;
  const old = budget.previous;
  if (old !== undefined && (!old || !Number.isSafeInteger(old.at) || old.at < 1
      || (old.key != null && typeof old.key !== 'string') || !isCount(old.input) || !isCount(old.output))) return false;
  receipts?.delete(sk);
  pending.set(sk, row);
  return true;
}

// No ledger creation, append, compaction or retry while inspecting an isolated copy.
export function inspectUsageJournal(raw, compare) {
  const pending = new Map(), receipts = new Map();
  const result = { confirmedReceipts: 0, unverifiedReceipts: 0, pendingBudget: 0, invalidBudget: 0, droppedLines: 0,
    missingCharges: 0, matched: 0, replacements: 0, conflicts: 0 };
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { result.droppedLines++; continue; }
    if (row && hasBudget(row)) {
      if (!replayBudget(row, pending, receipts)) result.invalidBudget++;
    } else if (!row || !['base', 'turn', 'evict'].includes(row.k) || typeof row.sid !== 'string' || !row.sid
        || !validBuckets(row.b) || (row.k === 'turn' && ![row.turn, row.step, row.retry ?? 0].every(isCount))) {
      result.droppedLines++;
    } else if (receipts.size && row.k === 'turn') {
      // A subsequent ordinary sample supersedes this receipt. It may be a
      // display-only snapshot, so it cannot certify any charge on its own.
      const sk = sampleKeyOf(row.sid, row.turn, row.step, row.retry ?? 0);
      if (row.seq > receipts.get(sk)?.seq) receipts.delete(sk);
    }
  }
  for (const row of receipts.values()) {
    if (row && compare(budgetSample(row, true)) === 'matched') result.confirmedReceipts++;
    else result.unverifiedReceipts++;
  }
  result.pendingBudget = pending.size;
  for (const row of pending.values()) result[compare(budgetSample(row, true))]++;
  return result;
}

/** 采样键：同一回合同一步骤同一次重试只保留一条（后到覆盖先到）。 */
function sampleKeyOf(sessionId, turn, step, retry) {
  return `${sessionId}|${turn}|${step}|${retry}`;
}

/**
 * 走势图的桶宽阶梯（毫秒）与选择规则。
 *
 * 导出给离线 fixture 复用：控制台走势图的示例数据必须和生产用**同一套桶宽**，
 * 否则「近 7 天」在离线预览里和生产里会是两种粒度，预览就失去意义了
 * （这类两边各写一份常量的漂移，正是这次体检里反复出现的问题）。
 */
export const BUCKET_LADDER_MS = [
  5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000,
  60 * 60 * 1000, 2 * 60 * 60 * 1000, 3 * 60 * 60 * 1000,
  6 * 60 * 60 * 1000, 12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000, 2 * 24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000
];

/** 在不超过 maxBuckets 的前提下选最细的桶。 */
export function pickBucketMs(windowMs, maxBuckets) {
  for (const candidate of BUCKET_LADDER_MS) {
    if (windowMs / candidate <= maxBuckets) return candidate;
  }
  return BUCKET_LADDER_MS[BUCKET_LADDER_MS.length - 1];
}

/**
 * 从 assistant stream 记录里取最后一个 usage 采样。
 * 与 DSH `dsh-token-meter` 的 `lastAssistantStreamChunk(stream, 'usage')` 同义。
 */
export function usageFromStream(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i];
    if (chunk && typeof chunk === 'object' && chunk.usage !== undefined) return chunk.usage;
  }
  return undefined;
}

/**
 * 取一条会话事件携带的 provider usage（原始桶，未归一化）。
 * 与 DSH `usageOf(event)` 一致：assistant/message 优先用 data.usage，
 * 否则回落到 assistant/attempt / assistant/message 的 stream 尾部采样。
 */
export function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage;
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
  return usageFromStream(event.data?.stream);
}

/**
 * 建立一个 token 账本。
 * @param {object} options
 * @param {string} options.file           JSONL 落盘路径
 * @param {(msg: string, err?: unknown) => void} [options.log]
 * @param {object} [options.priceTable]   价目表（`resolvePriceTable()` 的结果）
 * @param {(sessionId: string) => (string|undefined)} [options.resolveKey] 运行期 sessionId → 会话 key 解析
 * @param {number} [options.maxLines]     日志行数上限，超出即压缩重写
 * @param {() => number} [options.now]
 */
export function createTokenLedger({
  file,
  log = () => {},
  priceTable = DEFAULT_PRICE_TABLE,
  resolveKey,
  onSample,
  maxLines = 20000,
  now = () => Date.now()
} = {}) {
  if (typeof file !== 'string' || !file) throw new Error('createTokenLedger: file is required');

  /** sessionId -> 最新一条投影基线 */
  const baselines = new Map();
  /** sampleKey -> 采样记录 */
  const samples = new Map();
  /** sessionId -> { turn, step, retry, seq }：重试轴，用于区分同一步骤的多次计费请求 */
  const retryAxis = new Map();
  // A reconnect window may begin after a retry marker. The per-session
  // cursor alone cannot identify attempts in earlier turns after restart.
  const savedRetries = new Map();
  function indexRetry(sample) {
    if (!(sample.retry > 0) || sample.seq < 0) return;
    const key = sampleKeyOf(sample.sessionId, sample.turn, sample.step, 0);
    const last = savedRetries.get(key);
    if (!last || last.seq <= sample.seq) savedRetries.set(key, sample);
  }
  /** sessionId -> 最近一次见到的会话 key（会话退役后仍可归属到原 QQ 会话） */
  const sessionKeys = new Map();
  /** sessionId -> 被淘汰（只剩累计值、无法再拆到某一轮）的采样汇总 */
  const evicted = new Map();
  let evictedDirty = false;
  /** sessionId -> 最近一次活动时间 */
  const sessionSeen = new Map();
  /** 落盘行数（含被覆盖的旧采样），用于决定何时压缩 */
  let journalLines = 0;
  let compactAfter = maxLines;
  let lastIngestAt = 0;
  let lastCompactedAt = 0;
  let droppedLines = 0;
  let needsNewline = false;

  // Folded samples and their daily budget are separate stores. Keep only
  // failed writes, including the original quote, across restart and eviction.
  const pendingBudget = new Map();
  let journalDirty = false;
  let unreadable = false;
  let invalidBudget = 0;

  function recordBudget(row, repair = false) {
    try { return onSample(budgetSample(row, repair)) === true; }
    catch { return false; }
  }

  // A single sweep is bounded. Rotate failed rows to avoid starving other
  // sessions if one database entry remains inconsistent.
  function retryBudget(canWrite = null) {
    if (invalidBudget) return;
    const limit = onSample ? Math.min(pendingBudget.size, 16) : 0;
    const started = Date.now();
    for (let i = 0; i < limit; i++) {
      if (i && Date.now() - started > 100) break;
      if (canWrite && !canWrite()) return;
      const [sk, row] = pendingBudget.entries().next().value;
      pendingBudget.delete(sk);
      if (!recordBudget(row, true)) {
        pendingBudget.set(sk, row);
        continue;
      }
      const { sid, turn, step, retry } = row;
      if (canWrite && !canWrite()) return;
      appendLine({ k: 'budget-saved', sid, turn, step, retry });
    }
    if (journalDirty && (!canWrite || canWrite())) compact();
  }

  function keyOf(sessionId) {
    let key;
    try {
      key = resolveKey?.(sessionId);
    } catch {
      key = undefined;
    }
    if (key) {
      sessionKeys.set(sessionId, key);
      return key;
    }
    return sessionKeys.get(sessionId);
  }

  // ── 载入 ────────────────────────────────────────────────────────────────
  function applyRecord(record, { fromDisk }) {
    if (!record || typeof record !== 'object') return false;
    const sid = record.sid;
    if (hasBudget(record)) {
      if (!replayBudget(record, pendingBudget)) invalidBudget++;
      if (record.k !== 'turn') return true;
    }
    if (typeof sid !== 'string' || !sid) return false;
    if (record.key) sessionKeys.set(sid, record.key);
    const seq = Number.isFinite(Number(record.seq)) ? Number(record.seq) : -1;
    const t = Number.isFinite(Number(record.t)) ? Number(record.t) : 0;
    const buckets = normalizeUsage(record.b);

    // 被淘汰的逐轮采样：只保留累计桶与花费，不保留回合归属。
    if (record.k === 'evict') {
      const prevEvicted = evicted.get(sid);
      if (prevEvicted && prevEvicted.dropped >= (Number(record.dropped) || 0)) return false;
      evicted.set(sid, {
        sessionId: sid,
        key: record.key,
        buckets,
        cost: Number(record.cost) || 0,
        byTier: {
          peak: Number(record.peak) || 0,
          off: Number(record.off) || 0
        },
        estimated: record.estimated === true,
        dropped: Number(record.dropped) || 0,
        maxSeq: Number.isFinite(Number(record.maxSeq)) ? Number(record.maxSeq) : -1,
        olderMaxSeq: Number.isSafeInteger(record.olderMaxSeq) ? record.olderMaxSeq : Number(record.maxSeq ?? -1),
        recent: new Map()
      });
      if (Array.isArray(record.recent)) {
        for (const row of record.recent) {
          if (row && [row.turn, row.step, row.retry, row.seq].every(x => Number.isSafeInteger(x) && x >= 0)
              && Number.isFinite(row.cost) && row.cost >= 0 && ['peak', 'off'].includes(row.tier)
              && Object.keys(ZERO_BUCKETS).every(k => Number.isSafeInteger(row.b?.[k]) && row.b[k] >= 0)) {
            rememberEviction(evicted.get(sid), row);
          }
        }
      }
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }

    if (record.k === 'base') {
      const prev = baselines.get(sid);
      if (prev && prev.seq > seq) return false; // 旧基线不得覆盖新基线
      baselines.set(sid, {
        sessionId: sid,
        key: record.key,
        seq,
        t,
        model: record.model,
        provider: record.provider,
        buckets
      });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }

    if (record.k === 'turn') {
      const turn = Number(record.turn);
      const step = Number(record.step);
      const retry = Number.isFinite(Number(record.retry)) ? Number(record.retry) : 0;
      if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
      const sk = sampleKeyOf(sid, turn, step, retry);
      const prev = samples.get(sk);
      // 幂等关键：只有 seq **严格更新**才允许覆盖。
      // 相等 seq 只可能是同一条事件的重放（重连时 snapshot 会重发），
      // 若放行「相等 seq 覆盖」，旧快照就能把新数据改小 —— 花费会凭空缩水。
      if (prev && seq >= 0 && prev.seq >= seq) return false;
      if (!acceptEvictedUpdate(sid, sk, seq)) return false;
      samples.set(sk, {
        sessionId: sid,
        key: record.key,
        seq,
        t,
        turn,
        step,
        retry,
        model: record.model,
        provider: record.provider,
        buckets
      });
      indexRetry(samples.get(sk));
      const axis = retryAxis.get(sid);
      if (!axis || axis.seq <= seq) retryAxis.set(sid, { turn, step, retry, seq });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }
    return false;
  }

  function load() {
    baselines.clear();
    samples.clear();
    retryAxis.clear();
    savedRetries.clear();
    sessionKeys.clear();
    sessionSeen.clear();
    journalLines = 0;
    droppedLines = 0;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      unreadable = error?.code !== 'ENOENT';
      if (unreadable) log('用量账本无法读取，已暂停写入');
      return;
    }
    needsNewline = raw.length > 0 && !raw.endsWith('\n');
    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line) continue;
      journalLines += 1;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        droppedLines += 1; // 进程中断留下的半行：跳过
        continue;
      }
      try {
        applyRecord(record, { fromDisk: true });
      } catch (error) {
        droppedLines += 1;
        log('token 账本：丢弃无法应用的行', error?.message ?? error);
      }
    }
  }

  // ── 落盘 ────────────────────────────────────────────────────────────────
  function appendLine(record) {
    if (unreadable) { journalDirty = true; return false; }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, (needsNewline ? '\n' : '') + JSON.stringify(record) + '\n', 'utf8');
      needsNewline = false;
      journalLines += 1;
      return true;
    } catch (error) {
      journalDirty = true;
      needsNewline = true;
      log('token 账本：写入失败，明细尚未同步到磁盘');
      return false;
    }
  }

  /**
   * 把内存态整体重写回磁盘：顺带丢掉被覆盖的旧采样，控制文件体积。
   */
  function replaceJournal(contents) {
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
    let created = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(tmp, 'wx', 0o600);
      created = true;
      try { fs.writeFileSync(fd, contents, 'utf8'); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      created = false;
    } finally {
      if (created) {
        try { fs.unlinkSync(tmp); } catch { log('用量账本临时文件清理未完成'); }
      }
    }
  }

  function compact() {
    if (unreadable || invalidBudget) return false;
    const out = [];
    for (const base of baselines.values()) {
      out.push({
        k: 'base', t: base.t, sid: base.sessionId, key: base.key, seq: base.seq,
        model: base.model, provider: base.provider, b: base.buckets
      });
    }
    for (const s of samples.values()) {
      out.push({
        k: 'turn', t: s.t, sid: s.sessionId, key: s.key, seq: s.seq,
        turn: s.turn, step: s.step, retry: s.retry,
        model: s.model, provider: s.provider, b: s.buckets
      });
    }
    for (const row of pendingBudget.values()) out.push({ ...row, k: 'budget-pending' });
    for (const e of evicted.values()) {
      out.push({
        k: 'evict', t: sessionSeen.get(e.sessionId) ?? 0, sid: e.sessionId, key: e.key,
        b: e.buckets, cost: e.cost, peak: e.byTier.peak, off: e.byTier.off,
        olderMaxSeq: e.olderMaxSeq, recent: [...e.recent.values()],
        estimated: e.estimated, dropped: e.dropped, maxSeq: Number(e.maxSeq) >= 0 ? Number(e.maxSeq) : -1
      });
    }
    try {
      replaceJournal(out.map(r => JSON.stringify(r) + '\n').join(''));
      journalLines = out.length;
      compactAfter = Math.max(maxLines, journalLines + Math.floor(maxLines / 10));
      journalDirty = false;
      needsNewline = false;
      evictedDirty = false;
      lastCompactedAt = now();
      return true;
    } catch (error) {
      log('token 账本：压缩失败，请检查用量文件');
      return false;
    }
  }

  /**
   * 逐轮明细上限为 maxLines。会话汇总和仍未记入预算的凭据另外保留。
   *
   * 为什么必须有淘汰：`compact()` 只是把内存态「重写」一遍 —— 如果内存本身无限增长，
   * 那么一旦条数越过上限，**之后每一条采样**都会触发一次整文件同步重写（多 MB 的
   * JSONL 写在 QQ 事件路径上），而且内存会一直涨。所以压缩必须真的丢东西。
   *
   * 关键：**丢明细不能丢总量**。被淘汰的采样先把桶累加进 `evicted`（连同它自己那一次的
   * 计价结果），读取时照样算进权威累计；只是这些旧回合不再能拆到具体某一轮，控制台会
   * 把它归进「未逐轮归属」。这样即使某个会话还没有投影基线，总量也依然精确。
   */
  function evictOldestSamples() {
    if (samples.size <= maxLines) return 0;
    // Make space for a batch instead of rewriting the entire journal on
    // every event once the detail limit is reached.
    const overflow = samples.size - maxLines + Math.floor(maxLines / 10);
    const ordered = [...samples.entries()].sort((a, b) => a[1].t - b[1].t);
    for (let i = 0; i < overflow; i += 1) {
      const [sampleId, sample] = ordered[i];
      samples.delete(sampleId);
      if (sample.retry > 0) {
        const key = sampleKeyOf(sample.sessionId, sample.turn, sample.step, 0);
        if (savedRetries.get(key) === sample) savedRetries.delete(key);
      }
      const acc = evicted.get(sample.sessionId) ?? {
        sessionId: sample.sessionId,
        key: sample.key,
        buckets: { ...ZERO_BUCKETS },
        cost: 0,
        byTier: { peak: 0, off: 0 },
        estimated: false,
        dropped: 0,
        olderMaxSeq: -1, recent: new Map(), maxSeq: -1
      };
      acc.buckets = addBuckets(acc.buckets, sample.buckets);
      const sampleSeq = Number(sample.seq);
      if (Number.isFinite(sampleSeq) && sampleSeq >= 0) {
        acc.maxSeq = Math.max(Number(acc.maxSeq) >= 0 ? Number(acc.maxSeq) : -1, sampleSeq);
      }
      const p = priceUsage(sample.buckets, { model: sample.model, at: sample.t || now(), table: priceTable });
      if (Number.isSafeInteger(sample.seq) && sample.seq >= 0) {
        rememberEviction(acc, { turn: sample.turn, step: sample.step, retry: sample.retry, seq: sample.seq,
          b: sample.buckets, cost: p.cost.total, tier: p.rates.tier });
      }
      acc.cost += p.cost.total;
      acc.byTier[p.rates.tier] += p.cost.total;
      acc.estimated ||= p.rates.estimated;
      acc.dropped += 1;
      if (sample.key) acc.key = sample.key;
      evicted.set(sample.sessionId, acc);
      evictedDirty = true;
    }
    return overflow;
  }

  // Retain the identity and amounts for the last follow window (the DSH
  // clients request 200 records). Older entries stay in the aggregate. A
  // maximum sequence alone cannot tell a replay from an out-of-order gap.
  const replayWindow = 200;

  function rememberEviction(entry, row) {
    const sk = sampleKeyOf(entry.sessionId, row.turn, row.step, row.retry);
    entry.recent.set(sk, row);
    indexRetry({ ...row, sessionId: entry.sessionId });
    if (entry.recent.size <= replayWindow) return;
    let oldest;
    for (const item of entry.recent.values()) if (!oldest || item.seq < oldest.seq) oldest = item;
    const { sessionId } = entry;
    entry.recent.delete(sampleKeyOf(sessionId, oldest.turn, oldest.step, oldest.retry));
    entry.olderMaxSeq = Math.max(entry.olderMaxSeq, oldest.seq);
    const retryKey = sampleKeyOf(sessionId, oldest.turn, oldest.step, 0);
    if (savedRetries.get(retryKey)?.seq === oldest.seq) savedRetries.delete(retryKey);
  }

  function adjustUsage(entry, row, sign) {
    for (const name of Object.keys(ZERO_BUCKETS)) {
      entry.buckets[name] = Math.max(0, entry.buckets[name] + sign * row.b[name]);
    }
    entry.cost = Math.max(0, entry.cost + sign * row.cost);
    entry.byTier[row.tier] = Math.max(0, entry.byTier[row.tier] + sign * row.cost);
  }

  // Apply the same replacement when folding an append after a prior compact.
  function acceptEvictedUpdate(sid, sk, seq) {
    const entry = evicted.get(sid);
    const previous = entry?.recent.get(sk);
    if (!previous) return true;
    if (seq <= previous.seq) return false;
    adjustUsage(entry, previous, -1);
    entry.recent.delete(sk);
    entry.dropped--;
    if (!entry.dropped) evicted.delete(sid);
    else if (previous.seq === entry.maxSeq) {
      entry.maxSeq = Math.max(entry.olderMaxSeq, ...Array.from(entry.recent.values(), r => r.seq));
    }
    return true;
  }

  // A moving baseline may cover only part of the aggregate. If the old
  // prefix is covered, sum just the newer tail. Otherwise keep the prefix
  // and subtract any known covered tail records.
  function uncoveredUsage(entry) {
    if (!entry) return null;
    const base = baselines.get(entry.sessionId);
    if (!base || entry.maxSeq < 0) return entry;
    if (base.seq >= entry.maxSeq) return null;
    const covered = entry.olderMaxSeq <= base.seq;
    const result = covered
      ? { buckets: { ...ZERO_BUCKETS }, cost: 0, byTier: { peak: 0, off: 0 }, estimated: entry.estimated }
      : { ...entry, buckets: { ...entry.buckets }, byTier: { ...entry.byTier } };
    for (const row of entry.recent.values()) {
      if (covered && row.seq > base.seq) adjustUsage(result, row, 1);
      if (!covered && row.seq <= base.seq) adjustUsage(result, row, -1);
    }
    return result;
  }

  function maybeCompact() {
    if (journalLines <= compactAfter && samples.size <= maxLines && !evictedDirty) return;
    const dropped = evictOldestSamples();
    if (dropped > 0) log(`token 账本：逐轮明细超过 ${maxLines} 条，已淘汰最旧的 ${dropped} 条（累计总量不受影响）`);
    compact();
  }

  // ── 摄入 ────────────────────────────────────────────────────────────────

  /**
   * 摄入一条会话事件。
   * @param {object} args
   * @param {string} args.sessionId
   * @param {object} args.event       SessionEvent（含 seq/type/data）
   * @param {'live'|'snapshot'} [args.origin] 事件来源；仅用于统计，两路都走同一套幂等折叠
   * @param {number} [args.at]        事件时间（缺省用事件自带的 time）
   * @param {string} [args.model]     实际模型（调用方按会话跟踪；缺省尝试从事件里取）
   * @param {string} [args.provider]
   * @returns {boolean} 是否产生了新的账本记录
   */
  function ingestEvent({ sessionId, event, origin = 'live', at, model, provider, snapshotAxis } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !event || typeof event !== 'object') return false;
    // 时间优先取事件自带的 `time`（Unix 毫秒，由 DSH 写入），它决定峰谷档位；
    // 取不到才回落到「收到时间」，避免机器时钟/重放顺序影响计价。
    const eventTime = Number(at ?? event.time);
    const timed = Number.isFinite(eventTime) && eventTime > 0;
    const t = timed ? eventTime : now();
    const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : -1;
    const eventModel = event.data?.usage?.model ?? event.data?.model ?? model;
    const coord = value => value != null && String(value).trim() && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    const eventProvider = event.data?.provider ?? provider;

    if (event.type === 'llm/retry-started') {
      const turn = coord(event.data?.turn);
      const step = coord(event.data?.step);
      if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
      const retry = coord(event.data?.retry) ?? 1;
      snapshotAxis?.set(sessionId, { turn, step, retry, seq });
      const axis = retryAxis.get(sessionId);
      if (axis && axis.seq > seq) return false;
      retryAxis.set(sessionId, { turn, step, retry, seq });
      return false; // 轴本身不入账
    }

    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return false;
    const raw = usageOfEvent(event);
    if (!raw) return false;
    const turn = coord(event.data?.turn);
    const step = coord(event.data?.step);
    if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
    const axis = snapshotAxis?.get(sessionId) ?? retryAxis.get(sessionId);
    const inAttempt = axis && axis.turn === turn && axis.step === step && (seq < 0 || axis.seq <= seq);
    const saved = savedRetries.get(sampleKeyOf(sessionId, turn, step, 0));
    const explicit = coord(event.data?.retry);
    if (explicit == null && !inAttempt && saved && seq >= 0 && seq <= saved.seq) return false;
    const retry = explicit ?? (inAttempt ? axis.retry : saved?.retry ?? 0);
    const buckets = normalizeUsage(raw);
    if (totalTokensOf(buckets) === 0) return false;

    const key = keyOf(sessionId);
    const sk = sampleKeyOf(sessionId, turn, step, retry);
    const prev = samples.get(sk);
    if (prev && prev.seq >= 0 && prev.seq >= seq) return false;
    if (!acceptEvictedUpdate(sessionId, sk, seq)) return false;

    const record = {
      k: 'turn', t, sid: sessionId, key, seq,
      turn, step, retry,
      model: eventModel ?? prev?.model,
      provider: eventProvider ?? prev?.provider,
      b: buckets
    };
    samples.set(sk, {
      sessionId, key, seq, t, turn, step, retry,
      model: record.model, provider: record.provider, buckets
    });
    if (t > (sessionSeen.get(sessionId) ?? 0)) sessionSeen.set(sessionId, t);
    indexRetry(samples.get(sk));
    lastIngestAt = now();
    // The usage event may be replayed with the same seq. Record a failed
    // projection on its own turn line so a duplicate can repair it without
    // being ingested again. Undated history has no reliable billing day.
    if (onSample && (origin !== 'snapshot' || timed)) {
      const quote = priceUsage(buckets, { model: record.model, at: t, table: priceTable });
      record.budget = { cost: quote.cost.total, tier: quote.rates.tier };
      if (recordBudget(record)) {
        if (pendingBudget.delete(sk)) record.budget = 'saved';
        else delete record.budget;
      } else {
        const previous = pendingBudget.get(sk);
        // Consecutive failed corrections still refer to the last saved charge.
        if (previous) record.budget.previous = previous.budget.previous;
        else if (prev) record.budget.previous = {
          at: prev.t, key: prev.key, input: totalTokensOf(prev.buckets) - prev.buckets.output, output: prev.buckets.output
        };
        pendingBudget.set(sk, record);
      }
    }
    appendLine(record);
    maybeCompact();
    return true;
  }

  /**
   * 摄入 `session/follow` snapshot 帧的投影基线（整条会话日志的权威累计桶）。
   * 语义：基线与「seq 大于 baseline.seq 的采样」相加才是会话总量。
   */
  function ingestBaseline({ sessionId, projection, at, model, provider } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !projection) return false;
    const values = projection.values ?? projection;
    const tokenUsage = values?.tokenUsage;
    if (!tokenUsage) return false;
    const seq = Number.isFinite(Number(projection.asOfSeq)) ? Number(projection.asOfSeq) : -1;
    const t = Number.isFinite(Number(at)) ? Number(at) : now();
    const buckets = normalizeUsage(tokenUsage);
    const prev = baselines.get(sessionId);
    if (prev && prev.seq > seq) return false;
    const key = keyOf(sessionId);
    const same = prev && prev.seq === seq
      && prev.buckets.cacheMiss === buckets.cacheMiss
      && prev.buckets.cacheHit === buckets.cacheHit
      && prev.buckets.cacheWrite === buckets.cacheWrite
      && prev.buckets.output === buckets.output;
    baselines.set(sessionId, { sessionId, key, seq, t, model, provider, buckets });
    if (t > (sessionSeen.get(sessionId) ?? 0)) sessionSeen.set(sessionId, t);
    // 内容与 seq 都没变的重复基线（重连重发）不再落盘：否则每重连一次就多一行，
    // 而 follow 集合只会增长，日志会被无意义地推大。
    if (same) return false;
    lastIngestAt = now();
    appendLine({
      k: 'base', t, sid: sessionId, key, seq,
      model, provider, b: buckets
    });
    // 基线也要参与压缩判断：重连风暴会在每个会话上各追加一行基线，
    // 只靠 ingestEvent 触发压缩的话，这些行可能永远等不到一次压缩。
    maybeCompact();
    return true;
  }

  /** 摄入 snapshot 的全部历史记录（逐轮明细回填）。 */
  function ingestSnapshotRecords({ sessionId, records, at, model, provider } = {}) {
    retryBudget();
    if (!Array.isArray(records)) return 0;
    let n = 0;
    // An older snapshot can contain multiple retries before the latest live marker.
    const snapshotAxis = new Map();
    for (const entry of records) {
      const event = entry?.type === 'event' ? entry.event : entry;
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'model/selection') {
        model = event.data?.model ?? model;
        provider = event.data?.provider ?? provider;
      }
      if (ingestEvent({ sessionId, event, origin: 'snapshot', at, model, provider, snapshotAxis })) n += 1;
    }
    return n;
  }

  // ── 读取 ────────────────────────────────────────────────────────────────

  /** 按 sessionId 取「基线 + 基线之后采样」的权威桶。 */
  /**
   * 单遍索引：一次扫过所有采样，算出每个会话需要的全部聚合量。
   *
   * 为什么必须这么写：控制台每 3 秒拉一次 `/api/tokens/summary`，而它跑在**和 QQ 事件
   * 同一个事件循环**里。原先 summary 对每个会话都重扫一遍全部采样（O(会话数 × 采样数)，
   * 而且 sessionTotals/sessionCost/turnRows 各扫一遍 = 3 倍），几千条采样、几十个会话
   * 就是百万级迭代。这里压成单遍 O(采样数)。
   *
   * 基线单独计价（它没有逐时明细，只能整体按快照时刻的峰谷算），并只把
   * `seq > 基线 seq` 的采样算进「权威累计」，避免和基线重复计费。
   */
  function buildIndex() {
    const index = new Map();
    for (const s of samples.values()) {
      let entry = index.get(s.sessionId);
      if (!entry) {
        entry = {
          liveBuckets: { ...ZERO_BUCKETS },
          liveCost: 0,
          liveByTier: { peak: 0, off: 0 },
          allCost: 0,
          allByTier: { peak: 0, off: 0 },
          estimated: false,
          turns: new Map(),
          models: new Set()
        };
        index.set(s.sessionId, entry);
      }
      const base = baselines.get(s.sessionId);
      const isLive = !base || s.seq > base.seq;
      const p = priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable });
      entry.estimated ||= p.rates.estimated;
      entry.allCost += p.cost.total;
      entry.allByTier[p.rates.tier] += p.cost.total;
      if (isLive) {
        entry.liveBuckets = addBuckets(entry.liveBuckets, s.buckets);
        entry.liveCost += p.cost.total;
        entry.liveByTier[p.rates.tier] += p.cost.total;
      }
      let row = entry.turns.get(s.turn);
      if (!row) {
        row = {
          sessionId: s.sessionId,
          key: s.key,
          turn: s.turn,
          steps: 0,
          attempts: 0,
          startedAt: s.t,
          endedAt: s.t,
          model: s.model,
          provider: s.provider,
          buckets: { ...ZERO_BUCKETS },
          cost: 0,
          tier: null
        };
        entry.turns.set(s.turn, row);
      }
      row.buckets = addBuckets(row.buckets, s.buckets);
      row.steps += 1;
      row.attempts += s.retry > 0 ? 1 : 0;
      if (s.t < row.startedAt) row.startedAt = s.t;
      if (s.t > row.endedAt) row.endedAt = s.t;
      if (s.model) { row.model = s.model; entry.models.add(s.model); }
      if (s.provider) row.provider = s.provider;
      row.cost += p.cost.total;
      row.tier = row.tier === null || row.tier === p.rates.tier ? p.rates.tier : 'mixed';
    }
    return index;
  }

  /** 把一个会话的索引项 + 投影基线合成「会话视图」。 */
  function sessionView(key, sessionIds, index) {
    const view = {
      key,
      sessionIds,
      sessions: sessionIds.length,
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      unattributedCost: 0,
      attributedCost: 0,
      byTier: { peak: 0, off: 0 },
      turns: 0,
      steps: 0,
      estimated: false,
      lastAt: 0,
      firstAt: 0,
      models: []
    };
    const models = new Set();
    for (const sid of sessionIds) {
      const base = baselines.get(sid);
      const entry = index.get(sid) ?? null;
      const gone = uncoveredUsage(evicted.get(sid));
      const liveBuckets = entry?.liveBuckets ?? { ...ZERO_BUCKETS };
      const cumulative = addBuckets(base?.buckets ?? ZERO_BUCKETS, gone?.buckets ?? ZERO_BUCKETS);
      const total = addBuckets(cumulative, liveBuckets);
      view.buckets = addBuckets(view.buckets, total);

      let cost = (entry?.liveCost ?? 0) + (gone?.cost ?? 0);
      view.byTier.peak += (entry?.liveByTier.peak ?? 0) + (gone?.byTier.peak ?? 0);
      view.byTier.off += (entry?.liveByTier.off ?? 0) + (gone?.byTier.off ?? 0);
      view.estimated ||= (entry?.estimated ?? false) || (gone?.estimated ?? false);
      if (base) {
        const p = priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable });
        cost += p.cost.total;
        view.byTier[p.rates.tier] += p.cost.total;
        view.estimated ||= p.rates.estimated;
      }
      view.cost += cost;
      if (entry) {
        for (const model of entry.models) models.add(model);
        for (const row of entry.turns.values()) {
          view.steps += row.steps;
          if (!view.firstAt || row.startedAt < view.firstAt) view.firstAt = row.startedAt;
          if (row.endedAt > view.lastAt) view.lastAt = row.endedAt;
        }
        view.turns += entry.turns.size;
      }
      // 能拆到具体某一轮的花费 = 所有采样的花费之和；差额是只剩累计值的历史。
      const attributed = entry?.allCost ?? 0;
      view.attributedCost += attributed;
      view.unattributedCost += Math.max(0, cost - attributed);
    }
    view.models = [...models];
    for (const sid of sessionIds) {
      const t = sessionSeen.get(sid);
      if (t && t > view.lastAt) view.lastAt = t;
    }
    return view;
  }

  /** 某个会话的逐轮明细（新的在前）。 */
  function turnsOf(sessionIds, index) {
    const rows = [];
    for (const sid of sessionIds) {
      const entry = index.get(sid);
      if (entry) rows.push(...entry.turns.values());
    }
    rows.sort((a, b) => b.turn - a.turn || b.endedAt - a.endedAt);
    return rows;
  }

  /** 账本里出现过的全部 sessionId（基线、采样、被淘汰汇总、活动记录四处的并集）。 */
  function allSessionIds() {
    const ids = new Set([...baselines.keys(), ...sessionSeen.keys(), ...evicted.keys()]);
    for (const s of samples.values()) ids.add(s.sessionId);
    return ids;
  }

  /** summary 与 conversation 共用的桶键：未归属会话用短哈希，避免 sid 前缀撞名。 */
  function bucketKeyOf(sid) {
    const key = keyOf(sid) ?? (baselines.get(sid)?.key) ?? null;
    return key ?? `未归属:${crypto.createHash('sha1').update(String(sid)).digest('hex').slice(0, 8)}`;
  }

  /** 汇总：全局 + 每个会话。 */
  function summary({ limit = 200 } = {}) {
    const index = buildIndex();
    const byKey = new Map();
    for (const sid of allSessionIds()) {
      const bucketKey = bucketKeyOf(sid);
      if (!byKey.has(bucketKey)) byKey.set(bucketKey, []);
      byKey.get(bucketKey).push(sid);
    }
    const conversations = [];
    for (const [key, sids] of byKey) conversations.push(sessionView(key, sids, index));
    conversations.sort((a, b) => b.cost - a.cost || totalTokensOf(b.buckets) - totalTokensOf(a.buckets));

    const totals = {
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      attributedCost: 0,
      unattributedCost: 0,
      byTier: { peak: 0, off: 0 },
      turns: 0,
      steps: 0,
      conversations: conversations.length,
      estimated: false
    };
    for (const c of conversations) {
      totals.buckets = addBuckets(totals.buckets, c.buckets);
      totals.cost += c.cost;
      totals.attributedCost += c.attributedCost;
      totals.unattributedCost += c.unattributedCost;
      totals.byTier.peak += c.byTier.peak;
      totals.byTier.off += c.byTier.off;
      totals.turns += c.turns;
      totals.steps += c.steps;
      totals.estimated ||= c.estimated;
    }
    const totalTok = totalTokensOf(totals.buckets);
    const inputTok = totals.buckets.cacheMiss + totals.buckets.cacheHit + totals.buckets.cacheWrite;
    return {
      ok: true,
      generatedAt: now(),
      priceVersion: priceTable.version,
      currency: priceTable.currency,
      symbol: priceTable.symbol,
      nowTier: ratesAt(priceTable.fallbackModel, now(), priceTable),
      priceTable: {
        version: priceTable.version,
        currency: priceTable.currency,
        symbol: priceTable.symbol,
        unit: priceTable.unit,
        peakMultiplier: priceTable.peakMultiplier,
        peakWindows: priceTable.peakWindows,
        peakWeekdays: priceTable.peakWeekdays,
        holidayCount: (priceTable.holidays ?? []).length,
        models: Object.fromEntries(Object.entries(priceTable.models).map(([name, m]) => [name, { label: m.label, off: m.off }]))
      },
      totals: {
        ...totals,
        totalTokens: totalTok,
        inputTokens: inputTok,
        cacheHitRate: inputTok > 0 ? totals.buckets.cacheHit / inputTok : 0,
        avgCostPerTurn: totals.turns > 0 ? totals.cost / totals.turns : 0,
        avgCostPerStep: totals.steps > 0 ? totals.cost / totals.steps : 0
      },
      conversations: conversations.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)))
    };
  }

  /** 单会话明细：汇总 + 逐轮（新的在前）。 */
  function conversation(key, { turnLimit = 200 } = {}) {
    if (typeof key !== 'string' || !key) return null;
    const sids = [];
    for (const sid of allSessionIds()) {
      if (bucketKeyOf(sid) === key) sids.push(sid);
    }
    if (!sids.length) return null;
    const index = buildIndex();
    const view = sessionView(key, sids, index);
    const rows = turnsOf(sids, index);
    return {
      ok: true,
      generatedAt: now(),
      currency: priceTable.currency,
      symbol: priceTable.symbol,
      ...view,
      turnLimit,
      turns: rows.slice(0, Math.max(1, Math.min(1000, Number(turnLimit) || 200)))
    };
  }

  /**
   * 按时间分桶的走势数据（控制台走势图用）。
   *
   * 三个刻意的设计：
   * 1. **单遍扫描**：控制台每 3 秒拉一次，不能是 O(会话×采样) 或多次遍历。
   * 2. **空桶补零**：没有调用的时段必须出现在图里（值为 0），否则"那段时间很安静"
   *    会被画成"那两个小时之间什么都没有"，图会撒谎。
   * 3. **桶的峰谷档位**：桶里只有一种档位就用它；混了就标 `mixed`；**空桶按该时刻
   *    实际属于高峰还是空闲来标** —— 这样即使某段时间完全没用量，图上也能看出
   *    "这段时间本来就是 2 倍价"。
   * 桶宽阶梯与选择规则在模块级（`BUCKET_LADDER_MS` / `pickBucketMs`），离线 fixture 复用同一份。
   */
  function series({ hours = 24, maxBuckets = 48, at } = {}) {
    const endAt = Number.isFinite(Number(at)) ? Number(at) : now();
    const windowHours = Math.min(24 * 90, Math.max(1, Number(hours) || 24));
    const windowMs = windowHours * 60 * 60 * 1000;
    const bucketMs = pickBucketMs(windowMs, Math.max(6, Math.min(120, Number(maxBuckets) || 48)));
    // 桶边界对齐到 bucketMs 的整数倍，这样刷新之间桶不会"漂移"。
    const end = Math.floor(endAt / bucketMs) * bucketMs + bucketMs;
    const start = end - Math.ceil(windowMs / bucketMs) * bucketMs;
    const count = Math.round((end - start) / bucketMs);

    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const t = start + i * bucketMs;
      rows.push({
        t,
        cost: 0,
        tokens: 0,
        cacheMiss: 0,
        cacheHit: 0,
        cacheWrite: 0,
        output: 0,
        turns: 0,
        steps: 0,
        tier: null,
        keys: new Set()
      });
    }
    const totals = { cost: 0, tokens: 0, turns: 0, steps: 0 };
    let estimated = false;
    let countedSamples = 0;
    // 逐桶的「轮次」去重集合（键 = sessionId|turn）。
    // steps 数的是计费请求（同一回合的多个 step / 重试各算一条），turns 数的是真正的对话轮次；
    // 旧代码把去重集合的键写成 sampleKeyOf(sid, turn, step, retry) —— 那**正是 samples 的键**，
    // 遍历 samples 时每个键天然唯一，去重永不命中，于是 row.turns 恒等于 row.steps：
    // 图上标的「轮次」其实一直是「请求数」，且这层去重是纯粹的死代码。
    const turnSeen = new Set();
    const rowTurnSeen = rows.map(() => new Set());
    // 权威总额（含窗口之外）的三个组成部分，按 summary() 的同一口径在**同一次遍历**里累加：
    //   ① 被淘汰采样的累计（evicted）② 投影基线自身 ③ 仍然逐轮可拆、且没被基线覆盖的采样（seq > 基线 seq）。
    // 非 live 采样绝不能计入：基线已经包含了它的历史，再算一次就是重复计费，offChartCost 会凭空变大。
    let ledgerCost = 0;
    let ledgerBuckets = { ...ZERO_BUCKETS };
    for (const row of evicted.values()) {
      const e = uncoveredUsage(row);
      if (!e) continue;
      ledgerCost += Number(e.cost) || 0;
      ledgerBuckets = addBuckets(ledgerBuckets, e.buckets);
    }
    for (const base of baselines.values()) {
      // 与 sessionView() 同口径：基线没有逐时明细，按快照时刻（缺失时取当前）整体计价。
      ledgerCost += priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable }).cost.total;
      ledgerBuckets = addBuckets(ledgerBuckets, base.buckets);
    }
    for (const s of samples.values()) {
      // 这条采样的计价只算一次：窗口内的桶与窗口外的"总额"共用同一个 p。
      const p = priceUsage(s.buckets, { model: s.model, at: s.t || endAt, table: priceTable });
      const tokens = totalTokensOf(s.buckets);
      const base = baselines.get(s.sessionId);
      if (!base || s.seq > base.seq) {
        ledgerCost += p.cost.total;
        ledgerBuckets = addBuckets(ledgerBuckets, s.buckets);
      }
      if (s.t < start || s.t >= end) continue;
      const idx = Math.min(count - 1, Math.max(0, Math.floor((s.t - start) / bucketMs)));
      const row = rows[idx];
      row.cost += p.cost.total;
      row.tokens += tokens;
      row.cacheMiss += s.buckets.cacheMiss;
      row.cacheHit += s.buckets.cacheHit;
      row.cacheWrite += s.buckets.cacheWrite;
      row.output += s.buckets.output;
      row.steps += 1;
      row.tier = row.tier === null || row.tier === p.rates.tier ? p.rates.tier : 'mixed';
      row.keys.add(keyOf(s.sessionId) ?? s.key ?? null);
      const turnId = `${s.sessionId}|${s.turn}`;
      if (!rowTurnSeen[idx].has(turnId)) {
        rowTurnSeen[idx].add(turnId);
        row.turns += 1;
      }
      // 窗口级轮次：跨桶的同一回合只算一次（所以各桶 turns 之和 ≥ totals.turns）。
      if (!turnSeen.has(turnId)) {
        turnSeen.add(turnId);
        totals.turns += 1;
      }
      totals.cost += p.cost.total;
      totals.tokens += tokens;
      totals.steps += 1;
      estimated ||= p.rates.estimated;
      countedSamples += 1;
    }
    for (const row of rows) {
      // 空桶也要有档位：用该时刻真实的峰谷归属，而不是留空。
      if (row.tier === null) row.tier = isPeakAt(row.t, priceTable) ? 'peak' : 'off';
      row.keys = [...row.keys].filter(Boolean);
    }

    let busiest = null;
    for (const row of rows) {
      if (row.cost <= 0) continue;
      if (!busiest || row.cost > busiest.cost) busiest = row;
    }
    // 时间轴之外的那部分（更早的回合 / 投影基线覆盖的历史）。
    //
    // 旧实现在这里调 summary({ limit: 1 }) 只为拿一个总额 —— 那是又一次 buildIndex()（全量采样、
    // 每条约一次 priceUsage、还建两层 Map）加逐会话聚合，把控制台每 3 秒轮询一次的最热端点成本
    // 直接翻倍，也违背了本函数头「单遍扫描」的约定。现在用上面同一次遍历累出的权威总额。
    const ledgerTokens = totalTokensOf(ledgerBuckets);
    return {
      ok: true,
      generatedAt: endAt,
      currency: priceTable.currency,
      symbol: priceTable.symbol,
      hours: windowHours,
      bucketMs,
      from: start,
      to: end,
      buckets: rows.map(({ keys, ...rest }) => ({ ...rest, keys })),
      totals,
      busiest: busiest ? { t: busiest.t, cost: busiest.cost, tokens: busiest.tokens } : null,
      estimated,
      countedSamples,
      // 时间轴之外的部分：图上画不出来，控制台会单独说明，避免"图上加起来 ≠ 总花费"引起误会。
      offChartCost: Math.max(0, ledgerCost - totals.cost),
      offChartTokens: Math.max(0, ledgerTokens - totals.tokens)
    };
  }

  /** 最近采样流水（实时观察用，按时间倒序）。 */
  function recent(limit = 50) {
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    const all = [...samples.values()].sort((a, b) => b.t - a.t);
    const out = [];
    for (const s of all.slice(0, n)) {
      const p = priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable });
      out.push({
        time: s.t,
        key: keyOf(s.sessionId) ?? s.key ?? null,
        sessionId: s.sessionId,
        turn: s.turn,
        step: s.step,
        retry: s.retry,
        model: s.model ?? null,
        tokens: totalTokensOf(s.buckets),
        ...s.buckets,
        cost: p.cost.total,
        tier: p.rates.tier,
        estimated: p.rates.estimated
      });
    }
    return out;
  }

  // Either a confirmed SQL charge or a persisted retry is sufficient to exit.
  function hasVolatileBudget() {
    return pendingBudget.size > 0 && journalDirty;
  }

  function flushBudget(canWrite) {
    if (hasVolatileBudget()) retryBudget(canWrite);
    return !hasVolatileBudget();
  }

  function budgetStatus() {
    return { pendingBudget: pendingBudget.size, invalidBudget, journalDirty, unreadable };
  }

  function stats() {
    return {
      file,
      journalLines,
      maxLines,
      droppedLines,
      ...budgetStatus(),
      sessions: new Set([...baselines.keys(), ...sessionSeen.keys()]).size,
      baselines: baselines.size,
      samples: samples.size,
      lastIngestAt,
      lastCompactedAt,
      priceVersion: priceTable.version
    };
  }

  /** 清空账本（控制台手动重置）。 */
  function reset() {
    // Clearing display history must not destroy the only pending budget proof.
    if (unreadable || invalidBudget || pendingBudget.size) return false;
    try {
      replaceJournal('');
    } catch {
      log('token 账本：重置失败，已保留原记录');
      return false;
    }
    needsNewline = false;
    journalDirty = false;
    baselines.clear();
    samples.clear();
    retryAxis.clear();
    savedRetries.clear();
    sessionKeys.clear();
    sessionSeen.clear();
    // 被淘汰采样汇总是「权威累计」的一部分：漏清它，控制台点完重置仍会报出旧花费，
    // 用户以为没清掉。更隐蔽的是 evictedDirty 若保持 true，下一次 maybeCompact() 会走
    // compact()，把内存里这份 **已经被删掉** 的 evicted 重新序列化回磁盘 ——
    // 「删除」的总额在下一个采样到来时原地复活，而且文件被写坏成"重置前的量"。
    evicted.clear();
    evictedDirty = false;
    droppedLines = 0;
    lastCompactedAt = 0;
    journalLines = 0;
    compactAfter = maxLines;
    lastIngestAt = 0;
    return true;
  }

  load();
  retryBudget();

  return {
    budgetStatus,
    hasVolatileBudget,
    flushBudget,
    retryBudget,
    ingestEvent,
    ingestBaseline,
    ingestSnapshotRecords,
    summary,
    conversation,
    series,
    recent,
    stats,
    reset,
    compact,
    hasSession: (sid) => baselines.has(sid) || sessionSeen.has(sid),
    file
  };
}
