import { randomUUID } from 'node:crypto';
import { createFetchGuard, LifeQuotaError } from '../../kernel/fetch-guard.js';
import { allowedHosts, parseRepoMeta } from './index.js';

const repo = 'Frostyume/xiaojingyu';
const endpoint = 'https://api.github.com/repos/' + repo;
const openPulls = endpoint + '/pulls?state=open&per_page=100&page=1';
const budget = 12000;
const denied = Symbol('denied'), timeout = Symbol('timeout'), unavailable = Symbol('unavailable');
const same = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const integer = n => Number.isSafeInteger(n) && n >= 0;
const permitted = check => {
  try { return typeof check === 'function' && check() === true; } catch { return false; }
};

// One explicit refresh, no background work. Neither a user query nor any
// configuration, token or alternative repository is an input to transport.
export function createPublicRepositoryReader({ now = Date.now, fetchImpl = globalThis.fetch, resolve } = {}) {
  let cached = null, running = false;
  function snapshot() {
    const item = cached;
    if (!item) return null;
    try {
      const at = now();
      if (integer(at) && at >= item.at && at < item.at + 300000 && permitted(item.check) && cached === item) {
        return { revision: item.revision, at: item.at, repos: [{ ...item.repo }] };
      }
    } catch {}
    cached = null;
    return null;
  }

  async function read(input) {
    if (running) return { state: 'denied' };
    running = true;
    cached = null;
    let timer, blocked;
    const controller = new AbortController();
    const deadline = performance.now() + budget;
    try {
      if (!input || Object.keys(input).join(',') !== 'check') throw denied;
      const { check } = input, started = now();
      function verify() {
        if (!permitted(check)) throw denied;
        const time = now();
        if (!integer(started) || !started || !integer(time) || time < started) throw denied;
        if (controller.signal.aborted || performance.now() >= deadline || time - started >= budget) throw timeout;
        return time;
      }
      verify();
      const guard = createFetchGuard({
        allowedHosts: allowedHosts(), maxRedirects: 0, timeoutMs: budget, maxBytes: 4 * 1024 * 1024, resolve,
        async fetchImpl(url, options) {
          try {
            verify(); // DNS could have completed after revocation.
            if (url !== endpoint && url !== openPulls) throw denied;
            if (options.signal.aborted) throw timeout;
          } catch (reason) { blocked = reason; throw reason; }
          const response = await fetchImpl(url, {
            method: 'GET', credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer',
            signal: AbortSignal.any([controller.signal, options.signal]),
            headers: { accept: 'application/vnd.github+json', 'user-agent': 'whale-public-repository' },
          });
          if (response?.redirected || (response?.url && response.url !== url)) throw unavailable;
          return response;
        },
      });
      const get = async url => {
        verify();
        const result = await guard.fetch(url);
        verify();
        if (result.status !== 200 || result.url !== url) throw unavailable;
        return JSON.parse(result.body);
      };
      async function inspect() {
        const meta = await get(endpoint);
        if (meta?.private !== false || meta.visibility !== 'public' || !same(meta.full_name, repo) ||
            !same(meta.url, endpoint) || ![meta.stargazers_count, meta.forks_count, meta.open_issues_count].every(integer)) {
          throw unavailable;
        }
        const { stars, forks, openIssuesTotal } = parseRepoMeta(meta);
        const page = await get(openPulls);
        if (!Array.isArray(page) || page.length > 100) throw unavailable;
        const seen = new Set();
        for (const row of page) {
          if (!integer(row?.number) || !row.number || seen.has(row.number) || row.state !== 'open' ||
              !same(row.base?.repo?.full_name, repo) || row.base.repo.private !== false ||
              !same(row.url, endpoint + '/pulls/' + row.number)) throw unavailable;
          seen.add(row.number);
        }
        const pulls = seen.size, limited = pulls === 100;
        const issues = limited || openIssuesTotal < pulls ? null : openIssuesTotal - pulls;
        return { name: repo, stars, forks, pulls, limited, issues };
      }
      const cutoff = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(timeout); }, Math.max(0, deadline - performance.now()));
      });
      const row = await Promise.race([inspect(), cutoff]);
      const at = verify();
      cached = { at, check, revision: randomUUID(), repo: row };
      return { state: 'ready', at, repo: { ...row } };
    } catch (error) {
      if (error === denied || blocked === denied) return { state: 'denied' };
      if (error === timeout || blocked === timeout || error?.code === 'timeout' ||
          controller.signal.aborted || performance.now() >= deadline) return { state: 'timeout' };
      return { state: error instanceof LifeQuotaError ? 'quota' : 'unavailable' };
    } finally {
      clearTimeout(timer);
      controller.abort();
      running = false;
    }
  }
  return Object.assign(read, { snapshot });
}
