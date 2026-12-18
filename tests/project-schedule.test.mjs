import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { normalizeLifeModules } from '../services/social/life/config.js';
import { createBridgeLifePort } from '../services/social/life/ports/bridge-port.js';
import { createPipeline } from '../services/social/life/kernel/pipeline.js';
import { createScheduler } from '../services/social/life/kernel/scheduler.js';

const day = 86400000;
const due = Date.parse('2026-03-08T16:15:00Z'); // 00:15 on March 9 in Shanghai
const grant = '1a'.repeat(16);
const active = () => ({ mode: 'project', since: due - 1000, grant });
const sent = { ok: true, state: 'sent' };

function fixture(t, { unchanged = false, legacy = false, coalesceMs = 600000 } = {}) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('CREATE TABLE jobs(id INTEGER PRIMARY KEY,type,job_key,dedupe_key UNIQUE,payload_json,run_after,state,attempts)');
  const db = {
    transaction: fn => fn(), run() {},
    all: (query, ...args) => sql.prepare(query).all(...args),
    get(query, ...args) {
      if (query.includes('life_items')) return unchanged ? { title: 'New', status: 'open' } : null;
      if (query.includes('life_sync_state')) return null;
      return sql.prepare(query).get(...args);
    }
  };
  const config = {
    enabled: true,
    modules: normalizeLifeModules({ paper: { enabled: true, time: '00:15', keywords: ['tools'] } }),
    digest: { timezone: 'Asia/Shanghai' }, quietHours: { enabled: false },
    notify: { coalesceMs, maxPerHour: 1 }
  };
  const clock = { time: due - 5000, now() { return this.time; } };
  const control = { route: active(), ownerQQ: '10000', title: 'New', evidence: true };
  const jobs = [], calls = [], pushes = [], events = [], stages = [];
  const audit = { record(entry) { events.push(entry); stages.push(entry.action); } };
  const pipeline = createPipeline({ config, db, clock, audit });
  const adapter = {
    enabled: true, id: 'paper', config: structuredClone(config.modules.paper),
    manifest: { schedule: { timeoutMs: 45000 }, rateLimit: { perMinute: 100, perDay: 500 } },
    impl: { async sync({ recordPapers }) {
      stages.push('fetch');
      await control.onSync?.();
      if (control.evidence) recordPapers([{ arxivId: '2603.10001', doi: null, projectMatch: true }]);
      return { items: [{ dedupeKey: 'arxiv:2603.10001', kind: 'paper', status: 'open', title: control.title }],
        meta: { source: 'openalex', preview: false }, cursor: '1' };
    } }
  };
  const health = {
    ensure() {}, snapshot: () => ({}), canRun: () => ({ allowed: true }),
    recordSuccess() { stages.push('health'); }, recordFailure() { stages.push('failure'); return {}; }
  };
  const port = createBridgeLifePort({
    log() {}, getConfig: () => control, db, now: () => clock.time,
    scheduler: { enqueue(job) {
      jobs.push(job);
      stages.push('enqueue');
      sql.prepare('INSERT OR REPLACE INTO jobs VALUES (NULL,?,?,?,?,?,?,?)')
        .run(job.type, job.key || null, job.dedupeKey, JSON.stringify(job.payload), job.runAfter, 'pending', 0);
      return { id: jobs.length };
    } },
    ...(!legacy && {
      paperRoute: () => control.route,
      projectPapers: async request => {
        stages.push('project');
        calls.push({ request, sample: pipeline.paperSelection() });
        return control.send ? control.send(request) : sent;
      }
    }),
    notify: async text => { pushes.push(text); return sent; },
    http: async () => { throw new Error('no network'); }
  });
  const scheduler = createScheduler({ config, clock, port, pipeline, audit, health, adapters: [adapter] });
  scheduler.start();
  const initial = jobs.find(job => job.payload.reason === 'initial');
  const job = jobs.find(job => job.payload.reason === 'schedule');
  assert.equal(job.runAfter, due);
  clock.time = due;
  stages.length = 0;
  return { scheduler, run: (value = job) => scheduler.handleJob(value), pipeline, control, adapter, audit,
    health, port, config, clock, jobs, initial, job, stages, calls, pushes, events };
}

