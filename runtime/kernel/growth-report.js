// 认知成长周报生成器：汇总近 7 天真实本机数据（仓库、论文、追问、记忆、梦境关联），
// 并产出轻量 SVG 记忆簇图谱节点/边。纯函数 / 只读安全降级，绝不写盘或外发。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

function stableId(prefix, seed) {
  return `${prefix}_${createHash('sha256').update(String(seed)).digest('hex').slice(0, 12)}`;
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!file || !fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

function tokenizeSimple(text) {
  const clean = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s/_-]+/gu, ' ').trim();
  const out = new Set();
  for (const part of clean.split(/\s+/)) {
    if (part.length >= 2) out.add(part);
  }
  return out;
}

export function buildWeeklyGrowthReport({
  root = '',
  cfg = {},
  personalMemory = null,
  dreamLogs = null,
  curiosityState = null,
  githubState = null,
  paperState = null,
  now = Date.now(),
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const windowStart = nowMs - WEEK_MS;
  const life = cfg?.simulation?.lifeButler || {};
  const modules = life?.modules || {};

  // 1. 活跃仓库
  const configuredRepos = asArray(modules.github?.repos).map((r) => String(r || '').trim()).filter(Boolean);
  const ghRaw = githubState || (root ? readJsonSafe(path.join(root, 'state', 'github-activity.json'), null) : null);
  const ghEntries = asArray(ghRaw?.items || ghRaw?.repos || ghRaw?.events);
  const repoSeen = new Set();
  const activeRepos = [];
  for (const entry of ghEntries) {
    const p = entry?.payload && typeof entry.payload === 'object' ? entry.payload : {};
    const name = String(entry?.repo || entry?.fullName || entry?.name || p.repo || p.fullName || p.full_name || '').trim();
    if (!name || repoSeen.has(name.toLowerCase())) continue;
    repoSeen.add(name.toLowerCase());
    activeRepos.push({
      id: stableId('repo', name.toLowerCase()),
      name,
      stars: Number(entry?.stars ?? p.stars) || 0,
      summary: String(entry?.summary || entry?.title || p.summary || p.title || '持续监控中').slice(0, 100),
      updatedAt: Number(entry?.updatedAt || entry?.at || entry?.occurredAt || p.updatedAt || 0) || null,
    });
  }
  for (const name of configuredRepos) {
    if (repoSeen.has(name.toLowerCase())) continue;
    repoSeen.add(name.toLowerCase());
    activeRepos.push({
      id: stableId('repo', name.toLowerCase()),
      name,
      stars: 0,
      summary: '已纳入监控清单',
      updatedAt: null,
    });
  }

  // 2. 论文主题与近 7 天论文
  const paperTopics = [...new Set([
    ...asArray(modules.paper?.topics),
    ...asArray(modules.paper?.keywords),
  ].map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 20);

  const paperRaw = paperState || (root ? readJsonSafe(path.join(root, 'state', 'life-papers.json'), null) : null);
  const recentPapers = asArray(paperRaw?.items || paperRaw?.papers || paperRaw)
    .filter((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const p = entry.payload && typeof entry.payload === 'object' ? { ...entry.payload, ...entry } : entry;
      const ts = Number(p.publishedAt || p.occurredAt || p.createdAt || p.at || 0);
      return !ts || ts >= windowStart;
    })
    .slice(0, 12)
    .map((entry) => {
      const p = entry.payload && typeof entry.payload === 'object' ? { ...entry.payload, ...entry } : entry;
      const tldr = String(p.tldr || p.summary || p.abstract || '').slice(0, 160);
      return {
        id: stableId('paper', p.arxivId || p.doi || p.title || Math.random()),
        title: String(p.title || '未命名论文').slice(0, 120),
        topic: String(p.topic || (asArray(p.keywords)[0] ?? '')).slice(0, 40),
        summary: tldr,
        tldr,
        url: String(p.url || (p.arxivId ? `https://arxiv.org/abs/${p.arxivId}` : '')).slice(0, 240),
        at: Number(p.publishedAt || p.occurredAt || p.createdAt || p.at || 0) || null,
      };
    });

  // 3. 待跟进事项（来自主动追问队列）
  const curItems = asArray(curiosityState?.items || curiosityState);
  const pendingFollowups = curItems
    .filter((it) => it && (it.status === 'pending' || it.status === 'asked'))
    .slice(0, 12)
    .map((it) => ({
      id: String(it.id || stableId('fu', it.subject || '')),
      subject: String(it.subject || '').slice(0, 100),
      status: String(it.status || 'pending'),
      category: String(it.category || 'general'),
      askCount: Number(it.askCount ?? it.ask_count ?? 0) || 0,
      nextAskAt: Number(it.nextAskAt ?? it.next_ask_at ?? 0) || null,
    }));

  // 4. 新沉淀的习惯与事实（每项带稳定 id，供前端修正/删除）
  const memItems = asArray(personalMemory?.facts || personalMemory?.items || personalMemory);
  const newHabitsAndFacts = memItems
    .filter((m) => {
      if (!m || typeof m !== 'object' || !m.fact) return false;
      const ts = Number(m.lastSeenAt || m.updatedAt || m.createdAt || 0);
      return !ts || ts >= windowStart;
    })
    .slice(0, 24)
    .map((m) => ({
      id: m.id != null ? String(m.id) : stableId('fact', `${m.topic || ''}:${m.fact}`),
      topic: String(m.topic || '日常记录').slice(0, 60),
      fact: String(m.fact).slice(0, 240),
      source: String(m.source || 'personal').slice(0, 40),
      confidence: Number.isFinite(Number(m.confidence)) ? Number(m.confidence) : 0.7,
      lastSeenAt: Number(m.lastSeenAt || m.updatedAt || m.createdAt || 0) || null,
    }));

  // 5. 梦境整理亮点
  const dreamRuns = asArray(dreamLogs?.runs);
  const dreamAssocs = asArray(dreamLogs?.associations);
  const dreamHighlights = [];
  for (const run of dreamRuns.slice(0, 5)) {
    const ts = Number(run?.startedAt || run?.started_at || 0);
    if (ts && ts < windowStart) continue;
    dreamHighlights.push({
      id: String(run?.id || stableId('dream', ts)),
      kind: 'run',
      text: String(run?.summaryText || run?.summary_text || '完成一轮记忆整理').slice(0, 200),
      at: ts || null,
    });
  }
  for (const assoc of dreamAssocs.slice(0, 8)) {
    const ts = Number(assoc?.createdAt || assoc?.created_at || 0);
    if (ts && ts < windowStart) continue;
    dreamHighlights.push({
      id: String(assoc?.id || stableId('assoc', assoc?.insight || '')),
      kind: 'association',
      text: String(assoc?.insight || '').slice(0, 200),
      relation: String(assoc?.relation || ''),
      at: ts || null,
    });
  }

  // 6. 轻量 SVG 记忆簇图谱（节点 + 边）
  const graphNodes = [];
  const graphEdges = [];
  const topicNodeIds = new Map();
  const addNode = (id, label, group, weight = 1) => {
    if (!id || graphNodes.some((n) => n.id === id)) return;
    graphNodes.push({ id, label: String(label).slice(0, 28), group, weight });
  };

  for (const topic of paperTopics.slice(0, 8)) {
    const nid = stableId('topic', topic.toLowerCase());
    topicNodeIds.set(topic.toLowerCase(), nid);
    addNode(nid, topic, 'topic', 2);
  }
  for (const repo of activeRepos.slice(0, 8)) {
    addNode(repo.id, repo.name.split('/').pop() || repo.name, 'repo', 2);
  }
  for (const fact of newHabitsAndFacts.slice(0, 12)) {
    const fid = `fact:${fact.id}`;
    addNode(fid, fact.fact.slice(0, 18), 'fact', 1);
    const topicKey = fact.topic.toLowerCase();
    if (topicNodeIds.has(topicKey)) {
      graphEdges.push({ from: fid, to: topicNodeIds.get(topicKey), relation: 'belongs_to' });
    }
    const ft = tokenizeSimple(`${fact.topic} ${fact.fact}`);
    for (const [tk, tid] of topicNodeIds.entries()) {
      if (tk === topicKey) continue;
      if (ft.has(tk)) graphEdges.push({ from: fid, to: tid, relation: 'mentions' });
    }
    for (const repo of activeRepos.slice(0, 8)) {
      const shortName = (repo.name.split('/').pop() || '').toLowerCase();
      if (shortName.length >= 2 && ft.has(shortName)) {
        graphEdges.push({ from: fid, to: repo.id, relation: 'relates_repo' });
      }
    }
  }
  for (const paper of recentPapers.slice(0, 6)) {
    addNode(paper.id, paper.title.slice(0, 18), 'paper', 1);
    const pt = paper.topic.toLowerCase();
    if (pt && topicNodeIds.has(pt)) {
      graphEdges.push({ from: paper.id, to: topicNodeIds.get(pt), relation: 'covers' });
    }
  }
  for (const fu of pendingFollowups.slice(0, 6)) {
    const fuid = `fu:${fu.id}`;
    addNode(fuid, fu.subject.slice(0, 16), 'followup', 1);
    if (graphNodes.length > 1) {
      const firstTopic = [...topicNodeIds.values()][0];
      if (firstTopic && tokenizeSimple(fu.subject).size > 0) {
        for (const [tk, tid] of topicNodeIds.entries()) {
          if (fu.subject.toLowerCase().includes(tk)) {
            graphEdges.push({ from: fuid, to: tid, relation: 'tracks' });
          }
        }
      }
    }
  }

  return {
    ok: true,
    periodDays: 7,
    generatedAt: nowMs,
    windowStart,
    windowEnd: nowMs,
    counts: {
      activeRepos: activeRepos.length,
      paperTopics: paperTopics.length,
      recentPapers: recentPapers.length,
      pendingFollowups: pendingFollowups.length,
      newHabitsAndFacts: newHabitsAndFacts.length,
      dreamHighlights: dreamHighlights.length,
    },
    activeRepos,
    paperTopics,
    recentPapers,
    pendingFollowups,
    newHabitsAndFacts,
    dreamHighlights,
    graphNodes: graphNodes.slice(0, 36),
    graphEdges: graphEdges.slice(0, 60),
  };
}

export function renderWeeklyReportMarkdown(report = {}) {
  const start = report.windowStart ? new Date(report.windowStart).toISOString().slice(0, 10) : '';
  const end = report.windowEnd ? new Date(report.windowEnd).toISOString().slice(0, 10) : '';
  const lines = [
    `# 小鲸鱼认知成长周报（${start} ~ ${end}）`,
    '',
    `- 活跃仓库：${report.counts?.activeRepos ?? 0} 个`,
    `- 论文方向：${report.counts?.paperTopics ?? 0} 个（近期论文 ${report.counts?.recentPapers ?? 0} 篇）`,
    `- 待跟进追问：${report.counts?.pendingFollowups ?? 0} 条`,
    `- 新沉淀习惯与事实：${report.counts?.newHabitsAndFacts ?? 0} 条`,
    `- 梦境整理亮点：${report.counts?.dreamHighlights ?? 0} 条`,
    '',
  ];
  if (asArray(report.activeRepos).length) {
    lines.push('## 活跃仓库');
    for (const r of report.activeRepos) lines.push(`- **${r.name}**：${r.summary}`);
    lines.push('');
  }
  if (asArray(report.paperTopics).length) {
    lines.push('## 论文关注方向');
    lines.push(report.paperTopics.map((t) => `\`${t}\``).join(' · '));
    lines.push('');
  }
  if (asArray(report.recentPapers).length) {
    lines.push('## 近期关注论文');
    for (const p of report.recentPapers) {
      lines.push(`- ${p.title}${p.topic ? `（${p.topic}）` : ''}${p.tldr ? `：${p.tldr}` : ''}`);
    }
    lines.push('');
  }
  if (asArray(report.newHabitsAndFacts).length) {
    lines.push('## 新沉淀的习惯与事实');
    for (const f of report.newHabitsAndFacts) lines.push(`- [${f.topic}] ${f.fact}（ID: \`${f.id}\`）`);
    lines.push('');
  }
  if (asArray(report.pendingFollowups).length) {
    lines.push('## 待跟进事项');
    for (const f of report.pendingFollowups) lines.push(`- ${f.subject}（${f.status}，已提醒 ${f.askCount} 次）`);
    lines.push('');
  }
  if (asArray(report.dreamHighlights).length) {
    lines.push('## 梦境整理亮点');
    for (const h of report.dreamHighlights) lines.push(`- ${h.text}`);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}
