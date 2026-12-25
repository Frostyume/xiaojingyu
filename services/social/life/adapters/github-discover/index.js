// 只读 GitHub 兴趣发现：按主题、语言、关键词、最低 Star 与时间窗搜索公开仓库，
// 按 full_name 去重推荐。token 仅放在请求头，不进 URL、日志或返回元数据。

import { sanitizeTitle } from '../../kernel/redact.js';

const API = 'https://api.github.com';
const DAY = 24 * 60 * 60 * 1000;
const CURSOR_TTL_MS = 90 * DAY;
const CURSOR_MAX_KEYS = 500;
const MAX_HTTP_CALLS = 3;

export function allowedHosts() {
  return ['api.github.com'];
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function isoMs(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : null;
}

function cleanList(value, { max, maxChars }) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const text = String(item ?? '').trim().slice(0, maxChars);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function quoteTerm(value) {
  const cleaned = String(value ?? '').replace(/["\\]/g, '').trim();
  if (!cleaned) return '';
  return /\s/.test(cleaned) ? `"${cleaned}"` : cleaned;
}

function dateYmd(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseCursor(raw) {
  if (!raw || typeof raw !== 'string') return { v: 1, seen: {} };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.v === 1 && parsed.seen && typeof parsed.seen === 'object' && !Array.isArray(parsed.seen)) {
      return { v: 1, seen: { ...parsed.seen } };
    }
  } catch { /* 损坏的游标按空游标处理 */ }
  return { v: 1, seen: {} };
}

function pruneSeen(seenObj, nowMs) {
  const entries = [];
  for (const [key, value] of Object.entries(seenObj && typeof seenObj === 'object' ? seenObj : {})) {
    const ts = Number(value);
    if (!key || !Number.isFinite(ts)) continue;
    if (nowMs - ts > CURSOR_TTL_MS) continue;
    entries.push([key, ts]);
  }
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, CURSOR_MAX_KEYS));
}

function topicClause(topics) {
  if (!topics.length) return '';
  const items = topics.map((t) => `topic:${quoteTerm(t)}`).filter((s) => s !== 'topic:');
  if (!items.length) return '';
  return items.length === 1 ? items[0] : `(${items.join(' OR ')})`;
}

export function buildDiscoverQueries(config = {}, nowMs = Date.now()) {
  const topics = cleanList(config?.topics, { max: 8, maxChars: 40 });
  const languages = cleanList(config?.languages, { max: 6, maxChars: 30 });
  const keywords = cleanList(config?.keywords, { max: 8, maxChars: 40 });
  if (!topics.length && !languages.length && !keywords.length) {
    return { primary: [], fallback: null, since: null, perPage: 0, count: 0 };
  }

  const minStars = clampInt(config?.minStars, 200, 0, 100000);
  const windowDays = clampInt(config?.windowDays, 14, 1, 90);
  const count = clampInt(config?.count, 4, 1, 10);
  const perPage = Math.min(30, Math.max(10, count * 3));
  const since = dateYmd(nowMs - windowDays * DAY);

  const base = `is:public fork:false archived:false stars:>=${minStars}`;
  const langClause = languages.map((l) => `language:${quoteTerm(l)}`).filter((s) => s !== 'language:').join(' ');
  const kwClause = keywords.map((k) => quoteTerm(k)).filter(Boolean).join(' ');

  const primary = [];
  if (topics.length && kwClause) {
    primary.push([base, `created:>=${since}`, topicClause(topics), langClause].filter(Boolean).join(' '));
    primary.push([base, `created:>=${since}`, kwClause, langClause].filter(Boolean).join(' '));
  } else if (topics.length > 1) {
    const mid = Math.ceil(topics.length / 2);
    const first = topicClause(topics.slice(0, mid));
    const second = topicClause(topics.slice(mid));
    if (first) primary.push([base, `created:>=${since}`, first, langClause].filter(Boolean).join(' '));
    if (second) primary.push([base, `created:>=${since}`, second, langClause].filter(Boolean).join(' '));
  } else {
    primary.push([base, `created:>=${since}`, topicClause(topics), langClause, kwClause].filter(Boolean).join(' '));
  }

  const fallbackParts = [base, `pushed:>=${since}`, langClause];
  if (topics.length) fallbackParts.push(topicClause(topics.slice(0, 3)));
  else if (kwClause) fallbackParts.push(kwClause);
  const fallback = fallbackParts.filter(Boolean).join(' ');

  return {
    primary: primary.slice(0, 2),
    fallback,
    since,
    perPage,
    count
  };
}

