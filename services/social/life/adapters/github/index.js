// 只读 GitHub 仓库监控：按配置仓库拉取 stars/forks/open issues/open PR/releases，
// 与本地快照比较后只输出变化。首次运行只建基线，不把历史条目刷给主人。
// token 只放在请求头里；不写日志、不拼 URL、不进入推送文本。

import { sanitizeTitle } from '../../kernel/redact.js';

const API = 'https://api.github.com';
const MAX_REPOS = 20;
const MAX_EVENTS = 30;
const MAX_KNOWN = 300;
const MAX_RELEASES = 30;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function allowedHosts() {
  return ['api.github.com'];
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function isoMs(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : null;
}

function repoUrl(repo, suffix = '') {
  return `${API}/repos/${repo}${suffix}`;
}

export function normalizeRepoList(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const repo = String(item ?? '').trim().slice(0, 140);
    const key = repo.toLowerCase();
    if (!REPO_RE.test(repo) || seen.has(key)) continue;
    seen.add(key);
    out.push(repo);
    if (out.length >= MAX_REPOS) break;
  }
  return out;
}

export function parseCursor(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.v === 1 && parsed.repos && typeof parsed.repos === 'object' && !Array.isArray(parsed.repos)) return parsed;
  } catch { /* 损坏的快照按首次运行处理 */ }
  return null;
}

export function parseRepoMeta(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return {
    stars: num(payload.stargazers_count),
    forks: num(payload.forks_count),
    openIssuesTotal: num(payload.open_issues_count)
  };
}

export function parseRepoIssues(payload) {
  const list = Array.isArray(payload) ? payload : [];
  return list
    .filter((item) => item && typeof item === 'object' && !item.pull_request)
    .slice(0, 100)
    .map((item) => ({
      number: num(item.number),
      title: sanitizeTitle(item.title ?? '', 120),
      author: String(item.user?.login ?? '').slice(0, 60),
      state: String(item.state ?? 'open').slice(0, 20),
      updatedAt: isoMs(item.updated_at),
      url: String(item.html_url ?? '').slice(0, 300)
    }))
    .filter((item) => item.number > 0 && item.title);
}

export function parseRepoPulls(payload) {
  const list = Array.isArray(payload) ? payload : [];
  return list
    .slice(0, 100)
    .map((item) => ({
      number: num(item?.number),
      title: sanitizeTitle(item?.title ?? '', 120),
      author: String(item?.user?.login ?? '').slice(0, 60),
      state: String(item?.state ?? 'open').slice(0, 20),
      updatedAt: isoMs(item?.updated_at),
      url: String(item?.html_url ?? '').slice(0, 300)
    }))
    .filter((item) => item.number > 0 && item.title);
}

export function parseReleases(payload) {
  const list = Array.isArray(payload) ? payload : [];
  return list
    .slice(0, MAX_RELEASES)
    .map((item) => ({
      id: String(item?.id ?? '').slice(0, 60),
      tag: String(item?.tag_name ?? '').slice(0, 80),
      name: sanitizeTitle(item?.name ?? '', 120),
      publishedAt: isoMs(item?.published_at ?? item?.created_at),
      url: String(item?.html_url ?? '').slice(0, 300)
    }))
    .filter((item) => item.id && (item.tag || item.name));
}

function knownNumbers(previous, key) {
  const list = Array.isArray(previous?.[key]) ? previous[key] : [];
  return new Set(list.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0));
}

function draftFor(repo, type, item, nowMs) {
  const number = num(item.number);
  const label = number ? `#${number} ` : '';
  if (type === 'release') {
    return {
      kind: 'feed',
      externalId: `release:${item.id}`,
      title: sanitizeTitle(`${repo} · ${item.tag || item.name || '新版本'}`, 140),
      startsAt: item.publishedAt ?? nowMs,
      status: 'open',
      dedupeKey: `github:${repo}:release:${item.id}`,
      sourceRef: 'release',
      source: 'github',
      meta: {
        repo, tag: item.tag || null, releaseName: item.name || null,
        publishedAt: item.publishedAt, htmlUrl: item.url || null, url: item.url || null
      }
    };
  }
  return {
    kind: 'feed',
    externalId: `${type}:${number}`,
    title: sanitizeTitle(`${repo} · ${label}${item.title}`, 140),
    startsAt: item.updatedAt ?? nowMs,
    status: 'open',
    dedupeKey: `github:${repo}:${type}:${number}:${item.updatedAt ?? ''}`,
    sourceRef: type,
    source: 'github',
    meta: {
      repo, number, author: item.author || null, state: item.state || 'open',
      updatedAt: item.updatedAt, htmlUrl: item.url || null, url: item.url || null
    }
  };
}

