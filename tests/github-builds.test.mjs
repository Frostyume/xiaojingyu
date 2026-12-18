import test from 'node:test';
import assert from 'node:assert/strict';
import { createLifeButler } from '../services/social/life/index.js';

const now = Date.parse('2026-03-05T01:02:03.000Z');
const hour = 3600000;
const since = Date.parse('2026-03-04T12:00:00.125Z');
const repo = 'Acme/Demo';
const sha = 'ab'.repeat(20);
const api = 'https://api.github.com/repos/' + repo + '/actions/';
const stamp = n => new Date(n).toISOString();
const step = { number: 3, status: 'completed', conclusion: 'failure', name: 'private-step' };
const job = {
  id: 456, run_id: 123, head_sha: sha, status: 'completed', conclusion: 'failure',
  started_at: stamp(now - 4000), completed_at: stamp(now - 1000),
  url: api + 'jobs/456', run_url: api + 'runs/123', name: 'private-job', steps: [step]
};
const run = {
  id: 123, run_attempt: 2, head_sha: sha, status: 'completed', conclusion: 'failure',
  repository: { full_name: 'acme/demo' }, created_at: stamp(now - 5000), updated_at: stamp(now),
  url: api + 'runs/123', name: 'private-run', jobs_url: 'https://ignored.invalid/other'
};
const runs = (rows = [run], count = rows.length) => ({ workflow_runs: rows, total_count: count });
const jobs = (rows = [job], count = rows.length) => ({ jobs: rows, total_count: count });
const expected = {
  state: 'failed', runId: 123, attempt: 2, createdAt: now - 5000, sha,
  jobId: 456, step: 3, moreRuns: false, moreJobs: false
};
const runOnly = { ...expected, jobId: null, step: null };
const read = { repo: 'acme/demo', since, before: now, check: () => true };
const fixtureToken = 'fixture-only';

// All requests, lookups, clocks, storage and scheduling are local test doubles.
async function fixture({
  token = fixtureToken, enabled = true, active = true, start = true, resolve, fetch
} = {}) {
  const requests = [], lookups = [], writes = [], logs = [];
  const clock = { time: now, now() { return this.time; } };
  const config = { enabled, modules: { github: { enabled: active, repos: [repo], token } } };
  const port = {
    config: () => config, clock, log: (...entry) => logs.push(entry),
    db: { get: () => null, all: () => [], run: (...params) => writes.push(params) },
    scheduler: { register: assert.fail, enqueue: assert.fail }, notify: assert.fail, http: assert.fail
  };
  const life = createLifeButler(port, {
    config, schedule: false,
    resolve: async host => {
      lookups.push(host);
      return resolve ? resolve(lookups.length) : ['1.1.1.1'];
    },
    fetchImpl: async (url, options) => {
      requests.push({ url, ...options });
      return fetch ? fetch(requests.length, options) : Response.json(requests.length === 1 ? runs() : jobs());
    }
  });
  if (start) await life.start();
  writes.length = logs.length = 0;
  return {
    life, clock, requests, lookups, writes, logs,
    lookup: input => life.readBuildEvidence({ ...read, ...input })
  };
}

test('GitHub build: only approved fixed-origin GETs, no cursor or raw content in storage or logs', async () => {
  for (const token of [fixtureToken, '']) {
    const f = await fixture({ token });
    assert.deepEqual(await f.lookup(), expected);
    assert.deepEqual(f.lookups, ['api.github.com', 'api.github.com']);
    assert.deepEqual(f.requests.map(r => r.url), [
      api + 'runs?status=failure&created=2026-03-04T12%3A00%3A00Z..2026-03-05T01%3A02%3A02Z&per_page=20',
      api + 'runs/123/attempts/2/jobs?per_page=50'
    ]);
    for (const r of f.requests) {
      assert.equal(r.method, 'GET');
      assert.equal(r.redirect, 'manual');
      assert.equal(r.headers.authorization, token ? 'Bearer ' + token : undefined);
      assert.equal(r.headers['x-github-api-version'], '2026-03-10');
      assert.equal(r.body, undefined);
    }
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.logs, []);
    assert.equal(f.life.pipeline.githubOverview(f.life.config.modules.github), null);
  }
});