test('Project schedule: one actual daily slot publishes its complete committed sample even without insertions', async t => {
  const f = fixture(t, { unchanged: true });
  const result = await f.run({ ...f.job, attempts: 1 });
  assert.deepEqual(result, { delivered: true, deliveryState: 'sent', inserted: 0, updated: 0 });
  assert.deepEqual(f.stages, ['fetch', 'sync.schedule', 'health', 'enqueue', 'push.paper-sync', 'project', 'push.project']);
  const sample = f.pipeline.paperSelection();
  assert.equal(sample.items[0].title, 'New');
  assert.deepEqual(f.calls, [{ request: { revision: sample.revision, grant, noticeId: 'life:push:paper:' + due,
    scheduledAt: due, slot: '2026-03-09' }, sample }]);
  assert.equal(f.jobs.at(-1).runAfter, due + day);
  assert.equal(f.jobs.length, 3);
  assert.equal(f.pushes.length, 0);
  assert.equal(JSON.stringify([f.jobs, f.events, result]).includes(grant), false);
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.pipeline.paperSelection().revision, sample.revision);
});

test('Project schedule: startup, manual sync, public runPush, retries and forged schedules cannot send', async t => {
  const f = fixture(t);
  await f.run(f.initial);
  await f.scheduler.syncOnce('paper', 'manual');
  await f.scheduler.runPush('paper', 'schedule', f.job.dedupeKey, f.job);
  await f.run({ ...f.job, type: 'life.sync' });
  for (const payload of [{ reason: 'rate-limit' }, { reason: 'manual' }, { reason: 'initial' },
    { adapter: 'rss' }, { slot: '2026-03-08' }, { noticeId: f.job.dedupeKey }, { text: '' }]) {
    await f.run({ ...f.job, payload: { ...f.job.payload, ...payload } });
  }
  for (const value of [{ attempts: 2 }, { runAfter: due + 10000 }, { dedupeKey: 'life:push:paper:retry:' + due },
    { dedupeKey: 'life:push:paper:' + (due - 1), runAfter: due - 1 }]) await f.run({ ...f.job, ...value });
  f.clock.time = due - 1;
  await f.run();
  f.clock.time = due + day;
  await f.run();
  assert.ok(f.pipeline.paperSelection());
  assert.deepEqual([f.calls.length, f.pushes.length], [0, 0]);
  assert.equal(f.jobs.some(job => job.type === 'life.notify'), false);
});

test('Project schedule: explicit valid grant, enabled daily schedule, keywords and staged evidence are required', async t => {
  for (const change of [
    f => { f.control.route = null; }, f => { f.control.route.mode = 'blocked'; },
    f => { f.control.route.since = due; }, f => { f.control.route.grant = 'bad'; },
    f => { f.port.paperRoute = () => { throw new Error('unavailable'); }; },
    f => { f.port.projectPapers = undefined; }, f => { f.control.evidence = false; },
    f => { f.config.modules.paper.frequency = f.adapter.config.frequency = 'weekly'; },
    f => { f.config.modules.paper.keywords = f.adapter.config.keywords = []; },
    f => { f.config.modules.paper.enabled = false; }
  ]) {
    const f = fixture(t);
    change(f);
    await f.run();
    assert.deepEqual([f.calls.length, f.pushes.length], [0, 0], String(change));
    assert.equal(f.jobs.some(job => job.type === 'life.notify'), false);
  }
});

