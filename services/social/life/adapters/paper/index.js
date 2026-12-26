// 只读论文适配器：OpenAlex（默认）/ arXiv 两条来源，只保留标题、机构、会议、
// 发布时间、摘要压缩与中文速读；不搬运全文、不落原始响应。
//
// 中文速读（TLDR）由外部注入的 summarizer 生成；没有模型时退回「摘要第一句」
// 并标注 abstract-compress；没有摘要时标注 title-only。任何情况下都不编造。

import crypto from 'node:crypto';
import { sanitizeTitle, redactText } from '../../kernel/redact.js';
import { blocks, firstTag, linkOf, isoToMs } from '../xml.js';

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_TOPICS = Object.freeze(['cs.AI', 'cs.CL', 'cs.CV', 'cs.LG']);
const MAX_TOPICS = 8;
const MAX_KEYWORDS = 10;
const MAX_RESULTS = 50;
const evidence = Symbol('paper-selection');

// Only compare configured keywords against the original text. Some long
// English words are intentionally masked by the general-purpose redactor.
function includesKeyword(text, word) {
  const ascii = c => /[a-z0-9_]/.test(c || '');
  let start = 0;
  while (word && (start = text.indexOf(word, start)) !== -1) {
    if ((!ascii(word[0]) || !ascii(text[start - 1])) &&
        (!ascii(word.at(-1)) || !ascii(text[start + word.length]))) return true;
    start++;
  }
  return false;
}

function mentionsGithub(text) {
  // A plain repository link is a hint, never proof of code or licensing.
  const links = /(?:^|[\s(（<【：])https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})\/?(?=$|[\s)。；，）>】]|[,;!?](?:\s|$))/gi;
  for (const [, user, path] of text.matchAll(links)) {
    const repo = path.replace(/\.$/, '');
    if (!user.endsWith('-') && !user.includes('--') && repo && !repo.includes('..') &&
        !repo.endsWith('.') && !/\.git$/i.test(repo)) return true;
  }
  return false;
}

function arxivNumber(url) {
  if (typeof url !== 'string') return null;
  return /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/(\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}(?:v[1-9]\d*)?)(?:\.pdf)?$/i.exec(url)?.[1] ?? null;
}

function conflictingPreprints(ids) {
  return new Set(ids.filter(Boolean).map(id => id.replace(/v\d+$/i, ''))).size > 1;
}

function paperEvidence({ title, abstract, arxivId, doi, keywords }) {
  const canonical = typeof doi === 'string' &&
    /^(?:https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/[a-z0-9()_.:/-]{1,130})$/i.exec(doi.trim());
  const identifier = canonical && !canonical[1].includes('..') ? canonical[1].toLowerCase() : null;
  if (!arxivId && !identifier) return null;
  const clean = text => text.toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ');
  const fields = [clean(title), clean(abstract)];
  return {
    doi: identifier, arxivId,
    projectMatch: keywords.some(word => fields.some(text => includesKeyword(text, clean(word).trim()))),
    githubMention: mentionsGithub(abstract)
  };
}

const TOPIC_PHRASES = Object.freeze({
  'cs.ai': 'artificial intelligence',
  'cs.cl': 'computational linguistics',
  'cs.cv': 'computer vision',
  'cs.lg': 'machine learning'
});