export function buildRepoDelta({ repo, meta, issues = [], pulls = [], releases = [], previous = null, nowMs = Date.now(), trackIssues = true, trackPulls = true, trackReleases = true }) {
  const baseline = !previous;
  const stars = num(meta?.stars);
  const forks = num(meta?.forks);
  // Issues include PRs. A fetched empty page resets the PR count, while
  // disabled metrics do not fetch a page. A full page is only a lower bound.
  const sampled = trackIssues || trackPulls;
  const openPulls = sampled ? pulls.length : (previous?.openPulls ?? null);
  const pullsLimited = sampled ? pulls.length >= 100 : previous?.pullsLimited === true;
  const total = num(meta?.openIssuesTotal);
  const openIssues = !sampled ? (previous?.openIssues ?? null)
    : (pullsLimited || total < openPulls ? null : total - openPulls);
  const knownIssues = knownNumbers(previous, 'issueNumbers');
  const knownPulls = knownNumbers(previous, 'pullNumbers');
  const knownReleases = new Set((Array.isArray(previous?.releaseIds) ? previous.releaseIds : []).map(String));
  const newIssues = baseline || !trackIssues ? [] : issues.filter((item) => !knownIssues.has(item.number));
  const newPulls = baseline || !trackPulls ? [] : pulls.filter((item) => !knownPulls.has(item.number));
  const newReleases = baseline || !trackReleases ? [] : releases.filter((item) => !knownReleases.has(item.id));
  const starDelta = baseline ? 0 : stars - num(previous?.stars);
  const forkDelta = baseline ? 0 : forks - num(previous?.forks);
  const drafts = [];
  for (const item of newIssues.slice(0, MAX_EVENTS)) drafts.push(draftFor(repo, 'issue', item, nowMs));
  for (const item of newPulls.slice(0, MAX_EVENTS)) drafts.push(draftFor(repo, 'pull', item, nowMs));
  for (const item of newReleases.slice(0, MAX_EVENTS)) drafts.push(draftFor(repo, 'release', item, nowMs));
  return {
    baseline,
    snapshot: {
      stars,
      forks,
      openIssues,
      openPulls,
      pullsLimited,
      issueNumbers: trackIssues ? issues.map((item) => item.number).slice(-MAX_KNOWN) : (previous?.issueNumbers ?? []),
      pullNumbers: sampled ? pulls.map((item) => item.number).slice(-MAX_KNOWN) : (previous?.pullNumbers ?? []),
      releaseIds: trackReleases ? releases.map((item) => item.id).slice(-MAX_KNOWN) : (previous?.releaseIds ?? []),
      checkedAt: nowMs
    },
    repo: {
      repo,
      stars,
      forks,
      openIssues,
      openPulls,
      pullsLimited,
      starDelta,
      forkDelta,
      issues: newIssues.slice(0, MAX_EVENTS),
      pulls: newPulls.slice(0, MAX_EVENTS),
      releases: newReleases.slice(0, MAX_EVENTS),
      baseline
    },
    drafts
  };
}

async function fetchJson(http, url, headers, label, source) {
  const response = await http.fetch(url, { headers });
  if (source && (response.status !== 200 || response.url !== url)) source.verified = false;
  try {
    return JSON.parse(response.body);
  } catch {
    throw new Error(`${label} 响应不是合法 JSON`);
  }
}

// The normal delta parser has display fallbacks. A specific PR requires
// explicit evidence from the configured repository's unaltered open page.
function openPullPage(repo, metadata, rows, at) {
  const name = repo.toLowerCase();
  const matches = (value, expected) => typeof value === 'string' && value.toLowerCase() === expected;
  if (!matches(metadata.full_name, name) ||
      (metadata.url != null && !matches(metadata.url, repoUrl(name))) ||
      (metadata.html_url != null && !matches(metadata.html_url, 'https://github.com/' + name))) return null;
  const page = new Map();
  for (const row of rows) {
    const number = row.number;
    const stamp = row.updated_at;
    const updatedAt = isoMs(stamp);
    if (!Number.isSafeInteger(number) || number < 1 || page.has(number) ||
        row.state !== 'open' || row.merged_at != null || row.closed_at != null ||
        (row.merged != null && row.merged !== false) ||
        (row.draft != null && typeof row.draft !== 'boolean') ||
        typeof stamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(stamp) ||
        !updatedAt || updatedAt < 0 || updatedAt > at ||
        new Date(updatedAt).toISOString() !== stamp.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z') ||
        !matches(row.html_url, 'https://github.com/' + name + '/pull/' + number) ||
        (row.base?.repo?.full_name != null && !matches(row.base.repo.full_name, name)) ||
        (row.url != null && !matches(row.url, repoUrl(name, '/pulls/' + number)))) return null;
    page.set(number, { updatedAt, draft: row.draft ?? null });
  }
  return page;
}

