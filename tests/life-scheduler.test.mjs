// 生活管家调度：熔断/退避、认证停用、静默时段、补跑、抖动、并发、限流、超时。
// 复用内存 SQLite 与假 port.scheduler，不接触真实 jobs 表与网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { normalizeLifeConfig } from '../services/social/life/config.js';
import { createPipeline } from '../services/social/life/kernel/pipeline.js';
import { createHealth } from '../services/social/life/kernel/health.js';
import { createScheduler } from '../services/social/life/kernel/scheduler.js';
import { LifeAuthError } from '../services/social/life/kernel/fetch-guard.js';
import { nextCronAt, nextDailyAt, dayKey } from '../services/social/life/kernel/time.js';

const TZ = 'Asia/Shanghai';
const NOW = Date.UTC(2026, 10, 1, 2, 0, 0); // 2026-11-01 10:00 Asia/Shanghai
const MINUTE = 60 * 1000;

function makeAdapter(id, { sync, manifest = {}, enabled = true } = {}) {
  const schedule = { sync: '*/5 * * * *', jitterSec: 0, timeoutMs: 2000, catchUp: 'once', ...(manifest.schedule ?? {}) };
  const rateLimit = { perMinute: 30, perDay: 1000, ...(manifest.rateLimit ?? {}) };
  const health = { failuresToOpen: 3, openMs: 30 * MINUTE, authErrorStops: true, ...(manifest.health ?? {}) };
  return {
    id,
    enabled,
    config: {},
    guard: {},
    impl: { sync: sync ?? (async () => ({ items: [], cursor: null })) },
    manifest: { name: id, ...manifest, schedule, rateLimit, health }
  };
}

function makeEnv({ config: raw = {}, adapters = [], random = () => 0.5 } = {}) {
  const db = openDatabase({ file: ':memory:' });
  const config = normalizeLifeConfig({
    enabled: true,
    digest: { enabled: false },
    quietHours: { enabled: false },
    ...raw
  });
  let nowMs = NOW;
  const clock = { now: () => nowMs };
  const health = createHealth({ db, clock, logger: () => {} });
  const pipeline = createPipeline({ db, config, clock, logger: () => {} });
  const enqueued = [];
  const seen = new Set();
  const notified = [];
  const port = {
    config: () => ({ lifeButler: config }),
    log: () => {},
    clock,
    db,
    scheduler: {
      register() {},
      enqueue(input) {
        const existed = seen.has(input.dedupeKey);
        if (!existed) { seen.add(input.dedupeKey); enqueued.push(input); }
        return { id: enqueued.length, existed };
      },
      cancel() { return 0; }
    },
    notify: async (text, meta) => { notified.push({ text, meta }); return { ok: true }; },
    http: { fetch: async () => { throw new Error('端口 http 不应被直接调用'); } }
  };
  const scheduler = createScheduler({ port, config, clock, health, pipeline, adapters, random });
  return {
    db, config, health, pipeline, scheduler, port, enqueued, notified,
    advance(ms) { nowMs += ms; },
    setNow(ms) { nowMs = ms; },
    now: () => nowMs
  };
}

test('熔断：失败 3 次开放 30 分钟，半开后一次失败继续开放，成功即恢复', async () => {
  const adapter = makeAdapter('rss', { sync: async () => { throw new Error('boom'); } });
  const env = makeEnv({ adapters: [adapter] });

  const first = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(first.state, 'degraded');
  assert.equal(first.failures, 1);
  assert.equal(first.nextAllowed, env.now() + 60 * 1000);

  const backoff = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(backoff.skipped, 'backoff');
  assert.ok(env.enqueued.some((job) => job.dedupeKey === `life:sync:rss:retry:${first.nextAllowed}`));

  env.advance(60 * 1000);
  const second = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(second.failures, 2);
  assert.equal(second.nextAllowed, env.now() + 5 * 60 * 1000);

  env.advance(5 * 60 * 1000);
  const third = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(third.state, 'open');
  assert.equal(third.openUntil, env.now() + 30 * 60 * 1000);

  const opened = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(opened.skipped, 'open');
  assert.equal(env.health.snapshot('rss').state, 'open');

  env.advance(30 * 60 * 1000);
  assert.equal(env.health.canRun('rss', adapter.manifest).halfOpen, true);
  const halfOpen = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(halfOpen.state, 'open');
  assert.equal(halfOpen.failures, 4);

  env.advance(30 * 60 * 1000);
  adapter.impl.sync = async () => ({ items: [], cursor: null });
  const recovered = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(recovered.inserted, 0);
  const snapshot = env.health.snapshot('rss');
  assert.equal(snapshot.state, 'ok');
  assert.equal(snapshot.consecutiveFailures, 0);
  assert.equal(snapshot.lastSuccess, env.now());
});