export function allowedHosts(config = {}) {
  return String(config?.source ?? '') === 'arxiv' ? ['export.arxiv.org'] : ['api.openalex.org'];
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function stringList(value, max, maxChars) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const text = String(item ?? '').trim().slice(0, maxChars);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function topicPhrase(topic) {
  const raw = String(topic ?? '').trim();
  if (!raw) return '';
  const mapped = TOPIC_PHRASES[raw.toLowerCase()];
  if (mapped) return mapped;
  return raw;
}

function arxivQuery(topics, keywords) {
  const catParts = [];
  const phraseParts = [];
  for (const topic of topics) {
    const text = String(topic ?? '').trim();
    if (/^[a-z-]+\.[A-Z]{2}$/i.test(text)) catParts.push(`cat:${text}`);
    else if (text) {
      const clean = text.replace(/"/g, '');
      phraseParts.push(`ti:"${clean}"`, `abs:"${clean}"`);
    }
  }
  for (const keyword of keywords) {
    const text = String(keyword ?? '').trim();
    if (text) {
      const clean = text.replace(/"/g, '');
      phraseParts.push(`ti:"${clean}"`, `abs:"${clean}"`);
    }
  }
  if (catParts.length && phraseParts.length) {
    return `(${catParts.join(' OR ')}) AND (${phraseParts.join(' OR ')})`;
  }
  const all = [...catParts, ...phraseParts];
  return all.length ? all.join(' OR ') : 'cat:cs.AI';
}

const STOP_TOKENS = new Set(['for', 'and', 'the', 'with', 'from', 'into', 'via', 'using', 'based', 'over', 'towards', 'model', 'models', 'learning', 'neural', 'deep', 'large', 'ai', 'ml']);

function stripUrlsForMatch(text) {
  return String(text ?? '').replace(/https?:\/\/\S+|www\.\S+/gi, ' ').toLowerCase();
}

function paperRelevanceScore(paper, topics, keywords) {
  const phrases = [];
  for (const raw of [...(Array.isArray(topics) ? topics : []), ...(Array.isArray(keywords) ? keywords : [])]) {
    const text = String(raw ?? '').trim();
    if (!text || /^[a-z-]+\.[A-Z]{2}$/i.test(text)) continue;
    phrases.push(text.toLowerCase());
  }
  if (!phrases.length) return { hasFilter: false, score: 0 };
  const titleLow = stripUrlsForMatch(paper?.title);
  const absLow = stripUrlsForMatch(paper?.abstract);
  let score = 0;
  for (const phrase of phrases) {
    if (includesKeyword(titleLow, phrase)) score += 6;
    if (includesKeyword(absLow, phrase)) score += 4;
    const tokens = phrase.split(/[\s/,_-]+/).filter((t) => t.length >= 3 && !STOP_TOKENS.has(t));
    for (const tok of tokens) {
      if (includesKeyword(titleLow, tok) || includesKeyword(absLow, tok)) score += 2;
    }
  }
  return { hasFilter: true, score };
}

function windowDates(nowMs, windowDays) {
  const days = Math.max(1, Number(windowDays) || 7);
  const to = new Date(nowMs).toISOString().slice(0, 10);
  const from = new Date(nowMs - days * DAY).toISOString().slice(0, 10);
  return { from, to };
}

function openAlexUrl({ phrase, from, to, perPage }) {
  const params = new URLSearchParams();
  params.set('filter', `from_publication_date:${from},to_publication_date:${to},type:article`);
  if (phrase) params.set('search', phrase);
  params.set('sort', 'publication_date:desc');
  params.set('per-page', String(perPage));
  return `https://api.openalex.org/works?${params.toString()}`;
}

function normalizeDoi(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const match = /(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)/.exec(text);
  return match ? match[1].replace(/[.,;]+$/, '') : '';
}

function arxivIdOf(work) {
  const urls = [];
  for (const location of Array.isArray(work?.locations) ? work.locations : []) {
    if (location?.landing_page_url) urls.push(String(location.landing_page_url));
    if (location?.pdf_url) urls.push(String(location.pdf_url));
  }
  if (work?.primary_location?.landing_page_url) urls.push(String(work.primary_location.landing_page_url));
  const match = /arxiv\.org\/(?:abs|pdf)\/([^?#\s]+?)(?:\.pdf)?(?:[?#]|$)/i.exec(urls.join(' '));
  return match ? decodeURIComponent(match[1]) : '';
}

export function reconstructAbstract(inverted) {
  if (!inverted || typeof inverted !== 'object' || Array.isArray(inverted)) return '';
  const pairs = [];
  for (const [word, positions] of Object.entries(inverted)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      const index = Number(position);
      if (Number.isFinite(index)) pairs.push([index, word]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs.map(([, word]) => word).join(' ').replace(/\s+/g, ' ').trim().slice(0, 2400);
}

export function firstSentence(abstract) {
  const text = String(abstract ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const match = /^(.{20,220}?[。！？.!?])(?:\s|$)/.exec(text);
  const sentence = match ? match[1] : text;
  const chars = Array.from(sentence);
  return chars.length > 180 ? `${chars.slice(0, 179).join('')}…` : sentence;
}

export function parseOpenAlexWork(work, { nowMs = Date.now() } = {}) {
  if (!work || typeof work !== 'object') return null;
  const title = sanitizeTitle(work.title || work.display_name || '', 140);
  if (!title) return null;
  const doi = normalizeDoi(work.doi);
  const arxivId = arxivIdOf(work);
  const publicationDate = String(work.publication_date ?? '').slice(0, 10);
  const parsed = Date.parse(publicationDate);
  const published = Number.isFinite(parsed) ? parsed : nowMs;
  const venueName = String(work.primary_location?.source?.display_name ?? '').trim();
  const venue = venueName || (arxivId ? 'arXiv' : '');
  const year = Number(work.publication_year) || (publicationDate ? Number(publicationDate.slice(0, 4)) : null);
  const institutions = [];
  for (const authorship of Array.isArray(work.authorships) ? work.authorships : []) {
    for (const institution of Array.isArray(authorship?.institutions) ? authorship.institutions : []) {
      const name = String(institution?.display_name ?? '').replace(/\s+/g, ' ').trim();
      if (name && !institutions.includes(name)) institutions.push(name);
    }
  }
  const authors = (Array.isArray(work.authorships) ? work.authorships : [])
    .map((item) => String(item?.author?.display_name ?? '').trim())
    .filter(Boolean)
    .slice(0, 8);
  const abstract = reconstructAbstract(work.abstract_inverted_index);
  const landing = String(work.primary_location?.landing_page_url ?? '').trim()
    || (doi ? `https://doi.org/${doi}` : '')
    || String(work.id ?? '');
  return {
    title,
    doi,
    arxivId,
    publicationDate,
    published,
    venue,
    year,
    institutions: institutions.slice(0, 2),
    authors,
    abstract,
    url: landing
  };
}

function sameTitle(a, b) {
  const left = String(a ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const right = String(b ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return Boolean(left) && left === right;
}

function preferPaper(candidate, current) {
  if (!current) return candidate;
  const candidatePublished = Boolean(candidate.doi) || !/arxiv/i.test(candidate.venue || '');
  const currentPublished = Boolean(current.doi) || !/arxiv/i.test(current.venue || '');
  if (candidatePublished && !currentPublished) return candidate;
  return current;
}

/** 去重顺序：DOI > arXiv id > 标题+年份；优先正式发表版本，摘要取更完整的一份。 */
export function dedupePapers(list) {
  const groups = [];
  for (const paper of Array.isArray(list) ? list : []) {
    if (!paper || !paper.title) continue;
    const group = groups.find((item) => (
      (paper.doi && item.doi && paper.doi.toLowerCase() === item.doi.toLowerCase())
      || (paper.arxivId && item.arxivId && paper.arxivId.toLowerCase() === item.arxivId.toLowerCase())
      || (sameTitle(paper.title, item.title) && Number(paper.year || 0) === Number(item.year || 0))
    ));
    if (!group) {
      groups.push({ ...paper, institutions: [...(paper.institutions || [])] });
      continue;
    }
    const winner = preferPaper(paper, group);
    const loser = winner === paper ? group : paper;
    Object.assign(group, winner);
    group.doi = group.doi || loser.doi || '';
    group.arxivId = group.arxivId || loser.arxivId || '';
    group.venue = group.venue || loser.venue || '';
    group.year = group.year || loser.year || null;
    group.publicationDate = group.publicationDate || loser.publicationDate || '';
    group.url = group.url || loser.url || '';
    if (String(loser.abstract || '').length > String(group.abstract || '').length) group.abstract = loser.abstract;
    const institutions = [...(group.institutions || [])];
    for (const name of loser.institutions || []) if (!institutions.includes(name)) institutions.push(name);
    group.institutions = institutions.slice(0, 2);
    if (!group.authors?.length) group.authors = loser.authors || [];
  }
  return groups;
}

function paperKey(paper) {
  if (paper.doi) return `doi:${paper.doi.toLowerCase()}`;
  if (paper.arxivId) return `arxiv:${paper.arxivId.toLowerCase()}`;
  const digest = crypto.createHash('sha1').update(`${paper.title}\u0000${paper.year ?? ''}`).digest('hex').slice(0, 20);
  return `title:${digest}`;
}

function paperDraft(paper, { tldr = null, tldrSource = 'title-only' } = {}) {
  return {
    kind: 'paper',
    externalId: paper.doi || paper.arxivId || null,
    title: paper.title,
    summary: tldr,
    startsAt: paper.published,
    status: 'open',
    dedupeKey: paperKey(paper),
    sourceRef: paper.arxivId || paper.doi || '',
    source: 'paper',
    meta: {
      url: paper.url,
      doi: paper.doi || null,
      arxivId: paper.arxivId || null,
      venue: paper.venue || null,
      year: paper.year || null,
      publicationDate: paper.publicationDate || null,
      authors: paper.authors || [],
      institutions: paper.institutions || [],
      tldr: tldr || null,
      tldrSource
    }
  };
}

function fallbackSummary(paper) {
  if (!paper.abstract) return { text: null, source: 'title-only' };
  const sentence = firstSentence(paper.abstract).replace(/https?:\/\/github\.com\/\S+/gi, '[链接]');
  return sentence ? { text: sentence, source: 'abstract-compress' } : { text: null, source: 'title-only' };
}

const ZH_MIN_RE = /[\u4e00-\u9fff]{6,}/u;

function cleanZhSummary(raw) {
  const text = typeof raw === 'string' ? raw : raw?.text;
  const clean = redactText(String(text ?? ''))
    .replace(/^(?:TL;?DR|中文速读|摘要|总结)\s*[:：]\s*/iu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || !ZH_MIN_RE.test(clean)) return '';
  return Array.from(clean).slice(0, 300).join('');
}

const PURE_ENGLISH_PROSE_RE = /[A-Za-z]{4,}(?:\s+[A-Za-z]{2,}){2,}/;

async function summarizePaper(paper, summarizer, logger, { retryZh = false } = {}) {
  const fallback = fallbackSummary(paper);
  if (fallback.source === 'title-only' || typeof summarizer !== 'function') return fallback;
  const invoke = async (extra = {}) => {
    const result = await summarizer({
      title: paper.title,
      abstract: paper.abstract,
      venue: paper.venue,
      year: paper.year,
      ...extra,
    });
    const text = typeof result === 'string' ? result : result?.text;
    return redactText(String(text ?? '')).replace(/^(?:TL;?DR|中文速读)\s*[:：]\s*/iu, '').replace(/\s+/g, ' ').trim();
  };
  try {
    let clean = await invoke(retryZh ? { retryChinese: true, instruction: '请务必只用简体中文输出一句论文核心速读，禁止英文句子' } : {});
    if (clean && !retryZh && !/[\u4e00-\u9fff]/u.test(clean) && PURE_ENGLISH_PROSE_RE.test(clean)) {
      const retried = await invoke({ retryChinese: true, instruction: '请务必只用简体中文输出一句论文核心速读，禁止英文句子' });
      if (retried) clean = retried;
    }
    if (clean) return { text: Array.from(clean).slice(0, 300).join(''), source: 'model' };
  } catch (error) {
    logger?.('warn', `论文速读生成失败，改用摘要压缩：${error?.message ?? error}`);
  }
  return fallback;
}

export function parseArxivEntry(entry, { nowMs = Date.now() } = {}) {
  const link = linkOf(entry) || firstTag(entry, 'id');
  const title = sanitizeTitle(firstTag(entry, 'title'), 140);
  const arxivId = String(link || '').split('/abs/').pop() || String(link || '');
  if (!title || !arxivId) return null;
  const published = isoToMs(firstTag(entry, 'published')) ?? isoToMs(firstTag(entry, 'updated')) ?? nowMs;
  const abstract = redactText(firstTag(entry, 'summary'));
  const doi = normalizeDoi(firstTag(entry, 'doi') || firstTag(entry, 'journal_ref'));
  const journalRef = String(firstTag(entry, 'journal_ref') ?? '').slice(0, 80);
  const authorBlocks = blocks(entry, 'author');
  const authors = authorBlocks
    .map((block) => firstTag(block, 'name'))
    .filter(Boolean)
    .slice(0, 8);
  const institutions = [];
  for (const block of authorBlocks) {
    const aff = String(firstTag(block, 'affiliation') ?? '').replace(/\s+/g, ' ').trim();
    if (aff && !institutions.includes(aff)) institutions.push(aff);
    if (institutions.length >= 2) break;
  }
  return {
    title,
    doi,
    arxivId: decodeURIComponent(arxivId.replace(/\.pdf$/i, '')),
    publicationDate: new Date(published).toISOString().slice(0, 10),
    published,
    venue: journalRef || 'arXiv',
    year: new Date(published).getUTCFullYear(),
    institutions,
    authors,
    abstract,
    url: `https://arxiv.org/abs/${encodeURIComponent(arxivId.replace(/\.pdf$/i, ''))}`
  };
}

async function fetchOpenAlex({ topics, keywords, count, windowDays, http, nowMs, selection }) {
  const phrases = [...new Set([...topics.map(topicPhrase), keywords.join(' ')].map((item) => String(item).trim()).filter(Boolean))];
  const perPage = Math.max(10, Math.min(MAX_RESULTS, count * 3));
  const { from, to } = windowDates(nowMs, windowDays);
  const papers = [];
  for (const phrase of phrases) {
    const url = openAlexUrl({ phrase, from, to, perPage });
    const response = await http.fetch(url, { headers: { accept: 'application/json' } });
    let payload;
    try { payload = JSON.parse(response.body); } catch (error) { throw new Error(`OpenAlex 响应不是合法 JSON：${error?.message ?? error}`); }
    if (selection && (response.status !== 200 || response.url !== url || !Array.isArray(payload?.results))) selection.valid = false;
    for (const work of Array.isArray(payload?.results) ? payload.results : []) {
      const paper = parseOpenAlexWork(work, { nowMs });
      if (paper && selection?.valid) {
        const locations = [work.primary_location, ...(Array.isArray(work.locations) ? work.locations : [])];
        const ids = locations.flatMap(place => [place?.landing_page_url, place?.pdf_url]).map(arxivNumber);
        const arxivId = ids.find(Boolean) ?? null;
        const title = work.title || work.display_name;
        paper[evidence] = typeof title === 'string' && !conflictingPreprints(ids) && paper.published <= nowMs &&
          new Date(paper.published).toISOString().slice(0, 10) === work.publication_date
          ? paperEvidence({ title, abstract: paper.abstract, arxivId, doi: work.doi, keywords }) : null;
      }
      if (paper) papers.push(paper);
    }
  }
  return papers;
}

async function fetchArxiv({ topics, keywords, count, http, nowMs, selection }) {
  const query = arxivQuery(topics, keywords);
  const maxResults = Math.min(MAX_RESULTS, Math.max(25, count * 6));
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(query)}&sortBy=submittedDate&sortOrder=descending&max_results=${maxResults}`;
  const response = await http.fetch(url, { headers: { accept: 'application/atom+xml' } });
  const body = String(response.body ?? '');
  if (!body.trim()) throw new Error('arXiv 响应为空');
  const entries = blocks(body, 'entry');
  if (!entries.length && !/<(?:[\w.-]+:)?feed\b/i.test(body)) throw new Error('不是有效的 Atom feed');
  if (selection && (response.status !== 200 || response.url !== url ||
      !/<(?:[\w.-]+:)?feed\b/i.test(body) || !/<\/(?:[\w.-]+:)?feed\s*>/i.test(body))) selection.valid = false;
  return entries.map(entry => {
    const paper = parseArxivEntry(entry, { nowMs });
    if (paper && selection?.valid) {
      const id = firstTag(entry, 'id') || linkOf(entry);
      const arxivId = arxivNumber(id);
      const stamp = firstTag(entry, 'published') || firstTag(entry, 'updated');
      paper[evidence] = arxivId && !conflictingPreprints([arxivId, arxivNumber(linkOf(entry))]) && paper.published <= nowMs &&
        new Date(paper.published).toISOString() === stamp.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z')
        ? paperEvidence({ title: firstTag(entry, 'title'), abstract: firstTag(entry, 'summary'),
          arxivId, doi: firstTag(entry, 'doi'), keywords }) : null;
    }
    return paper;
  }).filter(Boolean);
}

const SEEN_PAPER_TTL_MS = 90 * DAY;
const SEEN_PAPER_MAX_KEYS = 1500;

function parseSeenPaperCursor(rawCursor, nowMs) {
  const seen = new Map();
  let parsed = rawCursor;
  if (typeof rawCursor === 'string' && rawCursor.trim()) {
    try { parsed = JSON.parse(rawCursor); } catch { parsed = null; }
  }
  const cutoff = nowMs - SEEN_PAPER_TTL_MS;
  const rawSeen = parsed && typeof parsed === 'object' ? parsed.seenPaperKeys : null;
  if (Array.isArray(rawSeen)) {
    for (const k of rawSeen) {
      const key = String(k ?? '').trim();
      if (key) seen.set(key, nowMs);
    }
  } else if (rawSeen && typeof rawSeen === 'object') {
    for (const [k, ts] of Object.entries(rawSeen)) {
      const key = String(k ?? '').trim();
      const at = Number(ts);
      if (key && Number.isFinite(at) && at >= cutoff) seen.set(key, at);
    }
  }
  return seen;
}

function serializeSeenPaperCursor(seenMap, nowMs) {
  const cutoff = nowMs - SEEN_PAPER_TTL_MS;
  const entries = [...seenMap.entries()]
    .filter(([k, ts]) => k && Number.isFinite(ts) && ts >= cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SEEN_PAPER_MAX_KEYS);
  return { v: 1, seenPaperKeys: Object.fromEntries(entries) };
}

export default {
  id: 'paper',
  maxBytes: 2 * 1024 * 1024,
  allowedHosts,
  async sync({ config, http, now, cursor = null, limit = 20, summarizer = null, log = null, preview = false, reason = 'schedule', recordPapers }) {
    const nowMs = now();
    const source = String(config?.source ?? '') === 'arxiv' ? 'arxiv' : 'openalex';
    const topics = stringList(config?.topics, MAX_TOPICS, 40);
    const keywords = stringList(config?.keywords, MAX_KEYWORDS, 60);
    const effectiveTopics = topics.length ? topics : [...DEFAULT_TOPICS];
    const count = clamp(config?.count, 1, 20, 5);
    const windowDays = clamp(config?.windowDays, 1, 30, 7);
    const maxItems = Math.min(count, Math.max(1, Number(limit) || 20));
    const selection = !preview && recordPapers ? { valid: true } : null;
    // 项目论文采样（recordPapers）与首轮建样（reason === 'initial'）必须保留完整候选列表，
    // 不能在正式投递前就写入 seenPaperKeys 导致首日推送或 paperSelection() 被清空。
    const useSeenDedup = !preview && !selection && reason !== 'initial';
    const raw = source === 'arxiv'
      ? await fetchArxiv({ topics: effectiveTopics, keywords, count, http, nowMs, selection })
      : await fetchOpenAlex({ topics: effectiveTopics, keywords, count: Math.max(count, 5), windowDays, http, nowMs, selection });
    const since = nowMs - windowDays * DAY;
    const seenMap = useSeenDedup ? parseSeenPaperCursor(cursor, nowMs) : new Map();
    const rawDeduped = dedupePapers(raw.filter((paper) => paper.published >= since));
    // arXiv 本地相关性精排与过滤（仅非 selection 模式）：保留 paper-selection 契约的原始顺序与全部 projectMatch:false 条目。
    const scored = rawDeduped.map((paper) => ({
      paper,
      rel: paperRelevanceScore(paper, effectiveTopics, keywords),
    }));
    const hasFilter = scored.some((x) => x.rel.hasFilter);
    const hasPositive = scored.some((x) => x.rel.score > 0);
    const deduped = (source === 'arxiv' && !selection && hasFilter && hasPositive ? scored.filter((x) => x.rel.score > 0) : scored)
      .sort((a, b) => (!selection && hasPositive ? (b.rel.score - a.rel.score) : 0) || (b.paper.published - a.paper.published))
      .map((x) => x.paper);
    // 先过滤已见论文再调用 summarizer，避免对旧论文重复消耗 LLM Token。
    const freshPapers = [];
    let skippedSeen = 0;
    for (const paper of deduped) {
      if (useSeenDedup) {
        const key = paperKey(paper);
        const altKeys = [
          paper.doi ? `doi:${String(paper.doi).toLowerCase()}` : '',
          paper.arxivId ? `arxiv:${String(paper.arxivId).toLowerCase()}` : '',
          paper.url ? `url:${String(paper.url).trim()}` : '',
        ].filter(Boolean);
        if (seenMap.has(key) || altKeys.some((k) => seenMap.has(k))) {
          skippedSeen += 1;
          continue;
        }
      }
      freshPapers.push(paper);
      if (freshPapers.length >= maxItems) break;
    }
    let batchResults = null;
    if (typeof summarizer?.batch === 'function' && freshPapers.length > 0) {
      try {
        const rawBatch = await summarizer.batch(freshPapers.map((p) => ({
          title: p.title, abstract: p.abstract, venue: p.venue, year: p.year,
        })));
        if (Array.isArray(rawBatch)) batchResults = rawBatch;
      } catch (error) {
        log?.('warn', `批量论文中文速读失败，回退逐篇摘要：${error?.message ?? error}`);
      }
    }
    const items = [];
    for (let i = 0; i < freshPapers.length; i++) {
      const paper = freshPapers[i];
      let tldr = null;
      if (batchResults && batchResults[i] != null) {
        const zh = cleanZhSummary(batchResults[i]);
        if (zh) tldr = { text: zh, source: 'model' };
      }
      if (!tldr) {
        tldr = await summarizePaper(paper, summarizer, log, { retryZh: Boolean(batchResults) });
      }
      items.push(paperDraft(paper, { tldr: tldr.text, tldrSource: tldr.source }));
      if (useSeenDedup) {
        const key = paperKey(paper);
        seenMap.set(key, nowMs);
        if (paper.arxivId) seenMap.set(`arxiv:${String(paper.arxivId).toLowerCase()}`, nowMs);
        if (paper.doi) seenMap.set(`doi:${String(paper.doi).toLowerCase()}`, nowMs);
      }
    }
    // Preserve the winning row's evidence through dedupe, never a model
    // summary or another candidate's links. Do not add it to drafts or meta.
    if (selection?.valid) recordPapers(freshPapers.map(paper => paper[evidence] || null));
    const nextCursor = useSeenDedup ? serializeSeenPaperCursor(seenMap, nowMs) : cursor;
    return {
      items,
      cursor: nextCursor,
      meta: {
        source,
        topics: effectiveTopics,
        keywords,
        windowDays,
        fetched: raw.length,
        skippedSeen,
        shown: items.length,
        preview: preview === true
      }
    };
  }
};
