// V2.5 跨源「今日主动简报 + 可执行行动卡」内核：纯函数、零网络、零写操作。
// 输入是结构化内存快照；输出是确定性 JSON，所有展示文本先脱敏（控制符/双向符/物理路径/凭据）。
import { createHash } from 'node:crypto';

export const BRIEF_LIMITS = Object.freeze({
  maxActionCards: 3,
  maxItemsPerSource: 5,
  maxTitleChars: 96,
  maxDetailChars: 180,
  maxPromptChars: 240,
});

const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const PATH_RE = /[A-Za-z]:\\[^\s]+/g;
const SECRET_RE = /(?:sk-|gh[pousr]_|bearer\s+)[\w./+=-]+/gi;

function sanitizeText(value, maxChars) {
  const max = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : BRIEF_LIMITS.maxDetailChars;
  let text = String(value ?? '').slice(0, 4000);
  text = text.replace(UNSAFE_CHARS, ' ').replace(PATH_RE, '[path]').replace(SECRET_RE, '[redacted]');
  text = text.replace(/\s+/gu, ' ').trim();
  text = text.replace(PATH_RE, '[path]').replace(SECRET_RE, '[redacted]');
  const chars = Array.from(text);
  if (chars.length > max) return chars.slice(0, Math.max(0, max - 1)).join('') + '…';
  return text;
}

function safeCount(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? Math.min(number, 1_000_000) : 0;
}

function normalizeDate(value, now) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const d = new Date(now);
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function normalizeAgenda(input) {
  const off = { source: { enabled: false, status: 'unconfigured', count: 0, summary: '未开启' }, busyCount: 0, conflictCount: 0, freeHint: '' };
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.enabled !== true) return off;
  const busyCount = safeCount(input.busyCount);
  const conflictCount = safeCount(input.conflictCount);
  const intervals = (Array.isArray(input.intervals) ? input.intervals : [])
    .filter(slot => slot && Number.isSafeInteger(slot.start) && Number.isSafeInteger(slot.end) && slot.end > slot.start)
    .slice(0, 24)
    .map(slot => ({ start: slot.start, end: slot.end }));
  const freeHint = sanitizeText(input.freeHint, BRIEF_LIMITS.maxDetailChars);
  const status = busyCount > 0 || conflictCount > 0 || intervals.length > 0 ? 'ok' : 'empty';
  const summary = sanitizeText(
    '今日日历忙段 ' + busyCount + ' 个，提醒冲突 ' + conflictCount + ' 项' + (freeHint ? '；' + freeHint : ''),
    BRIEF_LIMITS.maxDetailChars
  );
  return { source: { enabled: true, status, count: busyCount, summary }, busyCount, conflictCount, freeHint, intervals };
}

function commitmentRows(list) {
  const rows = [];
  for (const item of Array.isArray(list) ? list : []) {
    const raw = item && typeof item === 'object'
      ? (item.title ?? item.goal ?? item.text ?? item.label ?? '')
      : item;
    const title = sanitizeText(raw, BRIEF_LIMITS.maxTitleChars);
    if (!title) continue;
    const row = { title };
    if (typeof item?.timeText === 'string' && item.timeText) row.time = sanitizeText(item.timeText, 32);
    else if (typeof item?.time === 'string' && item.time) row.time = sanitizeText(item.time, 32);
    rows.push(row);
  }
  return rows;
}

function normalizeCommitments(input) {
  const off = {
    source: { enabled: false, status: 'unconfigured', overdueCount: 0, todayCount: 0, waitingCount: 0, summary: '未开启' },
    overdue: [], today: [], waiting: [],
  };
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.enabled !== true) return off;
  const overdue = commitmentRows(input.overdue);
  const today = commitmentRows(input.today);
  const waiting = commitmentRows(input.waiting);
  const overdueCount = overdue.length;
  const todayCount = today.length;
  const waitingCount = waiting.length;
  const total = overdueCount + todayCount + waitingCount;
  const status = total > 0 ? 'ok' : 'empty';
  const summary = sanitizeText(
    total > 0
      ? '今日待办 ' + total + ' 项：已逾期 ' + overdueCount + '、今日待提醒 ' + todayCount + '、待你确认 ' + waitingCount
      : '今日暂无待办委托',
    BRIEF_LIMITS.maxDetailChars
  );
  return {
    source: { enabled: true, status, overdueCount, todayCount, waitingCount, summary },
    overdue: overdue.slice(0, BRIEF_LIMITS.maxItemsPerSource),
    today: today.slice(0, BRIEF_LIMITS.maxItemsPerSource),
    waiting: waiting.slice(0, BRIEF_LIMITS.maxItemsPerSource),
  };
}