test('认证失效：立即停用、不再入队、后续同步直接跳过', async () => {
  const adapter = makeAdapter('github', { sync: async () => { throw new LifeAuthError('401 Unauthorized', { status: 401 }); } });
  const env = makeEnv({ adapters: [adapter] });

  const result = await env.scheduler.syncOnce('github', 'manual');
  assert.equal(result.state, 'disabled');
  assert.equal(env.health.snapshot('github').state, 'disabled');
  assert.equal(env.enqueued.length, 0, '认证失败不应排下次同步或重试');

  const again = await env.scheduler.syncOnce('github', 'manual');
  assert.equal(again.skipped, 'auth');
  assert.equal(env.enqueued.length, 0);
});

test('静默时段：同步照常、简报只生成不发送；关闭静默后才投递', async () => {
  const adapter = makeAdapter('rss', {
    sync: async () => ({
      items: [{ kind: 'feed', title: '静默期条目', dedupeKey: 'quiet:1', startsAt: NOW }],
      cursor: null
    })
  });
  const env = makeEnv({
    adapters: [adapter],
    config: { quietHours: { enabled: true, start: '00:00', end: '23:59' } }
  });

  const synced = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(synced.inserted, 1, '静默时段同步仍应继续');

  const suppressed = await env.scheduler.runBrief('morning');
  assert.equal(suppressed.quiet, true);
  assert.equal(suppressed.delivered, false);
  assert.equal(env.notified.length, 0);
  assert.match(suppressed.text, /静默期条目/);

  env.config.quietHours.enabled = false;
  const delivered = await env.scheduler.runBrief('morning');
  assert.equal(delivered.quiet, false);
  assert.equal(delivered.delivered, true);
  assert.equal(env.notified.length, 1);
  assert.equal(env.notified[0].meta.channel, 'owner-private');
  assert.equal(env.notified[0].meta.kind, 'life-brief-morning');
  assert.match(env.notified[0].text, /静默期条目/);
  assert.ok(delivered.tokens <= 300);
});

test('补跑：每个适配器每天最多一次；重启后由去重键拦住重复补跑', () => {
  const adapter = makeAdapter('arxiv');
  const env = makeEnv({ adapters: [adapter] });
  const today = dayKey(NOW, TZ);
  const catchupKey = `life:catchup:arxiv:${today}`;

  env.health.recordSuccess('arxiv', {});
  env.db.run('UPDATE life_sync_state SET last_success = ? WHERE adapter = ?', NOW - 24 * 60 * 60 * 1000, 'arxiv');

  const first = env.scheduler.start();
  assert.equal(first.adapters, 1);
  assert.equal(env.enqueued.filter((job) => job.dedupeKey === catchupKey).length, 1);
  const catchup = env.enqueued.find((job) => job.dedupeKey === catchupKey);
  assert.equal(catchup.payload.reason, 'catchup');
  assert.ok(catchup.runAfter >= NOW + 5000);
  const syncKey = env.enqueued.find((job) => job.dedupeKey.startsWith('life:sync:arxiv:')).dedupeKey;
  assert.equal(syncKey, `life:sync:arxiv:${nextCronAt('*/5 * * * *', NOW, TZ)}`);

  const again = env.scheduler.start();
  assert.equal(again.adapters, 0, '同一实例重复 start 不应重复排程');
  assert.equal(env.enqueued.filter((job) => job.dedupeKey === catchupKey).length, 1);

  // 模拟进程重启：新建 scheduler，同步状态保留。当天已成功则不再补跑。
  const restarted = createScheduler({
    port: env.port, config: env.config, clock: env.port.clock, health: env.health,
    pipeline: env.pipeline, adapters: [adapter], random: () => 0.5
  });
  env.health.recordSuccess('arxiv', {});
  const afterRestart = restarted.start();
  assert.equal(afterRestart.adapters, 1);
  assert.equal(env.enqueued.filter((job) => job.dedupeKey === catchupKey).length, 1, '当天已成功不补跑');
});