test('Project schedule: switches, owner changes, revocation, deadlines and stop disable the in-flight callback', async t => {
  for (const change of [
    f => { f.control.route.mode = 'standard'; }, f => { f.control.route.grant = 'c'.repeat(32); },
    f => { f.control.ownerQQ = '10001'; }, f => { f.pipeline.paperSelection(null); },
    f => { f.clock.time += 45000; }, f => { f.scheduler.stop(); },
    f => { f.control.route.since--; }, f => { f.control.route.mode = 'blocked'; }
  ]) {
    const f = fixture(t);
    f.control.onSync = () => change(f);
    await f.run();
    assert.deepEqual([f.calls.length, f.pushes.length], [0, 0], String(change));
    assert.equal(f.jobs.some(job => job.type === 'life.notify'), false);
  }
  const standard = fixture(t);
  standard.control.route = { mode: 'standard' };
  standard.control.onSync = () => { standard.control.route = active(); };
  await standard.run();
  assert.deepEqual([standard.calls.length, standard.pushes.length], [0, 0]);
  assert.equal(standard.jobs.some(job => job.type === 'life.notify'), false);
});

test('Project schedule: a slot that crosses midnight during sync still refreshes, without sending yesterday’s selection', async t => {
  const f = fixture(t);
  const end = Date.parse('2026-03-09T15:59:00Z');
  f.config.modules.paper.time = f.adapter.config.time = '23:59';
  f.clock.time = end + 59900;
  f.control.onSync = () => { f.clock.time += 200; };
  await f.run({ ...f.job, dedupeKey: 'life:push:paper:' + end, runAfter: end });
  assert.equal(f.pipeline.paperSelection().at, end + 60100);
  assert.deepEqual([f.calls.length, f.pushes.length], [0, 0]);
});

test('Project schedule: a newer sample cannot be borrowed and a failed scheduler tail cannot release a revision', async t => {
  const f = fixture(t);
  const sync = f.pipeline.syncAdapter;
  f.pipeline.syncAdapter = async (...args) => {
    const summary = await sync(...args);
    await sync(f.adapter);
    return summary;
  };
  await f.run();
  assert.ok(f.pipeline.paperSelection());
  assert.equal(f.calls.length, 0);
  for (const change of [
    v => { v.audit.record = row => { if (row.action === 'push.paper-sync') throw new Error('tail'); }; },
    v => { v.health.recordSuccess = () => { throw new Error('tail'); }; },
    v => { v.port.scheduler.enqueue = () => { throw new Error('tail'); }; }
  ]) {
    const v = fixture(t);
    change(v);
    await assert.rejects(v.run(), /tail/);
    assert.equal(v.pipeline.paperSelection(), null);
    assert.equal(v.calls.length, 0);
  }
});

test('Project schedule: quiet slots skip delivery without holds or catch-up and resume on the following day', async t => {
  const f = fixture(t);
  f.config.quietHours = { enabled: true, start: '00:00', end: '00:00' };
  assert.equal((await f.run()).quiet, true);
  assert.equal(f.jobs.length, 3);
  assert.equal(f.jobs.at(-1).runAfter, due + day);
  f.config.quietHours.enabled = false;
  await f.run();
  assert.deepEqual([f.calls.length, f.pushes.length], [0, 0]);
  f.clock.time += day;
  assert.equal((await f.run(f.jobs.at(-1))).delivered, true);
  assert.equal(f.calls.length, 1);
});

test('Project schedule: reserve and consume the same hourly allowance as life notifications', async t => {
  const f = fixture(t, { coalesceMs: 0 });
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  f.control.send = async () => { started.resolve(); return gate.promise; };
  const pending = f.run();
  await started.promise;
  f.control.route = { mode: 'standard' };
  const held = await f.scheduler.runPush('paper');
  assert.equal(held.rateLimited, true);
  gate.resolve({ ok: false, state: 'pending' });
  assert.equal((await pending).deliveryState, 'pending');
  assert.equal((await f.scheduler.runPush('paper')).rateLimited, true);
  assert.equal(f.pushes.length, 0);
  const g = fixture(t, { coalesceMs: 0 });
  g.control.route = { mode: 'standard' };
  await g.scheduler.runPush('paper');
  g.control.route = active();
  assert.equal((await g.run()).rateLimited, true);
  assert.equal(g.jobs.filter(job => job.payload.text).length, 0);
  assert.equal(g.calls.length, 0);
});