function maskSender(value) {
  const text = sanitizeText(value, 96);
  if (!text) return '';
  const at = text.indexOf('@');
  if (at > 0) {
    const domain = text.slice(at + 1).replace(/\s+/g, '');
    return sanitizeText(text.slice(0, 1) + '***@' + domain, 48);
  }
  return sanitizeText(text, 32);
}

function normalizeMail(input) {
  const off = { source: { enabled: false, status: 'unconfigured', priorityCount: 0, summary: '未开启' }, items: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.enabled !== true) return off;
  const items = [];
  for (const row of Array.isArray(input.priority) ? input.priority : []) {
    if (!row || typeof row !== 'object') continue;
    items.push({
      subject: sanitizeText(row.subject, BRIEF_LIMITS.maxTitleChars) || '（无主题）',
      reason: sanitizeText(row.reason, 48) || '待核对',
      time: sanitizeText(row.time, 16),
      from: maskSender(row.from),
    });
  }
  const priorityCount = items.length;
  const status = priorityCount > 0 ? 'ok' : 'empty';
  const summary = sanitizeText(
    priorityCount > 0
      ? '高优未读邮件 ' + priorityCount + ' 封（仅统计标题与原因，不读取正文）'
      : '暂无高优未读邮件',
    BRIEF_LIMITS.maxDetailChars
  );
  return { source: { enabled: true, status, priorityCount, summary }, items: items.slice(0, BRIEF_LIMITS.maxItemsPerSource) };
}

function safePaperUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 300) return '';
  try {
    const parsed = new URL(value);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch { return ''; }
}

function normalizePapers(input) {
  const off = { source: { enabled: false, status: 'unconfigured', count: 0, summary: '未开启' }, items: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.enabled !== true) return off;
  const items = [];
  for (const row of Array.isArray(input.recent) ? input.recent : []) {
    if (!row || typeof row !== 'object') continue;
    const title = sanitizeText(row.title, BRIEF_LIMITS.maxTitleChars);
    if (!title) continue;
    items.push({
      id: sanitizeText(row.id, 64),
      title,
      topic: sanitizeText(row.topic, 60),
      url: safePaperUrl(row.url),
    });
  }
  const count = items.length;
  const status = count > 0 ? 'ok' : 'empty';
  const summary = sanitizeText(count > 0 ? '最新追踪论文 ' + count + ' 篇' : '暂无追踪论文更新', BRIEF_LIMITS.maxDetailChars);
  return { source: { enabled: true, status, count, summary }, items: items.slice(0, BRIEF_LIMITS.maxItemsPerSource) };
}

function normalizePkm(input) {
  const off = { source: { enabled: false, status: 'unconfigured', hitCount: 0, summary: '未开启' }, items: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.enabled !== true) return off;
  const items = [];
  for (const row of Array.isArray(input.hits) ? input.hits : []) {
    if (!row || typeof row !== 'object') continue;
    const relPath = sanitizeText(row.relPath, BRIEF_LIMITS.maxTitleChars).replace(/^\/+/, '');
    const heading = sanitizeText(row.heading, BRIEF_LIMITS.maxTitleChars);
    const snippet = sanitizeText(row.snippet, BRIEF_LIMITS.maxDetailChars);
    if (!relPath && !heading) continue;
    items.push({ refId: sanitizeText(row.refId, 64), relPath, heading, snippet });
  }
  const hitCount = items.length;
  const status = hitCount > 0 ? 'ok' : 'empty';
  const summary = sanitizeText(hitCount > 0 ? '本地笔记命中 ' + hitCount + ' 条' : '本地笔记暂无相关命中', BRIEF_LIMITS.maxDetailChars);
  return { source: { enabled: true, status, hitCount, summary }, items: items.slice(0, BRIEF_LIMITS.maxItemsPerSource) };
}