test('排程：抖动落在 ±jitterSec 内，简报固定在 08:00 / 22:30', () => {
  const adapter = makeAdapter('rss', { manifest: { schedule: { sync: '0 9 * * *', jitterSec: 60 } } });
  const env = makeEnv({ adapters: [adapter], random: () => 1 });
  const next = nextCronAt('0 9 * * *', NOW, TZ);

  env.scheduler.scheduleNext('rss', NOW);
  const syncJob = env.enqueued.find((job) => job.dedupeKey === `life:sync:rss:${next}`);
  assert.ok(syncJob, '排程去重键应包含 cron 时间点');
  assert.equal(syncJob.runAfter, next + 60 * 1000);
  assert.equal(syncJob.payload.slot, dayKey(next, TZ));
  assert.equal(syncJob.maxAttempts, 1);

  const briefEnv = makeEnv({ adapters: [adapter], config: { digest: { enabled: true } } });
  briefEnv.scheduler.scheduleBrief('morning', NOW);
  briefEnv.scheduler.scheduleBrief('evening', NOW);
  const morning = briefEnv.enqueued.find((job) => job.type === 'life.brief' && job.payload.kind === 'morning');
  const evening = briefEnv.enqueued.find((job) => job.type === 'life.brief' && job.payload.kind === 'evening');
  assert.equal(morning.runAfter, nextDailyAt('08:00', NOW, TZ));
  assert.equal(evening.runAfter, nextDailyAt('22:30', NOW, TZ));
  assert.equal(morning.dedupeKey, `life:brief:morning:${dayKey(morning.runAfter, TZ)}`);
  assert.equal(evening.dedupeKey, `life:brief:evening:${dayKey(evening.runAfter, TZ)}`);

  briefEnv.scheduler.start();
  const queuedBriefs = briefEnv.enqueued.filter((job) => job.type === 'life.brief');
  assert.equal(queuedBriefs.length, 2, '启动时只排下一次早/晚简报');
});

test('并发：同一适配器只跑 1 个，全局默认不超过 3（此处收紧为 1 验证）', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = makeAdapter('rss', { sync: async () => { await gate; return { items: [] }; } });
  const other = makeAdapter('arxiv');
  const env = makeEnv({ adapters: [slow, other], config: { concurrency: { global: 1 } } });

  const running = env.scheduler.syncOnce('rss', 'manual');
  const sameAdapter = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(sameAdapter.skipped, 'adapter-busy');

  const otherAdapter = await env.scheduler.syncOnce('arxiv', 'manual');
  assert.equal(otherAdapter.skipped, 'global-busy');

  release();
  const done = await running;
  assert.equal(done.inserted, 0);
  assert.equal(env.scheduler.status().globalInFlight, 0);

  const after = await env.scheduler.syncOnce('arxiv', 'manual');
  assert.equal(after.inserted, 0);
  assert.equal(after.error, undefined);
});

test('限流与超时：同分钟超限改排重试；单次同步硬超时记为失败', async () => {
  const adapter = makeAdapter('rss', { manifest: { rateLimit: { perMinute: 1, perDay: 100 } } });
  const env = makeEnv({ adapters: [adapter] });

  const first = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(first.inserted, 0);
  const limited = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(limited.skipped, 'rate-limit');
  assert.ok(env.enqueued.some((job) => job.dedupeKey.startsWith('life:sync:rss:retry:')));

  env.advance(61 * 1000);
  const recovered = await env.scheduler.syncOnce('rss', 'manual');
  assert.equal(recovered.inserted, 0);
  assert.equal(recovered.error, undefined);

  const hang = makeAdapter('github', {
    sync: () => new Promise((resolve) => { setTimeout(() => resolve({ items: [] }), 400); }),
    manifest: { schedule: { timeoutMs: 20 } }
  });
  const slowEnv = makeEnv({ adapters: [hang] });
  const timedOut = await slowEnv.scheduler.syncOnce('github', 'manual');
  assert.match(timedOut.error, /超时/);
  assert.equal(slowEnv.health.snapshot('github').state, 'degraded');
});

test('stop 之后不再处理任务；未知类型/未知适配器安全跳过', async () => {
  const env = makeEnv({ adapters: [makeAdapter('rss')] });
  env.scheduler.start();
  assert.equal((await env.scheduler.handleJob({ type: 'life.sync', payload: { adapter: 'nope' } })).skipped, 'unknown-adapter');
  assert.equal((await env.scheduler.handleJob({ type: 'other' })).skipped, 'unknown-type');
  assert.equal((await env.scheduler.handleJob(null)).skipped, 'bad-job');

  env.scheduler.stop();
  assert.equal((await env.scheduler.handleJob({ type: 'life.sync', payload: { adapter: 'rss' } })).skipped, 'stopped');
});

