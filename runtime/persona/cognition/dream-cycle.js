// Claude Dream 风格 4 阶段记忆整合引擎（独立于旧睡眠删除提案，观测只追加、删除必走审批）。
// Phase 1 (NREM): 0-Token 确定性指纹 + Token Jaccard 聚类去重
// Phase 2 (Distillation & Cleanup): 规律蒸馏 + 过期/冲突清理提案（绝不硬删核心/pinned 记忆）
// Phase 3 (REM): 跨领域联想编织 + 未解疑问推入 curiosityQueue
// Phase 4 (Dream Journal): 运行日志落盘 cognition_dream_runs
import { createHash } from 'node:crypto';
import { isSensitiveMailBody } from '../../../services/social/life/kernel/mail-digest.js';

export const DREAM_DEFAULTS = Object.freeze({
  enabled: true,
  scheduleWindow: '03:00-04:30',
  minEpisodes: 3,
  maxLlmCallsPerRun: 2,
  remCrossDomainEnabled: true,
  autoProposeCleanup: true,
});

const DAY_MS = 24 * 60 * 60 * 1000;
const activeDreamDbs = new WeakSet();

function clampInt(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function normalizeDreamConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    scheduleWindow: typeof src.scheduleWindow === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(src.scheduleWindow.trim())
      ? src.scheduleWindow.trim()
      : DREAM_DEFAULTS.scheduleWindow,
    minEpisodes: clampInt(src.minEpisodes, DREAM_DEFAULTS.minEpisodes, 1, 100),
    maxLlmCallsPerRun: clampInt(src.maxLlmCallsPerRun, DREAM_DEFAULTS.maxLlmCallsPerRun, 0, 10),
    remCrossDomainEnabled: src.remCrossDomainEnabled !== false,
    autoProposeCleanup: src.autoProposeCleanup !== false,
  };
}