export function buildProactiveBrief(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawNow = Number(source.now);
  const now = Number.isFinite(rawNow) && rawNow > 0 ? Math.trunc(rawNow) : Date.now();
  const date = normalizeDate(source.date, now);
  const quietActive = source.quietActive === true;

  const agenda = normalizeAgenda(source.agenda);
  const commitments = normalizeCommitments(source.commitments);
  const mail = normalizeMail(source.mail);
  const papers = normalizePapers(source.papers);
  const pkm = normalizePkm(source.pkm);

  const cards = [];
  const pushCard = (priority, kind, sourceKey, title, detail, chatDraft) => {
    const cleanTitle = sanitizeText(title, BRIEF_LIMITS.maxTitleChars);
    const cleanDetail = sanitizeText(detail, BRIEF_LIMITS.maxDetailChars);
    const cleanDraft = sanitizeText(chatDraft, BRIEF_LIMITS.maxPromptChars);
    if (!cleanTitle || !cleanDraft) return;
    const id = 'pb_' + createHash('sha256')
      .update([date, kind, String(priority), cleanTitle, cleanDetail, cleanDraft].join('\n'))
      .digest('hex').slice(0, 12);
    cards.push({
      id, priority, kind,
      title: cleanTitle, detail: cleanDetail, source: sourceKey,
      chatDraft: cleanDraft, requiresConfirm: true,
    });
  };

  if (agenda.source.enabled && agenda.conflictCount > 0) {
    pushCard(1, 'reschedule-conflict', 'agenda',
      '日程与提醒冲突 ' + agenda.conflictCount + ' 处，建议顺延',
      '今日日历忙段 ' + agenda.busyCount + ' 个，有 ' + agenda.conflictCount + ' 项提醒与忙段重叠' +
        (agenda.freeHint ? '；' + agenda.freeHint : ''),
      '帮我核对今天日程和提醒的冲突，并建议新的空闲时段（请先预览再让我确认）');
  }
  if (commitments.source.enabled && (commitments.source.overdueCount + commitments.source.waitingCount) > 0) {
    const focus = [...commitments.overdue, ...commitments.waiting].slice(0, 3).map(row => row.title).join('、');
    pushCard(2, 'review-commitments', 'commitments',
      '处理逾期或待确认委托 ' + (commitments.source.overdueCount + commitments.source.waitingCount) + ' 项',
      '已逾期 ' + commitments.source.overdueCount + ' 项、待你确认 ' + commitments.source.waitingCount + ' 项' + (focus ? '：' + focus : ''),
      '帮我列出今天已逾期和待确认的委托，方便我逐条处理');
  }
  if (mail.source.enabled && mail.items.length > 0) {
    const first = mail.items[0];
    const senders = mail.items.slice(0, 3).map(row => row.from).filter(Boolean).join('、');
    pushCard(3, 'draft-mail-reply', 'mail',
      '高优邮件：' + first.subject + '（' + first.reason + '）',
      '高优未读 ' + mail.source.priorityCount + ' 封' + (first.time ? '，最近 ' + first.time : '') +
        (senders ? '，来自 ' + senders : '') + '；仅标题与原因，不含正文',
      '帮我整理今天需要关注的邮件重点，并先给出待确认的回复建议（未经我确认不要发送）');
  }
  if (papers.source.enabled && papers.items.length > 0) {
    const first = papers.items[0];
    pushCard(4, 'save-paper-reading', 'papers',
      '跟进论文：' + first.title,
      '最新追踪 ' + papers.source.count + ' 篇' + (first.topic ? '，主题 ' + first.topic : '') + '；收藏前先预览确认',
      '帮我速读最新追踪的这篇论文，如果值得跟进再生成加入阅读清单的确认卡片');
  }
  if (pkm.source.enabled && pkm.items.length > 0) {
    const first = pkm.items[0];
    pushCard(5, 'review-pkm-note', 'pkm',
      '复盘相关笔记：' + (first.heading || first.relPath),
      (first.relPath || '本地笔记') + (first.snippet ? ' · ' + first.snippet : '') + '；命中 ' + pkm.source.hitCount + ' 条',
      '结合我最近相关的本地笔记，帮我整理今天的复盘要点');
  }
  cards.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const actionCards = cards.slice(0, BRIEF_LIMITS.maxActionCards);

  const parts = [];
  if (agenda.source.enabled) {
    if (agenda.conflictCount > 0) parts.push('日程与提醒有 ' + agenda.conflictCount + ' 处冲突');
    else if (agenda.busyCount > 0) parts.push('今日日历忙段 ' + agenda.busyCount + ' 个');
  }
  if (commitments.source.enabled) {
    const urgent = commitments.source.overdueCount + commitments.source.waitingCount;
    if (urgent > 0) {
      parts.push('待处理委托 ' + urgent + ' 项（逾期 ' + commitments.source.overdueCount + ' · 待确认 ' + commitments.source.waitingCount + '）');
    } else if (commitments.source.todayCount > 0) {
      parts.push('今日待提醒 ' + commitments.source.todayCount + ' 项');
    }
  }
  if (mail.source.enabled && mail.source.priorityCount > 0) parts.push('高优未读邮件 ' + mail.source.priorityCount + ' 封');
  if (papers.source.enabled && papers.source.count > 0) parts.push('追踪论文 ' + papers.source.count + ' 篇');
  if (pkm.source.enabled && pkm.source.hitCount > 0) parts.push('本地笔记命中 ' + pkm.source.hitCount + ' 条');
  const base = parts.length ? '今日汇总：' + parts.join('；') + '。' : '今日暂无待处理冲突或高优事项';

  return {
    ok: true,
    date,
    generatedAt: now,
    quietActive,
    headline: sanitizeText(quietActive ? '夜间静默中 · ' + base : base, 240),
    sources: {
      agenda: agenda.source,
      commitments: commitments.source,
      mail: mail.source,
      papers: papers.source,
      pkm: pkm.source,
    },
    actionCards,
  };
}

