import test from 'node:test';
import assert from 'node:assert/strict';
import github from '../services/social/life/adapters/github/index.js';
import { createPipeline } from '../services/social/life/kernel/pipeline.js';
import { createScheduler } from '../services/social/life/kernel/scheduler.js';

const start = Date.parse('2026-03-05T01:02:03Z');
const repo = 'Acme/Demo';
const select = { repo: 'acme/demo', number: 12 };
const coverage = { coverage: true };
const makePull = (number = 12, patch = {}) => ({
  number, state: 'open', updated_at: '2026-03-04T12:30:00Z', draft: false,
  title: 'Untrusted title', user: { login: 'Untrusted author' },
  html_url: 'https://github.com/acme/demo/pull/' + number,
  ...patch
});

function fixture({ repos = [repo], metrics = {}, page = [makePull()], respond, cursor = null } = {}) {
  const source = {
    enabled: true, repos, metrics: { issues: false, releases: false, ...metrics },
    token: 'synthetic-fixture', frequency: 'daily', time: '12:00'
  };
  const config = { enabled: true, modules: { github: source } };
  const queries = [], writes = [], audits = [];
  const db = {
    get: sql => sql.includes('life_sync_state') ? { cursor } : null,
    transaction: fn => fn(),
    run: (...params) => writes.push(params)
  };
  const clock = { time: start, now() { return this.time; } };
  const audit = { record: entry => audits.push(entry) };
  const pipeline = createPipeline({ db, config, clock, audit });
  const adapter = {
    id: 'github', impl: github, enabled: true, config: source,
    manifest: { schedule: { timeoutMs: 10000 }, rateLimit: { perMinute: 60, perDay: 500 } },
    guard: {
      async fetch(url) {
        queries.push(url);
        const [, name, kind] = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)(?:\/(\w+)\?)?/.exec(url);
        const payload = kind === 'pulls' ? page : kind ? [] : {
          full_name: name.toLowerCase(), stargazers_count: 1, forks_count: 1, open_issues_count: 200
        };
        const data = { status: 200, url, body: JSON.stringify(payload) };
        return respond ? respond(data, kind, name) : data;
      }
    }
  };
  const health = {
    canRun: () => ({ allowed: true }), snapshot: () => ({}),
    recordSuccess() {}, recordFailure: () => ({})
  };
  const scheduler = createScheduler({
    port: { scheduler: { enqueue() {} } }, clock, pipeline, health, adapters: [adapter], config, audit
  });
  return {
    source, config, queries, writes, audits, audit, clock, pipeline, adapter, health, scheduler,
    sync: options => pipeline.syncAdapter(adapter, options),
    view: (selection = select, challenge) => pipeline.githubOverview(source, challenge, selection)
  };
}

test('GitHub PR evidence: baseline and unchanged pages use only the two existing requests', async () => {
  const f = fixture();
  const result = await f.sync();
  assert.equal(result.meta.baseline, true);
  assert.deepEqual(result.meta.repos[0].pulls, []);
  assert.deepEqual(f.writes, []);
  const first = f.view();
  assert.deepEqual(first.pull, { repo, number: 12, state: 'open', updatedAt: Date.parse(makePull().updated_at), draft: false });
  assert.deepEqual(f.view(coverage).pullCoverage, { configured: 1, covered: 1 });
  assert.equal('pullCoverage' in first, false);
  assert.equal('pull' in f.view(coverage), false);
  assert.equal(f.view({ repo, number: 13 }).pull, null);
  first.pull.draft = true;
  assert.equal(f.view().pull.draft, false);
  const challenge = '3'.repeat(64);
  const old = f.pipeline.githubOverview(f.source, challenge);
  assert.equal('pull' in old || 'pullCoverage' in old, false);
  assert.match(old.binding, /^[a-f0-9]{64}$/);
  assert.equal(f.view(select, challenge).binding, old.binding);
  assert.doesNotMatch(JSON.stringify([first, result, f.audits]), /Untrusted|github\.com|synthetic-fixture/);
  assert.doesNotMatch(JSON.stringify([result, f.audits]), /draft|updated_at|recordPulls|pullPages/);
  assert.deepEqual(f.queries, [
    'https://api.github.com/repos/Acme/Demo',
    'https://api.github.com/repos/Acme/Demo/pulls?state=open&per_page=100&sort=created&direction=desc'
  ]);
  const next = fixture({ cursor: result.cursor, page: [makePull(12, { draft: true })] });
  assert.equal((await next.sync()).meta.changes, 0);
  assert.equal(next.view().pull.draft, true);
  assert.deepEqual(next.writes, []);
});

