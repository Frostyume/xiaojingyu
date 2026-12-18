import { createFetchGuard, LifeQuotaError } from '../../kernel/fetch-guard.js';

const HOUR = 3600000;
const BUDGET = 12000;
const denied = Symbol('denied');
const timeout = Symbol('timeout');
const unavailable = Symbol('unavailable');
const positive = n => Number.isSafeInteger(n) && n > 0;
const validRepo = value => typeof value === 'string' &&
  /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(value) && !value.includes('..') && !value.endsWith('.');
const matches = (value, expected) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
const failure = item => item.status === 'completed' && item.conclusion === 'failure';

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const time = Date.parse(value);
  return positive(time) && new Date(time).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z') ? time : null;
}

function page(body, field, limit) {
  const rows = body?.[field], total = body?.total_count;
  if (!Array.isArray(rows) || rows.length > limit || !Number.isSafeInteger(total) ||
      total < rows.length || (total > 0 && !rows.length)) throw unavailable;
  const seen = new Set();
  for (const row of rows) {
    if (!positive(row?.id) || seen.has(row.id)) throw unavailable;
    seen.add(row.id);
  }
  return { rows, more: total > rows.length };
}

function latestFailure(body, repo, since, before, now) {
  const { rows, more } = page(body, 'workflow_runs', 20);
  const api = 'https://api.github.com/repos/' + repo;
  let latest = null;
  for (const run of rows) {
    const createdAt = timestamp(run.created_at), updatedAt = timestamp(run.updated_at);
    const started = run.run_started_at == null ? createdAt : timestamp(run.run_started_at);
    if (!matches(run.repository?.full_name, repo) || !failure(run) || !positive(run.run_attempt) ||
        typeof run.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(run.head_sha) ||
        !createdAt || !started || !updatedAt || createdAt > started || started > updatedAt || updatedAt > now ||
        (run.url != null && !matches(run.url, api + '/actions/runs/' + run.id)) ||
        (run.repository.url != null && !matches(run.repository.url, api))) throw unavailable;
    if (createdAt < since || createdAt >= before) continue;
    if (!latest || createdAt > latest.createdAt || (createdAt === latest.createdAt && run.id > latest.runId)) {
      latest = { runId: run.id, attempt: run.run_attempt, createdAt, sha: run.head_sha, moreRuns: more, started, updatedAt };
    }
  }
  if (!latest && more) throw unavailable;
  return latest;
}

function failedStep(steps, start, end) {
  if (!Array.isArray(steps)) return null;
  const seen = new Set();
  let number = null;
  for (const step of steps) {
    if (!positive(step?.number) || seen.has(step.number)) return null;
    seen.add(step.number);
    if (!failure(step)) continue;
    const from = step.started_at == null ? start : timestamp(step.started_at);
    const to = step.completed_at == null ? end : timestamp(step.completed_at);
    if (!from || !to || from < start || from > to || to > end) return null;
    if (number === null || step.number < number) number = step.number;
  }
  return number;
}

function failedJob(body, run, repo) {
  const { rows, more } = page(body, 'jobs', 50);
  const base = 'https://api.github.com/repos/' + repo + '/actions/';
  let jobId = null, step = null;
  for (const job of rows) {
    if (job.run_id !== run.runId || job.head_sha !== run.sha ||
        (Object.hasOwn(job, 'run_attempt') && job.run_attempt !== run.attempt) ||
        (job.url != null && !matches(job.url, base + 'jobs/' + job.id)) ||
        (job.run_url != null && !matches(job.run_url, base + 'runs/' + run.runId))) throw unavailable;
    if (!failure(job)) continue;
    const start = timestamp(job.started_at), end = timestamp(job.completed_at);
    if (!start || !end || start < run.started || start > end || end > run.updatedAt) throw unavailable;
    if (jobId === null) {
      jobId = job.id;
      step = failedStep(job.steps, start, end);
    }
  }
  return { jobId, step, moreJobs: more };
}

// The API filter is inclusive at UTC second resolution. Recheck millisecond
// boundaries on the returned rows and never follow any URL from either page.
const utcSecond = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';