function noticeFixture(t, notify, { maxPerHour = 6 } = {}) {
  const env = makeEnv({
    adapters: [makeAdapter('paper')],
    config: {
      digest: { enabled: true }, notify: { maxPerHour },
      modules: { paper: { enabled: true }, weeklyReview: { enabled: true } }
    }
  });
  t.after(() => env.db.close());
  const events = [];
  env.port.notify = notify;
  const scheduler = createScheduler({
    port: env.port, config: env.config, clock: env.port.clock, health: env.health, pipeline: env.pipeline,
    adapters: [makeAdapter('paper')], audit: { record(event) { events.push(event); } }
  });
  scheduler.start();
  const push = (payload = {}) => scheduler.handleJob({
    type: 'life.push', dedupeKey: 'life:push:paper:sample', payload: {
      module: 'paper', text: 'offline sample', count: 1, ...payload
    }
  });
  const brief = () => scheduler.handleJob({
    type: 'life.brief', dedupeKey: 'life:brief:morning:sample', payload: { kind: 'morning' }
  });
  return { ...env, scheduler, events, push, brief };
}

test('life receipts: a negative acknowledgment cannot mark a push or digest delivered or create a second retry', async t => {
  const env = noticeFixture(t, async () => ({ ok: false, state: 'pending' }));
  const before = env.enqueued.length;
  for (const outcome of [await env.push(), await env.brief()]) {
    assert.equal(outcome.delivered, false);
    assert.equal(outcome.deliveryState, 'pending');
  }
  assert.equal(env.enqueued.length, before, 'the outbox owns deferred delivery');
  assert.ok(!env.events.some(e => e.action === 'push.sent' || e.decision === 'executed'));
  assert.ok(env.events.some(e => e.action === 'push.pending'));
  assert.ok(env.events.some(e => e.action === 'brief.morning' && e.decision === 'pending'));
});

test('life receipts: unknown results and ambiguous failures are never retried as new messages', async t => {
  for (const notify of [async () => false, async () => null, async () => ({}), async () => ({ ok: false }),
    async () => { throw new Error('lost response'); }]) {
    const env = noticeFixture(t, notify);
    const before = env.enqueued.length;
    for (const outcome of [await env.push(), await env.brief()]) {
      assert.equal(outcome.delivered, false);
      assert.equal(outcome.deliveryState, 'uncertain');
    }
    assert.equal(env.enqueued.length, before);
  }
});

test('life receipts: a delayed notification cannot regress the source cursor or clear a newer failure', async t => {
  const env = noticeFixture(t, async () => ({ ok: true }));
  env.health.recordSuccess('paper', { cursor: 'latest', items: 5 });
  env.health.recordFailure('paper', new Error('later sync failed'));
  const before = env.health.snapshot('paper');
  env.advance(1000);
  assert.equal((await env.push({ cursor: 'old', latencyMs: 1 })).delivered, true);
  assert.deepEqual(env.health.snapshot('paper'), before);
});

test('life receipts: reserve a shared hourly slot before awaiting delivery', async t => {
  let complete;
  let calls = 0;
  const env = noticeFixture(t, () => {
    calls++;
    return calls === 1 ? new Promise(resolve => { complete = resolve; }) : Promise.resolve({ ok: true });
  }, { maxPerHour: 1 });
  const active = env.brief();
  const other = await env.push();
  complete({ ok: true });
  assert.equal((await active).delivered, true);
  assert.equal(other.rateLimited, true);
  assert.equal(calls, 1);
  const deferred = env.enqueued.find(job => job.payload?.text === 'offline sample');
  assert.ok(deferred);
  env.advance(60 * MINUTE);
  assert.equal((await env.scheduler.handleJob(deferred)).delivered, true);
  assert.equal(calls, 2);
});

test('life receipts: only definite non-submission retries, with stable identity and a finite limit', async t => {
  for (const kind of ['push', 'brief']) {
    const ids = [];
    const env = noticeFixture(t, async (_, meta) => { ids.push(meta.noticeId); return { ok: false, state: 'not-sent' }; });
    const pending = () => env.enqueued.filter(job => job.payload?.attempts);
    await env[kind]();
    for (let i = 0; i < 2; i++) {
      assert.equal(pending().length, i + 1);
      env.advance(5 * MINUTE);
      await env.scheduler.handleJob(pending()[i]);
    }
    assert.equal(pending().length, 2);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 1);
    assert.ok(ids[0]);
  }
});