test('GitHub PR evidence: valid empty and 100-row pages mean sample absence only', async () => {
  for (const count of [0, 100]) {
    const f = fixture({ page: Array.from({ length: count }, (_, index) => makePull(index + 20, { draft: undefined })) });
    await f.sync();
    assert.equal(f.view().pull, null);
    assert.equal(f.view().repos[0].limited, count === 100);
    assert.equal(f.view(coverage).pullCoverage.covered, 1);
    if (count) assert.equal(f.view({ repo, number: 119 }).pull.draft, null);
    for (const bad of [{ repo: 'other/demo', number: 12 }, { repo, number: '12' }, { repo, number: 0 },
      { repo, number: Number.MAX_SAFE_INTEGER + 1 }, { ...select, coverage: true }]) {
      assert.equal('pull' in f.view(bad), false);
    }
  }
});

test('GitHub PR evidence: an extra adapter field cannot pass through the projection', async () => {
  const f = fixture();
  f.adapter.impl = {
    sync(args) {
      return github.sync({ ...args, recordPulls(name, page) {
        Object.assign(page.get(12), { title: 'Untrusted', repo: 'other/demo', number: 44, state: 'closed' });
        args.recordPulls(name, page);
      } });
    }
  };
  await f.sync();
  assert.deepEqual(f.view().pull, { repo, number: 12, state: 'open', updatedAt: Date.parse(makePull().updated_at), draft: false });
});

test('GitHub PR evidence: no proof from display defaults, contradictory rows or a duplicate', async () => {
  for (const patch of [
    { state: undefined }, { state: 'closed' }, { number: '12' }, { merged_at: 'now' }, { closed_at: 'now' },
    { merged: true }, { html_url: 'https://github.com/other/demo/pull/12' }, { base: { repo: { full_name: 'acme/other' } } },
    { html_url: undefined }, { url: 'https://api.github.com/repos/other/demo/pulls/12' },
    { base: { repo: { full_name: ['acme/demo'] } } }, { url: ['https://api.github.com/repos/acme/demo/pulls/12'] },
    { updated_at: '2026-02-31T12:00:00Z' }, { updated_at: '2026-03-05T01:02:04Z' },
    { updated_at: undefined }, { updated_at: 2 }, { draft: 'false' }
  ]) {
    const f = fixture({ page: [makePull(12, patch)] });
    await f.sync();
    assert.equal('pull' in f.view(), false, JSON.stringify(patch));
    assert.equal('pull' in f.view({ repo, number: 14 }), false);
    assert.equal(f.view(coverage).pullCoverage.covered, 0);
  }
  const f = fixture({ page: [makePull(), makePull()] });
  await f.sync();
  assert.equal('pull' in f.view(), false);
});

test('GitHub PR evidence: final URLs, status and repository identity cover even an empty page', async () => {
  const valid = fixture({
    page: [makePull(12, {
      url: 'https://api.github.com/repos/Acme/Demo/pulls/12', base: { repo: { full_name: 'acme/Demo' } }
    })],
    respond: (data, kind) => kind ? data : {
      ...data, body: JSON.stringify({
        ...JSON.parse(data.body), url: 'https://api.github.com/repos/Acme/Demo', html_url: 'https://github.com/Acme/Demo'
      })
    }
  });
  await valid.sync();
  assert.equal(valid.view().pull.number, 12);
  for (const target of ['meta', 'pulls']) {
    for (const changed of [
      { url: 'https://api.github.com/repos/other/repo' }, { url: 'https://enterprise.invalid/api/v3/repos/acme/demo' },
      { status: 206 }, { url: undefined }
    ]) {
      const f = fixture({ page: [], respond: (data, kind) => (kind || 'meta') === target ? { ...data, ...changed } : data });
      await f.sync();
      assert.equal('pull' in f.view(), false);
    }
  }
  for (const patch of [
    { full_name: 'other/demo' }, { full_name: undefined },
    { url: 'https://api.github.com/repos/other/demo' }, { html_url: 'https://github.com/acme/other' },
    { url: 'https://enterprise.invalid/api/v3/repos/acme/demo' }, { html_url: 'https://github.com.invalid/acme/demo' }
  ]) {
    const f = fixture({ respond: (data, kind) => kind ? data : {
      ...data, body: JSON.stringify({ ...JSON.parse(data.body), ...patch })
    } });
    await f.sync();
    assert.equal('pull' in f.view(), false);
  }
});