test('GitHub build: disabled, not started, disposed, changed source and unapproved inputs never resolve DNS', async () => {
  for (const opts of [{ enabled: false }, { active: false }, { start: false }]) {
    const f = await fixture(opts);
    assert.deepEqual(await f.lookup(), { state: 'denied' });
    assert.equal(f.lookups.length, 0);
  }
  const f = await fixture();
  for (const patch of [
    { repo: 'other/demo' }, { repo: '../demo' }, { repo: repo + '?url=x' }, { repo: 'https://api.github.com/' + repo },
    { check: undefined }, { check: () => 1 }, { check: async () => true }, { check: () => { throw new Error('private'); } },
    { since: now }, { before: now + 1 }, { since: now - 24 * hour - 1 },
    { since: now - 36 * hour - 1, before: now - 14 * hour }, { since: since + 0.5 }
  ]) assert.deepEqual(await f.lookup(patch), { state: 'denied' });
  f.life.config.modules.github.token = 'changed';
  assert.deepEqual(await f.lookup(), { state: 'denied' });
  f.life.config.modules.github.token = fixtureToken;
  f.life.dispose();
  assert.deepEqual(await f.lookup(), { state: 'denied' });
  assert.equal(f.lookups.length, 0);
});

test('GitHub build: newest created in [since,before), bounded pages and matching attempt', async () => {
  const other = (id, created) => ({ ...run, id, created_at: stamp(created), url: undefined });
  const page = runs([other(1, since - 1), other(4, now), run, other(2, since)], 22);
  const detail = jobs([{ ...job, run_attempt: 2 }], 51);
  const f = await fixture({ fetch: n => Response.json(n === 1 ? page : detail) });
  assert.deepEqual(await f.lookup(), { ...expected, moreRuns: true, moreJobs: true });
  assert.equal(f.requests.length, 2);
  for (const body of [runs([]), runs([other(7, since - 1), other(8, now)])]) {
    const empty = await fixture({ fetch: () => Response.json(body) });
    assert.deepEqual(await empty.lookup(), { state: 'empty' });
    assert.equal(empty.requests.length, 1);
  }
  const boundary = await fixture({ fetch: n => Response.json(n === 1 ? runs([{ ...run, created_at: stamp(since) }]) : jobs()) });
  assert.deepEqual(await boundary.lookup(), { ...expected, createdAt: since });
});

test('GitHub build: a malformed page, wrong repository or inconsistent run cannot establish a failure', async () => {
  for (const data of [
    {}, runs([], 1), runs([run, run]), runs([run], 0), runs(Array(21).fill(run)),
    ...[
      { id: '123' }, { run_attempt: 0 }, { run_attempt: Number.MAX_SAFE_INTEGER + 1 },
      { repository: { full_name: 'other/demo' } }, { repository: { full_name: [repo] } },
      { url: 'https://enterprise.invalid/runs/123' }, { head_sha: sha.toUpperCase() }, { head_sha: 'a'.repeat(7) },
      { conclusion: 'success' }, { status: 'in_progress' }, { created_at: '2026-02-31T00:00:00Z' },
      { updated_at: stamp(now + 1) }, { updated_at: stamp(now - 6000) }, { run_started_at: stamp(now - 6000) }
    ].map(patch => runs([{ ...run, ...patch }]))
  ]) {
    const f = await fixture({ fetch: () => Response.json(data) });
    assert.deepEqual(await f.lookup(), { state: 'unavailable' });
    assert.equal(f.requests.length, 1);
  }
});