function windowFixture(t, { notify, settings, enqueue, failSync } = {}) {
  const env = makeEnv({ config: {
    notify: settings ?? {}, modules: {
      paper: { enabled: true }, github: { enabled: true, notifyNoChanges: true },
      rssDigest: { enabled: true }, calendarMorning: { enabled: true }
    }
  } });
  t.after(() => env.db.close());
  const queue = new JobQueue({ db: env.db, now: env.now });
  const adapters = ['paper', 'github', 'rss', 'calendar-ics'].map(id => makeAdapter(id));
  let title, cursor, recipient = 'test-owner-A', syncs = 0, scheduler;
  const port = {
    ...env.port, noticeRecipient: () => recipient, notify: notify ?? env.port.notify,
    scheduler: {
      ...env.port.scheduler,
      enqueue(input) {
        if (input.type !== 'life.notify') return env.port.scheduler.enqueue(input);
        return enqueue ? enqueue(queue, input) : queue.enqueue(input);
      }
    }
  };
  const pipeline = {
    ...env.pipeline,
    async syncAdapter() {
      syncs++;
      if (failSync) throw new Error('late sync failure');
      return { items: [{ title, kind: 'paper', payload: {} }], cursor, inserted: 1, updated: 0, latencyMs: 0 };
    }
  };
  function restart() {
    scheduler?.stop();
    scheduler = createScheduler({ port, config: env.config, clock: port.clock, health: env.health, pipeline, adapters });
    scheduler.start();
    queue.register('life.notify', job => scheduler.handleJob(job));
  }
  restart();
  return {
    ...env, queue, restart, sync() { return scheduler.syncOnce('paper', 'manual'); }, stop() { scheduler.stop(); }, get syncs() { return syncs; },
    owner(id) { recipient = id; },
    windows() { return queue.list({ limit: 100 }).filter(row => row.type === 'life.notify'); },
    publish(id, text = id, module = 'paper') {
      title = text;
      cursor = 'cursor-' + id;
      return scheduler.handleJob({ type: 'life.push', payload: { module }, dedupeKey: 'sample:' + id });
    }
  };
}

test('notice window: same-category automatic updates survive restart and close once at the first deadline', async t => {
  const f = windowFixture(t);
  const first = await f.publish('first', 'Alpha notice');
  assert.equal(first.delivered, false);
  assert.equal(first.deliveryState, 'coalescing');
  assert.equal(f.notified.length, 0);
  assert.equal(f.windows().length, 1);
  const deadline = NOW + 10 * MINUTE;
  assert.equal(f.windows()[0].runAfter, deadline);
  f.advance(4 * MINUTE);
  f.restart();
  const second = await f.publish('second', 'Beta notice');
  await f.publish('third', 'Alpha notice');
  await f.publish('first', 'replay must not replace the original');
  assert.equal(f.syncs, 3);
  assert.equal(f.windows().length, 1);
  assert.equal(f.windows()[0].runAfter, deadline);
  assert.equal(f.health.snapshot('paper').cursor, 'cursor-third');
  f.setNow(deadline - 1);
  assert.equal(await f.queue.runDueOnce(), 'idle');
  f.advance(1);
  assert.equal(await f.queue.runDueOnce(), 'done');
  assert.equal(f.notified.length, 1);
  assert.ok(f.notified[0].text.indexOf('Alpha notice') < f.notified[0].text.indexOf('Beta notice'));
  assert.ok(f.notified[0].text.includes('Alpha notice'));
  assert.equal(f.notified[0].text, first.text + '\n\n' + second.text);
  assert.equal(f.notified[0].text.split(first.text).length, 2, 'identical summaries occur once');
  assert.equal(f.notified[0].meta.kind, 'life-push-paper');
  await f.publish('second', 'replay');
  assert.equal(f.syncs, 3);
  assert.equal(await f.queue.runDueOnce(), 'idle');
  assert.equal(f.windows().length, 1);
});

test('notice window: local midnight separates fresh updates from a pre-resume batch', async t => {
  const midnight = new Date(2026, 11, 17).getTime();
  const released = [];
  const f = windowFixture(t, { notify: async (text, meta) => {
    if (meta.issuedAt < midnight) return { ok: false, state: 'blocked' };
    released.push({ text, at: meta.issuedAt });
    return { ok: true, state: 'sent' };
  } });
  f.setNow(midnight - 2 * MINUTE);
  await f.publish('yesterday', 'Old item');
  const original = f.windows()[0];
  f.setNow(midnight);
  f.restart();
  const first = await f.publish('today', 'First fresh item');
  f.advance(MINUTE);
  const second = await f.publish('today-again', 'Second fresh item');
  await f.publish('yesterday', 'A replay');
  assert.equal(f.windows().length, 2);
  assert.deepEqual(f.windows().find(row => row.id === original.id), original);
  f.setNow(midnight + 10 * MINUTE);
  assert.equal(await f.queue.runDue(), 2);
  assert.deepEqual(released, [{ text: first.text + '\n\n' + second.text, at: midnight }]);
});