test('Project schedule: no eligible matches leave the hourly allowance available', async t => {
  const f = fixture(t, { coalesceMs: 0 });
  f.control.send = () => ({ ok: false, state: 'empty' });
  assert.equal((await f.run()).deliveryState, 'empty');
  assert.equal(f.pushes.length, 0);
  f.control.route = { mode: 'standard' };
  assert.equal((await f.scheduler.runPush('paper')).delivered, true);
});

test('Project schedule: missing, uncertain and deferred results never produce text jobs or fallback', async t => {
  for (const result of [null, { ok: true }, { ok: false, state: 'blocked' }, { ok: false, state: 'not-sent' },
    { ok: false, state: 'deferred', retryAfterMs: 5000 }, { ok: false, state: 'uncertain' }]) {
    const f = fixture(t);
    f.control.send = () => { if (!result) throw new Error('private detail'); return result; };
    const outcome = await f.run();
    assert.equal(outcome.delivered, false);
    assert.equal(outcome.retryAfterMs, undefined);
    assert.equal(f.calls.length, 1);
    assert.equal(f.jobs.length, 3);
    assert.equal(f.jobs.at(-1).runAfter, due + day);
    assert.equal(f.pushes.length, 0);
    assert.doesNotMatch(JSON.stringify([outcome, f.events]), /private detail/);
  }
});

test('Project schedule: legacy mode, ordinary windows and new windows after switching back remain isolated', async t => {
  const legacy = fixture(t, { legacy: true, coalesceMs: 0 });
  assert.equal((await legacy.run()).delivered, true);
  assert.match(legacy.pushes[0], /论文推送/);
  const f = fixture(t);
  f.control.route = { mode: 'standard' };
  f.control.title = 'Old';
  await f.run(f.initial);
  const old = f.jobs.at(-1);
  assert.equal(old.type, 'life.notify');
  f.control.route = active();
  assert.equal((await f.run(old)).skipped, 'paper-route');
  f.control.route = { mode: 'standard', since: due + 1 };
  f.clock.time += 2;
  assert.equal((await f.run(old)).skipped, 'paper-route');
  await f.run();
  assert.equal(f.jobs.at(-1).runAfter, due + day);
  f.control.title = 'Fresh';
  await f.scheduler.runPush('paper');
  const fresh = f.jobs.at(-1);
  assert.equal(fresh.type, 'life.notify');
  assert.notEqual(fresh.dedupeKey, old.dedupeKey);
  assert.doesNotMatch(fresh.payload.text, /Old/);
  f.clock.time = fresh.runAfter;
  assert.equal((await f.run(fresh)).delivered, true);
  assert.equal(f.pushes.length, 1);
  assert.match(f.pushes[0], /Fresh/);
});

test('Project schedule: delayed ordinary text must belong to the current standard period', async t => {
  const f = fixture(t, { coalesceMs: 0 });
  f.control.route = { mode: 'standard' };
  f.config.quietHours = { enabled: true, start: '00:00', end: '00:00' };
  await f.run(f.initial);
  const old = f.jobs.at(-1);
  assert.ok(old.payload.text);
  f.config.quietHours.enabled = false;
  f.control.route = active();
  assert.equal((await f.run(old)).skipped, 'paper-route');
  f.control.route = { mode: 'standard', since: due + 1 };
  f.clock.time += 2;
  assert.equal((await f.run(old)).skipped, 'paper-route');
  f.config.quietHours.enabled = true;
  await f.scheduler.runPush('paper');
  const fresh = f.jobs.at(-1);
  f.config.quietHours.enabled = false;
  f.clock.time = fresh.runAfter;
  assert.equal((await f.run(fresh)).delivered, true);
  assert.equal(f.pushes.length, 1);
});