function searchUrl(query, perPage) {
  const params = new URLSearchParams({
    q: query,
    sort: 'stars',
    order: 'desc',
    per_page: String(perPage)
  });
  return `${API}/search/repositories?${params.toString()}`;
}

function isStopError(error) {
  const name = String(error?.name ?? '');
  return name === 'LifeAuthError' || name === 'LifeQuotaError' || Number(error?.status) === 401;
}

function normalizeRepoItem(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const repo = String(raw.full_name ?? '').trim().slice(0, 140);
  if (!repo || !repo.includes('/')) return null;
  const htmlUrl = String(raw.html_url ?? '').trim().slice(0, 300);
  const description = sanitizeTitle(raw.description ?? '', 140);
  const topics = Array.isArray(raw.topics)
    ? raw.topics.slice(0, 5).map((t) => String(t ?? '').trim().slice(0, 40)).filter(Boolean)
    : [];
  return {
    kind: 'feed',
    externalId: repo,
    title: sanitizeTitle(repo, 140),
    summary: description || null,
    startsAt: isoMs(raw.pushed_at || raw.created_at) ?? nowMs,
    status: 'open',
    dedupeKey: `github-discover:${repo.toLowerCase()}`,
    sourceRef: 'discover',
    source: 'github-discover',
    meta: {
      repo,
      stars: num(raw.stargazers_count),
      forks: num(raw.forks_count),
      language: raw.language ? String(raw.language).slice(0, 40) : null,
      topics,
      url: htmlUrl || null,
      htmlUrl: htmlUrl || null
    }
  };
}

async function fetchSearch(http, query, perPage, headers) {
  const response = await http.fetch(searchUrl(query, perPage), { headers });
  let parsed;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new Error('GitHub 搜索响应不是合法 JSON');
  }
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('GitHub 搜索结果格式异常');
  }
  return parsed.items;
}

export default {
  id: 'github-discover',
  maxBytes: 1024 * 1024,
  allowedHosts,
  async sync({ config, http, now, cursor, preview = false }) {
    const nowMs = now();
    const plan = buildDiscoverQueries(config, nowMs);
    if (!plan.primary.length) {
      return {
        items: [],
        cursor: preview ? null : cursor,
        meta: { unconfigured: true, repos: [], errors: [] }
      };
    }

    const prevSeen = pruneSeen(parseCursor(cursor).seen, nowMs);
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28'
    };
    if (config?.token) headers.authorization = `Bearer ${String(config.token)}`;

    const candidates = new Map();
    const errors = [];
    let calls = 0;
    let fallbackUsed = false;

    const ingest = (rows) => {
      for (const row of rows) {
        const draft = normalizeRepoItem(row, nowMs);
        if (!draft) continue;
        const key = draft.meta.repo.toLowerCase();
        if (!preview && prevSeen[key]) continue;
        if (!candidates.has(key)) candidates.set(key, draft);
      }
    };

    for (const q of plan.primary) {
      if (calls >= MAX_HTTP_CALLS) break;
      calls += 1;
      try {
        ingest(await fetchSearch(http, q, plan.perPage, headers));
      } catch (error) {
        if (isStopError(error)) throw error;
        errors.push({ query: 'primary', error: String(error?.message ?? error).slice(0, 160) });
      }
    }

    if (candidates.size < plan.count && plan.fallback && calls < MAX_HTTP_CALLS) {
      fallbackUsed = true;
      calls += 1;
      try {
        ingest(await fetchSearch(http, plan.fallback, plan.perPage, headers));
      } catch (error) {
        if (isStopError(error)) throw error;
        errors.push({ query: 'fallback', error: String(error?.message ?? error).slice(0, 160) });
      }
    }

    if (candidates.size === 0 && errors.length > 0 && errors.length === calls) {
      throw new Error(`GitHub 兴趣发现搜索失败：${errors[0]?.error ?? '未知错误'}`);
    }

    const selected = [...candidates.values()]
      .sort((a, b) => (b.meta.stars || 0) - (a.meta.stars || 0))
      .slice(0, plan.count);

    const nextSeen = { ...prevSeen };
    if (!preview) {
      for (const item of selected) {
        nextSeen[item.meta.repo.toLowerCase()] = nowMs;
      }
    }

    return {
      items: selected,
      cursor: preview ? null : JSON.stringify({ v: 1, seen: pruneSeen(nextSeen, nowMs) }),
      meta: {
        unconfigured: false,
        repos: selected.map((item) => item.meta),
        errors,
        anonymous: !config?.token,
        fallbackUsed,
        queryCount: calls
      }
    };
  }
};