test('notice window: zero delivers immediately and a short custom window keeps module and deadline boundaries', async t => {
  const f = windowFixture(t, { settings: { coalesceMs: 0 } });
  assert.equal((await f.publish('A')).delivered, true);
  assert.equal((await f.publish('B')).delivered, true);
  assert.equal(f.windows().length, 0);
  const g = windowFixture(t, { settings: { coalesceMs: 12000 } });
  await g.publish('A');
  await g.publish('B', 'repo', 'github');
  await g.publish('C', 'feed', 'rssDigest');
  assert.equal(g.windows().length, 3);
  assert.equal(g.notified.length, 0);
  assert.equal((await g.publish('D', 'calendar', 'calendarMorning')).delivered, true);
  g.advance(12000);
  await g.publish('E');
  assert.equal(g.windows().length, 4, 'an expired window cannot absorb late input');
  assert.equal(await g.queue.runDue(), 3);
  assert.equal(g.notified.length, 4);
  g.advance(12000);
  assert.equal(await g.queue.runDue(), 1);
  assert.equal(g.notified.length, 5);
});

test('notice window: quiet deferral and hourly backpressure retain the original immutable batch', async t => {
  const f = windowFixture(t, { settings: { maxPerHour: 1, coalesceMs: MINUTE } });
  const a = await f.publish('A', 'First release');
  const b = await f.publish('B', 'Second release');
  f.config.quietHours = { enabled: true, start: '00:00', end: '00:00' };
  f.advance(MINUTE);
  assert.equal(await f.queue.runDueOnce(), 'retry');
  assert.equal(f.notified.length, 0);
  assert.equal(f.windows()[0].attempts, 0);
  const held = f.windows()[0];
  f.config.quietHours.enabled = false;
  f.setNow(held.runAfter);
  await f.publish('C', 'Next release');
  assert.equal(await f.queue.runDueOnce(), 'done');
  assert.equal(f.notified[0].text, a.text + '\n\n' + b.text);
  f.advance(MINUTE);
  assert.equal(await f.queue.runDueOnce(), 'retry');
  assert.equal(f.notified.length, 1);
  f.advance(60 * MINUTE);
  assert.equal(await f.queue.runDueOnce(), 'done');
  assert.equal(f.notified.length, 2);
});

test('notice window: a pending or uncertain submission is owned by the outbox, never attempted twice', async t => {
  for (const state of ['pending', 'uncertain']) {
    const attempts = [];
    const f = windowFixture(t, { notify: async (_, meta) => { attempts.push(meta.noticeId); return { ok: false, state }; } });
    await f.publish('original');
    f.advance(10 * MINUTE);
    assert.equal(await f.queue.runDueOnce(), 'done');
    f.restart();
    await f.publish('original');
    f.advance(24 * 60 * MINUTE);
    assert.equal(await f.queue.runDueOnce(), 'idle');
    assert.equal(attempts.length, 1);
  }
});

test('notice window: an aborted enqueue cannot commit the cursor or modify a pending batch', async t => {
  let fail = false;
  const f = windowFixture(t, { enqueue(queue, input) {
    const result = queue.enqueue(input);
    if (fail) throw new Error('fixture refusal after update');
    return result;
  } });
  await f.publish('A');
  const original = f.windows()[0];
  fail = true;
  await assert.rejects(f.publish('B'), /fixture refusal/);
  assert.deepEqual(f.windows(), [original]);
  assert.equal(f.health.snapshot('paper').cursor, 'cursor-A');
  fail = false;
  await f.publish('B');
  assert.equal(f.health.snapshot('paper').cursor, 'cursor-B');
  assert.equal(f.windows().length, 1);
});

test('notice window: never merge or release content for a changed recipient or disabled module', async t => {
  const f = windowFixture(t);
  await f.publish('A', 'private A');
  f.owner('test-owner-B');
  await f.publish('B', 'private B');
  assert.equal(f.windows().length, 2);
  f.advance(10 * MINUTE);
  await f.queue.runDue();
  assert.equal(f.notified.length, 1);
  assert.match(f.notified[0].text, /private B/);
  assert.doesNotMatch(f.notified[0].text, /private A/);
  await f.publish('C');
  f.config.modules.paper.enabled = false;
  f.advance(10 * MINUTE);
  await f.queue.runDue();
  assert.equal(f.notified.length, 1);
});

test('notice window: a full batch opens another window without clipping or reordering formatted text', async t => {
  const f = windowFixture(t);
  const a = await f.publish('one', 'A'.repeat(2100));
  const b = await f.publish('two', 'B'.repeat(2000));
  const c = await f.publish('three', 'small');
  assert.equal(f.windows().length, 2);
  f.advance(10 * MINUTE);
  assert.equal(await f.queue.runDue(), 2);
  assert.deepEqual(f.notified.map(entry => entry.text), [a.text, b.text + '\n\n' + c.text]);
  const g = windowFixture(t);
  for (let i = 0; i < 65; ++i) {
    if (i && i % 25 === 0) g.advance(61000);
    await g.publish('source-' + i, 'same');
  }
  assert.deepEqual(g.windows().map(job => job.payload.members.length), [1, 64]);
  assert.equal(g.health.snapshot('paper').cursor, 'cursor-source-64');
  const h = windowFixture(t);
  const x = await h.publish('emoji', '🐳'.repeat(1100));
  const y = await h.publish('after', 'still fits');
  assert.equal(h.windows().length, 1);
  assert.equal(h.windows()[0].payload.text, x.text + '\n\n' + y.text);
});