test('GitHub build: partial evidence never infers a job or step from another attempt', async () => {
  for (const data of [
    jobs([]), jobs([job, job]), {},
    ...[
      { run_id: 124 }, { head_sha: 'b'.repeat(40) }, { run_attempt: 1 }, { run_attempt: null },
      { conclusion: 'cancelled' }, { status: 'queued' }, { id: 0 },
      { started_at: stamp(now - 6000) }, { completed_at: stamp(now + 1) }, { completed_at: stamp(now - 5000) }
    ].map(patch => jobs([{ ...job, ...patch }]))
  ]) {
    const f = await fixture({ fetch: n => Response.json(n === 1 ? runs() : data) });
    assert.deepEqual(await f.lookup(), runOnly);
  }
  for (const steps of [null, [step, step], [{ ...step, number: 0 }], [{ ...step, conclusion: 'success' }],
    [{ ...step, started_at: stamp(now - 7000) }]]) {
    const f = await fixture({ fetch: n => Response.json(n === 1 ? runs() : jobs([{ ...job, steps }])) });
    assert.deepEqual(await f.lookup(), { ...expected, step: null });
  }
  const partial = await fixture({ fetch: n => n === 1 ? Response.json(runs()) : new Response(null, { status: 403 }) });
  assert.deepEqual(await partial.lookup(), runOnly);
  assert.equal(partial.requests.length, 2);
});

test('GitHub build: quota, oversize, redirects and transport errors remain private without anonymous retries', async () => {
  for (const [fetch, state] of [
    [() => new Response(null, { status: 429 }), 'quota'],
    [() => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }), 'quota'],
    [() => new Response(null, { status: 401 }), 'unavailable'],
    [() => Response.redirect(api + 'runs/1'), 'unavailable'],
    [() => new Response('private-body'), 'unavailable'],
    [() => new Response('x'.repeat(1024 * 1024 + 1)), 'unavailable'],
    [() => { throw new Error('private-error'); }, 'unavailable']
  ]) {
    const f = await fixture({ fetch });
    assert.deepEqual(await f.lookup(), { state });
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.logs, []);
    assert.deepEqual(f.writes, []);
  }
  const local = await fixture({ resolve: () => ['127.0.0.1'] });
  assert.deepEqual(await local.lookup(), { state: 'unavailable' });
  assert.equal(local.requests.length, 0);
});

test('GitHub build: recheck before each real GET, after DNS and before returning data', async () => {
  for (const hop of [1, 2]) {
    for (const mode of ['revoked', 'timeout', 'disposed', 'token']) {
      let live = true;
      const f = await fixture({ resolve: n => {
        if (n === hop) {
          if (mode === 'revoked') live = false;
          if (mode === 'timeout') f.clock.time += 12000;
          if (mode === 'disposed') f.life.dispose();
          if (mode === 'token') f.life.config.modules.github.token = 'other';
        }
        return ['1.1.1.1'];
      } });
      const result = await f.lookup({ check: () => live });
      assert.deepEqual(result, { state: mode === 'timeout' ? 'timeout' : 'denied' });
      assert.equal(f.requests.length, hop - 1);
    }
    let active = true;
    const f = await fixture({ fetch: n => {
      if (n === hop) active = false;
      return Response.json(n === 1 ? runs() : jobs());
    } });
    assert.deepEqual(await f.lookup({ check: () => active }), { state: 'denied' });
    assert.equal(f.requests.length, hop);
  }
});

test('GitHub build: one 12s deadline covers pending DNS, late fetch and the entire second response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const hop of [1, 2]) {
    const gate = Promise.withResolvers();
    const f = await fixture({ resolve: n => n === hop ? gate.promise : ['1.1.1.1'] });
    const pending = f.lookup();
    await new Promise(done => setImmediate(done));
    assert.equal(f.requests.length, hop - 1);
    t.mock.timers.tick(12000);
    assert.deepEqual(await pending, { state: 'timeout' });
    gate.resolve(['1.1.1.1']);
    await new Promise(done => setImmediate(done));
    assert.equal(f.requests.length, hop - 1);
  }
  const body = Promise.withResolvers();
  const f = await fixture({ fetch: n => {
    if (n === 1) {
      t.mock.timers.tick(8000);
      return Response.json(runs());
    }
    return { status: 200, text: () => body.promise };
  } });
  const pending = f.lookup();
  await new Promise(done => setImmediate(done));
  assert.equal(f.requests.length, 2);
  t.mock.timers.tick(4000);
  assert.deepEqual(await pending, { state: 'timeout' });
  assert.equal(f.requests[1].signal.aborted, true);
  body.resolve(JSON.stringify(jobs()));
});