export function dreamSchemaExists(db) {
  if (!db) return false;
  try {
    return Boolean(db.get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='cognition_dream_runs'"));
  } catch {
    return false;
  }
}

export function ensureDreamSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cognition_memory_proposals (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      summary TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      run_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_mem_prop_status ON cognition_memory_proposals(status, created_at);

    CREATE TABLE IF NOT EXISTS cognition_dream_associations (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      left_ref TEXT NOT NULL,
      right_ref TEXT NOT NULL,
      relation TEXT NOT NULL,
      insight TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.5,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dream_assoc_run ON cognition_dream_associations(run_id, created_at);

    CREATE TABLE IF NOT EXISTS cognition_dream_runs (
      id TEXT PRIMARY KEY,
      trigger TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      phases_json TEXT NOT NULL,
      episodes_scanned INTEGER NOT NULL DEFAULT 0,
      clusters_found INTEGER NOT NULL DEFAULT 0,
      observations_created INTEGER NOT NULL DEFAULT 0,
      proposals_created INTEGER NOT NULL DEFAULT 0,
      associations_created INTEGER NOT NULL DEFAULT 0,
      curiosity_enqueued INTEGER NOT NULL DEFAULT 0,
      llm_calls_used INTEGER NOT NULL DEFAULT 0,
      summary_text TEXT NOT NULL DEFAULT ''
    );
  `);
}

function stableId(prefix, seed) {
  return `${prefix}_${createHash('sha256').update(String(seed)).digest('hex').slice(0, 16)}`;
}

function safeJson(v) {
  try { return JSON.stringify(v ?? {}); } catch { return '{}'; }
}

function parseJson(raw, fallback = {}) {
  try {
    const v = JSON.parse(String(raw ?? ''));
    return v && typeof v === 'object' ? v : fallback;
  } catch { return fallback; }
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'have', 'not', '的', '了', '是', '在', '我', '你', '他', '她', '们', '也', '就', '都', '很', '有', '和', '与', '或', '把', '被', '让', '给', '到']);

export function tokenizeForSimilarity(text) {
  const clean = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
  if (!clean) return new Set();
  const tokens = new Set();
  for (const part of clean.split(/\s+/)) {
    if (!part || STOP_WORDS.has(part)) continue;
    if (/[\u4e00-\u9fff]/.test(part) && part.length > 2) {
      for (let i = 0; i <= part.length - 2; i++) tokens.add(part.slice(i, i + 2));
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

export function tokenJaccard(aSet, bSet) {
  if (!aSet.size || !bSet.size) return 0;
  let inter = 0;
  for (const tok of aSet) if (bSet.has(tok)) inter += 1;
  const union = aSet.size + bSet.size - inter;
  return union > 0 ? inter / union : 0;
}

function clusterItems(items) {
  const clusters = [];
  for (const item of items) {
    const tokens = tokenizeForSimilarity(item.text);
    if (!tokens.size) continue;
    let placed = false;
    for (const cluster of clusters) {
      if (tokenJaccard(tokens, cluster.tokens) >= 0.45) {
        cluster.items.push(item);
        for (const t of tokens) cluster.tokens.add(t);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push({ tokens, items: [item] });
  }
  return clusters;
}

export async function runDreamCycle({
  db,
  config = {},
  trigger = 'manual',
  now = Date.now(),
  episodes = [],
  memories = [],
  commitments = [],
  mailItems = [],
  calendarItems = [],
  githubItems = [],
  paperItems = [],
  curiosityLoop = null,
  memoryStore = null,
  ownerKey = null,
  tokenGovernor = null,
  generate = null,
  maxLlmCalls = null,
} = {}) {
  if (!db) throw new Error('runDreamCycle requires db');
  if (activeDreamDbs.has(db)) return { ok: false, reason: 'busy', summaryText: '梦境整理正在进行中，已跳过重复触发。' };
  const cfg = normalizeDreamConfig(config);
  const startedAt = Number(now) || Date.now();
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  activeDreamDbs.add(db);
  try {
  ensureDreamSchema(db);
  const scopedOwnerKey = typeof ownerKey === 'string' && ownerKey.trim() ? ownerKey.trim() : '';

  const runId = stableId('dream', `${trigger}:${startedAt}:${Math.random()}`);
  const llmCap = maxLlmCalls == null
    ? cfg.maxLlmCallsPerRun
    : Math.max(0, Math.min(cfg.maxLlmCallsPerRun, Math.trunc(Number(maxLlmCalls) || 0)));
  let llmCallsUsed = 0;

  // Phase 1: NREM 确定性重放与聚类去重（0 Token）
  const epList = (Array.isArray(episodes) ? episodes : [])
    .map((e, i) => ({
      ref: String(e?.id || `ep:${i}`),
      text: String(e?.summary || e?.text || e?.fact || '').trim(),
      at: Number(e?.occurred_at || e?.created_at || e?.at || startedAt),
      topic: String(e?.topic || '').trim(),
      pinned: Boolean(e?.pinned),
    }))
    .filter((e) => e.text);
  const memList = (Array.isArray(memories) ? memories : [])
    .filter((m) => m && m.source !== 'dream-cycle') // 防止递归自蒸馏污染
    .map((m, i) => ({
      ref: String(m?.id ?? `mem:${i}`),
      id: m?.id ?? null,
      text: String(m?.fact || m?.summary || '').trim(),
      topic: String(m?.topic || '').trim(),
      source: String(m?.source || ''),
      at: Number(m?.updated_at || m?.created_at || startedAt),
      confidence: Number(m?.confidence ?? 0.7),
      pinned: Boolean(m?.pinned || m?.core || m?.source === 'personal' || m?.source === 'curiosity-loop'),
    }))
    .filter((m) => m.text);
  const combined = [...epList, ...memList.map((m) => ({ ...m, ref: `mem:${m.ref}` }))];
  const clusters = clusterItems(combined);
  const multiClusters = clusters.filter((c) => c.items.length >= 2);
  let observationsCreated = 0;
  let proposalsCreated = 0;
  let associationsCreated = 0;
  let curiosityEnqueued = 0;

  // Phase 2: 规律蒸馏与过期/冲突清理提案（绝不硬删核心/pinned 记忆）
  const store = memoryStore;
  for (const cluster of multiClusters.slice(0, 10)) {
    const sample = cluster.items[0].text.slice(0, 140);
    if (cluster.items.length >= 3 && scopedOwnerKey && store && typeof store.remember === 'function') {
      try {
        // 严格限定主人私聊作用域，严禁写 scope='global' 防止私密邮件/日程/委托泄漏进群聊。
        store.remember({
          scope: 'member',
          ownerKey: scopedOwnerKey,
          topic: cluster.items[0].topic || '梦境洞察',
          fact: `[梦境蒸馏] 近期 ${cluster.items.length} 次出现相关主题：${sample}`.slice(0, 400),
          source: 'dream-cycle',
          confidence: 0.75,
        });
        observationsCreated += 1;
      } catch { /* ignore */ }
    }
    if (cfg.autoProposeCleanup) {
      const memMembers = cluster.items.filter((x) => x.ref.startsWith('mem:') && !x.pinned);
      if (memMembers.length >= 2) {
        const keep = memMembers[0];
        const dup = memMembers[1];
        const pid = stableId('mp', `merge:${keep.ref}:${dup.ref}`);
        const exists = db.get('SELECT id FROM cognition_memory_proposals WHERE id = ?', pid);
        if (!exists) {
          db.run(
            `INSERT INTO cognition_memory_proposals (id, kind, target_ref, summary, reason, payload_json, status, created_at, decided_at, run_id)
             VALUES (?, 'merge', ?, ?, '语义高度相似（NREM 聚类）', ?, 'pending', ?, NULL, ?)`,
            pid, dup.ref, `建议合并重复记忆：「${dup.text.slice(0, 60)}」→「${keep.text.slice(0, 60)}」`,
            safeJson({ keepRef: keep.ref, dropRef: dup.ref, dropId: dup.id }), startedAt, runId,
          );
          proposalsCreated += 1;
        }
      }
    }
  }

  if (cfg.autoProposeCleanup) {
    const staleCutoff = startedAt - 180 * DAY_MS;
    for (const m of memList) {
      if (m.pinned) continue;
      if (m.at > 0 && m.at < staleCutoff && m.confidence < 0.5) {
        const pid = stableId('mp', `archive:mem:${m.ref}`);
        if (!db.get('SELECT id FROM cognition_memory_proposals WHERE id = ?', pid)) {
          db.run(
            `INSERT INTO cognition_memory_proposals (id, kind, target_ref, summary, reason, payload_json, status, created_at, decided_at, run_id)
             VALUES (?, 'archive', ?, ?, '超过 180 天未更新且置信度偏低', ?, 'pending', ?, NULL, ?)`,
            pid, `mem:${m.ref}`, `建议归档旧记忆：「${m.text.slice(0, 70)}」`,
            safeJson({ id: m.id }), startedAt, runId,
          );
          proposalsCreated += 1;
        }
      }
    }
  }

  // Phase 3: REM 跨领域联想编织 + 未解疑问推入 curiosityQueue
  const safeDreamText = (raw) => {
    const cleaned = String(raw ?? '').replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\s+/g, ' ').trim();
    if (!cleaned || isSensitiveMailBody(cleaned)) return '';
    return cleaned;
  };
  const DOMAIN_LABELS = { mail: '邮件', calendar: '日程', github: 'GitHub', paper: '论文', memory: '记忆', commitment: '委托' };
  const remDomains = [
    {
      name: 'mail',
      items: (Array.isArray(mailItems) ? mailItems : [])
        .map((x, i) => ({
          ref: `mail:${x?.id || x?.uid || i}`,
          text: safeDreamText(`${x?.title || x?.subject || ''} ${x?.summary || ''}`),
        }))
        .filter((x) => x.text),
    },
    {
      name: 'calendar',
      items: (Array.isArray(calendarItems) ? calendarItems : [])
        .map((x, i) => ({ ref: `cal:${x?.id || i}`, text: safeDreamText(`${x?.title || ''} ${x?.summary || ''}`) }))
        .filter((x) => x.text),
    },
    {
      name: 'github',
      items: (Array.isArray(githubItems) ? githubItems : [])
        .map((x, i) => ({
          ref: `gh:${x?.id || x?.fullName || x?.repo || i}`,
          text: safeDreamText(`${x?.fullName || x?.repo || x?.name || ''} ${x?.title || ''} ${x?.summary || x?.event || x?.action || ''}`),
        }))
        .filter((x) => x.text),
    },
    {
      name: 'paper',
      items: (Array.isArray(paperItems) ? paperItems : [])
        .map((x, i) => {
          const kw = Array.isArray(x?.keywords) ? x.keywords.join(' ') : (x?.topic || '');
          const tp = Array.isArray(x?.topics) ? x.topics.join(' ') : '';
          return {
            ref: `paper:${x?.id || i}`,
            text: safeDreamText(`${x?.title || ''} ${kw} ${tp} ${x?.summary || x?.tldr || ''}`),
          };
        })
        .filter((x) => x.text),
    },
    { name: 'memory', items: memList.map((m) => ({ ref: `mem:${m.ref}`, text: safeDreamText(m.text) })).filter((x) => x.text) },
    { name: 'commitment', items: (Array.isArray(commitments) ? commitments : []).map((c, i) => ({ ref: `task:${c?.id || i}`, text: safeDreamText(c?.goal || c?.title || '') })).filter((x) => x.text) },
  ];

  const dreamGaps = [];
  if (cfg.remCrossDomainEnabled) {
    for (let i = 0; i < remDomains.length; i++) {
      for (let j = i + 1; j < remDomains.length; j++) {
        const left = remDomains[i];
        const right = remDomains[j];
        for (const a of left.items.slice(0, 30)) {
          const ta = tokenizeForSimilarity(a.text);
          if (ta.size < 2) continue;
          for (const b of right.items.slice(0, 30)) {
            const tb = tokenizeForSimilarity(b.text);
            const score = tokenJaccard(ta, tb);
            if (score >= 0.25 && associationsCreated < 12) {
              const aid = stableId('assoc', `${a.ref}:${b.ref}`);
              if (!db.get('SELECT id FROM cognition_dream_associations WHERE id = ?', aid)) {
                const shared = [...ta].filter((t) => tb.has(t)).slice(0, 4);
                const sharedHint = shared.length ? `（共同点：${shared.join(' / ')}）` : '';
                const insight = `跨域关联（${DOMAIN_LABELS[left.name] || left.name} ↔ ${DOMAIN_LABELS[right.name] || right.name}）：「${a.text.trim().slice(0, 36)}」与「${b.text.trim().slice(0, 36)}」主题重合${sharedHint}`;
                db.run(
                  `INSERT INTO cognition_dream_associations (id, run_id, left_ref, right_ref, relation, insight, confidence, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                  aid, runId, a.ref, b.ref, `${left.name}_to_${right.name}`, insight, Math.min(0.95, Number(score.toFixed(2))), startedAt,
                );
                associationsCreated += 1;
                if ((left.name === 'mail' || left.name === 'calendar') && score < 0.5 && dreamGaps.length < 2) {
                  dreamGaps.push({
                    dedupKey: `dream-gap:${aid}`,
                    subject: `${left.name} 与 ${right.name} 关联待确认`,
                    questionText: `夜里整理时发现「${a.text.trim().slice(0, 32)}」和「${b.text.trim().slice(0, 32)}」好像有关联，需要我把它们记在一起跟进吗？`,
                    evidence: { associationId: aid, leftRef: a.ref, rightRef: b.ref },
                    priority: 45,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // 可选受限 LLM 总结（受 maxLlmCallsPerRun 与 episodes >= minEpisodes 双重保护）
  let summaryText = `NREM 扫描 ${epList.length + memList.length} 条记录，发现 ${multiClusters.length} 组相似簇；产出 ${observationsCreated} 条洞察、${proposalsCreated} 份清理提案、${associationsCreated} 条跨域联想。`;
  const minEp = Math.max(cfg.minEpisodes, Number(tokenGovernor?.getConfig?.()?.minEpisodesForDreamLlm) || cfg.minEpisodes);
  if (typeof generate === 'function' && llmCap > 0 && epList.length >= minEp) {
    try {
      const llmSummary = await generate({
        trigger,
        episodesCount: epList.length,
        clustersFound: multiClusters.length,
        associationsCreated,
        proposalsCreated,
      });
      llmCallsUsed += 1;
      tokenGovernor?.recordLlmAllowed?.('dream-summary');
      if (typeof llmSummary === 'string' && llmSummary.trim()) summaryText = llmSummary.trim().slice(0, 360);
    } catch { /* fallback to deterministic summary */ }
  } else {
    tokenGovernor?.recordZeroTokenSync?.('dream-deterministic', 1200);
  }

  if (curiosityLoop && dreamGaps.length > 0 && typeof curiosityLoop.scanSignals === 'function') {
    const enq = curiosityLoop.scanSignals({ dreamGaps, nowMs: startedAt });
    curiosityEnqueued = Number(enq?.enqueued || 0);
  }

  // Phase 4: Dream Journal 落盘
  const finishedAt = Number(Date.now());
  const phases = {
    nrem: { scanned: epList.length + memList.length, clusters: multiClusters.length },
    distillation: { observationsCreated, proposalsCreated },
    rem: { associationsCreated, curiosityEnqueued },
    journal: { summaryLength: summaryText.length, llmCallsUsed },
  };
  db.run(
    `INSERT INTO cognition_dream_runs
     (id, trigger, started_at, finished_at, phases_json, episodes_scanned, clusters_found, observations_created, proposals_created, associations_created, curiosity_enqueued, llm_calls_used, summary_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    runId, String(trigger).slice(0, 32), startedAt, finishedAt, safeJson(phases),
    epList.length + memList.length, multiClusters.length, observationsCreated,
    proposalsCreated, associationsCreated, curiosityEnqueued, llmCallsUsed, summaryText,
  );

  const runRow = db.get('SELECT * FROM cognition_dream_runs WHERE id = ?', runId);
  return {
    ok: true,
    run: formatRun(runRow),
    phases,
    observationsCreated,
    proposalsCreated,
    associationsCreated,
    curiosityEnqueued,
    llmCallsUsed,
    summaryText,
  };
  } finally {
    activeDreamDbs.delete(db);
  }
}

function formatRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    trigger: row.trigger,
    startedAt: Number(row.started_at) || 0,
    finishedAt: Number(row.finished_at) || 0,
    phases: parseJson(row.phases_json, {}),
    episodesScanned: Number(row.episodes_scanned) || 0,
    clustersFound: Number(row.clusters_found) || 0,
    observationsCreated: Number(row.observations_created) || 0,
    proposalsCreated: Number(row.proposals_created) || 0,
    associationsCreated: Number(row.associations_created) || 0,
    curiosityEnqueued: Number(row.curiosity_enqueued) || 0,
    llmCallsUsed: Number(row.llm_calls_used) || 0,
    summaryText: row.summary_text || '',
  };
}

export function getDreamStatus(db, { config = {}, limit = 10 } = {}) {
  const cfg = normalizeDreamConfig(config);
  if (!db || !dreamSchemaExists(db)) {
    return { ok: true, config: cfg, latestRun: null, runs: [], proposals: [], associations: [] };
  }
  const lim = clampInt(limit, 10, 1, 50);
  const runs = db.all('SELECT * FROM cognition_dream_runs ORDER BY started_at DESC LIMIT ?', lim).map(formatRun);
  const proposals = db.all(
    "SELECT id, kind, target_ref, summary, reason, payload_json, status, created_at, decided_at, run_id FROM cognition_memory_proposals ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT ?",
    Math.max(20, lim * 2),
  ).map((r) => ({
    id: r.id, kind: r.kind, targetRef: r.target_ref, summary: r.summary, reason: r.reason,
    payload: parseJson(r.payload_json, {}), status: r.status,
    createdAt: Number(r.created_at) || 0, decidedAt: r.decided_at == null ? null : Number(r.decided_at), runId: r.run_id || '',
  }));
  const associations = db.all(
    'SELECT id, run_id, left_ref, right_ref, relation, insight, confidence, created_at FROM cognition_dream_associations ORDER BY created_at DESC LIMIT ?',
    Math.max(20, lim * 3),
  ).map((r) => ({
    id: r.id, runId: r.run_id, leftRef: r.left_ref, rightRef: r.right_ref,
    relation: r.relation, insight: r.insight, confidence: Number(r.confidence) || 0, createdAt: Number(r.created_at) || 0,
  }));
  return { ok: true, config: cfg, latestRun: runs[0] || null, runs, proposals, associations };
}

export function decideMemoryProposal(db, { proposalId, decision, memoryStore = null, now = Date.now() } = {}) {
  if (!db || !dreamSchemaExists(db)) return { ok: false, error: '梦境提案表尚未初始化' };
  const id = String(proposalId ?? '').trim();
  const act = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : '';
  if (!id || !act) return { ok: false, error: '参数无效（需要 proposalId 与 approve/reject）' };
  const row = db.get('SELECT * FROM cognition_memory_proposals WHERE id = ?', id);
  if (!row) return { ok: false, error: '未找到提案' };
  if (row.status !== 'pending') return { ok: false, error: `提案已处理（${row.status}）` };
  const at = Number(now) || Date.now();
  let applied = false;
  if (act === 'approved' && memoryStore && typeof memoryStore.forget === 'function') {
    const payload = parseJson(row.payload_json, {});
    const dropId = payload.dropId ?? payload.id ?? null;
    if (dropId != null && (row.kind === 'merge' || row.kind === 'archive' || row.kind === 'supersede')) {
      try {
        // 保护 pinned / 核心个人 / 追问闭环记忆：绝不硬删核心/pinned 条目。
        const memRow = db.get('SELECT * FROM memory_facts WHERE id = ?', dropId);
        const protectedRow = memRow && (memRow.pinned === 1 || memRow.source === 'personal' || memRow.source === 'curiosity-loop');
        if (memRow && !protectedRow) {
          memoryStore.forget(dropId);
          applied = true;
        }
      } catch { /* ignore if missing */ }
    }
  }
  db.run('UPDATE cognition_memory_proposals SET status = ?, decided_at = ? WHERE id = ?', act, at, id);
  return { ok: true, id, status: act, applied };
}