test('notice window: invalid stored text cannot be sent or absorb a new cursor', async t => {
  const f = windowFixture(t);
  await f.publish('A');
  const row = f.windows()[0];
  f.db.run('UPDATE jobs SET payload_json = ? WHERE id = ?', JSON.stringify({ ...row.payload, text: 'bad' }), row.id);
  await assert.rejects(f.publish('B'), /合并记录不完整/);
  assert.equal(f.health.snapshot('paper').cursor, 'cursor-A');
  f.advance(10 * MINUTE);
  assert.equal(await f.queue.runDueOnce(), 'retry');
  assert.equal(f.notified.length, 0);
});

test('notice window: definite non-submission retries the same identity at most three times', async t => {
  const attempts = [];
  const f = windowFixture(t, { notify: async (text, meta) => {
    attempts.push({ id: meta.noticeId, text });
    return { ok: false, state: 'not-sent' };
  } });
  await f.publish('A');
  for (const expected of ['retry', 'retry', 'dead']) {
    f.setNow(f.windows()[0].runAfter);
    assert.equal(await f.queue.runDueOnce(), expected);
    f.restart();
  }
  f.advance(24 * 60 * MINUTE);
  assert.equal(await f.queue.runDueOnce(), 'idle');
  assert.equal(attempts.length, 3);
  assert.ok(attempts[0].id);
  assert.deepEqual(attempts, Array(3).fill(attempts[0]));
  assert.equal(f.windows().length, 1);
  assert.equal(f.windows()[0].attempts, 3);
});

test('notice window: after stop, neither a late result nor a late error can update adapter health', async t => {
  for (const failSync of [false, true]) {
    const f = windowFixture(t, { failSync });
    const before = f.health.snapshot('paper');
    const pending = f.publish('late');
    assert.equal(f.syncs, 1);
    f.stop();
    assert.equal((await pending).skipped, 'stopped');
    assert.deepEqual(f.health.snapshot('paper'), before);
    assert.equal(f.windows().length, 0);
    assert.equal(f.notified.length, 0);
  }
});

test('notice window: a stopped manual sync cannot overwrite the new scheduler cursor or health', async t => {
  for (const failSync of [false, true]) {
    const f = windowFixture(t, { failSync });
    const pending = f.sync();
    assert.equal(f.syncs, 1);
    f.restart();
    f.health.recordSuccess('paper', { latencyMs: 1, items: 1, cursor: 'new-generation' });
    const before = f.health.snapshot('paper');
    const queued = f.enqueued.length;
    assert.equal((await pending).skipped, 'stopped');
    assert.deepEqual(f.health.snapshot('paper'), before);
    assert.equal(f.enqueued.length, queued);
  }
});

test('calendarMorning 二次同步未变更：仍完整播报今日 2 项日程，绝不误报“今天没有日程”', async () => {
  const startDay = Date.UTC(2026, 10, 1, 0, 0, 0); // 2026-11-01 08:00 Asia/Shanghai
  const todayEvents = [
    {
      kind: 'calendar',
      externalId: 'cm-ev-1',
      title: '架构评审会',
      startsAt: startDay + 2 * 3600_000, // 10:00
      endsAt: startDay + 3 * 3600_000,
      status: 'open',
      dedupeKey: 'ics:cm-ev-1:20261101',
      sourceRef: 'ics',
      source: 'calendar',
    },
    {
      kind: 'calendar',
      externalId: 'cm-ev-2',
      title: '项目周例会',
      startsAt: startDay + 6 * 3600_000, // 14:00
      endsAt: startDay + 7 * 3600_000,
      status: 'open',
      dedupeKey: 'ics:cm-ev-2:20261101',
      sourceRef: 'ics',
      source: 'calendar',
    },
  ];
  const calAdapter = makeAdapter('calendar-ics', {
    sync: async () => ({ items: todayEvents, cursor: null }),
  });
  const env = makeEnv({
    config: {
      quietHours: { enabled: false },
      notify: { coalesceMs: 0 },
      modules: { calendarMorning: { enabled: true, frequency: 'daily', time: '07:30' } },
    },
    adapters: [calAdapter],
  });
  env.setNow(startDay - 30 * MINUTE); // 07:30 Asia/Shanghai

  // 第 1 次同步写入 2 条日程
  await env.scheduler.runPush('calendarMorning', 'manual');
  assert.equal(env.notified.length, 1);
  assert.match(env.notified[0].text, /架构评审会/);
  assert.match(env.notified[0].text, /项目周例会/);

  // 第 2 次同步同一份未变更数据（inserted=0, updated=0, skipped=2）
  env.advance(5 * MINUTE);
  await env.scheduler.runPush('calendarMorning', 'schedule');
  assert.equal(env.notified.length, 2);
  assert.match(env.notified[1].text, /架构评审会/, 'unchanged calendar re-sync must still include today event 1');
  assert.match(env.notified[1].text, /项目周例会/, 'unchanged calendar re-sync must still include today event 2');
  assert.doesNotMatch(env.notified[1].text, /今天没有日程/, 'must NEVER falsely report empty day on unchanged re-sync');
});