async function sample({ repo, since, before, get, now, verify }) {
  const base = 'https://api.github.com/repos/' + repo + '/actions/runs';
  const query = new URLSearchParams({
    status: 'failure', created: utcSecond(since) + '..' + utcSecond(before - 1), per_page: '20'
  });
  const runs = await get(base + '?' + query);
  const run = latestFailure(runs, repo, since, before, now());
  verify();
  if (!run) return { state: 'empty' };

  const { runId, attempt, createdAt, sha, moreRuns } = run;
  let detail = { jobId: null, step: null, moreJobs: false };
  try {
    const jobs = await get(base + '/' + runId + '/attempts/' + attempt + '/jobs?per_page=50');
    detail = failedJob(jobs, run, repo);
  } catch (error) {
    if (error === denied || error === timeout) throw error;
    // A valid run is useful even if its attempt's jobs cannot be verified.
  }
  verify();
  return { state: 'failed', runId, attempt, createdAt, sha, moreRuns, ...detail };
}

// Keep this separate from monitoring. No cursor, quota counters, audit trail,
// workflow names, branch names, step descriptions or log URLs enter the result.
export function createBuildReader({ config, activeSource, now, resolve, fetchImpl = globalThis.fetch }) {
  const token = config.modules.github.token;
  const repos = [...config.modules.github.repos];
  const sameSource = source => source?.enabled === true && source.token === token &&
    Array.isArray(source.repos) && source.repos.length === repos.length &&
    repos.every((repo, i) => source.repos[i] === repo);

  return async function readBuildEvidence(input) {
    let timer;
    const controller = new AbortController();
    const deadline = performance.now() + BUDGET;
    try {
      const { repo: name, since, before, check } = input ?? {};
      const started = now();
      if (!validRepo(name) || typeof check !== 'function' || !positive(started) ||
          !positive(since) || !positive(before) || since >= before || before > started ||
          before - since > 24 * HOUR || started - since > 36 * HOUR) throw denied;
      const repo = repos.find(entry => matches(entry, name));
      if (!repo || !validRepo(repo)) throw denied;
      function verify() {
        if (controller.signal.aborted || performance.now() >= deadline) throw timeout;
        try {
          if (check() !== true || config.enabled !== true || !sameSource(config.modules?.github) ||
              !sameSource(activeSource())) throw denied;
        } catch { throw denied; }
        const time = now();
        if (!positive(time) || time < started) throw denied;
        if (time - started >= BUDGET || performance.now() >= deadline) throw timeout;
      }

      verify();
      let blocked;
      const guard = createFetchGuard({
        allowedHosts: ['api.github.com'], maxRedirects: 0, maxBytes: 1024 * 1024, timeoutMs: BUDGET, resolve,
        async fetchImpl(url, options) {
          // DNS resolution can finish after the authorization or budget expired.
          try {
            verify();
            if (options.signal.aborted) throw timeout;
          } catch (error) {
            // The shared guard wraps transport failures. Keep policy decisions local.
            blocked = error;
            throw error;
          }
          const signal = AbortSignal.any([controller.signal, options.signal]);
          const response = await fetchImpl(url, { ...options, signal });
          if (response.redirected || (response.url && response.url !== url)) throw unavailable;
          return response;
        }
      });
      const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10' };
      if (token) headers.authorization = 'Bearer ' + token;
      async function get(url) {
        verify();
        let result;
        try { result = await guard.fetch(url, { headers }); }
        catch (error) {
          if (blocked) throw blocked;
          verify();
          throw error;
        }
        verify();
        if (result.status !== 200 || result.url !== url) throw unavailable;
        const body = JSON.parse(result.body);
        verify();
        return body;
      }
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(timeout); }, Math.max(0, deadline - performance.now()));
      });
      const result = await Promise.race([limit, sample({ repo, since, before, get, now, verify })]);
      verify();
      return result;
    } catch (error) {
      if (error === denied) return { state: 'denied' };
      if (error === timeout || controller.signal.aborted || performance.now() >= deadline) return { state: 'timeout' };
      return { state: error instanceof LifeQuotaError ? 'quota' : 'unavailable' };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