const KEYWORD_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'into', 'onto', 'over', 'under',
  'about', 'have', 'has', 'had', 'are', 'was', 'were', 'will', 'would', 'can', 'could', 'should', 'not',
  'but', 'you', 'your', 'our', 'its', 'his', 'her', 'their', 'all', 'any', 'via', 'using', 'based',
  'toward', 'towards', 'between', 'through', 'without', 'within', 'upon', 'than', 'then', 'also', 'more',
  'most', 'such', 'new', 'review', 'survey', 'paper', 'study', 'analysis', 'model', 'models', 'learning',
  'method', 'methods', 'approach', 'approaches', 'results', 'data', 'system', 'systems', 'is', 'of', 'in',
  'on', 'to', 'a', 'an', 'as', 'at', 'by', 'or', 'be', 'it', 'path', 'redacted',
]);
const CJK_STOPWORDS = new Set([
  '今天', '明天', '提醒', '提醒我', '帮我', '我的', '一下', '这个', '那个', '什么', '怎么', '需要',
  '进行', '关于', '以及', '或者', '可以', '我们', '你们', '他们', '每日', '每周', '相关', '最新',
]);

export function selectPkmKeywords({ commitments, papers } = {}) {
  const texts = [];
  const pushText = value => {
    if (typeof value === 'string') { texts.push(value); return; }
    if (!value || typeof value !== 'object') return;
    for (const key of ['title', 'goal', 'text', 'topic', 'subject', 'name']) {
      if (typeof value[key] === 'string' && value[key].trim()) { texts.push(value[key]); break; }
    }
  };
  const pushList = value => { if (Array.isArray(value)) for (const item of value) pushText(item); };
  if (Array.isArray(commitments)) pushList(commitments);
  else if (commitments && typeof commitments === 'object') {
    for (const key of ['overdue', 'today', 'waiting', 'items', 'tasks']) pushList(commitments[key]);
  }
  if (Array.isArray(papers)) pushList(papers);
  else if (papers && typeof papers === 'object') {
    for (const key of ['recent', 'items', 'papers']) pushList(papers[key]);
  }

  const keywords = [];
  const seen = new Set();
  const add = word => {
    const keyword = String(word || '').trim();
    const length = Array.from(keyword).length;
    if (length < 2 || length > 24) return;
    const marker = keyword.toLowerCase();
    if (seen.has(marker)) return;
    seen.add(marker);
    keywords.push(keyword);
  };
  for (const raw of texts) {
    if (keywords.length >= 3) break;
    const text = sanitizeText(raw, 160);
    if (!text) continue;
    for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9+.-]{1,23}/g)) {
      if (keywords.length >= 3) break;
      const word = match[0].replace(/[.-]+$/g, '');
      if (word.length < 2 || KEYWORD_STOPWORDS.has(word.toLowerCase())) continue;
      add(word);
    }
    if (keywords.length >= 3) break;
    for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      if (keywords.length >= 3) break;
      const run = match[0];
      const parts = Math.ceil(run.length / 6);
      const size = Math.min(6, Math.ceil(run.length / parts));
      for (let i = 0; i < run.length && keywords.length < 3; i += size) {
        const chunk = run.slice(i, i + size);
        if (Array.from(chunk).length < 2 || CJK_STOPWORDS.has(chunk)) continue;
        add(chunk);
      }
    }
  }
  return keywords.slice(0, 3);
}