test('calendarMorning 静默期顺延去重：quietHours 内连续触发 2 次，静默结束后只投递 1 条最新晨报', async () => {
  const db = openDatabase({ file: ':memory:' });
  // 使用运行机本地时区构造时间戳，确保在 UTC（CI runner）/ Asia/Shanghai / 任意 OS 时区下恒成立
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let nowMs = new Date(2026, 10, 2, 1, 0, 0).getTime(); // 当地 01:00（在 23:30-08:30 静默期内）
  const clock = { now: () => nowMs };
  const config = normalizeLifeConfig({
    enabled: true,
    digest: { enabled: false, timezone: localTz },
    quietHours: { enabled: true, start: '23:30', end: '08:30' },
    notify: { coalesceMs: 0 },
    modules: { calendarMorning: { enabled: true, frequency: 'daily', time: '07:30' } },
  });
  const health = createHealth({ db, clock, logger: () => {} });
  const pipeline = createPipeline({ db, config, clock, logger: () => {} });
  const queue = new JobQueue({ db, now: () => nowMs, logger: () => {} });
  const notified = [];
  let version = 0;
  const calAdapter = makeAdapter('calendar-ics', {
    sync: async () => {
      version += 1;
      const evStart = new Date(2026, 10, 2, 10, 0, 0).getTime(); // 当地 10:00
      return {
        items: [{
          kind: 'calendar',
          externalId: 'qh-ev-1',
          title: version === 1 ? '旧版本晨会' : '最新晨会版本',
          startsAt: evStart,
          endsAt: evStart + 3600_000,
          status: 'open',
          dedupeKey: `ics:qh-ev-1:v${version}`,
          sourceRef: 'ics',
          source: 'calendar',
        }],
        cursor: null,
      };
    },
  });
  const port = {
    config: () => ({ lifeButler: config }),
    log: () => {},
    clock,
    db,
    noticeRecipient: () => 'private:123',
    scheduler: {
      register: (type, handler) => queue.register(type, handler),
      enqueue: (input) => queue.enqueue(input),
      cancel: (key) => queue.cancelByDedupePrefix?.(key) ?? 0,
    },
    notify: async (text, meta) => { notified.push({ text, meta }); return { ok: true, state: 'sent' }; },
    http: { fetch: async () => { throw new Error('no network'); } },
  };
  const scheduler = createScheduler({ port, config, clock, health, pipeline, adapters: [calAdapter], random: () => 0.5 });
  scheduler.start();
  queue.register(scheduler.PUSH_TYPE, (job) => scheduler.handleJob(job));
  // 清掉 start() 自动排入的 initial/schedule 任务，仅测下面两次静默期 runPush 的顺延去重
  db.run("DELETE FROM jobs WHERE dedupe_key LIKE 'life:push:initial:%' OR dedupe_key LIKE 'life:push:calendarMorning:%'");

  // 1) 01:00 触发（静默期内顺延到 08:30:01）
  await scheduler.runPush('calendarMorning', 'manual');
  assert.equal(notified.length, 0, 'must defer during quietHours');

  // 2) 07:30 再次触发（同日静默期顺延，应去重/替换为最新晨报）
  nowMs = new Date(2026, 10, 2, 7, 30, 0).getTime(); // 当地 07:30
  await scheduler.runPush('calendarMorning', 'schedule');
  assert.equal(notified.length, 0, 'must still defer at 07:30 inside quietHours');

  // 3) 静默期结束（08:30:05）运行到期任务：必须只投递 1 条且为最新晨报
  nowMs = new Date(2026, 10, 2, 8, 30, 5).getTime(); // 当地 08:30:05
  await queue.runDue();
  assert.equal(notified.length, 1, `quietHours end must deliver strictly 1 calendarMorning brief, got ${notified.length}`);
  assert.match(notified[0].text, /最新晨会版本/, 'deferred brief must carry the latest content');
  db.close();
});