test('GitHub PR evidence: independent authorization, previews and later failures', async () => {
  const onlyIssues = fixture({ metrics: { pulls: false, issues: true } });
  await onlyIssues.sync();
  assert.ok(onlyIssues.queries.some(url => url.includes('/pulls?')));
  assert.equal('pulls' in onlyIssues.view().repos[0], false);
  assert.equal('pull' in onlyIssues.view(), false);
  assert.equal(onlyIssues.view(coverage).pullCoverage.covered, 0);

  let failed = false;
  const f = fixture({
    repos: [repo, 'acme/other'], metrics: { releases: true },
    respond: (data, kind, name) => {
      if (kind === 'releases' && (failed || name !== repo)) throw new Error('synthetic failure');
      if (name !== repo && kind === 'pulls') data.body = '[]';
      return data;
    }
  });
  await f.sync({ preview: true });
  assert.equal(f.view(), null);
  await f.sync();
  assert.equal(f.view().pull.number, 12);
  assert.deepEqual(f.view(coverage).pullCoverage, { configured: 2, covered: 1 });
  assert.equal('pull' in f.view({ repo: 'acme/other', number: 12 }), false);
  const { revision } = f.view();
  await f.sync({ preview: true });
  assert.equal(f.view().revision, revision);
  failed = true;
  await assert.rejects(f.sync(), /synthetic failure/);
  assert.equal(f.view(), null);
});

test('GitHub PR evidence: authority, source and clock changes permanently invalidate an observed revision', async () => {
  for (const revoke of [
    f => { f.source.token = 'changed'; },
    f => { f.source.repos = ['other/demo']; },
    f => { f.source.metrics.pulls = false; },
    f => { f.source.enabled = false; },
    f => { f.config.enabled = false; },
    f => { f.clock.time += 86400000; },
    f => { f.clock.time--; }
  ]) {
    const f = fixture();
    await f.sync();
    const before = structuredClone(f.source);
    revoke(f);
    assert.equal(f.view(), null);
    Object.assign(f.source, before);
    f.config.enabled = true;
    f.clock.time = start;
    assert.equal(f.view(), null);
  }
});

test('GitHub PR evidence: mid-sync revocation or a newer sync defeats a late result', async () => {
  for (const key of ['config', 'adapter']) {
    const f = fixture();
    f[key].enabled = false;
    const pending = f.sync();
    f[key].enabled = true;
    await pending;
    assert.equal(f.view(), null);
  }
  const mismatch = fixture();
  mismatch.config.modules.github = { ...mismatch.source, token: 'other' };
  const pending = mismatch.sync();
  mismatch.config.modules.github = mismatch.source;
  await pending;
  assert.equal(mismatch.view(), null);
  for (const revoke of [true, false]) {
    const gate = Promise.withResolvers();
    let first = true;
    const f = fixture({ respond: async data => {
      if (first) { first = false; await gate.promise; }
      return data;
    } });
    const old = f.sync();
    let revision;
    if (revoke) {
      assert.equal(f.pipeline.githubOverview(null), null);
    } else {
      assert.equal(f.view(), null);
      await f.sync();
      revision = f.view().revision;
    }
    gate.resolve();
    await old;
    assert.equal(f.view()?.revision, revision);
  }
});

test('GitHub PR evidence: audit rejection and an expired synchronous deadline cannot publish', async () => {
  const f = fixture();
  f.audit.record = () => { throw new Error('rejected audit'); };
  await assert.rejects(f.sync(), /rejected audit/);
  assert.equal(f.view(), null);
  f.audit.record = () => { f.clock.time += f.adapter.manifest.schedule.timeoutMs; };
  await f.sync();
  assert.equal(f.view(), null);
});

for (const route of ['syncOnce', 'runPush']) {
  test('GitHub PR evidence: ' + route + ' publishes only after scheduler success', async () => {
    const f = fixture();
    let recorded = false;
    f.health.recordSuccess = () => {
      recorded = true;
      assert.equal(f.view(), null);
    };
    const result = await f.scheduler[route]('github', 'test');
    assert.equal(result.error, undefined);
    assert.equal(recorded, true);
    assert.equal(f.view().pull.number, 12);

    if (route === 'runPush') {
      f.audit.record = event => { if (event.action === 'push.baseline') throw new Error('audit failure'); };
      await assert.rejects(f.scheduler.runPush('github'), /audit failure/);
    } else {
      f.health.recordSuccess = () => { throw new Error('health failure'); };
      assert.match((await f.scheduler.syncOnce('github')).error, /health failure/);
    }
    assert.equal(f.view(), null);
  });

  test('GitHub PR evidence: ' + route + ' never publishes after timeout or stop', async () => {
    for (const stop of [true, false]) {
      const gate = Promise.withResolvers();
      const f = fixture({ respond: async data => { await gate.promise; return data; } });
      const syncAdapter = f.pipeline.syncAdapter;
      let running;
      f.pipeline.syncAdapter = (...args) => (running = syncAdapter(...args));
      f.adapter.manifest.schedule.timeoutMs = stop ? 10000 : 10;
      const attempt = f.scheduler[route]('github', 'test');
      if (stop) {
        f.scheduler.stop();
        gate.resolve();
        assert.equal((await attempt).skipped, 'stopped');
      } else {
        assert.match((await attempt).error, /超时/);
        gate.resolve();
      }
      await running;
      assert.equal(f.view(), null);
    }
  });
}