// A malformed list must not be treated as a successful empty response.
function parsePage(payload, parse) {
  if (!Array.isArray(payload)) throw new Error('仓库列表格式异常');
  const items = parse(payload);
  const expected = parse === parseRepoIssues ? payload.filter(row => !row?.pull_request) : payload;
  if (items.length !== expected.length) throw new Error('仓库记录不完整');
  return items;
}

function isStopError(error) {
  const name = String(error?.name ?? '');
  return name === 'LifeAuthError' || name === 'LifeQuotaError' || Number(error?.status) === 401;
}

export default {
  id: 'github',
  maxBytes: 1024 * 1024,
  allowedHosts,
  async sync({ config, http, now, cursor, preview = false, recordPulls }) {
    const nowMs = now();
    const repos = normalizeRepoList(config?.repos);
    const previous = parseCursor(cursor);
    const prevRepos = previous?.repos && typeof previous.repos === 'object' ? { ...previous.repos } : {};
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28'
    };
    if (config?.token) headers.authorization = `Bearer ${String(config.token)}`;
    const metrics = config?.metrics && typeof config.metrics === 'object' ? config.metrics : {};
    const trackIssues = metrics.issues !== false;
    const trackPulls = metrics.pulls !== false;
    const trackReleases = metrics.releases !== false;

    const results = [];
    const drafts = [];
    const errors = [];
    for (const repo of repos) {
      try {
        const source = !preview && trackPulls && recordPulls ? { verified: true } : null;
        const raw = await fetchJson(http, repoUrl(repo), headers, repo + ' 元数据', source);
        const meta = parseRepoMeta(raw);
        if (!meta || ['stargazers_count', 'forks_count', 'open_issues_count'].some(
          field => !Number.isSafeInteger(raw[field]) || raw[field] < 0)) throw new Error('仓库元数据不完整');
        let issues = [];
        let pulls = [];
        let page = null;
        let releases = [];
        if (trackIssues) {
          issues = parsePage(await fetchJson(http, repoUrl(repo, '/issues?state=open&per_page=100&sort=created&direction=desc'), headers, `${repo} issues`), parseRepoIssues);
        }
        if (trackIssues || trackPulls) {
          const rows = await fetchJson(http, repoUrl(repo, '/pulls?state=open&per_page=100&sort=created&direction=desc'), headers, `${repo} pulls`, source);
          pulls = parsePage(rows, parseRepoPulls);
          if (source?.verified) page = openPullPage(repo, raw, rows, now());
        }
        if (trackReleases) {
          releases = parsePage(await fetchJson(http, repoUrl(repo, '/releases?per_page=30'), headers, `${repo} releases`), parseReleases);
        }
        const delta = buildRepoDelta({
          repo,
          meta,
          issues,
          pulls,
          releases,
          previous: prevRepos[repo] ?? null,
          nowMs,
          trackIssues,
          trackPulls,
          trackReleases
        });
        // Nothing from this page is added to the cursor, feed, audit or summary.
        if (page) recordPulls(repo, page);
        prevRepos[repo] = delta.snapshot;
        results.push(delta.repo);
        drafts.push(...delta.drafts);
      } catch (error) {
        if (isStopError(error)) throw error;
        const message = String(error?.message ?? error).slice(0, 200);
        errors.push({ repo, error: message });
        results.push({ repo, error: message });
      }
    }

    if (repos.length && results.length && results.every((item) => item.error)) {
      throw new Error(`GitHub 全部仓库抓取失败：${errors[0]?.error ?? '未知错误'}`);
    }
    const baseline = repos.length > 0 && results.length > 0 && results.every((item) => item.baseline === true);
    return {
      items: drafts.slice(0, 200),
      cursor: JSON.stringify({ v: 1, repos: prevRepos, at: nowMs }),
      meta: {
        baseline,
        repos: results,
        errors,
        anonymous: !config?.token,
        changes: results.reduce((sum, item) => sum + (item.issues?.length ?? 0) + (item.pulls?.length ?? 0) + (item.releases?.length ?? 0), 0)
      }
    };
  }
};
