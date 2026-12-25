import { createPrivateRoute } from '../runtime/kernel/transport.js';
import { openDatabase as openRouteDb } from '../runtime/kernel/db.js';
import { Outbox as RouteOutbox } from '../runtime/kernel/outbox.js';
import { apply as applyTaskHost } from '../integrations/dsh/whale-workspace/lib/index.js';
// Exercise the bridge request handler in memory. No HTTP listener, network, agent or provider.
import test from 'node:test';
import { createLifeButler } from '../services/social/life/index.js';
import { createScheduler as createLifeScheduler } from '../services/social/life/kernel/scheduler.js';
import { createInnerLife } from '../services/persona/inner-life.js';
import { randomUUID } from 'node:crypto';
import { dayStatsFromAudit, pruneBroadcastJournal, reviewBroadcastAudit } from '../services/social/broadcast-limits.js';
import { inspectBackup } from '../tools/backup-review.mjs';
import { MemoryStore } from '../runtime/kernel/memory.js';
import { createPauseWorkspace } from '../runtime/kernel/workspace-pause.js';
import { dailyBackup, inspectDailySnapshot, pruneDatabase } from '../runtime/kernel/db.js';
import { SnowLumaWebSocketClient } from '@snowluma/sdk';
import { NodeApiClient } from '../channels/dsh/client.js';
import { loadImageStore, saveImageStore, addImageBuffer } from '../services/media/image-lib.js';
import fs from 'node:fs';
import os from 'node:os';
import { SessionMapStore } from '../runtime/kernel/session-map.js';
import path from 'node:path';
import { createSupervisorPoll } from '../runtime/kernel/supervisor.js';
import { atomicWriteJson } from '../runtime/kernel/state-file.js';
import assert from 'node:assert/strict';
import { createSnowLumaAsr } from '../runtime/persona/speech.js';
import * as reminders from '../services/social/reminders.js';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { readPagePreview } from '../runtime/kernel/page-preview.js';
import { bridgeHarness } from './bridge-harness.mjs';
import { bindOwnerCommitments as bindOwnerWithCode } from '../runtime/kernel/owner-commitments.js';

test('offline delivery: all send routes preserve unread and report queued parts as unconfirmed', async t => {
  const { h, st, key, requestRoute } = await fixture(t);
  st.unread = [{ seq: 1, messageId: '1', text: 'sample' }];
  st.lastUnreadSeq = 1;
  st.modelSeenSeqs = new Set([1]);
  async function check(url, payload, agent, count, online = false) {
    const { status, result } = await requestRoute(url, payload, agent);
    if (online) {
      assert.equal(status, 200, 'expected confirmed gateway delivery');
      assert.equal(result.ok, true);
      assert.equal(result.sent, count);
      assert.equal(result.failed, 0);
      return;
    }
    assert.equal(status, 409, 'expected unconfirmed delivery on ' + url);
    assert.equal(result.ok, false);
    assert.equal(result.sent, 0);
    assert.equal(result.queued, count);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.outcomes, Array(count).fill('pending'));
    assert.equal(st.unread.length, 1);
    assert.equal(st.lastAiReplyAt || 0, 0);
  }
  await check('/api/simulation/send-burst', { key, messages: ['a', 'b'] }, true, 2);
  await check('/api/simulation/send-message', { key, messages: ['c'] }, true, 1);
  h.setMode('closed-agent');
  await check('/api/send/private', { userId: '123', message: 'd' }, false, 1);
  assert.equal(h.calls.sent.length, 0);
  h.setSnowlumaConnected(true);
  await check('/api/send/private', { userId: '123', message: 'e' }, false, 1, true);
  h.setMode('simulation');
  await check('/api/simulation/send-message', { key, messages: ['f'] }, true, 1, true);
  assert.ok(st.lastAiReplyAt > 0);
});

async function fixture(t, globals = {}, options = {}) {
  let dispatch;
  const http = {
    createServer(handler) {
      dispatch = handler;
      return { listen(_port, _addr, ready) { if (options.bound) ready(); }, on() {}, address: () => ({ port: 8181 }) };
    }
  };
  // 这些用例按授权口令流程编写；默认开启 requireAuthorization，页面默认免授权连接由 workspace-trust 覆盖。
  const h = await bridgeHarness({ ...options, globals: { http, ...reminders,
    bindOwnerCommitments: options => bindOwnerWithCode({ ...options, requireAuthorization: true }), ...globals } });
  t.after(() => h.close());
  h.setSnowlumaConnected(false);
  h.startConsoleServer();
  const key = 'group:456';
  h.setMode('simulation');
  const st = h.getSimulationState(key);
  async function requestRoute(url, payload, agent = true, deliveryId = null, credentials = true, method = null) {
    const body = Buffer.from(JSON.stringify(payload));
    const request = Object.assign(Readable.from([body]), {
      method: method ?? (['/api/status', '/api/cognition/proposals', '/api/reliability', '/api/whitelist'].includes(url) || url.includes('/reminders?') ? 'GET' : 'POST'), url, headers: {
        host: '127.0.0.1:8181', 'content-type': 'application/json', 'content-length': String(body.length),
        ...(credentials ? { 'x-console-token': 'fixture-console-token' } : {}), ...(agent === null ? {} : { 'x-agent-call': '1' }),
        ...(deliveryId ? { 'x-delivery-id': deliveryId } : {}),
        ...(agent ? { 'x-agent-token': (agent === true ? st : agent).agentToken } : {})
      }
    });
    let status, result;
    await dispatch(request, {
      writeHead(code) { status = code; },
      end(value) { result = JSON.parse(value); }
    });
    return { status, result };
  }
  return { h, st, key, requestRoute, dispatch };
}

// The request body and the response stream have independent lifetimes.
// Drive both explicitly, including a reconnect before the original poll wakes.
async function pollFixture(t) {
  let now = Date.now();
  const timers = [];
  const { dispatch, key, st } = await fixture(t, {
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) {
      if (ms === 300) timers.push(fn);
      return { unref() {} };
    },
    clearTimeout() {}
  }, { config: { simulation: { wait: { minMs: 100, minQuietAfterNewMs: 0 } } } });
  async function begin(target = key) {
    const body = Buffer.from(JSON.stringify({ key: target, purpose: 'messages', timeoutMs: 1200, quietMs: 0 }));
    const req = Object.assign(Readable.from([body], { autoDestroy: false }), {
      complete: true, method: 'POST', url: '/api/simulation/wait',
      headers: { host: '127.0.0.1:8181', 'content-type': 'application/json', 'content-length': String(body.length),
        'x-agent-token': st.agentToken, 'x-console-token': 'fixture-console-token' }
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(code) { this.status = code; },
      end(value) { this.result = JSON.parse(value); this.emit('close'); }
    });
    const done = dispatch(req, res);
    await new Promise(resolve => setImmediate(resolve));
    return { req, res, done };
  }
  return { st, begin, advance(ms) { now += ms; }, wake() { assert.ok(timers.length); timers.shift()(); } };
}

test('poll lease: complete request body does not release a live response', async t => {
  const f = await pollFixture(t);
  const first = await f.begin('group:0456');
  first.req.emit('close');
  const duplicate = await f.begin();
  assert.equal(duplicate.res.status, 429);
  f.advance(1200);
  f.wake();
  await first.done;
  assert.equal(first.res.status, 200);
  assert.equal(first.res.result.timeout, true);
});

test('poll lease: disconnect cannot authorize unseen messages or clear a same-tick replacement', async t => {
  const f = await pollFixture(t);
  const first = await f.begin();
  first.res.emit('close');
  const next = await f.begin('group:0456');
  assert.equal(next.res.status, undefined);
  f.st.lastUnreadSeq = 1;
  f.st.unread = [{ seq: 1, messageId: '1', text: 'after disconnect' }];
  f.st.recentMessages = [...f.st.unread];
  f.wake();
  await first.done;
  assert.equal(f.st.modelSeenSeqs?.has(1) ?? false, false);
  assert.equal(first.res.status, undefined, 'no reply on a disconnected stream');
  assert.equal((await f.begin()).res.status, 429);
  f.wake();
  await next.done;
  assert.equal(next.res.status, 200);
  assert.equal(next.res.result.readThroughSeq, 1);
});

test('poll lease: expired waiter cannot grant sleep observation after a takeover', async t => {
  const f = await pollFixture(t);
  const first = await f.begin();
  f.advance(16 * 60000);
  const next = await f.begin();
  assert.equal(next.res.status, undefined);
  f.wake();
  await first.done;
  assert.equal(f.st.preSleepWaitSatisfiedAt || 0, 0);
  assert.equal(first.res.status, 403);
  assert.equal((await f.begin()).res.status, 429);
  f.advance(1200);
  f.wake();
  await next.done;
  assert.equal(next.res.status, 200);
});

test('reminder creation and cancellation reflect durable storage even on write failure', async t => {
  let fail = true, saved = [];
  const { h, requestRoute } = await fixture(t, {
    saveReminderStore(file, store) {
      if (fail) throw new Error('fixture storage failure');
      saved = structuredClone(store.reminders);
    }
  });
  const key = 'private:123';
  const owner = h.getSimulationState(key);
  const prefix = '/api/simulation/reminder/';
  const payload = { key, text: 'sample', dueAt: Date.now() + 120000 };
  const create = () => requestRoute(prefix + 'add', payload, owner);
  const refused = await create();
  assert.equal(refused.status, 503, refused.result.error);
  assert.equal(refused.result.ok, false);
  fail = false;
  const accepted = await create();
  assert.equal(accepted.status, 200, accepted.result.error);
  assert.equal(saved.length, 1);
  const id = accepted.result.reminder.id;
  const job = () => h.getJobQueue().findByDedupe('reminder:' + id);
  assert.equal(job().state, 'pending');
  const cancel = () => requestRoute(prefix + 'cancel', { key, id }, owner);
  fail = true;
  assert.equal((await cancel()).status, 503);
  assert.equal(job().state, 'pending');
  fail = false;
  assert.equal((await cancel()).status, 200);
  assert.equal(saved[0].status, 'cancelled');
  assert.equal(job().state, 'cancelled');
});

function fixtureFeed(h, off = null) {
  h.cfg.features.shareModule = off !== 'shareModule';
  h.cfg.features.esportsFeed = off !== 'esportsFeed';
  h.cfg.simulation.esportsFeed = { enabled: off !== 'source' };
}

function askSchedule(h, key) {
  const text = '今天赛程几点开始';
  h.appendSimulationMessage(key, 'fixture', text, text, false, false, 'fixture-clock', [], '30001', [], { text });
}

test('feed switch: all three switches gate conversational fetches and the manual refresh route', async t => {
  for (const off of ['shareModule', 'esportsFeed', 'source']) {
    let calls = 0;
    const deny = async () => { calls++; throw new Error('offline'); };
    const { h, key, requestRoute } = await fixture(t, { safeFetch: deny, fetchEsportsFeed: deny, webSearch: deny });
    fixtureFeed(h, off);
    const manual = await requestRoute('/api/esports/refresh', {}, null);
    assert.equal(manual.status, 403, off);
    assert.equal(manual.result.disabled, true);
    askSchedule(h, key);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 0, off);
    assert.doesNotMatch(h.buildWakePrompt(key, 'timeout'), /【赛程回答格式】/);
  }
});

test('feed switch: a disabled mid-flight schedule lookup cannot start fallback requests', async t => {
  let calls = 0;
  const { h, key } = await fixture(t, { safeFetch: async () => {
    calls++;
    fixtureFeed(h, 'source');
    throw new Error('fixture unavailable');
  } });
  fixtureFeed(h);
  askSchedule(h, key);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
});

test('feed switch: no search or schedule request follows a feed disabled during refresh', async t => {
  for (const failed of [true, false]) {
    let calls = 0;
    const fallback = async () => { calls++; throw new Error('offline'); };
    const { h, requestRoute } = await fixture(t, {
      safeFetch: fallback, webSearch: fallback,
      fetchEsportsFeed: async () => {
        calls++;
        fixtureFeed(h, 'esportsFeed');
        if (failed) throw new Error('offline');
        return { items: [], source: 'fixture' };
      }
    });
    fixtureFeed(h);
    assert.equal((await requestRoute('/api/esports/refresh', {}, null)).result.started, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
  }
});

test('feed switch: a disabled subscription cannot wake a session on replay', async t => {
  const { h, key, stage } = await subscriptionFixture(t);
  assert.ok(await stage());
  h.setReady(false);
  assert.equal((await h.deliverPrompt(key, '', { wakeReason: 'subscription' })).queued, true);
  fixtureFeed(h, 'shareModule');
  h.setReady(true);
  await h.flushQueue();
  await h.sendWakePrompt(key, 'subscription');
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.created.length, 0);
  assert.equal(h.prepareGuardedRestart(), true);
});

const feedDraft = {
  summaryTitle: 'S16 GEN 3-1 IG', summaryKind: 'result', summaryUrl: 'https://example.invalid/result',
  source: 'fixture', summary: 'fixture score'
};

async function subscriptionFixture(t, files = {}, globals = {}) {
  let now = Date.parse('2026-11-08T11:00:00+08:00');
  const f = await fixture(t, {
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    shouldSkipResultBroadcast: () => ({ skip: false, teams: ['GEN', 'IG'] }),
    ...globals
  }, { files });
  const { h, key, st } = f;
  const notes = [];
  fixtureFeed(h);
  h.setInnerLife({ noteLegacyShare: entry => notes.push(entry) });
  st.bootstrapSent = true;
  const subscribe = () => h.cfg.simulation.subscriptions = [{ key: 'group:00456', topic: 's16', enabled: true }];
  subscribe();
  const audit = path.join(h.temp, 'state', 'esports-broadcast-audit.jsonl');
  const rows = () => fs.existsSync(audit)
    ? fs.readFileSync(audit, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
  const stage = async (feed = feedDraft) => {
    st.pendingWakeTimer = 1; // defer the wake as a busy conversation, keeping the real gate and candidate
    try { await h.maybeBroadcastEsports(feed); }
    finally { st.pendingWakeTimer = null; }
    return st.pendingBroadcast;
  };
  const send = () => h.deliverPrompt(key, '', { wakeReason: 'subscription' });
  const content = async () => (await f.requestRoute('/api/content', {}, null, null, true, 'GET')).result.subscriptions[0];
  return { ...f, audit, rows, notes, stage, send, subscribe, content, advance: ms => { now += ms; } };
}

async function sleepingFixture(t, remaining = 0) {
  const f = await subscriptionFixture(t, {}, {
    setTimeout(fn, ms) { if (ms === 7) queueMicrotask(fn); return { fn, ms, unref() {} }; },
    clearTimeout(timer) { if (timer && typeof timer === 'object') timer.cancelled = true; }
  });
  f.h.cfg.simulation.nightQuiet = { enabled: false };
  f.h.cfg.sendDelayMs = 7; // run only the fixture send-chain delay, leave all wake timers under test control
  const start = Date.parse('2026-11-08T11:00:00+08:00');
  const until = new Date(start + remaining).toISOString();
  Object.assign(f.st.wakeConfig, { sleepUntil: until, infinite: false, wakeCount: 3, lastWakeAt: start - 90000 });
  f.st.lastWakeReason = 'admin';
  return { ...f, start, until };
}

test('wake recovery: an expired sleep on rejection or connection failure backs off before retrying', async t => {
  for (const issue of ['reject', 'connect']) {
    const { h, st, key, start, advance } = await sleepingFixture(t);
    fixturePrompt(h, () => {
      // Cap even a broken immediate retry loop without waiting on a real clock.
      if (h.calls.prompts.length > 2) return acceptedPrompt();
      if (issue === 'connect') throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
      return { ok: false, error: { code: 'busy', message: 'fixture' } };
    });
    h.setupSleepTimer(key);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.calls.prompts.length, 1, issue);
    assert.equal(st.sleepTimer.ms, 60000);
    assert.equal(Date.parse(st.wakeConfig.sleepUntil), start + 60000);
    assert.equal(st.wakeTimes.length, 0);
    assert.equal(st.wakeConfig.wakeCount, 3);
    assert.equal(st.wakeConfig.lastWakeAt, start - 90000);
    assert.equal(st.lastWakeReason, 'admin');
    advance(60000);
    st.sleepTimer.fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.calls.prompts.length, 2);
    assert.equal(Date.parse(st.wakeConfig.sleepUntil), start + 180000);
    fixturePrompt(h, acceptedPrompt);
    advance(120000);
    st.sleepTimer.fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.calls.prompts.length, 3);
    assert.equal(st.wakeConfig.wakeCount, 4);
    assert.equal(st.wakeConfig.sleepUntil, null);
    assert.equal(st.sleepTimer, null);
  }
});

test('wake recovery: a cancelled offline subscription restores finite sleep and does not count a wake', async t => {
  const { h, key, st, stage, until, start } = await sleepingFixture(t, 45000);
  assert.ok(await stage());
  h.setReady(false);
  await h.sendWakePrompt(key, 'subscription');
  assert.equal(st.wakeConfig.sleepUntil, null);
  h.cfg.simulation.subscriptions.length = 0;
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(st.wakeConfig.sleepUntil, until);
  assert.equal(st.sleepTimer.ms, 45000);
  assert.equal(st.wakeTimes.length, 0);
  assert.equal(st.wakeConfig.wakeCount, 3);
  assert.equal(st.wakeConfig.lastWakeAt, start - 90000);
  assert.equal(st.lastWakeReason, 'admin');
});

test('wake recovery: late rejection must preserve a replacement wake configuration', async t => {
  const { h, key, st } = await sleepingFixture(t, 45000);
  const changed = { ...st.wakeConfig, infinite: true, sleepUntil: null, wakeCount: 11 };
  fixturePrompt(h, () => {
    st.wakeConfig = changed;
    return { ok: false, error: { code: 'busy', message: 'fixture' } };
  });
  await h.sendWakePrompt(key, 'question');
  assert.equal(st.wakeConfig.infinite, true);
  assert.equal(st.wakeConfig.sleepUntil, null);
  assert.equal(st.wakeConfig.wakeCount, 11);
  assert.equal(st.sleepTimer ?? null, null);
});

test('wake recovery: uncertain receipt never starts a timeout retry', async t => {
  const { h, key, st } = await sleepingFixture(t);
  fixturePrompt(h, () => ({ ok: true, value: {} }));
  h.setupSleepTimer(key);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.wakeConfig.sleepUntil, null);
  assert.equal(st.sleepTimer ?? null, null);
  assert.equal(st.wakeTimes.length, 1);
});

test('wake recovery: revoked subscription in a batch must not cancel the existing sleep timer', async t => {
  const { h, key, st, stage, until, advance } = await sleepingFixture(t, 45000);
  h.setupSleepTimer(key);
  assert.ok(st.sleepTimer);
  assert.ok(await stage());
  assert.equal(h.replayPendingWakeReasons(key).action, 'timer');
  const timer = st.pendingWakeTimer;
  h.cfg.simulation.subscriptions.length = 0;
  advance(timer.ms);
  timer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(st.wakeConfig.sleepUntil, until);
  assert.ok(st.sleepTimer && !st.sleepTimer.cancelled);
  assert.equal(st.wakeConfig.wakeCount, 3);
});

test('wake recovery: queued and rate-limited timeouts respect replacement schedules', async t => {
  for (const offline of [true, false]) {
    const { h, st, key, start, advance } = await sleepingFixture(t);
    if (offline) h.setReady(false);
    else {
      h.cfg.simulation.wake = { maxWakePerMinute: 1 };
      st.wakeTimes = [start - 10000];
    }
    await h.sendWakePrompt(key, 'timeout');
    const changed = { ...st.wakeConfig, infinite: true, sleepUntil: null, wakeCount: 12 };
    st.wakeConfig = changed;
    if (offline) {
      h.setReady(true);
      await h.flushQueue();
    } else {
      advance(st.rateLimitRetryTimer.ms);
      st.rateLimitRetryTimer.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(h.calls.prompts.length, 0);
    assert.equal(h.calls.created.length, 0);
    assert.equal(st.wakeConfig.wakeCount, 12);
    assert.equal(st.wakeConfig.sleepUntil, null);
    assert.equal(st.sleepTimer ?? null, null);
  }
});

test('wake recovery: persistent failures cap at 30 minutes without losing the deadline on disk', async t => {
  const { h, st, key, advance } = await sleepingFixture(t);
  fixturePrompt(h, () => {
    if (h.calls.prompts.length > 8) return acceptedPrompt();
    throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  });
  let clock = Date.parse(st.wakeConfig.sleepUntil);
  h.setupSleepTimer(key);
  let attempts = 0;
  for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.calls.prompts.length, ++attempts);
    const deadline = new Date(clock + minutes * 60000).toISOString();
    const disk = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'simulation.json'), 'utf8')).conversations[key];
    assert.equal(disk.wakeConfig.sleepUntil, deadline);
    assert.equal(disk.wakeConfig.wakeCount, 3);
    assert.deepEqual(disk.wakeTimes, []);
    assert.ok(!('wakeAttempt' in disk));
    if (attempts === 7) break;
    clock += minutes * 60000;
    advance(minutes * 60000);
    st.sleepTimer.fn();
  }
});

test('subscription receipt: removing or changing the target subscription cancels an offline prompt', async t => {
  for (const patch of [null, { enabled: false }, { topic: 'other' }, { key: 'private:456' }]) {
    const f = await subscriptionFixture(t);
    assert.ok(await f.stage());
    f.h.setReady(false);
    assert.equal((await f.send()).queued, true);
    const subs = f.h.cfg.simulation.subscriptions;
    if (patch) Object.assign(subs[0], patch);
    else subs.length = 0;
    f.h.setReady(true);
    await f.h.flushQueue();
    await f.h.sendWakePrompt(f.key, 'subscription');
    assert.equal(f.h.calls.prompts.length, 0);
    assert.equal(f.h.calls.created.length, 0);
    assert.equal(f.notes.length, 0);
    assert.equal(f.h.prepareGuardedRestart(), true);
  }
});

test('subscription receipt: a queued wake cannot take a newer result, a missing draft or yesterday’s draft', async t => {
  for (const issue of ['replaced', 'empty', 'expired']) {
    const f = await subscriptionFixture(t);
    const original = await f.stage();
    assert.ok(original);
    f.h.setReady(false);
    assert.equal((await f.send()).queued, true);
    if (issue === 'replaced') f.st.pendingBroadcast = { ...original, title: 'replacement' };
    if (issue === 'empty') f.st.pendingBroadcast = null;
    if (issue === 'expired') f.advance(86400000);
    f.h.setReady(true);
    await f.h.flushQueue();
    assert.equal(f.h.calls.prompts.length, 0, issue);
    if (issue === 'replaced') assert.equal(f.st.pendingBroadcast.title, 'replacement');
    assert.equal(f.notes.length, 0);
  }
});

test('subscription receipt: revocation during session creation stops the prompt without spending quota', async t => {
  const f = await subscriptionFixture(t);
  assert.ok(await f.stage());
  const gate = holdSessionCall(f.h, 'create');
  const dispatch = f.send();
  await Promise.race([gate.entered, dispatch]);
  f.h.cfg.simulation.subscriptions = [];
  gate.release();
  assert.equal((await dispatch).skipped, true);
  assert.equal(f.h.calls.prompts.length, 0);
  assert.equal(f.notes.length, 0);
  assert.equal(f.rows().filter(row => row.decision === 'broadcast').length, 0);
});

test('subscription receipt: only DSH acceptance counts and records a share, even with a padded target', async t => {
  const f = await subscriptionFixture(t);
  assert.ok(await f.stage());
  assert.equal(f.h.calls.prompts.length, 0);
  assert.equal(f.notes.length, 0);
  assert.equal(f.rows().filter(row => row.decision === 'broadcast').length, 0);
  const gate = holdSessionCall(f.h, 'prompt');
  const dispatch = f.send();
  await Promise.race([gate.entered, dispatch]);
  try {
    assert.equal(f.rows().filter(row => row.decision === 'reserved').length, 1);
    const report = await f.content();
    assert.equal(report.count, 0);
    assert.equal(report.unconfirmed, 1);
  } finally { gate.release(); await dispatch; }
  assert.equal(f.h.calls.prompts.length, 1);
  assert.match(f.h.calls.prompts[0].content[0].text, /fixture score/);
  assert.equal(f.notes.length, 1);
  assert.equal(f.st.pendingBroadcast, null);
  const report = await f.content();
  assert.equal(report.count, 1);
  assert.equal(report.unconfirmed, 0);
  assert.equal(f.rows().filter(row => row.decision === 'broadcast').length, 1);
  assert.equal(await f.stage(), null);
  await f.send();
  assert.equal(f.h.calls.prompts.length, 1);
});

test('subscription receipt: rejection and pre-connect failure release quota without messaging the group', async t => {
  for (const issue of ['rejected', 'offline']) {
    const f = await subscriptionFixture(t);
    assert.ok(await f.stage());
    fixturePrompt(f.h, () => {
      if (issue === 'offline') throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
      return { ok: false, error: { code: 'busy', message: 'fixture' } };
    });
    await f.send().catch(error => assert.equal(error.code, 'DSH_PROMPT_NOT_SENT'));
    assert.equal(f.notes.length, 0);
    assert.equal(f.h.calls.sent.length + f.h.calls.http.length, 0);
    assert.equal(f.h.getOutbox().list().length, 0);
    assert.equal((await f.content()).count, 0);
    assert.equal((await f.content()).unconfirmed, 0);
    fixturePrompt(f.h, acceptedPrompt);
    assert.ok(await f.stage());
    await f.send();
    assert.equal(f.h.calls.prompts.length, 2);
    assert.equal(f.notes.length, 1);
    assert.equal((await f.content()).count, 1);
  }
});

test('subscription receipt: lost response holds the match across restart and a headline change', async t => {
  const f = await subscriptionFixture(t);
  assert.ok(await f.stage());
  fixturePrompt(f.h, () => ({ ok: true, value: {} }));
  await assert.rejects(f.send(), { code: 'DSH_PROMPT_UNCERTAIN' });
  assert.equal(f.notes.length, 0);
  const copy = await subscriptionFixture(t, { 'state/esports-broadcast-audit.jsonl': fs.readFileSync(f.audit, 'utf8') });
  copy.advance(3600000);
  const report = await copy.content();
  assert.equal(report.count, 0);
  assert.equal(report.unconfirmed, 1);
  assert.ok(!await copy.stage({ ...feedDraft, summaryUrl: 'https://example.invalid/another' }));
  await copy.send();
  assert.equal(copy.h.calls.prompts.length, 0);
});

test('subscription receipt: an unreadable or damaged quota log blocks admission and dispatch', async t => {
  for (const issue of ['directory', 'corrupt']) {
    const f = await subscriptionFixture(t);
    assert.ok(await f.stage());
    if (issue === 'directory') fs.mkdirSync(f.audit);
    else fs.writeFileSync(f.audit, '{"decision":');
    await f.send();
    assert.equal(f.h.calls.prompts.length, 0);
    assert.equal(f.notes.length, 0);
    assert.equal((await f.content()).reviewRequired, true);
    if (issue === 'corrupt') assert.equal(fs.readFileSync(f.audit, 'utf8'), '{"decision":');
  }
});

test('subscription receipt: a missing write or partial log never authorizes an automatic retry', async t => {
  for (const mode of ['intent', 'confirmation']) {
    const f = await subscriptionFixture(t, {}, { fs: {
      ...fs, appendFileSync(file, body, options) {
        if (path.basename(file) === 'esports-broadcast-audit.jsonl') {
          const row = JSON.parse(body);
          if (mode === 'intent' && row.decision === 'reserved') return;
          if (mode === 'confirmation' && row.decision === 'broadcast') throw new Error('storage unavailable');
        }
        return fs.appendFileSync(file, body, options);
      }
    } });
    assert.ok(await f.stage());
    await f.send();
    assert.equal(f.h.calls.prompts.length, mode === 'intent' ? 0 : 1);
    const report = await f.content();
    assert.equal(report.count, 0);
    assert.equal(report.unconfirmed, mode === 'intent' ? 0 : 1);
    await f.send();
    assert.equal(f.h.calls.prompts.length, mode === 'intent' ? 0 : 1);
  }
});

test('subscription receipt: a quota update during session creation blocks submission without notifying QQ', async t => {
  const f = await subscriptionFixture(t);
  assert.ok(await f.stage());
  const gate = holdSessionCall(f.h, 'create');
  const dispatch = f.send();
  await Promise.race([gate.entered, dispatch]);
  f.h.cfg.simulation.subscriptions[0].maxPerDay = 1;
  fs.writeFileSync(f.audit, JSON.stringify({ key: f.key + ':s16', decision: 'broadcast', at: Date.parse('2026-11-08T08:00:00+08:00') }) + '\n');
  gate.release();
  assert.equal((await dispatch).skipped, true);
  assert.equal(f.h.calls.prompts.length + f.h.calls.http.length + f.h.calls.sent.length, 0);
  assert.equal(f.notes.length, 0);
  const report = await f.content();
  assert.equal(report.count, 0);
  assert.equal(report.unconfirmed, 1);
});

test('subscription receipt: replay after a busy turn needs a live subscription but no chat unread', async t => {
  for (const enabled of [true, false]) {
    const f = await subscriptionFixture(t);
    assert.ok(await f.stage());
    f.h.cfg.simulation.subscriptions[0].enabled = enabled;
    assert.equal(f.st.unread.length, 0);
    const result = f.h.replayPendingWakeReasons(f.key);
    if (!enabled) {
      assert.equal(result.action, 'skipped');
      assert.ok(!f.st.pendingWakeTimer);
      continue;
    }
    assert.equal(result.action, 'timer');
    const timer = f.st.pendingWakeTimer;
    clearTimeout(timer);
    timer.__fixtureCallback();
    for (let i = 0; i < 20 && !f.notes.length; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.h.calls.prompts.length, 1);
    assert.equal(f.notes.length, 1);
  }
});

test('subscription receipt: quota projection pairs receipts once and pruning preserves today and whole claims', () => {
  const at = Date.parse('2026-11-08T11:00:00+08:00'), key = 'group:456:s16', day = '2026-11-08';
  const first = { at, key, reservationId: randomUUID() };
  const second = { at: at + 1, key, reservationId: randomUUID() };
  const rows = [
    { ...first, decision: 'reserved', matchKey: 'match-a' },
    { ...second, decision: 'reserved', matchKey: 'match-b' },
    { ...first, decision: 'broadcast' },
    { ...second, decision: 'released' },
    { at: at + 2, key, decision: 'skip' }
  ].map(r => JSON.stringify(r));
  const usage = dayStatsFromAudit(rows, { day, key });
  assert.equal(usage.count, 1);
  assert.deepEqual(usage.matchKeys, ['match-a']);
  assert.equal(pruneBroadcastJournal(rows, at + 3, 1).length, 5);
  const later = pruneBroadcastJournal(rows, at + 86400000, 2);
  assert.deepEqual(later, [rows[1], rows[3], rows[4]]);
  assert.equal(reviewBroadcastAudit(later, day).reviewRequired, false);
  for (const invalid of [
    [...rows, rows[2]], rows.slice(1), [...rows, '{'],
    [rows[0], JSON.stringify({ ...first, key: 'private:456:s16', decision: 'released' })]
  ]) {
    assert.equal(reviewBroadcastAudit(invalid, day).reviewRequired, true);
    assert.deepEqual(pruneBroadcastJournal(invalid, at + 86400000, 1), invalid);
  }
});

test('feed switch: article requests follow the live switch even after a successful list', async t => {
  for (const disableAfterList of [true, false]) {
    const paths = [];
    let searches = 0;
    const { h, requestRoute } = await fixture(t, {
      safeFetch: async url => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (paths.length === 1) {
          if (disableAfterList) fixtureFeed(h, 'source');
          return { statusCode: 200, body: '<a href="/game/fixture">S16 世界赛对阵</a>' };
        }
        if (path === '/game/fixture') fixtureFeed(h, 'source');
        return { statusCode: 503 };
      },
      webSearch: async () => { searches++; throw new Error('offline'); }
    });
    fixtureFeed(h);
    const res = await requestRoute('/api/esports/refresh', {}, null);
    assert.equal(res.result.started, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(paths, disableAfterList ? ['/dianjing/'] : ['/dianjing/', '/game/fixture']);
    assert.equal(searches, 0);
  }
});

test('feed switch: only an admitted refresh reports started', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const { h, requestRoute } = await fixture(t, {
    fetchEsportsFeed: async () => { calls++; await gate; return { items: [] }; },
    safeFetch: async () => ({ statusCode: 503 })
  });
  fixtureFeed(h);
  const refresh = () => requestRoute('/api/esports/refresh', {}, null);
  try {
    assert.equal((await refresh()).result.started, true);
    const busy = await refresh();
    assert.equal(busy.status, 409);
    assert.equal(busy.result.started, false);
    assert.equal(calls, 1);
  } finally {
    release();
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('delivery identity: all five text routes reuse a receipt across equivalent target spellings', async t => {
  for (const route of ['send-message', 'send-burst', 'group', 'reply', 'private']) {
    const { h, st, key, requestRoute } = await fixture(t);
    const legacy = !route.startsWith('send-');
    const target = route === 'private' ? 'private:123' : key;
    const state = route === 'private' ? h.getSimulationState(target) : st;
    const url = (legacy ? '/api/send/' : '/api/simulation/') + route;
    if (route === 'reply') {
      st.recentMessages = [{ seq: 818, messageId: '909', text: 'fixture' }];
      h.bot.getMessage = async () => null;
    }
    const send = (id, message = 'sample') => requestRoute(url, legacy
      ? { [route === 'private' ? 'userId' : 'groupId']: id, message, token: state.agentToken,
        ...(route === 'reply' && { replyToMessageId: '818' }) }
      : { key: 'group:' + id, messages: [message] }, state, 'same-request');
    h.setSnowlumaConnected(true);
    const id = target.split(':')[1];
    const initial = await send('00' + id);
    assert.equal(initial.status, 200, route);
    const replay = await send(id);
    assert.equal(replay.status, 200, route);
    assert.equal(h.calls.http.length, 1, route + ' must send just once');
    assert.equal(initial.result.key, target);
    assert.equal(replay.result.duplicate, true);
    assert.equal((await send('0' + id, 'different')).status, 409);
    assert.equal(h.calls.http.length, 1);
    assert.equal(state.sendTimes.length, 1);
    assert.equal(h.getOutbox().list()[0].key, target);
  }
});

test('delivery identity: resetting one chat cancels the padded pending reply before snapshot replay', async t => {
  const f = await fixture(t);
  const staged = await f.requestRoute('/api/simulation/send-message', { key: 'group:0456', messages: ['old'] }, true, 'aliasQueued');
  assert.equal(staged.result.queued, 1);
  const { status } = await f.requestRoute('/api/session/reset', { key: f.key }, null);
  assert.equal(status, 200);
  const copy = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  copy.h.setSnowlumaConnected(true);
  await copy.h.getOutbox().drain();
  assert.equal(copy.h.calls.http.length, 0);
  assert.equal(copy.h.getOutbox().list()[0].state, 'cancelled');
});

test('delivery identity: a retired chat cannot enqueue its padded reply after quote resolution', async t => {
  const f = await fixture(t);
  f.st.recentMessages = [{ seq: 818, messageId: '909', text: 'before reset' }];
  let reset;
  f.h.bot.getMessage = async () => {
    reset = await f.requestRoute('/api/session/reset', { key: f.key }, null);
    f.h.getSimulationState(f.key);
    return null;
  };
  const response = await f.requestRoute('/api/simulation/send-message',
    { key: 'group:00456', messages: ['old'], replyToMessageId: '818' }, true, 'oldLookup');
  assert.equal(reset.status, 200);
  assert.equal(response.status, 409);
  assert.equal(response.result.queued, 0);
  assert.equal(f.h.getOutbox().list().length, 0);
});

test('delivery identity: a supplied invalid delivery id never falls back to a fresh one', async t => {
  const { h, st, key, requestRoute } = await fixture(t);
  h.setSnowlumaConnected(true);
  for (const id of ['short', 'invalid:id', 'x'.repeat(81)]) {
    const reply = await requestRoute('/api/simulation/send-message', { key, messages: ['fixture'] }, true, id);
    assert.equal(reply.status, 400);
  }
  assert.equal(h.calls.http.length, 0);
  assert.equal(st.sendTimes.length, 0);
  assert.equal(h.getOutbox().list().length, 0);
  assert.equal((await requestRoute('/api/simulation/send-message', { key, messages: ['fixture'] })).status, 200);
});

test('delivery identity: disabling the worker cannot bypass an older pending or sent text receipt', async t => {
  const first = await stageDelayedReply(t);
  for (const sent of [false, true]) {
    if (sent) {
      first.h.setSnowlumaConnected(true);
      await first.h.getOutbox().drain();
    }
    const f = await fixture(t, {}, { files: savedDeliveryFiles(first.h), config: { storage: { outboxEnabled: false } } });
    assert.ok(!f.h.getOutbox());
    f.h.setSnowlumaConnected(true);
    const query = await f.requestRoute('/api/simulation/send-message', first.body, true, 'snapshot1');
    assert.equal(f.h.calls.http.length, 0);
    assert.equal(query.status, sent ? 200 : 409);
    assert.equal(query.result.duplicate, true);
    assert.equal(query.result.sent, sent ? 1 : 0);
    const fresh = await f.requestRoute('/api/simulation/send-message', first.body, true, 'snapshot2');
    assert.equal(fresh.status, 200);
    assert.equal(f.h.calls.http.length, 1);
  }
});

test('delivery identity: pre-upgrade aliased rows are held for review without blocking other targets', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const box = h.getOutbox();
  const legacy = 'group:000456';
  const batch = 'reply:' + legacy + ':legacy-input';
  const queued = box.enqueue({ key: legacy, payload: { batch, transport: 'http', text: 'legacy text', partCount: 1 },
    dedupeKey: batch + '#0' });
  h.setSnowlumaConnected(true);
  const conflict = await requestRoute('/api/simulation/send-burst', { key, messages: ['old'] }, true, 'legacy-input');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.result.deliveryPending, true);
  assert.ok(!JSON.stringify(conflict.result).includes('legacy text'));
  await box.drain();
  assert.equal(h.calls.http.length, 0);
  assert.equal(box.get(queued.id).state, 'uncertain');
  const review = (await requestRoute('/api/reliability', {}, null)).result.recentOutbox.find(r => r.id === queued.id);
  assert.ok(review.retryBlocked);
  const decision = { id: review.id, revision: review.revision, confirmUncertain: true };
  assert.equal((await requestRoute('/api/reliability/outbox/retry', decision, null)).status, 409);
  assert.equal((await requestRoute('/api/reliability/outbox/discard', decision, null)).status, 200);
  assert.equal(box.get(queued.id).state, 'cancelled');
  const other = h.getSimulationState('private:123');
  const unrelated = await requestRoute('/api/simulation/send-message',
    { key: 'private:123', messages: ['different target'] }, other, 'legacy-input');
  assert.equal(unrelated.status, 200);
  assert.equal(h.calls.http.length, 1);
});

test('delivery identity: a reset sees a legacy alias in flight and leaves independent reminders alone', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const box = h.getOutbox();
  const entry = (target, kind) => box.enqueue({ key: target, kind, payload: { text: 'sample' } }).id;
  const pending = entry('group:0456', 'text');
  const inflight = entry('group:000456', 'text');
  const reminder = entry('group:0456', 'reminder');
  const unrelated = entry('private:0456', 'text');
  const other = entry('group:04560', 'text');
  box.db.run("UPDATE outbox SET state='sending' WHERE id=?", inflight);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 409);
  assert.equal(box.get(pending).state, 'pending');
  box.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", inflight);
  assert.equal((await requestRoute('/api/session/reset', { key: 'group:00456' }, null)).status, 200);
  assert.equal(box.get(pending).state, 'cancelled');
  assert.equal(box.get(inflight).state, 'uncertain');
  for (const id of [other, unrelated, reminder]) assert.equal(box.get(id).state, 'pending');
});

async function directTextFixture(t, globals = {}, files = {}, enabled = true) {
  const f = await fixture(t, globals, { files, config: { storage: { enabled, outboxEnabled: false } } });
  assert.ok(!f.h.getOutbox());
  f.h.setSnowlumaConnected(true);
  const send = (id, text = 'temporary fixture body') => f.requestRoute('/api/simulation/send-message',
    { key: f.key, messages: Array.isArray(text) ? text : [text] }, true, id);
  return { ...f, db: f.h.getJobQueue()?.db, send };
}

test('delivery identity: confirmed direct sends are idempotent after switching the worker back on', async t => {
  const first = await directTextFixture(t);
  const id = 'direct-fixture-1';
  assert.equal((await first.send(id)).status, 200);
  assert.equal((await first.send(id)).result.duplicate, true);
  assert.equal((await first.send(id, 'changed')).result.deliveryPending, true);
  assert.equal(first.st.sendTimes.length, 1);
  assert.equal(first.h.calls.http.length, 1);
  const rows = first.db.all("SELECT key,value FROM meta WHERE key GLOB 'reply-direct:*'");
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /temporary fixture body|direct-fixture-1|group:456/);
  const files = savedDeliveryFiles(first.h);
  for (const outboxEnabled of [false, true]) {
    const f = await fixture(t, {}, { files, config: { storage: { outboxEnabled } } });
    f.h.setSnowlumaConnected(true);
    const result = await f.requestRoute('/api/simulation/send-burst',
      { key: 'group:0456', messages: ['temporary fixture body'] }, true, id);
    assert.equal(result.status, 200);
    assert.equal(result.result.duplicate, true);
    assert.equal(result.result.sent, 1);
    assert.equal(f.h.calls.http.length, 0);
    assert.equal(f.h.getOutbox()?.list().length ?? 0, 0);
  }
  pruneDatabase(first.db, { now: Date.now() + 40 * 86400000 });
  assert.equal(first.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reply-direct:*'").n, 0);
});

test('delivery identity: simultaneous direct requests cannot send twice even without SQLite', async t => {
  for (const enabled of [true, false]) {
    let start, release, calls = 0;
    const started = new Promise(resolve => { start = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const f = await directTextFixture(t, { fetch: async () => {
      calls++;
      start();
      await gate;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 15 } }) };
    } }, {}, enabled);
    const first = f.send('same-flight');
    await Promise.race([started, first]);
    const next = f.send('same-flight');
    await new Promise(resolve => setImmediate(resolve));
    release();
    assert.equal((await first).status, 200);
    const repeated = await next;
    assert.equal(calls, 1);
    assert.equal(repeated.status, 409);
    assert.equal(repeated.result.deliveryPending, true);
    assert.equal(f.st.sendTimes.length, 1);
    assert.equal((await f.send('same-flight')).result.duplicate, true);
    assert.equal(calls, 1);
  }
});

test('delivery identity: a direct intent survives ambiguous transport, cleanup and a snapshot', async t => {
  let calls = 0;
  const f = await directTextFixture(t, { fetch: async () => { calls++; throw new Error('lost reply'); } });
  const id = 'lost-reply';
  const initial = await f.send(id);
  assert.equal(initial.status, 409);
  assert.equal(initial.result.uncertain, 1);
  assert.equal(initial.result.deliveryPending, true);
  assert.equal((await f.send(id)).result.deliveryPending, true);
  assert.equal(calls, 1);
  pruneDatabase(f.db, { now: Date.now() + 40 * 86400000 });
  const report = (await f.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(report.outbox.unconfirmedDirectReplies, 1);
  const copy = dailyBackup(f.db, path.join(f.h.temp, 'direct-daily'), {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  });
  const source = f.db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
  const snapshot = inspectDailySnapshot(copy, source);
  assert.equal(snapshot.unconfirmedDirectReplies, 1);
  assert.doesNotMatch(JSON.stringify([report, snapshot]), /temporary fixture body|lost-reply|reply-direct:/);
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  restored.h.setSnowlumaConnected(true);
  const held = await restored.requestRoute('/api/simulation/send-message', { key: restored.key, messages: ['temporary fixture body'] }, true, id);
  assert.equal(held.status, 409);
  assert.equal(held.result.uncertain, 1);
  assert.equal(held.result.deliveryPending, true);
  assert.equal(restored.h.calls.http.length, 0);
});

test('delivery identity: direct storage refusal blocks the call and a failed confirmation never replays it', async t => {
  const f = await directTextFixture(t);
  f.db.exec("CREATE TRIGGER deny_direct BEFORE INSERT ON meta WHEN NEW.key GLOB 'reply-direct:*' BEGIN SELECT RAISE(IGNORE); END");
  const blocked = await f.send('blocked-send');
  assert.equal(f.h.calls.http.length, 0);
  assert.equal(f.st.sendTimes.length, 0);
  assert.equal(blocked.status, 503);
  f.db.exec('DROP TRIGGER deny_direct');
  f.db.exec("CREATE TRIGGER deny_confirmation BEFORE UPDATE ON meta WHEN NEW.key GLOB 'reply-direct:*' BEGIN SELECT RAISE(IGNORE); END");
  const result = await f.send('blocked-send');
  assert.equal(result.status, 200);
  assert.equal(result.result.sent, 1);
  assert.equal(result.result.localUpdateFailed, true);
  assert.equal((await f.send('blocked-send')).result.deliveryPending, true);
  assert.equal(f.h.calls.http.length, 1);
});

test('delivery identity: old unnumbered HTTP text with a padded key cannot enter a replacement chat', async t => {
  const f = await fixture(t);
  const box = f.h.getOutbox();
  const old = box.enqueue({ key: 'group:0456', kind: 'text', payload: { text: 'old', transport: 'http' } });
  const independent = box.enqueue({ key: 'private:123', kind: 'text', payload: { text: 'normal', transport: 'http' } });
  f.h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(box.get(old.id).state, 'uncertain');
  assert.equal(box.retry(old.id), false);
  assert.equal(box.get(independent.id).state, 'sent');
  assert.equal(f.h.calls.http.length, 1);
});

test('delivery identity: a queue receipt arriving during quote lookup blocks direct dispatch', async t => {
  const f = await directTextFixture(t);
  f.st.recentMessages = [{ seq: 818, messageId: '909', text: 'quoted' }];
  const id = 'queued-first';
  f.h.bot.getMessage = async () => {
    f.db.run("INSERT INTO outbox(key,kind,dedupe_key,state,payload_json,created_at,updated_at) VALUES (?,'text',?,'sent','{}',1,1)",
      f.key, 'reply:' + f.key + ':' + id + '#0');
    return null;
  };
  const response = await f.requestRoute('/api/simulation/send-message',
    { key: f.key, messages: ['fixture'], replyToMessageId: '818' }, true, id);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM outbox').n, 1);
  assert.equal(f.h.calls.http.length, 0);
  assert.equal(response.result.deliveryPending, true);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reply-direct:*'").n, 0);
  assert.equal(f.st.sendTimes.length, 0);
});

test('delivery identity: a direct claim arriving during quote lookup blocks queue admission', async t => {
  const f = await fixture(t);
  f.h.setSnowlumaConnected(true);
  const first = await directTextFixture(t);
  const id = 'direct-first';
  assert.equal((await first.send(id)).status, 200);
  const marker = first.db.get("SELECT key, value FROM meta WHERE key GLOB 'reply-direct:*'");
  const box = f.h.getOutbox();
  f.st.recentMessages = [{ seq: 818, messageId: '909', text: 'quoted' }];
  f.h.bot.getMessage = async () => {
    box.db.run('INSERT INTO meta(key,value) VALUES (?,?)', marker.key, marker.value);
    return null;
  };
  const response = await f.requestRoute('/api/simulation/send-message',
    { key: f.key, messages: ['different'], replyToMessageId: '818' }, true, id);
  assert.ok(box.db.get('SELECT 1 FROM meta WHERE key=?', marker.key));
  assert.equal(f.h.calls.http.length, 0);
  assert.equal(box.list().length, 0);
  assert.equal(response.status, 409);
  assert.equal(response.result.deliveryPending, true);
  assert.equal(f.st.sendTimes.length, 0);
});

test('delivery identity: unresolved direct and queued evidence cannot both authorize a send after restore', async t => {
  const f = await fixture(t);
  const first = await directTextFixture(t);
  const id = 'two-sources';
  await first.send(id);
  const marker = first.db.get("SELECT key,value FROM meta WHERE key GLOB 'reply-direct:*'");
  const box = f.h.getOutbox();
  const staged = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['fixture'] }, true, id);
  assert.equal(staged.result.queued, 1);
  box.db.run('INSERT INTO meta(key,value) VALUES (?,?)', marker.key, marker.value);
  f.h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(f.h.calls.http.length, 0);
  const row = box.list()[0];
  assert.equal(row.state, 'uncertain');
  assert.equal(box.retry(row.id), false);
});

test('reply integrity: a silently refused queue insert never returns another message receipt', async t => {
  const f = await fixture(t);
  f.h.setSnowlumaConnected(true);
  const box = f.h.getOutbox();
  const other = box.enqueue({ key: f.key, kind: 'text', payload: { text: 'other', transport: 'http' } });
  box.db.run("UPDATE outbox SET state='sent' WHERE id=?", other.id);
  box.db.exec("CREATE TRIGGER deny_outbound BEFORE INSERT ON outbox BEGIN SELECT RAISE(IGNORE); END");
  const response = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['fixture'] }, true, 'refused-id');
  assert.equal(f.h.calls.http.length, 0);
  assert.equal(response.status, 409);
  assert.equal(response.result.sent, 0);
  assert.equal(f.st.sendTimes.length, 0);
  assert.equal(box.list().length, 1);
  assert.deepEqual(await readSelfText(f), []);
});

test('delivery identity: a partially delivered direct burst remains reviewable across worker changes', async t => {
  let calls = 0;
  const f = await directTextFixture(t, { fetch: async () => {
    const body = ++calls === 1 ? { status: 'ok', retcode: 0, data: { message_id: -12 } }
      : { status: 'failed', retcode: 1200, data: null };
    return { ok: true, status: 200, json: async () => body };
  } });
  f.h.cfg.simulation.send = { ...f.h.cfg.simulation.send, burstIntervalMinMs: 100, burstIntervalMaxMs: 100, longGapProbability: 0 };
  const messages = ['first', 'second'];
  const initial = await f.send('direct-burst', messages);
  assert.equal(initial.status, 409);
  assert.deepEqual(initial.result.outcomes, ['sent', 'failed']);
  assert.equal(initial.result.deliveryPending, true);
  assert.equal(calls, 2);
  const report = (await f.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(report.outbox.unconfirmedDirectReplies, 1);
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const fn = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  await Function('document', 'api', 'esc', fn + '\nreturn refreshReliability')(
    document, async url => url === '/api/reliability' ? report : { entries: [] }, String)();
  assert.match(nodes.relMeta.textContent, /文字直发待核对 1 批/);
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  restored.h.setSnowlumaConnected(true);
  const lookup = await restored.requestRoute('/api/simulation/send-message', { key: f.key, messages }, true, 'direct-burst');
  assert.equal(lookup.status, 409);
  assert.equal(lookup.result.duplicate, true);
  assert.equal(lookup.result.deliveryPending, true);
  assert.deepEqual(lookup.result.outcomes, ['sent', 'failed']);
  assert.equal(restored.h.calls.http.length, 0);
});

test('reply integrity: a missing tail or modified destination, text or read proof blocks the entire batch', async t => {
  for (const change of ['missing', 'text', 'destination', 'ack', 'null-tail', 'null-first']) {
    const f = await faultDelivery(t, 'send-message', 2);
    f.h.setSnowlumaConnected(false);
    assert.equal((await f.send()).result.queued, 2);
    const [first, second] = f.box.list().reverse();
    if (change === 'missing') f.box.db.run('DELETE FROM outbox WHERE id=?', second.id);
    if (change.startsWith('null-')) f.box.db.run("UPDATE outbox SET payload_json='null' WHERE id=?", change === 'null-first' ? first.id : second.id);
    if (change === 'destination') f.box.db.run("UPDATE outbox SET key='private:123' WHERE id=?", second.id);
    if (change === 'text' || change === 'ack') {
      const next = { ...second.payload };
      if (change === 'text') next.text = 'different';
      else next.ack = null;
      f.box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(next), second.id);
    }
    f.h.setSnowlumaConnected(true);
    await f.box.drain();
    assert.deepEqual(f.sent, [], change);
    assert.equal(f.box.get(first.id).state, 'uncertain');
    assert.equal(f.box.retry(first.id), false);
    assert.equal((await f.send()).result.deliveryPending, true);
    assert.equal(f.st.unread.length, 1);
    assert.deepEqual(await readSelfText(f), []);
  }
});

test('reply integrity: a changed delayed read watermark cannot consume newer unseen messages', async t => {
  const f = await stageDelayedReply(t);
  const box = f.h.getOutbox();
  const onTerminal = box.onTerminal;
  box.onTerminal = null;
  f.h.setSnowlumaConnected(true);
  await box.drain();
  const row = box.findByDedupe(f.batch + '#0');
  const changed = { ...row.payload, ack: { through: 2, ref: f.st.unread[1].ref } };
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(changed), row.id);
  box.onTerminal = onTerminal;
  box.recover();
  assert.equal(f.st.lastReadThroughSeq, 0);
  assert.equal(f.st.unread.length, 2);
  assert.equal(box.needsReplyUpdate(f.batch), true);
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(row.payload), row.id);
  box.recover();
  assert.equal(f.st.lastReadThroughSeq, 1);
  assert.equal(f.st.unread.length, 1);
  assert.equal(f.h.calls.http.length, 1);
});

test('reply integrity: a damaged foreground text is not added to the local transcript', async t => {
  const f = await lostForegroundFile(t);
  const copy = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  const box = copy.h.getOutbox();
  const row = box.list()[0];
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({ ...row.payload, text: 'wrong' }), row.id);
  box.recover();
  assert.equal(pendingHistory(box), 1);
  assert.deepEqual(await readSelfText(copy), []);
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(row.payload), row.id);
  box.recover();
  assert.equal(pendingHistory(box), 0);
  assert.deepEqual(await readSelfText(copy), f.sent);
});

test('repeated HTTP delivery ids do not double-charge quota or add duplicate history', async t => {
  const { h, key, st, requestRoute } = await fixture(t);
  const send = (id, text) => requestRoute('/api/simulation/send-message',
    { key, messages: [text] }, true, id);
  assert.equal((await send('offline1', 'a')).status, 409);
  assert.equal((await send('offline1', 'a')).status, 409);
  assert.equal(st.sendTimes.length, 1);
  h.setSnowlumaConnected(true);
  assert.equal((await send('online01', 'b')).status, 200);
  const before = st.recentMessages.length;
  assert.ok(before > 0);
  assert.equal((await send('online01', 'b')).status, 200);
  assert.equal(st.recentMessages.length, before);
  assert.equal(st.sendTimes.length, 2);
  assert.equal((await send('online01', 'changed')).status, 409);
  assert.equal(st.sendTimes.length, 2);
});

test('direct entry rejects unverified credential copies and state permissions before opening any database', async () => {
  for (const refused of ['config', 'state']) {
    let checked = [], checkedDir = false, opened = false;
    await assert.rejects(bridgeHarness({
      files: { 'config.json.bak-manual': {}, 'unrelated.txt': 'fixture' },
      globals: {
        areFilesHardened(files) {
          checked = Array.from(files, name => name.split(/[\\/]/).at(-1)).sort();
          return refused !== 'config';
        },
        hardenDir() { checkedDir = true; return { ok: refused !== 'state' }; },
        openDatabase() { opened = true; throw new Error('unexpected database access'); }
      }
    }), error => error.code === 'STORAGE_BOOT' && /权限/.test(error.message));
    assert.deepEqual(checked, ['config.json', 'config.json.bak-manual']);
    assert.equal(checkedDir, refused === 'state');
    assert.equal(opened, false);
  }
});

const conversationFile = 'simulation.json';
const consoleFile = '../web/deck.html';

test('console restart submits a local request and failed persistence never exits the fixture', async t => {
  let deny = false, exited = false;
  const { h, requestRoute } = await fixture(t, {
    coreAtomicWriteJson(file, data) {
      if (deny && path.basename(file) === conversationFile) throw new Error('fixture');
      atomicWriteJson(file, data);
    }
  }, { guarded: true });
  const dir = path.join(h.temp, 'state');
  const tick = createSupervisorPoll({
    instance: h.supervisorInstance, dir, guarded: true, log: () => {}, status: () => ({ console: true }),
    prepareRestart: h.prepareGuardedRestart, shutdown: () => { exited = true; }
  });
  tick();
  assert.equal((await requestRoute('/api/restart', {}, true)).status, 403);
  assert.equal((await requestRoute('/api/status', {}, true)).result.supervisor, undefined);
  const res = await requestRoute('/api/restart', {}, null);
  assert.equal(res.status, 202, res.result.error);
  assert.equal(res.result.ok, true);
  assert.equal(exited, false);
  deny = true;
  tick();
  assert.equal(exited, false);
  const state = await requestRoute('/api/status', {}, null);
  assert.equal(state.status, 200);
  assert.deepEqual(state.result.supervisor.restart, { id: res.result.id, state: 'refused' });
  deny = false;
  const busy = await requestRoute('/api/restart', {}, null);
  h.getJobQueue().executing = true;
  try { tick(); } finally { h.getJobQueue().executing = false; }
  assert.equal(exited, false);
  const held = await requestRoute('/api/status', {}, null);
  assert.deepEqual(held.result.supervisor.restart, { id: busy.result.id, state: 'refused', reason: 'busy' });
  tick();
  assert.equal(exited, false, 'a refused request cannot be auto-retried');
  const accepted = await requestRoute('/api/restart', {}, null);
  assert.notEqual(accepted.result.id, res.result.id);
  tick();
  assert.equal(exited, true);
});

test('corrupt conversation data and unguarded launch never silently restart', async t => {
  const file = 'state/' + conversationFile;
  const { h, requestRoute } = await fixture(t, {}, { files: { [file]: '{broken' } });
  assert.equal(h.prepareGuardedRestart(), false);
  assert.equal((await requestRoute('/api/restart', {}, null)).status, 409);
  assert.equal(fs.readFileSync(path.join(h.temp, file), 'utf8'), '{broken');
});

test('restart: a fresh heartbeat for another launch with the same PID cannot be read or restarted by this console', async t => {
  const { h, requestRoute } = await fixture(t, {}, { guarded: true });
  const dir = path.join(h.temp, 'state');
  createSupervisorPoll({ dir, guarded: true, status: () => ({ console: true, consolePort: 8181 }),
    log: assert.fail, prepareRestart: assert.fail, shutdown: assert.fail })();
  assert.equal((await requestRoute('/api/status', {}, null)).result.supervisor, null);
  assert.equal((await requestRoute('/api/restart', {}, null)).status, 409);
  assert.equal(fs.existsSync(path.join(dir, 'restart-request.json')), false);
});

test('restart: authenticated status uses current flags before the next disk heartbeat', async t => {
  const { h, requestRoute } = await fixture(t, {}, { guarded: true });
  const dir = path.join(h.temp, 'state');
  createSupervisorPoll({ dir, instance: h.supervisorInstance, guarded: true,
    status: () => ({ ...h.supervisorStatus(), qq: true, receive: 'ok', stateWritable: false, volatileJobResult: true }),
    log: assert.fail, prepareRestart: assert.fail, shutdown: assert.fail })();
  const body = (await requestRoute('/api/status', {}, null)).result;
  assert.equal(body.snowluma.connected, false);
  assert.equal(body.supervisor.qq, false);
  assert.equal(body.supervisor.receive, 'disconnected');
  assert.equal(body.supervisor.volatileJobResult, false);
  assert.equal(body.supervisor.stateWritable, true);
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-health.json')));
  assert.equal(disk.qq, true);
  assert.equal(disk.stateWritable, false);
  assert.ok(!JSON.stringify(body).includes(disk.instance));
  assert.equal((await requestRoute('/api/status', {}, true)).result.supervisor, undefined);
});

test('restart: operator request captures the requested disk build independently of the running launch', async t => {
  const build = { version: 'before', entryHash: '0123456789abcdef' };
  const { h, requestRoute } = await fixture(t, { runtimeBuild: () => ({ ...build }) }, { guarded: true });
  const dir = path.join(h.temp, 'state');
  createSupervisorPoll({ dir, instance: h.supervisorInstance, guarded: true, status: h.supervisorStatus,
    log: assert.fail, prepareRestart: assert.fail, shutdown: assert.fail })();
  const prior = (await requestRoute('/api/status', {}, null)).result.supervisor;
  Object.assign(build, { version: 'after', entryHash: 'fedcba9876543210' });
  const res = await requestRoute('/api/restart', {}, null);
  assert.equal(res.status, 202);
  assert.equal(prior.version, 'before');
  assert.deepEqual(res.result.targetBuild, build);
  assert.equal(res.result.previousRunId, prior.runId);
  assert.ok(!JSON.stringify(res.result).includes(h.supervisorInstance));
});

test('restart: two isolated launches carry the receipt and compare the requested sources through the console', async t => {
  const entry = 'app/whale.js';
  const files = { 'package.json': { version: 'fixture' }, [entry]: 'initial' };
  const old = await fixture(t, {}, { files, guarded: true, bound: true });
  const dir = path.join(old.h.temp, 'state');
  let exits = 0;
  const first = createSupervisorPoll({ dir, instance: old.h.supervisorInstance, guarded: true,
    status: old.h.supervisorStatus, prepareRestart: old.h.prepareGuardedRestart, log: assert.fail,
    shutdown() { exits++; } });
  first();
  const initial = (await old.requestRoute('/api/status', {}, null)).result.supervisor;
  assert.match(initial.entryHash, /^[0-9a-f]{16}$/);
  fs.writeFileSync(path.join(old.h.temp, entry), 'requested');
  const { status, result } = await old.requestRoute('/api/restart', {}, null);
  assert.equal(status, 202);
  assert.notEqual(result.targetBuild.entryHash, initial.entryHash);
  first();
  assert.equal(exits, 1);
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'restart-result.json')));
  assert.equal(receipt.id, result.id);
  assert.equal(receipt.state, 'prepared');
  for (const source of ['requested', 'drifted']) {
    const next = await fixture(t, {}, { guarded: true, bound: true,
      files: { ...files, [entry]: source, 'state/restart-result.json': receipt } });
    next.h.setTestHealthyUpstreams();
    createSupervisorPoll({ dir: path.join(next.h.temp, 'state'), guarded: true,
      instance: next.h.supervisorInstance, status: next.h.supervisorStatus,
      log: assert.fail, prepareRestart: assert.fail, shutdown: assert.fail })();
    const read = async () => (await next.requestRoute('/api/status', {}, null)).result;
    const body = await read();
    assert.deepEqual(body.supervisor.restart, { id: result.id, state: 'replaced' });
    assert.notEqual(body.supervisor.runId, initial.runId);
    const notice = await renderRestartNotice(result, body);
    if (source === 'requested') {
      assert.equal(notice.className, 'meta ok', notice.textContent);
      next.h.setSnowlumaConnected(false);
      const degraded = await renderRestartNotice(result, await read());
      assert.notEqual(degraded.className, 'meta ok');
      assert.match(degraded.textContent, /核查.*QQ/);
    } else {
      assert.notEqual(notice.className, 'meta ok');
      assert.match(notice.textContent, /核查.*版本/);
    }
    assert.equal(next.h.calls.sent.length, 0);
  }
});

const restartTarget = { version: 'fixture', entryHash: '0123456789abcdef' };
function restartNotice(change) {
  const request = { ok: true, id: 'mine', targetBuild: { ...restartTarget }, previousRunId: 'old' };
  const reply = {
    supervisor: { ...restartTarget, runId: 'new', restart: { id: 'mine', state: 'replaced' },
      guarded: true, console: true, consolePort: 8181, qq: true, receive: 'ok', dsh: true,
      storage: true, backupError: false, stateWritable: true, volatileJobResult: false,
      privateStateUnverified: false, privateSessions: 0 },
    dshReady: true, snowluma: { connected: true, good: true, lastPacketAgoMs: 1 },
    privateStateUnverified: false, privateSessions: 0, replyCheckpointConflicts: 0
  };
  change(reply, request);
  return renderRestartNotice(request, reply);
}

async function renderRestartNotice(request, reply) {
  const page = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const start = page.indexOf('async function requestConsoleRestart()');
  const end = page.indexOf("document.getElementById('restartBtn').addEventListener", start);
  const label = {}, button = {};
  const api = async url => url === '/api/restart' ? request : reply;
  const run = new Function('api','document','confirm','setTimeout', page.slice(start, end) + '\nreturn requestConsoleRestart;')(
    api, { getElementById: id => id === 'restartBtn' ? button : label }, () => true, fn => fn()
  );
  await run();
  assert.equal(button.disabled, false);
  return label;
}

test('restart: console confirms matching build with healthy live dependencies', async () => {
  assert.equal((await restartNotice(() => {})).className, 'meta ok');
});

for (const [name, change, label] of [
  ['different launch source', b => { b.supervisor.entryHash = 'fedcba9876543210'; }, /版本/],
  ['different package', b => { b.supervisor.version = 'other'; }, /版本/],
  ['missing target', (_, r) => { delete r.targetBuild; }, /版本/],
  ['missing fingerprints', (b, r) => { b.supervisor.entryHash = r.targetBuild.entryHash = null; }, /版本/],
  ['unchanged launch', b => { b.supervisor.runId = 'old'; }, /实例/],
  ['QQ disconnected', b => { b.snowluma.connected = false; }, /QQ/],
  ['receive stale', b => { b.snowluma.silent = true; }, /QQ/],
  ['receive unknown', b => { b.snowluma.lastPacketAgoMs = null; }, /QQ/],
  ['DSH disconnected', b => { b.dshReady = false; }, /DSH/],
  ['DSH policy', b => { b.dshPolicyIssue = 'fixture'; }, /DSH/],
  ['volatile result', b => { b.supervisor.volatileJobResult = true; }, /任务/],
  ['private save pending', b => { b.privateStateUnverified = true; }, /静默记录/],
  ['reply progress conflict', b => { b.replyCheckpointConflicts = 1; }, /回复进度/],
  ['missing live status', b => { delete b.snowluma; }, /QQ/]
]) {
  test('restart: replacement requires review for ' + name, async () => {
    const notice = await restartNotice(change);
    assert.notEqual(notice.className, 'meta ok');
    assert.match(notice.textContent, label);
  });
}

test('console shows refusal and pending services without declaring success prematurely', async () => {
  const page = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const start = page.indexOf('async function requestConsoleRestart()');
  const end = page.indexOf("document.getElementById('restartBtn').addEventListener", start);
  assert.ok(start > 0 && end > start);
  const body = page.slice(start, end);
  for (const status of ['denied', 'refused', 'busy', 'settlement', 'private', 'usage', 'replaced', 'unverified', 'legacy']) {
    const label = {}, button = {};
    let attempts = 0;
    const api = async url => {
      if (url === '/api/restart') return status === 'denied' ? { ok: false, error: 'denied' } : { ok: true, id: 'mine', previousRunId: 'old', targetBuild: restartTarget };
      if (++attempts === 1) return { supervisor: { restart: { id: 'other', state: 'replaced' } } };
      const refused = ['refused', 'busy', 'settlement', 'private', 'usage'].includes(status);
      return { supervisor: {
        ...restartTarget, runId: 'new', guarded: true, console: true, consolePort: 8181,
        qq: status !== 'replaced', receive: 'ok', dsh: true, storage: true, stateWritable: true,
        privateStateUnverified: status === 'legacy' ? undefined : status === 'unverified',
        restart: { id: 'mine', state: refused ? 'refused' : 'replaced', reason: status }
      } };
    };
    const run = new Function('api','document','confirm','setTimeout', body + '\nreturn requestConsoleRestart;')(
      api, { getElementById: id => id === 'restartBtn' ? button : label }, () => true, fn => fn()
    );
    await run();
    assert.equal(button.disabled, false);
    assert.equal(attempts, status === 'denied' ? 0 : 2);
    const messages = {
      denied: /denied/, refused: /拒绝.*存储/, busy: /任务.*重试/, settlement: /内存.*拒绝重启.*SQLite/,
      usage: /预算.*内存.*拒绝重启.*SQLite/,
      private: /静默记录.*拒绝重启/, replaced: /核查.*QQ/, unverified: /核查.*静默记录/,
      legacy: /核查.*静默记录/
    };
    assert.match(label.textContent, messages[status]);
    assert.notEqual(label.className, 'meta ok');
  }
});

test('a reset committed to JSON cannot be undone by an older SQLite mirror', async t => {
  const prior = { 'private:123': 'retired' };
  let revision, reject = false;
  class Snapshot extends SessionMapStore {
    constructor(opts) {
      super(opts);
      super.saveAll(prior, {}, 'from-mirror');
    }
    saveAll(...args) {
      if (reject) throw new Error('simulated mirror failure');
      return super.saveAll(...args);
    }
  }
  const first = await fixture(t, { SessionMapStore: Snapshot }, {
    savedState: { sessions: prior, sessionMapRevision: 'from-mirror' }
  });
  first.h.state.sessions = {};
  reject = true;
  assert.equal(first.h.prepareGuardedRestart(), false);
  const persisted = JSON.parse(fs.readFileSync(path.join(first.h.temp, 'state/sessions.json')));
  revision = persisted.sessionMapRevision;
  assert.ok(revision && revision !== 'from-mirror');
  reject = false;
  const second = await fixture(t, { SessionMapStore: Snapshot }, { savedState: persisted });
  assert.equal(second.h.state.sessions['private:123'], undefined);
  const missing = await fixture(t, { SessionMapStore: Snapshot });
  assert.equal(missing.h.state.sessions['private:123'], 'retired');
});

test('invalid mappings or conversation rows never replace the damaged primary files', async t => {
  for (const [name, raw] of [
    ['sessions.json', ''],
    ['sessions.json', '{"sessions":[]}'],
    ['sessions.json', '{"sessions":{"private:123":{}}}'],
    [conversationFile, '{"conversations":{"private:123":{"unread":{}}}}']
  ]) {
    const file = 'state/' + name;
    const { h } = await fixture(t, {}, { files: { [file]: raw } });
    assert.equal(h.prepareGuardedRestart(), false);
    assert.equal(fs.readFileSync(path.join(h.temp, file), 'utf8'), raw);
  }
});

test('invalid reminder rows and unknown statuses cannot disappear or reactivate on load', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reminders.json');
  const item = { id: 'one', key: 'private:123', text: 'sample', dueAt: Date.now(), status: 'sent' };
  for (const bad of [null, item, { ...item, id: 'two', status: 'retired' }, { ...item, id: 'two', dueAt: null },
      { ...item, id: 'two', outboxAt: 'bad' }]) {
    const raw = JSON.stringify({ reminders: [item, bad] });
    fs.writeFileSync(file, raw);
    assert.throws(() => reminders.loadReminderStore(file), /拒绝/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ reminders: [item, { ...item, id: 'two', status: undefined, outboxAt: 42 }] }));
  assert.deepEqual(reminders.loadReminderStore(file).reminders.map(row => row.status), ['sent', 'pending']);
  assert.equal(reminders.loadReminderStore(file).reminders[1].outboxAt, 42);
});

function expectRestartBusy(h, phase) {
  const refusal = {};
  assert.equal(h.prepareGuardedRestart(refusal), false, phase);
  assert.equal(refusal.reason, 'busy');
}

function holdSessionCall(h, method) {
  const original = h.api.sessions[method];
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.api.sessions[method] = async params => {
    enter();
    await gate;
    return original(params);
  };
  return { entered, release };
}

test('restart waits for session creation and an upstream prompt even after its queue is detached', async t => {
  const { h, key } = await fixture(t);
  for (const method of ['create', 'prompt']) {
    const gate = holdSessionCall(h, method);
    const result = method === 'create' ? h.ensureSession(key) : h.deliverPrompt(key, 'sample');
    await gate.entered;
    try {
      expectRestartBusy(h, method);
      if (method === 'prompt') {
        h.drainPromptQueue(key, 'detached');
        assert.equal(h.promptQueues.size, 0);
        expectRestartBusy(h, 'detached prompt');
      }
    } finally { gate.release(); await result; }
    assert.equal(h.prepareGuardedRestart(), true);
  }
});

test('restart protects volatile prompts until upstream recovery but does not block on a durable inbox', async t => {
  const { h, key } = await fixture(t);
  h.setMode('chat');
  h.setReady(false);
  const event = plainGroupMessage(80);
  await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  assert.equal(h.getInbox().stats().unprocessed, 1);
  assert.equal(h.prepareGuardedRestart(), true);
  assert.equal((await h.deliverPrompt(key, 'volatile')).queued, true);
  expectRestartBusy(h, 'offline queue');
  h.setReady(true);
  const gate = holdSessionCall(h, 'prompt');
  const flush = h.flushQueue();
  await gate.entered;
  try { expectRestartBusy(h, 'flushing queue'); }
  finally { gate.release(); await flush; }
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('restart protects pending questions, batched wakes and live turns, never stale collectors', async t => {
  const { h, key, st } = await fixture(t);
  const sid = await h.ensureSession(key);
  h.pending.set(key, { kind: 'question' });
  expectRestartBusy(h, 'question');
  h.pending.delete(key);
  for (const timer of ['pendingWakeTimer', 'rateLimitRetryTimer']) {
    st[timer] = {};
    expectRestartBusy(h, timer);
    st[timer] = null;
  }
  h.collectors.set(sid, {});
  h.simulationTurnStartAt.set(sid, Date.now());
  expectRestartBusy(h, 'live turn');
  h.simulationTurnStartAt.set(sid, Date.now() - h.TURN_BUSY_LEASE_MS - 1);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('queued prompt reset while upstream is creating a session cancels the entire detached batch', async t => {
  const { h, key } = await fixture(t);
  h.setReady(false);
  for (const text of ['first', 'second']) await h.deliverPrompt(key, text);
  h.setReady(true);
  const gate = holdSessionCall(h, 'create');
  const flush = h.flushQueue();
  await gate.entered;
  h.disposeConversation(key, { scope: 'reset' });
  gate.release();
  await flush;
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.state.sessions[key], undefined);
  assert.equal(h.calls.archived.length, 1);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('offline prompt protection: missed periodic checks rearm without claiming a lease, a wake or a prompt', async t => {
  const { h, key, st } = await proactiveTimerFixture(t);
  h.cfg.simulation.proactive.probability = 1;
  h.setReady(false);
  const state = () => JSON.stringify([st.wakeConfig, st.wakeTimes, st.lastWakeReason, st.pendingWakeReasons]);
  const before = state();
  for (let n = 0; n < 80; n++) {
    const current = st.proactiveTimer;
    current.invoke();
    assert.notEqual(st.proactiveTimer, current);
    assert.equal(st.proactiveTimer.ms, 150000);
    assert.equal((await h.sendWakePrompt(key, 'proactiveCheck')).skipped, true);
  }
  // A disconnect between the decision and delivery must not queue a fresh check.
  assert.equal((await h.deliverPrompt(key, '', { wakeReason: 'proactiveCheck' })).skipped, true);
  assert.equal(state(), before);
  assert.equal(h.prepareGuardedRestart(), true);
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
  // A subsequent normal interval can still run a genuine check.
  st.proactiveTimer.invoke();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.lastWakeReason, 'proactiveCheck');
});

test('offline prompt protection: a periodic check cannot steal a queued user wake after its lease expires', async t => {
  const leases = [];
  const { h, key, st } = await fixture(t, {
    setTimeout(fn, ms) {
      const timer = { invoke: fn, unref() {} };
      if (ms === 1800000) leases.push(timer);
      return timer;
    },
    clearTimeout() {}
  });
  h.setReady(false);
  st.unread = [{ seq: 1, messageId: '1', text: '待处理的问题' }];
  st.lastUnreadSeq = 1;
  await h.sendWakePrompt(key, 'question');
  assert.equal(st.lastWakeReason, 'question');
  assert.equal(h.isConversationBusy(key, st), true);
  const saved = JSON.stringify([st.wakeConfig, st.wakeTimes, st.pendingWakeReasons]);
  leases.at(-1).invoke();
  assert.equal(h.isConversationBusy(key, st), false);
  for (const ready of [false, true]) {
    h.setReady(ready);
    assert.equal((await h.sendWakePrompt(key, 'proactiveCheck')).skipped, true);
    assert.equal(JSON.stringify([st.wakeConfig, st.wakeTimes, st.pendingWakeReasons]), saved);
    expectRestartBusy(h, 'the user wake remains pending');
  }
  const gate = holdSessionCall(h, 'prompt');
  const flush = h.flushQueue();
  await gate.entered;
  try {
    assert.equal((await h.sendWakePrompt(key, 'proactiveCheck')).skipped, true);
    expectRestartBusy(h, 'detached user wake');
  } finally { gate.release(); }
  await flush;
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.lastWakeReason, 'question');
  assert.equal(h.calls.sent.length, 0);
});

test('offline recovery: automatic checks leave the durable schedule and restart gate alone', async t => {
  const { h, key, st, until, advance } = await sleepingFixture(t);
  h.setReady(false);
  const before = JSON.stringify([st.wakeConfig, st.wakeTimes, st.lastWakeReason, st.pendingWakeReasons]);
  for (const reason of ['timeout', 'replyCheck', 'clingyFollowUp', 'proactiveCheck']) {
    const result = await h.sendWakePrompt(key, reason);
    assert.equal(result.skipped, true, reason);
    assert.equal((await h.deliverPrompt(key, '', { wakeReason: reason })).skipped, true, reason);
  }
  assert.equal(JSON.stringify([st.wakeConfig, st.wakeTimes, st.lastWakeReason, st.pendingWakeReasons]), before);
  assert.equal(h.isConversationBusy(key, st), false);
  assert.equal(h.supervisorStatus().queued, 0);
  assert.equal(h.supervisorStatus().promptWorkBusy, false);
  assert.equal(h.prepareGuardedRestart(), true);
  const disk = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'simulation.json'), 'utf8')).conversations[key];
  assert.equal(disk.wakeConfig.sleepUntil, until);
  advance(120001);
  h.setReady(true);
  h.setupSleepTimer(key);
  await h.flushQueue();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.created.length, 0);
  assert.equal(st.wakeConfig.sleepUntil, until);
  assert.equal(st.sleepTimer ?? null, null);
});

test('offline recovery: a process waking late leaves the expired clock alone without a fresh attempt', async t => {
  const { h, key, st, until, advance } = await sleepingFixture(t, 1000);
  h.setupSleepTimer(key);
  const timer = st.sleepTimer;
  assert.equal(timer.ms, 1000);
  advance(121001);
  timer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(st.wakeConfig.sleepUntil, until);
  assert.equal(st.sleepTimer ?? null, null);
  assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.created.length, 0);
  assert.equal(h.supervisorStatus().promptWorkBusy, false);
});

test('offline recovery: observed expiry stays held after clock rollback before the first flush', async t => {
  const { h, advance } = await sleepingFixture(t);
  h.setMode('chat');
  h.setReady(false);
  assert.equal((await h.deliverPrompt('private:123', 'expired-first')).queued, true);
  advance(120001);
  assert.equal(h.supervisorStatus().backlog.held, 1);
  advance(-119999);
  assert.equal((await h.deliverPrompt('private:123', 'fresh-second')).queued, true);
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 1);
  assert.match(h.calls.prompts[0].content[0].text, /fresh-second$/u);
  assert.equal(h.supervisorStatus().backlog.held, 1);
  assert.equal(h.supervisorStatus().promptWorkBusy, true);
});

test('offline recovery: expired volatile entries stay fenced without replay or blocking fresh requests', async t => {
  const { h, key, advance, requestRoute } = await sleepingFixture(t);
  h.setMode('chat');
  h.setReady(false);
  for (const session of [key, 'private:123']) {
    assert.equal((await h.deliverPrompt(session, 'private-fixture-never-replay')).queued, true);
  }
  const initial = h.supervisorStatus();
  assert.equal(initial.queued, 2);
  assert.equal(initial.promptWorkBusy, true);
  assert.deepEqual({ ...initial.backlog }, { ownerPrivate: 1, otherPrivate: 0, group: 1, other: 0, wakes: 0, held: 0 });
  advance(120001);
  assert.equal((await h.deliverPrompt(key, 'fresh-fixture')).queued, true);
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 1);
  assert.match(h.calls.prompts[0].content[0].text, /fresh-fixture$/u);
  assert.doesNotMatch(JSON.stringify(h.calls.prompts), /never-replay/u);
  const status = h.supervisorStatus();
  assert.equal(status.queued, 2);
  assert.equal(status.flushing, 0);
  assert.equal(status.backlog.held, 2);
  assert.equal(status.promptWorkBusy, true);
  const { prompts } = (await requestRoute('/api/reliability', {}, null)).result;
  assert.deepEqual(prompts.backlog, { ...status.backlog });
  assert.doesNotMatch(JSON.stringify([prompts, status]), /private:123|group:456|private-fixture|fresh-fixture/u);
  advance(-120001);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.supervisorStatus().backlog.held, 2);
  expectRestartBusy(h, 'held volatile entries');
});

test('offline recovery: expiry while waiting for session creation holds the request before the model call', async t => {
  const { h, key, advance } = await sleepingFixture(t);
  h.setMode('chat');
  h.setReady(false);
  await h.deliverPrompt(key, 'delayed-fixture');
  h.setReady(true);
  const gate = holdSessionCall(h, 'create');
  const flush = h.flushQueue();
  try {
    await gate.entered;
    const status = h.supervisorStatus();
    assert.equal(status.queued, 0);
    assert.equal(status.flushing, 1);
    assert.equal(status.promptWorkBusy, true);
    expectRestartBusy(h, 'detached queue');
    advance(120001);
  } finally { gate.release(); await flush; }
  const retained = h.supervisorStatus();
  assert.equal(retained.backlog.held, 1);
  assert.equal(retained.queued, 1);
  assert.equal(retained.flushing, 0);
  assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
  expectRestartBusy(h, 'expired while detached');
});

test('offline prompt protection: a full volatile queue rejects new arrivals without dropping accepted work', async t => {
  const { h, key } = await fixture(t, {}, { config: { sendDelayMs: 1 } });
  h.setMode('chat');
  h.setReady(false);
  const accepted = Array.from({ length: 50 }, (_, n) => 'request-' + n);
  for (const text of accepted) assert.equal((await h.deliverPrompt(key, text)).queued, true);
  for (const result of [await h.deliverPrompt(key, 'excess'),
    await h.handleIncoming('group', 456, plainGroupMessage(1001), h.cfg)]) {
    assert.equal(result.ok, false);
    assert.equal(result.queued, false);
    assert.equal(result.code, 'PROMPT_QUEUE_FULL');
    assert.equal(result.rejected, true);
    assert.equal(result.retryable, false);
  }
  assert.match(JSON.stringify(h.getOutbox().list({})), /队列已满/);
  assert.equal(h.calls.sent.length, 0);
  expectRestartBusy(h, 'retained queue');
  h.setReady(true);
  await h.flushQueue();
  await h.flushQueue();
  assert.deepEqual(h.calls.prompts.map(p => p.content[0].text.match(/request-\d+$/u)?.[0]), accepted);
});

test('offline prompt protection: interrupted flush reserves the unconfirmed tail and retains FIFO on a typed refusal', async t => {
  const { h, key } = await fixture(t, {}, { config: { sendDelayMs: 1 } });
  h.setMode('chat');
  h.setReady(false);
  const accepted = Array.from({ length: 49 }, (_, n) => 'earlier-' + n);
  for (const text of accepted) await h.deliverPrompt(key, text);
  refuseFirst(h, { code: 'busy', retryable: true });
  const gate = holdSessionCall(h, 'prompt');
  h.setReady(true);
  const flush = h.flushQueue();
  await gate.entered;
  try {
    h.setReady(false);
    assert.equal(await h.handleIncoming('group', 456, plainGroupMessage(1002), h.cfg), undefined);
    const refusal = await h.handleIncoming('group', 456, plainGroupMessage(1003), h.cfg);
    assert.equal(refusal.code, 'PROMPT_QUEUE_FULL');
    assert.match(JSON.stringify(h.getOutbox().list({})), /队列已满/);
  } finally { gate.release(); }
  await flush;
  assert.equal(h.calls.prompts.length, 1);
  assert.equal((await h.deliverPrompt(key, 'extra')).code, 'PROMPT_QUEUE_FULL');
  h.setReady(true);
  await h.flushQueue();
  const sent = h.calls.prompts.map(p => p.content[0].text);
  assert.equal(sent.length, 51);
  assert.match(sent[0], /earlier-0$/);
  assert.deepEqual(sent.slice(1, 50).map(s => s.match(/earlier-\d+$/u)?.[0]), accepted);
  assert.match(sent.at(-1), /text1002$/);
});

test('queued prompt cannot cross a mode change even when both modes allow the same target', async t => {
  const { h, key } = await fixture(t);
  h.setReady(false);
  await h.deliverPrompt(key, 'private context');
  h.setMode('chat');
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('reset refuses damaged state before local changes or upstream cleanup', async t => {
  for (const name of [conversationFile, 'sessions.json']) {
    const file = 'state/' + name;
    const { h, key, requestRoute } = await fixture(t, {}, { files: { [file]: '{bad' } });
    h.state.sessions[key] = 'prior';
    let lookups = 0;
    h.api.sessions.list = async () => { lookups++; return { result: { ok: true, value: { items: [] } } }; };
    for (const route of ['/api/simulation/reset', '/api/session/reset', '/api/workspace/reset']) {
      const res = await requestRoute(route, { key }, null);
      assert.equal(res.status, 409, route);
      assert.equal(res.result.ok, false);
      assert.equal(h.state.sessions[key], 'prior');
      assert.equal(fs.readFileSync(path.join(h.temp, file), 'utf8'), '{bad');
    }
    assert.equal(lookups, 0);
    assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
  }
});

test('reset reports storage failure and an explicit upstream archive refusal', async t => {
  for (const scenario of ['write', 'archive']) {
    let deny = false;
    const { h, key, requestRoute } = await fixture(t, {
      coreAtomicWriteJson(file, data) {
        if (deny && path.basename(file) === conversationFile) throw new Error('fixture');
        atomicWriteJson(file, data);
      }
    });
    await h.ensureSession(key);
    deny = scenario === 'write';
    if (!deny) h.api.workspace.archiveSession = async () => ({ result: { ok: false, error: { message: 'refused' } } });
    const res = await requestRoute(deny ? '/api/simulation/reset' : '/api/session/reset', { key }, null);
    assert.equal(res.status, 503);
    assert.equal(res.result.ok, false);
    assert.equal(res.result.saved, !deny);
    assert.equal(res.result.upstreamConfirmed, deny);
    assert.equal(h.state.sessions[key], undefined);
    assert.equal(h.prepareGuardedRestart(), !deny);
  }
});

test('reset of one session preserves unrelated creation and fences restart during cleanup', async t => {
  const { h, key, requestRoute } = await fixture(t);
  await h.ensureSession(key);
  const gate = holdSessionCall(h, 'create');
  const other = h.ensureSession('private:123');
  await gate.entered;
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  h.api.stopSessionWork = () => new Promise(resolve => { release = resolve; enter(); });
  const reset = requestRoute('/api/session/reset', { key }, null);
  await entered;
  try {
    gate.release();
    const sid = await other;
    assert.equal(h.state.sessions['private:123'], sid);
    expectRestartBusy(h, 'old session cleanup');
  } finally { release({ removed: 0 }); }
  assert.equal((await reset).status, 200);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('reset of a pending session suppresses both detached work and late command replies', async t => {
  const { h, key, requestRoute } = await fixture(t);
  h.setMode('chat');
  h.setSnowlumaConnected(true);
  h.setReady(false);
  await h.deliverPrompt(key, 'queued before session exists');
  const res = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(res.status, 200);
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 0);
  h.api.sessions.prompt = async () => ({ result: { ok: true, value: { command: { text: 'old response' } } } });
  const gate = holdSessionCall(h, 'prompt');
  const send = h.deliverPrompt(key, 'before reset');
  await gate.entered;
  try {
    assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
    await h.ensureSession(key);
    expectRestartBusy(h, 'detached request');
  } finally { gate.release(); await send; }
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('reset keeps mappings on a failed workspace listing and protects the active request', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const sid = await h.ensureSession(key);
  h.api.sessions.list = async () => ({ result: { ok: false, error: { message: 'unavailable' } } });
  const gate = holdSessionCall(h, 'list');
  const reset = requestRoute('/api/workspace/reset', {}, null);
  await gate.entered;
  try { expectRestartBusy(h, 'listing sessions'); } finally { gate.release(); }
  const res = await reset;
  assert.equal(res.status, 503);
  assert.equal(res.result.ok, false);
  assert.equal(h.state.sessions[key], sid);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('reset only cleans unique workspace roots and counts confirmed replies', async t => {
  for (const deny of [false, true]) {
    const { h, key, requestRoute } = await fixture(t);
    const sid = await h.ensureSession(key);
    const cwd = path.join(h.temp, 'state', 'agents');
    const items = [
      { cwd, sessionId: sid }, { cwd, sessionId: sid },
      { cwd, sessionId: 'child', parentSessionId: sid }, { cwd, sessionId: 'agent', origin: 'subagent' },
      { cwd: path.join(h.temp, 'state-other', 'agents'), sessionId: 'outside' },
      { cwd: path.join(h.temp, 'state', '..', 'outside'), sessionId: 'sibling' },
    ];
    h.api.sessions.list = async () => ({ result: { ok: true, value: { items } } });
    if (deny) h.api.workspace.archiveSession = async () => ({ result: { ok: false, error: { message: 'refused' } } });
    const res = await requestRoute('/api/workspace/reset', {}, null);
    assert.equal(res.status, deny ? 503 : 200);
    assert.equal(res.result.ok, !deny);
    assert.equal(res.result.stoppedCount, 1);
    assert.equal(res.result.archivedCount, deny ? 0 : 1);
    assert.deepEqual(h.calls.cancelled, [sid]);
    assert.deepEqual(h.calls.archived, deny ? [] : [sid]);
    assert.equal(h.state.sessions[key], undefined);
    assert.equal(h.prepareGuardedRestart(), true);
  }
});

test('reset panel displays unconfirmed results without claiming state is empty', async () => {
  const page = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const start = page.indexOf("document.getElementById('simResetBtn').addEventListener");
  const end = page.indexOf("document.getElementById('simStateView').addEventListener", start);
  assert.ok(start > 0 && end > start);
  for (const ok of [false, true]) {
    let click;
    const nodes = { simResetBtn: { addEventListener: (_, fn) => { click = fn; } },
      simStateOutput: {}, simAllStatesOutput: {}, simConfigMsg: {} };
    new Function('api', 'document', 'confirm', 'refreshSimActivity', page.slice(start, end))(
      async () => ({ ok, error: 'fixture' }), { getElementById: id => nodes[id] }, () => true, () => {});
    await click();
    assert.match(nodes.simConfigMsg.textContent, ok ? /已重置/ : /fixture/);
    for (const node of [nodes.simStateOutput, nodes.simAllStatesOutput]) {
      assert.match(node.textContent, ok ? /空/ : /重新查询/);
    }
  }
});

test('reset does not erase a session created while the workspace list was in flight', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const sid = await h.ensureSession(key);
  const cwd = path.join(h.temp, 'state', 'agents');
  h.api.sessions.list = async () => ({ result: { ok: true, value: { items: [{ cwd, sessionId: sid }] } } });
  const gate = holdSessionCall(h, 'list');
  const reset = requestRoute('/api/workspace/reset', {}, null);
  await gate.entered;
  const other = await h.ensureSession('private:123');
  gate.release();
  const res = await reset;
  assert.equal(res.status, 409);
  assert.equal(res.result.ok, false);
  assert.equal(h.state.sessions[key], sid);
  assert.equal(h.state.sessions['private:123'], other);
  assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
});

test('queued prompt recovery preserves the older tail when upstream drops a second time', async t => {
  const { h, key } = await fixture(t);
  h.setReady(false);
  for (const text of ['one', 'two']) await h.deliverPrompt(key, text);
  const gate = holdSessionCall(h, 'prompt');
  h.setReady(true);
  const flush = h.flushQueue();
  await gate.entered;
  h.setReady(false);
  const latest = h.deliverPrompt(key, 'three');
  gate.release();
  await Promise.all([flush, latest]);
  assert.equal(h.calls.prompts.length, 1);
  expectRestartBusy(h, 'second outage');
  h.setReady(true);
  await h.flushQueue();
  const tail = h.calls.prompts.map(p => p.content[0].text.trim().split(/\s+/).at(-1));
  assert.deepEqual(tail, ['one', 'two', 'three']);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('a guarded restart refuses pending transport and executing jobs until they settle', async t => {
  const { h, key } = await fixture(t, {}, { guarded: true });
  const queue = h.getOutbox();
  assert.ok(queue && h.getJobQueue());
  assert.equal(h.prepareGuardedRestart(), true);
  let started, release;
  const pending = new Promise(resolve => { release = resolve; });
  const begun = new Promise(resolve => { started = resolve; });
  queue.deliver = async () => { started(); await pending; return { message_id: 42 }; };
  h.setSnowlumaConnected(true);
  queue.enqueue({ key, payload: { text: 'hello' } });
  const task = queue.drainOnce();
  await begun;
  const allowed = h.prepareGuardedRestart();
  release();
  await task;
  assert.equal(allowed, false);
  assert.equal(h.prepareGuardedRestart(), true);
  const jobs = h.getJobQueue();
  jobs.executing = true;
  try { assert.equal(h.prepareGuardedRestart(), false); }
  finally { jobs.executing = false; }
  assert.equal(h.prepareGuardedRestart(), true);
});

// Run the actual DSH envelope decoder with a memory-only POST implementation.
function fixturePrompt(h, reply) {
  const client = {
    mintRpcId: () => 'fixture-rpc', onEnvelope() {},
    async postJson(route, body) {
      assert.equal(route, '/api/session/prompt');
      const params = body.payload.args.request;
      h.calls.prompts.push(params);
      const result = await reply(params);
      return { json: async () => ({ type: 'server-response', rpcId: body.rpcId, result }) };
    }
  };
  h.api.sessions.prompt = params => NodeApiClient.prototype.callUnary.call(client, 'session.prompt', params);
}

const acceptedPrompt = () => ({ ok: true, value: { accepted: true } });

function refuseFirst(h, error) {
  fixturePrompt(h, () => h.calls.prompts.length === 1 ? { ok: false, error } : acceptedPrompt());
}

async function queuedPair(t, error) {
  const f = await fixture(t, {}, { config: { sendDelayMs: 1 } });
  f.h.setReady(false);
  for (const text of ['head', 'tail']) assert.equal((await f.h.deliverPrompt(f.key, text)).queued, true);
  refuseFirst(f.h, error);
  f.h.setReady(true);
  const order = () => f.h.calls.prompts.map(p => p.content[0].text.endsWith('tail') ? 'tail' : 'head');
  await f.h.flushQueue();
  return { ...f, order };
}

test('prompt refusal: no-retry and unrecognised refusals retire only that item, including localised errors', async t => {
  for (const error of [
    { code: 'busy', retryable: false, message: 'fixture-private-diagnostic' },
    { code: 'invalid_input', message: '不支持此格式' },
    { code: 'busy', retryable: 'false' },
    { code: 'future-code', message: 'fixture' }
  ]) {
    const { h, order, requestRoute } = await queuedPair(t, error);
    assert.deepEqual(order(), ['head', 'tail']);
    await h.flushQueue();
    assert.deepEqual(order(), ['head', 'tail']);
    const { result } = await requestRoute('/api/reliability', {}, null);
    assert.equal(result.prompts.queued, 0);
    assert.equal(result.prompts.rejected, 1);
    assert.equal(result.prompts.uncertain, 0);
    assert.doesNotMatch(JSON.stringify(result), /fixture-private-diagnostic/);
    assert.equal(h.prepareGuardedRestart(), true);
  }
});

test('prompt refusal: retryable receipts outrank error wording and preserve the tail in order', async t => {
  for (const error of [
    { code: 'busy', message: '不允许并发处理' },
    { code: 'transient', retryable: true, message: '暂不支持并发处理' }
  ]) {
    const { h, order, requestRoute } = await queuedPair(t, error);
    assert.deepEqual(order(), ['head']);
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.queued, 2);
    await h.flushQueue();
    await h.flushQueue();
    assert.deepEqual(order(), ['head', 'head', 'tail']);
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.rejected, 0);
  }
});

test('prompt refusal: durable replay uses the same typed decision and retains the terminal outcome', async t => {
  for (const [error, retry] of [
    [{ code: 'busy', retryable: false, message: 'fixture-private-diagnostic' }, false],
    [{ code: 'busy', retryable: 1 }, false],
    [{ code: 'transient', retryable: true }, true],
    [{ code: ' BUSY ' }, true]
  ]) {
    const { h, requestRoute } = await fixture(t, {}, { config: { sendDelayMs: 1 } });
    h.setMode('chat');
    refuseFirst(h, error);
    const inbox = h.getInbox();
    inbox.stats(); // warm the cache before the disposition is committed
    const entry = await submitOrderedGroup(h, 901);
    await submitOrderedGroup(h, 902);
    assert.deepEqual(submittedOrder(h), retry ? [901] : [901, 902]);
    await h.replayInbox();
    await h.processInbound('group', 456, plainGroupMessage(901), { id: entry.id, duplicate: true });
    assert.deepEqual(submittedOrder(h), retry ? [901, 901, 902] : [901, 902]);
    assert.equal(inbox.get(entry.id).error, retry ? null : 'inbox:rejected');
    const report = (await requestRoute('/api/reliability', {}, null)).result;
    assert.equal(report.inbox.rejected, Number(!retry));
    assert.equal(report.inbox.uncertain, 0);
    assert.equal(report.inbox.unprocessed, 0);
    assert.doesNotMatch(JSON.stringify(report), /fixture-private-diagnostic/);
    assert.equal(new inbox.constructor({ db: inbox.db }).stats().rejected, Number(!retry));
  }
});

test('prompt refusal: a terminal timeout does not create a new sleep retry, a future deadline survives', async t => {
  for (const offline of [true, false]) {
    for (const remaining of [0, 45000]) {
      const { h, st, key, until } = await sleepingFixture(t, remaining);
      refuseFirst(h, { code: 'busy', retryable: false });
      if (offline) h.setReady(false);
      await h.sendWakePrompt(key, remaining ? 'question' : 'timeout');
      h.setReady(true);
      if (offline && !remaining) {
        // checkDsh reinstalls persisted sleep deadlines before flushing.
        assert.equal(h.supervisorStatus().queued, 0);
        h.setupSleepTimer(key);
        await new Promise(resolve => setImmediate(resolve));
      }
      await h.flushQueue();
      await h.flushQueue();
      assert.equal(h.calls.prompts.length, 1);
      assert.equal(st.wakeTimes.length, 0);
      assert.equal(st.wakeConfig.wakeCount, 3);
      assert.equal(st.wakeConfig.sleepUntil, remaining ? until : null);
      assert.equal(st.sleepTimer?.ms ?? null, remaining || null);
      assert.equal(h.isConversationBusy(key, st), false);
    }
  }
});

test('prompt refusal: no-retry result blocks the same match after refresh and restart without charging quota', async t => {
  const f = await subscriptionFixture(t);
  assert.ok(await f.stage());
  refuseFirst(f.h, { code: 'busy', retryable: false, message: 'fixture-private-diagnostic' });
  await f.send();
  await f.stage();
  await f.send();
  assert.equal(f.h.calls.prompts.length, 1);
  assert.equal(f.notes.length, 0);
  const history = fs.readFileSync(f.audit, 'utf8');
  assert.doesNotMatch(history, /fixture-private-diagnostic/);
  const restored = await subscriptionFixture(t, { 'state/esports-broadcast-audit.jsonl': history }, {
    shouldSkipResultBroadcast: ({ feed }) => ({ skip: false, teams: feed.summaryTitle.includes('T1') ? ['T1','TES'] : ['IG','GEN'] })
  });
  const report = await restored.content();
  assert.equal(report.count, 0);
  assert.equal(report.unconfirmed, 0);
  assert.equal(report.rejected, 1);
  assert.equal(report.reviewRequired, false);
  assert.ok(!await restored.stage({ ...feedDraft, summaryUrl: 'https://example.invalid/different' }));
  assert.ok(await restored.stage({ ...feedDraft, summaryTitle: 'S16 T1 3-1 TES', summaryUrl: 'https://example.invalid/t1' }));
  await restored.send();
  assert.equal(restored.h.calls.prompts.length, 1);
  assert.equal((await restored.content()).count, 1);
});

test('upstream lost or malformed prompt acknowledgements never replay the submitted item or discard later work', async t => {
  for (const failure of ['timeout', 'missing', 'negative', 'bad-flag']) {
    const { h, key, requestRoute } = await fixture(t);
    h.setReady(false);
    for (const value of ['first', 'second']) await h.deliverPrompt(key, value);
    fixturePrompt(h, () => {
      if (h.calls.prompts.length > 1) return acceptedPrompt();
      if (failure === 'timeout') throw new DOMException('late', 'TimeoutError');
      if (failure === 'missing') return { ok: true, value: {} };
      if (failure === 'negative') return { ok: true, value: { accepted: false } };
      return { ok: 'yes', value: { accepted: true } };
    });
    h.setReady(true);
    await h.flushQueue();
    await h.flushQueue();
    const text = h.calls.prompts.map(p => p.content[0].text);
    assert.equal(text.filter(s => s.endsWith('first')).length, 1, failure);
    assert.equal(text.filter(s => s.endsWith('second')).length, 1, failure);
    const report = await requestRoute('/api/reliability', {}, null);
    assert.equal(report.result.prompts.uncertain, 1, failure);
    assert.equal(report.result.prompts.queued, 0);
    assert.equal(h.calls.sent.length, 0);
  }
});

test('pinned owner wake retries a refused connection once through the existing replay queue', async t => {
  const { h, requestRoute } = await fixture(t, {}, { config: { ownerPrivateTarget: '123' } });
  const key = 'private:123', st = h.getSimulationState(key);
  st.unread = [{ seq: 1, messageId: '1', isOwner: true, userId: '123', time: Date.now(), text: 'fixture-owner-question' }];
  st.lastUnreadSeq = 1;
  fixturePrompt(h, () => {
    if (h.calls.prompts.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return acceptedPrompt();
  });
  await h.sendWakePrompt(key, 'private', 1);
  assert.equal(h.calls.prompts.length, 1);
  const status = async () => (await requestRoute('/api/reliability', {}, null)).result.prompts;
  assert.equal((await status()).queued, 1);
  assert.equal(st.modelSeenSeqs.size, 0);
  assert.equal(st.unread.length, 1);
  const deadline = Date.now() + 6000;
  while (h.calls.prompts.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(h.calls.prompts.length, 2);
  assert.match(h.calls.prompts[1].content[0].text, /fixture-owner-question/);
  assert.equal((await status()).queued, 0);
  assert.equal(st.modelSeenSeqs.size, 1);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 2);
});

test('pinned owner wake bootstrap retry respects the exact unread entry and its original deadline', async t => {
  for (const change of ['none', 'read', 'expired']) {
    let now = Date.now();
    const { h, requestRoute } = await fixture(t, { Date: class extends Date { static now() { return now; } } },
      { config: { ownerPrivateTarget: '123', storage: { inboxReplayMaxAgeMs: 120000 } } });
    const key = 'private:123', st = h.getSimulationState(key);
    st.unread = [{ seq: 1, messageId: '1', isOwner: true, userId: '123', time: now - 110000, text: 'fixture-owner-bootstrap' }];
    st.lastUnreadSeq = 1;
    fixturePrompt(h, () => {
      if (h.calls.prompts.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return acceptedPrompt();
    });
    await h.sendWakePrompt(key, 'bootstrap');
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.queued, 1, change);
    if (change === 'read') st.unread.length = 0;
    if (change === 'expired') now += 10001;
    await h.flushQueue();
    await h.flushQueue();
    assert.equal(h.calls.prompts.length, change === 'none' ? 2 : 1, change);
    assert.equal(st.modelSeenSeqs.size, change === 'none' ? 1 : 0, change);
  }
});

for (const first of ['read', 'expired', 'expired-read', 'both-expired']) {
  test('pinned owner wake second question when the first is ' + first, async t => {
    let now = Date.now();
    const { h, requestRoute } = await fixture(t, { Date: class extends Date { static now() { return now; } } },
      { config: { ownerPrivateTarget: '123', storage: { inboxReplayMaxAgeMs: 120000 } } });
    const key = 'private:123', st = h.getSimulationState(key);
    fixturePrompt(h, () => {
      if (h.calls.prompts.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return acceptedPrompt();
    });
    for (const seq of [1, 2]) {
      st.unread.push({ seq, messageId: String(seq), isOwner: true, userId: '123', time: now, text: 'owner-followup-' + seq });
      st.recentMessages.push(st.unread.at(-1));
      st.lastUnreadSeq = seq;
      await h.sendWakePrompt(key, 'private', seq);
      if (seq === 1) now += 8000;
    }
    assert.equal(h.calls.prompts.length, 1);
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.queued, 1);
    assert.ok(st.pendingWakeReasons.some(row => row.reason === 'private' && row.seq === 2));
    if (first !== 'expired') st.unread.shift();
    if (first !== 'read') now += first === 'both-expired' ? 121000 : 114000;
    await h.flushQueue();
    await h.flushQueue();
    if (first === 'expired' || first === 'both-expired') {
      assert.equal(h.calls.prompts.length, 1);
      assert.equal(st.modelSeenSeqs.size, 0);
      assert.deepEqual(Array.from(st.unread, row => row.seq), first === 'expired' ? [1, 2] : [2]);
      assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.queued, 1);
      return;
    }
    assert.equal(h.calls.prompts.length, 2);
    assert.match(h.calls.prompts[1].content[0].text, /owner-followup-2/);
    assert.doesNotMatch(h.calls.prompts[1].content[0].text, /owner-followup-1/);
    assert.equal(st.modelSeenSeqs.size, 1);
    assert.equal(st.pendingWakeReasons.some(row => row.reason === 'private' && row.seq === 2), false);
    const status = (await requestRoute('/api/reliability', {}, null)).result.prompts;
    assert.equal(status.queued, first === 'expired-read' ? 1 : 0);
    assert.equal(status.backlog.held, status.queued);
  });
}

for (const change of ['fresh', 'read', 'owner']) {
  test('pinned owner wake checks the offline successor before dispatch · ' + change, async t => {
    const { h, requestRoute } = await fixture(t, {}, { config: { ownerPrivateTarget: '123' } });
    const key = 'private:123', st = h.getSimulationState(key);
    h.setReady(false);
    fixturePrompt(h, acceptedPrompt);
    for (const seq of [1, 2]) {
      st.unread.push({ seq, messageId: String(seq), isOwner: true, userId: '123', time: Date.now(), text: 'offline-followup-' + seq });
      st.recentMessages.push(st.unread.at(-1));
      st.lastUnreadSeq = seq;
      await h.sendWakePrompt(key, 'private', seq);
    }
    assert.equal(h.calls.prompts.length, 0);
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.queued, 1);
    assert.ok(st.pendingWakeReasons.some(row => row.reason === 'private' && row.seq === 2));
    st.unread.shift();
    if (change === 'read') st.unread.shift();
    if (change === 'owner') h.cfg.ownerQQ = 456;
    h.setReady(true);
    await h.flushQueue();
    await h.flushQueue();
    assert.equal(h.calls.prompts.length, change === 'fresh' ? 1 : 0);
    assert.equal(st.modelSeenSeqs.size, change === 'fresh' ? 1 : 0);
    if (change === 'fresh') {
      assert.match(h.calls.prompts[0].content[0].text, /offline-followup-2/);
      assert.doesNotMatch(h.calls.prompts[0].content[0].text, /offline-followup-1/);
      assert.equal(st.pendingWakeReasons.some(row => row.reason === 'private' && row.seq === 2), false);
    }
  });
}

test('pinned owner wake never replays ambiguous timeouts or refused automatic checks', async t => {
  for (const reason of ['private', 'proactiveCheck']) {
    const { h, requestRoute } = await fixture(t, {}, { config: { ownerPrivateTarget: '123' } });
    const key = 'private:123', st = h.getSimulationState(key);
    st.unread = [{ seq: 1, messageId: '1', isOwner: true, userId: '123', time: Date.now(), text: 'fixture-owner-question' }];
    st.lastUnreadSeq = 1;
    fixturePrompt(h, () => {
      throw new TypeError('fetch failed', { cause: { code: reason === 'private' ? 'ETIMEDOUT' : 'ECONNREFUSED' } });
    });
    await h.sendWakePrompt(key, reason, reason === 'private' ? 1 : null);
    const stats = (await requestRoute('/api/reliability', {}, null)).result.prompts;
    assert.equal(stats.queued, 0);
    assert.equal(stats.uncertain, reason === 'private' ? 1 : 0);
    await h.flushQueue();
    assert.equal(h.calls.prompts.length, 1);
    assert.equal(st.modelSeenSeqs.size, 0);
  }
});

test('upstream explicit rejection and refused connection permit queued retries', async t => {
  for (const reason of ['rejected', 'offline']) {
    const { h, key, requestRoute } = await fixture(t);
    h.setReady(false);
    await h.deliverPrompt(key, 'queued');
    fixturePrompt(h, () => {
      if (h.calls.prompts.length > 1) return acceptedPrompt();
      if (reason === 'offline') throw new TypeError('fetch failed', { cause: Object.assign(new Error('offline'), { code: 'ECONNREFUSED' }) });
      return { ok: false, error: { code: 'busy', message: 'fixture' } };
    });
    h.setReady(true);
    await h.flushQueue();
    expectRestartBusy(h, reason);
    await h.flushQueue();
    assert.equal(h.calls.prompts.length, 2);
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.prompts.uncertain, 0);
    assert.equal(h.prepareGuardedRestart(), true);
  }
});

test('upstream malformed acceptance grants no wake snapshot and keeps the wake lease', async t => {
  const { h, key, st } = await fixture(t);
  st.unread = [{ seq: 1, messageId: '1', text: 'sample' }];
  st.lastUnreadSeq = 1;
  fixturePrompt(h, () => ({ ok: true, value: {} }));
  await h.sendWakePrompt(key, 'question');
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.modelSeenSeqs.size, 0);
  assert.equal(st.unread.length, 1);
  assert.equal(h.isConversationBusy(key, st), true);
  await h.sendWakePrompt(key, 'question');
  assert.equal(h.calls.prompts.length, 1);
});

test('upstream uncertain chat is terminal while a known pre-connect failure stays replayable', async t => {
  for (const reason of ['invalid', 'offline']) {
    const { h } = await fixture(t);
    h.setMode('chat');
    const event = plainGroupMessage(71);
    fixturePrompt(h, () => {
      if (h.calls.prompts.length > 1) return acceptedPrompt();
      if (reason === 'offline') throw new TypeError('fetch failed', { cause: Object.assign(new Error('offline'), { code: 'ECONNREFUSED' }) });
      return { ok: true, value: { accepted: false } };
    });
    await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
    const inbox = h.getInbox();
    assert.equal(inbox.stats().uncertain, reason === 'invalid' ? 1 : 0);
    assert.equal(inbox.stats().unprocessed, reason === 'offline' ? 1 : 0);
    await h.replayInbox();
    await h.replayInbox();
    assert.equal(inbox.stats().unprocessed, 0);
    assert.equal(h.calls.prompts.length, reason === 'offline' ? 2 : 1);
  }
});

test('upstream console notification never reports an ambiguous submission as accepted', async t => {
  const { h, key, requestRoute } = await fixture(t);
  fixturePrompt(h, () => ({ ok: true, value: {} }));
  const r = await requestRoute('/api/console/notify-ai', { key, message: 'operator instruction' }, null);
  assert.equal(r.status, 409);
  assert.equal(r.result.ok, false);
  assert.equal(r.result.uncertain, true);
  expectRestartBusy(h, 'silent pending response');
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 1);
});

test('upstream summary flush retains new arrivals and suppresses concurrent duplicate submissions', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const flush = () => requestRoute('/api/social/flush', { key }, null);
  h.appendSummary(key, 'sender', 'first batch');
  fixturePrompt(h, acceptedPrompt);
  const gate = holdSessionCall(h, 'prompt');
  const active = flush();
  await gate.entered;
  h.appendSummary(key, 'sender', 'next batch');
  const other = flush();
  await new Promise(resolve => setImmediate(resolve));
  gate.release();
  const results = await Promise.all([active, other]);
  assert.deepEqual(results.map(r => r.status), [200, 409]);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal((await flush()).status, 200);
  assert.equal(h.calls.prompts.length, 2);
  assert.match(h.calls.prompts[1].content[0].text, /next batch/);
  assert.doesNotMatch(h.calls.prompts[1].content[0].text, /first batch/);
});

test('upstream summary failure reports the outcome and only retries known non-delivery', async t => {
  for (const reason of ['invalid', 'rejected']) {
    const { h, key, requestRoute } = await fixture(t);
    const flush = () => requestRoute('/api/social/flush', { key }, null);
    h.appendSummary(key, 'sender', 'sample');
    fixturePrompt(h, () => reason === 'invalid'
      ? { ok: true, value: {} } : { ok: false, error: { code: 'busy', message: 'fixture' } });
    const first = await flush();
    assert.equal(first.result.ok, false);
    assert.equal(first.result.uncertain, reason === 'invalid' ? 1 : 0);
    fixturePrompt(h, acceptedPrompt);
    assert.equal((await flush()).status, 200);
    assert.equal(h.calls.prompts.length, reason === 'rejected' ? 2 : 1);
  }
});

test('gateway SDK pending echo is held after a disconnect or an invalid response, with no second WS submission', async t => {
  for (const disposition of ['disconnect', 'invalid', 'failed-with-id', 'auth-with-id', 'ok-with-error', 'failed-with-zero', 'confirmed']) {
    const { h, key } = await fixture(t, {}, { config: { sendDelayMs: 1 } });
    const writes = [];
    class MemorySocket extends EventTarget {
      constructor() {
        super();
        this.readyState = 1;
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(data) {
        const frame = JSON.parse(data);
        writes.push(frame.action);
        if (disposition === 'disconnect') { this.close(); return; }
        const response = { echo: frame.echo, status: disposition === 'invalid' ? 'async' : 'ok',
          retcode: 0, data: { message_id: -77 } };
        if (disposition === 'failed-with-id') Object.assign(response, { status: 'failed', retcode: 1200 });
        if (disposition === 'auth-with-id') Object.assign(response, { status: 'failed', retcode: 1401 });
        if (disposition === 'ok-with-error') response.retcode = 1200;
        if (disposition === 'failed-with-zero') Object.assign(response, { status: 'failed', data: null });
        this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(response) }));
      }
      close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    }
    const client = new SnowLumaWebSocketClient({ webSocket: MemorySocket, url: 'fixture://gateway',
      requestTimeoutMs: 500, reconnect: false });
    t.after(() => client.close());
    h.bot.sendGroupMessage = (id, message) => client.sendGroupMessage(id, message);
    h.setSnowlumaConnected(true);
    const sent = await h.sendToQQ(key, 'text');
    const box = h.getOutbox();
    box.now = () => Date.now() + 600000;
    await box.drain();
    assert.equal(sent, disposition === 'confirmed');
    assert.equal(box.list({})[0].state, sent ? 'sent' : 'uncertain');
    assert.deepEqual(writes, ['send_group_msg']);
  }
});

test('gateway transport follows the configured OneBot HTTP path for queue, direct, burst and diagnostic text', async t => {
  for (const outboxEnabled of [true, false]) {
    const { h, key, requestRoute } = await fixture(t, {}, { config: {
      transport: { kind: 'onebot' }, storage: { outboxEnabled }, sendDelayMs: 1
    } });
    assert.equal(Boolean(h.getOutbox()), outboxEnabled);
    assert.equal(await h.sendToQQ(key, 'text'), true);
    assert.deepEqual(Array.from(await h.sendBurstToQQ(key, ['burst'], 0, 0)), ['burst']);
    const testSend = await requestRoute('/api/test-send', { kind: 'group', id: 456, message: 'diagnostic' }, null);
    assert.equal(testSend.status, 200);
    assert.equal(testSend.result.message_id, 9001);
    const actions = h.calls.http.filter(call => call.url.endsWith('/send_group_msg'));
    assert.deepEqual(actions.map(call => call.body.message[0].data.text), ['text', 'burst', 'diagnostic']);
    assert.equal(h.calls.sent.length, 0);
  }
});

test('gateway replay waits for a verified boot mode before sending or retiring a guarded row', async t => {
  for (const kind of ['snowluma', 'onebot']) {
    const { h, key } = await fixture(t, {}, { config: { transport: { kind }, sendDelayMs: 1 } });
    const box = h.getOutbox();
    h.setModePending();
    await h.sendToQQ(key, 'offline');
    const row = box.list({})[0];
    assert.equal(row.state, 'pending');
    h.setMode('chat');
    h.setModePending();
    h.setSnowlumaConnected(true);
    await box.drain();
    assert.equal(box.get(row.id).attempts, 0);
    assert.equal(box.get(row.id).state, 'pending');
    h.setMode('simulation');
    await box.drain();
    assert.equal(box.get(row.id).state, 'sent');
    assert.equal(h.calls.sent.length, kind === 'snowluma' ? 1 : 0);
    assert.equal(h.calls.http.filter(call => call.url.endsWith('/send_group_msg')).length, kind === 'onebot' ? 1 : 0);
  }
});

test('gateway diagnostics require an actual receipt and prevent restart during the request', async t => {
  const { h, requestRoute } = await fixture(t);
  h.setSnowlumaConnected(true);
  const request = () => requestRoute('/api/test-send', { kind: 'group', id: 456, message: 'probe' }, null);
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  h.bot.sendGroupMessage = async () => new Promise(resolve => { release = resolve; enter(); });
  const work = request();
  await started;
  try { expectRestartBusy(h, 'diagnostic request'); }
  finally { release({}); }
  const res = await work;
  assert.equal(res.status, 409);
  assert.equal(res.result.ok, false);
  assert.equal(res.result.uncertain, 1);
  assert.equal(h.prepareGuardedRestart(), true);
  h.bot.sendGroupMessage = async () => ({ message_id: -8 });
  assert.equal((await request()).result.message_id, -8);
  assert.equal(h.getOutbox().list({}).length, 0);
});

test('gateway ambiguity preserves unread and prevents automatic retry for both direct and durable sends', async t => {
  for (const outboxEnabled of [true, false]) {
    for (const scenario of ['closed', 'proxy', 'conflict']) {
      let calls = 0;
      const { h, st, key, requestRoute } = await fixture(t, {
        fetch: async () => {
          calls++;
          if (scenario === 'closed') throw new TypeError('fetch failed', { cause: Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }) });
          return { ok: false, status: 502, json: async () => scenario === 'proxy' ? { error: 'gateway' }
            : { status: 'ok', retcode: 0, data: { message_id: 7 } } };
        }
      }, { config: { storage: { outboxEnabled } } });
      h.setSnowlumaConnected(true);
      st.unread = [{ seq: 1, messageId: '1', text: 'sample' }];
      st.lastUnreadSeq = 1;
      st.modelSeenSeqs = new Set([1]);
      const res = await requestRoute('/api/simulation/send-message', { key, messages: ['sample'] }, true);
      assert.equal(res.result.uncertain, 1, scenario);
      assert.equal(res.result.queued + res.result.sent + res.result.failed, 0);
      assert.deepEqual(res.result.outcomes, ['uncertain']);
      const box = h.getOutbox();
      if (outboxEnabled) {
        box.now = () => Date.now() + 600000;
        await box.drain();
      }
      assert.equal(calls, 1);
      assert.equal(st.unread.length, 1);
      assert.equal(st.lastAiReplyAt || 0, 0);
    }
  }
});

test('gateway receipt: a reported message id with a missing return code survives restart without retransmission', async t => {
  let calls = 0;
  const globals = { fetch: async () => {
    const id = ++calls;
    return { ok: true, status: 200, json: async () => ({ status: 'ok', data: { message_id: id } }) };
  } };
  const f = await fixture(t, globals);
  f.h.setSnowlumaConnected(true);
  f.st.unread = [{ seq: 1, messageId: '1', text: 'sample' }];
  f.st.lastUnreadSeq = 1;
  f.st.modelSeenSeqs = new Set([1]);
  const send = () => f.requestRoute('/api/simulation/send-message',
    { key: f.key, messages: ['sample'] }, true, 'incomplete-ack');
  const first = await send();
  const box = f.h.getOutbox();
  assert.equal(calls, 1);
  const file = dailyBackup(box.db, path.join(f.h.temp, 'ambiguous-ack'), {
    reserve: dest => fs.writeFileSync(dest, '', { flag: 'wx' })
  });
  const restored = await fixture(t, globals, { files: { 'state/db/bridge.db': fs.readFileSync(file) } });
  const next = restored.h.getOutbox();
  restored.h.setSnowlumaConnected(true);
  next.now = () => Date.now() + 600000;
  next.recover();
  await next.drain();
  assert.equal(calls, 1, 'an incomplete success must not lead to a second gateway call');
  assert.equal(next.list({})[0].state, 'uncertain');
  assert.equal(first.status, 409);
  assert.deepEqual(first.result.outcomes, ['uncertain']);
  assert.deepEqual((await send()).result.outcomes, ['uncertain']);
  assert.equal(f.st.unread.length, 1);
  assert.equal(calls, 1);
});

test('gateway receipt: contradictory and malformed HTTP envelopes hold both direct and queued replies', async t => {
  const cases = [
    { status: 'ok', data: { message_id: 2 } },
    { status: 'ok', retcode: '0', data: { message_id: 3 } },
    { status: 'ok', retcode: 1200, data: { message_id: -4 } },
    { status: 'failed', retcode: 1200, data: { message_id: 5 } },
    { status: 'failed', retcode: 0 },
    { status: 'failed', retcode: '1' },
    { status: 'failed', retcode: 1200, message_id: 6 },
  ];
  for (const outboxEnabled of [true, false]) {
    for (const body of cases) {
      let calls = 0;
      const f = await fixture(t, {
        fetch: async () => { calls++; return { ok: true, status: 200, json: async () => body }; }
      }, { config: { storage: { outboxEnabled } } });
      f.h.setSnowlumaConnected(true);
      f.st.unread = [{ seq: 1, messageId: '1', text: 'sample' }];
      f.st.lastUnreadSeq = 1;
      f.st.modelSeenSeqs = new Set([1]);
      const reply = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['sample'] }, true);
      if (outboxEnabled) {
        const box = f.h.getOutbox();
        box.now = () => Date.now() + 600000;
        await box.drain();
      }
      assert.equal(calls, 1);
      assert.deepEqual(reply.result.outcomes, ['uncertain']);
      assert.equal(reply.result.sent + reply.result.failed + reply.result.queued, 0);
      assert.equal(f.st.unread.length, 1);
      assert.equal(f.st.lastAiReplyAt || 0, 0);
    }
  }
});

test('gateway receipt: a definite rejection remains retryable and the later valid receipt settles once', async t => {
  let calls = 0;
  const f = await fixture(t, {
    fetch: async () => {
      const body = ++calls === 1 ? { status: 'failed', retcode: 1200, data: null }
        : { status: 'ok', retcode: 0, data: { message_id: -17 } };
      return { ok: true, status: 200, json: async () => body };
    }
  });
  f.h.setSnowlumaConnected(true);
  const first = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['sample'] }, true);
  assert.deepEqual(first.result.outcomes, ['pending']);
  const box = f.h.getOutbox();
  box.now = () => Date.now() + 600000;
  await box.drain();
  box.recover();
  await box.drain();
  assert.equal(calls, 2);
  assert.equal(box.list({})[0].state, 'sent');
});

test('gateway receipt: HTTP redirects, unknown network errors and pre-connect failures stay distinct', async t => {
  let mode = 'redirect', calls = 0;
  const f = await fixture(t, {
    fetch: async (_, init) => {
      calls++;
      if (mode === 'refused') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      if (mode === 'lost') throw new TypeError('fetch failed');
      if (mode === 'redirect' && init.redirect === 'manual') {
        return { ok: false, status: 307, json: async () => ({ status: 'failed', retcode: 1200 }) };
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 12 } }) };
    }
  });
  f.h.setSnowlumaConnected(true);
  const send = () => f.requestRoute('/api/simulation/send-message', { key: f.key, messages: [mode] }, true);
  assert.deepEqual((await send()).result.outcomes, ['uncertain']);
  mode = 'lost';
  assert.deepEqual((await send()).result.outcomes, ['uncertain']);
  mode = 'refused';
  assert.deepEqual((await send()).result.outcomes, ['pending']);
  mode = 'online';
  const box = f.h.getOutbox();
  box.now = () => Date.now() + 600000;
  await box.drain();
  assert.equal(calls, 4);
  assert.deepEqual(box.list({}).map(item => item.state).sort(), ['sent', 'uncertain', 'uncertain']);
});

test('gateway receipt: an unconfirmed image reaches the agent as pending, without a false transcript', async t => {
  let imageFile, calls = 0;
  const entry = { id: 'fixture', file: 'fixture.png', name: 'fixture' };
  const f = await fixture(t, {
    findImage: () => entry, imageFilePath: () => imageFile,
    fetch: async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 1200, data: { message_id: 9 } }) };
    }
  });
  f.h.setSnowlumaConnected(true);
  imageFile = path.join(f.h.temp, entry.file);
  fs.writeFileSync(imageFile, Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'));
  const count = f.st.recentMessages.length;
  const res = await f.requestRoute('/api/simulation/send-image', { key: f.key, image: 'fixture' }, true);
  assert.equal(calls, 1);
  assert.equal(res.status, 409);
  assert.equal(res.result.ok, false);
  assert.equal(res.result.uncertain, 1);
  assert.equal(res.result.deliveryPending, true);
  assert.equal(f.st.recentMessages.length, count);
  assert.equal(f.st.lastAiReplyAt || 0, 0);
  assert.equal(f.h.getOutbox().list({}).length, 0);
});

test('gateway receipt: sticker ambiguity keeps the turn reservation, rejection releases it, success returns the QQ id', async t => {
  for (const status of ['ambiguous', 'rejected', 'success']) {
    let calls = 0;
    const image = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
    const f = await fixture(t, {
      safeFetchBuffer: async () => ({ statusCode: 200, buffer: image }),
      fetch: async () => {
        calls++;
        const body = status === 'success' ? { status: 'ok', retcode: 0, data: { message_id: -42 } }
          : { status: 'failed', retcode: 1200, data: status === 'ambiguous' ? { message_id: -42 } : null };
        return { ok: true, status: 200, json: async () => body };
      }
    });
    f.h.bot.request = async () => ({ status: 'ok', retcode: 0,
      data: [{ emoji_id: 'fixture-meme', url: 'https://fixture.invalid/picture.png' }] });
    f.h.setSnowlumaConnected(true);
    const count = f.st.recentMessages.length;
    const response = await f.requestRoute('/api/simulation/send-sticker',
      { key: f.key, stickerId: 'fixture-meme' }, true);
    assert.equal(calls, 1);
    assert.equal(response.status, status === 'success' ? 200 : status === 'rejected' ? 422 : 409);
    assert.equal(Boolean(response.result.deliveryPending), status === 'ambiguous');
    assert.equal(Boolean(f.st.lastMemeStickerAt), status !== 'rejected');
    assert.equal(f.st.sendTimes.length, status === 'rejected' ? 0 : 1);
    if (status === 'success') assert.equal(response.result.messageId, -42);
    else assert.equal(f.st.recentMessages.length, count);
  }
});

test('gateway receipt: an ambiguous pixel sticker prevents another attempt in the same window', async t => {
  let calls = 0, imageFile;
  const f = await fixture(t, {
    pickReplySticker: () => ({ path: imageFile, base: 'fixture' }),
    fetch: async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', data: { message_id: 29 } }) };
    }
  }, { config: { simulation: { pixelSticker: { enabled: true, afterText: true, minTextsSince: 1 } } } });
  f.h.setSnowlumaConnected(true);
  imageFile = path.join(f.h.temp, 'example.png');
  fs.writeFileSync(imageFile, Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'));
  f.st.textSendsSinceSticker = 2;
  await f.h.maybeSendPixelSticker(f.st, f.key);
  await f.h.maybeSendPixelSticker(f.st, f.key);
  assert.equal(calls, 1);
  assert.ok(f.st.lastPixelStickerAt > 0);
  assert.equal(f.st.textSendsSinceSticker, 2);
});

test('gateway receipt: a conflicting voice result is not a confirmed recording or a request to send again', async t => {
  let calls = 0;
  const f = await fixture(t, {
    inspectAudio: async () => ({ ok: true, size: 64, duration: 1, codec: 'fixture' }),
    processAudioVolume: async file => ({ path: file, converted: false }),
    cleanupTemp() {},
    fetch: async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 1, data: { message_id: 45 } }) };
    }
  }, { files: { 'audio/sample.wav': Buffer.alloc(64) },
    config: { simulation: { voice: { enabled: true, dir: 'audio' }, tools: { sendVoice: true } } } });
  f.h.setSnowlumaConnected(true);
  const before = f.st.recentMessages.length;
  const response = await f.requestRoute('/api/simulation/send-voice',
    { key: f.key, voice: 'sample.wav', verify: false }, true);
  assert.equal(calls, 1);
  assert.equal(response.status, 409);
  assert.equal(response.result.deliveryPending, true);
  assert.equal(response.result.uncertain, 1);
  assert.equal(f.st.recentMessages.length, before);
});

test('a direct message needs a nonzero signed receipt before counting as sent', async t => {
  let data;
  const { h } = await fixture(t, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data }) })
  });
  for (data of [{}, null, { message_id: '0' }, { message_id: 'pending' }, { message_id: [3] }]) {
    await assert.rejects(h.onebotSend('private', 123, 'sample'), error => error.code === 'OUTBOX_TIMEOUT');
  }
  data = { message_id: -123 };
  assert.equal((await h.onebotSend('private', 123, 'sample')).message_id, -123);
});

test('image acknowledgement is required and restart stays fenced during a media call', async t => {
  let imageFile, release, start;
  const pending = new Promise(resolve => { release = resolve; });
  const begun = new Promise(resolve => { start = resolve; });
  const entry = { id: 'fixture', file: 'fixture.png' };
  const { h, key, requestRoute } = await fixture(t, {
    findImage: () => entry, imageFilePath: () => imageFile,
    fetch: async () => {
      start();
      await pending;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
    }
  }, { guarded: true });
  imageFile = path.join(h.temp, entry.file);
  fs.writeFileSync(imageFile, Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'));
  const result = h.sendFixtureImage(key, 'fixture');
  await Promise.race([begun, result]);
  const allowed = h.prepareGuardedRestart();
  const reset = await requestRoute('/api/session/reset', { key }, null);
  release();
  await assert.rejects(result, error => error.code === 'OUTBOX_TIMEOUT');
  assert.equal(allowed, false);
  assert.equal(reset.status, 409);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('legacy direct delivery uncertainty survives a JSON reload and remains visible but not due', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-hold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reminders.json');
  const item = { id: 'one', key: 'private:123', text: 'sample', dueAt: Date.now() - 100, status: 'pending', unconfirmedAt: Date.now() };
  fs.writeFileSync(file, JSON.stringify({ reminders: [item] }));
  const reopened = reminders.loadReminderStore(file);
  assert.equal(reminders.listReminders(reopened, item.key)[0].unconfirmedAt, item.unconfirmedAt);
  assert.deepEqual(reminders.dueReminders(reopened), []);
  fs.writeFileSync(file, JSON.stringify({ reminders: [{ ...item, unconfirmedAt: 'broken' }] }));
  assert.throws(() => reminders.loadReminderStore(file));
});

import * as sleepModule from '../runtime/persona/cognition/sleep-consolidation.js';

test('sleep bridge: review is owner-scoped, switch-controlled and drops deleted evidence', async t => {
  const { h, requestRoute } = await fixture(t, sleepModule);
  h.setSnowlumaConnected(true);
  const conf = h.cfg.simulation.cognition;
  const queue = h.getJobQueue();
  const db = queue.db;
  const marker = 'fixture observation only';
  const owner = 'private:123';
  const group = 'group:456';
  const render = key => h.renderWakePrompt(key, 'message').text;
  assert.equal(await h.runSleepConsolidation('nightly'), null);
  assert.equal(sleepModule.sleepSchemaExists(db), false);
  conf.sleepConsolidation = { enabled: true, maxLlmCalls: 0 };
  h.syncSleep();
  assert.equal(queue.findByDedupe('cognition.sleep').state, 'pending');
  await h.runSleepConsolidation('nightly');
  const at = Date.now() - 200 * 86400000;
  db.run("INSERT INTO cognition_experiences(id, occurred_at, topic, summary, strength, created_at, dedupe_key) VALUES ('fixture', ?, 'test', ?, 0.01, ?, 'fixture')", at, marker, at);
  h.setMode('chat');
  assert.equal(await h.runSleepConsolidation('nightly'), null);
  h.setMode('simulation');
  const result = await h.runSleepConsolidation('nightly');
  assert.equal(result?.processed, 1);
  assert.equal(result?.llmCalls, 0);
  assert.equal(result?.proposals, 1);
  assert.ok(!render(owner).includes(marker));
  conf.contextTiers = { enabled: true };
  assert.ok(!render(group).includes(marker));
  assert.ok(render(owner).includes(marker));
  assert.ok(!render('private:321').includes(marker));
  conf.sleepConsolidation.enabled = false;
  assert.ok(!render(owner).includes(marker));
  conf.sleepConsolidation.enabled = true;
  const proposal = db.get('SELECT id FROM cognition_deletion_proposals');
  const call = agent => requestRoute('/api/cognition/proposals/decide', { id: proposal.id, decision: 'approve' }, agent);
  assert.equal((await call(true)).status, 403);
  conf.sleepConsolidation.enabled = false;
  const off = await requestRoute('/api/cognition/proposals', {}, null);
  assert.equal(off.result.enabled, false);
  assert.deepEqual(off.result.pending, []);
  assert.equal((await call(null)).result.ok, false);
  conf.sleepConsolidation.enabled = true;
  for (const malformed of [{ id: [proposal.id], decision: 'approve' }, { id: proposal.id, decision: ['approve'] }]) {
    const res = await requestRoute('/api/cognition/proposals/decide', malformed, null);
    assert.equal(res.status, 400);
    assert.equal(res.result.ok, false);
  }
  const { result: decided } = await call(null);
  assert.equal(decided.ok, true);
  assert.equal(decided.deleted, 1);
  assert.ok(!render(owner).includes(marker));
  conf.sleepConsolidation.enabled = false;
  h.syncSleep();
  assert.equal(queue.findByDedupe('cognition.sleep').state, 'cancelled');
  assert.equal(h.calls.prompts.length, 0);
});

test('sleep bridge: live pause or disabling while generating prevents writes, restart waits for the pending run', async t => {
  const { h } = await fixture(t, sleepModule);
  const db = h.getJobQueue().db;
  const conf = h.cfg.simulation.cognition;
  conf.sleepConsolidation = { enabled: true, maxLlmCalls: 1 };
  await h.runSleepConsolidation('nightly');
  const now = Date.now();
  db.run("INSERT INTO cognition_experiences(id, occurred_at, topic, summary, strength, created_at, dedupe_key) VALUES ('busy', ?, 'test', 'entry', 0.5, ?, 'busy')", now, now);
  let finish;
  h.cfg.simulation.innerLife = { enabled: true };
  h.setInnerLife({ runTurn: () => new Promise(resolve => { finish = resolve; }) });
  const run = h.runSleepConsolidation('idle');
  assert.equal(typeof finish, 'function');
  const refusal = {};
  assert.equal(h.prepareGuardedRestart(refusal), false);
  assert.equal(refusal.reason, 'busy');
  conf.sleepConsolidation.enabled = false;
  finish('cancelled');
  assert.equal((await run).reason, 'interrupted');
  assert.equal(db.get("SELECT observed_at FROM cognition_experiences WHERE id='busy'").observed_at, null);
  assert.equal(db.get('SELECT count(*) AS n FROM cognition_observations').n, 0);
});

test('reminder panel uses console credentials for owner only, separate from session tools', async t => {
  const { h, st, requestRoute } = await fixture(t);
  const key = 'private:123';
  const root = '/api/simulation/reminder';
  const read = (chat, agent = null, credentials = true) =>
    requestRoute(root + 's?key=' + encodeURIComponent(chat), {}, agent, null, credentials);
  const input = { key, text: 'clock', dueAt: '明天 09:15', createdBy: 'console' };
  assert.equal((await read(key, null, false)).status, 401);
  assert.equal((await read('group:456')).status, 403);
  assert.equal((await read(key, false)).status, 403);
  assert.equal((await read(key, st)).status, 403);
  assert.equal((await requestRoute(root + '/add', input, false)).status, 403);
  assert.equal((await requestRoute(root + '/add', { ...input, key: 'group:456' }, null)).status, 403);
  const created = await requestRoute(root + '/add', input, null);
  assert.equal(created.status, 200, created.result.error);
  const id = created.result.reminder.id;
  const listed = await read(key);
  assert.equal(listed.status, 200);
  const row = listed.result.reminders[0];
  assert.equal(row.id, id);
  assert.equal(row.number, 1);
  assert.match(row.dueText, /09:15/);
  assert.equal(listed.result.limits.active, 1);
  assert.equal(listed.result.limits.today, 1);
  assert.equal(listed.result.quietPolicy, 'defer');
  assert.equal((await requestRoute(root + '/cancel', { key, id }, st)).status, 403);
  assert.equal((await requestRoute(root + '/cancel', { key, id }, null)).status, 200);
  assert.equal((await read(key)).result.reminders.length, 0);
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const dueAt = date + ' 09:15';
  const second = await requestRoute(root + '/add', { ...input, dueAt }, null);
  assert.equal(second.status, 200);
  assert.equal(second.result.reminder.dueAt, Date.parse(date + 'T09:15:00+08:00'));
  const owner = h.getSimulationState(key);
  assert.equal((await requestRoute(root + '/add', { ...input, dueAt }, owner)).status, 400);
});

test('reminder submission is idempotent at quota, and active and daily limits match the panel', async t => {
  const { h, requestRoute } = await fixture(t);
  const key = 'private:123';
  const owner = h.getSimulationState(key);
  const root = '/api/simulation/reminder';
  const cfg = h.cfg.simulation.reminders;
  cfg.maxActive = 1;
  cfg.maxPerDayPerKey = 2;
  const dueAt = Date.now() + 900000;
  const create = text => requestRoute(root + '/add', { key, text, dueAt }, owner);
  const first = await create('one');
  assert.equal(first.status, 200);
  const duplicate = await create('one');
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.result.duplicate, true);
  assert.equal(duplicate.result.reminder.id, first.result.reminder.id);
  assert.equal((await create('two')).status, 429);
  assert.equal((await requestRoute(root + '/cancel', { key, id: first.result.reminder.id }, owner)).status, 200);
  const second = await create('two');
  assert.equal(second.status, 200);
  assert.equal((await create('two')).result.duplicate, true);
  assert.equal((await requestRoute(root + '/cancel', { key, id: second.result.reminder.id }, owner)).status, 200);
  assert.equal((await create('three')).status, 429);
  const listed = await requestRoute(root + 's?key=' + encodeURIComponent(key), {}, owner);
  assert.equal(listed.result.limits.today, 2);
  assert.equal(listed.result.limits.active, 0);
});

test('reminder input accepts a millisecond string, rejects nonexistent calendar dates and missing zones', () => {
  const now = Date.UTC(2026, 1, 27), key = 'private:123';
  const make = dueAt => reminders.addReminder({ reminders: [] }, { key, dueAt, text: 'clock' }, now);
  assert.equal(make(String(now + 900000)).dueAt, now + 900000);
  assert.equal(make('2026-02-28T09:15:00+08:00').dueAt, Date.UTC(2026, 1, 28, 1, 15));
  assert.throws(() => make('2026-02-29T09:15:00+08:00'));
  assert.throws(() => make('2026-02-28T09:15:00'));
  assert.throws(() => make([String(now + 900000)]));
});

test('owner reminders always need explicit credentials and expose unresolved delivery without sending', async t => {
  const { h, requestRoute } = await fixture(t, {}, { config: { consoleAuth: { enabled: false } } });
  const key = 'private:123';
  const root = '/api/simulation/reminder';
  const create = { key, text: 'sample', dueAt: Date.now() + 600000 };
  const read = root + 's?key=' + encodeURIComponent(key);
  assert.equal((await requestRoute(root + '/add', create, null, null, false)).status, 401);
  assert.equal((await requestRoute(read, {}, null, null, false)).status, 401);
  const accepted = await requestRoute(root + '/add', create, null);
  assert.equal(accepted.status, 200);
  const id = accepted.result.reminder.id;
  const box = h.getOutbox();
  const message = box.enqueue({ key, kind: 'reminder', payload: { reminderId: id }, dedupeKey: 'reminder:' + id });
  box.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", message.id);
  const list = await requestRoute(read, {}, null);
  assert.equal(list.result.reminders[0].deliveryStatus, 'uncertain');
  assert.match(list.result.reminders[0].deliveryLabel, /待核对/);
  const cancel = await requestRoute(root + '/cancel', { key, id }, null);
  assert.equal(cancel.status, 409);
  assert.equal(cancel.result.reminder.status, 'cancelled');
  assert.equal((await requestRoute(read, {}, null)).result.reminders.length, 0);
  assert.equal(h.calls.sent.length, 0);
});

test('startup reconciles a batch of terminal reminders in one write and leaves uncertain rows for review', async t => {
  const key = 'private:123';
  const rows = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, key, text: id, dueAt: Date.now(), status: 'pending' }));
  const writes = [];
  const { h, requestRoute } = await fixture(t, {
    saveReminderStore(file, data) { writes.push(JSON.parse(JSON.stringify(data.reminders))); }
  }, { files: { 'state/reminders.json': { reminders: rows } } });
  const box = h.getOutbox();
  for (const [id, state] of [['a','sent'], ['b','sent'], ['c','dead'], ['d','cancelled'], ['e','uncertain']]) {
    const row = box.enqueue({ key, kind: 'reminder', dedupeKey: 'reminder:' + id, payload: { reminderId: id } });
    box.db.run('UPDATE outbox SET state=? WHERE id=?', state, row.id);
  }
  h.syncReminderJobs();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].map(row => row.status), ['sent', 'sent', 'failed', 'cancelled', 'pending']);
  h.syncReminderJobs();
  assert.equal(writes.length, 1, 'no rewrite when nothing changed');
  const view = await requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null);
  assert.equal(view.result.reminders.length, 1);
  assert.equal(view.result.reminders[0].deliveryStatus, 'uncertain');
  assert.equal(h.calls.sent.length, 0);
});

test('a failed startup receipt write is recovered by the job queue without dispatching again', async t => {
  const key = 'private:123';
  const reminder = { id: 'retry', key, text: 'sample', dueAt: Date.now() - 2000, status: 'pending' };
  let fail = true, attempts = 0, saved;
  const { h } = await fixture(t, {
    saveReminderStore(file, data) {
      attempts++;
      if (fail) throw new Error('fixture blocked');
      saved = structuredClone(data.reminders);
    }
  }, { files: { 'state/reminders.json': { reminders: [reminder] } } });
  const box = h.getOutbox(), q = h.getJobQueue();
  q.register('reminder.due', h.handleReminderJob);
  const row = box.enqueue({ key, kind: 'reminder', dedupeKey: 'reminder:retry', payload: { reminderId: 'retry' } });
  box.db.run("UPDATE outbox SET state='sent' WHERE id=?", row.id);
  assert.equal(h.syncReminderJobs(), 1);
  assert.equal(attempts, 1);
  assert.equal(q.findByDedupe('reminder:retry').state, 'pending');
  fail = false;
  h.setSnowlumaConnected(true);
  assert.equal(q.list({ state: 'pending' }).filter(job => job.runAfter <= Date.now() && job.type !== 'reminder.due').length, 0);
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(q.findByDedupe('reminder:retry').state, 'done');
  assert.equal(saved[0].status, 'sent');
  assert.equal(h.calls.sent.length, 0);
});

test('the actual reminder panel shows a held delivery, no background credential request, and a partial cancellation', async t => {
  const key = 'private:123';
  const { h, requestRoute } = await fixture(t);
  const page = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const start = page.indexOf('async function refreshReminderPanel(');
  const end = page.indexOf('async function refreshLifePanel(', start);
  const click = page.indexOf("document.getElementById('lifeReminderList')?.addEventListener('click'");
  const done = page.indexOf('\n});', click);
  assert.ok(start > 0 && end > start && click > end && done > click);
  const nodes = { lifeReminderMeta: {}, lifeReminderList: { addEventListener(_, fn) { this.onCancel = fn; } } };
  const messages = [];
  let calls = 0, stored = false, refresh;
  const deps = {
    document: { getElementById: id => nodes[id] },
    window: { confirm: message => { assert.match(message, /正在投递/); return true; } },
    lifePanelState: { reminder: { ownerKey: key } },
    localStorage: { getItem: () => stored ? 'fixture' : null },
    esc: s => String(s).replaceAll('<', '&lt;'),
    api: async (url, method, body) => {
      calls++;
      stored = true;
      return (await requestRoute(url, body || {}, null)).result;
    },
    refreshLifePanel: () => refresh(),
    lifePanelMsg: (...args) => messages.push(args)
  };
  const unit = page.slice(start, end) + '\n' + page.slice(click, done + 4) + '\nreturn refreshReminderPanel;';
  refresh = new Function(...Object.keys(deps), unit)(...Object.values(deps));
  const res = await requestRoute('/api/simulation/reminder/add', { key, text: 'example', dueAt: Date.now() + 600000 }, null);
  const id = res.result.reminder.id;
  const box = h.getOutbox();
  const row = box.enqueue({ key, kind: 'reminder', dedupeKey: 'reminder:' + id });
  box.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", row.id);
  await refresh();
  assert.equal(calls, 0);
  assert.match(nodes.lifeReminderMeta.textContent, /令牌/);
  await refresh(true);
  assert.equal(calls, 1);
  assert.match(nodes.lifeReminderList.innerHTML, /投递结果待核对/);
  assert.match(nodes.lifeReminderMeta.innerHTML, /今日已建 1\//);
  await nodes.lifeReminderList.onCancel({ target: { closest: () => ({ dataset: { reminderCancel: id } }) } });
  assert.equal(messages.at(-1)[2], 'warn');
  assert.match(nodes.lifeReminderList.innerHTML, /没有待触发/);
  assert.equal(h.calls.sent.length, 0);
});

test('read and wake actions only consume unread after a durable write', async t => {
  for (const action of ['mark-read', 'wake-config']) {
    let fail = false, attempted = 0;
    const { key, st, requestRoute } = await fixture(t, {
      coreAtomicWriteJson(file, data, ...args) {
        if (fail && data?.conversations) {
          attempted++;
          throw new Error('simulated write failure');
        }
        return atomicWriteJson(file, data, ...args);
      }
    });
    st.unread = [{ seq: 1, ref: 'one' }, { seq: 2, ref: 'two' }];
    st.lastUnreadSeq = 2;
    st.lastReadThroughSeq = 0;
    st.modelSeenSeqs = new Set([1]);
    st.wakeConfig.mode = 'active';
    st.lastActionAt = 17;
    st.preSleepWaitAccumMs = 42;
    const before = JSON.stringify(st.wakeConfig);
    const submit = () => requestRoute('/api/simulation/' + action, { key, throughSeq: 1, config: { mode: 'active' } });
    fail = true;
    const rejected = await submit();
    assert.equal(attempted, 1);
    assert.equal(rejected.status, 503);
    assert.equal(rejected.result.ok, false);
    assert.equal(JSON.stringify(st.wakeConfig), before);
    assert.equal(st.lastReadThroughSeq, 0);
    assert.equal(st.lastActionAt, 17);
    assert.equal(st.preSleepWaitAccumMs, 42);
    assert.deepEqual([...st.modelSeenSeqs], [1]);
    assert.equal(st.unread.length, 2);
    fail = false;
    const confirmed = await submit();
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.result.markedCount, 1);
    assert.equal(st.lastReadThroughSeq, 1);
    assert.equal(st.unread.length, 1);
    assert.equal(st.unread[0].seq, 2);
  }
});

test('quote lookup cannot widen a delayed acknowledgement or permit an old session to send', async t => {
  for (const legacy of [false, true]) {
    for (const rotate of [false, true]) {
      const { h, st, key, requestRoute } = await fixture(t);
      h.state.sessions[key] = 'original';
      const before = { seq: 1, messageId: '101', text: 'original' };
      st.recentMessages = [before];
      st.unread = [before];
      st.lastUnreadSeq = 1;
      st.modelSeenSeqs = new Set([1]);
      let lookedUp = 0;
      h.bot.getMessage = async () => {
        lookedUp++;
        if (rotate) h.state.sessions[key] = 'newer';
        st.unread.push({ seq: 2, messageId: '102', text: 'later' });
        st.lastUnreadSeq = 2;
        st.modelSeenSeqs.add(2);
        return null;
      };
      const result = await requestRoute(legacy ? '/api/send/group' : '/api/simulation/send-message',
        { ...(legacy ? { groupId: '456', message: 'reply', token: st.agentToken } : { key, messages: ['reply'] }), replyToMessageId: '1' },
        true, 'quoteTest');
      assert.equal(lookedUp, 1);
      assert.equal(result.status, 409);
      const queued = h.getOutbox().findByDedupe('reply:' + key + ':quoteTest#0');
      if (rotate) {
        assert.equal(queued, null);
        assert.equal(st.sendTimes.length, 0);
        assert.equal(result.result.queued, 0);
      } else {
        assert.equal(queued.payload.ack.through, 1);
        assert.equal(queued.payload.ack.ref, '101');
        h.setSnowlumaConnected(true);
        await h.getOutbox().drain();
        assert.equal(st.unread.length, 1);
        assert.equal(st.unread[0].seq, 2);
      }
    }
  }
});

test('at the rate limit a repeated delivery id reads only existing receipts, never reserves or transmits', async t => {
  for (const variant of ['send-burst', 'send-message', 'group']) {
    const { h, st, key, requestRoute } = await fixture(t);
    h.cfg.simulation.send = { ...h.cfg.simulation.send, maxSendPerMinute: 1, maxSendPerHour: 1 };
    const legacy = variant === 'group';
    const send = (id, value = 'reply') => requestRoute(legacy ? '/api/send/group' : '/api/simulation/' + variant,
      legacy ? { groupId: '456', message: value, token: st.agentToken } : { key, messages: [value] }, true, id);
    assert.equal((await send('atLimit1')).status, 409);
    assert.equal(st.sendTimes.length, 1);
    const queued = await send('atLimit1');
    assert.equal(queued.status, 409);
    assert.equal(queued.result.queued, 1);
    assert.equal(queued.result.sent, 0);
    assert.equal((await send('atLimit2')).status, 429);
    assert.equal(st.sendTimes.length, 1);
    h.setSnowlumaConnected(true);
    await h.getOutbox().drain();
    const sent = h.calls.http.length;
    assert.equal(h.getOutbox().stats().byState.sent, 1);
    const ok = await send('atLimit1');
    assert.equal(ok.status, 200);
    assert.equal(ok.result.duplicate, true);
    assert.equal(ok.result.sent, 1);
    assert.equal((await send('atLimit1', 'changed')).result.ok, false);
    assert.equal((await send('atLimit3')).status, 429);
    h.state.sessions[key] = 'rotated';
    assert.equal((await send('atLimit1')).result.ok, false);
    assert.equal(h.calls.http.length, sent);
    assert.equal(h.getOutbox().list({}).length, 1);
    assert.equal(st.sendTimes.length, 1);
  }
});

test('inbox failed conversation write preserves the previous unread buffer and retries only storage', async t => {
  let fail = false, attempts = 0;
  const { h, st, key } = await fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (fail && data?.conversations) {
        attempts++;
        throw Error('temporary conversation write failure');
      }
      return atomicWriteJson(file, data, ...args);
    }
  });
  h.simulation.paused = true;
  h.cfg.simulation.context = { ...h.cfg.simulation.context, recentLimit: 1, unreadLimit: 1 };
  const initial = { seq: 7, messageId: '70', userId: '22', text: 'old', isSelf: false };
  st.unread = [initial];
  st.recentMessages = [initial];
  st.lastUnreadSeq = 7;
  st.lastIncomingAt = 42;
  st.preSleepWaitAccumMs = 43;
  const event = {
    self_id: 999, group_id: 456, user_id: 22, message_id: 80,
    message: [{ type: 'text', data: { text: 'hello' } }], sender: { nickname: 'sender' }
  };
  const inbox = h.getInbox();
  fail = true;
  await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  assert.equal(attempts, 1);
  assert.equal(inbox.stats().unprocessed, 1);
  assert.equal(st.lastUnreadSeq, 7);
  assert.equal(st.lastIncomingAt, 42);
  assert.equal(st.preSleepWaitAccumMs, 43);
  assert.strictEqual(st.unread[0], initial);
  assert.strictEqual(st.recentMessages[0], initial);
  fail = false;
  h.pending.set(key, { kind: 'question', questions: [] });
  await h.replayInbox();
  assert.equal(h.pending.has(key), true);
  assert.equal(st.lastUnreadSeq, 8);
  assert.equal(st.unread.length, 1);
  assert.equal(st.recentMessages.length, 1);
  assert.equal(st.unread[0].messageId, '80');
  assert.equal(inbox.stats().unprocessed, 0);
  assert.equal(inbox.stats().uncertain, 0);
  await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  assert.equal(st.lastUnreadSeq, 8);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.calls.prompts.length, 0);
});

test('inbox diagnostics flag held and expired events without displaying their contents', async t => {
  const { h, requestRoute } = await fixture(t);
  const inbox = h.getInbox();
  const event = { message_id: 1, raw_message: 'fixture-private-event' };
  const original = h.recordInbound('group', 456, event);
  assert.equal(inbox.beginDispatch(original.id), true);
  inbox.record({ key: 'group:456', kind: 'group', payload: { message_id: 2 },
    dedupeKey: 'group:456:msg:2', createdAt: Date.now() - 86400000 });
  await h.replayInbox();
  const write = inbox.record.bind(inbox);
  inbox.record = () => { throw Error('temporary database failure'); };
  h.recordInbound('group', 456, { message_id: 3, raw_message: 'fixture-private-event' });
  inbox.record = write;
  const refusal = {};
  assert.equal(h.prepareGuardedRestart(refusal), false);
  assert.equal(refusal.reason, 'busy');
  const response = await requestRoute('/api/reliability', {}, null);
  assert.equal(response.status, 200);
  const report = response.result;
  assert.equal(report.inbox.buffered, 1);
  assert.equal(report.inbox.expired, 1);
  assert.equal(report.inbox.uncertain, 1);
  assert.equal(JSON.stringify(report).includes(event.raw_message), false);
  const html = fs.readFileSync(new URL('../web/deck.html', import.meta.url), 'utf8');
  const fn = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  assert.ok(fn);
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  const render = Function('document', 'api', 'esc', fn + '\nreturn refreshReliability')(
    document, async url => url === '/api/reliability' ? report : { entries: [] }, String);
  await render();
  assert.equal(nodes.relMeta.className, 'meta err');
  assert.match(nodes.relMetrics.innerHTML, /待落盘 1.*待核对 1.*过期 1/);
  const doctor = fs.readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8');
  const summary = doctor.match(/add\('inbox',[\s\S]*?\);/)?.[0];
  assert.ok(summary);
  const diagnose = Function('inbox', 'add', summary);
  let level;
  diagnose(report.inbox, (_name, status) => { level = status; });
  assert.equal(level, 'warn');
  Object.assign(report.inbox, { uncertain: 0, expired: 0, buffered: 0, rejected: 1 });
  report.prompts = { queued: 0, uncertain: 0, rejected: 2 };
  await render();
  assert.equal(nodes.relMeta.className, 'meta err');
  assert.match(nodes.relMeta.textContent, /本次运行 DSH 拒收且不重试 2 条/);
  assert.match(nodes.relMetrics.innerHTML, /入站拒收 1/);
  diagnose(report.inbox, (_name, status) => { level = status; });
  assert.equal(level, 'warn');
  diagnose({ unprocessed: 0, expired: 0, uncertain: 0 }, (_name, status) => { level = status; });
  assert.equal(level, 'ok');
});

function plainGroupMessage(id) {
  return { self_id: 999, group_id: 456, user_id: 22, message_id: id, raw_message: 'text' + id,
    message: [{ type: 'text', data: { text: 'text' + id } }], sender: { nickname: 'sender' } };
}

function syntheticImage(id, extra = {}) {
  const event = { ...plainGroupMessage(id), user_id: 30001, ...extra };
  event.message.push({ type: 'image', data: { file: 'fixture-media-' + id } });
  return event;
}

async function storedImages(f, ref) {
  const current = f.h.getSimulationState(f.key);
  // Ingestion was paused to avoid scheduling. Query via the real read policy
  // of a fresh active fixture, without starting a server or any wake timers.
  const prior = f.h.simulation.paused;
  let lookup;
  try {
    f.h.simulation.paused = false;
    lookup = await f.requestRoute('/api/images/message?key=' + f.key + '&messageId=' + encodeURIComponent(ref), {}, current, null, true, 'GET');
  } finally { f.h.simulation.paused = prior; }
  assert.equal(lookup.status, 200);
  return lookup.result.media.map(m => m.file);
}

async function takeIncoming(f, event) {
  const record = f.h.recordInbound('group', 456, event);
  await f.h.processInbound('group', 456, event, record);
  return record;
}

test('reference integrity: a gateway sequence and a different QQ id with the same digits both survive', async t => {
  for (const reverse of [false, true]) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    const events = [syntheticImage(575, { message_id: 0, message_seq: 775 }), syntheticImage(775)];
    if (reverse) events.reverse();
    const records = [];
    for (const event of [...events, ...events]) records.push(await takeIncoming(f, event));
    assert.equal(f.h.getInbox().stats().total, 2);
    assert.equal(f.st.unread.length, 2);
    assert.deepEqual(records.slice(0, 2).map(r => r.id), records.slice(2).map(r => r.id));
    assert.deepEqual(await storedImages(f, '775'), ['fixture-media-775']);
  }
});

test('reference integrity: reconnect aliases the same gateway sequence when the QQ id is added or omitted', async t => {
  for (const reverse of [false, true]) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    const full = syntheticImage(576, { message_seq: ' 778 ' });
    const events = [full, { ...full, message_id: 0 }];
    if (reverse) events.reverse();
    for (const e of [...events, { ...full, message_seq: null }]) await takeIncoming(f, e);
    assert.equal(f.st.unread.length, 1);
    assert.equal(f.h.getInbox().stats().total, 1);
    await takeIncoming(f, syntheticImage(579, { message_seq: 778 }));
    assert.equal(f.st.unread.length, 2, 'different explicit ids still win');
  }
});

test('reference integrity: a legacy sequence receipt cannot consume a new QQ id on upgrade', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const inbox = f.h.getInbox();
  const old = syntheticImage(577, { message_id: 0, message_seq: 779 });
  const prior = inbox.record({ key: f.key, kind: 'group', messageId: '', seq: 779, payload: old, dedupeKey: f.key + ':msg:779' });
  inbox.markProcessed(prior.id);
  const current = await takeIncoming(f, syntheticImage(779));
  assert.notEqual(current.id, prior.id);
  assert.equal((await takeIncoming(f, old)).id, prior.id);
  assert.equal((await takeIncoming(f, syntheticImage(779))).id, current.id);
  assert.deepEqual(Array.from(f.st.unread, m => m.messageId), ['779']);
});

test('reference integrity: a long string sequence never overflows SQLite or merges adjacent inputs', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  for (const seq of ['9007199254740992', '9007199254740993']) {
    const event = syntheticImage(578, { message_id: null, message_seq: seq });
    const rec = await takeIncoming(f, event);
    assert.equal(f.h.getInbox().get(rec.id).payload.message_seq, seq);
    assert.equal((await takeIncoming(f, event)).id, rec.id);
  }
  assert.equal(f.h.getInbox().stats().unprocessed, 0);
  assert.equal(f.st.unread.length, 2);
});

function gatewayReply(extra = {}) {
  return { message_id: 920, user_id: 999, sender: { user_id: 999 },
    message: [{ type: 'text', data: { text: 'fixture-quoted-text' } }], ...extra };
}

async function privateQuoteFixture(t, extra) {
  const { h } = await fixture(t);
  h.simulation.paused = true;
  h.bot.getMessage = async () => gatewayReply(extra);
  const event = { self_id: 999, user_id: 123, message_id: 921, sender: { user_id: 123 },
    message: [{ type: 'reply', data: { id: 920 } }, { type: 'text', data: { text: 'fixture-response' } }] };
  await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
  const item = h.getSimulationState('private:123').unread.at(-1);
  assert.ok(item);
  assert.match(item.text, /fixture-response/);
  return item;
}

test('reference integrity: private replies only include self-authored content with a verified destination', async t => {
  for (const extra of [{ target_id: 456 }, {}, { target_id: 123, message_id: 922 },
    { target_id: 123, message_type: 'group' }, { target_id: 123, sender: { user_id: 456 } }]) {
    const item = await privateQuoteFixture(t, extra);
    assert.doesNotMatch(item.text, /fixture-quoted-text/);
    assert.equal(item.quoteTargetIsSelf, false);
  }
});

test('reference integrity: a confirmed private recipient and the private peer remain readable', async t => {
  for (const extra of [{ target_id: '123' }, { targetId: 123 }, { user_id: '123', sender: { user_id: 123 }, target_id: 999 }]) {
    const item = await privateQuoteFixture(t, extra);
    assert.match(item.text, /fixture-quoted-text/);
    assert.equal(item.quoteTargetIsSelf, !extra.user_id);
  }
});

function lookupDetail(f, id, agent = f.st) {
  return f.requestRoute('/api/simulation/message-detail?key=' + f.key + '&messageId=' + id, {}, agent, null, true, 'GET');
}

test('reference integrity: details do not mix a real id with the same local sequence or unrelated forward fields', async t => {
  const f = await fixture(t);
  f.st.recentMessages = [{ seq: 1, messageId: '582', text: 'wrong text', forwardIds: ['wrong-forward'], hasForward: true }];
  f.st.unread = [{ seq: 2, messageId: '1', text: 'right text', forwardIds: ['right-forward'], hasForward: true }];
  f.h.bot.getMessage = async () => null;
  const detail = await lookupDetail(f, '1');
  assert.equal(detail.status, 200);
  assert.equal(detail.result.info.text, 'right text');
  assert.deepEqual(detail.result.info.forwardIds, ['right-forward']);
});

test('reference integrity: QQ id wins over local sequence across image lookup, reply, and receipt reuse', async t => {
  for (const legacy of [false, true]) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    await takeIncoming(f, syntheticImage(580));
    await takeIncoming(f, syntheticImage(1));
    f.h.simulation.paused = false;
    assert.deepEqual(await storedImages(f, '1'), ['fixture-media-1']);
    f.h.bot.getMessage = async () => null;
    const send = () => f.requestRoute(legacy ? '/api/send/group' : '/api/simulation/send-message',
      { ...(legacy ? { groupId: '456', message: 'reply', token: f.st.agentToken } : { key: f.key, messages: ['reply'] }),
        replyToMessageId: '1' }, true, 'actual-id');
    const first = await send();
    assert.equal(first.status, 409);
    const part = f.h.getOutbox().findByDedupe('reply:' + f.key + ':actual-id#0');
    assert.equal(part.payload.replyToMessageId, '1');
    assert.equal((await send()).result.duplicate, true);
    assert.equal(f.h.getOutbox().list().length, 1);
  }
});

test('reference integrity: local and gateway sequences without QQ id never become a live quote', async t => {
  for (const ref of ['1', '971']) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    await takeIncoming(f, syntheticImage(581, { message_id: null, message_seq: 971 }));
    f.h.simulation.paused = false;
    let calls = 0;
    f.h.bot.getMessage = async id => { calls++; return gatewayReply({ group_id: 456, message_id: id }); };
    const detail = await lookupDetail(f, ref);
    assert.equal(detail.status, 200);
    assert.equal(detail.result.info?.messageId, null);
    assert.match(detail.result.info.text, /text581/);
    const result = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['reply'], replyToMessageId: ref }, true, 'no-qq-id');
    assert.equal(result.status, 400);
    assert.equal(f.h.getOutbox().list().length, 0);
    assert.equal(f.st.sendTimes.length, 0);
    assert.equal(calls, 0);
  }
});

test('reference integrity: a detail response cannot outlive its session or tool access', async t => {
  for (const change of ['reset', 'pause', 'disable', 'allow', 'mode']) {
    const f = await fixture(t);
    let calls = 0;
    f.h.bot.getMessage = async () => {
      calls++;
      if (change === 'reset') await f.requestRoute('/api/session/reset', { key: f.key }, null);
      if (change === 'pause') f.h.simulation.paused = true;
      if (change === 'disable') f.h.cfg.simulation.tools.getMessageDetail = false;
      if (change === 'allow') f.h.cfg.allow.groups = ['457'];
      if (change === 'mode') f.h.setMode('chat');
      return gatewayReply({ group_id: 456 });
    };
    const result = await lookupDetail(f, '920');
    assert.equal(calls, 1);
    assert.equal(result.status, 403, change);
    assert.doesNotMatch(JSON.stringify(result.result), /fixture-quoted-text/);
  }
});

test('reference integrity: reset during a detail read does not populate the replacement chat cache', async t => {
  const f = await fixture(t);
  let calls = 0;
  f.h.bot.getMessage = async () => {
    if (++calls > 1) return null;
    await f.requestRoute('/api/session/reset', { key: f.key }, null);
    return gatewayReply({ group_id: 456 });
  };
  await lookupDetail(f, 920);
  const fresh = f.h.getSimulationState(f.key);
  const next = await lookupDetail(f, 920, fresh);
  assert.equal(next.status, 200);
  assert.equal(next.result.info, null);
  assert.equal(calls, 2);
});

test('reference integrity: a legacy oversized SQLite integer does not poison a page or its successors', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const inbox = f.h.getInbox();
  const old = syntheticImage(954, { message_id: null, message_seq: '9007199254740993' });
  inbox.db.run("INSERT INTO events(direction,key,kind,message_id,seq,payload_json,dedupe_key,created_at) " +
    "VALUES ('in',?,'group','',9007199254740992,?,?,?)", f.key, JSON.stringify(old), f.key + ':msg:9007199254740993', Date.now());
  for (let i = 0; i < 21; i++) f.h.recordInbound('group', 456, plainGroupMessage(1000 + i));
  await f.h.replayInbox();
  assert.equal(inbox.stats().unprocessed, 0);
  assert.equal(inbox.recent().at(-1).seq, old.message_seq);
  assert.equal(f.st.unread.length, 22);
  await takeIncoming(f, old);
  assert.equal(f.st.unread.length, 22);
});

test('reference integrity: weak sequence replay is scoped to the sender after an interrupted commit', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const first = syntheticImage(591, { message_id: 0, message_seq: 66 });
  const next = syntheticImage(592, { message_id: 0, message_seq: 66, user_id: 30002 });
  await takeIncoming(f, first);
  f.h.recordInbound('group', 456, next);
  await f.h.replayInbox();
  assert.equal(f.h.getInbox().stats().total, 2);
  assert.equal(f.st.unread.length, 2);
  assert.equal(f.st.unread.at(-1).userId, '30002');
});

test('reference integrity: a failed upgrade of a weak receipt rolls back and replays the original payload only', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const inbox = f.h.getInbox();
  const original = plainGroupMessage(595);
  original.message_id = 0;
  original.message_seq = 871;
  const first = f.h.recordInbound('group', 456, original);
  const run = inbox.db.run.bind(inbox.db);
  let failures = 0;
  inbox.db.run = (sql, ...args) => {
    const result = run(sql, ...args);
    if (sql.startsWith('UPDATE events SET dedupe_key')) { failures++; throw Error('fixture interrupt'); }
    return result;
  };
  const enriched = { ...plainGroupMessage(596), message_seq: 871 };
  const blocked = await takeIncoming(f, enriched);
  inbox.db.run = run;
  assert.equal(failures, 1);
  assert.equal(blocked.waiting, true);
  assert.equal(inbox.get(first.id).messageId, '');
  assert.equal(f.st.unread.length, 0);
  await f.h.replayInbox();
  assert.equal((await takeIncoming(f, enriched)).id, first.id);
  assert.equal(inbox.stats().total, 1);
  assert.equal(f.st.unread.length, 1);
  assert.equal(f.st.unread[0].text, 'text595');
});

test('reference integrity: true QQ quotes never use an unrelated local sequence for attribution', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  f.h.bot.getMessage = async () => null;
  await takeIncoming(f, plainGroupMessage(590));
  const incoming = plainGroupMessage(593);
  incoming.message.unshift({ type: 'reply', data: { id: '1' } });
  await takeIncoming(f, incoming);
  assert.equal(f.st.unread.at(-1).quoted?.messageId, '1');
  assert.doesNotMatch(JSON.stringify(f.st.unread.at(-1)), /text590/);
});

test('reference integrity: details refuse an inconsistent QQ response but preserve valid group reads', async t => {
  const f = await fixture(t);
  f.h.bot.getMessage = async id => gatewayReply({ message_id: id, group_id: 456,
    ...({ 925: { message_id: 924 }, 926: { group_id: 457 }, 927: { message_type: 'private' } }[id] || {}) });
  for (const id of [925, 926, 927]) assert.equal((await lookupDetail(f, id)).result.info, null);
  const detail = await lookupDetail(f, -922);
  assert.equal(detail.result.info.text, 'fixture-quoted-text');
});

function referenceMediaFixture(t, options = {}) {
  let imageFile;
  const buffer = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
  const entry = { id: 'fixture', file: 'fixture.png', name: 'fixture' };
  return fixture(t, {
    findImage: () => entry, imageFilePath: () => imageFile,
    safeFetchBuffer: async () => ({ statusCode: 200, buffer }),
    ...options
  }).then(f => {
    f.h.bot.request = async () => ({ status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-meme', url: 'https://fixture.invalid/picture.png' }] });
    f.h.setSnowlumaConnected(true);
    imageFile = path.join(f.h.temp, entry.file);
    fs.writeFileSync(imageFile, buffer);
    return f;
  });
}

test('reference integrity: a reset during quote lookup cancels both image and sticker sends before reserving slots', async t => {
  for (const tool of ['image', 'sticker']) {
    const f = await referenceMediaFixture(t);
    f.st.recentMessages = [{ seq: 818, messageId: '909', text: 'before reset' }];
    let reset;
    f.h.bot.getMessage = async () => {
      reset = await f.requestRoute('/api/session/reset', { key: f.key }, null);
      return null;
    };
    const reply = await f.requestRoute('/api/simulation/send-' + tool, { key: f.key, replyToMessageId: '818',
      ...(tool === 'image' ? { image: 'fixture' } : { stickerId: 'fixture-meme' }) });
    assert.equal(reset.status, 200);
    assert.equal(f.h.calls.http.length, 0, tool);
    assert.equal(reply.status, 403);
    const current = f.h.getSimulationState(f.key);
    assert.equal(current.sendTimes.length, 0);
    assert.equal(current.recentMessages.length, 0);
  }
});

test('reference integrity: revoked text permissions stop both quote endpoints before creating a delivery', async t => {
  for (const legacy of [false, true]) {
    const f = await fixture(t);
    f.st.recentMessages = [{ seq: 818, messageId: '909', text: 'before change' }];
    f.h.bot.getMessage = async () => {
      f.h.cfg.simulation.tools[legacy ? 'sendGroup' : 'sendMessage'] = false;
      return null;
    };
    const result = await f.requestRoute(legacy ? '/api/send/group' : '/api/simulation/send-message',
      { ...(legacy ? { groupId: '456', token: f.st.agentToken, message: 'reply' } : { key: f.key, messages: ['reply'] }),
        replyToMessageId: '818' }, true, 'scope-change');
    assert.ok([403, 409].includes(result.status));
    assert.equal(f.h.getOutbox().list().length, 0);
    assert.equal(f.st.sendTimes.length, 0);
    assert.equal(Object.keys(f.st.foregroundHistory ?? {}).length, 0);
    assert.equal(f.h.calls.http.length, 0);
  }
});

test('reference integrity: a sticker disabled during download releases its own claim and never reaches QQ', async t => {
  let f;
  f = await referenceMediaFixture(t, { safeFetchBuffer: async () => {
    f.h.cfg.simulation.tools.sendSticker = false;
    return { statusCode: 200, buffer: Buffer.from('fixture') };
  } });
  const result = await f.requestRoute('/api/simulation/send-sticker', { key: f.key, stickerId: 'fixture-meme' });
  assert.equal(f.h.calls.http.length, 0);
  assert.equal(result.status, 403);
  assert.equal(f.st.sendTimes.length, 0);
  assert.ok(!f.st.lastMemeStickerAt);
});

test('reference integrity: only a confirmed or uncertain image consumes a slot', async t => {
  for (const mode of ['rejected', 'missing', 'uncertain', 'sent']) {
    let calls = 0;
    const f = await referenceMediaFixture(t, {
      fetch: async () => {
        calls++;
        const body = mode === 'sent' ? { status: 'ok', retcode: 0, data: { message_id: 110 } }
          : { status: 'failed', retcode: 1200, data: mode === 'uncertain' ? { message_id: 110 } : null };
        return { ok: true, status: 200, json: async () => body };
      },
      ...(mode === 'missing' ? { findImage: () => null } : {})
    });
    const r = await f.requestRoute('/api/simulation/send-image', { key: f.key, image: 'fixture' });
    assert.equal(calls, mode === 'missing' ? 0 : 1, mode);
    assert.equal(r.status, { rejected: 422, missing: 400, uncertain: 409, sent: 200 }[mode], mode);
    assert.equal(f.st.sendTimes.length, Number(['sent', 'uncertain'].includes(mode)), mode);
    assert.equal(f.st.recentMessages.length, Number(mode === 'sent'));
  }
});

test('reference integrity: ASR never substitutes a sequence or reuses another chat’s transcript', async t => {
  const calls = [];
  const f = await fixture(t, {
    createSnowLumaAsr: options => createSnowLumaAsr({ ...options, fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body).message_id);
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'transcript-' + calls.length } }) };
    } })
  }, { config: { simulation: { speech: { asr: { enabled: true } } } } });
  f.h.simulation.paused = true;
  const voice = { type: 'record', data: { file: 'fixture.amr' } };
  const group = { ...plainGroupMessage(982), message: [voice] };
  const weak = { ...group, message_id: 0, message_seq: 981 };
  await takeIncoming(f, weak);
  assert.deepEqual(calls, []);
  assert.doesNotMatch(f.st.unread.at(-1).text, /transcript-/);
  await takeIncoming(f, group);
  assert.match(f.st.unread.at(-1).text, /transcript-1/);
  const event = { user_id: 123, self_id: 999, message_id: 982, message: [voice] };
  await f.h.processInbound('private', 123, event, f.h.recordInbound('private', 123, event));
  assert.deepEqual(calls, ['982', '982']);
  assert.match(f.h.getSimulationState('private:123').unread.at(-1).text, /transcript-2/);
});

test('reference integrity: a duplicate arriving without an id cannot execute the same owner action twice', async t => {
  for (const weakFirst of [true, false]) {
    const { h } = await fixture(t);
    h.simulation.paused = true;
    const event = { user_id: 123, self_id: 999, message_id: 998, message_seq: 922,
      message: [{ type: 'text', data: { text: '/status' } }] };
    const weak = { ...event, message_id: 0 };
    const events = weakFirst ? [weak, event] : [event, weak];
    const pending = events.map(e => h.processInbound('private', 123, e, h.recordInbound('private', 123, e)));
    await Promise.all(pending);
    await h.replayInbox();
    assert.equal(h.getInbox().stats().total, 1);
    assert.equal(h.getInbox().stats().unprocessed, 0);
    assert.equal(h.getOutbox().list().length + h.calls.sent.length, 1);
  }
});

test('reference integrity: if a tool is disabled after the first text part, the rest is cancelled', async t => {
  let f, sent = 0;
  f = await fixture(t, { fetch: async () => {
    sent++;
    f.h.cfg.simulation.tools.sendMessage = false;
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: sent } }) };
  } });
  f.h.setSnowlumaConnected(true);
  const { result } = await f.requestRoute('/api/simulation/send-message',
    { key: f.key, messages: ['first', 'second'], gapMode: 'fixed', gapMs: 100 }, true, 'revoked-auth');
  assert.equal(result.sent, 1);
  assert.equal(sent, 1);
  assert.equal(result.failed, 1);
  assert.equal(f.st.sendTimes.length, 1);
  assert.deepEqual(f.h.getOutbox().list().map(row => row.state).sort(), ['cancelled', 'sent']);
  await f.h.getOutbox().drain();
  assert.equal(sent, 1);
});

test('reference integrity: conflicting gateway ownership forbids fallback to a cached local quote', async t => {
  const f = await fixture(t);
  f.st.recentMessages = [{ seq: 818, messageId: '920', text: 'fixture local' }];
  let calls = 0;
  f.h.bot.getMessage = async () => { calls++; return gatewayReply({ group_id: 457 }); };
  for (const replyToMessageId of ['818', '920']) {
    const r = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['fixture'], replyToMessageId });
    assert.equal(r.status, 400);
  }
  assert.equal(calls, 1);
  assert.equal(f.h.getOutbox().list().length, 0);
  assert.equal(f.st.sendTimes.length, 0);
});

test('reference integrity: a known id still maps to its original oversized sequence after a later duplicate', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const original = syntheticImage(587, { message_seq: '9007199254740993' });
  await takeIncoming(f, original);
  await takeIncoming(f, { ...original, message_seq: 72 });
  await takeIncoming(f, { ...original, message_id: 0 });
  assert.equal(f.st.unread.length, 1);
  assert.equal(f.h.getInbox().stats().total, 1);
});

test('incoming reference: a blocked sender leaves no durable payload, media or lookup work', async t => {
  for (const durable of [true, false]) {
    const f = await fixture(t, {}, { config: { storage: { inboxEnabled: durable } } });
    f.h.simulation.paused = true;
    assert.equal(f.h.blacklistStore.add({ qq: '30001' }).ok, true);
    let lookups = 0;
    f.h.bot.getMessage = async () => { lookups++; return null; };
    const event = syntheticImage(561);
    event.message.unshift({ type: 'reply', data: { id: '5501' } });
    await takeIncoming(f, event);
    assert.deepEqual(await storedImages(f, '561'), []);
    assert.equal(f.h.getInbox()?.stats().total || 0, 0);
    assert.equal(lookups, 0);
    assert.equal(f.st.unread.length, 0);
    assert.equal(f.h.calls.images.length, 0);
    assert.equal(f.h.calls.prompts.length, 0);
  }
});

test('incoming reference: interrupted quote resolution cannot publish a handle into the next chat', async t => {
  for (const change of ['reset', 'block']) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    let changed;
    f.h.bot.getMessage = async () => {
      if (!changed) changed = change === 'reset'
        ? (await f.requestRoute('/api/session/reset', { key: f.key }, null)).status === 200
        : f.h.blacklistStore.add({ qq: '30001' }).ok;
      return null;
    };
    const event = syntheticImage(562, { message_seq: 3562 });
    event.message.unshift({ type: 'reply', data: { id: '5502' } });
    await takeIncoming(f, event);
    assert.ok(changed);
    assert.deepEqual(await storedImages(f, '562'), [], change);
    assert.deepEqual(await storedImages(f, '3562'), [], change);
    assert.equal(f.h.getSimulationState(f.key).unread.length, 0);
    assert.equal(f.h.calls.images.length, 0);
  }
});

test('incoming reference: a failed unread commit cannot publish media before a successful retry', async t => {
  let fail = false;
  const f = await fixture(t, { coreAtomicWriteJson(file, data, ...args) {
    if (fail && data?.conversations) throw Error('fixture interrupted write');
    return atomicWriteJson(file, data, ...args);
  } });
  f.h.simulation.paused = true;
  fail = true;
  await takeIncoming(f, syntheticImage(563, { message_seq: 3563 }));
  assert.equal(f.st.unread.length, 0);
  assert.deepEqual(await storedImages(f, '563'), []);
  assert.deepEqual(await storedImages(f, '3563'), []);
  fail = false;
  await f.h.replayInbox();
  assert.equal(f.st.unread.length, 1);
  assert.deepEqual(await storedImages(f, '563'), ['fixture-media-563']);
  assert.deepEqual(await storedImages(f, '3563'), ['fixture-media-563']);
});

test('incoming reference: inbox, social history and media agree on a nonzero alternate id', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  for (const [id, placeholder, alt] of [[565, 0, '-765'], [566, ' ', '900719925474099312345']]) {
    const event = syntheticImage(id, { message_id: placeholder, msg_id: ' ' + alt + ' ', message_seq: id + 1000 });
    const rec = await takeIncoming(f, event);
    assert.equal(f.h.getInbox().get(rec.id).messageId, alt);
    assert.equal(f.st.unread.at(-1).messageId, alt);
    assert.deepEqual(await storedImages(f, alt), ['fixture-media-' + id]);
    await takeIncoming(f, { ...event, message_id: alt, msg_id: undefined });
  }
  assert.equal(f.st.unread.length, 2);
  assert.deepEqual(await storedImages(f, '0'), []);
  assert.equal(f.h.getInbox().stats().total, 2);
});

test('incoming reference: sequence-only inputs remain unquotable but recover a lost local receipt once', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const inbox = f.h.getInbox();
  const mark = inbox.markProcessed.bind(inbox);
  inbox.markProcessed = () => { throw Error('simulated receipt outage'); };
  const rec = await takeIncoming(f, syntheticImage(567, { message_id: '0', msg_id: '', message_seq: ' 7567 ' }));
  inbox.markProcessed = mark;
  assert.equal(inbox.get(rec.id).error, 'inbox:dispatching');
  await f.h.replayInbox();
  assert.equal(f.st.unread.length, 1);
  assert.equal(f.st.unread[0].messageId, null);
  assert.ok(f.st.unread[0].ref);
  assert.equal(inbox.get(rec.id).error, null);
  assert.equal(inbox.stats().uncertain, 0);
  assert.deepEqual(await storedImages(f, '7567'), ['fixture-media-567']);
  assert.deepEqual(await storedImages(f, '0'), []);
});

test('incoming reference: a late reset or policy change stops an image response and its remaining lookups', async t => {
  for (const change of ['reset', 'disabled', 'allow', 'mode', 'pause']) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    const event = syntheticImage(568);
    event.message.push({ type: 'image', data: { file: 'fixture-media-second' } });
    await takeIncoming(f, event);
    f.h.simulation.paused = false;
    const original = f.h.bot.getImage.bind(f.h.bot);
    let reads = 0, reset;
    f.h.bot.getImage = async args => {
      if (++reads === 1) {
        if (change === 'reset') reset = await f.requestRoute('/api/session/reset', { key: f.key }, null);
        if (change === 'disabled') f.h.cfg.simulation.tools.getImages = false;
        if (change === 'allow') f.h.cfg.allow.groups = ['457'];
        if (change === 'mode') f.h.setMode('chat');
        if (change === 'pause') f.h.simulation.paused = true;
      }
      return original(args);
    };
    const lookup = await f.requestRoute('/api/images/message?key=' + f.key + '&messageId=568', {}, f.st, null, true, 'GET');
    if (change === 'reset') assert.equal(reset?.status, 200);
    assert.equal(lookup.status, 403, change);
    assert.equal(lookup.result.media, undefined);
    assert.equal(lookup.result.images, undefined);
    assert.doesNotMatch(JSON.stringify(lookup.result), /fixture-media/);
    assert.equal(reads, 1, change);
  }
});

test('incoming reference: restoring a committed image preserves the gateway sequence alongside its local handle', async t => {
  const f = await fixture(t);
  f.h.simulation.paused = true;
  const event = syntheticImage(569, { message_id: 0, message_seq: ' 7569 ' });
  await takeIncoming(f, event);
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  assert.equal(restored.st.unread[0].messageId, null);
  assert.deepEqual(await storedImages(restored, '7569'), ['fixture-media-569']);
  assert.deepEqual(await storedImages(restored, String(restored.st.unread[0].seq)), ['fixture-media-569']);
});

test('incoming reference: a block added during a database outage prevents a buffered payload from being saved', async t => {
  for (const viaReplay of [true, false]) {
    const f = await fixture(t);
    f.h.simulation.paused = true;
    const inbox = f.h.getInbox();
    const record = inbox.record.bind(inbox);
    inbox.record = () => { throw Error('storage offline'); };
    await takeIncoming(f, syntheticImage(570));
    inbox.record = record;
    assert.equal(f.h.blacklistStore.add({ qq: '30001' }).ok, true);
    if (!viaReplay) await takeIncoming(f, plainGroupMessage(571));
    await f.h.replayInbox();
    assert.equal(inbox.stats().total, Number(!viaReplay));
    assert.equal(f.st.unread.length, Number(!viaReplay));
    assert.deepEqual(await storedImages(f, '570'), []);
    assert.equal((await f.requestRoute('/api/reliability', {}, null)).result.inbox.buffered, 0);
  }
});

test('incoming reference: owner exception and disabled blocking still admit a message', async t => {
  for (const owner of [true, false]) {
    const f = await fixture(t, {}, { config: { ownerQQ: owner ? 30001 : 123 } });
    f.h.simulation.paused = true;
    if (!owner) f.h.cfg.simulation.safety = { blacklist: { enabled: false } };
    assert.equal(f.h.blacklistStore.add({ qq: '30001' }).ok, true);
    await takeIncoming(f, syntheticImage(572));
    assert.equal(f.st.unread.length, 1);
    assert.deepEqual(await storedImages(f, '572'), ['fixture-media-572']);
  }
});

async function pictureFixture(t, files = {}) {
  let failure = false, reads = 0, onFetch = async () => {};
  const f = await fixture(t, {
    saveImageStore: (...args) => {
      if (failure) throw new Error('fixture-index-unavailable');
      return saveImageStore(...args);
    },
    safeFetchBuffer: async () => { reads++; await onFetch(); return { buffer: png, mime: 'image/png' }; }
  }, { files });
  const dir = path.join(f.h.temp, 'fixture-images');
  const index = path.join(f.h.temp, 'state/images.json');
  f.h.cfg.simulation.imageLibrary = { dir, enabled: true, allowUrlSave: true };
  f.h.cfg.simulation.tools = { ...f.h.cfg.simulation.tools, saveImage: true, deleteImage: true, getForwardMsg: true };
  const png = Buffer.concat([Buffer.from((await f.h.bot.getImage({ file: 'fixture' })).base64, 'base64'), Buffer.alloc(64)]);
  f.h.bot.getImage = async () => { reads++; await onFetch(); return { base64: png.toString('base64') }; };
  f.h.simulation.paused = true;
  await takeIncoming(f, syntheticImage(573));
  f.h.simulation.paused = false;
  const save = (source = { messageId: '573' }) => f.requestRoute('/api/simulation/save-image', { key: f.key, name: 'fixture', ...source });
  const saveUrl = () => save({ url: 'https://fixture.invalid/picture.png' });
  const del = id => f.requestRoute('/api/simulation/delete-image', { key: f.key, image: id });
  return { ...f, dir, index, png, save, saveUrl, del, reads: () => reads,
    setFailure(v) { failure = v; }, duringFetch(fn) { onFetch = fn; } };
}

test('picture store: save incoming bytes once, confirm through reload and preserve sticker bytes', async t => {
  const f = await pictureFixture(t);
  const first = await f.save();
  assert.equal(first.status, 200);
  assert.equal(first.result.created, true);
  const saved = loadImageStore(f.index);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, first.result.image.id);
  assert.deepEqual(fs.readFileSync(path.join(f.dir, saved[0].file)), f.png);
  const second = await f.save();
  assert.equal(second.result.created, false);
  f.st.unread[0].media[0].kind = 'sticker';
  f.st.recentMessages.at(-1).media[0].kind = 'sticker';
  const third = await f.save();
  assert.equal(third.status, 200);
  assert.equal(third.result.created, false);
  assert.equal(loadImageStore(f.index).length, 1);
});

test('picture store: index failure cannot acknowledge, leak an entry, edit metadata or delete a file', async t => {
  const f = await pictureFixture(t);
  f.setFailure(true);
  const failed = await f.saveUrl();
  assert.equal(failed.status, 503);
  assert.equal(failed.result.ok, false);
  assert.equal(f.h.getImageEntries().length, 0);
  assert.equal(fs.existsSync(f.index), false);
  f.setFailure(false);
  assert.equal((await f.saveUrl()).result.created, true);
  const [entry] = loadImageStore(f.index);
  f.setFailure(true);
  const edit = await f.requestRoute('/api/library/images/update', { id: entry.id, name: 'must-not-stick' }, null);
  assert.equal(edit.status, 503);
  assert.equal(f.h.getImageEntries()[0].name, 'fixture');
  f.h.cfg.ownerQQ = '30001';
  f.st.lastIncomingUserId = '30001';
  assert.equal((await f.del(entry.id)).status, 503);
  assert.equal(f.h.getImageEntries().length, 1);
  assert.equal(loadImageStore(f.index)[0].name, 'fixture');
  assert.deepEqual(fs.readFileSync(path.join(f.dir, entry.file)), f.png);
  f.setFailure(false);
  assert.equal((await f.del(entry.id)).status, 200);
  assert.equal(fs.existsSync(path.join(f.dir, entry.file)), false);
  assert.equal(loadImageStore(f.index).length, 0);
});

test('picture store: an unreadable or malformed index blocks ingestion before any lookup', async t => {
  for (const raw of ['{broken', '', '{"images":{}}', '[{"file":""}]']) {
    const f = await pictureFixture(t, { 'state/images.json': raw });
    assert.equal((await f.saveUrl()).status, 503);
    assert.equal(f.reads(), 0);
    assert.equal(fs.readFileSync(f.index, 'utf8'), raw);
    assert.equal(fs.existsSync(f.dir), false);
  }
});

test('picture store: late policy changes stop message save, URL save and forwarded image reads', async t => {
  for (const action of ['message', 'disable', 'url', 'forward']) {
    const f = await pictureFixture(t);
    let changed;
    f.duringFetch(async () => {
      if (action === 'disable') f.h.cfg.simulation.imageLibrary.enabled = false;
      else if (action === 'url') f.h.cfg.simulation.imageLibrary.allowUrlSave = false;
      else changed = await f.requestRoute('/api/session/reset', { key: f.key }, null);
    });
    const response = action === 'forward'
      ? await f.requestRoute('/api/simulation/forward-media', { key: f.key, media: [
        { kind: 'image', file: 'fixture-a' }, { kind: 'image', file: 'fixture-b' }
      ] }) : await (action === 'url' ? f.saveUrl() : f.save());
    assert.equal(f.reads(), 1, action);
    if (action === 'message' || action === 'forward') assert.equal(changed.status, 200);
    assert.equal(response.status, 403, action);
    assert.equal(response.result.images, undefined);
    assert.equal(fs.existsSync(f.index), false);
    assert.equal(fs.existsSync(f.dir), false);
  }
});

test('picture store: an intervening group speaker cannot inherit owner delete access', async t => {
  const f = await pictureFixture(t);
  const saved = await f.saveUrl();
  assert.equal(saved.status, 200);
  f.h.cfg.ownerQQ = '30002';
  f.st.recentMessages.unshift({ isOwner: true, time: Date.now() - 500 });
  f.st.lastIncomingUserId = '30001';
  assert.equal((await f.del(saved.result.image.id)).status, 403);
  assert.equal(loadImageStore(f.index).length, 1);
});

test('picture store: share cleanup must not delete a pre-existing image or one explicitly saved in flight', async t => {
  for (const before of [true, false]) {
    const f = await pictureFixture(t);
    const lib = f.h.shareImageLibrary();
    if (before) assert.equal((await f.saveUrl()).result.created, true);
    const borrowed = lib.add({ buffer: f.png, name: 'share' });
    if (!before) assert.equal((await f.saveUrl()).result.created, false);
    assert.equal(lib.release(borrowed), false);
    assert.equal(loadImageStore(f.index).length, 1);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, borrowed.file)), f.png);
  }
});

test('picture store: capacity and conflicting bytes cannot be acknowledged as a saved image', async t => {
  const f = await pictureFixture(t);
  const entries = Array.from({ length: 5000 }, (_, i) => ({ id: 'item-' + i, file: i + '.png' }));
  assert.throws(() => addImageBuffer({ dir: f.dir, buffer: f.png, entries }));
  assert.equal(fs.existsSync(f.dir), false);
  assert.throws(() => saveImageStore(f.index, [...entries, { id: 'extra', file: 'extra.png' }]));
  assert.equal(fs.existsSync(f.index), false);
  const result = await f.saveUrl();
  assert.equal(result.status, 200);
  const dest = path.join(f.dir, loadImageStore(f.index)[0].file);
  fs.writeFileSync(dest, 'other-bytes');
  assert.equal((await f.saveUrl()).status, 503);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'other-bytes');
});

test('picture store: a new share can release only its own object once, including after a failed cleanup', async t => {
  const f = await pictureFixture(t);
  const lib = f.h.shareImageLibrary();
  const image = lib.add({ buffer: f.png, name: 'temp' });
  assert.equal(lib.release({ ...image }), false);
  f.setFailure(true);
  assert.throws(() => lib.release(image));
  assert.equal(f.h.getImageEntries().length, 1);
  const dest = path.join(f.dir, image.file);
  assert.deepEqual(fs.readFileSync(dest), f.png);
  f.setFailure(false);
  assert.equal(lib.release(image), true);
  assert.equal(fs.existsSync(dest), false);
  const replacement = lib.add({ buffer: f.png, name: 'new' });
  assert.equal(lib.release(image), false);
  assert.equal(lib.release(replacement), true);
});

test('picture store: stale index snapshots and ambiguous names never authorize destructive updates', async t => {
  const items = ['left', 'right'].map(id => ({ id, file: id + '.png', name: 'twins' }));
  const f = await pictureFixture(t, { 'state/images.json': { images: items } });
  f.h.cfg.ownerQQ = '30001';
  f.st.lastIncomingUserId = '30001';
  const result = await f.del('twins');
  assert.equal(result.status, 409);
  assert.equal(result.result.candidates.length, 2);
  const external = JSON.stringify([...items, { id: 'more', file: 'more.png' }]);
  fs.writeFileSync(f.index, external);
  assert.equal((await f.saveUrl()).status, 503);
  assert.equal(f.reads(), 0);
  assert.equal((await f.del('left')).status, 503);
  assert.equal(fs.readFileSync(f.index, 'utf8'), external);
});

test('picture store: sticker removal checks the owner and session again after asynchronous sync', async t => {
  for (const change of ['speaker', 'reset', 'disabled', 'unreadable', 'ok']) {
    const f = await fixture(t, {}, { files: change === 'unreadable' ? { 'state/stickers.json': '{bad' } : {} });
    f.h.cfg.ownerQQ = '30001';
    f.h.cfg.simulation.sticker = { enabled: true };
    f.h.cfg.simulation.tools = { ...f.h.cfg.simulation.tools, deleteSticker: true };
    f.h.simulation.paused = true;
    await takeIncoming(f, syntheticImage(574));
    f.h.simulation.paused = false;
    const operations = [];
    f.h.bot.request = async op => {
      operations.push(op);
      if (op === 'fetch_custom_face_detail') {
        if (change === 'speaker') f.st.lastIncomingUserId = '30002';
        if (change === 'reset') await f.requestRoute('/api/session/reset', { key: f.key }, null);
        if (change === 'disabled') f.h.cfg.simulation.tools.deleteSticker = false;
      }
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-meme', url: 'https://fixture.invalid/img.png' }] };
    };
    f.h.setSnowlumaConnected(true);
    const response = await f.requestRoute('/api/simulation/delete-sticker', { key: f.key, stickerId: 'fixture-meme' });
    assert.equal(response.status, change === 'ok' ? 200 : change === 'unreadable' ? 503 : 403, change);
    assert.deepEqual(operations, change === 'ok' ? ['fetch_custom_face_detail', 'delete_custom_face'] :
      change === 'unreadable' ? [] : ['fetch_custom_face_detail']);
  }
});

test('picture store: an identical file adopted from a failed index write is never disposable', async t => {
  const f = await pictureFixture(t);
  const lib = f.h.shareImageLibrary();
  f.setFailure(true);
  assert.throws(() => lib.add({ buffer: f.png, name: 'retry' }));
  assert.equal(f.h.getImageEntries().length, 0);
  f.setFailure(false);
  const entry = lib.add({ buffer: f.png, name: 'retry' });
  assert.equal(lib.release(entry), false);
  assert.deepEqual(fs.readFileSync(path.join(f.dir, entry.file)), f.png);
  assert.equal(loadImageStore(f.index)[0].id, entry.id);
});

test('picture store: distinguish rejected local storage from a confirmed remote deletion with failed cache sync', async t => {
  for (const failAt of [1, 2]) {
    let saves = 0, deletes = 0;
    const f = await fixture(t, {
      saveStickerStore: (file, entries) => {
        if (++saves === failAt) throw new Error('fixture-sticker-write');
        atomicWriteJson(file, entries);
      }
    });
    f.h.cfg.ownerQQ = '30001';
    f.h.cfg.simulation.sticker = { enabled: true };
    f.h.cfg.simulation.tools = { ...f.h.cfg.simulation.tools, deleteSticker: true };
    f.h.simulation.paused = true;
    await takeIncoming(f, syntheticImage(575));
    f.h.simulation.paused = false;
    f.h.bot.request = async op => {
      if (op === 'delete_custom_face') deletes++;
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-meme', url: 'https://fixture.invalid/img.png' }] };
    };
    f.h.setSnowlumaConnected(true);
    const result = await f.requestRoute('/api/simulation/delete-sticker', { key: f.key, stickerId: 'fixture-meme' });
    assert.equal(result.status, 503);
    assert.equal(result.result.retryable, false);
    assert.equal(result.result.remoteDeleted, failAt === 2);
    assert.equal(deletes, failAt === 2 ? 1 : 0);
    assert.equal(f.h.getStickerEntries().length, failAt === 2 ? 0 : 1);
  }
});

test('inbox chat waits for upstream durably across a new worker and never answers an unrelated question', async t => {
  const { h, key } = await fixture(t);
  h.setMode('chat');
  h.setReady(false);
  const inbox = h.getInbox();
  for (const id of [31, 32]) {
    const event = plainGroupMessage(id);
    await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  }
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(inbox.stats().unprocessed, 2);
  await h.replayInbox();
  assert.equal(inbox.stats().unprocessed, 2);
  assert.equal(h.getOutbox().list({}).length, 1);
  const next = await fixture(t, { Inbox: class { constructor() { return inbox; } } });
  next.h.setMode('chat');
  next.h.pending.set(key, { kind: 'question', questions: [] });
  next.h.setReady(true);
  await next.h.replayInbox();
  assert.equal(next.h.pending.has(key), true);
  assert.equal(inbox.stats().unprocessed, 0);
  assert.equal(inbox.stats().uncertain, 0);
  assert.deepEqual(next.h.calls.prompts.map(p => p.content[0].text.slice(-6)), ['text31', 'text32']);
  await next.h.replayInbox();
  h.setReady(true);
  await h.flushQueue();
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(next.h.calls.prompts.length, 2);
});

test('inbox deferred chat cannot outlive a reset or cross into a new mode', async t => {
  for (const action of ['reset', 'switch']) {
    const { h, key, st } = await fixture(t);
    h.setMode('chat');
    h.setReady(false);
    const msg = plainGroupMessage(6);
    await h.processInbound('group', 456, msg, h.recordInbound('group', 456, msg));
    assert.equal(h.getInbox().stats().unprocessed, 1);
    if (action === 'reset') h.disposeConversation(key, { scope: 'reset' });
    else h.setMode('simulation');
    h.setReady(true);
    await h.replayInbox();
    await h.flushQueue();
    assert.equal(st.unread.length, 0);
    assert.equal(h.calls.prompts.length, 0);
    assert.equal(h.getInbox().stats().unprocessed, 0);
    assert.equal(h.getInbox().recent()[0].error, 'inbox:cancelled');
  }
});

test('inbox boot never processes durable traffic under the temporary default chat mode', async t => {
  const { h, st } = await fixture(t);
  h.setMode('chat');
  h.setModePending();
  h.setReady(false);
  const event = plainGroupMessage(35);
  await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  await h.replayInbox();
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.getOutbox().list({}).length, 0);
  assert.equal(h.getInbox().stats().unprocessed, 1);
  h.setMode('simulation');
  h.simulation.paused = true;
  h.setReady(true);
  await h.replayInbox();
  assert.equal(st.unread.length, 1);
  assert.equal(st.unread[0].messageId, '35');
  assert.equal(h.getInbox().stats().unprocessed, 0);
  assert.equal(h.calls.prompts.length, 0);
});

test('inbox queued prompt rechecks its session after asynchronous preparation', async t => {
  const { h, key } = await fixture(t);
  h.setMode('chat');
  h.setReady(false);
  h.state.sessions[key] = 'original';
  const event = plainGroupMessage(36);
  event.message.unshift({ type: 'reply', data: { id: '99' } });
  h.bot.getMessage = async () => null;
  await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  const inbox = h.getInbox();
  assert.equal(inbox.stats().unprocessed, 1);
  const { h: next } = await fixture(t, { Inbox: class { constructor() { return inbox; } } });
  next.setMode('chat');
  next.setReady(true);
  next.state.sessions[key] = 'original';
  let lookups = 0;
  next.bot.getMessage = async () => {
    lookups++;
    next.state.sessions[key] = 'replacement';
    return null;
  };
  await next.replayInbox();
  assert.ok(lookups);
  assert.equal(next.calls.prompts.length, 0);
  assert.equal(inbox.recent()[0].error, 'inbox:cancelled');
  assert.equal(inbox.stats().unprocessed, 0);
});

test('inbox boot requires valid upstream settings and ignores an older probe that finishes last', async t => {
  const { h } = await fixture(t);
  h.setMode('chat');
  h.setModePending();
  h.setReady(false);
  h.setInnerLife(null);
  let calls = 0;
  for (const response of [{ result: { ok: false, error: { message: 'unavailable' } } },
      { result: { ok: true, value: {} } }, { result: { ok: true, value: { namespaces: [null] } } }]) {
    h.api.settings.describe = async () => { calls++; return response; };
    await h.checkDsh();
    assert.equal(h.isDshReady(), false);
  }
  assert.equal(calls, 3);
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  h.api.settings.describe = () => { calls++; return pending; };
  const old = h.checkDsh();
  h.api.settings.describe = async () => { calls++; return { result: { ok: true, value: { namespaces: [] } } }; };
  await h.checkDsh();
  assert.equal(h.isDshReady(), true);
  complete({ result: { ok: false, error: { message: 'stale' } } });
  await old;
  assert.equal(h.isDshReady(), true);
  assert.equal(calls, 5);
});

async function waitForReplay(h) {
  const deadline = Date.now() + 5000;
  while (h.isReplayingInbox()) {
    assert.ok(Date.now() < deadline, 'inbox replay did not finish');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function dshResult(value) {
  return { result: { ok: true, value } };
}

function modeSnapshot(mode, ownerQQ = '') {
  return dshResult({ namespaces: [{ ns: 'qq-mode', value: { mode, ownerQQ } }] });
}

function fakeManagedEvents(t) {
  const sockets = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  class Socket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() { super(); sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    frame(value, streamId = this.sent[0].streamId) {
      const data = JSON.stringify({ type: 'item', streamId, value });
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
  const client = new NodeApiClient(null, 1000, { managedWeb: {} });
  const login = t.mock.method(client._managed, 'connect', async () => 'synthetic=temporary');
  client.events.follow('sample-session');
  const ready = { type: 'ready', clientId: 'private-client-id', host: { home: 'private-home' } };
  return { client, ready, sockets, login };
}

test('managed events: only an authenticated peer can unlock policy checks, follows and offline replay', async t => {
  const { h, key } = await fixture(t, {
    process: { pid: 999, platform: process.platform, env: { WHALE_MANAGED_WEB: '1' }, uptime: () => 10, exit: assert.fail }
  });
  h.setInnerLife(null);
  h.setMode('chat');
  h.setReady(false);
  const { client, ready, sockets, login } = fakeManagedEvents(t);
  const describe = h.api.settings.describe;
  let checks = 0;
  h.api.settings.describe = async () => { checks++; return describe(); };
  h.api.events.mux = client.events.mux;
  const open = async (number) => {
    const run = h.runMuxFixture();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, number);
    const socket = sockets.at(-1);
    socket.open();
    assert.deepEqual(socket.sent.map(frame => frame.endpoint), ['$events']);
    assert.deepEqual(socket.sent[0].payload, { args: {} });
    return { run, socket };
  };
  await h.checkDsh();
  assert.equal(checks, 0);
  assert.equal(h.supervisorStatus().managedEventsReady, false);
  const first = await open(1);
  first.socket.frame(ready, 'unrelated-stream');
  await h.checkDsh();
  assert.equal(checks, 0);
  assert.equal(h.supervisorStatus().dsh, false);
  first.socket.frame(ready);
  assert.deepEqual(first.socket.sent.map(frame => frame.endpoint), ['$events', 'session/follow']);
  assert.equal(h.supervisorStatus().managedEventsReady, true);
  assert.equal(h.supervisorStatus().dsh, false);
  await h.checkDsh();
  assert.equal(checks, 1);
  assert.equal(h.supervisorStatus().dsh, true);
  assert.doesNotMatch(JSON.stringify(h.supervisorStatus()), /private-client-id|private-home|synthetic/);
  const delay = Promise.withResolvers();
  h.api.settings.describe = () => delay.promise;
  const probe = h.checkDsh();
  client.invalidateAuth();
  assert.equal(h.supervisorStatus().managedEventsReady, false);
  assert.equal(h.supervisorStatus().dsh, false);
  await first.run;
  assert.equal(client.cookie, null);
  delay.resolve(modeSnapshot('chat'));
  await probe;
  assert.equal(h.supervisorStatus().dsh, false, 'a late policy response must not resurrect this peer');
  assert.equal((await h.deliverPrompt(key, 'synthetic-queued')).queued, true);
  h.api.settings.describe = describe;
  const second = await open(2);
  await h.checkDsh();
  assert.equal(h.calls.prompts.length, 0);
  second.socket.frame({ ...ready, clientId: 'next-client-id' });
  await h.checkDsh();
  await h.checkDsh();
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(login.mock.callCount(), 2);
  second.socket.frame(ready);
  assert.equal(h.supervisorStatus().dsh, false);
  await second.run;
  assert.equal(h.supervisorStatus().managedEventsReady, false);
  assert.equal(sockets.length, 2);
});

test('managed events: a malformed or silent first frame times out without following sessions or retrying', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, ready, sockets, login } = fakeManagedEvents(t);
  let accepted = 0;
  for (const value of [
    { ...ready, clientId: '' }, { ...ready, clientId: 42 }, { ...ready, host: {} },
    { ...ready, host: { ...ready.host, extra: true } }, { ...ready, type: 'waterfall' }, null
  ]) {
    const stream = client.events.mux({}, undefined, () => accepted++)[Symbol.asyncIterator]();
    const done = stream.next();
    await new Promise(resolve => setImmediate(resolve));
    const socket = sockets.at(-1);
    socket.open();
    if (value) socket.frame(value);
    else {
      t.mock.timers.tick(14999);
      assert.equal(socket.readyState, 1);
      t.mock.timers.tick(1);
    }
    assert.equal((await done).done, true);
    assert.deepEqual(socket.sent.map(frame => frame.endpoint), ['$events']);
    assert.equal(socket.readyState, 3);
    assert.equal(client.cookie, null);
    assert.equal(accepted, 0);
  }
  t.mock.timers.tick(60000);
  assert.equal(login.mock.callCount(), 6);
  assert.equal(sockets.length, 6);
});

test('DSH readiness: settings failures expose only safe reasons while retaining an established inbound policy', async t => {
  const { h } = await fixture(t);
  h.setInnerLife(null);
  h.setMode('chat');
  h.setModePending();
  h.setReady(false);
  const describe = h.api.settings.describe;
  const check = async (reason, policyReady) => {
    await h.checkDsh();
    const status = h.supervisorStatus();
    assert.equal(status.dsh, false);
    assert.equal(status.dshIssue, reason);
    assert.equal(status.policyReady, policyReady);
    assert.ok(!JSON.stringify(status).includes('private-detail'));
  };
  h.api.settings.describe = async () => { throw new Error('private-detail HTTP 401 ECONNREFUSED'); };
  await check('settings', false);
  h.api.settings.describe = describe;
  await h.checkDsh();
  assert.equal(h.supervisorStatus().policyReady, true);
  assert.equal(h.supervisorStatus().dsh, true);
  assert.ok(!Object.hasOwn(h.supervisorStatus(), 'dshIssue'));
  for (const [error, reason] of [
    [{ cause: { code: 'ECONNREFUSED' } }, 'refused'],
    [{ name: 'TimeoutError' }, 'timeout'],
    [{ cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }, 'timeout'],
    [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ status: 403 }, 'auth'],
    [{ status: '401', code: 'private-detail' }, 'settings'],
  ]) {
    h.api.settings.describe = async () => { throw Object.assign(new Error('private-detail'), error); };
    await check(reason, true);
  }
  h.api.settings.describe = async () => dshResult({ namespaces: [null] });
  await check('mode', false);
});

test('DSH readiness: preserve structured final transport status without changing unrelated responses', async () => {
  const client = new NodeApiClient('http://dsh.invalid', 1000, {});
  const calls = [];
  client._doFetchWithAuth = async (url, init, retry) => {
    calls.push([url.pathname, init.method, retry]);
    return { ok: false, status: 401 };
  };
  for (const method of ['settings.describe', 'agentPresets.list']) {
    await assert.rejects(client.callUnary(method, {}), error => error.status === 401);
  }
  assert.deepEqual(calls, [['/api/settings/describe', 'POST', false], ['/api/agentPresets/list', 'POST', false]]);
  const other = await client.doFetch(new URL('http://dsh.invalid/api/session/list'), { method: 'POST' });
  assert.equal(other.status, 401);
});

test('DSH readiness: isolate preset failures, stale probes and recovery', async t => {
  const { h } = await fixture(t);
  h.setInnerLife(null);
  h.setMode('chat');
  const list = h.api.agentPresets.list;
  h.api.agentPresets.list = async () => { throw Object.assign(new Error('private-detail'), { status: 401 }); };
  await h.checkDsh();
  assert.equal(h.supervisorStatus().dshIssue, 'auth');
  assert.equal(h.supervisorStatus().policyReady, false);
  h.api.agentPresets.list = async () => dshResult({ presets: [] });
  await h.checkDsh();
  assert.equal(h.supervisorStatus().dshIssue, 'presets');
  h.api.agentPresets.list = async () => dshResult({ presets: [{ id: 'not-the-installed-preset' }] });
  await h.checkDsh();
  assert.equal(h.supervisorStatus().dshIssue, 'missing');
  let fail;
  const delayed = new Promise((_, reject) => { fail = reject; });
  h.api.agentPresets.list = () => delayed;
  const pending = h.checkDsh();
  await new Promise(resolve => setImmediate(resolve));
  h.api.agentPresets.list = list;
  await h.checkDsh();
  fail(Object.assign(new Error('private-detail'), { code: 'ETIMEDOUT' }));
  await pending;
  assert.equal(h.supervisorStatus().dsh, true);
  assert.equal(h.supervisorStatus().policyReady, true);
  assert.ok(!Object.hasOwn(h.supervisorStatus(), 'dshIssue'));
});

test('DSH readiness: owner can ask for today once policy is confirmed, but not before first verification', async t => {
  const { h } = await fixture(t, {}, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  h.setInnerLife(null);
  h.setSnowlumaConnected(true);
  h.setModePending();
  h.setReady(false);
  const offline = async () => { throw Object.assign(new Error('offline'), { cause: { code: 'ECONNREFUSED' } }); };
  const ask = async message_id => {
    const event = { user_id: 123, self_id: 999, message_id, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text: '今日待办' } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
  };
  h.api.settings.describe = offline;
  await h.checkDsh();
  assert.equal(h.supervisorStatus().policyReady, false);
  await ask('before-policy');
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.getInbox().stats().unprocessed, 1);

  h.api.settings.describe = async () => modeSnapshot('simulation');
  await h.checkDsh();
  await waitForReplay(h);
  assert.equal(h.isDshReady(), true);
  assert.equal(h.getInbox().stats().unprocessed, 0);
  assert.equal(h.calls.sent.length, 1);
  assert.match(h.calls.sent[0].text, /^今日待办/);

  h.api.settings.describe = offline;
  await h.checkDsh();
  assert.equal(h.supervisorStatus().dsh, false);
  assert.equal(h.supervisorStatus().dshIssue, 'refused');
  assert.equal(h.supervisorStatus().policyReady, true);
  await ask('after-policy');
  await ask('after-policy');
  assert.equal(h.calls.sent.length, 2);
  assert.match(h.calls.sent[1].text, /^今日待办/);
  assert.equal(h.getInbox().stats().unprocessed, 0);
  assert.equal(h.calls.prompts.length, 0);
});

test('preset boot holds both queues and keeps the original session until a usable list arrives', async t => {
  const { h, key } = await fixture(t, {}, { config: { sendDelayMs: 1 } });
  h.setInnerLife(null);
  h.setMode('chat');
  const sid = await h.ensureSession(key);
  await h.sendToQQ(key, 'offline');
  const box = h.getOutbox(), row = box.list({})[0];
  assert.ok(row.payload.guardId);
  h.setModePending();
  h.setReady(false);
  h.setPresets([]);
  h.setSnowlumaConnected(true);
  const event = plainGroupMessage(51);
  await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
  const list = h.api.agentPresets.list;
  h.api.agentPresets.list = async () => { throw new Error('unavailable'); };
  await h.checkDsh();
  await h.replayInbox();
  await box.drain();
  assert.equal(box.get(row.id).attempts, 0);
  assert.equal(h.getInbox().stats().unprocessed, 1);
  assert.equal(h.isDshReady(), false);
  assert.equal(h.state.sessions[key], sid);
  assert.equal(h.calls.archived.length, 0);
  h.api.agentPresets.list = list;
  await h.checkDsh();
  await waitForReplay(h);
  assert.equal(h.getInbox().stats().unprocessed, 0);
  await box.drain();
  await h.replayInbox();
  assert.equal(h.isDshReady(), true);
  assert.equal(h.state.sessions[key], sid);
  assert.equal(h.calls.archived.length, 0);
  assert.deepEqual(h.calls.sent.map(m => m.text).sort(), ['offline', h.cfg.ackMessage].sort());
  assert.equal(box.get(row.id).state, 'sent');
  assert.equal(box.get(row.id).attempts, 1);
  assert.equal(h.getInbox().stats().unprocessed, 0);
  assert.equal(h.getInbox().stats().uncertain, 0);
  assert.deepEqual(h.calls.prompts.map(p => p.sessionId), [sid]);
});

test('preset reconnect rejects an empty, malformed, incomplete or broken catalogue without retiring sessions', async t => {
  const { h, key } = await fixture(t);
  h.setInnerLife(null);
  h.setMode('chat');
  const sid = await h.ensureSession(key);
  const wanted = h.cfg.agentPreset;
  const list = h.api.agentPresets.list;
  for (const presets of [[], [null], [{}], [{ id: 3 }], [{ id: 'standard' }],
    [{ id: wanted }, { id: wanted, broken: 'conflicting entry' }],
    [{ id: 'standard' }, { id: wanted, broken: 'unavailable' }]]) {
    // Last-known-good ids are still cached on reconnect.
    h.setReady(false);
    h.api.agentPresets.list = async () => dshResult({ presets });
    await h.checkDsh();
    assert.equal(h.isDshReady(), false, JSON.stringify(presets));
    assert.equal(h.state.sessions[key], sid);
    assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
  }
  h.api.agentPresets.list = list;
  await h.checkDsh();
  assert.equal(h.isDshReady(), true);
  assert.equal(h.state.sessions[key], sid);
});

test('preset stale list response cannot change a later policy even after the next healthy tick', async t => {
  const { h, key } = await fixture(t);
  h.setInnerLife(null);
  h.setMode('chat');
  const sid = await h.ensureSession(key);
  h.setModePending();
  h.setReady(false);
  const list = h.api.agentPresets.list;
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  h.api.agentPresets.list = () => new Promise(resolve => { release = resolve; enter(); });
  const old = h.checkDsh();
  await started;
  h.api.agentPresets.list = list;
  await h.checkDsh();
  assert.equal(h.isDshReady(), true);
  release(dshResult({ presets: [{ id: 'other', isDefault: true }] }));
  await old;
  assert.equal(h.resolvePresetName(h.cfg.agentPreset, { strict: true }), h.cfg.agentPreset);
  await h.checkDsh();
  assert.equal(h.state.sessions[key], sid);
  assert.equal(h.calls.archived.length, 0);
});

test('preset validation publishes mode and owner together only after the winning probe completes', async t => {
  const { h } = await fixture(t);
  h.setInnerLife(null);
  h.setMode('chat');
  h.setReady(false);
  const list = h.api.agentPresets.list;
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  h.api.settings.describe = async () => modeSnapshot('closed-agent', 456);
  h.api.agentPresets.list = () => new Promise(resolve => { release = resolve; enter(); });
  const old = h.checkDsh();
  await started;
  try {
    assert.equal(h.getMode(), 'chat');
    assert.equal(h.cfg.ownerQQ, 123);
    h.api.settings.describe = async () => modeSnapshot('chat');
    h.api.agentPresets.list = list;
    await h.checkDsh();
  } finally {
    release(await list());
    await old;
  }
  assert.equal(h.isDshReady(), true);
  assert.equal(h.getMode(), 'chat');
  assert.equal(h.cfg.ownerQQ, 123);
});

test('preset boot rejects invalid explicit modes and damaged fallback files but supports unregistered mode settings', async t => {
  const { h } = await fixture(t, {}, { files: { 'state/mode.json': '{' } });
  h.setInnerLife(null);
  h.setMode('chat');
  h.setModePending();
  h.setReady(false);
  await h.checkDsh();
  assert.equal(h.isDshReady(), false);
  atomicWriteJson(path.join(h.temp, 'state/mode.json'), { mode: 'closed-agent' });
  for (const view of [modeSnapshot('bad-mode'), modeSnapshot(undefined), modeSnapshot('closed-agent', 'bad-owner'),
      dshResult({ namespaces: [{ ns: 'qq-mode', value: { mode: 'chat' }, user: { mode: '' } }] })]) {
    h.api.settings.describe = async () => view;
    await h.checkDsh();
    assert.equal(h.isDshReady(), false);
    assert.equal(h.getMode(), 'chat');
  }
  h.api.settings.describe = async () => dshResult({ namespaces: [] });
  await h.checkDsh();
  assert.equal(h.isDshReady(), true);
  assert.equal(h.getMode(), 'closed-agent');
});

test('preset fallback restores the configured owner after removing the upstream override', async t => {
  const { h, requestRoute } = await fixture(t);
  h.setInnerLife(null);
  h.api.settings.describe = async () => modeSnapshot('closed-agent', 456);
  await h.checkDsh();
  assert.equal(h.cfg.ownerQQ, 456);
  const view = await requestRoute('/api/whitelist', {}, null);
  assert.equal(view.result.ownerQQ, 456);
  assert.equal(view.result.configuredOwnerQQ, 123);
  assert.equal(view.result.ownerOverridden, true);
  await requestRoute('/api/whitelist', { allow: { groups: [456] } }, null, null, true, 'POST');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8')).ownerQQ, 123);
  h.api.settings.describe = async () => modeSnapshot('closed-agent');
  await h.checkDsh();
  assert.equal(h.cfg.ownerQQ, 123);
  assert.equal((await requestRoute('/api/whitelist', {}, null)).result.ownerOverridden, false);
});

test('preset reconnect cleans up a simulation even when the mode changed during an outage', async t => {
  const { h, requestRoute } = await fixture(t);
  const calls = [];
  h.setInnerLife({ start() { calls.push('start'); }, stop() { calls.push('stop'); } });
  h.setReady(false);
  h.api.settings.describe = async () => modeSnapshot('simulation');
  await h.checkDsh();
  h.api.settings.describe = async () => { throw new Error('offline'); };
  await h.checkDsh();
  const health = () => requestRoute('/api/reliability', {}, null).then(r => r.result.dsh);
  assert.deepEqual(await health(), { ready: false, policyReady: true, issue: 'unreachable' });
  h.api.settings.describe = async () => modeSnapshot('chat');
  await h.checkDsh();
  assert.deepEqual(calls, ['start', 'stop']);
  assert.equal(h.getMode(), 'chat');
  assert.deepEqual(await health(), { ready: true, policyReady: true, issue: null });
});

test('preset console changes fence concurrent probes and require effective settings before switching', async t => {
  const { h, key, requestRoute } = await fixture(t);
  h.setInnerLife(null);
  h.api.settings.describe = async () => modeSnapshot('chat');
  await h.checkDsh();
  const sid = await h.ensureSession(key);
  let start, release;
  const waiting = new Promise(resolve => { start = resolve; });
  h.api.settings.update = () => new Promise(resolve => { release = resolve; start(); });
  const change = () => requestRoute('/api/mode', { mode: 'closed-agent' }, null);
  const saving = change();
  await waiting;
  try {
    expectRestartBusy(h, 'mode update');
    assert.equal((await change()).status, 409);
    await h.checkDsh();
    assert.equal(h.getMode(), 'chat');
    assert.equal(h.state.sessions[key], sid);
  } finally {
    release(dshResult({ updated: true }));
    await saving;
  }
  const rejected = await saving;
  assert.equal(rejected.status, 409);
  assert.equal(rejected.result.ok, false);
  assert.equal(h.getMode(), 'chat');
  assert.equal(h.state.sessions[key], sid);
  assert.equal(h.calls.archived.length, 0);
  h.api.settings.update = async () => {
    h.api.settings.describe = async () => modeSnapshot('closed-agent');
    return dshResult({ updated: true });
  };
  const accepted = await change();
  assert.equal(accepted.result.ok, true);
  assert.equal(accepted.result.dshSynced, true);
  assert.equal(h.getMode(), 'closed-agent');
  assert.equal(h.state.sessions[key], undefined);
  assert.ok(h.calls.cancelled.includes(sid));
});

test('preset live failure holds the inbox and recovers once even without durable inbox storage', async t => {
  for (const storage of [{ enabled: false }, { inboxEnabled: false }, {}]) {
    const { h, requestRoute } = await fixture(t, {}, { config: { storage, ackMessage: '' } });
    h.setInnerLife(null);
    h.api.settings.describe = async () => modeSnapshot('chat');
    await h.checkDsh();
    const list = h.api.agentPresets.list;
    h.api.agentPresets.list = async () => dshResult({ presets: [
      { id: 'standard' }, { id: h.cfg.agentPreset, broken: 'failed mount' }
    ] });
    await h.checkDsh();
    const diagnostics = () => requestRoute('/api/reliability', {}, null).then(r => r.result);
    assert.deepEqual((await diagnostics()).dsh, { ready: false, policyReady: false, issue: 'preset-unavailable' });
    const event = plainGroupMessage(52);
    for (let i = 0; i < 2; i++) {
      await h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
    }
    await h.replayInbox();
    const { inbox } = await diagnostics();
    assert.equal((inbox.unprocessed ?? 0) + inbox.buffered, 1);
    assert.equal(h.calls.sent.length + h.calls.prompts.length, 0);
    h.api.agentPresets.list = list;
    await h.checkDsh();
    await waitForReplay(h);
    assert.equal(h.calls.prompts.length, 1);
    await h.replayInbox();
    assert.equal(h.calls.prompts.length, 1);
    assert.equal((await diagnostics()).inbox.buffered, 0);
  }
});

test('preset setup cannot attach an invalid workspace or a contradictory session receipt', async t => {
  for (const target of ['chat', 'learner']) {
    const { h, key } = await fixture(t);
    h.setMode('chat');
    const setup = () => target === 'chat' ? h.ensureSession(key) : h.ensureSlangLearnerSession();
    let attempts = 0;
    h.api.workspace.create = async () => dshResult({ created: false, workspace: {} });
    h.api.sessions.create = async () => { attempts++; return dshResult({ sessionId: 'unused' }); };
    await assert.rejects(setup());
    assert.equal(attempts, 0);
    h.api.workspace.create = async () => dshResult({ created: false, workspace: { workspaceId: 'expected' } });
    for (const value of [{ sessionId: 'mismatch', agentPreset: 'standard' }, { sessionId: 42 }, { sessionId: '  ' }]) {
      h.api.sessions.create = async () => dshResult(value);
      await assert.rejects(setup());
      assert.equal(h.state.sessions[key], undefined);
      assert.equal(h.calls.follows.length + h.calls.prompts.length + h.calls.models.length, 0);
    }
    h.api.sessions.create = async params => {
      assert.equal(params.workspaceId, 'expected');
      return dshResult({ sessionId: 'valid', agentPreset: params.agentPreset });
    };
    assert.equal(await setup(), 'valid');
  }
});

test('preset outage while starting a session parks the message before prompt submission', async t => {
  for (const method of ['create', 'selectModel']) {
    const { h, key } = await fixture(t, {}, { config: { ackMessage: '' } });
    h.setInnerLife(null);
    h.api.settings.describe = async () => modeSnapshot('chat');
    await h.checkDsh();
    const gate = holdSessionCall(h, method);
    const event = plainGroupMessage(61);
    const processing = h.processInbound('group', 456, event, h.recordInbound('group', 456, event));
    await gate.entered;
    const list = h.api.agentPresets.list;
    h.api.agentPresets.list = async () => dshResult({ presets: [{ id: 'standard' }] });
    try { await h.checkDsh(); } finally { gate.release(); }
    await processing;
    assert.equal(h.calls.prompts.length, 0, method);
    assert.equal(h.getInbox().stats().unprocessed, 1, method);
    assert.equal(h.getInbox().stats().uncertain, 0, method);
    h.api.agentPresets.list = list;
    await h.checkDsh();
    await waitForReplay(h);
    assert.equal(h.getInbox().stats().unprocessed, 0, method);
    assert.deepEqual(h.calls.prompts.map(p => p.sessionId), [h.state.sessions[key]]);
    assert.ok(h.calls.prompts[0].content[0].text.endsWith('text61'));
  }
});

test('preset mode readback supports a local-only installation and reports a failed local save', async t => {
  let deny = false;
  const { h, requestRoute } = await fixture(t, {
    coreAtomicWriteJson(file, data) {
      if (deny && path.basename(file) === 'mode.json') throw new Error('read only');
      atomicWriteJson(file, data);
    }
  });
  h.setInnerLife(null);
  h.api.settings.update = async () => { throw new Error('no plugin'); };
  const file = path.join(h.temp, 'state/mode.json');
  const change = mode => requestRoute('/api/mode', { mode, closedAgentPreset: '' }, null);
  const accepted = await change('closed-agent');
  assert.equal(accepted.result.ok, true);
  assert.equal(accepted.result.dshSynced, false);
  assert.equal(h.getMode(), 'closed-agent');
  const saved = fs.readFileSync(file, 'utf8');
  deny = true;
  assert.equal((await change('chat')).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.equal(h.getMode(), 'closed-agent');
  const status = (await requestRoute('/api/status', {}, null)).result;
  assert.equal(status.dshReady, false);
  assert.equal(status.dshPolicyIssue, 'mode-write');
  assert.equal((await requestRoute('/api/status', {}, true)).result.dshPolicyIssue, undefined);
  await h.checkDsh();
  assert.equal(h.getMode(), 'closed-agent');
  assert.equal(h.isDshReady(), true);
});

test('reset limits the default chat workspace to its exact directory, retaining other workspaces', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const sid = await h.ensureSession(key);
  const learner = await h.ensureSlangLearnerSession();
  const cwd = (...parts) => path.join(h.temp, 'state', ...parts);
  h.api.sessions.list = async () => dshResult({ items: [
    { sessionId: sid, cwd: cwd('agents') }, { sessionId: 'prior', cwd: cwd('agents') + path.sep },
    { sessionId: learner, cwd: cwd('slang-agent') }, { sessionId: 'inner', cwd: cwd('inner-agent') },
    { sessionId: 'nested', cwd: cwd('agents', 'another') }, { sessionId: 'log', cwd: cwd('logs') }
  ] });
  const res = await requestRoute('/api/workspace/reset', {}, null);
  assert.equal(res.status, 200);
  assert.deepEqual(h.calls.cancelled, [sid, 'prior']);
  assert.deepEqual(h.calls.archived, [sid, 'prior']);
  assert.equal(await h.ensureSlangLearnerSession(), learner);
});

test('reset of a shared custom chat directory only retires mapped chat sessions', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const cwd = path.join(h.temp, 'custom');
  h.cfg.sessionCwd = cwd;
  const sid = await h.ensureSession(key);
  h.api.sessions.list = async () => dshResult({ items: [
    { sessionId: 'unrelated', cwd }, { sessionId: sid, cwd }, { sessionId: 'child', cwd, parentSessionId: sid }
  ] });
  const res = await requestRoute('/api/workspace/reset', {}, null);
  assert.equal(res.status, 200);
  assert.deepEqual(h.calls.cancelled, [sid]);
  assert.deepEqual(h.calls.archived, [sid]);
});

test('reset preserves all state if workspace ownership cannot be established for a mapped session', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const sid = await h.ensureSession(key);
  const cwd = path.join(h.temp, 'state', 'agents');
  const other = path.join(h.temp, 'state', 'inner-agent');
  const ev = plainGroupMessage(70);
  h.recordInbound('group', 456, ev);
  for (const entries of [[], [{ sessionId: sid }], [{ sessionId: sid, cwd: other }],
      [{ sessionId: sid, cwd }, { sessionId: sid, cwd: other }], [{ sessionId: sid, cwd, origin: 'subagent' }]]) {
    h.api.sessions.list = async () => dshResult({ items: [{ sessionId: 'prior', cwd }, ...entries] });
    const res = await requestRoute('/api/workspace/reset', {}, null);
    assert.equal(res.status, 409);
    assert.equal(res.result.ok, false);
    assert.equal(h.state.sessions[key], sid);
    assert.equal(h.getInbox().stats().unprocessed, 1);
    assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
  }
});

test('reset never confirms an archive with an empty or unrelated receipt', async t => {
  for (const value of [{}, { archivedSessionIds: 'wrong' }, { archivedSessionIds: ['other'] }]) {
    const { h, key, requestRoute } = await fixture(t);
    const sid = await h.ensureSession(key);
    const cwd = path.join(h.temp, 'state', 'agents');
    h.api.sessions.list = async () => dshResult({ items: [{ sessionId: sid, cwd }] });
    h.api.workspace.archiveSession = async () => dshResult(value);
    const res = await requestRoute('/api/workspace/reset', {}, null);
    assert.equal(res.status, 503);
    assert.equal(res.result.upstreamConfirmed, false);
    assert.equal(res.result.stoppedCount, 1);
    assert.equal(res.result.archivedCount, 0);
  }
});

test('reset requires positive control receipts and still attempts cancellation when removal fails', async () => {
  const run = async (reply, calls) => NodeApiClient.prototype.stopSessionWork.call({
    async _readSessionQueue() { return ['a', 'b', 'b']; },
    async callUnary(method, args) {
      calls.push(args.itemId ?? method);
      return reply(args.itemId ?? method);
    }
  }, 'chat');
  for (const stage of ['a', 'session/cancel']) {
    for (const bad of [{}, { accepted: false }, { accepted: 'true' }]) {
      const calls = [];
      await assert.rejects(run(op => dshResult(op === stage ? bad : { accepted: true }), calls));
      assert.deepEqual(calls, ['a', 'b', 'session/cancel']);
    }
  }
  const result = await run(op => op === 'a' ? dshResult({ accepted: true }) : {
    result: { ok: false, error: { code: op === 'b' ? 'session/queue-item-not-found' : 'session/not-found' } }
  }, []);
  assert.deepEqual(result, { removed: 1 });
});

test('reset never misreads a malformed unary inbox projection as proof of an empty queue', async () => {
  for (const value of [undefined, {}, { values: [] }, { values: 'invalid' }, { values: { inbox: { renamed: [{ id: 'a' }] } } }]) {
    let fallback = 0;
    const ids = await NodeApiClient.prototype._readSessionQueue.call({
      ensureAuth: async () => {},
      callUnary: async () => dshResult(value),
      _readSessionQueueViaControl: async () => { fallback++; return ['pending']; }
    }, 'chat');
    assert.deepEqual(ids, ['pending']);
    assert.equal(fallback, 1);
  }
});

async function learnerFixture(t, globals = {}, opts = {}) {
  const f = await fixture(t, globals, { config: { slang: { enabled: true, autoResearch: false, extractMinMessages: 1 } }, ...opts });
  const { h, key, requestRoute } = f;
  h.setMode('chat');
  const msg = { text: 'alpha sample', sender: 'fixture', time: 12 };
  h.slangWindows.set(key, [msg]);
  const route = (url, payload = {}, method = 'POST') => requestRoute('/api/slang' + url, payload, null, null, true, method);
  const extract = () => h.queueSlangTask(() => h.runSlangExtraction(key));
  const candidate = async content => {
    const { status, result } = await route('', { content, status: 'candidate' });
    assert.equal(status, 200);
    return result.entry;
  };
  return { ...f, msg, route, extract, candidate };
}

const alphaOutput = '[{"content":"alpha","source_id":1}]';
function learnerReply(h, sessionId, text = alphaOutput, turn = 1) {
  const send = (type, data = {}) => h.handleLearnerEvent(sessionId, { type, data: { turn, ...data } });
  send('turn/start');
  send('assistant/message', { message: { content: [{ type: 'text', text }] } });
  send('turn/end', { reason: { kind: 'completed' } });
}

function replyAfterReceipt(h, output, before = () => {}) {
  h.api.sessions.prompt = async ({ sessionId }) => {
    setImmediate(async () => {
      try { await before(); } finally { learnerReply(h, sessionId, output); }
    });
    return dshResult({ accepted: true });
  };
}

test('learner collects a completed turn before its prompt receipt and does not leak late events', async t => {
  const { h, key, extract } = await learnerFixture(t);
  let registered = false;
  h.api.sessions.prompt = async ({ sessionId }) => {
    registered = h.learnerWaiters.has(sessionId);
    learnerReply(h, sessionId);
    if (!registered) throw new Error('early reply lost');
    return dshResult({ accepted: true });
  };
  await extract();
  assert.ok(registered);
  assert.equal(h.getSlangEntries()[0].content, 'alpha');
  assert.equal(h.slangWindows.get(key).length, 0);
  assert.equal(h.learnerWaiters.size, 0);
  learnerReply(h, h.calls.follows.at(-1), '[]', 2);
  assert.equal(h.learnerWaiters.size, 0);
  assert.equal(h.calls.sent.length, 0);
});

test('learner only consumes the submitted objects and attributes evidence before the 80 message window rolls', async t => {
  const { h, key, extract, msg } = await learnerFixture(t);
  const win = h.slangWindows.get(key);
  while (win.length < 80) win.push({ ...msg, text: 'other', time: win.length + 100 });
  const fresh = { ...msg, text: 'fresh' };
  replyAfterReceipt(h, alphaOutput, () => { win.shift(); win.push(fresh); });
  await extract();
  assert.equal(h.getSlangEntries()[0]?.evidence[0]?.text, msg.text);
  assert.equal(h.slangWindows.get(key).length, 1);
  assert.equal(h.slangWindows.get(key)[0], fresh);
});

test('learner empty success keeps later arrivals and invalid or ungrounded results retain the input', async t => {
  const { h, key, extract, msg } = await learnerFixture(t);
  for (const output of ['bad JSON', '[{}]', '[{"content":"alpha","source_id":"9"}]', '[{"content":"other","source_id":"1"}]']) {
    replyAfterReceipt(h, output);
    await extract();
    assert.equal(h.slangWindows.get(key)[0], msg, output);
    assert.equal(h.getSlangEntries().length, 0);
  }
  const fresh = { ...msg, text: 'fresh' };
  replyAfterReceipt(h, '[]', () => h.slangWindows.get(key).push(fresh));
  await extract();
  assert.equal(h.slangWindows.get(key).length, 1);
  assert.equal(h.slangWindows.get(key)[0], fresh);
});

test('learner refuses unrelated windows and an in-flight extraction cannot repopulate a cleared store', async t => {
  const { h, key, route, extract } = await learnerFixture(t);
  replyAfterReceipt(h, alphaOutput);
  const invalid = await route('/extract', { key: 'group:999' });
  await h.getSlangTask();
  assert.equal(invalid.status, 400);
  assert.equal(h.calls.created.length, 0);
  let clear;
  replyAfterReceipt(h, alphaOutput, async () => { clear = await route('/clear'); });
  await extract();
  assert.equal(clear.status, 200);
  assert.equal(h.getSlangEntries().length, 0);
  assert.equal(h.slangWindows.has(key), false);
});

test('learner blocks guarded restart until receipt and turn, releasing after an uncertain receipt', async t => {
  const { h, key, extract } = await learnerFixture(t);
  let entered, release;
  const start = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  h.api.sessions.prompt = async ({ sessionId }) => {
    learnerReply(h, sessionId);
    entered(sessionId);
    await wait;
    return dshResult({ accepted: false });
  };
  const task = extract();
  const id = await start;
  try { expectRestartBusy(h, 'waiting for learner receipt'); }
  finally { release(); }
  await task;
  assert.equal(h.learnerWaiters.size, 0);
  assert.equal(h.learnerSessions.has(id), false);
  assert.equal(h.slangWindows.get(key).length, 1);
  assert.equal(h.getSlangEntries().length, 0);
  replyAfterReceipt(h, alphaOutput, () => learnerReply(h, id, '[]'));
  await extract();
  assert.equal(h.calls.created.length, 2);
  assert.equal(h.getSlangEntries().length, 1);
});

test('learner research only updates the original unedited batch and requires a meaning', async t => {
  const { h, candidate, route } = await learnerFixture(t);
  const a = await candidate('alpha');
  const b = await candidate('beta');
  const other = await candidate('third');
  const answer = content => ({ content, meaning: 'machine', confirmed: true });
  let override;
  replyAfterReceipt(h, JSON.stringify([answer('alpha'), answer('third'), { content: 'beta', confirmed: true }]),
    async () => { override = await route('/' + a.id + '/confirm', { meaning: 'manual' }); });
  const research = await route('/research', { ids: [a.id, b.id] });
  assert.equal(research.status, 200);
  await h.getSlangTask();
  assert.equal(override.status, 200);
  const get = id => h.getSlangEntries().find(e => e.id === id);
  assert.equal(get(a.id).meaning, 'manual');
  assert.equal(get(other.id).meaning, '');
  assert.equal(get(b.id).lastInferenceCount, 0);
  replyAfterReceipt(h, JSON.stringify([answer('beta'), { ...answer('beta'), meaning: 'duplicate' }]));
  await route('/research', { ids: [b.id] });
  await h.getSlangTask();
  assert.equal(get(b.id).meaning, 'machine');
  assert.equal(get(b.id).status, 'candidate');
  assert.equal(get(b.id).lastInferenceCount, 1);
});

test('learner save failures preserve windows, stored candidates and manual edits across every route', async t => {
  let fail = false;
  const { h, key, extract, candidate, route } = await learnerFixture(t, { saveSlang(_file, entries) {
    if (fail) throw new Error('fixture-disk-full');
    return { entries, dropped: 0 };
  } });
  const { id } = await candidate('beta');
  const current = () => JSON.stringify(h.getSlangEntries());
  const original = current();
  assert.equal((await route('/' + id + '/confirm', { usage: 'must not be visible' })).status, 400);
  assert.equal(current(), original);
  fail = true;
  for (const args of [
    ['', { content: 'delta' }], ['/' + id, { meaning: 'lost' }, 'PATCH'],
    ['/' + id + '/confirm', { meaning: 'lost' }], ['/' + id + '/reject'],
    ['/batch-reject', { ids: [id] }], ['/batch-delete', { ids: [id] }],
    ['/batch-delete', { status: 'candidate' }], ['/' + id, {}, 'DELETE'], ['/clear']
  ]) {
    const res = await route(...args);
    assert.equal(res.status, 503, args[0]);
    assert.equal(res.result.ok, false);
    assert.equal(current(), original);
    assert.equal(h.slangWindows.get(key).length, 1);
  }
  replyAfterReceipt(h, alphaOutput);
  await extract();
  assert.equal(current(), original);
  assert.equal(h.slangWindows.get(key).length, 1);
  fail = false;
  await extract();
  assert.equal(h.getSlangEntries().length, 2);
  assert.equal(h.slangWindows.get(key).length, 0);
});

test('learner retires an interrupted session on startup and never recycles a timed-out pending receipt', async t => {
  let fire, entered, release;
  const start = new Promise(resolve => { entered = resolve; });
  const receipt = new Promise(resolve => { release = resolve; });
  const { h, key, extract } = await learnerFixture(t, {
    setTimeout(fn, ms) {
      if (ms === 120000) { fire = fn; return { unref() {} }; }
      return setTimeout(fn, ms).unref();
    }
  }, { files: { 'state/slang-session.json': { preset: 'qq-chat', sessionId: 'interrupted', inFlight: true } } });
  const sessionFile = path.join(h.temp, 'state', 'slang-session.json');
  h.api.sessions.prompt = async ({ sessionId }) => {
    entered(sessionId);
    await receipt;
    return dshResult({ accepted: true });
  };
  const task = extract();
  const submitted = await start;
  try {
    assert.notEqual(submitted, 'interrupted');
    assert.equal(h.calls.follows.includes('interrupted'), false);
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).inFlight, true);
    assert.equal(typeof fire, 'function');
    fire();
    await task;
  } finally { release(); }
  learnerReply(h, submitted);
  assert.equal(h.slangWindows.get(key).length, 1);
  assert.equal(h.learnerSessions.size + h.learnerWaiters.size, 0);
  replyAfterReceipt(h, alphaOutput);
  await extract();
  const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.notEqual(saved.sessionId, submitted);
  assert.ok(!saved.inFlight);
  assert.equal(h.getSlangEntries().length, 1);
});

test('learner never consumes a stale result across overlapping turns, mode loss or a replaced window', async t => {
  const { h, key, extract, msg, route } = await learnerFixture(t);
  h.setModePending();
  assert.equal((await route('/extract', { key })).status, 503);
  await extract();
  assert.equal(h.calls.created.length, 0);
  h.setMode('chat');
  h.api.sessions.prompt = async ({ sessionId }) => {
    h.handleLearnerEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
    learnerReply(h, sessionId, alphaOutput, 2);
    return dshResult({ accepted: true });
  };
  await extract();
  assert.equal(h.getSlangEntries().length, 0);
  assert.equal(h.learnerWaiters.size, 0);
  const next = [{ ...msg, text: 'next' }];
  replyAfterReceipt(h, alphaOutput, () => h.slangWindows.set(key, next));
  await extract();
  assert.equal(h.getSlangEntries().length, 0);
  assert.equal(h.slangWindows.get(key), next);
  replyAfterReceipt(h, '[{"content":"next","source_id":1}]', () => h.setMode('closed-agent'));
  await extract();
  assert.equal(h.getSlangEntries().length, 0);
  assert.equal(h.slangWindows.get(key), next);
});

test('learner successful storage precedes submission quota, candidate counts and batch confirmation', async t => {
  let fail = false;
  const { h, key, requestRoute, candidate, route } = await learnerFixture(t, { saveSlang(_file, entries) {
    if (fail) throw new Error('fixture failure');
    return { entries, dropped: 0 };
  } });
  const { id } = await candidate('beta');
  const { status } = await route('/' + id, { meaning: 'manual' }, 'PATCH');
  assert.equal(status, 200);
  const submit = content => requestRoute('/api/simulation/slang/submit', { key, content, context: 'sample' }, null);
  fail = true;
  assert.equal((await route('/batch-confirm', { ids: [id] })).status, 503);
  assert.equal(h.getSlangEntries()[0].status, 'candidate');
  assert.equal((await submit('beta')).status, 503);
  assert.equal((await submit('gamma')).status, 503);
  assert.equal(h.getSlangEntries().length, 1);
  assert.equal(h.getSlangEntries()[0].count, 1);
  fail = false;
  assert.equal((await submit('beta')).status, 200);
  assert.equal(h.getSlangEntries()[0].count, 2);
  assert.equal((await submit('gamma')).status, 200);
  assert.equal((await submit('fourth')).status, 429);
});

test('learner blocks clipped duplicates and stores only normalized manual state and non-stale research', async t => {
  const { h, route, candidate } = await learnerFixture(t);
  const { id } = await candidate('alpha');
  const endpoint = '/' + id;
  assert.equal((await route('', { content: 'x'.repeat(80) })).status, 400);
  assert.equal((await route(endpoint, { content: 'x'.repeat(80) }, 'PATCH')).status, 400);
  const patch = await route(endpoint, { usage: 'value'.repeat(500) }, 'PATCH');
  assert.equal(patch.status, 200);
  assert.equal(patch.result.entry.usage, h.getSlangEntries()[0].usage);
  const answer = JSON.stringify([{ content: 'alpha', meaning: 'new', confirmed: true }]);
  let edit;
  replyAfterReceipt(h, answer, async () => { edit = await route(endpoint, { meaning: 'manual' }, 'PATCH'); });
  await route('/research', { ids: [id] });
  await h.getSlangTask();
  assert.equal(edit.status, 200);
  assert.equal(h.getSlangEntries()[0].meaning, 'manual');
  assert.equal(h.getSlangEntries()[0].research, null);
  const persisted = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'slang.json'), 'utf8'));
  assert.equal(JSON.stringify(persisted), JSON.stringify(h.getSlangEntries()));
});

test('learner damaged storage stays read-only, keeps valid rows visible and never rewrites the original', async t => {
  const beta = { id: 'b', content: 'beta', meaning: 'fixture', status: 'candidate' };
  for (const [text, visible] of [
    [' \n', 0], ['[', 0], [JSON.stringify([beta, null]), 1],
    [JSON.stringify([beta, { id: 'b', content: 'duplicate' }]), 1],
    [JSON.stringify([beta, { id: 'two', content: 'beta' }]), 1],
    [JSON.stringify([beta, { id: 'wrong', content: { text: 'broken' } }]), 1]
  ]) {
    const { h, route, extract } = await learnerFixture(t, {}, { files: { 'state/slang.json': text } });
    const get = await route('', {}, 'GET');
    assert.equal(get.result.writable, false);
    assert.equal(get.result.entries.length, visible);
    assert.equal(h.getSlangEntries().length, 0, 'recovered entries are console-only');
    if (visible) {
      assert.equal(get.result.entries[0].content, 'beta');
      assert.equal((await route('/b', { content: 'changed' }, 'PATCH')).status, 503);
      assert.equal((await route('/b', {}, 'DELETE')).status, 503);
      assert.equal((await route('/b/confirm', { meaning: 'ok' })).status, 503);
      assert.equal((await route('/b/reject')).status, 503);
    }
    assert.equal((await route('', { content: 'new' })).result.ok, false);
    assert.equal((await route('/clear')).result.ok, false);
    await extract();
    assert.equal(h.calls.created.length, 0);
    assert.equal(fs.readFileSync(path.join(h.temp, 'state', 'slang.json'), 'utf8'), text);
  }
  const good = await learnerFixture(t, {}, { files: { 'state/slang.json': '\uFEFF[]' } });
  assert.equal((await good.route('', { content: 'new' })).status, 200);
});

function unreadSnapshot(count, start = 1) {
  const messages = Array.from({ length: count }, (_, i) => ({
    seq: start + i, messageId: String(1000 + i), text: 'message ' + i, time: 2000 + i, isSelf: false
  }));
  return { unread: messages, recentMessages: messages, lastUnreadSeq: start + count - 1, lastReadThroughSeq: start - 1 };
}

async function restoreConversation(t, row, marker = false, config = {}) {
  const filename = 'state/' + conversationFile;
  const markerFile = 'state/backlog-drained-2026-10-23.json';
  const snapshot = { conversations: { 'group:456': row } };
  const files = { [filename]: snapshot };
  if (marker) files[markerFile] = { drained: 0 };
  const f = await fixture(t, {}, { files, config });
  const read = () => JSON.parse(fs.readFileSync(path.join(f.h.temp, filename), 'utf8'));
  return { ...f, read, snapshot, markerFile: path.join(f.h.temp, markerFile) };
}

test('unread restore preserves the original cursor and pending messages without a migration sentinel', async t => {
  const original = unreadSnapshot(4, 17);
  const { h, key, st, read, markerFile } = await restoreConversation(t, original);
  assert.equal(st.lastReadThroughSeq, 16);
  assert.deepEqual(Array.from(st.unread, row => row.seq), [17, 18, 19, 20]);
  assert.deepEqual(read().conversations[key].unread, original.unread);
  assert.equal(fs.existsSync(markerFile), false);
  assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
});

test('unread restore honors configured windows beyond 100 unread and 200 recent across a second load', async t => {
  const cfg = { simulation: { context: { recentLimit: 260, unreadLimit: 240 } } };
  const row = unreadSnapshot(230);
  const first = await restoreConversation(t, row, true, cfg);
  assert.equal(first.read().conversations[first.key].unread.length, 230);
  assert.equal(first.read().conversations[first.key].recentMessages.length, 230);
  const { key, st, requestRoute, read } = await restoreConversation(t, first.read().conversations[first.key], false, cfg);
  assert.equal(st.unread.length, 230);
  const page = after => requestRoute('/api/simulation/unread?key=' + key + '&afterSeq=' + after + '&limit=100', {}, true, null, true, 'GET');
  const mark = throughSeq => requestRoute('/api/simulation/mark-read', { key, throughSeq });
  st.wakeConfig.mode = 'active';
  const tail = await page(200);
  assert.equal(tail.result.readThroughSeq, 0);
  assert.equal((await mark(230)).status, 400);
  assert.equal((await page(0)).result.readThroughSeq, 100);
  assert.equal((await mark(100)).result.markedCount, 100);
  assert.equal(read().conversations[key].unread.length, 130);
  assert.equal((await page(100)).result.readThroughSeq, 230);
  assert.equal((await mark(230)).result.markedCount, 130);
  assert.equal(read().conversations[key].unread.length, 0);
});

test('unread restore does not truncate snapshots just because the next run has a smaller buffer', async t => {
  const prior = unreadSnapshot(222, 10);
  const { key, read } = await restoreConversation(t, prior, true);
  assert.deepEqual(read().conversations[key].recentMessages, prior.recentMessages);
  assert.deepEqual(read().conversations[key].unread, prior.unread);
});

test('unread restore treats invalid or contradictory persisted cursors as damage, never a read receipt', async t => {
  const base = unreadSnapshot(2);
  for (const bad of [
    { unread: [null] }, { recentMessages: [false] }, { lastReadThroughSeq: 1 },
    { lastReadThroughSeq: -1 }, { lastUnreadSeq: -2 }, { lastUnreadSeq: 1 },
    { lastUnreadSeq: 2.5 }, { lastUnreadSeq: Number.MAX_SAFE_INTEGER + 1 },
    { unread: [{ seq: 1 }, { seq: 1 }] }, { unread: [{ seq: 2 }, { seq: 1 }] }
  ]) {
    const { h, snapshot, read } = await restoreConversation(t, { ...base, ...bad }, true);
    assert.equal(h.prepareGuardedRestart(), false);
    assert.deepEqual(read(), snapshot);
  }
});

test('unread restore maps legacy unnumbered messages once and preserves any existing sequence floor', async t => {
  for (const floor of [0, 40]) {
    const row = { unread: [{ text: 'first' }, { text: 'second' }], lastReadThroughSeq: floor };
    if (floor) row.lastUnreadSeq = floor + 2;
    const { st, key, read, requestRoute } = await restoreConversation(t, row, true);
    assert.deepEqual(Array.from(st.unread, msg => msg.seq), [floor + 1, floor + 2]);
    assert.equal(st.lastUnreadSeq, floor + 2);
    const response = await requestRoute('/api/simulation/unread?key=' + key + '&afterSeq=0', {}, true, null, true, 'GET');
    assert.equal(response.result.readThroughSeq, floor + 2);
    const restored = await restoreConversation(t, read().conversations[key]);
    assert.equal(restored.st.modelSeenSeqs.size, 0);
    assert.deepEqual(Array.from(restored.st.unread, msg => msg.seq), [floor + 1, floor + 2]);
  }
});

test('unread remote inspection must not let the target acknowledge messages it never saw', async t => {
  for (const route of ['unread', 'recent']) {
    const { h, key, requestRoute, st } = await fixture(t);
    Object.assign(st, unreadSnapshot(2));
    st.wakeConfig.mode = 'active';
    const owner = h.getSimulationState('private:123');
    const get = agent => requestRoute('/api/simulation/' + route + '?key=' + key, {}, agent, null, true, 'GET');
    const remote = await get(owner);
    assert.equal(remote.status, 200);
    assert.equal(remote.result.messages.length, 2);
    assert.equal(remote.result.readThroughSeq, 0);
    assert.equal(st.modelSeenSeqs.size, 0);
    const mark = () => requestRoute('/api/simulation/mark-read', { key, throughSeq: 2 });
    assert.equal((await mark()).status, 400);
    assert.equal((await get(true)).result.readThroughSeq, 2);
    assert.equal((await mark()).result.markedCount, 2);
  }
});

test('unread poke commits before eviction, fails without changing state and keeps a stable delayed reference', async t => {
  let fail = false;
  const { h, st, key } = await fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (fail && data?.conversations) throw Error('simulated storage failure');
      return atomicWriteJson(file, data, ...args);
    }
  });
  Object.assign(st, unreadSnapshot(1), { lastIncomingAt: 42, preSleepWaitAccumMs: 123 });
  const original = st.unread[0];
  h.cfg.simulation.context = { ...h.cfg.simulation.context, recentLimit: 1, unreadLimit: 1 };
  const append = () => h.appendSimulationPoke(key, { sender: 'fixture', userId: '22', targetIsSelf: true });
  fail = true;
  assert.throws(append, e => e.code === 'INBOX_STATE_WRITE');
  assert.equal(st.lastUnreadSeq, 1);
  assert.equal(st.lastIncomingAt, 42);
  assert.equal(st.preSleepWaitAccumMs, 123);
  assert.equal(st.unread[0], original);
  assert.equal(st.recentMessages[0], original);
  fail = false;
  const poke = append();
  assert.equal(poke.seq, 2);
  assert.ok(poke.ref);
  const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', conversationFile), 'utf8')).conversations[key];
  assert.equal(saved.unread[0].ref, poke.ref);
  assert.equal(saved.recentMessages[0].ref, poke.ref);
  assert.equal(saved.unread.length, 1);
});

function savedDeliveryFiles(h) {
  const backup = (h.getOutbox() ?? h.getJobQueue()).db.backupTo(path.join(h.temp, 'fixture-recovery'), 'snapshot', {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
  });
  const sessions = path.join(h.temp, 'state', 'sessions.json');
  return {
    ...(fs.existsSync(sessions) ? { 'state/sessions.json': fs.readFileSync(sessions, 'utf8') } : {}),
    ['state/' + conversationFile]: fs.readFileSync(path.join(h.temp, 'state', conversationFile), 'utf8'),
    'state/db/bridge.db': fs.readFileSync(backup)
  };
}

async function stageDelayedReply(t, globals) {
  const f = await fixture(t, globals);
  const { h, key, st, requestRoute } = f;
  h.appendSimulationPoke(key, { sender: 'old', userId: '22', targetIsSelf: true });
  const page = await requestRoute('/api/simulation/unread?key=' + key, {}, true, null, true, 'GET');
  assert.equal(page.result.readThroughSeq, 1);
  const body = { key, messages: ['fixture reply'] };
  const queued = await requestRoute('/api/simulation/send-message', body, true, 'snapshot1');
  assert.equal(queued.status, 409);
  assert.equal(queued.result.queued, 1);
  const batch = 'reply:' + key + ':snapshot1';
  assert.equal(h.getOutbox().findByDedupe(batch + '#0').payload.ack.ref, st.unread[0].ref);
  h.appendSimulationPoke(key, { sender: 'new', userId: '33', targetIsSelf: false });
  return { ...f, batch, body };
}

test('unread fresh database restoration delivers a queued part once and only closes its original prefix', async t => {
  const first = await stageDelayedReply(t);
  const { batch, body } = first;
  const { h, st, requestRoute } = await fixture(t, {}, { files: savedDeliveryFiles(first.h) });
  const box = h.getOutbox();
  h.setMode('chat');
  h.setModePending();
  h.setSnowlumaConnected(true);
  box.recover();
  await box.drain();
  assert.equal(box.stats().pending, 1);
  assert.equal(st.unread.length, 2);
  assert.equal(h.calls.http.length, 0);
  h.setMode('simulation');
  await box.drain();
  assert.equal(box.findByDedupe(batch + '#0').state, 'sent');
  assert.equal(h.calls.http.length, 1);
  assert.equal(st.unread.length, 1);
  assert.equal(st.unread[0].seq, 2);
  const replay = await requestRoute('/api/simulation/send-message', body, true, 'snapshot1');
  assert.equal(replay.status, 200);
  assert.equal(replay.result.duplicate, true);
  assert.equal(h.calls.http.length, 1);
  const last = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  assert.equal(last.st.lastReadThroughSeq, 1);
  assert.equal(last.st.unread.length, 1);
  assert.equal(last.st.unread[0].seq, 2);
  assert.equal(last.h.getOutbox().stats().pending, 0);
});

test('unread local receipt recovery waits for verified policy, works offline and never resubmits', async t => {
  let refuse = false;
  const first = await stageDelayedReply(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (refuse && data?.conversations) throw new Error('interrupted state save');
      return atomicWriteJson(file, data, ...args);
    }
  });
  refuse = true;
  first.h.setSnowlumaConnected(true);
  await first.h.getOutbox().drain();
  assert.equal(first.h.calls.http.length, 1);
  assert.equal(first.h.getOutbox().needsReplyUpdate(first.batch), true);
  const files = savedDeliveryFiles(first.h);
  for (const sameMode of [true, false]) {
    const { h, st } = await fixture(t, {}, { files });
    const box = h.getOutbox();
    h.setMode('chat');
    h.setModePending();
    box.recover();
    await box.drain();
    assert.equal(box.needsReplyUpdate(first.batch), true, 'temporary boot mode discarded the receipt');
    assert.equal(st.unread.length, 2);
    h.setMode(sameMode ? 'simulation' : 'chat');
    await box.drain();
    assert.equal(box.needsReplyUpdate(first.batch), false);
    assert.equal(st.unread.length, sameMode ? 1 : 2);
    assert.equal(st.lastReadThroughSeq, sameMode ? 1 : 0);
    h.setSnowlumaConnected(true);
    box.recover();
    await box.drain();
    assert.equal(h.calls.http.length + h.calls.sent.length, 0);
    assert.equal(box.stats().byState.sent, 1);
    assert.equal(st.unread.at(-1).seq, 2);
  }
});

test('reset delivery cancels only the selected pending chat even without a DSH mapping, never reminders', async t => {
  for (const scope of ['session', 'simulation', 'workspace']) {
    const { h, key, requestRoute, batch } = await stageDelayedReply(t);
    assert.equal(h.state.sessions[key], undefined);
    const box = h.getOutbox();
    const other = 'private:123';
    await h.sendToQQ(other, 'other chat');
    const otherId = box.list({}).find(row => row.key === other).id;
    const reminder = box.enqueue({ key, kind: 'reminder', dedupeKey: 'reminder:independent#0',
      payload: { reminderId: 'independent' }, notBefore: Date.now() + 600000 });
    const ambiguous = box.enqueue({ key, kind: 'text', payload: { text: 'ambiguous' } });
    box.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", ambiguous.id);
    h.api.sessions.list = async () => dshResult({ items: [] });
    const res = await requestRoute('/api/' + scope + '/reset', { key }, null);
    assert.equal(res.status, 200, scope);
    assert.equal(box.findByDedupe(batch + '#0').state, 'cancelled');
    assert.equal(box.get(otherId).state, scope === 'workspace' ? 'cancelled' : 'pending');
    assert.equal(box.get(reminder.id).state, 'pending');
    assert.equal(box.get(ambiguous.id).state, 'uncertain');
    const restored = await fixture(t, {}, { files: savedDeliveryFiles(h) });
    restored.h.setSnowlumaConnected(true);
    await restored.h.getOutbox().drain();
    assert.equal(restored.h.calls.http.length, 0);
    assert.equal(restored.h.calls.sent.length, scope === 'workspace' ? 0 : 1);
    assert.equal(restored.h.getOutbox().get(reminder.id).state, 'pending');
  }
});

test('reset delivery rolls back queue cancellation and keeps mappings when SQLite refuses a write', async t => {
  const { h, key, requestRoute, batch, st } = await stageDelayedReply(t);
  const box = h.getOutbox();
  const inbox = h.getInbox();
  const event = inbox.record({ key, kind: 'group', messageId: 'guarded', payload: { message_id: 'guarded' } });
  h.state.sessions[key] = 'before-reset';
  box.db.exec("CREATE TRIGGER block_cleanup BEFORE UPDATE OF state ON outbox WHEN NEW.state='cancelled' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  const response = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(response.status, 503);
  assert.equal(response.result.ok, false);
  assert.equal(h.getSimulationState(key), st);
  assert.equal(h.state.sessions[key], 'before-reset');
  assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
  assert.equal(inbox.isProcessed(event.id), false);
  assert.equal(box.findByDedupe(batch + '#0').state, 'pending');
});

test('reset delivery refuses an actively claimed chat and cannot race a new request past it', async t => {
  const { h, key, requestRoute, batch, st } = await stageDelayedReply(t);
  const box = h.getOutbox();
  let signal, release;
  const started = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const send = box.deliver;
  box.deliver = async (...args) => { signal(); await gate; return send(...args); };
  h.setSnowlumaConnected(true);
  const draining = box.drain();
  await started;
  try {
    assert.equal(box.findByDedupe(batch + '#0').state, 'sending');
    const res = await requestRoute('/api/session/reset', { key }, null);
    assert.equal(res.status, 409);
    assert.equal(h.getSimulationState(key), st);
  } finally { release(); await draining; }
  assert.equal(st.unread.length, 1);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
  assert.equal(h.calls.http.length, 1);
});

test('reset delivery fences an unmapped quote lookup before it can enqueue into the replacement chat', async t => {
  const { h, key, st, requestRoute } = await fixture(t);
  st.recentMessages = [{ seq: 818, messageId: '909', text: 'before reset' }];
  let reset;
  h.bot.getMessage = async () => {
    reset = await requestRoute('/api/session/reset', { key }, null);
    h.getSimulationState(key);
    return null;
  };
  const response = await requestRoute('/api/simulation/send-message',
    { key, messages: ['old'], replyToMessageId: '818' }, true, 'beforeReset');
  assert.equal(reset.status, 200);
  assert.equal(response.status, 409);
  assert.equal(response.result.queued, 0);
  assert.equal(h.getOutbox().list({}).length, 0);
  assert.equal(h.calls.http.length, 0);
});

test('reset delivery also fences a running inbound lookup when the durable inbox is disabled', async t => {
  const { h, st, key, requestRoute } = await fixture(t, {}, { config: { storage: { inboxEnabled: false } } });
  h.simulation.paused = true;
  let reset;
  h.bot.getMessage = async () => {
    if (!reset) reset = await requestRoute('/api/session/reset', { key }, null);
    return null;
  };
  const event = { self_id: 999, group_id: 456, user_id: 22, message_id: 1234,
    message: [{ type: 'reply', data: { id: '901' } }, { type: 'text', data: { text: 'old' } }], sender: { nickname: 'fixture' } };
  const record = h.recordInbound('group', 456, event);
  assert.equal(record, null);
  await h.processInbound('group', 456, event, record);
  assert.equal(reset.status, 200);
  const current = h.getSimulationState(key);
  assert.notEqual(current, st);
  assert.equal(current.unread.length, 0);
  assert.equal(current.recentMessages.length, 0);
  assert.equal(h.calls.prompts.length, 0);
});

test('reset delivery preserves new queued text and its generation across session JSON and SQLite restoration', async t => {
  const { h, key, requestRoute, batch } = await stageDelayedReply(t);
  const box = h.getOutbox();
  const oldGuard = box.findByDedupe(batch + '#0').payload.guardId;
  const reset = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(reset.status, 200);
  const newer = h.getSimulationState(key);
  const payload = { key, messages: ['new reply'] };
  const receipt = await requestRoute('/api/simulation/send-message', payload, newer, 'snapshot2');
  assert.equal(receipt.result.queued, 1);
  const next = 'reply:' + key + ':snapshot2#0';
  const current = box.findByDedupe(next);
  assert.notEqual(current.payload.guardId, oldGuard);
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  const after = restored.h.getOutbox();
  restored.h.setSnowlumaConnected(true);
  await after.drain();
  assert.equal(after.findByDedupe(batch + '#0').state, 'cancelled');
  assert.equal(after.findByDedupe(next).state, 'sent');
  assert.equal(restored.h.calls.http.length, 1);
  assert.equal((await restored.requestRoute('/api/simulation/send-message', payload, true, 'snapshot2')).result.duplicate, true);
  assert.equal(restored.h.calls.http.length, 1);
});

test('reset delivery bulk rollback keeps every conversation when a later send is claimed', async t => {
  const f = await stageDelayedReply(t);
  const { h, key, requestRoute, batch, st } = f;
  const second = 'private:123';
  const other = h.getSimulationState(second);
  const box = h.getOutbox();
  const row = box.enqueue({ key: second, kind: 'text', payload: { text: 'fixture' } });
  box.db.run("UPDATE outbox SET state='sending' WHERE id=?", row.id);
  const res = await requestRoute('/api/simulation/reset', {}, null);
  assert.equal(res.status, 409);
  assert.equal(box.findByDedupe(batch + '#0').state, 'pending');
  assert.equal(box.get(row.id).state, 'sending');
  assert.equal(h.getSimulationState(key), st);
  assert.equal(h.getSimulationState(second), other);
});

test('unread restored window can extend a very high floor without advancing over an unseen message', async t => {
  const row = unreadSnapshot(3, 10000001);
  row.lastReadThroughSeq = 0;
  const { key, requestRoute, st } = await restoreConversation(t, row);
  const read = after => requestRoute('/api/simulation/unread?key=' + key + '&limit=1&afterSeq=' + after, {}, true, null, true, 'GET');
  assert.equal((await read(10000002)).result.readThroughSeq, 10000000);
  assert.equal((await read(0)).result.readThroughSeq, 10000001);
  assert.equal((await read(10000001)).result.readThroughSeq, 10000003);
  assert.equal(st.unread.length, 3);
  assert.equal(st.lastReadThroughSeq, 0);
});

test('foreground read recovery is local only, survives a backup and cannot cross a changed cursor or policy', async t => {
  let refuse = false;
  const globals = {
    coreAtomicWriteJson(file, data, ...args) {
      if (refuse && data?.conversations) throw new Error('conversation save refused');
      return atomicWriteJson(file, data, ...args);
    }
  };
  const { h, key, st } = await fixture(t, globals);
  h.appendSimulationPoke(key, { sender: 'first', userId: '22', targetIsSelf: true });
  h.appendSimulationPoke(key, { sender: 'later', userId: '33', targetIsSelf: false });
  const offered = { through: 1, cursor: st.unread[0], guardId: h.captureSendGuard(key).stamp };
  refuse = true;
  h.persistToolRead(key, st, offered);
  const count = box => box.db.get("SELECT count(*) n FROM meta WHERE key GLOB 'outbox-read:*'").n;
  assert.equal(count(h.getOutbox()), 1);
  assert.equal(st.unread.length, 2);
  const files = savedDeliveryFiles(h);
  for (const change of ['none', 'mode', 'cursor', 'generation']) {
    refuse = false;
    const copy = await fixture(t, globals, { files });
    const box = copy.h.getOutbox();
    let now = Date.now();
    box.now = () => now;
    copy.h.setMode('chat');
    copy.h.setModePending();
    box.recover();
    await box.drain();
    assert.equal(count(box), 1);
    copy.h.setMode(change === 'mode' ? 'chat' : 'simulation');
    if (change === 'cursor') copy.st.unread[0].ref = 'replacement';
    if (change === 'generation') copy.h.state.deliveryEpochs = { [key]: 'different' };
    if (change === 'none') {
      refuse = true;
      await box.drain();
      assert.equal(count(box), 1);
      assert.equal(copy.st.unread.length, 2);
      refuse = false;
      now += 60001;
    }
    await box.drain();
    assert.equal(count(box), 0);
    assert.equal(copy.st.lastReadThroughSeq, change === 'none' ? 1 : 0);
    assert.equal(copy.st.unread.length, change === 'none' ? 1 : 2);
    assert.equal(copy.st.unread.at(-1).seq, 2);
    box.recover();
    await box.drain();
    assert.equal(copy.h.calls.http.length + copy.h.calls.sent.length, 0);
    assert.equal(box.db.get('SELECT count(*) n FROM outbox').n, 0);
    if (change === 'none') {
      const restored = await fixture(t, {}, { files: savedDeliveryFiles(copy.h) });
      assert.equal(restored.st.lastReadThroughSeq, 1);
      assert.equal(restored.st.unread[0].seq, 2);
    }
  }
});

test('reset delivery refuses direct chat during the transport call without locking unrelated conversations', async t => {
  let signal, release, calls = 0;
  const started = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const { h, st, key, requestRoute } = await fixture(t, {
    fetch: async () => {
      calls++;
      signal();
      await gate;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 42 } }) };
    }
  }, { config: { storage: { outboxEnabled: false } } });
  assert.ok(!h.getOutbox());
  h.setSnowlumaConnected(true);
  const sent = requestRoute('/api/simulation/send-message', { key, messages: ['one'] }, true, 'direct01');
  try {
    await Promise.race([started, sent]);
    assert.equal(calls, 1);
    h.getSimulationState('private:123');
    h.api.sessions.list = async () => dshResult({ items: [] });
    assert.equal((await requestRoute('/api/session/reset', { key: 'private:123' }, null)).status, 200);
    assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 409);
    assert.equal((await requestRoute('/api/workspace/reset', {}, null)).status, 409);
    assert.equal(h.getSimulationState(key), st);
  } finally { release(); await sent; }
  assert.equal((await sent).status, 200);
  assert.equal(calls, 1);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
});

async function interruptedChatReset(t, failure, scope = 'session', storage = true) {
  let deny = false;
  const other = 'private:123';
  const f = await fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      const name = path.basename(file);
      if (deny && failure === 'omit:' + name) return;
      if (deny && [conversationFile, 'sessions.json'].includes(name)
          && (failure === 'both' || failure === name)) throw new Error('fixture reset interrupted');
      return atomicWriteJson(file, data, ...args);
    }
  }, { config: { storage: { enabled: storage } } });
  const { h, st, key, requestRoute } = f;
  const old = await h.ensureSession(key);
  const retained = await h.ensureSession(other);
  h.appendSimulationPoke(key, { sender: 'old', userId: '22', targetIsSelf: true });
  h.appendSimulationPoke(other, { sender: 'keep', userId: '44', targetIsSelf: true });
  assert.equal(h.prepareGuardedRestart(), true);
  const otherToken = h.getSimulationState(other).agentToken;
  if (storage) {
    await h.sendToQQ(key, 'before reset', { dedupeKey: 'retired-text' });
    assert.equal(h.getOutbox().stats().pending, 1);
  }
  h.api.sessions.list = async () => dshResult({ items: [old, retained].map(sessionId => ({
    sessionId, cwd: path.join(h.temp, 'state', 'agents')
  })) });
  deny = true;
  const res = await requestRoute('/api/' + scope + '/reset', { key }, null);
  assert.equal(res.status, 503);
  assert.equal(res.result.saved, false);
  assert.equal(res.result.upstreamConfirmed, true);
  assert.equal(h.state.sessions[key], undefined);
  assert.ok(h.state.deliveryEpochs?.[key] || h.state.deliveryEpochs?.['*']);
  const files = storage ? savedDeliveryFiles(h) : Object.fromEntries(
    ['sessions.json', conversationFile, 'session-reset.json']
      .filter(name => fs.existsSync(path.join(h.temp, 'state', name)))
      .map(name => ['state/' + name, fs.readFileSync(path.join(h.temp, 'state', name), 'utf8')]));
  deny = false;
  return { ...f, files, other, retained, otherToken, oldToken: st.agentToken };
}

for (const failure of ['sessions.json', conversationFile, 'both']) {
  test('reset journal restores exactly the selected chat after interruption at ' + failure, async t => {
    const first = await interruptedChatReset(t, failure);
    const { files, key, other, retained, otherToken, oldToken } = first;
    const { h, st } = await fixture(t, {}, { files });
    assert.equal(h.state.sessions[key], undefined, 'retired session restored');
    assert.equal(st.unread.length, 0, 'retired unread restored');
    assert.notEqual(st.agentToken, oldToken, 'retired capability restored');
    assert.equal(h.state.deliveryEpochs[key], first.h.state.deliveryEpochs[key]);
    assert.equal(h.state.sessions[other], retained);
    assert.equal(h.getSimulationState(other).agentToken, otherToken);
    assert.equal(h.getSimulationState(other).unread.length, 1);
    assert.equal(h.getOutbox().stats().byState.cancelled, 1);
    h.setSnowlumaConnected(true);
    await h.getOutbox().drain();
    assert.equal(h.calls.http.length + h.calls.sent.length + h.calls.archived.length + h.calls.cancelled.length, 0);
    assert.equal(h.prepareGuardedRestart(), true);
    const last = await fixture(t, {}, { files: savedDeliveryFiles(h) });
    assert.equal(last.h.state.sessions[other], retained);
    assert.equal(last.h.state.sessions[key], undefined);
    assert.equal(last.st.unread.length, 0);
  });
}

test('reset journal protects both bulk scopes against restoration of retired rows', async t => {
  for (const scope of ['simulation', 'workspace']) {
    const { files, key, other } = await interruptedChatReset(t, 'both', scope);
    const { h, st } = await fixture(t, {}, { files });
    assert.equal(h.state.sessions[key], undefined);
    assert.equal(h.state.sessions[other], undefined);
    assert.equal(st.unread.length + h.getSimulationState(other).unread.length, 0);
    assert.equal(h.getOutbox().stats().byState.cancelled, 1);
  }
});

test('reset journal protects JSON-only installations after a partial save', async t => {
  const { files, key, other, retained } = await interruptedChatReset(t, conversationFile, 'session', false);
  const { h, st } = await fixture(t, {}, { files, config: { storage: { enabled: false } } });
  assert.equal(st.unread.length, 0);
  assert.equal(h.state.sessions[key], undefined);
  assert.equal(h.state.sessions[other], retained);
  assert.equal(h.getSimulationState(other).unread.length, 1);
  assert.equal(fs.existsSync(path.join(h.temp, 'state', 'session-reset.json')), false);
});

test('reset journal survives a second interruption without replaying the first file or external cleanup', async t => {
  const { files, key } = await interruptedChatReset(t, 'both');
  const capture = {};
  await assert.rejects(fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (path.basename(file) === conversationFile) throw new Error('second interrupted write');
      if (path.basename(file) === 'sessions.json') capture.sessions = JSON.stringify(data);
      return atomicWriteJson(file, data, ...args);
    }
  }, { files }), error => error.code === 'STORAGE_BOOT');
  assert.ok(capture.sessions);
  let sessionWrites = 0;
  const restored = await fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (path.basename(file) === 'sessions.json') sessionWrites++;
      return atomicWriteJson(file, data, ...args);
    }
  }, { files: { ...files, 'state/sessions.json': capture.sessions } });
  assert.equal(sessionWrites, 0);
  assert.equal(restored.st.unread.length, 0);
  assert.equal(restored.h.state.sessions[key], undefined);
  assert.equal(restored.h.calls.cancelled.length + restored.h.calls.archived.length, 0);
});

test('reset journal verifies both original fingerprints before writing either file', async t => {
  const { files } = await interruptedChatReset(t, 'both');
  for (const name of ['sessions.json', conversationFile]) {
    const target = 'state/' + name;
    const value = JSON.parse(files[target]);
    value.externalEdit = true;
    const writes = [];
    await assert.rejects(fixture(t, {
      coreAtomicWriteJson(file, data, ...args) {
        if ([conversationFile, 'sessions.json'].includes(path.basename(file))) writes.push(file);
        return atomicWriteJson(file, data, ...args);
      }
    }, { files: { ...files, [target]: value } }), error => error.code === 'STORAGE_BOOT');
    assert.equal(writes.length, 0);
  }
});

test('reset journal preserves a replacement conversation saved after an earlier failed write', async t => {
  const first = await interruptedChatReset(t, 'both');
  const { h, key } = first;
  const next = await h.ensureSession(key);
  h.appendSimulationPoke(key, { sender: 'new', userId: '55', targetIsSelf: true });
  const fresh = h.getSimulationState(key);
  const { h: resumed, st } = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  assert.equal(resumed.state.sessions[key], next);
  assert.equal(st.agentToken, fresh.agentToken);
  assert.equal(st.unread[0].ref, fresh.unread[0].ref);
  assert.equal(st.unread.length, 1);
  assert.equal(resumed.getOutbox().db.get("SELECT 1 FROM meta WHERE key='pending-chat-reset'"), undefined);
});

test('reset journal rejects journal write failures atomically before touching either queue or the mirror', async t => {
  const { h, key, st, requestRoute, batch } = await stageDelayedReply(t);
  const old = await h.ensureSession(key);
  const box = h.getOutbox();
  const inbox = h.getInbox();
  const event = inbox.record({ key, source: 'fixture', dedupeKey: 'recorded-first', payload: { msg: 'fixture' } });
  box.db.exec("CREATE TRIGGER deny_reset BEFORE INSERT ON meta WHEN NEW.key='pending-chat-reset' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  const response = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(response.status, 503);
  assert.equal(box.findByDedupe(batch + '#0').state, 'pending');
  assert.equal(inbox.isProcessed(event.id), false);
  assert.equal(box.db.get('SELECT session_id FROM session_map WHERE key=?', key).session_id, old);
  assert.equal(h.getSimulationState(key), st);
  assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
});

test('reset journal restores guard generations from SQLite when sessions JSON is missing', async t => {
  const { h, key, requestRoute, batch } = await stageDelayedReply(t);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
  const fresh = h.getSimulationState(key);
  const sent = await requestRoute('/api/simulation/send-message', { key, messages: ['new'] }, fresh, 'later-reply');
  assert.equal(sent.result.queued, 1);
  const files = savedDeliveryFiles(h);
  delete files['state/sessions.json'];
  const restored = await fixture(t, {}, { files });
  assert.equal(restored.h.state.deliveryEpochs?.[key], h.state.deliveryEpochs[key]);
  const box = restored.h.getOutbox();
  restored.h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(box.findByDedupe(batch + '#0').state, 'cancelled');
  assert.equal(box.findByDedupe('reply:' + key + ':later-reply#0').state, 'sent');
  assert.equal(restored.h.calls.http.length, 1);
});

test('reset journal rejects mixed pre-reset JSON and post-reset SQLite even after cleanup', async t => {
  const { h, key, requestRoute } = await stageDelayedReply(t);
  await h.ensureSession(key);
  const before = savedDeliveryFiles(h);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
  const after = savedDeliveryFiles(h);
  for (const oldFiles of [['sessions.json'], [conversationFile], ['sessions.json', conversationFile]]) {
    const files = { ...after };
    for (const name of oldFiles) files['state/' + name] = before['state/' + name];
    await assert.rejects(fixture(t, {}, { files }), error => error.code === 'STORAGE_BOOT');
  }
});

test('reset journal rejects an older live queue and allows a clean database with a matched pair', async t => {
  const { h, key, requestRoute } = await stageDelayedReply(t);
  const prior = savedDeliveryFiles(h);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
  const files = savedDeliveryFiles(h);
  files['state/db/bridge.db'] = prior['state/db/bridge.db'];
  await assert.rejects(fixture(t, {}, { files }), error => error.code === 'STORAGE_BOOT');
  delete files['state/db/bridge.db'];
  const restored = await fixture(t, {}, { files });
  assert.equal(restored.h.state.deliveryEpochs[key], h.state.deliveryEpochs[key]);
  assert.equal(restored.st.unread.length, 0);
  const again = await fixture(t, {}, { files: savedDeliveryFiles(restored.h) });
  assert.equal(again.h.state.deliveryEpochs[key], h.state.deliveryEpochs[key]);
  assert.equal(again.h.getOutbox().stats().pending, 0);
});

test('reset journal does not apply a corrupted scope or expose old credentials and content', async t => {
  const first = await interruptedChatReset(t, 'both');
  const box = first.h.getOutbox();
  const raw = box.db.get("SELECT value FROM meta WHERE key='pending-chat-reset'").value;
  const record = JSON.parse(raw);
  assert.deepEqual(record.plan.keys, [first.key]);
  for (const secret of [first.oldToken, first.otherToken, first.retained, 'before reset']) {
    assert.equal(raw.includes(secret), false);
  }
  record.plan.keys = null;
  box.db.run("UPDATE meta SET value=? WHERE key='pending-chat-reset'", JSON.stringify(record));
  const files = savedDeliveryFiles(first.h);
  let writes = 0;
  await assert.rejects(fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if ([conversationFile, 'sessions.json'].includes(path.basename(file))) writes++;
      return atomicWriteJson(file, data, ...args);
    }
  }, { files }), error => error.code === 'STORAGE_BOOT');
  assert.equal(writes, 0);
});

test('reset journal blocks a second reset while cleanup is failing then advances without erasing new messages', async t => {
  const { h, key, requestRoute } = await stageDelayedReply(t);
  const db = h.getOutbox().db;
  const other = 'private:123';
  const retained = await h.ensureSession(other);
  db.exec("CREATE TRIGGER keep_journal BEFORE DELETE ON meta WHEN OLD.key='pending-chat-reset' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  const first = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(first.status, 503);
  const generation = h.state.deliveryEpochs[key];
  assert.equal((await requestRoute('/api/session/reset', { key: other }, null)).status, 503);
  assert.equal(h.state.sessions[other], retained);
  h.appendSimulationPoke(key, { sender: 'after cleanup error', userId: '55', targetIsSelf: true });
  const next = h.getSimulationState(key).unread[0].ref;
  db.exec('DROP TRIGGER keep_journal');
  assert.equal((await requestRoute('/api/session/reset', { key: other }, null)).status, 200);
  const { h: restored, st } = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  assert.equal(restored.state.deliveryEpochs[key], generation);
  assert.notEqual(restored.state.deliveryEpochs[other], generation);
  assert.equal(restored.state.sessions[other], undefined);
  assert.equal(st.unread[0].ref, next);
  assert.equal(st.unread.length, 1);
});

test('reset journal refuses a storage-mode switch with a pending JSON-only reset and never overwrites it', async t => {
  const { files } = await interruptedChatReset(t, 'both', 'session', false);
  let writes = 0;
  await assert.rejects(fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if ([conversationFile, 'sessions.json', 'session-reset.json'].includes(path.basename(file))) writes++;
      return atomicWriteJson(file, data, ...args);
    }
  }, { files }), error => error.code === 'STORAGE_BOOT');
  assert.equal(writes, 0);
});

function reminderDatabaseImage(h) {
  const file = h.getOutbox().db.backupTo(path.join(h.temp, 'reminder-snapshots'), 'fixture', {
    reserve: name => fs.writeFileSync(name, '', { flag: 'wx' })
  });
  return fs.readFileSync(file);
}

async function reminderRestoration(t, overrides = {}) {
  const key = 'private:123', id = 'restored';
  const row = { id, key, text: 'one delivery', dueAt: Date.now() - 1000, status: 'pending' };
  const reminderFile = 'state/reminders.json';
  const dbFile = 'state/db/bridge.db';
  const job = { key, payload: { reminderId: id } };
  const { h } = await fixture(t, {
    saveReminderStore(file, data) {
      if (data.reminders.some(r => r.status === 'sent')) throw new Error('interrupted after delivery');
      reminders.saveReminderStore(file, data);
    },
    ...overrides
  }, { files: { [reminderFile]: { reminders: [row] } } });
  await h.handleReminderJob(job);
  const box = h.getOutbox();
  assert.equal(box.reminderState(id, key), 'pending');
  const daily = dailyBackup(box.db, path.join(h.temp, 'reminder-daily'), {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
  });
  const before = fs.readFileSync(daily);
  const json = () => fs.readFileSync(path.join(h.temp, reminderFile), 'utf8');
  const original = json();
  h.setSnowlumaConnected(true);
  return { h, key, id, job, box, before, original, json, reminderFile, dbFile };
}

async function reportFixture(t, { direct = false, files = {}, globals = {} } = {}) {
  const key = 'group:456', date = '2026-06-05';
  let now = Date.parse(date + 'T14:00:00Z'); // 22:00 Shanghai, past the scheduled time
  const config = { storage: { enabled: true, outboxEnabled: !direct }, sendDelayMs: 1,
    simulation: { dailyReport: { enabled: true, at: '21:30', groups: [key] }, memory: { enabled: true } } };
  const f = await fixture(t, { Date: class extends Date { static now() { return now; } },
    pruneDatabase: (db, opts) => pruneDatabase(db, { ...opts, now }), ...globals }, { files, config });
  const { h, st } = f;
  const box = h.getOutbox(), jobs = h.getJobQueue(), db = jobs.db;
  jobs.now = () => now;
  if (box) box.now = () => now;
  jobs.register('dailyReport', h.handleDailyReportJob);
  st.recentMessages = [{ time: now - 1000, plain: 'original sample message', sender: 'sample speaker' }];
  const input = (day = date) => ({ type: 'dailyReport', key, payload: { date: day }, dedupeKey: 'dailyReport:' + key + ':' + day });
  const run = async (day = date) => h.handleDailyReportJob(input(day));
  const capture = () => {
    const copy = db.backupTo(path.join(h.temp, 'report-' + randomUUID()), 'copy', {
      reserve: dest => fs.writeFileSync(dest, '', { flag: 'wx' })
    });
    return { 'state/db/bridge.db': fs.readFileSync(copy) };
  };
  const facts = () => db.all("SELECT fact FROM memory_facts WHERE source='daily-report' AND owner_key=?", key).map(x => x.fact);
  return { ...f, date, box, jobs, db, input, run, capture, facts, advance(ms) { now += ms; } };
}

for (const change of ['feature', 'group', 'day']) {
  test('daily report recovery: the queue rechecks ' + change + ' before releasing a saved group summary', async t => {
    const f = await reportFixture(t);
    await f.run();
    assert.equal(f.box.list()[0]?.state, 'pending');
    if (change === 'feature') f.h.cfg.features.dailyReport = false;
    if (change === 'group') f.h.cfg.simulation.dailyReport.groups = [];
    if (change === 'day') f.advance(86400000);
    f.h.setSnowlumaConnected(true);
    await f.box.drain();
    assert.equal(f.h.calls.sent.length, 0, 'released after change to ' + change);
    assert.ok(['dead','cancelled'].includes(f.box.list()[0].state));
    assert.deepEqual(f.facts(), []);
  });
}

test('daily report recovery: a stale job never sends a report labelled with another day', async t => {
  const f = await reportFixture(t);
  f.h.setSnowlumaConnected(true);
  await f.run('2026-06-04');
  await f.run();
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.box.list().length, 1);
  assert.equal(f.jobs.findByDedupe(f.input('2026-06-06').dedupeKey).state, 'pending');
});

test('daily report recovery: an ambiguous direct result cannot be retried by the job or by enabling outbox', async t => {
  const f = await reportFixture(t, { direct: true });
  f.h.setSnowlumaConnected(true);
  f.h.bot.sendGroupMessage = async () => { f.h.calls.sent.push({}); return {}; };
  f.jobs.enqueue(f.input());
  await f.jobs.runDueOnce();
  assert.equal(f.h.calls.sent.length, 1);
  f.advance(120000);
  await f.jobs.runDueOnce();
  assert.equal(f.h.calls.sent.length, 1, 'unconfirmed report was dispatched twice');
  assert.equal(f.jobs.findByDedupe(f.input().dedupeKey).state, 'done');
  const next = await reportFixture(t, { files: f.capture() });
  next.h.setSnowlumaConnected(true);
  await next.run();
  await next.box.drain();
  assert.equal(next.h.calls.sent.length, 0);
  assert.equal(next.box.list().length, 0);
  assert.equal((await next.requestRoute('/api/reliability', {}, null)).result.outbox.unconfirmedDirectReplies, 1);
});

test('daily report recovery: disabling the outbox cannot redeliver a saved group summary', async t => {
  for (const sent of [false, true]) {
    const f = await reportFixture(t);
    f.h.setSnowlumaConnected(sent);
    await f.run();
    assert.equal(f.h.calls.sent.length, sent ? 1 : 0);
    assert.equal(f.box.list()[0].state, sent ? 'sent' : 'pending');
    const next = await reportFixture(t, { direct: true, files: f.capture() });
    next.h.setSnowlumaConnected(true);
    await next.run();
    assert.equal(next.h.calls.sent.length, 0, 'existing queue evidence was ignored');
  }
});

test('daily report recovery: a delayed acknowledgement settles the original report despite new chat activity', async t => {
  const f = await reportFixture(t);
  f.jobs.enqueue(f.input());
  await f.jobs.runDueOnce();
  assert.equal(f.box.list()[0].state, 'pending');
  assert.equal(f.facts().length, 0);
  f.st.recentMessages[0].plain = 'different newer conversation';
  f.h.setSnowlumaConnected(true);
  await f.box.drain();
  f.advance(120000);
  await f.jobs.runDueOnce();
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.jobs.findByDedupe(f.input().dedupeKey).state, 'done');
  assert.equal(f.facts().length, 1);
  assert.match(f.facts()[0], /original sample message/);
  assert.doesNotMatch(f.facts()[0], /different newer conversation/);
});

test('daily report recovery: ignoring a job insert cannot publish a reminder with no registration', async t => {
  const f = await reportFixture(t);
  f.db.exec("CREATE TEMP TRIGGER ignore_reminder BEFORE INSERT ON jobs WHEN NEW.type='reminder.due' BEGIN SELECT RAISE(IGNORE); END");
  const response = await f.requestRoute('/api/simulation/reminder/add', { key: 'private:123', text: 'sample reminder', dueAt: Date.parse('2026-06-05T14:10:00Z') }, null);
  assert.equal(response.status, 503);
  assert.equal(response.result.ok, false);
  assert.equal(f.jobs.list().filter(x => x.type === 'reminder.due').length, 0);
  const result = await f.requestRoute('/api/simulation/reminders?key=' + encodeURIComponent('private:123'), {}, null);
  assert.equal(result.result.reminders.length, 0);
});

test('daily report recovery: an acknowledged retry never reinforces or recreates a cleared memory', async t => {
  const f = await reportFixture(t);
  f.h.setSnowlumaConnected(true);
  assert.equal((await f.run()).status, 'sent');
  assert.equal(f.facts().length, 1);
  const readWeight = () => f.db.get("SELECT weight FROM memory_facts WHERE source='daily-report'").weight;
  const before = readWeight();
  await f.run();
  assert.equal(readWeight(), before, 'replayed receipt increased the weight');
  f.db.run("DELETE FROM memory_facts WHERE source='daily-report'");
  await f.run();
  assert.equal(f.facts().length, 0, 'replayed receipt recreated a removed memory');
  assert.equal(f.h.calls.sent.length, 1);
});

test('daily report recovery: failed registration of the next day prevents a one-off send', async t => {
  const f = await reportFixture(t);
  f.h.setSnowlumaConnected(true);
  f.jobs.enqueue(f.input());
  f.db.exec("CREATE TEMP TRIGGER refuse_day BEFORE INSERT ON jobs WHEN NEW.type='dailyReport' BEGIN SELECT RAISE(IGNORE); END");
  assert.equal(await f.jobs.runDueOnce(), 'retry');
  assert.equal(f.h.calls.sent.length, 0);
  assert.equal(f.box.list().length, 0);
  f.db.exec('DROP TRIGGER refuse_day');
  f.advance(120000);
  assert.equal(await f.jobs.runDueOnce(), 'done');
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.jobs.findByDedupe(f.input('2026-06-06').dedupeKey).state, 'pending');
});

test('daily report recovery: profile hot reload registers the job with the feature host active and respects a live retry', async t => {
  const f = await reportFixture(t, { globals: { loadFeatures: async () => ({ has: id => id === 'daily-report', list: () => [] }) } });
  f.h.cfg.simulation.dailyReport.groups = [];
  f.h.cfg.simulation.groupProfiles = { [f.key]: { dailyReport: true } };
  f.h.resyncFeatureSchedules(['simulation.groupProfiles.' + f.key + '.dailyReport']);
  const dedupe = f.input('2026-06-06').dedupeKey;
  assert.equal(f.jobs.findByDedupe(dedupe)?.state, 'pending');
  const retryAt = Date.parse('2026-06-06T13:32:00Z');
  f.db.run('UPDATE jobs SET attempts=2,run_after=? WHERE dedupe_key=?', retryAt, dedupe);
  f.h.cfg.simulation.dailyReport.at = '22:30';
  f.h.resyncFeatureSchedules(['simulation.dailyReport.at']);
  assert.equal(f.jobs.findByDedupe(dedupe).attempts, 2);
  assert.equal(f.jobs.findByDedupe(dedupe).runAfter, retryAt);
  f.db.run("UPDATE jobs SET state='done' WHERE dedupe_key=?", dedupe);
  f.h.syncDailyReportJobs();
  assert.equal(f.jobs.findByDedupe(dedupe).state, 'done');
});

test('daily report recovery: an expired or disabled report cannot be retried from the review console', async t => {
  const f = await reportFixture(t);
  await f.run();
  const id = f.box.list()[0].id;
  f.db.run("UPDATE outbox SET state='dead' WHERE id=?", id);
  const first = (await f.requestRoute('/api/reliability', {}, null)).result.recentOutbox.find(x => x.id === id);
  assert.equal(first.retryBlocked, '');
  f.h.cfg.simulation.dailyReport.enabled = false;
  const deny = await f.requestRoute('/api/reliability/outbox/retry', { id, revision: first.revision }, null);
  assert.equal(deny.status, 409);
  assert.equal(f.box.get(id).state, 'dead');
  f.h.cfg.simulation.dailyReport.enabled = true;
  f.advance(86400000);
  const next = (await f.requestRoute('/api/reliability', {}, null)).result.recentOutbox.find(x => x.id === id);
  assert.match(next.retryBlocked, /日报/);
  assert.equal(f.h.calls.sent.length, 0);
});

test('daily report recovery: a missing or changed tail cannot leak a partial report or rebuild a fresh batch', async t => {
  for (const damage of ['missing', 'text', 'destination']) {
    const f = await reportFixture(t, { globals: { splitForQQ: () => ['first', 'last'] } });
    await f.run();
    const [tail, head] = f.box.list();
    if (damage === 'missing') f.db.run('DELETE FROM outbox WHERE id=?', tail.id);
    if (damage === 'text') f.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({ ...tail.payload, text: 'changed' }), tail.id);
    if (damage === 'destination') f.db.run("UPDATE outbox SET key='group:457' WHERE id=?", tail.id);
    f.h.setSnowlumaConnected(true);
    await f.box.drain();
    await f.run();
    assert.equal(f.h.calls.sent.length, 0, damage);
    assert.equal(f.box.get(head.id).state, 'dead');
    assert.equal(f.box.list().length, damage === 'missing' ? 1 : 2);
  }
});

test('daily report recovery: a direct claim survives missing final receipt writes and concurrent mode changes', async t => {
  for (const fault of ['INSERT', 'UPDATE', 'none']) {
    const f = await reportFixture(t, { direct: true });
    f.h.setSnowlumaConnected(true);
    f.jobs.enqueue(f.input());
    if (fault !== 'none') f.db.exec("CREATE TEMP TRIGGER deny_claim BEFORE " + fault +
      " ON meta WHEN NEW.key GLOB 'reply-direct:*' BEGIN SELECT RAISE(IGNORE); END");
    await f.jobs.runDueOnce();
    assert.equal(f.h.calls.sent.length, fault === 'INSERT' ? 0 : 1);
    const proof = f.db.get("SELECT key,value FROM meta WHERE key GLOB 'reply-direct:*'");
    if (fault === 'INSERT') {
      assert.equal(proof, undefined);
      assert.equal(f.jobs.findByDedupe(f.input().dedupeKey).state, 'pending');
      continue;
    }
    for (const sensitive of [f.key, 'original sample message', 'sample speaker']) assert.ok(!JSON.stringify(proof).includes(sensitive));
    assert.equal(JSON.parse(proof.value).state, fault === 'UPDATE' ? 'sending' : 'sent');
    assert.equal(f.facts().length, fault === 'UPDATE' ? 0 : 1);
    const next = await reportFixture(t, { files: f.capture() });
    next.h.setSnowlumaConnected(true);
    await Promise.all([next.run(), next.run()]);
    await next.box.drain();
    assert.equal(next.h.calls.sent.length, 0);
  }
});

test('daily report recovery: a switch-off between direct parts stops the rest and prevents automatic replay', async t => {
  const f = await reportFixture(t, { direct: true, globals: { splitForQQ: () => ['first', 'last'] } });
  f.h.setSnowlumaConnected(true);
  let sent = 0;
  f.h.bot.sendGroupMessage = async () => {
    f.h.cfg.features.dailyReport = false;
    return { message_id: ++sent };
  };
  await f.run();
  f.h.cfg.features.dailyReport = true;
  await f.run();
  assert.equal(sent, 1);
  assert.equal(f.facts().length, 0);
  assert.equal((await f.requestRoute('/api/reliability', {}, null)).result.outbox.unconfirmedDirectReplies, 1);
});

test('daily report recovery: concurrent direct invocations share one claim and the result is not counted twice', async t => {
  const f = await reportFixture(t, { direct: true });
  f.h.setSnowlumaConnected(true);
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.facts().length, 1);
  assert.equal(f.db.get("SELECT weight FROM memory_facts WHERE source='daily-report'").weight, 1);
});

test('daily report recovery: a failed memory checkpoint rolls back the insert and retries only local settlement', async t => {
  const f = await reportFixture(t);
  f.db.exec("CREATE TEMP TRIGGER stop_projection BEFORE INSERT ON meta WHEN NEW.key GLOB 'daily-memory:*' BEGIN SELECT RAISE(IGNORE); END");
  f.h.setSnowlumaConnected(true);
  f.jobs.enqueue(f.input());
  assert.equal(await f.jobs.runDueOnce(), 'retry');
  assert.equal(f.facts().length, 0);
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.box.list()[0].state, 'sent');
  f.db.exec('DROP TRIGGER stop_projection');
  f.advance(120000);
  assert.equal(await f.jobs.runDueOnce(), 'done');
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.facts().length, 1);
  const stamp = f.db.get("SELECT key,value FROM meta WHERE key GLOB 'daily-memory:*'");
  assert.ok(!JSON.stringify(stamp).includes(f.key));
  pruneDatabase(f.db, { now: Date.parse('2026-08-01T14:00:00Z') });
  assert.equal(f.db.get("SELECT 1 FROM meta WHERE key=?", stamp.key), undefined);
});

test('daily report recovery: only a definitive rejection of the first direct part releases the daily claim', async t => {
  for (const rejectionAt of [1, 2]) {
    const f = await reportFixture(t, { direct: true, globals: { splitForQQ: () => ['first', 'second'] } });
    f.h.setSnowlumaConnected(true);
    let calls = 0;
    f.h.bot.sendGroupMessage = async () => {
      if (++calls === rejectionAt) throw Object.assign(new Error('fixture rejected'), { code: 'ONEBOT_REJECTED' });
      return { message_id: calls };
    };
    f.jobs.enqueue(f.input());
    await f.jobs.runDueOnce();
    f.advance(120000);
    await f.jobs.runDueOnce();
    assert.equal(calls, rejectionAt === 1 ? 3 : 2);
    assert.equal(f.facts().length, rejectionAt === 1 ? 1 : 0);
  }
});

test('daily report recovery: blocked source text never creates a new ungated chat notification on retry', async t => {
  const f = await reportFixture(t, { globals: { SENSITIVE_RE: /original sample message/ } });
  f.jobs.enqueue(f.input());
  await f.jobs.runDueOnce();
  f.h.cfg.features.dailyReport = false;
  f.h.setSnowlumaConnected(true);
  await f.box.drain();
  assert.equal(f.h.calls.sent.length, 0);
  assert.equal(f.facts().length, 0);
  assert.equal(f.jobs.findByDedupe(f.input().dedupeKey).state, 'done');
  assert.equal(f.jobs.findByDedupe(f.input('2026-06-06').dedupeKey).state, 'pending');
});

test('daily report recovery: delivery keeps the original permission scope and excludes future messages and stale topics', async t => {
  const f = await reportFixture(t);
  const now = Date.parse(f.date + 'T14:00:00Z');
  f.st.recentMessages.push({ time: now + 60000, plain: 'future sample text', sender: 'another speaker' });
  f.st.activeTopics = [{ text: 'old topic', lastMentionAt: now - 86400001 }, { text: 'recent topic', lastMentionAt: now }];
  await f.run();
  const body = f.box.list()[0].payload.text;
  assert.match(body, /original sample message/);
  assert.match(body, /recent topic/);
  assert.doesNotMatch(body, /old topic|future sample text/);
  f.h.state.deliveryEpochs = { [f.key]: randomUUID() };
  f.h.setSnowlumaConnected(true);
  await f.box.drain();
  assert.equal(f.h.calls.sent.length, 0);
  assert.equal(f.facts().length, 0);
});

async function directReminderFixture(t, { files = {}, globals = {}, outboxEnabled = false, jobsEnabled = true } = {}) {
  const id = 'direct-fixture', key = 'private:123';
  const original = { id, key, status: 'pending', dueAt: Date.now() - 1000, text: 'only one reminder' };
  const file = 'state/reminders.json';
  const f = await fixture(t, globals, { files: { [file]: { reminders: [original] }, ...files },
    config: { sendDelayMs: 1, storage: { enabled: true, outboxEnabled, jobsEnabled } } });
  const { h } = f;
  const jobs = h.getJobQueue();
  jobs?.register('reminder.due', h.handleReminderJob);
  h.setSnowlumaConnected(true);
  const db = h.getTestDatabase();
  const read = () => JSON.parse(fs.readFileSync(path.join(h.temp, file))).reminders[0];
  const run = async () => {
    h.syncReminderJobs();
    if (jobs) await jobs.runDueOnce();
    else await h.handleReminderJob({ key, payload: { reminderId: id } });
    await h.getOutbox()?.drain();
  };
  const capture = (row = original) => {
    const copy = db.backupTo(path.join(h.temp, 'direct-' + randomUUID()), 'copy', {
      reserve: dest => fs.writeFileSync(dest, '', { flag: 'wx' })
    });
    return { [file]: { reminders: [row] }, 'state/db/bridge.db': fs.readFileSync(copy) };
  };
  const panel = async () => (await f.requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null)).result;
  return { ...f, jobs, id, key, original, read, run, capture, panel, db };
}

async function stoppedReminder(t, state, queued = false) {
  const f = await directReminderFixture(t, { outboxEnabled: queued });
  f.h.syncReminderJobs();
  const dedupeKey = 'reminder:' + f.id;
  if (queued) {
    f.h.setSnowlumaConnected(false);
    await f.h.handleReminderJob({ key: f.key, payload: { reminderId: f.id } });
    assert.equal(f.h.getOutbox().reminderState(f.id), 'pending');
  }
  const job = f.jobs.findByDedupe(dedupeKey);
  assert.ok(job);
  if (state === 'backoff') {
    f.db.run("UPDATE jobs SET run_after=?,attempts=1 WHERE id=?", Date.now() + 600000, job.id);
  } else if (state === 'exhausted') {
    f.db.run("UPDATE jobs SET state='dead',attempts=max_attempts WHERE id=?", job.id);
  } else {
    const { job: active, token } = f.jobs._claimDue();
    assert.equal(active.id, job.id);
    const key = 'job-claim:' + job.id;
    if (state === 'legacy') f.db.run('DELETE FROM meta WHERE key=?', key);
    else if (state !== 'live') {
      const proof = state === 'journal' ? JSON.stringify({ id: job.id, token, state: 'done', at: Date.now(),
        lockedUntil: active.lockedUntil, attempts: active.attempts }) : 'live:broken';
      f.db.run('UPDATE meta SET value=? WHERE key=?', proof, key);
    }
    if (state === 'stopped' || state === 'reviewed') {
      f.jobs.recover();
      assert.equal(f.jobs.findByDedupe(dedupeKey).state, 'dead');
      if (state === 'reviewed') assert.equal(f.jobs.acknowledge(job.id, () => true), true);
    }
  }
  assert.equal(f.h.calls.sent.length, 0);
  return { ...f, job, dedupeKey };
}

for (const state of ['stopped', 'reviewed', 'damaged', 'journal', 'live', 'legacy', 'backoff', 'exhausted']) {
  test('reminder handoff: polling cannot bypass ' + state + ' evidence with the worker off', async t => {
    const source = await stoppedReminder(t, state);
    const files = source.capture();
    for (const outboxEnabled of [false, true]) {
      const f = await directReminderFixture(t, { files, jobsEnabled: false, outboxEnabled });
      assert.equal(f.h.syncReminderJobs(), 0);
      await f.h.processDueReminders();
      await f.h.processDueReminders();
      await f.h.getOutbox()?.drain();
      assert.equal(f.h.calls.sent.length, 0, state + ' must survive worker change');
      assert.equal(f.h.getOutbox()?.list().length ?? 0, 0);
      assert.equal(f.read().status, state === 'exhausted' ? 'failed' : 'pending');
      if (state !== 'exhausted') {
        const [row] = (await f.panel()).reminders;
        assert.equal(row.deliveryStatus, ['stopped', 'damaged', 'journal'].includes(state) ? 'uncertain' : 'held');
        assert.ok(row.deliveryLabel);
        assert.ok(!JSON.stringify(row).includes('live:'));
      }
    }
  });
}

for (const state of ['stopped', 'reviewed', 'damaged']) {
  test('reminder handoff: ' + state + ' jobs guard pending outbox parts even before queue recovery', async t => {
    const source = await stoppedReminder(t, state, true);
    const files = source.capture();
    for (const jobsEnabled of [true, false]) {
      const f = await directReminderFixture(t, { files, jobsEnabled, outboxEnabled: true });
      assert.equal(f.h.syncReminderJobs(), 0);
      const box = f.h.getOutbox();
      await box.drain();
      assert.equal(f.h.calls.sent.length, 0);
      const [row] = box.list();
      assert.equal(row.state, 'pending');
      assert.equal(row.attempts, 0);
      assert.equal(f.read().status, 'pending');
      assert.equal((await f.panel()).reminders[0].deliveryStatus, state === 'reviewed' ? 'held' : 'uncertain');
    }
  });
}

test('reminder handoff: a matching manual retry after recovery releases exactly one delivery', async t => {
  for (const queued of [false, true]) {
    const source = await stoppedReminder(t, 'stopped', queued);
    const f = await directReminderFixture(t, { files: source.capture(), outboxEnabled: queued });
    assert.equal(f.h.syncReminderJobs(), 0);
    assert.equal(f.read().status, 'pending');
    const getJob = async () => (await f.requestRoute('/api/reliability', {}, null)).result.recentJobs
      .find(row => row.id === source.job.id);
    const task = await getJob();
    assert.equal(task.confirmUncertain, true);
    assert.equal(task.retryBlocked, '');
    const retry = body => f.requestRoute('/api/reliability/jobs/retry', body, null);
    const request = { id: task.id, revision: task.revision };
    assert.equal((await retry(request)).status, 409);
    assert.equal((await retry({ ...request, confirmUncertain: true })).result.ok, true);
    assert.equal((await retry({ ...request, confirmUncertain: true })).status, 409);
    await f.run();
    await f.run();
    assert.equal(f.h.calls.sent.length, 1);
    assert.equal(f.read().status, 'sent');
  }
});

test('reminder handoff: a job decision cannot authorize new parts or erase a changed receipt', async t => {
  for (const queued of [false, true]) {
    const source = await stoppedReminder(t, 'stopped', queued);
    const f = await directReminderFixture(t, { files: source.capture(), outboxEnabled: true });
    f.h.syncReminderJobs();
    const status = async () => (await f.requestRoute('/api/reliability', {}, null)).result.recentJobs
      .find(row => row.id === source.job.id);
    const task = await status();
    assert.equal(task.retryBlocked, '');
    const begin = f.db.transaction.bind(f.db);
    let changed = false;
    f.db.transaction = fn => {
      if (!changed) {
        changed = true;
        if (queued) f.db.run("DELETE FROM outbox WHERE dedupe_key GLOB 'reminder:*'");
        else f.h.getOutbox().enqueue({ key: f.key, kind: 'reminder', dedupeKey: source.dedupeKey,
          payload: { text: 'changed-fixture', reminderId: f.id } });
      }
      return begin(fn);
    };
    const stale = { id: task.id, revision: task.revision, confirmUncertain: true, confirmStop: true };
    for (const action of ['retry', 'acknowledge']) {
      const result = await f.requestRoute('/api/reliability/jobs/' + action, stale, null);
      assert.equal(result.status, 409);
    }
    assert.ok(changed);
    const fresh = await status();
    assert.notEqual(fresh.revision, task.revision);
    if (!queued) {
      assert.match(fresh.retryBlocked, /提醒/);
      const refused = await f.requestRoute('/api/reliability/jobs/retry', { ...stale, revision: fresh.revision }, null);
      assert.equal(refused.status, 409);
    }
    assert.equal(f.jobs.findByDedupe(source.dedupeKey).state, 'dead');
    assert.equal(f.h.calls.sent.length, 0);
  }
});

test('reminder handoff: worker-off polling respects a later deadline and continues other work', async t => {
  const source = await stoppedReminder(t, 'backoff');
  const files = source.capture();
  let now = Date.now();
  const other = { ...source.original, text: 'another fixture', id: 'other', dueAt: now - 100 };
  files['state/reminders.json'].reminders.push(other);
  const f = await directReminderFixture(t, { files, jobsEnabled: false,
    globals: { Date: class extends Date { static now() { return now; } } } });
  const readAll = () => JSON.parse(fs.readFileSync(path.join(f.h.temp, 'state/reminders.json'))).reminders;
  await f.h.processDueReminders();
  assert.equal(f.h.calls.sent.length, 1);
  assert.deepEqual(readAll().map(r => r.status), ['pending', 'sent']);
  now = source.jobs.findByDedupe(source.dedupeKey).runAfter;
  await f.h.processDueReminders();
  await f.h.processDueReminders();
  assert.equal(f.h.calls.sent.length, 2);
  assert.deepEqual(readAll().map(r => r.status), ['sent', 'sent']);
});

test('reminder handoff: terminal receipt wins over a damaged job, with or without polling', async t => {
  const source = await directReminderFixture(t);
  await source.run();
  assert.equal(source.h.calls.sent.length, 1);
  const job = source.jobs.findByDedupe('reminder:' + source.id);
  source.db.run("UPDATE jobs SET state='running',locked_until=1 WHERE id=?", job.id);
  source.db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'job-claim:' + job.id, '{bad');
  source.jobs.recover();
  const files = source.capture();
  for (const jobsEnabled of [true, false]) {
    const f = await directReminderFixture(t, { files, jobsEnabled });
    f.h.syncReminderJobs();
    assert.equal(f.read().status, 'sent');
    await f.run();
    assert.equal(f.h.calls.sent.length, 0);
  }
});

test('reminder handoff: a held job alone keeps a missing ledger read-only', async t => {
  for (const state of ['stopped', 'reviewed']) {
    const source = await stoppedReminder(t, state);
    const files = source.capture();
    delete files['state/reminders.json'];
    for (const jobsEnabled of [true, false]) {
      const f = await fixture(t, {}, { files, config: { storage: { jobsEnabled } } });
      const view = (await f.requestRoute('/api/reliability', {}, null)).result;
      assert.ok(view.storage.errors.includes('reminder-ledger-missing'), state);
      assert.equal(f.h.syncReminderJobs(), 0);
      assert.equal(f.h.prepareGuardedRestart(), false);
      assert.equal(fs.existsSync(path.join(f.h.temp, 'state/reminders.json')), false);
      assert.equal(f.h.calls.sent.length, 0);
    }
  }
});

test('reminder handoff: holding a queued reminder does not consume attempts or hold unrelated reminders', async t => {
  const source = await stoppedReminder(t, 'stopped', true);
  const files = source.capture();
  files['state/reminders.json'].reminders.push({ ...source.original, id: 'unrelated', text: 'another fixture' });
  const f = await directReminderFixture(t, { files, jobsEnabled: false, outboxEnabled: true });
  const box = f.h.getOutbox();
  await box.drain();
  await f.h.processDueReminders();
  await box.drain();
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(box.reminderState('unrelated'), 'sent');
  assert.equal(box.reminderState(source.id), 'pending');
  const held = box.reminderParts(source.id)[0];
  assert.equal(held.attempts, 0);
  assert.equal((await f.panel()).reminders[0].deliveryStatus, 'uncertain');
});

test('reminder handoff: reviewing a job with a mismatched key cannot release a different reminder', async t => {
  const source = await stoppedReminder(t, 'stopped');
  source.db.run('UPDATE jobs SET dedupe_key=? WHERE id=?', 'reminder:stale', source.job.id);
  const view = (await source.requestRoute('/api/reliability', {}, null)).result;
  const task = view.recentJobs.find(row => row.id === source.job.id);
  const result = await source.requestRoute('/api/reliability/jobs/retry',
    { id: task.id, revision: task.revision, confirmUncertain: true }, null);
  assert.equal(result.status, 409);
  assert.match(task.retryBlocked, /提醒/);
  assert.equal(source.jobs.findByDedupe('reminder:stale').state, 'dead');
  assert.equal(source.h.calls.sent.length, 0);
  const files = source.capture();
  for (const jobsEnabled of [false, true]) {
    const restored = await directReminderFixture(t, { files, jobsEnabled });
    await restored.run();
    assert.equal(restored.h.calls.sent.length, 0);
    assert.equal(restored.jobs?.findByDedupe(source.dedupeKey) ?? null, null);
    assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
  }
});

test('reminder handoff: an existing schedule cannot override a displaced stop for the same reminder', async t => {
  const source = await stoppedReminder(t, 'reviewed');
  source.db.run('UPDATE jobs SET dedupe_key=? WHERE id=?', 'reminder:stale', source.job.id);
  source.jobs.enqueue({ type: 'reminder.due', dedupeKey: source.dedupeKey,
    key: source.key, payload: { reminderId: source.id } });
  const files = source.capture();
  for (const jobsEnabled of [false, true]) {
    const restored = await directReminderFixture(t, { files, jobsEnabled, outboxEnabled: true });
    await restored.run();
    assert.equal(restored.h.calls.sent.length, 0);
    assert.equal(restored.h.getOutbox().list().length, 0);
    assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
  }
});

test('reminder handoff: one reverse lookup per view or sweep, fresh evidence before delivery', async t => {
  const key = 'private:123';
  const reminders = Array.from({ length: 20 }, (_, i) =>
    ({ id: 'batch-' + i, key, status: 'pending', dueAt: Date.now() - 1000, text: 'fixture ' + i }));
  const f = await directReminderFixture(t, { jobsEnabled: false, files: { 'state/reminders.json': { reminders } } });
  const { db } = f;
  const query = db.all.bind(db);
  let scans = 0;
  db.all = (sql, ...params) => {
    if (sql.includes('json_extract') && sql.includes('$.reminderId')) scans++;
    return query(sql, ...params);
  };
  const add = (item, id) => db.run("INSERT INTO jobs(type,job_key,payload_json,dedupe_key,state,run_after,created_at,updated_at) " +
    "VALUES ('reminder.due',?,?,?,'pending',?,1,1)", item.key, JSON.stringify({ reminderId: item.id }),
    'reminder:' + id, Date.now() + 500000);
  for (const item of reminders.slice(1)) add(item, item.id);
  f.h.syncReminderJobs();
  assert.equal(scans, 1);
  const view = await f.panel();
  assert.equal(view.reminders.length, 20);
  assert.equal(scans, 2);
  const before = query("SELECT COUNT(*) AS n FROM jobs")[0].n;
  // Change the binding just after reading a clean sweep. The direct intent
  // still needs its own fresh check inside the database transaction.
  let changed = false;
  const all = db.all;
  db.all = (sql, ...params) => {
    const result = all(sql, ...params);
    if (!changed && scans === 3) {
      changed = true;
      add(reminders[0], 'displaced');
    }
    return result;
  };
  await f.h.processDueReminders();
  assert.equal(changed, true);
  assert.equal(query("SELECT COUNT(*) AS n FROM jobs")[0].n, before + 1);
  assert.equal(f.h.calls.sent.length, 0);
  const held = (await f.panel()).reminders.find(row => row.id === reminders[0].id);
  assert.equal(held.deliveryStatus, 'uncertain');
  assert.equal(held.attempts, 0);
  scans = 0;
  await f.h.processDueReminders();
  assert.equal(scans, 1);
  assert.equal(f.h.calls.sent.length, 0);
});

test('reminder handoff: failed sweep reads never start delivery or leave the next sweep locked', async t => {
  const f = await directReminderFixture(t, { jobsEnabled: false });
  const read = f.db.all.bind(f.db);
  f.db.all = () => { throw new Error('fixture read unavailable'); };
  await f.h.processDueReminders();
  assert.equal(f.h.calls.sent.length, 0);
  assert.equal(f.read().status, 'pending');
  f.db.all = read;
  await f.h.processDueReminders();
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.read().status, 'sent');
});

test('reminder selection: invalid identifiers and session types cannot cancel an existing reminder', async t => {
  const f = await directReminderFixture(t);
  const route = '/api/simulation/reminder/cancel';
  f.h.syncReminderJobs();
  const { key, id } = f;
  for (const body of [{ key, id: [id] }, { key: [key], id }, { key, id: {} }, { key, id: false }]) {
    assert.equal((await f.requestRoute(route, body, null)).status, 400);
    assert.equal(f.read().status, 'pending');
    assert.equal(f.jobs.findByDedupe('reminder:' + id).state, 'pending');
  }
  assert.equal((await f.requestRoute(route, { key, id }, null)).status, 200);
  assert.equal(f.read().status, 'cancelled');
});

async function futureCancellation(t, mode) {
  const id = 'direct-fixture', key = 'private:123', dueAt = Date.now() + 60 * 86400000;
  const row = { id, key, dueAt, status: 'pending', text: 'only one reminder' };
  const f = await directReminderFixture(t, { jobsEnabled: mode === 'job' || mode === 'both',
    files: { 'state/reminders.json': { reminders: [row] } } });
  if (f.jobs) assert.equal(f.h.syncReminderJobs(), 1);
  const cancel = await f.requestRoute('/api/simulation/reminder/cancel', { id, key }, null);
  assert.equal(cancel.status, 200);
  assert.equal(f.read().status, 'cancelled');
  if (mode === 'job') assert.equal(f.db.run("DELETE FROM meta WHERE key GLOB 'reminder-direct:*'").changes, 1);
  if (mode === 'legacy') f.db.run("UPDATE meta SET value=json_remove(value,'$.dueAt') WHERE key GLOB 'reminder-direct:*'");
  return { ...f, row };
}

for (const mode of ['both', 'direct', 'legacy', 'job']) {
  test('reminder retention: a future cancellation survives pruning and an older list, then expires (' + mode + ')', async t => {
    const f = await futureCancellation(t, mode);
    const day = 86400000;
    const clean = now => pruneDatabase(f.db, { now, retentionDays: 30, pendingReminderIds: [] });
    clean(Date.now() + 31 * day);
    const now = f.row.dueAt + 1000;
    const restored = await directReminderFixture(t, { jobsEnabled: mode !== 'both', files: f.capture(f.row),
      globals: { Date: class extends Date { static now() { return now; } } } });
    if (restored.jobs) restored.jobs.now = () => now;
    await restored.run();
    await restored.run();
    assert.equal(restored.h.calls.sent.length, 0, 'cancelled reminder sent after pruning');
    assert.equal(restored.read().status, 'cancelled');
    clean(now + (mode === 'legacy' ? 91 : 31) * day);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reminder-direct:*'").n, 0);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM jobs WHERE type='reminder.due'").n, 0);
  });
}

for (const outcome of ['direct', 'queued', 'cancelled']) {
  test('reminder retention: startup keeps the ' + outcome + ' receipt through configured late delivery', async t => {
    const day = 86400000, overdueGraceMs = 40 * day;
    const f = await directReminderFixture(t, { outboxEnabled: outcome === 'queued' });
    if (outcome === 'cancelled') {
      f.h.syncReminderJobs();
      assert.equal((await f.requestRoute('/api/simulation/reminder/cancel', { id: f.id, key: f.key }, null)).status, 200);
    } else await f.run();
    assert.equal(f.read().status, outcome === 'cancelled' ? 'cancelled' : 'sent');
    const now = Date.now() + 35 * day;
    let cleanup;
    const { h } = await fixture(t, {
      pruneDatabase(db, options) {
        cleanup = options;
        return pruneDatabase(db, { ...options, now });
      }
    }, { files: f.capture(f.read()), config: { simulation: { reminders: { overdueGraceMs } },
      storage: { enabled: true, retentionDays: 30, jobsEnabled: true, outboxEnabled: true } } });
    assert.equal(cleanup?.reminderGraceMs, overdueGraceMs);
    assert.deepEqual(Array.from(cleanup.pendingReminderIds), []);
    const db = h.getTestDatabase();
    const count = () => db.get(outcome === 'queued' ? "SELECT COUNT(*) AS n FROM outbox WHERE kind='reminder'" :
      "SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reminder-direct:*'").n;
    assert.equal(count(), 1);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM jobs WHERE type='reminder.due'").n, 1);
    pruneDatabase(db, { ...cleanup, now: now + 10 * day });
    assert.equal(count(), 0);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM jobs WHERE type='reminder.due'").n, 0);
  });
}

test('reminder retention: a damaged due time cannot settle or silently expire a cancellation', async t => {
  const f = await futureCancellation(t, 'direct');
  f.db.run("UPDATE meta SET value=json_set(value,'$.dueAt','bad') WHERE key GLOB 'reminder-direct:*'");
  pruneDatabase(f.db, { now: Date.now() + 180 * 86400000, pendingReminderIds: [] });
  const view = (await f.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(view.outbox.unconfirmedDirectReminders, 1);
  const restored = await directReminderFixture(t, { files: f.capture(f.row) });
  await restored.run();
  assert.equal(restored.h.calls.sent.length, 0);
  assert.equal(restored.read().status, 'pending');
  assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
  assert.equal(restored.jobs.findByDedupe('reminder:' + f.id), null);
});

test('reminder cancellation: stopping the worker cannot strand an old scheduled job after cancellation', async t => {
  const src = await directReminderFixture(t);
  src.h.syncReminderJobs();
  const f = await directReminderFixture(t, { files: src.capture(), jobsEnabled: false });
  assert.ok(!f.jobs);
  const { id, key } = f;
  const result = await f.requestRoute('/api/simulation/reminder/cancel', { key, id }, null);
  assert.equal(result.status, 200);
  assert.equal(f.db.get("SELECT state FROM jobs WHERE dedupe_key=?", 'reminder:' + id).state, 'cancelled');
  // The intermediate fixture supplies a new default time. Only the original
  // reminder can be reconciled, even if the id and text have not changed.
  for (const change of [0, 1]) {
    const row = { ...src.original, dueAt: src.original.dueAt + change };
    const restored = await directReminderFixture(t, { files: f.capture(row), outboxEnabled: true });
    await restored.run();
    assert.equal(restored.read().status, change ? 'pending' : 'cancelled');
    if (change) assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
    assert.equal(restored.h.calls.sent.length, 0);
  }
});

for (const fault of ['ignored', 'wrong-key', 'wrong-id', 'wrong-type', 'damaged', 'journal']) {
  test('reminder cancellation: a partial stop never hides a conflicting or unresolved job (' + fault + ')', async t => {
    const f = await stoppedReminder(t, ['damaged', 'journal'].includes(fault) ? fault : 'backoff');
    const { id, key, db } = f;
    if (fault === 'ignored') db.exec("CREATE TEMP TRIGGER deny_stop BEFORE UPDATE OF state ON jobs WHEN NEW.state='cancelled' BEGIN SELECT RAISE(IGNORE); END");
    if (fault === 'wrong-key') db.run("UPDATE jobs SET job_key='private:999' WHERE type='reminder.due'");
    if (fault === 'wrong-id') db.run("UPDATE jobs SET payload_json=? WHERE type='reminder.due'", JSON.stringify({ reminderId: 'another' }));
    if (fault === 'wrong-type') db.run("UPDATE jobs SET type='other' WHERE type='reminder.due'");
    const job = () => db.get("SELECT * FROM jobs WHERE dedupe_key=?", 'reminder:' + id);
    const before = job();
    const result = await f.requestRoute('/api/simulation/reminder/cancel', { key, id }, null);
    assert.deepEqual(job(), before);
    assert.equal(result.status, 503);
    assert.equal(result.result.localUpdateFailed, true);
    assert.equal(result.result.ok, false);
    assert.equal(f.read().status, 'cancelled');
    assert.equal(f.h.calls.sent.length, 0);
    const copy = dailyBackup(db, path.join(f.h.temp, 'stop-review'), {
      reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
    });
    const report = inspectBackup(copy, db.file, path.join(f.h.temp, 'state'), { restore: true });
    assert.equal(report.restoreReview.reminders.unmatchedJobs, 1);
    assert.equal(report.restoreReview.reviewRequired, true);
  });
}

for (const outcome of ['confirmed', 'unknown', 'cancelled']) {
  test('direct reminder recovery: stale pending JSON cannot restart ' + outcome + ' delivery', async t => {
    const original = await directReminderFixture(t);
    const { h, jobs, id, key } = original;
    if (outcome === 'cancelled') {
      assert.equal(h.syncReminderJobs(), 1);
      const response = await original.requestRoute('/api/simulation/reminder/cancel', { key, id }, null);
      assert.equal(response.status, 200);
    } else {
      if (outcome === 'unknown') h.bot.sendPrivateMessage = async () => { h.calls.sent.push({}); return {}; };
      await original.run();
    }
    assert.equal(h.calls.sent.length, outcome === 'cancelled' ? 0 : 1);
    const job = 'reminder:' + id;
    assert.equal(jobs.findByDedupe(job).state, outcome === 'cancelled' ? 'cancelled' : 'done');
    const files = original.capture();
    for (const outboxEnabled of [false, true]) {
      for (const jobsEnabled of [true, false]) {
        const restored = await directReminderFixture(t, { files, outboxEnabled, jobsEnabled });
        await restored.run();
        await restored.run();
        assert.equal(restored.h.calls.sent.length, 0, outcome + ' reminder was sent again');
        assert.equal(restored.h.getOutbox()?.list().length ?? 0, 0);
        if (outcome === 'unknown') {
          assert.equal(restored.read().status, 'pending');
          assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
        } else {
          assert.equal(restored.read().status, outcome === 'cancelled' ? 'cancelled' : 'sent');
        }
      }
    }
  });
}

test('direct reminder recovery: an operator discard protects the same reminder against the previous database image', async t => {
  const { box, h, id, key, before, reminderFile, dbFile, json } = await reminderRestoration(t);
  const picked = box.list()[0];
  const f = await fixture(t, {}, { files: { [dbFile]: before, [reminderFile]: json() } });
  const { recentOutbox } = (await f.requestRoute('/api/reliability', {}, null)).result;
  const { revision } = recentOutbox.find(row => row.id === picked.id);
  const result = await f.requestRoute('/api/reliability/outbox/discard', { id: picked.id, revision }, null);
  assert.equal(result.status, 200);
  assert.equal(result.result.ok, true);
  const ledger = fs.readFileSync(path.join(f.h.temp, reminderFile), 'utf8');
  const restored = await fixture(t, {}, { files: { [dbFile]: before, [reminderFile]: ledger } });
  restored.h.setSnowlumaConnected(true);
  restored.h.syncReminderJobs();
  await restored.h.getOutbox().drain();
  await restored.h.handleReminderJob({ key, payload: { reminderId: id } });
  assert.equal(restored.h.calls.sent.length, 0, 'discarded reminder was sent again');
  assert.equal(JSON.parse(ledger).reminders[0].status, 'cancelled');
  assert.equal(h.calls.sent.length, 0);
});

test('direct reminder recovery: neither scheduling nor receipt persistence can be bypassed by disabling workers', async t => {
  for (const cancel of [false, true]) {
    const f = await directReminderFixture(t, { jobsEnabled: false });
    assert.equal(f.jobs, null);
    if (cancel) {
      assert.equal((await f.requestRoute('/api/simulation/reminder/cancel', { key: f.key, id: f.id }, null)).status, 200);
    } else await f.run();
    assert.equal(f.h.calls.sent.length, cancel ? 0 : 1);
    const next = await directReminderFixture(t, { files: f.capture(), outboxEnabled: true });
    await next.run();
    assert.equal(next.h.calls.sent.length, 0);
    assert.equal(next.read().status, cancel ? 'cancelled' : 'sent');
  }
});

test('direct reminder recovery: an ignored intent prevents dispatch, a lost receipt remains reviewable after pruning', async t => {
  for (const step of ['INSERT', 'UPDATE']) {
    const f = await directReminderFixture(t);
    f.db.exec("CREATE TEMP TRIGGER deny_direct BEFORE " + step + " ON meta WHEN NEW.key GLOB 'reminder-direct:*' BEGIN SELECT RAISE(IGNORE); END");
    await f.run();
    assert.equal(f.h.calls.sent.length, step === 'INSERT' ? 0 : 1);
    assert.equal(f.read().status, 'pending');
    if (step === 'INSERT') {
      assert.ok(!f.read().unconfirmedAt);
      assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reminder-direct:*'").n, 0);
      continue;
    }
    assert.ok(f.read().unconfirmedAt);
    pruneDatabase(f.db, { now: Date.now() + 40 * 86400000, pendingReminderIds: [] });
    const marker = f.db.get("SELECT key,value FROM meta WHERE key GLOB 'reminder-direct:*'");
    assert.equal(JSON.parse(marker.value).state, 'uncertain');
    for (const value of [f.id, f.key, f.original.text]) assert.equal(JSON.stringify(marker).includes(value), false);
    const copy = dailyBackup(f.db, path.join(f.h.temp, 'daily'), {
      reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
    });
    const report = inspectBackup(copy, f.db.file, path.join(f.h.temp, 'state'), { restore: true });
    assert.equal(report.unconfirmedDirectReminders, 1);
    assert.equal(report.restoreReview.reminders.unconfirmedDirect, 1);
    assert.equal(report.restoreReview.reviewRequired, true);
    const view = (await f.requestRoute('/api/reliability', {}, null)).result;
    assert.equal(view.outbox.unconfirmedDirectReminders, 1);
    assert.equal(JSON.stringify([view, report]).includes(JSON.parse(marker.value).token), false);
    const restored = await directReminderFixture(t, { files: f.capture(), outboxEnabled: true });
    await restored.run();
    assert.equal(restored.h.calls.sent.length, 0);
    assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
  }
});

test('direct reminder recovery: repair a failed terminal file write only for the original reminder and proof', async t => {
  const f = await directReminderFixture(t, { globals: {
    saveReminderStore(file, data) {
      if (data.reminders[0]?.status === 'sent') throw new Error('test disk full');
      reminders.saveReminderStore(file, data);
    }
  } });
  await f.run();
  assert.ok(f.read().unconfirmedAt);
  assert.equal(f.h.calls.sent.length, 1);
  assert.equal(f.read().status, 'pending');
  const now = Date.now() + 40 * 86400000;
  const proof = () => f.db.get("SELECT value FROM meta WHERE key GLOB 'reminder-direct:*'")?.value;
  for (const pendingReminderIds of [null, [f.id]]) {
    pruneDatabase(f.db, { now, pendingReminderIds });
    assert.equal(JSON.parse(proof()).state, 'sent');
  }
  for (const change of [null, { text: 'new content' }, { dueAt: f.read().dueAt + 1 }, { unconfirmedAt: 1 }]) {
    const next = await directReminderFixture(t, { files: f.capture({ ...f.read(), ...change }), outboxEnabled: true });
    await next.run();
    assert.equal(next.h.calls.sent.length, 0);
    assert.equal(next.read().status, change ? 'pending' : 'sent');
    if (change) assert.equal((await next.panel()).reminders[0].deliveryStatus, 'uncertain');
    else assert.ok(!next.read().unconfirmedAt);
  }
  pruneDatabase(f.db, { now, pendingReminderIds: [] });
  assert.equal(proof(), undefined);
});

test('direct reminder recovery: a legacy job completion is not a receipt, a matching cancellation still stops delivery', async t => {
  for (const state of ['done', 'cancelled']) {
    const f = await directReminderFixture(t);
    f.h.syncReminderJobs();
    f.db.run('UPDATE jobs SET state=? WHERE dedupe_key=?', state, 'reminder:' + f.id);
    const recovered = await directReminderFixture(t, { files: f.capture(), outboxEnabled: true });
    await recovered.run();
    assert.equal(recovered.h.calls.sent.length, 0);
    assert.equal(recovered.read().status, state === 'cancelled' ? 'cancelled' : 'pending');
    if (state === 'done') assert.equal((await recovered.panel()).reminders[0].deliveryStatus, 'uncertain');
  }
});

test('direct reminder recovery: a failed discard mirror explicitly warns to retain the current database', async t => {
  const { box, before, reminderFile, dbFile, json } = await reminderRestoration(t);
  const f = await fixture(t, { saveReminderStore() { throw new Error('test disk full'); } },
    { files: { [dbFile]: before, [reminderFile]: json() } });
  const id = box.list()[0].id;
  const { recentOutbox } = (await f.requestRoute('/api/reliability', {}, null)).result;
  const { revision } = recentOutbox.find(row => row.id === id);
  const result = await f.requestRoute('/api/reliability/outbox/discard', { id, revision }, null);
  assert.equal(result.result.localUpdateFailed, true);
  assert.match(result.result.warning, /保留当前数据库/);
  assert.equal(f.h.getOutbox().get(id).state, 'cancelled');
  f.h.setSnowlumaConnected(true);
  f.h.syncReminderJobs();
  await f.h.getOutbox().drain();
  assert.equal(f.h.calls.sent.length, 0);
});

test('direct reminder recovery: a missing ledger with only jobs or direct evidence cannot manufacture an empty file', async t => {
  for (const mode of ['jobs', 'intent', 'confirmed']) {
    const f = await directReminderFixture(t);
    if (mode === 'jobs') f.h.syncReminderJobs();
    else {
      if (mode === 'intent') f.h.bot.sendPrivateMessage = async () => ({});
      await f.run();
      f.db.run('DELETE FROM jobs');
    }
    const files = f.capture();
    delete files['state/reminders.json'];
    const restored = await fixture(t, {}, { files });
    const jobs = restored.h.getJobQueue();
    jobs.register('reminder.due', restored.h.handleReminderJob);
    restored.h.setSnowlumaConnected(true);
    restored.h.syncReminderJobs();
    await jobs.runDueOnce();
    const view = (await restored.requestRoute('/api/reliability', {}, null)).result;
    assert.ok(view.storage.errors.includes('reminder-ledger-missing'), mode);
    if (mode === 'jobs') {
      const job = jobs.findByDedupe('reminder:' + f.id);
      assert.equal(job.state, 'pending');
      assert.equal(job.attempts, 0);
    }
    assert.equal(restored.h.calls.sent.length, 0);
    assert.equal(restored.h.prepareGuardedRestart(), false);
    assert.equal(fs.existsSync(path.join(restored.h.temp, 'state/reminders.json')), false);
  }
});

test('direct reminder recovery: a conflicting active job cannot drive a different reminder', async t => {
  const f = await directReminderFixture(t);
  f.h.syncReminderJobs();
  f.db.run('UPDATE jobs SET job_key=? WHERE dedupe_key=?', 'private:999', 'reminder:' + f.id);
  for (const jobsEnabled of [true, false]) {
    const next = await directReminderFixture(t, { files: f.capture(), jobsEnabled });
    await next.run();
    assert.equal(next.h.calls.sent.length, 0);
    assert.equal(next.read().status, 'pending');
    assert.equal((await next.panel()).reminders[0].deliveryStatus, 'uncertain');
  }
});

test('direct reminder recovery: a failed stop checkpoint never claims both copies were cancelled', async t => {
  const f = await directReminderFixture(t, { jobsEnabled: false });
  f.db.exec("CREATE TEMP TRIGGER deny_cancel BEFORE INSERT ON meta WHEN NEW.key GLOB 'reminder-direct:*' BEGIN SELECT RAISE(IGNORE); END");
  const response = await f.requestRoute('/api/simulation/reminder/cancel', { key: f.key, id: f.id }, null);
  assert.equal(response.status, 503);
  assert.equal(response.result.ok, false);
  assert.match(response.result.error, /保留当前提醒文件/);
  assert.equal(f.read().status, 'cancelled');
  await f.run();
  assert.equal(f.h.calls.sent.length, 0);
});

test('direct reminder recovery: JSON alone still protects an attempted direct delivery with SQLite explicitly disabled', async t => {
  const id = 'file-only', key = 'private:123', file = 'state/reminders.json';
  const item = { id, key, dueAt: Date.now() - 1000, text: 'test', status: 'pending' };
  const config = { storage: { enabled: false }, sendDelayMs: 1 };
  const { h } = await fixture(t, {}, { files: { [file]: { reminders: [item] } }, config });
  assert.equal(h.getTestDatabase(), null);
  h.setSnowlumaConnected(true);
  h.bot.sendPrivateMessage = async () => { h.calls.sent.push({}); return {}; };
  const job = { key, payload: { reminderId: id } };
  assert.equal((await h.handleReminderJob(job)).status, 'uncertain');
  assert.equal(h.calls.sent.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(h.temp, file), 'utf8'));
  assert.ok(saved.reminders[0].unconfirmedAt);
  const { h: next } = await fixture(t, {}, { files: { [file]: saved }, config });
  next.setSnowlumaConnected(true);
  assert.equal((await next.handleReminderJob(job)).status, 'uncertain');
  assert.equal(next.calls.sent.length, 0);
});

test('direct reminder recovery: only complete confirmed batches settle after a mode change', async t => {
  for (const complete of [false, true]) {
    const f = await directReminderFixture(t, { globals: { splitForQQ: () => ['one', 'two', 'three'] } });
    let calls = 0;
    f.h.bot.sendPrivateMessage = async () => {
      calls++;
      assert.equal(JSON.parse(f.db.get("SELECT value FROM meta WHERE key GLOB 'reminder-direct:*'").value).state, 'uncertain');
      return calls === 2 && !complete ? {} : { message_id: calls };
    };
    await f.run();
    assert.equal(calls, complete ? 3 : 2);
    assert.equal(f.read().status, complete ? 'sent' : 'pending');
    const restored = await directReminderFixture(t, { files: f.capture(), outboxEnabled: true });
    await restored.run();
    assert.equal(restored.h.calls.sent.length, 0);
    assert.equal(restored.read().status, complete ? 'sent' : 'pending');
    if (!complete) assert.equal((await restored.panel()).reminders[0].deliveryStatus, 'uncertain');
  }
});

test('reminder snapshot: older pending SQLite plus the newer attempted JSON cannot replay a confirmed delivery', async t => {
  const { h, key, id, job, box, before, json, dbFile, reminderFile } = await reminderRestoration(t);
  await box.drain();
  assert.equal(box.reminderState(id, key), 'sent');
  assert.equal(h.calls.sent.length, 1);
  const saved = JSON.parse(json()).reminders[0];
  assert.equal(saved.status, 'pending');
  assert.ok(saved.outboxAt);
  const files = { [dbFile]: before, [reminderFile]: json() };
  const restored = await fixture(t, {}, { files });
  const retry = restored.h.getOutbox();
  restored.h.syncReminderJobs();
  restored.h.setSnowlumaConnected(true);
  await retry.drain();
  await restored.h.handleReminderJob(job);
  await retry.drain();
  assert.equal(restored.h.calls.sent.length, 0, 'an earlier pending row re-sent an already confirmed message');
  assert.equal(retry.reminderState(id, key), 'uncertain');
  const view = await restored.requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null);
  assert.equal(view.result.reminders[0].deliveryStatus, 'uncertain');
  const next = await fixture(t, {}, { files: { ...files, [dbFile]: reminderDatabaseImage(restored.h) } });
  next.h.setSnowlumaConnected(true);
  await next.h.getOutbox().drain();
  assert.equal(next.h.calls.sent.length, 0);
});

test('reminder snapshot: a matching confirmed ledger repairs pending JSON without another delivery', async t => {
  const { h, key, job, box, json, dbFile, reminderFile } = await reminderRestoration(t);
  await box.drain();
  const { h: restored } = await fixture(t, {}, { files: { [dbFile]: reminderDatabaseImage(h), [reminderFile]: json() } });
  restored.setSnowlumaConnected(true);
  restored.syncReminderJobs();
  await restored.handleReminderJob(job);
  await restored.getOutbox().drain();
  assert.equal(restored.calls.sent.length, 0);
  const row = JSON.parse(fs.readFileSync(path.join(restored.temp, reminderFile))).reminders[0];
  assert.equal(row.key, key);
  assert.equal(row.status, 'sent');
});

test('reminder snapshot: matching markers retry a definite rejection and older JSON cannot drive the newer queue', async t => {
  let calls = 0;
  const { key, id, h, box, job, json, original, dbFile, reminderFile } = await reminderRestoration(t, {
    SnowLumaWebSocketClient: class {
      async sendPrivateMessage() { calls++; throw new Error('gateway explicitly rejected'); }
    }
  });
  await box.drain();
  assert.equal(calls, 1);
  assert.equal(box.reminderState(id, key), 'pending');
  const rejected = json();
  const row = JSON.parse(rejected).reminders[0];
  assert.ok(row.outboxAttemptId);
  assert.equal(row.outboxAttemptId, box.reminderParts(id)[0].payload.outboxAttemptId);
  const database = reminderDatabaseImage(h);
  for (const [file, expected] of [[original, 0], [rejected, 1]]) {
    const { h: fresh, requestRoute } = await fixture(t, {}, { files: { [dbFile]: database, [reminderFile]: file } });
    const next = fresh.getOutbox();
    const view = await requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null);
    assert.equal(view.result.reminders[0].deliveryStatus, expected ? 'pending' : 'uncertain');
    assert.equal(view.result.reminders[0].outboxAttemptId, undefined);
    next.now = () => Date.now() + 600000;
    fresh.syncReminderJobs();
    fresh.setSnowlumaConnected(true);
    await next.drain();
    await fresh.handleReminderJob(job);
    assert.equal(fresh.calls.sent.length, expected);
    assert.equal(next.reminderState(id, key), expected ? 'sent' : 'uncertain');
    if (expected) assert.notEqual(next.reminderParts(id)[0].payload.outboxAttemptId, row.outboxAttemptId);
  }
});

test('reminder snapshot: a changed reminder or unverified legacy attempt is held and cancellation reports uncertainty', async t => {
  const { key, id, before, original, dbFile, reminderFile } = await reminderRestoration(t);
  for (const patch of [{ text: 'changed' }, { outboxAt: Date.now() }]) {
    const data = JSON.parse(original);
    Object.assign(data.reminders[0], patch);
    for (const cancelFirst of [true, false]) {
      const { h, requestRoute } = await fixture(t, {}, { files: { [dbFile]: before, [reminderFile]: data } });
      const view = await requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null);
      assert.equal(view.result.reminders[0].deliveryStatus, 'uncertain');
      if (!cancelFirst) {
        h.setSnowlumaConnected(true);
        await h.getOutbox().drain();
        assert.equal(h.getOutbox().reminderState(id, key), 'uncertain');
      }
      const res = await requestRoute('/api/simulation/reminder/cancel', { key, id }, null);
      assert.equal(res.status, 409);
      assert.equal(res.result.reminder.status, 'cancelled');
      assert.equal(h.calls.sent.length, 0);
    }
  }
});

test('reminder snapshot: a refused SQLite marker or a refused JSON marker precedes the gateway', async t => {
  for (const store of ['sqlite','json']) {
    let deny = false;
    const { h, box, json, id, key } = await reminderRestoration(t, {
      saveReminderStore(file, data) {
        if (deny && store === 'json') throw new Error('fixture refused JSON');
        reminders.saveReminderStore(file, data);
      }
    });
    if (store === 'sqlite') box.db.exec('CREATE TRIGGER refuse_attempt BEFORE UPDATE OF payload_json ON outbox BEGIN SELECT RAISE(IGNORE); END');
    deny = true;
    await box.drain();
    assert.equal(h.calls.sent.length, 0);
    assert.equal(box.reminderState(id, key), 'pending');
    assert.equal(box.reminderParts(id)[0].attempts, 0);
    assert.equal(box.reminderParts(id)[0].payload.outboxAttemptId, undefined);
    assert.equal(JSON.parse(json()).reminders[0].outboxAttemptId, undefined);
    if (store === 'sqlite') box.db.exec('DROP TRIGGER refuse_attempt');
    deny = false;
    box.now = () => Date.now() + 120000;
    await box.drain();
    assert.equal(h.calls.sent.length, 1);
    assert.equal(box.reminderState(id, key), 'sent');
  }
});

test('receipt conflict: a reminder with a stale state is neither replayed nor settled', async t => {
  const { h, box, key, id, job, original, json } = await reminderRestoration(t);
  const part = box.reminderParts(id)[0];
  box.db.run("UPDATE outbox SET sent_at=123,result_json=? WHERE id=?", '{"message_id":456}', part.id);
  assert.equal(box.reminderState(id, key), 'conflict');
  assert.equal((await h.handleReminderJob(job)).status, 'uncertain');
  await box.drain();
  assert.equal(box.get(part.id).state, 'uncertain');
  assert.equal(box.retry(part.id), false);
  assert.equal((await h.handleReminderJob(job)).status, 'uncertain');
  assert.equal(json(), original);
  assert.equal(h.calls.sent.length + h.calls.http.length, 0);
});

test('reminder snapshot: failure to commit the outbox claim leaves the reminder untouched', async t => {
  const { h, box, id, key, original, json } = await reminderRestoration(t);
  const transaction = box.db.transaction.bind(box.db);
  box.db.transaction = fn => transaction(() => {
    const result = fn();
    if (box.reminderParts(id)[0].state === 'sending') throw new Error('fixture claim commit failure');
    return result;
  });
  try { await assert.rejects(box.drain(), /fixture claim commit failure/); }
  finally { box.db.transaction = transaction; }
  assert.equal(h.calls.sent.length, 0);
  assert.equal(json(), original);
  assert.equal(box.reminderState(id, key), 'pending');
  assert.equal(box.reminderParts(id)[0].attempts, 0);
  await box.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(box.reminderState(id, key), 'sent');
});

test('reminder snapshot: a commit exception after JSON publication never reaches the gateway', async t => {
  const { h, box, id, key, json } = await reminderRestoration(t);
  const transaction = box.db.transaction.bind(box.db);
  let published;
  box.db.transaction = fn => transaction(() => {
    const result = fn();
    const proof = JSON.parse(json()).reminders[0].outboxAttemptId;
    // Fail only the commit which publishes matching evidence to both stores.
    if (!published && proof && proof === box.reminderParts(id)[0].payload.outboxAttemptId) {
      published = proof;
      throw new Error('simulated commit failure');
    }
    return result;
  });
  try { await box.drain(); } finally { box.db.transaction = transaction; }
  assert.ok(published);
  assert.equal(JSON.parse(json()).reminders[0].outboxAttemptId, published);
  assert.equal(box.reminderParts(id)[0].payload.outboxAttemptId, undefined);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(box.reminderState(id, key), 'uncertain');
  await box.drain();
  assert.equal(h.calls.sent.length, 0);
});

test('reminder snapshot: invalid attempt metadata stays read-only without overwriting the file', async t => {
  const key = 'private:123';
  for (const patch of [{ outboxAttemptId: 'broken', outboxAt: Date.now() },
      { outboxAttemptId: randomUUID() }, { outboxAttemptId: null }]) {
    const file = 'state/reminders.json';
    const contents = JSON.stringify({ reminders: [{ id: 'invalid', key, text: 'fixture', dueAt: Date.now(), ...patch }] });
    const { h, requestRoute } = await fixture(t, {}, { files: { [file]: contents } });
    const view = await requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null);
    assert.equal(view.status, 503);
    const health = await requestRoute('/api/reliability', {}, null);
    assert.ok(health.result.storage.errors.includes('reminder-ledger-unreadable'));
    assert.equal(h.prepareGuardedRestart(), false);
    assert.equal(fs.readFileSync(path.join(h.temp, file), 'utf8'), contents);
  }
});

test('reminder snapshot: missing JSON with outstanding outbox work stays read-only and never consumes the reminder', async t => {
  const { before, key, id, dbFile, original, reminderFile } = await reminderRestoration(t);
  const { h, requestRoute } = await fixture(t, {}, { files: { [dbFile]: before } });
  h.setSnowlumaConnected(true);
  const box = h.getOutbox();
  await box.drain();
  assert.equal(box.reminderState(id, key), 'pending');
  assert.equal(box.reminderParts(id)[0].attempts, 0);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.prepareGuardedRestart(), false);
  assert.equal(fs.existsSync(path.join(h.temp, reminderFile)), false);
  const view = await requestRoute('/api/simulation/reminders?key=' + encodeURIComponent(key), {}, null);
  assert.equal(view.status, 503);
  const health = await requestRoute('/api/reliability', {}, null);
  assert.ok(health.result.storage.errors.includes('reminder-ledger-missing'));
  const repaired = await fixture(t, {}, { files: { [dbFile]: reminderDatabaseImage(h), [reminderFile]: original } });
  repaired.h.setSnowlumaConnected(true);
  repaired.h.getOutbox().now = () => Date.now() + 120000;
  await repaired.h.getOutbox().drain();
  assert.equal(repaired.h.calls.sent.length, 1);
  assert.equal(repaired.h.getOutbox().reminderState(id, key), 'sent');
});

test('reminder snapshot: an unrelated chat queue and a new installation do not require a reminder file', async t => {
  const { h } = await fixture(t);
  await h.sendToQQ('private:123', 'other');
  const { h: next, requestRoute } = await fixture(t, {}, {
    files: { 'state/db/bridge.db': reminderDatabaseImage(h) }
  });
  const health = await requestRoute('/api/reliability', {}, null);
  assert.equal(health.result.storage.errors.includes('reminder-ledger-missing'), false);
  const res = await requestRoute('/api/simulation/reminder/add', {
    key: 'private:123', text: 'first', dueAt: Date.now() + 600000
  }, null);
  assert.equal(res.status, 200);
  assert.equal(next.calls.sent.length, 0);
});

test('reminder snapshot: a missing entry in an otherwise valid file keeps its unresolved receipt', async t => {
  const { before, id, key, dbFile, reminderFile } = await reminderRestoration(t);
  const { h } = await fixture(t, {}, { files: {
    [dbFile]: before, [reminderFile]: { reminders: [{ key, id: 'another', text: 'later', dueAt: Date.now() + 600000 }] }
  } });
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain();
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.getOutbox().reminderState(id, key), 'uncertain');
});

test('reminder snapshot: reliability panel shows concurrent storage errors and clears them on recovery', async () => {
  const html = fs.readFileSync(new URL('../web/deck.html', import.meta.url), 'utf8');
  const fn = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  assert.ok(fn);
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  const storage = { ready: true, errors: ['daily-backup', 'reminder-ledger-missing', 'private-detail'] };
  const render = Function('document', 'api', 'esc', fn + '\nreturn refreshReliability')(
    document, async url => url === '/api/reliability' ? { ok: true, storage } : { entries: [] }, String);
  await render();
  assert.equal(nodes.relMeta.className, 'meta err');
  assert.match(nodes.relMeta.textContent, /每日快照校验失败/);
  assert.match(nodes.relMeta.textContent, /提醒文件缺失.*reminder-ledger-missing/);
  assert.doesNotMatch(nodes.relMeta.textContent, /private-detail/);
  storage.errors = ['reminder-ledger-unreadable'];
  await render();
  assert.equal(nodes.relMeta.className, 'meta err');
  assert.match(nodes.relMeta.textContent, /提醒文件不可读/);
  assert.doesNotMatch(nodes.relMeta.textContent, /提醒文件缺失|快照校验失败/);
  storage.errors = [];
  await render();
  assert.equal(nodes.relMeta.className, 'meta ok');
  assert.doesNotMatch(nodes.relMeta.textContent, /提醒文件|快照校验失败/);
});

test('daily backup: hourly validation detects a new sidecar, reports failure and safely replaces the snapshot', async t => {
  let check, denied = false, attempts = 0, prunes = 0;
  const snapshots = [];
  const { h, requestRoute } = await fixture(t, {
    setInterval(callback, ms) {
      if (ms === 3600000 && callback.name === 'checkBackup') check = callback;
      return { unref() {} };
    },
    dailyBackup(db, dir, options) {
      attempts++;
      const copy = dailyBackup(db, dir, {
        ...options,
        reserve: file => {
          if (denied) throw new Error('fixture disk full');
          fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
        }
      });
      snapshots.push(copy);
      return copy;
    },
    pruneDatabase() { prunes++; return {}; }
  });
  const status = async () => (await requestRoute('/api/reliability', {}, null)).result.storage.errors;
  assert.equal(typeof check, 'function');
  assert.equal(attempts, 1);
  assert.equal(prunes, 1);
  assert.equal(path.dirname(snapshots[0]), path.join(h.temp, 'state', 'backups'));
  assert.deepEqual(await status(), []);
  check();
  assert.equal(attempts, 1, 'same-day stable snapshot needs no new full scan');
  const journal = snapshots[0] + '-wal';
  fs.writeFileSync(journal, 'fixture', { flag: 'wx' });
  denied = true;
  check();
  assert.equal(attempts, 2);
  assert.deepEqual(await status(), ['daily-backup']);
  denied = false;
  check();
  assert.equal(attempts, 3);
  assert.notEqual(snapshots[0], snapshots[1]);
  assert.deepEqual(await status(), []);
  assert.equal(prunes, 1, 'cleanup runs only once');
  assert.equal(fs.readFileSync(journal, 'utf8'), 'fixture');
  check();
  assert.equal(attempts, 3);
});

async function submitOrderedGroup(h, id, group = 456) {
  const event = { ...plainGroupMessage(id), group_id: group };
  const record = h.recordInbound('group', group, event);
  await h.processInbound('group', group, event, record);
  return record;
}

function submittedOrder(h) {
  return h.calls.prompts.map(p => Number(/text(\d+)$/.exec(p.content[0].text)?.[1]));
}

test('ordered inbox: a buffered write cannot be overtaken on admission or during retry, other conversations progress', async t => {
  const { h, requestRoute } = await fixture(t, {}, { config: { allow: { groups: ['456', '457'] } } });
  h.setMode('chat');
  const inbox = h.getInbox();
  const record = inbox.record.bind(inbox);
  inbox.record = entry => {
    if (entry.messageId === '41') throw Error('one blocked write');
    return record(entry);
  };
  await submitOrderedGroup(h, 41);
  await submitOrderedGroup(h, 42);
  await submitOrderedGroup(h, 43, 457);
  await h.replayInbox();
  assert.deepEqual(submittedOrder(h), [43]);
  const view = (await requestRoute('/api/reliability', {}, null)).result;
  assert.equal(view.inbox.buffered, 2);
  expectRestartBusy(h, 'undurable pair');
  inbox.record = record;
  await submitOrderedGroup(h, 44);
  await h.replayInbox();
  await h.replayInbox();
  assert.deepEqual(submittedOrder(h), [43, 41, 42, 44]);
  assert.equal(inbox.stats().unprocessed, 0);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('ordered inbox: first refused connection holds later prompts across replay pages, reconnect and live arrivals', async t => {
  const { h } = await fixture(t, {}, { config: { allow: { groups: ['456', '457'] } } });
  h.setMode('chat');
  h.setReady(false);
  for (let i = 51; i <= 72; i++) await submitOrderedGroup(h, i);
  let blocked = true;
  fixturePrompt(h, params => {
    if (blocked && params.content[0].text.endsWith('text51')) {
      throw Object.assign(Error('connection failed before submission'), { code: 'ECONNREFUSED' });
    }
    return acceptedPrompt();
  });
  h.setReady(true);
  await h.replayInbox();
  await submitOrderedGroup(h, 53);
  await submitOrderedGroup(h, 73);
  await submitOrderedGroup(h, 74, 457);
  assert.deepEqual(submittedOrder(h), [51, 74]);
  assert.equal(h.getInbox().stats().unprocessed, 23);
  blocked = false;
  await h.replayInbox();
  await h.replayInbox();
  assert.deepEqual(submittedOrder(h), [51, 74, ...Array.from({length:23}, (_,i) => i+51)]);
  assert.equal(h.getInbox().stats().unprocessed, 0);
});

test('ordered inbox: a later live prompt cannot overtake a pending receipt or become a response to a new question', async t => {
  const { h, key } = await fixture(t);
  h.setMode('chat');
  let enter, release;
  const entering = new Promise(resolve => { enter = resolve; });
  const receipt = new Promise(resolve => { release = resolve; });
  fixturePrompt(h, async params => {
    if (params.content[0].text.endsWith('text81')) { enter(); await receipt; }
    return acceptedPrompt();
  });
  const first = submitOrderedGroup(h, 81);
  await entering;
  try {
    await submitOrderedGroup(h, 82);
    assert.deepEqual(submittedOrder(h), [81]);
    assert.equal(h.getInbox().stats().unprocessed, 2);
    expectRestartBusy(h, 'active prompt');
    h.pending.set(key, { kind: 'question', questions: [] });
  } finally { release(); await first; }
  await h.replayInbox();
  assert.equal(h.pending.has(key), true);
  assert.deepEqual(submittedOrder(h), [81, 82]);
});

test('ordered inbox: replay does not multiply slang observations', async t => {
  const { h, key } = await fixture(t, {}, { config: { slang: { enabled: true, autoResearch: false } } });
  h.setMode('chat');
  h.setReady(false);
  await submitOrderedGroup(h, 91);
  assert.equal(h.slangWindows.get(key)?.length, 1);
  h.setReady(true);
  await h.replayInbox();
  assert.deepEqual(submittedOrder(h), [91]);
  assert.equal(h.slangWindows.get(key).length, 1);
});

test('ordered inbox: explicit busy is retryable but an ambiguous submission stays terminal', async t => {
  for (const reason of ['busy', 'unknown']) {
    const { h } = await fixture(t);
    h.setMode('chat');
    fixturePrompt(h, () => {
      if (h.calls.prompts.length > 1) return acceptedPrompt();
      if (reason === 'busy') return { ok: false, error: { code: 'busy', message: 'try again' } };
      throw new DOMException('not confirmed', 'TimeoutError');
    });
    await submitOrderedGroup(h, 101);
    await submitOrderedGroup(h, 102);
    const held = reason === 'busy';
    assert.equal(h.getInbox().stats().unprocessed, held ? 2 : 0);
    assert.equal(h.getInbox().stats().uncertain, held ? 0 : 1);
    await h.replayInbox();
    await h.replayInbox();
    assert.deepEqual(submittedOrder(h), held ? [101, 101, 102] : [101, 102]);
    assert.equal(h.getInbox().stats().unprocessed, 0);
  }
});

test('ordered inbox: a recovered writer drains older input before a burst fills the volatile buffer', async t => {
  const { h, requestRoute } = await fixture(t);
  h.setMode('chat');
  const inbox = h.getInbox();
  const record = inbox.record.bind(inbox);
  inbox.record = () => { throw Error('one temporary failure'); };
  h.recordInbound('group', 456, plainGroupMessage(200));
  inbox.record = record;
  for (let i = 201; i <= 460; i++) h.recordInbound('group', 456, plainGroupMessage(i));
  const status = (await requestRoute('/api/reliability', {}, null)).result;
  assert.equal(status.inbox.dropped, 0);
  assert.equal(status.inbox.buffered, 0);
  assert.equal(inbox.stats().unprocessed, 261);
  const ids = inbox.db.all("SELECT message_id FROM events WHERE direction='in' ORDER BY id").map(row => Number(row.message_id));
  assert.deepEqual(ids, Array.from({length:261}, (_, i) => 200 + i));
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.prepareGuardedRestart(), true);
});

test('ordered inbox: releasing a live head promptly drains only its followers and preserves other retry delays', async t => {
  const rapid = [], timers = [];
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const { h } = await fixture(t, {
    setTimeout(fn, ms) {
      if (ms === 50) { rapid.push(fn); return { unref() {} }; }
      // Keep awaited delays alive even when this is the only active fixture.
      const timer = setTimeout(fn, ms);
      timers.push(timer);
      return timer;
    }
  }, { config: { allow: { groups: ['456', '457'] } } });
  h.setMode('chat');
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  fixturePrompt(h, async params => {
    const body = params.content[0].text;
    if (body.endsWith('text151')) { enter(); await blocked; }
    if (body.endsWith('text155')) return { ok: false, error: { code: 'busy', message: 'try later' } };
    return acceptedPrompt();
  });
  await submitOrderedGroup(h, 155, 457);
  const first = submitOrderedGroup(h, 151);
  await entered;
  try {
    await submitOrderedGroup(h, 152);
    await submitOrderedGroup(h, 153);
    await submitOrderedGroup(h, 154);
  } finally { release(); await first; }
  assert.equal(rapid.length, 1);
  await rapid.shift()();
  assert.deepEqual(submittedOrder(h), [155,151,152,153,154]);
  assert.equal(h.getInbox().stats().unprocessed, 1);
  assert.equal(rapid.length, 0);
});

test('ordered inbox: inconsistent receipts never authorize retry and an explicit no-retry refusal is terminal', async t => {
  for (const receipt of [
    { ok: false, error: { code: 'busy' }, value: { accepted: true } },
    { ok: true, value: { accepted: true }, error: { code: 'busy' } },
    { ok: false, error: { code: 'busy', retryable: false, message: 'do not retry' } }
  ]) {
    const { h } = await fixture(t);
    h.setMode('chat');
    fixturePrompt(h, () => receipt);
    await submitOrderedGroup(h, 111);
    await h.replayInbox();
    assert.deepEqual(submittedOrder(h), [111]);
    assert.equal(h.getInbox().stats().unprocessed, 0);
    assert.equal(h.getInbox().stats().uncertain, receipt.value ? 1 : 0);
  }
});

test('ordered inbox: daily snapshot restores busy input once and a second restore cannot submit it again', async t => {
  function pairedFiles(h, expected) {
    assert.equal(h.prepareGuardedRestart(), true);
    const db = h.getInbox().db;
    const backup = dailyBackup(db, path.join(h.temp, 'paired-daily'), {
      reserve: file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
    });
    const original = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
    const report = inspectDailySnapshot(backup, original);
    assert.equal(report.openInbound, expected);
    assert.equal(report.receiptReviewRequired, true);
    const files = { 'state/db/bridge.db': fs.readFileSync(backup) };
    for (const file of ['sessions.json', conversationFile, 'reminders.json']) {
      const source = path.join(h.temp, 'state', file);
      if (fs.existsSync(source)) files['state/' + file] = fs.readFileSync(source, 'utf8');
    }
    assert.ok(files['state/sessions.json']);
    return files;
  }
  const { h: first, key } = await fixture(t);
  first.setMode('chat');
  fixturePrompt(first, () => ({ ok: false, error: { code: 'busy', message: 'try later' } }));
  for (const id of [121,122,123]) await submitOrderedGroup(first, id);
  assert.deepEqual(submittedOrder(first), [121]);
  const waiting = pairedFiles(first, 3);
  first.setReady(false);
  const { h: next } = await fixture(t, {}, { files: waiting });
  next.setMode('chat');
  const changed = plainGroupMessage(123);
  changed.message[0].data.text = changed.raw_message = 'different';
  await next.processInbound('group', 456, changed, next.recordInbound('group', 456, changed));
  assert.deepEqual(submittedOrder(next), []);
  next.pending.set(key, { kind: 'question', questions: [] });
  await next.replayInbox();
  await next.replayInbox();
  assert.equal(next.pending.has(key), true);
  assert.deepEqual(submittedOrder(next), [121,122,123]);
  next.pending.delete(key);
  const settled = pairedFiles(next, 0);
  const { h: last } = await fixture(t, {}, { files: settled });
  last.setMode('chat');
  await last.replayInbox();
  await submitOrderedGroup(last, 122);
  assert.equal(last.calls.prompts.length, 0);
  assert.equal(last.getInbox().stats().uncertain, 0);
});

test('life approval: console sends the visible draft id, returns delivery results and never infers success from command handling', async t => {
  const { h, requestRoute } = await fixture(t);
  let handled = 0;
  const draftId = 'a'.repeat(64);
  const reviews = [];
  h.setInnerLife({
    getState: () => ({ pendingLifeShare: { text: 'draft', target: 'group:456', createdAt: 10, expiresAt: 11 },
      lifeShare: { lastSentAt: 9, recent: [{ text: 'earlier', status: 'sent' }, { text: 'partial', at: 1, status: 'text-only' }] } }),
    getLifeShareReview: draft => ({ draftId: draft.text === 'draft' ? draftId : '', deliveryPending: true }),
    handleOwnerCommand: () => { handled++; return true; },
    reviewLifeShare: async (action, id) => {
      reviews.push([action, id]);
      if (id !== draftId) return { ok: false, status: 'draft-changed' };
      if (action === 'reviewed') return { ok: true, status: 'reviewed' };
      return { ok: false, status: 'delivery-unconfirmed', error: 'pending' };
    }
  });
  const route = '/api/inner-life/life-share';
  const post = payload => requestRoute(route, payload, null);
  const missing = await post({ action: 'approve' });
  assert.equal(missing.status, 409);
  assert.equal(handled, 0);
  assert.equal(reviews.length, 0);
  const snapshot = await requestRoute('/api/content', {}, null, null, true, 'GET');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.result.lifeShare.pending.draftId, draftId);
  assert.equal(snapshot.result.lifeShare.pending.deliveryPending, true);
  assert.equal(snapshot.result.lifeShare.last.partial, true);
  assert.equal(snapshot.result.lifeShare.last.text, 'partial');
  assert.equal(snapshot.result.lifeShare.last.at, 9);
  assert.equal((await post({ action: 'cancel', draftId: 'b'.repeat(64) })).result.status, 'draft-changed');
  const attempt = await post({ action: 'approve', draftId });
  assert.equal(attempt.status, 409);
  assert.equal(attempt.result.ok, false);
  assert.equal(attempt.result.status, 'delivery-unconfirmed');
  const done = await post({ action: 'reviewed', draftId });
  assert.equal(done.status, 200);
  assert.equal(done.result.status, 'reviewed');
  assert.equal(handled, 0);
  assert.equal(reviews.length, 3);
});

test('space reply: manual check holds the restart guard, refuses agents and reports busy without another scan', async t => {
  const f = await fixture(t, {}, { guarded: true, config: {
    simulation: { innerLife: { enabled: true, qzone: { enabled: true, commentReply: { enabled: true, mentionEnabled: false } } },
      nightQuiet: { enabled: false } }
  } });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { h, requestRoute } = f;
  const stateDir = path.join(h.temp, 'state');
  const inner = createInnerLife({ cfg: h.cfg, stateDir, api: h.api, log: () => {},
    isDshReady: () => true, getMode: () => 'simulation', isPaused: () => false });
  h.setInnerLife(inner);
  t.after(() => inner.stop());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const list = new URL(url).pathname.endsWith('/get_qzone_msg_list');
    if (list && ++calls === 1) { started.resolve(); await release.promise; }
    return new Response(JSON.stringify({ retcode: 0, status: 'ok', data: { msglist: [] } }));
  });
  const post = (agent = null) => requestRoute('/api/inner-life/qzone-comments/check', {}, agent);
  assert.equal((await post(true)).status, 403);
  const first = post();
  try {
    await Promise.race([started.promise, first.then(res => { throw new Error('Check returned ' + res.status); })]);
    const refusal = {};
    assert.equal(h.prepareGuardedRestart(refusal), false);
    assert.equal(refusal.reason, 'busy');
    const busy = await post();
    assert.equal(busy.status, 409);
    assert.equal(busy.result.ok, false);
    assert.equal(busy.result.result.status, 'busy');
    assert.equal(calls, 1);
  } finally { release.resolve(); await first; }
  assert.equal((await first).result.result.status, 'checked');
  assert.equal(h.prepareGuardedRestart(), true);
  const file = path.join(stateDir, 'qzone-comments.json');
  fs.writeFileSync(file, '{broken');
  const damaged = await post();
  assert.equal(damaged.status, 503);
  assert.equal(damaged.result.status.unavailable, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  fs.writeFileSync(file, JSON.stringify({ pendingCommentReply: { tid: 'fixture', reply: 'held',
    delivery: { at: 1, id: 'fixture' }, expiresAt: 1 } }));
  const uncertain = await post();
  assert.equal(uncertain.status, 409);
  assert.equal(uncertain.result.ok, false);
  assert.equal(uncertain.result.status.pendingReply.deliveryPending, true);
  assert.equal(calls, 1);
});

test('space reply: console never labels an unverified delivery or a skipped scan successful', async () => {
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8').replaceAll('\r', '');
  const start = html.indexOf("document.getElementById('qzoneCheckComments')?.addEventListener");
  const end = html.indexOf("document.getElementById('qzoneRun')", start);
  assert.ok(start > 0 && end > start);
  for (const status of ['state-unavailable', 'delivery-unconfirmed', 'paused', 'dryRun', 'busy', 'daily-limit', 'checked']) {
    const message = {};
    let click, refresh = 0;
    const document = { getElementById: id => id === 'qzoneCheckComments'
      ? { addEventListener: (_event, fn) => { click = fn; } } : message };
    const api = async () => ({ ok: status !== 'delivery-unconfirmed', result: { status } });
    new Function('document', 'api', 'refreshContent', html.slice(start, end))(document, api, async () => { refresh++; });
    await click();
    assert.equal(message.className === 'meta ok', status === 'checked', status);
    if (status === 'delivery-unconfirmed') assert.match(message.textContent, /核对/);
    assert.equal(refresh, 1);
  }
});

test('content approval: stale Qzone controls cannot send a group draft through the generic owner command', async t => {
  const { h, requestRoute } = await fixture(t);
  const share = { target: 'group:456', text: 'share' };
  let generic = 0;
  const calls = [];
  const draftId = 'd'.repeat(64);
  h.setInnerLife({
    getState: () => ({ pendingShare: share }),
    getContentReview: (kind, draft) => ({ draftId: kind === 'share' && draft === share ? draftId : '' }),
    handleOwnerCommand: async command => { if (command === '发' || command === '不发') generic++; return true; },
    reviewContentDraft: async (kind, action, id) => {
      calls.push([kind, action, id]);
      if (kind === 'qzone') return { ok: false, status: 'no-draft' };
      if (action === 'approve') return { ok: false, status: 'delivery-unconfirmed' };
      return { ok: true, status: 'reviewed' };
    }
  });
  const post = (kind, body) => requestRoute('/api/inner-life/' + kind, body, null);
  const noId = await post('qzone', { action: 'approve' });
  assert.equal(generic, 0);
  assert.equal(noId.status, 409);
  assert.equal((await post('share', { action: 'cancel' })).status, 409);
  assert.equal(calls.length, 0);
  const { result } = await requestRoute('/api/content', {}, null, null, true, 'GET');
  assert.ok(Object.values(result).some(v => v?.pendingShare?.draftId === draftId));
  const gone = await post('qzone', { action: 'approve', draftId });
  assert.equal(gone.status, 409);
  assert.equal(gone.result.status, 'no-draft');
  assert.equal((await post('share', { action: 'approve', draftId })).status, 409);
  assert.equal((await post('share', { action: 'reviewed', draftId })).result.status, 'reviewed');
  assert.deepEqual(calls, [['qzone', 'approve', draftId], ['share', 'approve', draftId], ['share', 'reviewed', draftId]]);
  assert.equal(generic, 0);
});

async function stagedShare(t, { files, restored = false, enabled = true, storage = true, conversation = { lastIncomingAt: 0 } } = {}) {
  const config = { sendDelayMs: 1, storage: { enabled: storage }, simulation: {
    sceneSticker: { enabled: true }, lifeShare: { enabled },
    innerLife: { enabled: true, groupShare: { enabled: true, maxPerDay: 20, minGapMs: 0, idleMs: 0 } },
    shareModules: { natural: { enabled: false } }
  } };
  const f = await fixture(t, {}, { files, config });
  const { h, key, requestRoute } = f;
  const stateDir = path.join(h.temp, 'state');
  const file = path.join(stateDir, 'inner-life.json');
  const save = value => fs.writeFileSync(file, JSON.stringify(value));
  const now = Date.now();
  const common = { target: key, createdAt: now, expiresAt: now + 3600000 };
  if (!restored) save({
    pendingLifeShare: { ...common, scene: 'reading', text: '刚读了一会儿书' },
    pendingShare: { ...common, text: '群分享正文' }
  });
  const inner = createInnerLife({
    cfg: h.cfg, stateDir, api: h.api, log: () => {}, sendToQQ: h.sendToQQ,
    onebotSend: async () => ({ message_id: 42 }),
    getMode: () => 'simulation', isPaused: () => false, isDshReady: () => true,
    getSimulationState: () => conversation, isSessionAllowedInCurrentMode: k => k === key,
    listChatTargets: () => ({ groups: [{ key }] }), mdToPlain: value => String(value ?? ''),
    shareQuotaReceipts: () => h.shareQuotaReceipts(),
    retireShareDelivery: (...args) => h.retireShareDelivery(...args)
  });
  h.setInnerLife(inner);
  t.after(() => inner.stop());
  const act = async (kind, action = 'approve') => {
    const current = inner.getState();
    const { draftId } = kind === 'life-share'
      ? inner.getLifeShareReview(current.pendingLifeShare)
      : inner.getContentReview('share', current.pendingShare);
    return requestRoute('/api/inner-life/' + kind, { action, draftId }, null);
  };
  const copy = () => {
    const db = h.getOutbox().db;
    const backup = db.backupTo(path.join(h.temp, 'share-backup'), 'copy', {
      reserve: name => fs.writeFileSync(name, '', { flag: 'wx' })
    });
    return { 'state/inner-life.json': fs.readFileSync(file), 'state/db/bridge.db': fs.readFileSync(backup) };
  };
  return { ...f, inner, act, copy, save };
}

test('approval preview: group and Qzone decisions display the entire publishable text, including the final link', async t => {
  const f = await stagedShare(t);
  const common = { createdAt: Date.now(), expiresAt: Date.now() + 3600000 };
  const group = 'x'.repeat(299) + '🐳 final group line https://example.invalid/final';
  const post = 'y'.repeat(199) + '🐳 final post line';
  f.h.cfg.simulation.innerLife.qzone = { enabled: true, maxChars: 300, visibility: 64 };
  f.save({ pendingShare: { ...common, target: f.key, text: group }, pendingDraft: { ...common, text: post } });
  const view = (await f.requestRoute('/api/content', {}, null, null, true, 'GET')).result;
  const candidate = view.share.pendingShare;
  const summary = f.h.buildLiveSnapshot().content;
  for (const clipped of [summary.share.pendingShare, summary.qzone.pendingDraft]) {
    assert.equal(clipped.draftId, undefined);
    assert.equal(clipped.text.includes('final'), false);
    assert.equal(clipped.text.isWellFormed(), true);
  }
  const res = await f.requestRoute('/api/inner-life/share', { action: 'approve', draftId: candidate.draftId }, null);
  assert.equal(res.result.status, 'delivery-unconfirmed');
  const pending = f.h.getOutbox().list().filter(r => r.kind === 'share').sort((a,b) => a.id - b.id);
  assert.equal(pending.map(row => row.payload.text).join(''), group);
  assert.equal(candidate.text, group);
  assert.equal(view.qzone.pendingDraft.text, post);
  assert.equal(view.qzone.pendingDraft.visibilityLabel, '仅自己可见');
  assert.equal(f.h.calls.sent.length, 0);
});

async function draftDecision(h, id, text, quote) {
  const event = { user_id: 123, sender: { user_id: 123 }, message_type: 'private', message_id: id, raw_message: text,
    message: [...(quote ? [{ type: 'reply', data: { id: quote } }] : []), { type: 'text', data: { text } }] };
  await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
}

test('approval preview: private inbox quotes address the exact post, never another current preview', async t => {
  const f = await stagedShare(t);
  const { h, inner } = f;
  const posts = [], real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (_url, options) => {
    posts.push(JSON.parse(options.body));
    return { ok: true, text: async () => JSON.stringify({ status: 'ok', data: { tid: 'fixture-quote' } }) };
  };
  h.cfg.features.qzone = true;
  h.cfg.simulation.innerLife.qzone = { enabled: true, visibility: 64 };
  h.bot.getMessage = async () => null;
  const common = { createdAt: Date.now(), expiresAt: Date.now() + 3600000 };
  f.save({ pendingDraft: { ...common, text: 'current post', messageId: '41' },
    pendingShare: { ...common, text: 'current share', target: f.key, messageId: '79' } });
  const inbound = async (id, text, quote) => {
    await draftDecision(h, id, text, quote);
    for (let i = 0; i < 100 && inner.isBusy(); i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(inner.isBusy(), false);
  };
  await inbound(7100, '重看说说草稿');
  assert.equal(String(inner.getState().pendingDraft.messageId), '42');
  await inbound(7101, '发说说', '41');
  await inbound(7102, '不发分享', '41');
  assert.equal(posts.length, 0, 'quoted old preview triggered publication');
  assert.ok(inner.getState().pendingShare);
  await inbound(7103, '不发分享', '79');
  assert.equal(inner.getState().pendingShare, null);
  await inbound(7104, '发说说', '42');
  await inbound(7104, '发说说', '42');
  await h.replayInbox();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].content, 'current post');
  assert.equal(posts[0].ugc_right, 64);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.sent.length, 0);
});

test('approval preview: a signature and a share cannot consume each other’s quoted decision', async t => {
  const f = await stagedShare(t);
  const { h, inner } = f;
  h.bot.getMessage = async () => null;
  const common = { createdAt: Date.now(), expiresAt: Date.now() + 3600000 };
  const signature = { ...common, text: 'signature', messageId: '200', messageIds: ['199','200'] };
  h.signatureState.pending = signature;
  f.save({ pendingShare: { ...common, text: 'share', target: f.key, messageId: '201' } });
  const inbound = (id, text, quote) => draftDecision(h, id, text, quote);
  await inbound(7200, '不发');
  assert.ok(h.signatureState.pending);
  assert.ok(inner.getState().pendingShare);
  await inbound(7201, '不发', '201');
  assert.ok(h.signatureState.pending);
  assert.equal(inner.getState().pendingShare, null);
  await inbound(7202, '不发签名', '199');
  assert.ok(h.signatureState.pending);
  await inbound(7203, '不发签名', '200');
  assert.equal(h.signatureState.pending, null);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.getOutbox().list().length, 0);
});

test('share queue: disabled owner-approved life and group messages cannot escape on reconnect or manual retry', async t => {
  const { h, act, inner } = await stagedShare(t);
  for (const kind of ['life-share', 'share']) {
    assert.equal((await act(kind)).result.status, 'delivery-unconfirmed');
  }
  const box = h.getOutbox();
  assert.equal(box.stats().pending, 2);
  h.cfg.simulation.lifeShare.enabled = false;
  h.cfg.features.shareModule = false;
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 0);
  for (const row of box.list({})) {
    assert.equal(row.state, 'dead');
    assert.equal(row.kind, 'share');
    assert.equal(box.retry(row.id), false);
  }
  assert.ok(inner.getState().pendingLifeShare.delivery.id);
  assert.ok(inner.getState().pendingShare.delivery.id);
  await h.sendToQQ('group:456', 'ordinary');
  assert.equal(h.calls.sent.length, 1);
});

test('share queue: a fresh worker validates the exact stored draft and expiry again before delivery', async t => {
  const first = await stagedShare(t);
  await first.act('life-share');
  const saved = first.copy();
  for (const mode of ['valid', 'expired', 'replaced', 'unreadable', 'missing', 'disabled']) {
    const files = { ...saved };
    const raw = JSON.parse(files['state/inner-life.json']);
    if (mode === 'expired') raw.pendingLifeShare.expiresAt = Date.now() - 1;
    if (mode === 'replaced') raw.pendingLifeShare.text = '另一份草稿';
    if (mode === 'missing') raw.pendingLifeShare = null;
    files['state/inner-life.json'] = mode === 'unreadable' ? '{' : JSON.stringify(raw);
    const next = await stagedShare(t, { files, restored: true, enabled: mode !== 'disabled' });
    next.h.setSnowlumaConnected(true);
    const box = next.h.getOutbox();
    await box.drain();
    await box.drain();
    assert.equal(next.h.calls.sent.length, mode === 'valid' ? 1 : 0, mode);
    if (mode === 'valid') {
      assert.equal(box.list({})[0].state, 'sent');
      assert.equal((await next.act('life-share')).result.ok, false);
      assert.equal(next.h.calls.sent.length, 1);
    }
  }
});

test('share queue: closing a hold cancels only its queued parts and fences later retries', async t => {
  const { h, act, key } = await stagedShare(t);
  await act('life-share');
  const box = h.getOutbox();
  const row = box.list({})[0];
  await act('share');
  await h.sendToQQ(key, 'ordinary');
  assert.equal((await act('life-share', 'reviewed')).result.ok, true);
  assert.equal(box.get(row.id).state, 'cancelled');
  assert.equal(box.retry(row.id), false);
  assert.equal(box.stats().pending, 2);
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.deepEqual(h.calls.sent.map(s => s.text), ['群分享正文', 'ordinary']);
});

test('share queue: review cannot close while a background gateway call is in progress', async t => {
  const { h, act, inner } = await stagedShare(t);
  await act('share');
  let enter, done;
  const started = new Promise(resolve => { enter = resolve; });
  const wait = new Promise(resolve => { done = resolve; });
  h.bot.sendGroupMessage = async () => { enter(); await wait; return { message_id: 44 }; };
  h.setSnowlumaConnected(true);
  const drain = h.getOutbox().drain();
  const running = await Promise.race([started.then(() => true), drain.then(() => false)]);
  assert.ok(running);
  let result;
  try { result = await act('share', 'reviewed'); }
  finally { done(); await drain; }
  assert.equal(result.status, 409);
  assert.equal(result.result.status, 'busy');
  assert.ok(inner.getState().pendingShare.delivery);
  assert.equal((await act('share', 'reviewed')).result.ok, true);
});

test('share queue: changing permissions while a direct send waits behind another message blocks the share', async t => {
  const { h, act, key } = await stagedShare(t, { storage: false });
  assert.equal(h.getOutbox(), null);
  const sent = [];
  let enter, done;
  const started = new Promise(resolve => { enter = resolve; });
  const wait = new Promise(resolve => { done = resolve; });
  h.bot.sendGroupMessage = async (_, msg) => { sent.push(msg); enter(); await wait; return { message_id: 45 }; };
  h.setSnowlumaConnected(true);
  const first = h.sendToQQ(key, 'ordinary');
  assert.equal(await Promise.race([started.then(() => true), first.then(() => false)]), true);
  const approve = act('life-share');
  await new Promise(resolve => setImmediate(resolve));
  h.cfg.simulation.lifeShare.enabled = false;
  done();
  await first;
  const result = await approve;
  assert.equal(result.result.ok, false);
  assert.deepEqual(sent, ['ordinary']);
});

async function stagedModule(t) {
  const f = await stagedShare(t);
  const { h, key, inner } = f;
  const id = 'fixture';
  const target = key;
  const entry = { id, targets: [target], enabled: true, template: 'fun', media: { mode: 'none' },
    facets: [{ id: 'note', template: 'fun' }], limits: { minPerDay: 2, maxPerDay: 2 } };
  h.cfg.simulation.shareModules = { modules: { [id]: entry }, limits: { windows: [{ start: 0, end: 24 }] },
    natural: { enabled: false } };
  const pending = { moduleId: id, target, title: 'sample', text: 'fixture message', facetId: 'note',
    links: [], createdAt: Date.now(), expiresAt: Date.now() + 600000 };
  const file = path.join(h.temp, 'state', 'share-modules.json');
  fs.writeFileSync(file, JSON.stringify({ modules: { [id]: { pending } } }));
  const current = () => inner.getShareModulesStatus().modules.find(m => m.id === id).pending;
  const close = reviewId => f.requestRoute('/api/inner-life/share-modules', { action: 'reviewed', id, reviewId }, null);
  return { ...f, id, current, entry, file, close };
}

test('share queue: module messages cannot be replayed after pause, target revocation, owner rejection or draft replacement', async t => {
  for (const mode of ['valid','pause','target','rejected','changed']) {
    const { inner, id, entry, file, h } = await stagedModule(t);
    const outcome = await inner.publishShareDraft(id);
    assert.equal(outcome.status, 'delivery-unconfirmed');
    const box = h.getOutbox();
    assert.equal(box.stats().pending, 1, mode);
    if (mode === 'pause') inner.setShareModulePaused(id, true);
    if (mode === 'target') entry.targets = ['group:777'];
    if (mode === 'rejected') await inner.handleOwnerCommand('不发分享 ' + id, { kind: 'private', isOwner: true });
    if (mode === 'changed') {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      state.modules[id].pending.text = 'changed while offline';
      fs.writeFileSync(file, JSON.stringify(state));
    }
    h.setSnowlumaConnected(true);
    await box.drain();
    assert.equal(h.calls.sent.length, mode === 'valid' ? 1 : 0, mode);
    assert.equal(box.list({})[0].state, mode === 'valid' ? 'sent' : mode === 'rejected' ? 'cancelled' : 'dead');
  }
});

test('share queue: the console can close only the module hold displayed to its owner', async t => {
  const { inner, id, current, close, h, file } = await stagedModule(t);
  const earlier = current();
  assert.ok(earlier.draftId);
  assert.equal((await close(earlier.draftId)).status, 409);
  assert.equal((await inner.publishShareDraft(id)).status, 'delivery-unconfirmed');
  const held = current();
  assert.equal(held.needsReview, true);
  assert.equal(held.draftId, '');
  assert.ok(held.reviewId);
  assert.notEqual(held.reviewId, earlier.draftId);
  assert.equal((await close(earlier.draftId)).status, 409);
  assert.equal(h.getOutbox().stats().pending, 1);
  assert.equal((await close(held.reviewId)).status, 200);
  assert.equal((await close(held.reviewId)).status, 409);
  assert.equal(current(), null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).modules[id].sentToday, 0);
  assert.equal(h.getOutbox().stats().pending, 0);
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain();
  assert.equal(h.calls.sent.length, 0);
});

test('share queue: missing or malformed approval metadata never becomes an ordinary message', async t => {
  const { h, key } = await stagedShare(t);
  const box = h.getOutbox();
  for (const [kind, dedupeKey] of [['text', 'lifeShare:' + key + ':123'], ['share', 'unknown'],
      ['text','share-delivery:broken:prefix'], ['share','share-delivery:broken:part']]) {
    box.prepareBatch({ key, kind, dedupeKey, parts: [{ text: 'do not send' }] }).close();
  }
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 0);
  assert.equal(box.stats().byState.dead, 4);
  assert.ok(box.list({}).every(row => !box.retry(row.id)));
});

test('share queue: uncertain evidence survives retirement and no longer permits a manual retry', async t => {
  const { h, act } = await stagedShare(t);
  h.setSnowlumaConnected(true);
  h.bot.sendGroupMessage = async () => { throw Object.assign(new Error('ambiguous'), { code: 'OUTBOX_TIMEOUT' }); };
  assert.equal((await act('share')).result.status, 'delivery-unconfirmed');
  const box = h.getOutbox(), row = box.list({})[0];
  assert.equal(row.state, 'uncertain');
  assert.equal((await act('share', 'reviewed')).status, 200);
  assert.equal(box.get(row.id).state, 'uncertain');
  assert.equal(box.retry(row.id), false);
});

test('share queue: interrupted natural shares and resets suppress the original queued parts only', async t => {
  const { h, act, key, inner, save } = await stagedShare(t);
  h.cfg.simulation.shareModules.natural.enabled = true;
  const state = inner.getState();
  state.pendingShare.item = { url: 'https://example.com/note' };
  save(state);
  await act('share');
  const box = h.getOutbox();
  assert.equal(box.stats().pending, 1);
  const row = box.list({})[0];
  assert.equal(row.kind, 'share');
  assert.ok(row.payload.shareGuard.deliveryId);
  assert.equal(JSON.stringify(row.payload.shareGuard).includes('群分享正文'), false);
  assert.equal(box.constructor.cancelChatForReset(box.db, key), 1);
  assert.equal(box.get(row.id).state, 'cancelled');
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 0);
});

test('share queue: a changed stored segment cannot borrow the original approval', async t => {
  const { h, act } = await stagedShare(t);
  await act('life-share');
  const box = h.getOutbox(), row = box.list({})[0];
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({ ...row.payload, text: 'changed after approval' }), row.id);
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 0);
  assert.equal(box.get(row.id).state, 'dead');
  assert.equal(box.retry(row.id), false);
});

test('share queue: an exact module hold cannot be closed while foreground delivery owns it', async t => {
  const { h, inner, id, current, close } = await stagedModule(t);
  let start, release;
  const entered = new Promise(resolve => { start = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  h.bot.sendGroupMessage = async () => { start(); await wait; return { message_id: 41 }; };
  h.setSnowlumaConnected(true);
  const sending = inner.publishShareDraft(id);
  const inFlight = await Promise.race([entered.then(() => true), sending.then(() => false)]);
  assert.ok(inFlight);
  let response;
  try { response = await close(current().reviewId); } finally { release(); }
  const final = await sending;
  assert.equal(response.status, 409);
  assert.equal(response.result.status, 'busy');
  assert.equal(final.status, 'sent');
  assert.equal(current(), null);
});

test('share queue: render live module state and dispatch actual control against offline SQLite', async t => {
  const { inner, id, requestRoute, h, current } = await stagedModule(t);
  assert.equal((await inner.publishShareDraft(id)).status,'delivery-unconfirmed');
  const content = await requestRoute('/api/content',{},null,null,true,'GET');
  assert.equal(content.status,200);
  const ui = new URL('../web/deck.html', import.meta.url);
  const html = fs.readFileSync(ui,'utf8').replace(/\r\n/g,'\n');
  const start=html.indexOf('    const sm = r.shareModules || { modules: [] };');
  const end=html.indexOf('    const of = r.ownerFeatures || {};',start);
  const hook=html.indexOf("document.getElementById('shareModulesBox')?.addEventListener('click'");
  const stop=html.indexOf('\n});',hook);
  assert.ok(start>0 && end>start && hook>end && stop>hook);
  let action, allowed = false, calls=0, reply;
  const panel={addEventListener:(_,fn)=>{action=fn;}}, message={};
  const doc={getElementById:name=>name==='shareModulesBox'?panel:message};
  new Function('r','document','esc','contentTime',html.slice(start,end))(content.result,doc,String,String);
  const match=/data-share-mod="reviewed" data-id="fixture" data-review-id="([a-f0-9]+)"/.exec(panel.innerHTML);
  assert.ok(match);
  assert.equal(match[1],current().reviewId);
  assert.ok(!panel.innerHTML.includes('data-share-mod="publish" data-id="fixture"'));
  const button={dataset:{shareMod:'reviewed',id,reviewId:match[1]}};
  new Function('document','api','confirm','refreshContent',html.slice(hook,stop+4))(doc,async (url,method,body)=>{
    calls++;
    assert.equal(method,'POST');
    reply=await requestRoute(url,body,null);
    return reply.result;
  },()=>allowed,async()=>{});
  const click=()=>action({target:{closest:()=>button}});
  await click();
  assert.equal(calls,0);
  assert.equal(h.getOutbox().stats().pending,1);
  allowed=true;
  await click();
  assert.equal(reply.status,200);
  assert.equal(current(),null);
  assert.equal(h.getOutbox().stats().byState.cancelled,1);
  await click();
  assert.equal(reply.status,409);
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain();
  assert.equal(h.calls.sent.length,0);
});

test('share queue: intact and damaged multi-part sends check the full batch before any segment', async t=>{
  for(const damaged of [false,true]){
    const {inner,h,save,act}=await stagedShare(t);
    const data=inner.getState();
    data.pendingShare.text='测试文字。'.repeat(1750);
    save(data);
    const status=await act('share');
    assert.equal(status.result.status,'delivery-unconfirmed');
    const box=h.getOutbox(), rows=box.list({limit:100});
    assert.ok(rows.length>1);
    const tail=rows.sort((a,b)=>a.id-b.id).at(-1);
    if(damaged) box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({...tail.payload,text:'different'}),tail.id);
    h.setSnowlumaConnected(true);
    await box.drain(100);
    assert.equal(h.calls.sent.length,damaged?0:rows.length);
    assert.equal(box.stats().pending,0);
  }
});

function shareSnapshot(h) {
  const db = h.getOutbox().db;
  const original = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
  const file = dailyBackup(db, path.join(h.temp, 'share-snapshot'), {
    reserve: name => fs.writeFileSync(name, '', { flag: 'wx', mode: 0o600 })
  });
  const state = fs.realpathSync.native(path.join(h.temp, 'state'));
  return { file, original, state, check: dir => inspectBackup(file, original, dir) };
}

for (const mode of ['foreground', 'delayed']) {
  test('history retirement: a pre-cleanup database cannot apply an already cleared repair again ' + mode, async t => {
    const delayed = mode === 'delayed';
    const f = delayed ? await stageDelayedReply(t) : await faultDelivery(t, 'send-message');
    const { h, st, key } = f;
    const box = h.getOutbox();
    const pattern = delayed ? 'outbox-reply:*' : 'outbox-history:*';
    const pending = () => box.db.get('SELECT COUNT(*) AS n FROM meta WHERE key GLOB ?', pattern).n;
    box.db.exec("CREATE TRIGGER stop_cleanup BEFORE DELETE ON meta WHEN OLD.key GLOB '" + pattern
      + "' BEGIN SELECT RAISE(ABORT, 'fixture cleanup outage'); END");
    if (delayed) {
      h.setSnowlumaConnected(true);
      await box.drain();
      assert.equal(st.lastReadThroughSeq, 1);
    } else {
      const result = await f.send();
      assert.equal(result.result.sent, 1);
      assert.equal(result.result.localUpdateFailed, true);
    }
    box.db.exec('DROP TRIGGER stop_cleanup');
    assert.equal(pending(), 1);
    assert.equal(h.saveExitState(), true);
    const expected = delayed ? ['fixture reply'] : ['part 0'];
    assert.deepEqual(await readSelfText(f), expected);
    const before = savedDeliveryFiles(h);
    const snap = shareSnapshot(h);
    const audit = () => inspectBackup(snap.file, snap.original, snap.state, { restore: true }).restoreReview;
    assert.equal(audit().replies.conflicts, 0);
    box.recover();
    assert.equal(pending(), 0);
    assert.deepEqual(await readSelfText(f), expected);
    assert.equal(st.sendTimes.length, 1);
    h.appendSimulationPoke(key, { sender: 'later', userId: '33', targetIsSelf: false });
    const after = savedDeliveryFiles(h);
    const chat = 'state/' + conversationFile;
    const record = JSON.parse(after[chat]).conversations[key];
    assert.equal(record[delayed ? 'delayedHistory' : 'foregroundHistory'], undefined);
    const reread = async (files, conflicts) => {
      const next = await fixture(t, {}, { files });
      const worker = next.h.getOutbox();
      next.h.setSnowlumaConnected(true);
      worker.recover();
      await worker.drain();
      worker.recover();
      assert.equal(next.h.calls.http.length + next.h.calls.sent.length, 0);
      assert.deepEqual(await readSelfText(next), expected);
      assert.equal(next.st.sendTimes.length, 1);
      assert.equal(next.st.lastReadThroughSeq || 0, delayed ? 1 : 0);
      const status = (await next.requestRoute('/api/status', {}, null)).result;
      assert.equal(status.replyCheckpointConflicts, conflicts);
      return next;
    };
    await reread(before, 0);
    await reread(after, 0);
    await reread({ ...after, [chat]: before[chat] }, 0);
    const mixed = await reread({ ...before, [chat]: after[chat] }, 1);
    assert.equal(audit().replies.conflicts, 1);
    assert.equal(audit().reviewRequired, true);
    assert.equal(mixed.st.unread.length, record.unread.length);
    assert.equal(mixed.h.getOutbox().db.get('SELECT COUNT(*) AS n FROM meta WHERE key GLOB ?', pattern).n, 1);
    assert.equal(mixed.h.saveExitState(), true);
    await reread(savedDeliveryFiles(mixed.h), 1);
  });
}

async function discardReply(f) {
  const { recentOutbox } = (await f.requestRoute('/api/reliability', {}, null)).result;
  const { id, revision } = recentOutbox.find(row => row.state === 'pending' && row.key === f.key);
  return f.requestRoute('/api/reliability/outbox/discard', { id, revision }, null);
}

test('history retirement: an old SQLite copy cannot reopen an operator-discarded queued reply', async t => {
  const f = await stageDelayedReply(t);
  assert.equal(f.h.saveExitState(), true);
  const before = savedDeliveryFiles(f.h);
  const snap = shareSnapshot(f.h);
  const response = await discardReply(f);
  assert.equal(response.status, 200);
  assert.equal(response.result.ok, true);
  assert.equal(response.result.localUpdateFailed, undefined);
  assert.equal(f.h.getOutbox().list()[0].state, 'cancelled');
  const chat = 'state/' + conversationFile;
  // The API acknowledgement must not depend on another chat event or orderly shutdown.
  const after = savedDeliveryFiles(f.h);
  for (const [files, expected] of [[after, 'cancelled'], [{ ...after, [chat]: before[chat] }, 'cancelled'],
    [{ ...before, [chat]: after[chat] }, 'uncertain']]) {
    const next = await fixture(t, {}, { files });
    next.h.setSnowlumaConnected(true);
    const box = next.h.getOutbox();
    box.recover();
    await box.drain();
    assert.equal(next.h.calls.http.length + next.h.calls.sent.length, 0, 'discarded text escaped');
    assert.equal(box.list()[0].state, expected);
    assert.equal(next.st.unread.length, 2);
    assert.equal(next.st.lastReadThroughSeq || 0, 0);
    assert.equal(box.retry(box.list()[0].id), false);
  }
  const review = inspectBackup(snap.file, snap.original, snap.state, { restore: true }).restoreReview;
  assert.equal(review.replies.conflicts, 1);
  assert.equal(review.reviewRequired, true);
});

test('history retirement: a failed chat save after discard keeps cancellation and reports the missing recovery proof', async t => {
  let deny = false;
  const f = await stageDelayedReply(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (deny && path.basename(file) === conversationFile) throw new Error('fixture disk full');
      return atomicWriteJson(file, data, ...args);
    }
  });
  const before = savedDeliveryFiles(f.h);
  deny = true;
  const response = await discardReply(f);
  assert.equal(response.result.ok, true);
  assert.equal(response.result.localUpdateFailed, true);
  assert.match(response.result.warning, /丢弃.*会话.*备份/);
  assert.equal(f.h.getOutbox().list()[0].state, 'cancelled');
  const current = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  assert.equal(current.h.getOutbox().list()[0].state, 'cancelled');
  deny = false;
  assert.equal(f.h.saveExitState(), true);
  const chat = 'state/' + conversationFile;
  const mixed = await fixture(t, {}, { files: { ...before, [chat]: savedDeliveryFiles(f.h)[chat] } });
  mixed.h.setSnowlumaConnected(true);
  await mixed.h.getOutbox().drain();
  assert.equal(mixed.h.calls.http.length, 0);
});

for (const mode of ['foreground', 'delayed']) {
  test('history retirement: ignored cleanup or checkpoint write retains one retryable repair ' + mode, async t => {
    for (const cause of ['delete', 'progress']) {
      const delayed = mode === 'delayed';
      const f = delayed ? await stageDelayedReply(t) : await faultDelivery(t, 'send-message');
      const box = f.h.getOutbox();
      const pattern = delayed ? 'outbox-reply:*' : 'outbox-history:*';
      const count = () => box.db.get('SELECT COUNT(*) AS n FROM meta WHERE key GLOB ?', pattern).n;
      const when = cause === 'delete' ? "DELETE ON meta WHEN OLD.key GLOB '" + pattern + "'"
        : "UPDATE ON meta WHEN OLD.key GLOB 'reply-checkpoint:*' AND EXISTS (SELECT 1 FROM outbox WHERE state='sent')";
      box.db.exec("CREATE TRIGGER ignore_cleanup BEFORE " + when + " BEGIN SELECT RAISE(IGNORE); END");
      if (delayed) {
        f.h.setSnowlumaConnected(true);
        await box.drain();
      } else {
        const result = await f.send();
        assert.equal(result.result.sent, 1);
        assert.equal(result.result.localUpdateFailed, true);
      }
      assert.equal(count(), 1, cause);
      const checkpoint = () => box.db.get("SELECT value FROM meta WHERE key GLOB 'reply-checkpoint:*'").value;
      const position = checkpoint();
      const expected = delayed ? ['fixture reply'] : ['part 0'];
      box.recover();
      assert.equal(count(), 1);
      assert.equal(checkpoint(), position);
      assert.deepEqual(await readSelfText(f), expected);
      box.db.exec('DROP TRIGGER ignore_cleanup');
      box.recover();
      assert.equal(count(), 0);
      assert.notEqual(checkpoint(), position);
      assert.equal(f.st.sendTimes.length, 1);
      assert.deepEqual(await readSelfText(f), expected);
      assert.equal(delayed ? f.h.calls.http.length : f.sent.length, 1);
      assert.equal((await f.requestRoute('/api/status', {}, null)).result.replyCheckpointConflicts, 0);
    }
  });
}

test('history retirement: an ignored delayed receipt marker cannot pass as a completed repair', async t => {
  const f = await stageDelayedReply(t);
  const box = f.h.getOutbox();
  box.db.exec("CREATE TRIGGER deny_marker BEFORE INSERT ON meta WHEN NEW.key GLOB 'outbox-reply:*' BEGIN SELECT RAISE(IGNORE); END");
  f.h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(f.h.calls.http.length, 1);
  assert.equal(box.list()[0].state, 'uncertain');
  assert.equal(box.needsReplyUpdate(f.batch), false);
  assert.equal(f.st.unread.length, 2);
  assert.equal(f.st.lastReadThroughSeq || 0, 0);
  box.db.exec('DROP TRIGGER deny_marker');
  const copy = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  copy.h.setSnowlumaConnected(true);
  copy.h.getOutbox().recover();
  await copy.h.getOutbox().drain();
  assert.equal(copy.h.calls.http.length + copy.h.calls.sent.length, 0);
  assert.equal(copy.h.getOutbox().list()[0].state, 'uncertain');
  assert.equal(copy.st.unread.length, 2);
});

test('history retirement: deferred tool reads verify insertion and retry a refused cleanup without resending', async t => {
  const f = await stageDelayedReply(t);
  const { h, key, st } = f;
  const box = h.getOutbox();
  const proof = h.captureSendGuard(key).stamp;
  // An intentionally unrelated proof must retire without reading either message.
  box.db.exec("CREATE TRIGGER ignore_read BEFORE INSERT ON meta WHEN NEW.key GLOB 'outbox-read:*' BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => box.deferReadUpdate(key, 1, proof));
  box.db.exec('DROP TRIGGER ignore_read');
  box.deferReadUpdate(key, 1, proof);
  box.db.exec("CREATE TRIGGER hold_read BEFORE DELETE ON meta WHEN OLD.key GLOB 'outbox-read:*' BEGIN SELECT RAISE(IGNORE); END");
  box.recover();
  assert.equal(box.stats().pendingReadUpdates, 1);
  box.db.exec('DROP TRIGGER hold_read');
  const later = Date.now() + 65000;
  box.now = () => later;
  await box.drainOnce();
  assert.equal(box.stats().pendingReadUpdates, 0);
  assert.equal(st.unread.length, 2);
  assert.equal(st.lastReadThroughSeq || 0, 0);
  assert.equal(h.calls.http.length + h.calls.sent.length, 0);
});

test('reply checkpoint: an older pending SQLite copy must not replay a delivered reply after ordinary JSON rewrites', async t => {
  const f = await stageDelayedReply(t);
  assert.equal(f.h.saveExitState(), true);
  const files = savedDeliveryFiles(f.h);
  const { file, original, state } = shareSnapshot(f.h);
  reminders.saveReminderStore(path.join(state, 'reminders.json'), { reminders: [] });
  const inspect = () => inspectBackup(file, original, state, { restore: true });
  assert.equal(inspect().restoreReview.reviewRequired, false, JSON.stringify(inspect().restoreReview));
  f.h.setSnowlumaConnected(true);
  await f.h.getOutbox().drain();
  assert.equal(f.h.calls.http.length, 1);
  assert.equal(f.st.lastReadThroughSeq, 1);
  f.h.appendSimulationPoke(f.key, { sender: 'after', userId: '44', targetIsSelf: false });
  const chat = 'state/' + conversationFile;
  files[chat] = savedDeliveryFiles(f.h)[chat];
  assert.equal(JSON.parse(files[chat]).conversations[f.key].delayedHistory, undefined);
  const mixed = inspect();
  const copy = await fixture(t, {}, { files });
  copy.h.setSnowlumaConnected(true);
  const box = copy.h.getOutbox();
  box.recover();
  await box.drain();
  assert.equal(copy.h.calls.http.length, 0, 'already delivered via the newer copy');
  assert.equal(box.findByDedupe(f.batch + '#0').state, 'uncertain');
  assert.equal(box.retry(box.list()[0].id), false);
  assert.equal(copy.st.lastReadThroughSeq, 1);
  assert.deepEqual(await readSelfText(copy), ['fixture reply']);
  assert.equal(mixed.restoreReview.replies.conflicts, 1);
  assert.equal(mixed.restoreReview.reviewRequired, true);
  assert.equal(mixed.restoreReview.sessions.mapping, 'matched');
  assert.equal(copy.h.saveExitState(), true);
  const again = await fixture(t, {}, { files: savedDeliveryFiles(copy.h) });
  const report = (await again.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(report.outbox.replyCheckpointConflicts, 1);
  assert.ok(report.storage.errors.includes('reply-checkpoint-conflict'));
  assert.equal(again.h.calls.http.length, 0);
});

test('reply checkpoint: older direct ledger cannot lose idempotency by switching the outbox on or off', async t => {
  const f = await directTextFixture(t);
  assert.equal(f.h.saveExitState(), true);
  const before = savedDeliveryFiles(f.h);
  const id = 'direct-checkpoint';
  assert.equal((await f.send(id)).status, 200);
  const files = { ...savedDeliveryFiles(f.h), 'state/db/bridge.db': before['state/db/bridge.db'] };
  for (const outboxEnabled of [false, true]) {
    const copy = await fixture(t, {}, { files, config: { storage: { outboxEnabled } } });
    copy.h.setSnowlumaConnected(true);
    const r = await copy.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['temporary fixture body'] }, true, id);
    assert.equal(copy.h.calls.http.length, 0);
    assert.equal(r.status, 409);
    assert.equal(r.result.deliveryPending, true);
    assert.doesNotMatch(JSON.stringify(r.result), /temporary fixture body|direct-checkpoint/);
    assert.equal(copy.h.getOutbox()?.list().length ?? 0, 0);
    assert.equal((await copy.requestRoute('/api/reliability', {}, null)).result.outbox.replyCheckpointConflicts, 1);
  }
});

test('reply checkpoint: a newer database and intact pairs allow receipt repair, including after pruning', async t => {
  const f = await stageDelayedReply(t);
  const box = f.h.getOutbox();
  f.h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(f.h.saveExitState(), true);
  const first = savedDeliveryFiles(f.h);
  const chat = 'state/' + conversationFile;
  const checkpoints = JSON.parse(first[chat]).replyCheckpoints;
  assert.equal(Object.keys(checkpoints ?? {}).length, 1);
  assert.doesNotMatch(JSON.stringify(checkpoints), /fixture reply|group:456|snapshot1/);
  const later = await f.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['next'] }, true, 'snapshot2');
  assert.equal(later.status, 200);
  const next = savedDeliveryFiles(f.h);
  const olderChat = await fixture(t, {}, { files: { ...next, [chat]: first[chat] } });
  olderChat.h.setSnowlumaConnected(true);
  const duplicate = await olderChat.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['next'] }, true, 'snapshot2');
  assert.equal(duplicate.result.duplicate, true);
  assert.equal(olderChat.h.calls.http.length, 0);
  const olderDb = await fixture(t, {}, { files: { ...first, [chat]: next[chat] } });
  assert.equal((await olderDb.requestRoute('/api/reliability', {}, null)).result.outbox.replyCheckpointConflicts, 1);
  pruneDatabase(box.db, { now: Date.now() + 40 * 86400000 });
  const after = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  after.h.setSnowlumaConnected(true);
  assert.equal((await after.requestRoute('/api/reliability', {}, null)).result.outbox.replyCheckpointConflicts, 0);
  assert.equal((await after.requestRoute('/api/simulation/send-message', { key: f.key, messages: ['ok'] }, true, 'snapshot3')).status, 200);
  assert.equal(after.h.calls.http.length, 1);
});

test('reply checkpoint: diverged copies of the same origin never authorize transport, unrelated targets stay usable', async t => {
  const a = await directTextFixture(t);
  assert.equal((await a.send('original-send')).status, 200);
  const common = savedDeliveryFiles(a.h);
  const b = await directTextFixture(t, {}, common);
  assert.equal((await a.send('branch-left')).status, 200);
  assert.equal((await b.send('branch-right')).status, 200);
  const chat = 'state/' + conversationFile;
  const left = savedDeliveryFiles(a.h)[chat];
  for (const extra of [false, true]) {
    if (extra) assert.equal((await b.send('right-again')).status, 200);
    const mixed = await fixture(t, {}, { files: { ...savedDeliveryFiles(b.h), [chat]: left } });
    mixed.h.setSnowlumaConnected(true);
    const blocked = await mixed.requestRoute('/api/simulation/send-message',
      { key: a.key, messages: ['temporary fixture body'] }, true, 'branch-left');
    assert.equal(mixed.h.calls.http.length, 0, 'longer branch is not evidence of ancestry');
    assert.equal(blocked.status, 409);
    mixed.h.setMode('closed-agent');
    const other = await mixed.requestRoute('/api/send/private', { userId: '123', message: 'independent' }, false, 'another-room');
    assert.equal(other.status, 200);
    assert.equal(mixed.h.calls.http.length, 1);
    const report = (await mixed.requestRoute('/api/reliability', {}, null)).result;
    assert.equal(report.outbox.replyCheckpointConflicts, 1);
    const saved = JSON.parse(savedDeliveryFiles(mixed.h)[chat]).replyCheckpoints;
    assert.equal(Object.keys(saved).length, 2);
    for (const [id, value] of Object.entries(JSON.parse(left).replyCheckpoints)) assert.deepEqual(saved[id], value);
  }
});

test('reply checkpoint: multiple attempts after the last successful JSON write can recover without retransmitting', async t => {
  let fail = false;
  const f = await directTextFixture(t, {
    coreAtomicWriteJson(name, data, options) {
      if (fail && path.basename(name) === conversationFile) throw new Error('simulated JSON write failure');
      atomicWriteJson(name, data, options);
    }
  });
  assert.equal((await f.send('before-failure')).status, 200);
  fail = true;
  for (const id of ['after-failure-1', 'after-failure-2']) {
    const r = await f.send(id);
    assert.equal(r.status, 200);
    assert.equal(r.result.localUpdateFailed, true);
  }
  const copy = await directTextFixture(t, {}, savedDeliveryFiles(f.h));
  assert.equal((await copy.send('after-failure-2')).result.duplicate, true);
  assert.equal(copy.h.calls.http.length, 0);
  assert.equal((await copy.send('after-recovery')).status, 200);
  assert.equal(copy.h.calls.http.length, 1);
});

test('reply checkpoint: an unwritable position cannot reach either gateway path', async t => {
  for (const direct of [false, true]) {
    const f = direct ? await directTextFixture(t) : await faultDelivery(t, 'send-message');
    const db = direct ? f.db : f.box.db;
    db.exec("CREATE TRIGGER deny_progress BEFORE INSERT ON meta WHEN NEW.key GLOB 'reply-checkpoint:*' BEGIN SELECT RAISE(IGNORE); END");
    const result = await f.send('refused-progress');
    assert.equal(result.status, direct ? 503 : 409);
    assert.equal(direct ? f.h.calls.http.length : f.sent.length, 0);
    if (!direct) {
      assert.equal(f.box.list()[0].state, 'uncertain');
      assert.equal(f.st.unread.length, 1);
    }
  }
});

test('reply checkpoint: the direct intent and its position commit together or neither survives', async t => {
  const f = await directTextFixture(t);
  const checkpoint = () => f.db.get("SELECT value FROM meta WHERE key GLOB 'reply-checkpoint:*'")?.value;
  assert.equal((await f.send('before-refusal')).status, 200);
  const prior = checkpoint();
  assert.ok(prior);
  f.db.exec("CREATE TRIGGER deny_claim BEFORE INSERT ON meta WHEN NEW.key GLOB 'reply-direct:*' BEGIN SELECT RAISE(IGNORE); END");
  assert.equal((await f.send('after-refusal')).status, 503);
  assert.equal(checkpoint(), prior);
  f.db.exec("DROP TRIGGER deny_claim; CREATE TRIGGER deny_position BEFORE UPDATE ON meta WHEN NEW.key GLOB 'reply-checkpoint:*' BEGIN SELECT RAISE(IGNORE); END");
  assert.equal((await f.send('during-refusal')).status, 503);
  assert.equal(checkpoint(), prior);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'reply-direct:*'").n, 1);
  assert.equal(f.h.calls.http.length, 1);
});

test('reply checkpoint: mismatched receipts cannot write local history or acknowledge the unread window', async t => {
  const f = await stageDelayedReply(t);
  f.h.setSnowlumaConnected(true);
  const box = f.h.getOutbox();
  box.onTerminal = null;
  await box.drain();
  assert.equal(f.h.calls.http.length, 1);
  assert.equal(box.needsReplyUpdate(f.batch), true);
  assert.equal(f.h.saveExitState(), true);
  const files = savedDeliveryFiles(f.h), chat = 'state/' + conversationFile;
  const data = JSON.parse(files[chat]);
  const target = Object.keys(data.replyCheckpoints)[0];
  data.replyCheckpoints[target] = randomUUID();
  const copy = await fixture(t, {}, { files: { ...files, [chat]: JSON.stringify(data) } });
  const restored = copy.h.getOutbox();
  restored.recover();
  assert.equal(restored.needsReplyUpdate(f.batch), true);
  assert.equal(copy.st.lastReadThroughSeq, 0);
  assert.deepEqual(await readSelfText(copy), []);
  assert.equal(copy.h.calls.http.length, 0);
  const clean = await fixture(t, {}, { files });
  clean.h.getOutbox().recover();
  assert.equal(clean.st.lastReadThroughSeq, 1);
  assert.deepEqual(await readSelfText(clean), ['fixture reply']);
  assert.equal(clean.h.calls.http.length, 0);
});

test('reply checkpoint: validation rejects a damaged ordinary reply even when the ledger positions match', async t => {
  for (const kind of ['tail', 'proof', 'pending-receipt', 'lost-marker-row']) {
    const f = await faultDelivery(t, 'send-message', 2);
    f.h.setSnowlumaConnected(false);
    assert.equal((await f.send()).result.queued, 2);
    assert.equal(f.h.saveExitState(), true);
    const [first, second] = f.box.list().reverse();
    const { db } = f.box;
    if (kind === 'tail') db.run('DELETE FROM outbox WHERE id=?', second.id);
    if (kind === 'proof') db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','altered') WHERE id=?", first.id);
    if (kind === 'pending-receipt') db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.historyReceipt',?) WHERE id=?", randomUUID(), first.id);
    if (kind === 'lost-marker-row') db.run("INSERT INTO meta(key,value) VALUES (?,?)", 'outbox-reply:' + first.payload.batch, '999');
    const { file, original, state } = shareSnapshot(f.h);
    reminders.saveReminderStore(path.join(state, 'reminders.json'), { reminders: [] });
    const report = inspectBackup(file, original, state, { restore: true });
    assert.equal(report.restoreReview.reviewRequired, true, kind);
    assert.equal(report.restoreReview.replies.invalidBatches, 1, kind);
    assert.equal(report.restoreReview.replies.conflicts, 0, kind);
    assert.doesNotMatch(JSON.stringify(report), /altered|group:456|fault-case|part 0/);
    f.h.setSnowlumaConnected(true);
    await f.box.drain();
    assert.deepEqual(f.sent, [], kind);
    assert.equal(f.st.unread.length, 1);
    assert.equal(f.box.get(first.id).state, 'uncertain', kind);
  }
});

test('reply checkpoint: diagnostics distinguish clean, stale and unreadable evidence without exposing it to agents', async t => {
  const seed = await directTextFixture(t);
  assert.equal((await seed.send('diagnostic-case')).status, 200);
  const files = savedDeliveryFiles(seed.h), chat = 'state/' + conversationFile;
  const page = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const ui = page.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  const doctor = fs.readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8');
  const start = doctor.indexOf('const conflicts = body.replyCheckpointConflicts;');
  const end = doctor.indexOf('const receive = receiveStatus(body.snowluma);', start);
  assert.ok(start >= 0 && end > start);
  const diagnose = new Function('body', 'add', doctor.slice(start, end));
  for (const [kind, count, severity] of [['matched', 0, 'ok'], ['stale', 1, 'fail'], ['invalid', null, 'fail']]) {
    const data = JSON.parse(files[chat]);
    const target = Object.keys(data.replyCheckpoints)[0];
    if (kind !== 'matched') data.replyCheckpoints[target] = kind === 'stale' ? randomUUID() : 'invalid-progress';
    const f = await fixture(t, {}, { files: { ...files, [chat]: data } });
    const body = (await f.requestRoute('/api/status', {}, null)).result;
    assert.equal(body.replyCheckpointConflicts, count);
    assert.equal((await f.requestRoute('/api/status', {}, true)).result.replyCheckpointConflicts, undefined);
    const results = [];
    diagnose(body, (...args) => results.push(args));
    assert.equal(results[0][1], severity);
    const report = (await f.requestRoute('/api/reliability', {}, null)).result;
    assert.equal(report.outbox.replyCheckpointConflicts, count);
    assert.equal(JSON.stringify([results, report]).includes(target), false);
    assert.equal(JSON.stringify([results, report]).includes(data.replyCheckpoints[target]), false);
    if (kind === 'matched') continue;
    const nodes = {}, document = { getElementById: id => nodes[id] ??= {} };
    await Function('document', 'api', 'esc', ui + '\nreturn refreshReliability')(
      document, async url => url === '/api/reliability' ? report : { entries: [] }, String)();
    assert.match(nodes.relMeta.textContent, /回复进度/);
    assert.equal(nodes.relMeta.className, 'meta err');
    f.h.setSnowlumaConnected(true);
    const blocked = await f.requestRoute('/api/simulation/send-message', { key: seed.key, messages: ['test'] }, true, 'different-id');
    assert.equal(blocked.status, 409);
    assert.equal(f.h.calls.http.length, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.h.temp, chat))).replyCheckpoints, data.replyCheckpoints);
  }
  const unknown = [];
  diagnose({}, (...args) => unknown.push(args));
  assert.equal(unknown[0][1], 'warn');
});

async function stickerFixture(t, { damaged = false } = {}) {
  const base = { id: 'catalog-1', localNote: 'before', desc: 'old', source: 'qq' };
  const state = { reject: false, edits: 0, saves: 0, fetched: [{ emoji_id: base.id, desc: 'old' }] };
  const f = await fixture(t, {
    saveStickerStore(file, entries) {
      state.saves++;
      if (state.reject) throw new Error('sample-disk-write');
      atomicWriteJson(file, entries);
    }
  }, { files: { 'state/stickers.json': damaged ? '{bad' : JSON.stringify([base]) } });
  const cfg = f.h.cfg.simulation;
  cfg.sticker = { enabled: true };
  cfg.tools = { ...cfg.tools, stickerNote: true, setStickerRemark: true, listStickers: true };
  f.h.bot.request = async (op, params) => {
    if (op === 'fetch_custom_face_detail') {
      if (state.onFetch) await state.onFetch();
      return { status: 'ok', retcode: 0, data: state.fetched };
    }
    assert.equal(op, 'modify_custom_face');
    state.edits++;
    if (state.onEdit) await state.onEdit();
    state.fetched = [{ emoji_id: base.id, desc: params.desc }];
    return { status: 'ok', retcode: 0 };
  };
  f.h.setSnowlumaConnected(true);
  const edit = (kind, agent) => f.requestRoute(agent ? '/api/simulation/sticker-' + kind : '/api/stickers/' + kind,
    { key: f.key, stickerId: base.id, note: 'after', remark: 'new' }, agent ? true : null);
  const sync = () => f.requestRoute('/api/stickers/sync', {}, null);
  const list = () => f.requestRoute('/api/stickers', {}, null, null, true, 'GET');
  const disk = () => JSON.parse(fs.readFileSync(path.join(f.h.temp, 'state', 'stickers.json'), 'utf8'));
  return { ...f, state, cfg, edit, sync, list, disk };
}

test('sticker storage: local edits commit once, with no phantom in memory or on disk after a failed save', async t => {
  for (const agent of [false, true]) {
    const { h, state, edit, disk, list } = await stickerFixture(t);
    h.setSnowlumaConnected(false);
    state.reject = true;
    const fail = await edit('note', agent);
    assert.equal(fail.status, 503);
    assert.equal(fail.result.ok, false);
    assert.doesNotMatch(JSON.stringify(fail.result), /sample-disk-write/);
    assert.equal(h.getStickerEntries()[0].localNote, 'before');
    assert.equal(disk()[0].localNote, 'before');
    assert.equal((await list()).result.writable, false);
    state.reject = false;
    const success = await edit('note', agent);
    assert.equal(success.status, 200);
    assert.equal(success.result.sticker.localNote, 'after');
    assert.equal(disk()[0].localNote, 'after');
    assert.equal((await list()).result.writable, true);
  }
});

test('sticker storage: manual refresh cannot acknowledge cached, offline, invalid or unpersisted results', async t => {
  const { h, state, cfg, sync, disk, list, key, requestRoute } = await stickerFixture(t);
  h.setSnowlumaConnected(false);
  assert.equal((await sync()).status, 503);
  assert.equal((await list()).result.fromCache, true);
  h.setSnowlumaConnected(true);
  cfg.sticker.enabled = false;
  assert.equal((await sync()).status, 403);
  cfg.sticker.enabled = true;
  for (const bad of [null, [{}], [{ emoji_id: 'other' }, null], [{ emoji_id: {} }]]) {
    state.fetched = bad;
    assert.equal((await sync()).status, 503);
    assert.equal((await list()).result.fromCache, true);
    assert.equal(state.saves, 0);
    assert.equal(disk()[0].localNote, 'before');
  }
  state.fetched = [{ emoji_id: 'catalog-1', desc: 'remote' }];
  state.reject = true;
  assert.equal((await sync()).status, 503);
  assert.equal((await list()).result.writable, false);
  const agentList = await requestRoute('/api/simulation/sticker-list', { key });
  assert.equal(agentList.result.writable, false);
  assert.equal(disk()[0].desc, 'old');
  state.reject = false;
  const fresh = await sync();
  assert.equal(fresh.status, 200);
  assert.ok(fresh.result.syncedAt > 0);
  assert.equal(disk()[0].desc, 'remote');
  assert.equal(disk()[0].localNote, 'before');
});

test('sticker storage: no QQ edit while local save fails or the file is unreadable', async t => {
  for (const damaged of [false, true]) {
    const { state, edit } = await stickerFixture(t, { damaged });
    state.reject = true;
    for (const agent of [false, true]) {
      assert.equal((await edit('remark', agent)).status, 503);
      assert.equal(state.edits, 0);
    }
  }
});

test('sticker storage: QQ confirmation survives local disk failure and recovery never repeats the edit', async t => {
  for (const agent of [false, true]) {
    const { state, h, sync, disk, edit, list } = await stickerFixture(t);
    state.onEdit = () => { state.reject = true; };
    const partial = await edit('remark', agent);
    assert.equal(partial.status, 503);
    assert.equal(partial.result.ok, false);
    assert.equal(partial.result.remoteUpdated, true);
    assert.equal(partial.result.retryable, false);
    assert.equal(state.edits, 1);
    assert.equal(disk()[0].desc, 'old');
    h.setSnowlumaConnected(false);
    assert.equal((await list()).result.writable, false);
    h.setSnowlumaConnected(true);
    state.reject = false;
    assert.equal((await sync()).status, 200);
    assert.equal(disk()[0].desc, 'new');
    assert.equal(disk()[0].localNote, 'before');
    assert.equal(state.edits, 1);
  }
});

test('sticker storage: recheck tool access after fetch and preserve a concurrent note across a QQ edit', async t => {
  const { state, cfg, edit, disk } = await stickerFixture(t);
  state.onFetch = () => { cfg.tools.setStickerRemark = false; };
  assert.equal((await edit('remark', true)).status, 403);
  assert.equal(state.edits, 0);
  cfg.tools.setStickerRemark = true;
  state.onFetch = null;
  state.onEdit = async () => { assert.equal((await edit('note', false)).status, 200); };
  const success = await edit('remark', true);
  assert.equal(success.status, 200);
  assert.equal(state.edits, 1);
  assert.equal(disk()[0].desc, 'new');
  assert.equal(disk()[0].localNote, 'after');
});

test('sticker storage: malformed local rows cannot disappear during an unrelated edit or refresh', async t => {
  const original = { id: 'valid', localNote: 'keep' };
  for (const invalid of [null, {}, { id: {} }, { id: 'valid' }]) {
    const before = JSON.stringify([original, invalid]);
    const { h, requestRoute } = await fixture(t, {}, { files: { 'state/stickers.json': before } });
    assert.equal((await requestRoute('/api/stickers/note', { stickerId: original.id, note: 'changed' }, null)).status, 503);
    assert.equal((await requestRoute('/api/stickers/sync', {}, null)).status, 503);
    assert.equal(fs.readFileSync(path.join(h.temp, 'state', 'stickers.json'), 'utf8'), before);
  }
});

test('sticker storage: late snapshot cannot undo a confirmed QQ remark, and lost acknowledgements require review', async t => {
  const { state, h, sync, edit, disk } = await stickerFixture(t);
  assert.equal((await sync()).status, 200);
  const prior = state.fetched;
  state.onFetch = async () => {
    state.onFetch = null;
    assert.equal((await edit('remark', false)).status, 200);
    state.fetched = prior;
  };
  assert.equal((await sync()).status, 503);
  assert.equal(state.edits, 1);
  assert.equal(h.getStickerEntries()[0].desc, 'new');
  assert.equal(disk()[0].desc, 'new');
  state.onEdit = () => { throw new Error('sample-remote-timeout'); };
  const unknown = await edit('remark', false);
  assert.equal(unknown.status, 502);
  assert.equal(unknown.result.remoteUpdated, null);
  assert.equal(unknown.result.retryable, false);
  assert.doesNotMatch(JSON.stringify(unknown.result), /sample-remote-timeout/);
  assert.equal(state.edits, 2);
});

// Run one finite in-memory DSH stream. The harness replaces the reconnect sleep,
// not the event handlers, text collector, send guard or outbox.
async function muxFixture(t, simulation = false, globals = {}, options = {}) {
  const repairs = [];
  const timers = new Set();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const f = await fixture(t, {
    ...globals,
    setTimeout(fn, ms) {
      if (ms === 1500) { repairs.push(fn); return { unref() {} }; }
      const timer = setTimeout(fn, ms);
      timers.add(timer);
      return timer;
    }
  }, { ...options, config: { sendDelayMs: 1, ...options.config } });
  const { h, st, key } = f;
  h.setInnerLife(null);
  if (!simulation) h.setMode('chat');
  const sessionId = await h.ensureSession(key);
  h.setSnowlumaConnected(true);
  st.unread = [{ seq: 1, ref: 'current' }];
  st.lastUnreadSeq = 1;
  st.modelSeenSeqs = new Set([1]);
  const event = (type, data = {}, turn = 7) => ({ type, data: { turn, ...data } });
  const start = event('turn/start');
  const text = event('assistant/message', { message: { content: [{ type: 'text', text: 'sample reply' }] } });
  const end = event('turn/end', { reason: { kind: 'completed' } });
  const invalid = event('turn/end', { reason: { kind: 'error', error: { message: 'Tool input is invalid JSON' } } });
  const call = (tool = 'send_message', callId = 'm1', args = {}) => event('tool/call', {
    name: 'mcp__snowluma__qq_' + tool, callId, arguments: { key, ...args }
  });
  const result = (receipt = { ok: true, key, sent: 1, failed: 0 }, callId = 'm1', isError = false) => event('tool/result', {
    message: { source: { callId }, isError, content: [{ type: 'text', text: typeof receipt === 'string' ? receipt : JSON.stringify(receipt) }] }
  });
  const snapshot = (...records) => ({ type: 'session/snapshot', sessionId,
    snapshot: { records: records.map((e, i) => i % 2 ? { type: 'event', event: e } : e) } });
  async function stream(...steps) {
    let exhausted = false, thrown;
    h.api.events.mux = async function* () {
      for (const step of steps) {
        if (typeof step === 'function') {
          try { await step(); } catch (error) { thrown = error; return; }
        } else {
          yield { payload: step.type === 'session/snapshot' ? step : { type: 'session/event', sessionId, event: step } };
        }
      }
      exhausted = true;
    };
    await h.runMuxFixture();
    if (thrown) throw thrown;
    assert.ok(exhausted, 'the bridge must consume the whole fixture stream');
  }
  const flush = async () => {
    for (const repair of repairs.splice(0)) await repair();
    await new Promise(resolve => setImmediate(resolve));
  };
  const rows = () => h.getOutbox().list({}).length;
  return { ...f, sessionId, event, start, text, end, invalid, call, result, snapshot, stream, repairs, flush, rows };
}

test('turn receipts: a restored plain reply forwards once even if an older completed turn used a tool', async t => {
  const m = await muxFixture(t);
  const historical = [m.start, m.call(), m.result(), m.end].map(e => ({ ...e, data: { ...e.data, turn: 6 } }));
  await m.stream(m.snapshot(...historical, m.start, m.text), m.end);
  assert.equal(m.rows(), 1);
  assert.equal(m.h.calls.sent.length, 1);
  assert.equal(m.st.unread.length, 1);
});

test('turn receipts: an in-flight snapshot never forwards a second copy or grants a new read cursor', async t => {
  for (const receipt of ['confirmed', 'pending', 'waiting', 'later', 'replayed']) {
    const m = await muxFixture(t);
    const snapshot = [m.start, m.call()];
    if (receipt === 'confirmed' || receipt === 'replayed') snapshot.push(m.result());
    if (receipt === 'pending') snapshot.push(m.result({ ok: false, deliveryPending: true }, 'm1', true));
    const later = receipt === 'later' ? [m.result()] : receipt === 'replayed' ? [m.start, m.call(), m.result()] : [];
    await m.stream(m.snapshot(...snapshot, m.text), ...later, m.end);
    assert.equal(m.rows(), 0, receipt);
    assert.equal(m.h.calls.sent.length, 0, receipt);
    assert.equal(m.st.unread.length, 1, receipt);
  }
});

test('turn receipts: duplicate live starts keep successful and unresolved tools bound to their original turn', async t => {
  for (const completed of [true, false]) {
    const m = await muxFixture(t);
    await m.stream(m.start, m.call(), ...(completed ? [m.result()] : []), m.start, m.text, m.end);
    assert.equal(m.rows(), 0);
    assert.equal(m.st.unread.length, completed ? 0 : 1);
  }
});

test('turn receipts: media suppresses re-forwarding without granting a text read, image listing stays read-only', async t => {
  for (const tool of ['send_voice', 'speak', 'send_image', 'send_sticker']) {
    const m = await muxFixture(t);
    await m.stream(m.start, m.call(tool), m.result({ key: m.key, ok: true, messageId: '1001' }), m.text, m.end);
    assert.equal(m.rows(), 0, tool);
    assert.equal(m.st.unread.length, 1);
  }
  const list = await muxFixture(t);
  await list.stream(list.start, list.call('list_images'), list.result({ ok: true, images: [] }), list.text, list.end);
  assert.equal(list.rows(), 1);
});

test('turn receipts: malformed JSON after a send or pending tool cannot request a second delivery', async t => {
  for (const prior of ['confirmed', 'pending', 'media', 'snapshot']) {
    const m = await muxFixture(t, true);
    const steps = prior === 'snapshot' ? [m.snapshot(m.start, m.call(), m.result())]
      : [m.start, m.call(prior === 'media' ? 'speak' : 'send_message')];
    if (prior === 'confirmed') steps.push(m.result());
    await m.stream(...steps, m.invalid, m.flush);
    assert.equal(m.h.calls.prompts.length, 0, prior);
  }
});

test('turn receipts: repair stays valid only for the same active session and latest turn', async t => {
  for (const change of ['none', 'session', 'newer', 'offline', 'disconnect', 'unread', 'epoch']) {
    const m = await muxFixture(t, true);
    const after = change === 'newer' ? [m.event('turn/start', {}, 8), m.event('turn/end', { reason: { kind: 'completed' } }, 8)] : [];
    await m.stream(m.start, m.invalid, ...after, async () => {
      if (change === 'session') m.h.state.sessions[m.key] = 'replacement';
      if (change === 'unread') ++m.st.lastUnreadSeq;
      if (change === 'epoch') m.h.state.deliveryEpochs = { [m.key]: 'different' };
      if (change === 'offline') m.h.setReady(false);
      if (change !== 'disconnect') await m.flush();
    });
    if (change === 'disconnect') await m.flush();
    if (change === 'offline') {
      m.h.setReady(true);
      await m.h.flushQueue(m.key);
    }
    assert.equal(m.h.calls.prompts.length, change === 'none' ? 1 : 0, change);
    if (change === 'none') {
      assert.equal(m.h.calls.prompts[0].sessionId, m.sessionId);
      assert.ok(!JSON.stringify(m.h.calls.prompts).includes('没有发出任何消息'));
    }
  }
});

test('turn receipts: a late call from an ended turn cannot acknowledge or suppress a different turn', async t => {
  const m = await muxFixture(t);
  const old = [m.call(), m.result()].map(e => ({ ...e, data: { ...e.data, turn: 6 } }));
  await m.stream(m.start, ...old, m.text, m.end);
  assert.equal(m.st.unread.length, 1);
  assert.equal(m.rows(), 1);
});

test('turn receipts: an accounting exception cannot lose the restored reply or release a pending send', async t => {
  for (const sending of [true, false]) {
    let faults = 0;
    const m = await muxFixture(t, false, {
      createTokenLedger: () => ({
        ingestBaseline() { faults++; throw new Error('fixture ledger error'); },
        ingestSnapshotRecords() {}, ingestEvent() {}, close() {}
      })
    });
    const history = [m.start, ...(sending ? [m.call()] : []), m.text];
    await m.stream(m.snapshot(...history), m.end);
    assert.equal(faults, 1);
    assert.equal(m.rows(), sending ? 0 : 1);
    assert.equal(m.st.unread.length, 1);
  }
});

test('turn receipts: a rejected send allows text recovery, whereas a lost MCP connection does not', async t => {
  for (const restored of [false, true]) {
    for (const allowed of [false, true]) {
      const m = await muxFixture(t);
      const result = m.result(allowed ? { ok: false, failed: 1, sent: 0 } : 'MCP connection lost', 'm1', true);
      const history = [m.start, m.call(), result, m.text];
      await m.stream(...(restored ? [m.snapshot(...history)] : history), m.end);
      assert.equal(m.rows(), allowed ? 1 : 0);
      assert.equal(m.st.unread.length, 1);
    }
  }
});

test('turn receipts: accept a live numeric ID as text but never bind an unidentified or conflicting result', async t => {
  for (const reason of ['numeric', 'missing', 'other-turn']) {
    const m = await muxFixture(t);
    const call = m.call('send_message', reason === 'missing' ? null : 12);
    const result = m.result(undefined, '12');
    if (reason === 'other-turn') result.data.turn = 9;
    await m.stream(m.start, call, result, m.text, m.end);
    assert.equal(m.rows(), 0);
    assert.equal(m.st.unread.length, reason === 'numeric' ? 0 : 1);
  }
});

test('turn receipts: overlapping turns and identical call IDs cannot swap the fallback decision or lose text', async t => {
  for (const restored of [false, true]) {
    for (const newerFirst of [false, true]) {
      const m = await muxFixture(t);
      const newer = e => ({ ...e, data: { ...e.data, turn: 8 } });
      const response = newer(m.event('assistant/message', {
        message: { content: [{ type: 'text', text: 'other reply' }] }
      }));
      const records = [m.start, m.call(), m.result(), m.text, newer(m.start), newer(m.call()),
        newer(m.result({ ok: false, failed: 1, sent: 0 }, 'm1', true)), response];
      const endings = [m.end, newer(m.end)];
      if (newerFirst) endings.reverse();
      await m.stream(...(restored ? [m.snapshot(...records)] : records), ...endings);
      assert.equal(m.rows(), 1);
      assert.equal(m.h.getOutbox().list({})[0].payload.text, 'other reply');
      assert.equal(m.st.unread.length, restored ? 1 : 0);
      assert.equal(m.h.collectors.size, 0);
    }
  }
});

test('turn receipts: absent turn numbers require unambiguous ownership and snapshots grant no read rights', async t => {
  for (const scenario of ['single', 'multiple', 'restored']) {
    const m = await muxFixture(t);
    const call = m.call(), result = m.result();
    delete call.data.turn;
    delete result.data.turn;
    const starts = scenario === 'multiple' ? [m.start, m.event('turn/start', {}, 8)] : [m.start];
    const history = [...starts, call, result, m.text];
    await m.stream(...(scenario === 'restored' ? [m.snapshot(...history)] : history), m.end);
    assert.equal(m.rows(), 0);
    assert.equal(m.st.unread.length, scenario === 'single' ? 0 : 1);
  }
});

test('turn receipts: an old open turn cannot bind its late tool to input offered to a newer turn', async t => {
  const m = await muxFixture(t);
  await m.stream(m.start, m.event('turn/start', {}, 8), m.call(), m.result(), m.end);
  assert.equal(m.st.unread.length, 1);
});

test('turn receipts: pending tools and superseded turns do not count as idle wakes', async t => {
  for (const scenario of ['pending', 'older', 'idle']) {
    const m = await muxFixture(t, true);
    m.st.wakeConfig.noActionCount = 1;
    m.st.lastActionAt = 0;
    const middle = scenario === 'pending' ? [m.call()] : scenario === 'older' ? [m.event('turn/start', {}, 8)] : [];
    await m.stream(m.start, ...middle, m.end);
    assert.equal(m.st.wakeConfig.noActionCount, scenario === 'idle' ? 2 : 1, scenario);
  }
});

test('turn receipts: new unread arriving during prompt repair cancels the submission', async t => {
  const m = await muxFixture(t, true);
  await m.stream(m.start, m.invalid, async () => {
    assert.equal(m.repairs.length, 1);
    const pending = m.repairs.shift()();
    m.st.lastUnreadSeq++;
    await pending;
    await m.flush();
  });
  assert.equal(m.h.calls.prompts.length, 0);
});

test('turn receipts: a rejected tool without a turn cannot clear a different call in a snapshot', async t => {
  const m = await muxFixture(t);
  const denial = m.result({ ok: false, failed: 1, sent: 0 }, 'm1', true);
  delete denial.data.turn;
  await m.stream(m.snapshot(m.start, m.call(), m.event('turn/start', {}, 8), denial,
    m.event('turn/end', { reason: { kind: 'completed' } }, 8), m.text), m.end);
  assert.equal(m.rows(), 0);
  assert.equal(m.st.unread.length, 1);
});

test('turn receipts: a live tool after snapshot recovery cannot assume a fresh read cursor', async t => {
  const m = await muxFixture(t);
  await m.stream(m.snapshot(m.start), m.call(), m.result(), m.text, m.end);
  assert.equal(m.rows(), 0);
  assert.equal(m.st.unread.length, 1);
});

test('turn receipts: snapshot recovery cannot manufacture an idle wake', async t => {
  const m = await muxFixture(t, true);
  m.st.wakeConfig.noActionCount = 1;
  m.st.lastActionAt = 0;
  await m.stream(m.snapshot(m.start), m.end);
  assert.equal(m.st.wakeConfig.noActionCount, 1);
});

test('turn receipts: an expired turn ending late cannot consume a newer wake lease or prompt a reminder', async t => {
  for (const alreadyStarted of [false, true]) {
    const m = await muxFixture(t, true);
    fixturePrompt(m.h, acceptedPrompt);
    const wake = async () => {
      m.h.simulationTurnStartAt.set(m.sessionId, Date.now() - m.h.TURN_BUSY_LEASE_MS - 5);
      await m.h.sendWakePrompt(m.key, 'question');
      assert.equal(m.h.calls.prompts.length, 1);
    };
    const next = m.event('turn/start', {}, 8);
    await m.stream(m.start, wake, ...(alreadyStarted ? [next] : []), m.end, async () => {
      await m.flush();
      assert.equal(m.h.calls.prompts.length, 1, 'no early reminder');
      assert.equal(m.h.isConversationBusy(m.key, m.st), true);
    }, ...(alreadyStarted ? [] : [next]), m.event('turn/end', { reason: { kind: 'completed' } }, 8), m.flush);
    assert.equal(m.h.calls.prompts.length, 2, 'the new wake still needs its own reminder');
  }
});

async function sendSilentNotice(m) {
  const before = m.h.calls.prompts.length;
  fixturePrompt(m.h, acceptedPrompt);
  const r = await m.requestRoute('/api/console/notify-ai', { key: m.key, message: 'operator instruction' }, null);
  assert.equal(r.result.ok, true);
  assert.equal(m.h.calls.prompts.length, before + 1);
  assert.equal(m.h.calls.prompts[before].sessionId, m.sessionId);
}

test('turn receipts: the old reply cannot claim a console notice submitted after its start', async t => {
  for (const order of ['old-first', 'new-first', 'old-before-start']) {
    const m = await muxFixture(t);
    const silentStart = m.event('turn/start', {}, 8);
    const silentText = m.event('assistant/message', { message: { content: [{ type: 'text', text: 'operator reply' }] } }, 8);
    const silentEnd = m.event('turn/end', { reason: { kind: 'completed' } }, 8);
    const last = order === 'old-first' ? [silentStart, silentText, m.end, silentEnd]
      : order === 'new-first' ? [silentStart, silentText, silentEnd, m.end] : [m.end, silentStart, silentText, silentEnd];
    await m.stream(m.start, m.text, () => sendSilentNotice(m), ...last);
    assert.equal(m.rows(), 1, order);
    assert.equal(m.h.getOutbox().list({})[0].payload.text, 'sample reply', order);
  }
});

test('turn receipts: a silent reply stays private after a stream reconnect, including an unobserved start', async t => {
  for (const started of [true, false]) {
    const m = await muxFixture(t);
    await sendSilentNotice(m);
    await m.stream(...(started ? [m.start] : []));
    await m.stream(m.snapshot(m.start, m.text), m.end);
    assert.equal(m.rows(), 0, 'never auto-forward a private notice response');
    const next = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
    await m.stream(next(m.start), next(m.text), next(m.end));
    assert.equal(m.rows(), 1, 'normal chat resumes');
  }
});

test('turn receipts: ordinary prompts ahead of a private instruction keep their original dispatch order', async t => {
  const m = await muxFixture(t);
  fixturePrompt(m.h, acceptedPrompt);
  await m.h.deliverPrompt(m.key, 'ordinary');
  await sendSilentNotice(m);
  const second = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
  const note = m.event('assistant/message', { message: { content: [{ type: 'text', text: 'operator reply' }] } }, 8);
  await m.stream(m.start, m.text, m.end, second(m.start), note, second(m.end));
  assert.equal(m.rows(), 1);
  assert.equal(m.h.getOutbox().list({})[0].payload.text, 'sample reply');
});

test('turn receipts: a rejected console notice must leave the next normal reply alone', async t => {
  for (const reply of [{ ok: false, error: { code: 'busy', message: 'busy' } },
    { ok: true, value: { accepted: true, command: { text: 'ignored' } } }]) {
    const m = await muxFixture(t);
    fixturePrompt(m.h, () => reply);
    await m.requestRoute('/api/console/notify-ai', { key: m.key, message: 'operator instruction' }, null);
    assert.equal(m.h.calls.prompts.length, 1);
    await m.stream(m.start, m.text, m.end);
    assert.equal(m.rows(), 1);
    assert.equal(m.h.getOutbox().list({})[0].payload.text, 'sample reply');
  }
});

test('turn receipts: a completed silent turn in a snapshot leaves the next reply visible', async t => {
  const m = await muxFixture(t);
  await sendSilentNotice(m);
  await m.stream(m.start);
  const next = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
  await m.stream(m.snapshot(m.start, m.text, m.end, next(m.start), next(m.text)), next(m.end));
  assert.equal(m.rows(), 1);
  assert.equal(m.h.prepareGuardedRestart(), true);
});

test('turn receipts: a silent response stays held if a preceding ordinary turn completed entirely offline', async t => {
  const m = await muxFixture(t);
  fixturePrompt(m.h, acceptedPrompt);
  await m.h.deliverPrompt(m.key, 'ordinary');
  await sendSilentNotice(m);
  await m.stream();
  const next = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
  await m.stream(m.snapshot(m.start, m.end, next(m.start), next(m.text)), next(m.end));
  assert.equal(m.rows(), 0);
});

test('turn receipts: a lost ordinary acceptance cannot expose the following operator reply', async t => {
  const m = await muxFixture(t);
  fixturePrompt(m.h, () => ({ ok: true, value: {} }));
  await assert.rejects(m.h.deliverPrompt(m.key, 'uncertain'), { code: 'DSH_PROMPT_UNCERTAIN' });
  await sendSilentNotice(m);
  await m.stream(m.start, m.text, m.end);
  assert.equal(m.rows(), 0);
});

test('turn receipts: a snapshot unrelated to a bound notice cannot revoke its protection', async t => {
  const m = await muxFixture(t);
  await sendSilentNotice(m);
  await m.stream(m.start);
  const old = frame => ({ ...frame, data: { ...frame.data, turn: 5 } });
  await m.stream(m.snapshot(old(m.start), old(m.end)), m.snapshot(m.start, m.text), m.end);
  assert.equal(m.rows(), 0);
});

test('turn receipts: a queued wake dispatched after disconnect gets a fresh completion lease', async t => {
  const m = await muxFixture(t, true);
  fixturePrompt(m.h, acceptedPrompt);
  m.h.setReady(false);
  await m.h.sendWakePrompt(m.key, 'question');
  assert.equal(m.h.calls.prompts.length, 0);
  await m.stream();
  m.h.setReady(true);
  await m.h.flushQueue(m.key);
  assert.equal(m.h.calls.prompts.length, 1);
  await m.stream(m.start, m.end, m.flush);
  assert.equal(m.h.calls.prompts.length, 2);
});

// Independently load the bridge again using only committed test files. Do
// not call saveExitState: a crash does not get a graceful shutdown hook.
function privateTurnFiles(h, storage = true) {
  const files = {};
  const mapping = 'state/sessions.json';
  files[mapping] = fs.readFileSync(path.join(h.temp, mapping), 'utf8');
  if (storage) {
    const db = h.getOutbox().db;
    const snapshot = db.backupTo(path.join(h.temp, 'turn-' + randomUUID()), 'copy', {
      reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
    });
    files['state/db/bridge.db'] = fs.readFileSync(snapshot);
  }
  return files;
}

async function restorePrivateTurn(t, m, files, storage = true, globals = {}) {
  const next = await muxFixture(t, false, globals, { files, config: { storage: { enabled: storage } } });
  assert.equal(next.h.calls.created.length, 0, 'resume the existing mapping');
  assert.equal(next.sessionId, m.sessionId);
  return next;
}

test('private turn recovery: a fresh bridge never forwards a notice response from an open snapshot', async t => {
  for (const phase of ['before-start', 'started', 'unconfirmed']) {
    const m = await muxFixture(t);
    if (phase === 'unconfirmed') {
      fixturePrompt(m.h, () => ({ ok: true, value: {} }));
      const r = await m.requestRoute('/api/console/notify-ai', { key: m.key, message: 'operator instruction' }, null);
      assert.equal(r.result.uncertain, true);
    } else await sendSilentNotice(m);
    if (phase === 'started') await m.stream(m.start);
    const copy = await restorePrivateTurn(t, m, privateTurnFiles(m.h));
    await copy.stream(copy.snapshot(copy.start, copy.text), copy.end);
    assert.equal(copy.rows(), 0, phase);
    assert.equal(copy.h.calls.sent.length, 0);
    const ordinary = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
    await copy.stream(ordinary(copy.start), ordinary(copy.text), ordinary(copy.end));
    assert.equal(copy.rows(), 1, 'ordinary chat still works');
  }
});

test('private turn recovery: either durable copy preserves privacy, including JSON-only mode', async t => {
  for (const scenario of ['json-only', 'mirror-only', 'old-database', 'old-json']) {
    const storage = scenario !== 'json-only';
    const m = await muxFixture(t, false, {}, { config: { storage: { enabled: storage } } });
    const old = privateTurnFiles(m.h, storage);
    await sendSilentNotice(m);
    await m.stream(m.start);
    const files = privateTurnFiles(m.h, storage);
    if (scenario === 'mirror-only') delete files['state/sessions.json'];
    if (scenario === 'old-json') files['state/sessions.json'] = old['state/sessions.json'];
    if (scenario === 'old-database') files['state/db/bridge.db'] = old['state/db/bridge.db'];
    const copy = await restorePrivateTurn(t, m, files, storage);
    await copy.stream(copy.snapshot(copy.start, copy.text), copy.end);
    assert.equal(copy.h.calls.sent.length, 0, scenario);
    if (storage) assert.equal(copy.rows(), 0);
    const ordinary = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
    await copy.stream(ordinary(copy.start), ordinary(copy.text), ordinary(copy.end));
    assert.equal(copy.h.calls.sent.length, 1, 'control: gateway is usable');
  }
});

test('private turn recovery: a known earlier turn stays visible when the notice starts after a crash', async t => {
  const m = await muxFixture(t);
  await m.stream(m.start, () => sendSilentNotice(m));
  const copy = await restorePrivateTurn(t, m, privateTurnFiles(m.h));
  const later = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
  const note = m.event('assistant/message', { message: { content: [{ type: 'text', text: 'operator reply' }] } }, 8);
  await copy.stream(copy.snapshot(copy.start, copy.text, later(copy.start), note), later(copy.end), copy.end);
  assert.equal(copy.rows(), 1);
  assert.equal(copy.h.getOutbox().list({})[0].payload.text, 'sample reply');
});

test('private turn recovery: a refused checkpoint prevents submission without blocking ordinary chat', async t => {
  for (const failure of ['disk', 'mirror']) {
    let fail = false;
    const m = await muxFixture(t, false, {
      coreAtomicWriteJson(file, value, ...args) {
        if (fail && failure === 'disk' && path.basename(file) === 'sessions.json') throw new Error('denied');
        return atomicWriteJson(file, value, ...args);
      },
      SessionMapStore: class extends SessionMapStore {
        saveAll(...args) {
          if (fail && failure === 'mirror') throw new Error('write refused');
          return super.saveAll(...args);
        }
      }
    });
    fail = true;
    const r = await m.requestRoute('/api/console/notify-ai', { key: m.key, message: 'operator instruction' }, null);
    assert.equal(m.h.calls.prompts.length, 0, failure);
    assert.equal(r.status, 503);
    assert.equal(r.result.uncertain, false);
    fail = false;
    await m.stream(m.start, m.text, m.end);
    assert.equal(m.rows(), 1, 'failed reservation must be removed');
  }
});

test('private turn recovery: summary dispatch is protected on disk before provider acceptance', async t => {
  const m = await muxFixture(t);
  const db = m.h.getOutbox().db;
  const map = new SessionMapStore({ db });
  let atDispatch;
  fixturePrompt(m.h, () => {
    atDispatch = { primary: JSON.parse(fs.readFileSync(path.join(m.h.temp, 'state/sessions.json'))),
      mirror: map.readPrivateTurns() };
    return acceptedPrompt();
  });
  m.h.appendSummary(m.key, 'sender', 'confidential fixture summary');
  assert.equal((await m.requestRoute('/api/social/flush', { key: m.key }, null)).status, 200);
  assert.deepEqual(atDispatch.primary.privateTurns, atDispatch.mirror);
  const slot = atDispatch.mirror[m.key];
  assert.deepEqual(slot.waiting, [true]);
  assert.doesNotMatch(JSON.stringify(slot), /confidential|sender|fixture|prompt|token|summary/i);
  const copy = await restorePrivateTurn(t, m, privateTurnFiles(m.h));
  await copy.stream(copy.start, copy.text, copy.end);
  assert.equal(copy.rows(), 0);
  const files = privateTurnFiles(copy.h);
  assert.equal(JSON.parse(files['state/sessions.json']).privateTurns?.[m.key], undefined);
  const clean = await restorePrivateTurn(t, copy, files);
  await clean.stream(clean.start, clean.text, clean.end);
  assert.equal(clean.rows(), 1);
});

test('private turn recovery: a silent no-op at either write boundary cannot grant permission to submit', async t => {
  for (const ignored of ['primary', 'mirror']) {
    let fail = false;
    const m = await muxFixture(t, false, {
      coreAtomicWriteJson(file, value, ...args) {
        if (fail && ignored === 'primary' && path.basename(file) === 'sessions.json') return;
        return atomicWriteJson(file, value, ...args);
      }
    });
    if (ignored === 'mirror') {
      m.h.getOutbox().db.exec("CREATE TRIGGER drop_guard BEFORE INSERT ON meta WHEN NEW.key='private-turns-v1' BEGIN SELECT RAISE(IGNORE); END");
    }
    fail = true;
    const r = await m.requestRoute('/api/console/notify-ai', { key: m.key, message: 'operator instruction' }, null);
    assert.equal(m.h.calls.prompts.length, 0, ignored);
    assert.equal(r.status, 503);
    assert.equal(r.result.uncertain, false);
  }
});

test('private turn recovery: console and backup report counts, never content or identifiers', async t => {
  const m = await muxFixture(t);
  await sendSilentNotice(m);
  await m.stream(m.start);
  assert.equal(m.h.saveExitState(), true);
  const { file, original, state } = shareSnapshot(m.h);
  const review = () => inspectBackup(file, original, state, { restore: true }).restoreReview;
  const matched = review();
  assert.equal(matched.sessions.mapping, 'matched');
  assert.equal(matched.sessions.privateSessions, 1);
  assert.equal(matched.reviewRequired, true);
  const report = async () => (await m.requestRoute('/api/reliability', {}, null)).result.prompts;
  const prompts = await report();
  assert.equal(prompts.privateSessions, 1);
  assert.doesNotMatch(JSON.stringify([matched.sessions, prompts]), /operator instruction|fixture-|group:|[a-f0-9]{64}/);
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const start = html.indexOf('const prompts = r.prompts || {};');
  const end = html.indexOf('const pendingIn = ', start);
  assert.ok(start > 0 && end > start);
  const render = new Function('r', 'const meta = { textContent: "" };' + html.slice(start, end) + '; return meta.textContent;');
  assert.match(render({ prompts }), /后台静默保护.*1/);
  assert.match(render({ prompts: { privateStateUnverified: true } }), /静默记录写入待核对/);
  const sessionFile = path.join(state, 'sessions.json');
  const persisted = JSON.parse(fs.readFileSync(sessionFile));
  delete persisted.privateTurns;
  fs.writeFileSync(sessionFile, JSON.stringify(persisted));
  assert.equal(review().sessions.mapping, 'mismatch', 'unchanged revision alone cannot prove a pair');
  assert.equal(review().reviewRequired, true);
  await m.stream(m.snapshot(m.start, m.text), m.end);
  assert.equal(m.rows(), 0);
  assert.equal((await report()).privateSessions, 0);
  assert.doesNotMatch(render({ prompts: await report() }), /后台静默保护/);
});

test('private turn recovery: interrupted scoped reset removes only the retired protection', async t => {
  for (const storage of [true, false]) {
    let deny = false;
    const m = await muxFixture(t, false, {
      coreAtomicWriteJson(file, value, ...args) {
        if (deny && path.basename(file) === 'sessions.json') throw new Error('interrupted reset');
        return atomicWriteJson(file, value, ...args);
      }
    }, { config: { storage: { enabled: storage } } });
    const other = 'private:123';
    await m.h.ensureSession(other);
    await sendSilentNotice(m);
    assert.equal((await m.requestRoute('/api/console/notify-ai', { key: other, message: 'second notice' }, null)).status, 200);
    m.h.api.sessions.list = async () => dshResult({ items: [] });
    deny = true;
    const r = await m.requestRoute('/api/session/reset', { key: other }, null);
    assert.equal(r.status, 503);
    deny = false;
    const files = privateTurnFiles(m.h, storage);
    for (const name of [conversationFile, 'session-reset.json']) {
      const file = path.join(m.h.temp, 'state', name);
      if (fs.existsSync(file)) files['state/' + name] = fs.readFileSync(file);
    }
    const copy = await restorePrivateTurn(t, m, files, storage);
    assert.equal(copy.h.state.sessions[other], undefined);
    assert.deepEqual(Object.keys(copy.h.state.privateTurns), [m.key]);
    if (storage) assert.deepEqual(Object.keys(new SessionMapStore({ db: copy.h.getOutbox().db }).readPrivateTurns()), [m.key]);
    await copy.stream(copy.snapshot(copy.start, copy.text), copy.end);
    assert.equal(copy.h.calls.sent.length, 0);
  }
});

test('private turn recovery: malformed guards cannot be erased by ordinary startup', async t => {
  const m = await muxFixture(t);
  await sendSilentNotice(m);
  const badJson = privateTurnFiles(m.h);
  const file = JSON.parse(badJson['state/sessions.json']);
  file.privateTurns[m.key].waiting = ['true'];
  badJson['state/sessions.json'] = file;
  const db = m.h.getOutbox().db;
  db.run("UPDATE meta SET value = ? WHERE key='private-turns-v1'", '{"broken":{}}');
  const badDb = privateTurnFiles(m.h);
  for (const files of [badJson, badDb]) {
    let writes = 0;
    await assert.rejects(fixture(t, {
      coreAtomicWriteJson(file, data, ...args) {
        if (path.basename(file) === 'sessions.json') writes++;
        return atomicWriteJson(file, data, ...args);
      }
    }, { files }), error => error.code === 'STORAGE_BOOT' && /后台静默保护/.test(error.message));
    assert.equal(writes, 0);
  }
});

test('private turn recovery: a queued ordinary prompt older than the restart wait cannot take a later notice', async t => {
  for (const restart of [false, true]) {
    let now = Date.now();
    const before = await muxFixture(t, false, { Date: class extends Date { static now() { return now; } } });
    fixturePrompt(before.h, acceptedPrompt);
    await before.h.deliverPrompt(before.key, 'waiting behind existing work');
    now += 6 * 60 * 1000;
    await sendSilentNotice(before);
    const m = restart ? await restorePrivateTurn(t, before, privateTurnFiles(before.h)) : before;
    const later = frame => ({ ...frame, data: { ...frame.data, turn: 8 } });
    const note = m.event('assistant/message', { message: { content: [{ type: 'text', text: 'operator reply' }] } }, 8);
    await m.stream(m.start, m.text, m.end, later(m.start), note, later(m.end));
    const texts = m.h.getOutbox().list({}).map(row => row.payload.text);
    assert.ok(!texts.includes('operator reply'));
    if (!restart) assert.deepEqual([...texts], ['sample reply']);
  }
});

test('private turn recovery: a stale mirror cannot move a notice onto a replacement session', async t => {
  const m = await muxFixture(t);
  await sendSilentNotice(m);
  const files = privateTurnFiles(m.h);
  const mapping = JSON.parse(files['state/sessions.json']);
  delete mapping.privateTurns;
  mapping.sessions[m.key] = 'replacement';
  mapping.sessionMapRevision = randomUUID();
  files['state/sessions.json'] = mapping;
  const next = await muxFixture(t, false, {}, { files });
  assert.equal(next.sessionId, 'replacement');
  assert.equal(next.h.state.privateTurns?.[m.key], undefined);
  await next.stream(next.start, next.text, next.end);
  assert.equal(next.rows(), 1);
});

test('private turn recovery: failed binding and completion writes keep earlier protection recoverable', async t => {
  let deny = false;
  const m = await muxFixture(t, false, {
    coreAtomicWriteJson(file, value, ...args) {
      if (deny && path.basename(file) === 'sessions.json') throw new Error('full');
      return atomicWriteJson(file, value, ...args);
    }
  });
  await sendSilentNotice(m);
  deny = true;
  await m.stream(m.start, m.text, m.end);
  assert.equal(m.rows(), 0);
  const queued = await restorePrivateTurn(t, m, privateTurnFiles(m.h));
  await queued.stream(queued.snapshot(queued.start, queued.text), queued.end);
  assert.equal(queued.rows(), 0);
  const status = async () => (await m.requestRoute('/api/reliability', {}, null)).result.prompts;
  assert.equal((await status()).privateStateUnverified, true);
  deny = false;
  assert.equal(m.h.saveExitState(), true);
  assert.equal((await status()).privateStateUnverified, false);
});

test('private turn recovery: ordinary chat does not rewrite session metadata per turn', async t => {
  let writes = 0;
  const m = await muxFixture(t, false, {
    coreAtomicWriteJson(file, value, ...args) {
      if (path.basename(file) === 'sessions.json') writes++;
      return atomicWriteJson(file, value, ...args);
    }
  });
  writes = 0;
  await m.h.deliverPrompt(m.key, 'ordinary');
  await m.stream(m.start, m.text, m.end);
  assert.equal(m.rows(), 1);
  assert.equal(writes, 0);
});

test('restart safety: operator sees failed silent cleanup until a fresh save is verified', async t => {
  for (const failure of ['json', 'mirror']) {
    let deny = false, exits = 0;
    const m = await muxFixture(t, false, {
      coreAtomicWriteJson(file, value, ...args) {
        if (deny && failure === 'json' && path.basename(file) === 'sessions.json') throw new Error('save failed');
        return atomicWriteJson(file, value, ...args);
      }
    }, { guarded: true });
    const { h, requestRoute } = m;
    const dir = path.join(h.temp, 'state');
    const poll = createSupervisorPoll({
      instance: h.supervisorInstance, dir, guarded: true, log: () => {}, status: h.supervisorStatus,
      prepareRestart: h.prepareGuardedRestart, shutdown: () => { exits++; }
    });
    const status = async () => (await requestRoute('/api/status', {}, null)).result;
    poll();
    assert.equal((await status()).supervisor?.privateStateUnverified, false);
    await sendSilentNotice(m);
    poll();
    const active = await status();
    assert.equal(active.privateSessions, 1);
    assert.equal(active.supervisor.privateSessions, 1);
    assert.equal(active.privateStateUnverified, false);
    const limited = (await requestRoute('/api/status', {}, true)).result;
    for (const k of ['privateSessions', 'privateStateUnverified', 'supervisor']) assert.equal(k in limited, false);
    const db = h.getOutbox().db;
    if (failure === 'mirror') db.exec("CREATE TRIGGER reject_privacy BEFORE DELETE ON meta WHEN OLD.key='private-turns-v1' BEGIN SELECT RAISE(IGNORE); END");
    deny = true;
    await m.stream(m.start, m.text, m.end);
    const now = await status();
    assert.equal(now.privateStateUnverified, true, failure);
    assert.equal(now.privateSessions, 0);
    assert.equal(now.supervisor.privateStateUnverified, true, 'live status precedes the next heartbeat');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'runtime-health.json'))).privateStateUnverified, false);
    poll();
    const dirty = (await status()).supervisor;
    assert.equal(dirty.stateWritable, true, 'not permanent read-only mode');
    assert.equal(dirty.privateStateUnverified, true);
    assert.equal(dirty.privateSessions, 0);
    const heartbeat = fs.readFileSync(path.join(dir, 'runtime-health.json'), 'utf8');
    for (const secret of [m.sessionId, m.key, 'operator instruction', 'sample reply', 'privateTurns']) {
      assert.equal(heartbeat.includes(secret), false);
    }
    const first = await requestRoute('/api/restart', {}, null);
    assert.equal(first.status, 202);
    poll();
    assert.equal(exits, 0);
    assert.deepEqual((await status()).supervisor.restart, { id: first.result.id, state: 'refused', reason: 'private' });
    if (failure === 'mirror') db.exec('DROP TRIGGER reject_privacy');
    deny = false;
    poll();
    assert.equal(exits, 0);
    assert.equal((await status()).privateStateUnverified, true, 'availability alone is insufficient');
    const next = await requestRoute('/api/restart', {}, null);
    assert.notEqual(next.result.id, first.result.id);
    poll();
    assert.equal(exits, 1);
    poll();
    const verified = await status();
    assert.equal(verified.privateStateUnverified, false);
    assert.equal(verified.supervisor.privateStateUnverified, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'sessions.json'))).privateTurns, {});
    assert.deepEqual(new SessionMapStore({ db }).readPrivateTurns(), {});
    assert.equal(h.calls.prompts.length, 1);
    assert.equal(h.calls.sent.length, 0);
  }
});

test('recovery audit: a bridge-written pair matches, an older pending snapshot conflicts with the new attempt', async t => {
  const { h, box, key, id } = await reminderRestoration(t);
  h.simulation.paused = true;
  const event = syntheticImage(576);
  await takeIncoming({ h }, event);
  h.syncReminderJobs();
  assert.equal(h.saveExitState(), true);
  const { file, original, state } = shareSnapshot(h);
  const check = () => inspectBackup(file, original, state, { restore: true });
  const pending = check();
  assert.equal(pending.restoreReview.sessions.unread, 1);
  assert.equal(pending.restoreReview.sessions.mapping, 'matched');
  assert.equal(pending.restoreReview.reminders.matchedParts, 1);
  assert.equal(pending.restoreReview.reviewRequired, false);
  assert.equal(h.calls.sent.length, 0);
  h.simulation.paused = false;
  await box.drain();
  assert.equal(box.reminderState(id, key), 'sent');
  const mixed = check();
  assert.equal(mixed.restoreReview.reviewRequired, true);
  assert.equal(mixed.restoreReview.reminders.conflicts, 1);
  assert.equal(mixed.restoreReview.reminders.unmatchedParts, 1);
  const current = dailyBackup(box.db, path.join(h.temp, 'new-recovery-point'), {
    reserve: name => fs.writeFileSync(name, '', { flag: 'wx', mode: 0o600 })
  });
  const closed = inspectBackup(current, original, state, { restore: true });
  assert.equal(closed.restoreReview.reminders.settledPending, 1);
  assert.equal(closed.receiptReviewRequired, true);
  assert.equal(h.calls.sent.length, 1);
  assert.equal(h.calls.prompts.length, 0);
});

test('recovery audit: a combined check includes the original share comparison and cannot bypass revoked approval', async t => {
  const { h, act, save, inner } = await stagedShare(t);
  await act('life-share');
  assert.equal(h.saveExitState(), true);
  const { file, original, state } = shareSnapshot(h);
  const check = () => inspectBackup(file, original, state, { restore: true });
  const matched = check();
  assert.equal(matched.shareReview.matched, 1);
  assert.equal(matched.restoreReview.approvals.byKind.life, 1);
  assert.equal(matched.restoreReview.reviewRequired, true);
  const prior = inner.getState();
  save({ ...prior, pendingLifeShare: null });
  const result = check();
  assert.equal(result.shareReview.mismatch, 1);
  assert.equal(result.restoreReview.reviewRequired, true);
  assert.equal(h.calls.sent.length, 0);
});

test('recovery audit: compare life and group approvals only when requested and keep receipts unresolved', async t => {
  const { h, act, save, inner, key } = await stagedShare(t);
  for (const kind of ['life-share', 'share']) assert.equal((await act(kind)).result.status, 'delivery-unconfirmed');
  const { check, state, file } = shareSnapshot(h);
  const ledger = path.join(state, 'inner-life.json');
  const before = [file, ledger].map(f => fs.readFileSync(f));
  const offline = check();
  assert.equal(offline.shareReview.unchecked, 2);
  const paired = check(state);
  assert.equal(paired.receiptReviewRequired, true);
  assert.deepEqual(paired.shareReview, { openParts: 2, legacy: 0, invalid: 0, unchecked: 0,
    unavailable: 0, mismatch: 0, matched: 2, unclassifiedText: 0 });
  assert.deepEqual([file, ledger].map(f => fs.readFileSync(f)), before);
  const draft = inner.getState();
  for (const value of [key, file, state, draft.pendingLifeShare.text, draft.pendingShare.delivery.id]) {
    assert.equal(JSON.stringify(paired).includes(value), false);
  }
  draft.pendingLifeShare.text = 'changed in a later copy';
  save(draft);
  const changed = check(state);
  assert.equal(changed.shareReview.matched, 1);
  assert.equal(changed.shareReview.mismatch, 1);
  assert.deepEqual(check(), offline);
  draft.pendingShare = null;
  save(draft);
  assert.equal(check(state).shareReview.mismatch, 2);
  fs.writeFileSync(ledger, '{');
  assert.equal(check(state).shareReview.unavailable, 2);
  assert.equal(fs.readFileSync(ledger, 'utf8'), '{');
  fs.unlinkSync(ledger);
  assert.equal(check(state).shareReview.unavailable, 2);
  assert.equal(fs.existsSync(ledger), false);
  assert.throws(() => check('state'), /absolute state/);
  assert.throws(() => check(path.join(state, 'absent')), /state directory/);
  assert.equal(h.calls.sent.length, 0);
});

test('recovery audit: bind module holds to their own ledger without loading configuration', async t => {
  const { h, inner, id, file } = await stagedModule(t);
  assert.equal((await inner.publishShareDraft(id)).status, 'delivery-unconfirmed');
  const { check, state } = shareSnapshot(h);
  fs.writeFileSync(path.join(state, 'inner-life.json'), '{');
  const original = fs.readFileSync(file);
  const report = check(state).shareReview;
  assert.ok(report.openParts > 0);
  assert.equal(report.matched, report.openParts);
  assert.deepEqual(fs.readFileSync(file), original);
  const raw = JSON.parse(original);
  raw.modules[id].pending.delivery.id = randomUUID();
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(check(state).shareReview.mismatch, report.openParts);
  fs.writeFileSync(file, '{"modules":[]}');
  assert.equal(check(state).shareReview.unavailable, report.openParts);
  fs.unlinkSync(file);
  assert.equal(check(state).shareReview.unavailable, report.openParts);
  assert.equal(fs.existsSync(file), false);
  assert.equal(h.calls.sent.length, 0);
});

test('recovery audit: classify only unresolved parts and distinguish legacy, corrupt and ordinary text', async t => {
  const { h, key } = await stagedShare(t);
  const box = h.getOutbox();
  for (const [kind, marker, state] of [
    ['text', 'lifeShare:old#0', 'sending'], ['text', 'parts:untyped#0', 'pending'],
    ['share', 'bad#0', 'uncertain'], ['text', 'share-delivery:missing#0', 'pending'],
    ['text', 'reply:old#0', 'pending'], ['text', 'reminder:legacy#0', 'pending'],
    ['share', 'settled#0', 'sent'], ['share', 'discarded#0', 'cancelled'], ['share', 'manual#0', 'dead']
  ]) {
    box.db.run('INSERT INTO outbox(key,kind,dedupe_key,state,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,1,1)',
      key, kind, marker, state, '{}');
  }
  const { check, state } = shareSnapshot(h);
  const report = check(state);
  assert.deepEqual(report.shareReview, { openParts: 3, legacy: 1, invalid: 2, unchecked: 0,
    unavailable: 0, mismatch: 0, matched: 0, unclassifiedText: 1 });
  assert.equal(report.openReminderParts, 1);
  assert.equal(h.calls.sent.length, 0);
});

test('recovery audit: changed settled segment invalidates every remaining part in its batch', async t => {
  const { h, act, save, inner } = await stagedShare(t);
  const data = inner.getState();
  data.pendingShare.text = '测试文字。'.repeat(1750);
  save(data);
  assert.equal((await act('share')).result.status, 'delivery-unconfirmed');
  const box = h.getOutbox();
  const rows = box.list({ limit: 100 }).sort((a,b) => a.id - b.id);
  assert.ok(rows.length > 1);
  box.db.run("UPDATE outbox SET state='sent', payload_json=? WHERE id=?",
    JSON.stringify({ ...rows[0].payload, text: 'changed segment' }), rows[0].id);
  const { check, state } = shareSnapshot(h);
  const report = check(state);
  assert.equal(report.shareReview.invalid, rows.length - 1);
  assert.equal(report.shareReview.matched, 0);
  assert.equal(h.calls.sent.length, 0);
});

test('recovery audit: do not read linked state or trust a companion replaced during verification', async t => {
  const { h, act } = await stagedShare(t);
  await act('life-share');
  const { check, state } = shareSnapshot(h);
  const ledger = path.join(state, 'inner-life.json');
  const before = fs.readFileSync(ledger);
  const stat = fs.lstatSync;
  const read = fs.readFileSync;
  let linked = true;
  let reads = 0;
  try {
    fs.lstatSync = function (name, ...args) {
      const result = stat.call(this, name, ...args);
      if (name === ledger && linked) return { isFile: () => true, nlink: 2n, size: 1n };
      return result;
    };
    fs.readFileSync = function (name, ...args) {
      const data = read.call(this, name, ...args);
      if (name === ledger) {
        reads++;
        fs.writeFileSync(name, '{}');
      }
      return data;
    };
    assert.equal(check(state).shareReview.unavailable, 1);
    assert.equal(reads, 0);
    linked = false;
    assert.throws(() => check(state), /Share state changed/);
    assert.equal(reads, 1);
  } finally {
    fs.readFileSync = read;
    fs.lstatSync = stat;
    fs.writeFileSync(ledger, before);
  }
  assert.equal(check(state).shareReview.matched, 1);
  assert.equal(h.calls.sent.length, 0);
});

test('share budget: queued approvals obey a reduced cap on reconnect and on manual retry', async t => {
  for (const policy of ['shared', 'local', 'global', 'group', 'allowed']) {
    const { h, inner, id, file, entry } = await stagedModule(t);
    const settings = h.cfg.simulation.shareModules;
    const force = policy !== 'shared';
    assert.equal((await inner.publishShareDraft(id, { force })).status, 'delivery-unconfirmed');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(saved.modules[id], { dailyTarget: 2, sentToday: 1 });
    fs.writeFileSync(file, JSON.stringify(saved));
    if (policy === 'shared') settings.limits.moduleMaxPerDay = 1;
    if (policy === 'local') entry.limits.maxPerDay = 1;
    if (policy === 'global') settings.limits.globalMaxPerDay = 0;
    if (policy === 'group') settings.limits.perGroupPerHour = 0;
    if (policy === 'allowed') settings.limits.moduleMaxPerDay = 2;
    const status = inner.getShareModulesStatus().modules.find(item => item.id === id);
    if (policy === 'shared' || policy === 'local') {
      assert.equal(status.maxPerDay, 1);
      assert.equal(status.dailyTarget, 1);
    }
    const box = h.getOutbox();
    h.setSnowlumaConnected(true);
    await box.drain();
    const [row] = box.list({});
    assert.equal(row.state, policy === 'allowed' ? 'sent' : 'dead', policy);
    if (policy !== 'allowed') assert.equal(box.retry(row.id), false);
    await box.drain();
    assert.equal(h.calls.sent.length, policy === 'allowed' ? 1 : 0, policy);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).modules[id].sentToday, 1);
  }
});

test('share budget: zero cap prevents first approval without consuming the draft or opening a queue item', async t => {
  const { h, inner, id, current } = await stagedModule(t);
  h.cfg.simulation.shareModules.limits.moduleMaxPerDay = 0;
  const before = current().draftId;
  h.setSnowlumaConnected(true);
  for (const force of [false, true]) {
    assert.equal((await inner.publishShareDraft(id, { force })).status, 'daily-done');
    assert.equal(current().draftId, before);
  }
  assert.equal(h.getOutbox().list({}).length, 0);
  assert.equal(h.calls.sent.length, 0);
  h.cfg.simulation.shareModules.limits.moduleMaxPerDay = 1;
  assert.equal((await inner.publishShareDraft(id, { draftId: before })).status, 'sent');
  assert.equal(h.calls.sent.length, 1);
  assert.equal(inner.getShareModulesStatus().modules.find(item => item.id === id).dailyTarget, 1);
});

test('recall settings: wake delivery uses the live confidence floor, including zero, without deleting facts', async t => {
  const { h, st, key } = await fixture(t);
  const db = h.getOutbox().db;
  const store = new MemoryStore({ db });
  const settings = h.cfg.simulation.memory;
  const query = '蓝桔记录';
  st.recentMessages = [{ sender: 'test', plain: query, isSelf: false, time: Date.now() }];
  const render = () => h.renderWakePrompt(key, 'timeout').text;
  const add = (suffix, confidence) => store.remember({ scope: 'group', ownerKey: key, fact: query + suffix, confidence });
  add('存疑甲', 0.75);
  add('存疑乙', 0);
  add('可信丙', 0.95);
  store.remember({ scope: 'global', source: 'personal', fact: '独立个人记忆丁', confidence: 0.65 });
  settings.minConfidence = 0.95;
  const strict = render();
  assert.ok(strict.includes('可信丙'));
  assert.ok(!/存疑甲|存疑乙|独立个人记忆丁/.test(strict));
  settings.minConfidence = 0;
  const relaxed = render();
  for (const value of ['存疑甲', '存疑乙', '可信丙', '独立个人记忆丁']) assert.ok(relaxed.includes(value), value);
  assert.equal(store.list({ ownerKey: key }).find(f => f.fact.endsWith('存疑乙')).confidence, 0);
  settings.minConfidence = 0.95;
  st.unread = [{ seq: 1, messageId: '1', text: query }];
  st.lastUnreadSeq = 1;
  fixturePrompt(h, () => acceptedPrompt());
  await h.sendWakePrompt(key, 'question');
  assert.equal(h.calls.prompts.length, 1);
  const actual = h.calls.prompts[0].content[0].text;
  assert.ok(actual.includes('可信丙'));
  assert.ok(!/存疑甲|存疑乙|独立个人记忆丁/.test(actual));
  assert.equal(h.calls.sent.length, 0);
});

test('recall settings: shortening a prompt drops an oversized fact at a complete line boundary', async t => {
  const { h, st, key } = await fixture(t);
  const db = h.getOutbox().db;
  const store = new MemoryStore({ db });
  const query = '蓝桔记录';
  const fact = query + '长句样例' + '字'.repeat(115);
  store.remember({ scope: 'group', ownerKey: key, fact, confidence: 0.9 });
  st.recentMessages = [{ sender: 'test', plain: query, isSelf: false, time: Date.now() }];
  h.cfg.simulation.memory.maxChars = 400;
  assert.ok(h.renderWakePrompt(key, 'timeout').text.includes(fact));
  h.cfg.simulation.memory.maxChars = 100;
  st.unread = [{ seq: 1, messageId: '1', text: query }];
  st.lastUnreadSeq = 1;
  fixturePrompt(h, () => acceptedPrompt());
  await h.sendWakePrompt(key, 'question');
  assert.equal(h.calls.prompts.length, 1);
  assert.ok(!h.calls.prompts[0].content[0].text.includes('长句样例'));
  const block = options => store.contextBlock(query, { ownerKey: key, ...options });
  const exact = block({ maxChars: 400 });
  assert.ok(exact.includes(fact));
  assert.equal(block({ maxChars: exact.length - 1 }), '');
  assert.equal(block({ maxChars: exact.length }), exact);
  assert.equal(block({ minConfidence: 0.91 }), '');
});

test('share budget: editing an unrelated label preserves zero and rejects an empty or fractional limit', async t => {
  const { h, inner, entry, id } = await stagedModule(t);
  entry.limits.maxPerDay = 0;
  const mod = inner.getShareModuleConfig(id);
  assert.equal(mod.limits.maxPerDay, 0);
  const html = fs.readFileSync(new URL('../web/deck.html', import.meta.url), 'utf8');
  const start = html.indexOf('function renderShareModuleEditor(');
  const end = html.indexOf("document.getElementById('shareModulesBox')?.addEventListener", start);
  assert.ok(start > 0 && end > start);
  const controls = {};
  const doc = {
    getElementById: name => controls[name] ??= { value: '' },
    querySelectorAll: () => mod.targets.map(value => ({ value }))
  };
  const edits = [];
  const post = async (url, method, body) => {
    edits.push(inner.updateShareModuleConfig(body.id, JSON.parse(body.configJson)));
    return edits.at(-1);
  };
  const render = new Function('document', 'api', 'refreshContent', 'contentState', 'esc',
    html.slice(start, end) + '\nreturn renderShareModuleEditor;')(doc, post, async () => {}, {}, String);
  render(mod);
  const match = /id="smEditMax"[^>]*min="0"[^>]*value="(\d+)"/.exec(controls.shareModuleEditor.innerHTML);
  assert.equal(match?.[1], '0');
  doc.getElementById('smEditLabel').value = 'updated';
  for (const value of ['', '1.5', '11', '-1', match[1]]) {
    doc.getElementById('smEditMax').value = value;
    await controls.smEditSave.onclick();
  }
  assert.equal(edits.length, 1);
  assert.equal(edits[0].module.label, 'updated');
  assert.equal(edits[0].module.limits.maxPerDay, 0);
  assert.equal(h.calls.sent.length, 0);
});

async function pairedApprovals(t) {
  const f = await stagedModule(t);
  const { h, entry, file, id, inner } = f;
  const conf = h.cfg.simulation.shareModules;
  conf.limits.globalMaxPerDay = 1;
  conf.modules.fixture2 = { ...entry, id: 'fixture2' };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.modules.fixture2 = { pending: { ...raw.modules[id].pending, moduleId: 'fixture2', text: 'second message' } };
  fs.writeFileSync(file, JSON.stringify(raw));
  for (const name of [id, 'fixture2']) {
    assert.equal((await inner.publishShareDraft(name)).status, 'delivery-unconfirmed');
  }
  assert.equal(h.getOutbox().stats().pending, 2);
  return f;
}

test('quota receipt: a background acknowledgement limits the next module without claiming a complete share', async t => {
  const { h, inner, id, file, current, close, requestRoute } = await pairedApprovals(t);
  const box = h.getOutbox();
  assert.equal(inner.getShareModulesStatus().global.receiptHolds, 0);
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(box.stats().byState.sent, 1);
  assert.equal(box.stats().dead, 1);
  const info = (await requestRoute('/api/content', {}, null, null, true, 'GET')).result.shareModules;
  const snapshot = shareSnapshot(h);
  assert.equal(snapshot.check(snapshot.state).receiptReviewRequired, true);
  assert.equal(info.global.receiptHolds, 1);
  assert.equal(info.global.sentToday, 0);
  assert.equal(info.global.windows[0].receiptHolds, 1);
  const first = info.modules.find(m => m.id === id);
  assert.equal(first.receiptHolds, 1);
  assert.equal(first.today, 0);
  assert.equal(first.pending.needsReview, true);
  const page = fs.readFileSync(new URL('../web/deck.html', import.meta.url), 'utf8');
  const start = page.indexOf('    const sm = r.shareModules || { modules: [] };');
  const end = page.indexOf('    const of = r.ownerFeatures || {};', start);
  const panel = {}, summary = {};
  new Function('r', 'document', 'esc', 'contentTime', page.slice(start, end))(
    { shareModules: info }, { getElementById: name => name === 'shareModulesBox' ? panel : summary }, String, String);
  assert.match(summary.textContent, /今日完成 0\/1.*另占额度 1/);
  assert.match(panel.innerHTML, /另占额度 1/);
  assert.equal((await close(current().reviewId)).status, 200);
  assert.equal(inner.getShareModulesStatus().global.receiptHolds, 1);
  assert.equal(box.retry(box.list({}).find(row => row.state === 'dead').id), false);
  assert.equal(JSON.parse(fs.readFileSync(file)).modules[id].sentToday, 0);
});

test('quota receipt: restoring a reviewed hold protects the remaining queue without a live worker', async t => {
  const first = await pairedApprovals(t);
  first.h.setSnowlumaConnected(true);
  await first.h.getOutbox().drain(1);
  assert.equal(first.h.calls.sent.length, 1);
  assert.equal((await first.close(first.current().reviewId)).status, 200);
  const files = first.copy();
  files['state/share-modules.json'] = fs.readFileSync(first.file);
  const { h, inner } = await stagedShare(t, { files, restored: true });
  h.cfg.simulation.shareModules = structuredClone(first.h.cfg.simulation.shareModules);
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain();
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.getOutbox().stats().dead, 1);
  assert.equal(inner.getShareModulesStatus().global.receiptHolds, 1);
  const db = h.getOutbox().db;
  pruneDatabase(db, { retentionDays: 1, now: Date.now() + 2 * 86400000 });
  assert.equal(h.shareQuotaReceipts().length, 0);
  assert.equal(db.get("SELECT COUNT(*) n FROM meta WHERE key GLOB 'share-quota:*'").n, 0);
});

test('quota receipt: a failed receipt transaction leaves a provisional hold until review, with no automatic retry', async t => {
  const { h, inner, close, current } = await pairedApprovals(t);
  const box = h.getOutbox();
  box.db.run("CREATE TEMP TRIGGER refuse_share_marker BEFORE INSERT ON meta WHEN NEW.key GLOB 'share-quota:*' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(box.stats().uncertain, 1);
  assert.equal(box.stats().dead, 1);
  assert.equal(box.db.get("SELECT COUNT(*) n FROM meta WHERE key GLOB 'share-quota:*'").n, 0);
  assert.equal(inner.getShareModulesStatus().global.receiptHolds, 1);
  assert.equal((await close(current().reviewId)).status, 200);
  assert.equal(inner.getShareModulesStatus().global.receiptHolds, 0);
  await box.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(box.stats().uncertain, 1);
});

test('quota receipt: foreground commits and delayed multipart delivery each consume exactly one unit', async t => {
  for (const delayed of [false, true]) {
    const { h, inner, id, file, current } = await stagedModule(t);
    h.cfg.simulation.shareModules.limits.globalMaxPerDay = 1;
    const data = JSON.parse(fs.readFileSync(file));
    data.modules[id].pending.text = '测试文字。'.repeat(1750);
    fs.writeFileSync(file, JSON.stringify(data));
    h.setSnowlumaConnected(!delayed);
    assert.equal((await inner.publishShareDraft(id)).status, delayed ? 'delivery-unconfirmed' : 'sent');
    h.setSnowlumaConnected(true);
    await h.getOutbox().drain(100);
    assert.ok(h.calls.sent.length > 1);
    assert.equal(h.getOutbox().stats().byState.sent, h.calls.sent.length);
    assert.equal(h.shareQuotaReceipts().length, 1);
    const { global, modules } = inner.getShareModulesStatus();
    const module = modules.find(m => m.id === id);
    assert.equal(global.sentToday, Number(!delayed));
    assert.equal(global.receiptHolds, Number(delayed));
    assert.equal(module.today + module.receiptHolds, 1);
    assert.equal(Boolean(current()), delayed);
  }
});

test('quota receipt: group and module text compete for the same daily limit in either order', async t => {
  for (const groupFirst of [true, false]) {
    const { h, inner, id, act } = await stagedModule(t);
    h.cfg.simulation.shareModules.limits.globalMaxPerDay = 1;
    const actions = [async () => (await act('share')).result.status, async () => (await inner.publishShareDraft(id)).status];
    for (const action of groupFirst ? actions : actions.reverse()) {
      assert.equal(await action(), 'delivery-unconfirmed');
    }
    h.setSnowlumaConnected(true);
    await h.getOutbox().drain();
    assert.equal(h.calls.sent.length, 1);
    assert.equal(h.getOutbox().stats().dead, 1);
    assert.equal(inner.getShareModulesStatus().global.receiptHolds, 1);
    assert.equal(h.shareQuotaReceipts()[0].moduleId, groupFirst ? '' : id);
  }
});

test('quota receipt: a retained group text blocks a new approved group draft until its own daily cap allows it', async t => {
  const { h, inner, save, act } = await stagedShare(t);
  h.cfg.simulation.innerLife.groupShare.maxPerDay = 1;
  h.cfg.simulation.shareModules.limits = { globalMaxPerDay: 3, windows: [{ start: 0, end: 24 }] };
  const draft = { ...inner.getState().pendingShare };
  assert.equal((await act('share')).result.status, 'delivery-unconfirmed');
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain();
  assert.equal((await act('share', 'reviewed')).status, 200);
  save({ ...inner.getState(), pendingShare: { ...draft, text: 'second approved group draft' } });
  assert.equal((await act('share')).result.status, 'daily-limit');
  assert.equal(h.calls.sent.length, 1);
  h.cfg.simulation.innerLife.groupShare.maxPerDay = 2;
  assert.equal((await act('share')).result.status, 'sent');
  const { global } = inner.getShareModulesStatus();
  assert.equal(global.sentToday, 1);
  assert.equal(global.receiptHolds, 1);
  assert.equal(h.calls.sent.length, 2);
});

test('quota receipt: a broken receipt pointer does not silently restore sending capacity', async t => {
  const { h, inner } = await pairedApprovals(t);
  h.setSnowlumaConnected(true);
  const box = h.getOutbox();
  await box.drain(1);
  box.db.run("UPDATE meta SET value=value || 'suffix' WHERE key GLOB 'share-quota:*'");
  assert.throws(() => h.shareQuotaReceipts(), /Invalid share quota receipt/);
  box.db.run("UPDATE meta SET value='-1' WHERE key GLOB 'share-quota:*'");
  pruneDatabase(box.db);
  const { check, state } = shareSnapshot(h);
  assert.throws(() => check(), /Invalid share quota receipt/);
  assert.throws(() => check(state), /Invalid share quota receipt/);
  assert.equal(inner.getShareModulesStatus().enabled, false);
  assert.ok(inner.getShareModulesStatus().error);
  await box.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(box.stats().dead, 1);
});

test('quota receipt: group automation checks a delayed text and current targets again before sending', async t => {
  const { shareDeliveryGuard } = await import('../runtime/persona/share-guard.js');
  const conversation = { lastIncomingAt: 0 };
  const { h, key, act, save, inner } = await stagedShare(t, { conversation });
  const cfg = h.cfg.simulation;
  cfg.innerLife.curiosity = { enabled: true };
  cfg.nightQuiet = { enabled: false };
  const settings = cfg.innerLife.groupShare;
  Object.assign(settings, { requireApproval: false, targets: [key] });
  cfg.shareModules.limits = { globalMaxPerDay: 3, windows: [{ start: 0, end: 24 }] };
  assert.equal((await act('share')).result.status, 'delivery-unconfirmed');
  h.setSnowlumaConnected(true);
  const box = h.getOutbox();
  await box.drain();
  assert.equal((await act('share', 'reviewed')).status, 200);
  const date = new Date();
  const yesterday = date.setDate(date.getDate() - 1);
  box.db.run("UPDATE outbox SET sent_at=? WHERE state='sent' AND kind='share'", yesterday);
  const now = Date.now();
  const draft = { target: key, text: 'next automatic share', createdAt: now, expiresAt: now + 3600000,
    delivery: { id: randomUUID(), startedAt: now, automatic: true } };
  save({ ...inner.getState(), pendingShare: draft });
  const guard = shareDeliveryGuard('group', draft);
  assert.equal(inner.canDeliverShare(key, guard), true);
  settings.minGapMs = 2 * 86400000;
  assert.equal(inner.canDeliverShare(key, guard), false, 'prior group receipt must block a new share');
  settings.minGapMs = 60000;
  settings.idleMs = 60000;
  conversation.lastIncomingAt = Date.now();
  assert.equal(inner.canDeliverShare(key, guard), false, 'the group has just become active');
  conversation.lastIncomingAt -= 120000;
  assert.equal(inner.canDeliverShare(key, guard), true);
  h.setSnowlumaConnected(false);
  await h.sendToQQ(key, draft.text, { shareGuard: guard });
  assert.equal(box.stats().pending, 1);
  settings.targets = ['group:888888'];
  assert.equal(inner.canDeliverShare(key, guard), false);
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(box.stats().dead, 1);
});

async function socialPromptFixture(t) {
  const f = await fixture(t, {}, { config: { simulation: {
    socialMemory: { enabled: true, prompt: { enabled: true, maxChars: 2000 } },
    cognition: { invalidation: { enabled: true }, contextTiers: { enabled: false } }
  } } });
  const { h, st, key } = f;
  const sm = h.getSocialMemory();
  assert.ok(sm?._ready());
  const cfg = h.cfg.simulation;
  const userId = '20001';
  const personId = sm.graph.ensurePerson({ accountId: userId, displayName: '麦子' }).person.id;
  sm.graph.upsertProfile(personId, {
    displayName: '麦子',
    preferences: [{ text: '喜欢浅色画框', visibility: 'group' }],
    boundaries: [{ text: '请别提工作地点', visibility: 'group' }]
  });
  st.lastIncomingUserId = userId;
  st.recentMessages = [{ sender: '麦子', userId, plain: '今天好吗', isSelf: false, time: Date.now() }];
  for (const [days, summary] of [[3, '旧经历水彩笔'], [2, '新经历水彩纸']]) {
    sm.episodes.record({ occurredAt: Date.now() - days * 86400000, groupKey: key, topic: '画画',
      summary, participants: [{ personId }], visibility: 'group' });
  }
  const line = () => sm.buildContextLine(key, st, { triggerUserId: userId, tiers: cfg.cognition.contextTiers });
  const prompt = () => h.renderWakePrompt(key, 'timeout').text;
  return { ...f, cfg, sm, userId, personId, line, prompt };
}

for (const tiered of [false, true]) {
  test('social limits: zero episodes disables every prompt path, tiers=' + tiered, async t => {
    const { cfg, prompt, line, sm } = await socialPromptFixture(t);
    cfg.cognition.contextTiers.enabled = tiered;
    const options = cfg.socialMemory.prompt;
    options.maxEpisodes = 2;
    assert.ok(prompt().includes('新经历水彩纸'));
    options.maxEpisodes = 0;
    assert.ok(!prompt().includes('经历水彩'), 'episode appeared at a zero limit');
    assert.ok(!line().includes('经历水彩'));
    options.maxEpisodes = 1;
    assert.equal(line().match(/经历水彩/g)?.length, 1);
    assert.equal(sm.episodes.stats().total, 2);
    cfg.socialMemory.episodes.enabled = false;
    assert.ok(!line().includes('经历水彩'));
  });

  test('social limits: the complete social section fits the configured characters, tiers=' + tiered, async t => {
    const { cfg, line, prompt } = await socialPromptFixture(t);
    cfg.cognition.contextTiers.enabled = tiered;
    const options = cfg.socialMemory.prompt;
    options.maxChars = 120;
    const text = line();
    assert.ok(text.length <= 120, 'social section length ' + text.length);
    assert.ok(text.includes('请别提工作地点'));
    options.enabled = false;
    assert.equal(line(), '');
    assert.ok(!prompt().includes('请别提工作地点'));
  });
}

test('social limits: disabling social memory after use makes previously loaded stores unavailable', async t => {
  const { cfg, sm, personId, key, prompt } = await socialPromptFixture(t);
  assert.ok(sm.getPersonDossier({ key, personId }));
  cfg.socialMemory.enabled = false;
  assert.equal(sm._ready(), false);
  assert.equal(sm.getPersonDossier({ key, personId }), null);
  assert.equal(sm.updatePersonDossier({ key, personId, ownerNote: 'disabled' }).ok, false);
  assert.equal(sm.stats().enabled, false);
  assert.ok(!prompt().includes('经历水彩'));
  cfg.socialMemory.enabled = true;
  assert.ok(sm.getPersonDossier({ key, personId }));
});

test('social limits: a consolidated episode stays in the source group even for a shared person', async t => {
  const { h, cfg, sm, key, st, userId, personId, line } = await socialPromptFixture(t);
  const other = 'group:789';
  const otherLine = () => sm.buildContextLine(other, st, { triggerUserId: userId });
  const otherDossier = () => JSON.stringify(sm.getPersonDossier({ key: other, personId }));
  assert.ok(!otherLine().includes('经历水彩'));
  assert.equal(sm.consolidate().processed, 2);
  assert.ok(line().includes('新经历水彩纸'));
  assert.ok(!otherLine().includes('经历水彩'), 'consolidation copied group history into a different chat');
  assert.ok(!otherDossier().includes('经历水彩'));
  assert.ok(!JSON.stringify(sm.listPeople({ key: other, userIds: [userId] })).includes('经历水彩'));
  cfg.socialMemory.prompt.maxEpisodes = 0;
  assert.ok(!line().includes('经历水彩'), 'a consolidated summary bypassed the episode limit');
  assert.equal(sm.episodes.stats().total, 2);
  h.cfg.allow.groups.push('789');
  const otherState = h.getSimulationState(other);
  otherState.lastIncomingUserId = userId;
  otherState.recentMessages = [...st.recentMessages];
  otherState.unread = [{ seq: 1, messageId: '1', text: '今天好吗', userId }];
  otherState.lastUnreadSeq = 1;
  cfg.socialMemory.prompt.maxEpisodes = 2;
  fixturePrompt(h, () => acceptedPrompt());
  await h.sendWakePrompt(other, 'question');
  assert.equal(h.calls.prompts.length, 1);
  const sent = h.calls.prompts[0].content[0].text;
  assert.ok(sent.includes('请别提工作地点'));
  assert.ok(!sent.includes('经历水彩'));
  assert.equal(h.calls.sent.length, 0);
});

test('social limits: resolving group edges only uses current, unexpired evidence from this chat', async t => {
  const { h, sm, key, personId, userId, st } = await socialPromptFixture(t);
  const other = 'group:789';
  const second = sm.graph.ensurePerson({ accountId: '20002', displayName: '墨青' }).person.id;
  const db = h.getOutbox().db;
  const edges = k => sm.graph.queryEdges({ personIds: [personId], viewer: sm.viewerForKey(k) })
    .filter(edge => edge.kind === 'person_person');
  const add = (k, text) => sm.episodes.record({ groupKey: k, occurredAt: Date.now(), summary: text, visibility: 'group',
    participants: [{ personId }, { personId: second }] }).episode.id;
  const a = add(key, '甲群涂鸦');
  sm.consolidate();
  assert.equal(edges(key)[0].evidence[0].id, a);
  assert.equal(edges(other).length, 0, 'the second chat has no shared history yet');
  assert.ok(!sm.buildContextLine(other, st, { triggerUserId: userId }).includes('墨青'));
  const b = add(other, '乙群电影');
  sm.consolidate();
  assert.deepEqual(edges(key)[0].evidence.map(item => item.id), [a]);
  assert.deepEqual(edges(other)[0].evidence.map(item => item.id), [b]);
  assert.equal(edges(key)[0].weight, 0.35);
  assert.equal(sm.graph.getProfile(personId, { viewer: sm.viewerForKey(other) }).recentState.episodeId, b);
  db.run('UPDATE episodes SET expires_at=? WHERE id=?', Date.now() - 1, b);
  assert.equal(edges(other).length, 0);
  assert.equal(sm.graph.getProfile(personId, { viewer: sm.viewerForKey(other) }).recentState, null);
  db.run('DELETE FROM episodes WHERE id=?', a);
  assert.equal(edges(key).length, 0);
});

test('social limits: dry-run does not write profiles or call the fact sink and a closed graph keeps work pending', async t => {
  const { cfg, sm, personId } = await socialPromptFixture(t);
  let calls = 0;
  const profile = () => sm.graph.getProfile(personId, { includeHidden: true });
  const before = profile();
  const dry = sm.episodes.consolidate({ graph: sm.graph, dryRun: true, onFact: () => { calls++; } });
  assert.equal(dry.processed, 2);
  assert.equal(calls, 0);
  assert.deepEqual(profile(), before);
  cfg.socialMemory.graph.enabled = false;
  assert.equal(sm.consolidate().done, false);
  assert.deepEqual(profile(), before);
  assert.equal(sm.episodes.stats().unconsolidated, 2);
  cfg.socialMemory.graph.enabled = true;
  assert.equal(sm.consolidate().processed, 2);
  assert.equal(sm.consolidate().processed, 0);
});

test('social limits: legacy group summaries without provenance remain owner-visible only', async t => {
  const { h, sm, key, personId, line } = await socialPromptFixture(t);
  const db = h.getOutbox().db;
  const state = { text: '缺少来源的群内近况', visibility: 'group', at: Date.now(), provenance: 'observed' };
  db.run('UPDATE person_profiles SET recent_state_json=? WHERE person_id=?', JSON.stringify(state), personId);
  assert.ok(!line().includes(state.text));
  assert.ok(!JSON.stringify(sm.getPersonDossier({ key, personId })).includes(state.text));
  assert.ok(JSON.stringify(sm.getPersonDossier({ key, personId, owner: true })).includes(state.text));
  sm.graph.upsertProfile(personId, { displayName: '另一个名字' });
  assert.equal(sm.graph.getProfile(personId, { viewer: sm.viewerForKey(key) }).recentState, null);
  assert.equal(sm.graph.getProfile(personId, { includeHidden: true }).recentState.text, state.text);
});

test('social limits: a missing relationship in this chat does not fall back to another chat', async t => {
  const { h, sm, key, userId, personId } = await socialPromptFixture(t);
  h.getOutbox().db.run('INSERT INTO member_relationships(key,user_id,stage,interaction_count,updated_at) VALUES (?,?,?,?,?)',
    key, userId, 3, 7, Date.now());
  assert.equal(sm.getPersonDossier({ key, personId }).relationship.interactions, 7);
  assert.equal(sm.getPersonDossier({ key: 'group:789', personId }).relationship.stageLabel, '');
  assert.equal(sm.getPersonDossier({ key: 'group:789', personId, owner: true }).relationship.interactions, 7);
});

async function faultDelivery(t, variant, count = 1, globals = {}) {
  const { h, key: group, st: chat, requestRoute } = await fixture(t, globals);
  h.cfg.simulation.send = { ...h.cfg.simulation.send, burstIntervalMinMs: 100, burstIntervalMaxMs: 100, longGapProbability: 0 };
  const personal = variant === 'private';
  if (personal) h.setMode('closed-agent');
  const key = personal ? 'private:123' : group;
  const st = personal ? h.getSimulationState(key) : chat;
  const legacy = !variant.startsWith('send-');
  const url = (legacy ? '/api/send/' : '/api/simulation/') + variant;
  const body = personal ? { userId: '123', message: 'text' }
    : legacy ? { groupId: '456', message: 'text', token: st.agentToken }
    : { key, messages: Array.from({ length: count }, (_, i) => 'part ' + i) };
  st.unread = [{ seq: 1, messageId: '41', text: 'before' }];
  if (variant === 'reply') {
    body.replyToMessageId = '1';
    st.recentMessages = st.unread.slice();
    h.bot.getMessage = async () => null;
  }
  st.lastUnreadSeq = 1;
  st.modelSeenSeqs = new Set([1]);
  const box = h.getOutbox();
  const sent = [];
  box.deliver = async payload => ({ message_id: sent.push(payload.text) });
  h.setSnowlumaConnected(true);
  const send = () => requestRoute(url, body, !personal, 'fault-case');
  return { h, key, st, box, sent, send, requestRoute };
}

for (const variant of ['send-message', 'send-burst', 'group', 'private', 'reply']) {
  test('receipt isolation: durable queue read failure keeps quota and suppresses fallback ' + variant, async t => {
    const { st, box, sent, send } = await faultDelivery(t, variant);
    const get = box.get.bind(box);
    let broken = true;
    box.get = id => {
      if (broken) throw new Error('simulated queue read failure');
      return get(id);
    };
    const initial = await send();
    broken = false;
    assert.equal(initial.status, 409);
    assert.equal(sent.length, 0);
    assert.equal(box.stats().pending, 1);
    assert.equal(st.unread.length, 1);
    const delayed = await send();
    assert.equal(delayed.result.duplicate, true);
    assert.equal(delayed.result.queued, 1);
    await box.drain();
    assert.equal(sent.length, 1);
    assert.equal((await send()).result.duplicate, true);
    assert.equal(sent.length, 1);
    assert.equal(initial.result.failed, 0, 'a committed row can still be sent');
    assert.equal(initial.result.uncertain + initial.result.queued, 1);
    assert.equal(st.sendTimes.length, 1);
    assert.equal(st.unread.length, variant === 'private' ? 1 : 0);
  });

  test('receipt isolation: failed history bookkeeping preserves confirmed delivery ' + variant, async t => {
    const { st, box, sent, send } = await faultDelivery(t, variant);
    let writes = 0;
    st.recentMessages.push = () => { writes++; throw new Error('simulated local history failure'); };
    const initial = await send();
    delete st.recentMessages.push;
    assert.equal(writes, 1);
    assert.equal(box.stats().byState.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal((await send()).result.duplicate, true);
    assert.equal(sent.length, 1);
    assert.equal(initial.status, 200);
    assert.equal(initial.result.ok, true);
    assert.equal(initial.result.sent, 1);
    assert.equal(initial.result.failed, 0);
    assert.equal(initial.result.localUpdateFailed, true);
    assert.equal(st.sendTimes.length, 1);
    assert.equal(st.unread.length, 1);
  });
}

test('receipt isolation: partial success and a history fault keep the original segment outcomes', async t => {
  const { st, box, sent, send } = await faultDelivery(t, 'send-burst', 2);
  box.deliver = async payload => {
    if (sent.length) throw Object.assign(new Error('refused'), { permanent: true });
    return { message_id: sent.push(payload.text) };
  };
  st.recentMessages.push = () => { throw new Error('simulated history failure'); };
  const { result, status } = await send();
  delete st.recentMessages.push;
  assert.equal(status, 409);
  assert.deepEqual(result.outcomes, ['sent', 'dead']);
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.localUpdateFailed, true);
  assert.equal(st.sendTimes.length, 1);
  assert.equal(st.unread.length, 1);
  assert.equal((await send()).result.duplicate, true);
  assert.equal(sent.length, 1);
});

test('receipt isolation: state file refusal is reported separately after a positive gateway receipt', async t => {
  let denied = false;
  const { st, box, sent, send } = await faultDelivery(t, 'send-message', 1, {
    coreAtomicWriteJson(file, data) {
      if (denied && path.basename(file) === conversationFile) throw new Error('simulated storage failure');
      atomicWriteJson(file, data);
    }
  });
  denied = true;
  const { status, result } = await send();
  denied = false;
  assert.equal(status, 200);
  assert.equal(result.sent, 1);
  assert.equal(result.ok, true);
  assert.equal(result.localUpdateFailed, true);
  assert.equal(st.sendTimes.length, 1);
  assert.equal(st.unread.length, 1);
  assert.equal(box.stats().byState.sent, 1);
  assert.equal((await send()).result.duplicate, true);
  assert.equal(sent.length, 1);
});

test('receipt isolation: a conflicting id blocks fallback without disclosing the prior payload', async t => {
  const { key, st, box, sent, send, requestRoute } = await faultDelivery(t, 'send-message');
  assert.equal((await send()).status, 200);
  const { result, status } = await requestRoute('/api/simulation/send-message', { key, messages: ['other'] }, true, 'fault-case');
  assert.equal(status, 409);
  assert.equal(result.deliveryPending, true);
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /part 0/);
  assert.equal(st.sendTimes.length, 1);
  assert.equal(box.stats().byState.sent, 1);
  assert.equal(sent.length, 1);
});

async function readSelfText(f) {
  const { result, status } = await f.requestRoute('/api/simulation/my-recent?key=' + f.key, {}, true, null, true, 'GET');
  assert.equal(status, 200);
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /reply:group|delayedHistory|historyProof|guardId|foregroundHistory|foregroundReceipt|reservation/);
  return result.messages.map(m => m.text);
}

test('late history: restart after gateway success and before local cleanup adds one entry, never a second delivery', async t => {
  const first = await stageDelayedReply(t);
  const box = first.h.getOutbox();
  first.h.setSnowlumaConnected(true);
  let cleanup = 0;
  box.finishReplyUpdate = () => { cleanup++; throw new Error('simulated interrupted cleanup'); };
  await box.drain();
  assert.equal(first.h.calls.http.length, 1);
  assert.equal(cleanup, 1);
  assert.equal(first.st.lastReadThroughSeq, 1);
  assert.equal(box.needsReplyUpdate(first.batch), true);
  const after = await fixture(t, {}, { files: savedDeliveryFiles(first.h) });
  const restored = after.h.getOutbox();
  restored.recover();
  assert.equal(restored.needsReplyUpdate(first.batch), false);
  assert.equal(after.st.unread.length, 1);
  assert.equal(after.st.unread[0].seq, 2);
  assert.deepEqual(await readSelfText(after), ['fixture reply']);
  assert.deepEqual(await readSelfText(first), ['fixture reply']);
  restored.recover();
  assert.deepEqual(await readSelfText(after), ['fixture reply']);
  assert.equal(after.h.calls.http.length, 0);
});

test('late history: a delayed tail does not duplicate the immediate prefix in the transcript', async t => {
  const f = await faultDelivery(t, 'send-message', 2);
  const { box, h, send, sent, st } = f;
  const deliver = box.deliver;
  box.deliver = async payload => {
    const receipt = await deliver(payload);
    h.setSnowlumaConnected(false);
    return receipt;
  };
  const res = await send();
  assert.equal(res.result.sent, 1);
  assert.equal(res.result.queued, 1);
  assert.deepEqual(await readSelfText(f), ['part 0']);
  assert.equal(st.unread.length, 1);
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.deepEqual(sent, ['part 0', 'part 1']);
  assert.equal(st.unread.length, 0);
  assert.deepEqual(await readSelfText(f), sent);
  assert.equal((await send()).result.duplicate, true);
  assert.deepEqual(await readSelfText(f), sent);
});

test('late history: partial delivery records only confirmed text, a replay cannot duplicate it after eviction', async t => {
  const f = await faultDelivery(t, 'send-burst', 2);
  const { box, h, send, sent, st } = f;
  h.setSnowlumaConnected(false);
  assert.equal((await send()).result.queued, 2);
  h.setSnowlumaConnected(true);
  await box.drainOnce();
  assert.deepEqual(sent, ['part 0']);
  assert.deepEqual(await readSelfText(f), ['part 0']);
  assert.equal(st.unread.length, 1);
  st.recentMessages = [];
  box.recover();
  assert.deepEqual(await readSelfText(f), []);
  await box.drain();
  assert.deepEqual(await readSelfText(f), ['part 1']);
  assert.deepEqual(sent, ['part 0', 'part 1']);
  assert.equal(st.unread.length, 0);
});

test('late history: identical segments survive a missed callback, ordered before newer input without scheduling another reply', async t => {
  const f = await faultDelivery(t, 'send-message');
  const { h, st, key, box, requestRoute, sent } = f;
  const messages = ['same', 'same'];
  h.setSnowlumaConnected(false);
  const queued = await requestRoute('/api/simulation/send-message', { key, messages, gapMode: 'fixed', gapMs: 100 }, true, 'same-parts');
  assert.equal(queued.result.queued, 2);
  const onTerminal = box.onTerminal;
  box.onTerminal = null;
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.deepEqual(sent, messages);
  assert.deepEqual(await readSelfText(f), []);
  const later = { seq: 2, messageId: '42', time: Date.now() + 5000, text: 'newer' };
  st.unread.push(later);
  st.recentMessages.push(later);
  st.lastUnreadSeq = 2;
  st.lastIncomingUserId = '22';
  const before = st.replyCheckTimer;
  box.onTerminal = onTerminal;
  box.recover();
  box.recover();
  assert.deepEqual(await readSelfText(f), messages);
  assert.deepEqual(Array.from(st.recentMessages, m => m.text), [...messages, 'newer']);
  assert.deepEqual(Array.from(st.unread, m => m.seq), [2]);
  assert.equal(st.replyCheckTimer, before);
  assert.deepEqual(sent, messages);
});

test('late history: a failed first state write leaves no in-memory proof and the next receipt repairs both segments', async t => {
  let deny = false;
  const f = await faultDelivery(t, 'send-message', 2, {
    coreAtomicWriteJson(file, data) {
      if (deny && path.basename(file) === conversationFile) throw new Error('simulated state outage');
      atomicWriteJson(file, data);
    }
  });
  const { h, box, st, send, sent } = f;
  h.setSnowlumaConnected(false);
  assert.equal((await send()).result.queued, 2);
  h.setSnowlumaConnected(true);
  deny = true;
  await box.drainOnce();
  assert.deepEqual(await readSelfText(f), []);
  assert.equal(Object.keys(st.delayedHistory ?? {}).length, 0);
  assert.equal(st.unread.length, 1);
  deny = false;
  await box.drainOnce();
  assert.deepEqual(sent, ['part 0', 'part 1']);
  assert.deepEqual(await readSelfText(f), sent);
  assert.equal(st.unread.length, 0);
});

test('late history: an old unmarked receipt can settle its original cursor but cannot invent history', async t => {
  const f = await stageDelayedReply(t);
  const box = f.h.getOutbox();
  const onTerminal = box.onTerminal;
  box.onTerminal = null;
  f.h.setSnowlumaConnected(true);
  await box.drain();
  const part = box.findByDedupe(f.batch + '#0');
  assert.ok(part.payload.historyReceipt);
  delete part.payload.historyReceipt;
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(part.payload), part.id);
  box.onTerminal = onTerminal;
  box.recover();
  assert.equal(f.st.lastReadThroughSeq, 1);
  assert.deepEqual(await readSelfText(f), []);
  assert.equal(box.needsReplyUpdate(f.batch), false);
  assert.equal(f.h.calls.http.length, 1);
});

function pendingHistory(box) {
  return box.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'outbox-history:*'").n;
}

async function lostForegroundFile(t, count = 1) {
  let deny = false;
  const f = await faultDelivery(t, 'send-message', count, {
    coreAtomicWriteJson(file, data) {
      if (deny && path.basename(file) === conversationFile) throw new Error('simulated conversation write refusal');
      atomicWriteJson(file, data);
    }
  });
  const { h, st, key, send, sent } = f;
  h.appendSimulationPoke(key, { sender: 'peer', userId: '22', targetIsSelf: true });
  st.modelSeenSeqs = new Set([1, 2]);
  deny = true;
  const r = await send();
  assert.equal(r.status, 200);
  assert.equal(r.result.sent, count);
  assert.equal(r.result.localUpdateFailed, true);
  assert.equal(sent.length, count);
  deny = false;
  return f;
}

test('foreground recovery: local retry repairs history after a failed append without sending or advancing read', async t => {
  const f = await faultDelivery(t, 'send-message');
  const { st, box, send, sent, h } = f;
  st.recentMessages.push = () => { throw new Error('simulated history failure'); };
  const r = await send();
  delete st.recentMessages.push;
  assert.equal(r.result.localUpdateFailed, true);
  assert.equal(r.result.sent, 1);
  assert.deepEqual(await readSelfText(f), []);
  h.setSnowlumaConnected(false);
  const later = Date.now() + 65000;
  box.now = () => later;
  await box.drainOnce();
  assert.deepEqual(await readSelfText(f), sent);
  assert.equal(pendingHistory(box), 0);
  assert.equal(st.unread.length, 1);
  assert.equal(st.lastReadThroughSeq || 0, 0);
  assert.equal(st.sendTimes.length, 1);
  assert.equal(sent.length, 1);
});

test('foreground recovery: fresh state after restart replays confirmed history and quota once, never reads or transmits', async t => {
  const original = await lostForegroundFile(t, 2);
  const f = await fixture(t, {}, { files: savedDeliveryFiles(original.h) });
  const { h, st } = f;
  const box = h.getOutbox();
  assert.deepEqual(await readSelfText(f), []);
  assert.equal(st.sendTimes.length, 0);
  h.setModePending();
  box.recover();
  assert.deepEqual(await readSelfText(f), []);
  h.setMode('simulation');
  await box.drainOnce();
  box.recover();
  assert.deepEqual(await readSelfText(f), original.sent);
  assert.equal(st.sendTimes.length, 2);
  assert.equal(st.unread.length, 2);
  assert.equal(st.lastReadThroughSeq || 0, 0);
  assert.equal(st.lastAiReplyAt > 0, true);
  assert.equal(h.calls.http.length + h.calls.sent.length, 0);
  assert.equal(pendingHistory(box), 0);
  assert.equal(original.sent.length, 2);
  const after = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  after.h.getOutbox().recover();
  assert.deepEqual(await readSelfText(after), original.sent);
  assert.equal(after.st.sendTimes.length, 2);
  assert.equal(after.st.unread.length, 2);
});

test('foreground recovery: an interruption between parts restores the foreground prefix and leaves only the tail for delivery', async t => {
  const f = await faultDelivery(t, 'send-burst', 2);
  const { h, box, key, send } = f;
  h.appendSimulationPoke(key, { sender: 'before', userId: '22', targetIsSelf: true });
  const original = box.onTerminal;
  let files;
  box.onTerminal = (item, state) => {
    if (!files && state === 'sent') files = savedDeliveryFiles(h);
    original(item, state);
  };
  assert.equal((await send()).status, 200);
  assert.ok(files);
  const restored = await fixture(t, {}, { files });
  const worker = restored.h.getOutbox();
  worker.recover();
  assert.deepEqual(await readSelfText(restored), ['part 0']);
  assert.equal(worker.stats().pending, 1);
  assert.equal(restored.st.sendTimes.length, 2);
  assert.equal(restored.st.unread.length, 2);
  const delivered = [];
  worker.deliver = async p => ({ message_id: delivered.push(p.text) });
  restored.h.setSnowlumaConnected(true);
  await worker.drain();
  assert.deepEqual(delivered, ['part 1']);
  assert.deepEqual(await readSelfText(restored), ['part 0', 'part 1']);
  assert.equal(restored.st.sendTimes.length, 2);
  assert.deepEqual(Array.from(restored.st.unread, m => m.seq), [2]);
  assert.equal(pendingHistory(worker), 0);
});

test('foreground recovery: a committed file plus a lost cleanup is idempotent even after recent-window eviction', async t => {
  const { h, key, st, box, send, sent } = await faultDelivery(t, 'send-message');
  box.finishHistoryUpdate = () => { throw new Error('interrupted cleanup'); };
  const result = await send();
  assert.equal(result.result.sent, 1);
  assert.equal(result.result.localUpdateFailed, true);
  assert.equal(sent.length, 1);
  assert.equal(pendingHistory(box), 1);
  st.recentMessages = [];
  h.appendSimulationPoke(key, { sender: 'newer', userId: '22', targetIsSelf: false });
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  const worker = restored.h.getOutbox();
  worker.recover();
  worker.recover();
  assert.equal(pendingHistory(worker), 0);
  assert.deepEqual(await readSelfText(restored), []);
  assert.equal(restored.st.sendTimes.length, 1);
  assert.equal(restored.st.unread.length, 2);
  assert.equal(restored.h.calls.http.length + restored.h.calls.sent.length, 0);
});

test('foreground recovery: a rotated session drops stale repairs without touching the new transcript or quota', async t => {
  const f = await lostForegroundFile(t);
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  restored.h.state.sessions[restored.key] = 'rotated';
  const box = restored.h.getOutbox();
  box.recover();
  assert.equal(pendingHistory(box), 0);
  assert.deepEqual(await readSelfText(restored), []);
  assert.equal(restored.st.sendTimes.length, 0);
  assert.equal(restored.st.unread.length, 2);
  assert.equal(restored.st.lastAiReplyAt || 0, 0);
});

test('foreground recovery: pending history protects every receipt until a verified local-only recovery', async t => {
  const f = await lostForegroundFile(t, 2);
  const { box, h } = f;
  const db = box.db;
  const copy = dailyBackup(db, path.join(h.temp, 'history-daily'), {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  });
  const source = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
  const report = inspectDailySnapshot(copy, source);
  assert.equal(report.pendingHistoryUpdates, 1);
  assert.equal(report.pendingReadUpdates, 0);
  assert.doesNotMatch(JSON.stringify(report), /fault-case|part 0|foregroundReceipt|reservation/);
  const future = Date.now() + 40 * 86400000;
  assert.equal(pruneDatabase(db, { now: future }).outbox, 0);
  box.recover();
  assert.equal(pendingHistory(box), 0);
  assert.equal(pruneDatabase(db, { now: future }).outbox, 2);
  assert.deepEqual(await readSelfText(f), f.sent);
  assert.equal(f.st.unread.length, 2);
});

test('foreground recovery: a missing marker insert prevents every external call and rolls the batch back', async t => {
  const f = await faultDelivery(t, 'send-message', 2);
  const db = f.box.db;
  const write = db.run.bind(db);
  db.run = (sql, ...args) => {
    if (sql.startsWith('INSERT INTO meta') && String(args[0]).startsWith('outbox-history:')) return { changes: 0 };
    return write(sql, ...args);
  };
  const r = await f.send();
  assert.equal(r.status, 409);
  assert.equal(r.result.failed, 2);
  assert.equal(f.box.list({}).length, 0);
  assert.equal(f.sent.length, 0);
  assert.equal(f.st.sendTimes.length, 0);
  assert.equal(pendingHistory(f.box), 0);
  assert.equal(Object.keys(f.st.foregroundHistory ?? {}).length, 0);
});

test('foreground recovery: a mid-batch history exception repairs only the missing suffix, with no duplicate accounting', async t => {
  const f = await faultDelivery(t, 'send-message', 2);
  const { st, box, sent } = f;
  const clock = Date.now() - 30000;
  let ticks = 0;
  box.now = () => clock + (++ticks);
  let pushes = 0;
  st.recentMessages.push = function (...args) {
    if (++pushes === 2) throw new Error('interrupted append');
    return Array.prototype.push.apply(this, args);
  };
  const r = await f.send();
  delete st.recentMessages.push;
  assert.equal(r.result.sent, 2);
  assert.equal(r.result.localUpdateFailed, true);
  assert.deepEqual(await readSelfText(f), ['part 0']);
  assert.equal(st.recentMessages.at(-1).time, box.list({}).find(x => x.payload.text === 'part 0').sentAt);
  box.recover();
  assert.deepEqual(await readSelfText(f), sent);
  assert.equal(sent.length, 2);
  assert.equal(st.sendTimes.length, 2);
  assert.equal(st.unread.length, 1);
  assert.equal(pendingHistory(box), 0);
});

test('foreground recovery: disabled worker exposes separate pending counts without revealing the proof or losing it', async t => {
  const f = await lostForegroundFile(t);
  const proof = f.box.db.get("SELECT value FROM meta WHERE key GLOB 'outbox-history:*'").value;
  const before = await f.requestRoute('/api/reliability', {}, null);
  assert.equal(before.result.outbox.pendingHistoryUpdates, 1);
  assert.equal(before.result.outbox.pendingReadUpdates, 0);
  const paused = await fixture(t, {}, {
    config: { storage: { outboxEnabled: false } }, files: savedDeliveryFiles(f.h)
  });
  const response = await paused.requestRoute('/api/reliability', {}, null);
  assert.equal(response.status, 200);
  const report = response.result;
  assert.equal(report.outbox.enabled, false);
  assert.equal(report.outbox.pendingHistoryUpdates, 1);
  assert.equal(report.outbox.pendingReadUpdates, 0);
  assert.ok(!JSON.stringify([before.result, report]).includes(proof));
  assert.deepEqual(await readSelfText(paused), []);
  assert.equal(paused.h.calls.http.length + paused.h.calls.sent.length, 0);
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const fn = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  assert.ok(fn);
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  const render = Function('document', 'api', 'esc', fn + '\nreturn refreshReliability')(
    document, async url => url === '/api/reliability' ? report : { entries: [] }, String);
  await render();
  assert.match(nodes.relMeta.textContent, /前台记录 1 批.*已读及补发回执 0 项.*自动同步暂停/);
  assert.equal(nodes.relMeta.className, 'meta err');
  const doctor = fs.readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8');
  const block = doctor.match(/const syncPaused = cfg\.storage[\s\S]*?localUpdates\);/)?.[0];
  assert.ok(block);
  const run = Function('cfg', 'localUpdates', 'add', block);
  for (const enabled of [false, true]) {
    let level;
    run({ storage: { outboxEnabled: enabled } }, report.outbox, (_, status) => { level = status; });
    assert.equal(level, enabled ? 'ok' : 'warn');
  }
  f.box.recover();
  assert.equal(f.box.stats().pendingHistoryUpdates, 0);
});

test('foreground recovery: an inconsistent history receipt stays pending and cannot invent text or a read', async t => {
  const f = await lostForegroundFile(t);
  const copy = await fixture(t, {}, { files: savedDeliveryFiles(f.h) });
  const box = copy.h.getOutbox();
  const row = box.list({})[0];
  const altered = { ...row.payload };
  delete altered.foregroundReceipt;
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(altered), row.id);
  box.recover();
  assert.equal(pendingHistory(box), 1);
  assert.deepEqual(await readSelfText(copy), []);
  assert.equal(copy.st.unread.length, 2);
  assert.equal(copy.st.sendTimes.length, 0);
  box.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify(row.payload), row.id);
  box.recover();
  assert.deepEqual(await readSelfText(copy), f.sent);
  assert.equal(pendingHistory(box), 0);
  assert.equal(copy.st.unread.length, 2);
  assert.equal(copy.h.calls.http.length + copy.h.calls.sent.length, 0);
});

test('foreground recovery: a concurrent sweep waits for the live sender even after its first confirmed receipt', async t => {
  const f = await faultDelivery(t, 'send-message', 2);
  const { box, send, sent, st } = f;
  const terminal = box.onTerminal;
  let checks = 0;
  box.onTerminal = (row, state) => {
    if (state === 'sent') {
      box.recover();
      if (pendingHistory(box) === 1 && st.recentMessages.length === 0) checks++;
    }
    return terminal(row, state);
  };
  assert.equal((await send()).status, 200);
  assert.equal(checks, 2);
  assert.equal(pendingHistory(box), 0);
  assert.deepEqual(await readSelfText(f), sent);
  assert.equal(st.sendTimes.length, 2);
  assert.equal(st.unread.length, 1);
});

test('foreground recovery: the original rate window expires during an outage, without dropping confirmed history', async t => {
  const f = await lostForegroundFile(t);
  const future = Date.now() + 2 * 3600000;
  class LaterClock extends Date {
    static now() { return future; }
  }
  const copy = await fixture(t, { Date: LaterClock }, { files: savedDeliveryFiles(f.h) });
  copy.h.getOutbox().recover();
  assert.deepEqual(await readSelfText(copy), f.sent);
  assert.equal(copy.st.sendTimes.length, 0);
  assert.equal(copy.st.unread.length, 2);
});

test('foreground recovery: a session rotation during transport cannot publish an old reply to the replacement conversation', async t => {
  const f = await faultDelivery(t, 'send-message');
  const { box, h, key, sent } = f;
  let replacement;
  box.deliver = async payload => {
    sent.push(payload.text);
    h.state.sessions[key] = 'replacement';
    h.simulation.conversations.delete(key);
    replacement = h.getSimulationState(key);
    replacement.unread = [{ seq: 1, messageId: 'new', text: 'new' }];
    replacement.lastUnreadSeq = 1;
    return { message_id: sent.length };
  };
  const r = await f.send();
  assert.equal(r.result.sent, 1);
  assert.equal(r.result.ok, true);
  assert.equal(sent.length, 1);
  box.recover();
  assert.equal(pendingHistory(box), 0);
  assert.equal(replacement.recentMessages.length, 0);
  assert.equal(replacement.unread.length, 1);
  assert.equal(replacement.sendTimes.length, 0);
  assert.equal(replacement.lastAiReplyAt || 0, 0);
  assert.equal(replacement.replyCheckTimer, null);
  assert.equal(r.result.localUpdateFailed, true);
});

async function proactiveTimerFixture(t) {
  const clock = Date.parse('2026-12-14T12:00:00+08:00');
  class Noon extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  const f = await fixture(t, {
    Date: Noon,
    Math: Object.assign(Object.create(Math), { random: () => 0.25 }),
    setTimeout(fn, ms) { return { ms, invoke: fn, unref() {} }; },
    clearTimeout(handle) { if (handle) handle.cancelled = true; },
    createConfigWriter: ({ configFile }) => ({ write(value) {
      assert.ok(path.resolve(configFile).startsWith(path.resolve(f.h.temp) + path.sep));
      fs.writeFileSync(configFile, JSON.stringify(value));
    } })
  }, { config: { simulation: {
    enabled: true, proactive: { enabled: true, probability: 0, checkIntervalMinMs: 120000, checkIntervalMaxMs: 240000 }
  } } });
  const { h, key, st, requestRoute } = f;
  const schedule = () => h.scheduleProactiveCheck(key);
  schedule();
  assert.equal(st.proactiveTimer?.ms, 150000, 'use the configured min and max at the sampled fraction');
  async function change(pathname, payload) {
    const r = await requestRoute(pathname, payload, null);
    assert.equal(r.status, 200, r.result?.error ?? pathname);
  }
  return { ...f, schedule, change };
}

for (const path of ['feature', 'settings']) {
  test('timer recovery: ' + path + ' re-enables exactly one timer on an existing conversation', async t => {
    const { h, st, change } = await proactiveTimerFixture(t);
    const set = enabled => path === 'feature'
      ? change('/api/features/control', { id: 'chatProactive', enabled })
      : change('/api/simulation/config', { proactive: { enabled } });
    const old = st.proactiveTimer;
    await set(false);
    assert.ok(old.cancelled);
    assert.equal(st.proactiveTimer, null);
    await set(true);
    const replacement = st.proactiveTimer;
    assert.ok(replacement, 'enable should reschedule without manual intervention');
    assert.notEqual(replacement, old);
    old.invoke();
    assert.equal(st.proactiveTimer, replacement, 'a stale callback must not steal the current timer');
    assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
  });
}

test('timer recovery: interval edits reschedule existing timers and stale callbacks cannot resurrect them', async t => {
  const { h, st, key, change } = await proactiveTimerFixture(t);
  const old = st.proactiveTimer;
  await change('/api/simulation/config', { proactive: { checkIntervalMinMs: 300000, checkIntervalMaxMs: 500000 } });
  assert.equal(st.proactiveTimer?.ms, 350000);
  assert.ok(old.cancelled);
  const updated = st.proactiveTimer;
  await change('/api/simulation/group-profile', { key, proactive: false });
  assert.equal(st.proactiveTimer, null);
  assert.ok(updated.cancelled);
  const sentinel = { mode: 'passive', infinite: true, triggers: {} };
  st.wakeConfig = sentinel;
  old.invoke();
  updated.invoke();
  assert.equal(st.wakeConfig, sentinel);
  assert.equal(st.proactiveTimer, null);
  assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
});

test('timer recovery: saving an unchanged interval preserves the original deadline', async t => {
  const { h, st, change } = await proactiveTimerFixture(t);
  const first = st.proactiveTimer;
  await change('/api/simulation/config', { enabled: true, proactive: {
    enabled: true, probability: 0.1, checkIntervalMinMs: 120000, checkIntervalMaxMs: 240000
  } });
  assert.equal(st.proactiveTimer, first, 'resaving a full settings form must not postpone the check');
  assert.ok(!first.cancelled);
  assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
});

test('timer recovery: a long proactive interval stays within timer limits and runs only after its last segment', async t => {
  const { h, st, change } = await proactiveTimerFixture(t);
  const limit = 2 ** 31 - 1;
  const duration = limit + 123456;
  await change('/api/simulation/config', { proactive: { checkIntervalMinMs: duration, checkIntervalMaxMs: duration } });
  const first = st.proactiveTimer;
  assert.equal(first.ms, limit);
  const sentinel = { mode: 'passive', infinite: true, triggers: {} };
  st.wakeConfig = sentinel;
  first.invoke();
  assert.equal(st.wakeConfig, sentinel);
  const tail = st.proactiveTimer;
  assert.equal(tail.ms, duration - limit);
  first.invoke();
  assert.equal(st.proactiveTimer, tail);
  tail.invoke();
  assert.notEqual(st.wakeConfig, sentinel);
  assert.equal(st.proactiveTimer?.ms, limit, 'a fresh interval starts after the actual check');
  await change('/api/simulation/config', { proactive: { enabled: false } });
  tail.invoke();
  assert.equal(st.proactiveTimer, null);
  assert.equal(h.calls.prompts.length + h.calls.sent.length, 0);
});

async function lifeNoticeFixture(t, extra = {}, { direct = false, files } = {}) {
  let port;
  const life = {
    enabled: true, digest: { enabled: true }, modules: { weeklyReview: { enabled: true } },
    quietHours: { enabled: false }, ...extra
  };
  const { h, requestRoute } = await fixture(t, {
    createLifeButler(bridgePort) {
      port = bridgePort;
      return { async start() { return {}; }, dispose() {} };
    }
  }, { files, config: { sendDelayMs: 0, storage: { outboxEnabled: !direct }, simulation: { lifeButler: life } } });
  await h.syncLifeButler();
  assert.ok(port);
  const send = (id = 'one', kind = 'life-brief-morning', text = 'sample ' + id) => port.notify(text, {
    kind, noticeId: id, channel: 'owner-private'
  });
  return { h, send, port, requestRoute, db: port.db, cfg: h.cfg.simulation.lifeButler, outbox: h.getOutbox() };
}

function manageLifePause(f) {
  const options = { db: f.db, owner: () => 'owner:123', target: () => 'private:123',
    allowed: () => true, now: () => Date.now() };
  const api = createPauseWorkspace(options);
  const rpc = body => api.execute('desk', body, Date.now() + 8000, () => true);
  const code = rpc({ op: 'pauseConnect' }).code;
  api.consent('授权主动通知 ' + code, Date.now()).committed();
  return paused => {
    const { revision } = rpc({ op: 'pauseRead' });
    const result = rpc({ op: 'pauseSave', revision, turn: randomUUID().replaceAll('-', ''), paused });
    assert.equal(result.outcome, paused ? 'saved' : 'deleted');
  };
}

test('life delivery: pause blocks new pushes on both routes without minting an intent or changing feature grants', async t => {
  for (const direct of [true, false]) {
    const keys = ['github', 'calendarMorning', 'weeklyReview', 'rssDigest', 'paper'];
    const f = await lifeNoticeFixture(t, { modules: Object.fromEntries(keys.map(k => [k, { enabled: true }])) }, { direct });
    f.h.setSnowlumaConnected(true);
    const change = manageLifePause(f);
    change(true);
    const kinds = ['life-brief-morning', 'life-brief-evening', ...keys.map(k => 'life-push-' + k)];
    for (const kind of kinds) assert.equal((await f.send(kind, kind)).state, 'blocked');
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'life-direct:*'").n, 0);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='notice'").n, 0);
    assert.equal(f.h.calls.sent.length, 0);
    change(null);
    f.cfg.digest.enabled = false;
    assert.equal((await f.send('new')).state, 'blocked');
    f.cfg.digest.enabled = true;
    assert.equal((await f.send('new')).state, 'sent');
    assert.equal((await f.send('new')).state, 'sent');
    assert.equal(f.h.calls.sent.length, 1);
    change(true);
    assert.equal((await f.send('new')).state, 'sent');
    assert.equal((await f.send('new', 'life-brief-morning', 'changed')).ok, false);
    assert.equal(f.h.calls.sent.length, 1);
  }
});

test('life delivery: a pause between parts preserves a confirmed prefix and never replays it', async t => {
  for (const direct of [true, false]) {
    const f = await lifeNoticeFixture(t, {}, { direct });
    f.h.setSnowlumaConnected(true);
    const change = manageLifePause(f);
    const sent = f.h.calls.sent;
    sent.push = function (...items) {
      const n = Array.prototype.push.apply(this, items);
      if (n === 1) change(true);
      return n;
    };
    const send = () => f.send('long', 'life-brief-morning', 'a'.repeat(4005));
    assert.equal((await send()).ok, false);
    assert.equal(sent.length, 1);
    change(null);
    if (direct) {
      assert.equal((await send()).state, 'uncertain');
      assert.equal(sent.length, 1);
    } else {
      const tail = f.outbox.list().find(row => row.state === 'pending');
      assert.equal(tail.attempts, 0);
      f.outbox.now = () => tail.nextAttemptAt + 1;
      await f.outbox.drain();
      assert.equal(sent.length, 2);
      assert.ok(f.outbox.list().every(row => row.state === 'sent'));
      assert.equal((await send()).state, 'sent');
      assert.equal(sent.length, 2);
    }
  }
});

test('life delivery: stored content delayed before enqueue keeps its original day across restart and resume', async t => {
  const f = await lifeNoticeFixture(t);
  const issuedAt = new Date().setHours(-1, 30, 0, 0);
  const opts = { issuedAt, kind: 'life-brief-morning', noticeId: 'yesterday', channel: 'owner-private' };
  assert.equal((await f.port.notify('z'.repeat(4005), opts)).state, 'pending');
  assert.ok(f.outbox.list().every(row => row.payload.lifeIssuedAt === issuedAt));
  await f.send('fresh');
  manageLifePause(f)(true);
  assert.equal((await f.send('fresh')).state, 'pending');
  const restored = await lifeNoticeFixture(t, {}, { files: copyLifeSnapshot(f) });
  restored.h.setSnowlumaConnected(true);
  await restored.outbox.drain();
  assert.equal(restored.h.calls.sent.length, 0);
  assert.ok(restored.outbox.list().every(row => row.state === 'pending' && row.attempts === 0));
  manageLifePause(restored)(null);
  const after = Date.now() + 62000;
  restored.outbox.now = () => after;
  await restored.outbox.drain();
  assert.equal(restored.h.calls.sent.length, 1);
  assert.equal(restored.h.calls.sent[0].text, 'sample fresh');
  assert.equal((await restored.port.notify('x', { ...opts, noticeId: 'late' })).state, 'blocked');
  assert.equal((await restored.port.notify('x', { ...opts, noticeId: 'future', issuedAt: Date.now() + 30000 })).state, 'blocked');
  assert.equal(restored.h.calls.sent.length, 1);
});

test('life delivery: damaged pause does not allow new or queued delivery', async t => {
  for (const direct of [true, false]) {
    const f = await lifeNoticeFixture(t, {}, { direct });
    if (!direct) await f.send('held');
    manageLifePause(f)(true);
    const changed = f.db.run("DELETE FROM meta WHERE key GLOB 'whale-pause:*'");
    assert.equal(changed.changes, 1);
    f.h.setSnowlumaConnected(true);
    assert.equal((await f.send('new')).state, 'blocked');
    if (!direct) await f.outbox.drain();
    assert.equal(f.h.calls.sent.length, 0);
  }
});

test('life delivery: queued messages obey current owner and switch policy before actual delivery', async t => {
  for (const mode of ['owner', 'module', 'digest', 'main']) {
    const { h, send, cfg, outbox } = await lifeNoticeFixture(t);
    const result = await send('one', mode === 'module' ? 'life-push-weeklyReview' : 'life-brief-morning');
    assert.equal(result.ok, false);
    if (mode === 'owner') h.cfg.ownerQQ = 998;
    if (mode === 'module') cfg.modules.weeklyReview.enabled = false;
    if (mode === 'digest') cfg.digest.enabled = false;
    if (mode === 'main') cfg.enabled = false;
    h.setSnowlumaConnected(true);
    await outbox.drain();
    assert.equal(h.calls.sent.length, 0, mode);
    assert.equal(outbox.list()[0].state, 'dead');
  }
});

test('life delivery: replay of the same job queues one batch and respects a confirmed receipt', async t => {
  const { h, send, outbox } = await lifeNoticeFixture(t);
  const first = await send();
  assert.equal(first.ok, false);
  assert.equal(first.state, 'pending');
  assert.equal((await send()).ok, false);
  assert.equal(outbox.list().length, 1);
  h.setSnowlumaConnected(true);
  await outbox.drain();
  assert.equal((await send()).ok, true);
  assert.equal(h.calls.sent.length, 1);
  assert.equal(outbox.list().length, 1);
});

test('life delivery: after an outage the hourly cap still controls the actual QQ dispatch', async t => {
  const { h, send, outbox } = await lifeNoticeFixture(t, { notify: { maxPerHour: 1 } });
  await send('one');
  await send('two', 'life-push-weeklyReview');
  h.setSnowlumaConnected(true);
  await outbox.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(outbox.list().filter(item => item.state === 'pending').length, 1);
  assert.equal(outbox.list().find(item => item.state === 'pending').attempts, 0);
});

function copyLifeSnapshot({ h, db }) {
  const file = db.backupTo(path.join(h.temp, 'notice-snapshot'), 'snapshot', {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
  });
  return { 'state/db/bridge.db': fs.readFileSync(file) };
}

for (const channel of ['reply', 'life']) {
  test('receipt review: ' + channel + ' must read back the original claim before leaving the process', async t => {
    const f = channel === 'reply' ? await directTextFixture(t) : await lifeNoticeFixture(t, {}, { direct: true });
    f.h.setSnowlumaConnected(true);
    f.db.exec("CREATE TEMP TRIGGER lose_claim AFTER INSERT ON meta WHEN NEW.key GLOB '" + channel +
      "-direct:*' BEGIN DELETE FROM meta WHERE key=NEW.key; END");
    const result = await f.send('fixture-no-claim');
    assert.equal(f.h.calls.http.length + f.h.calls.sent.length, 0);
    assert.equal(channel === 'reply' ? result.result.ok : result.ok, false);
    f.db.exec('DROP TRIGGER lose_claim');
    await f.send('fixture-no-claim');
    assert.equal(f.h.calls.http.length + f.h.calls.sent.length, 1);
  });

  test('receipt review: ' + channel + ' final write loss leaves an intent that blocks a duplicate', async t => {
    const f = channel === 'reply' ? await directTextFixture(t) : await lifeNoticeFixture(t, {}, { direct: true });
    f.h.setSnowlumaConnected(true);
    f.db.exec("CREATE TEMP TRIGGER lose_receipt AFTER UPDATE ON meta WHEN NEW.key GLOB '" + channel +
      "-direct:*' BEGIN DELETE FROM meta WHERE key=NEW.key; END");
    const first = await f.send('fixture-no-receipt');
    assert.equal(channel === 'reply' ? first.result.ok : first.ok, true, 'the transport really confirmed the first delivery');
    f.db.exec('DROP TRIGGER lose_receipt');
    const again = await f.send('fixture-no-receipt');
    assert.equal(f.h.calls.http.length + f.h.calls.sent.length, 1);
    assert.equal(channel === 'reply' ? again.result.ok : again.ok, false);
    const stats = (await f.requestRoute('/api/reliability', {}, null)).result.outbox;
    assert.equal(channel === 'reply' ? stats.unconfirmedDirectReplies : stats.unconfirmedLifeNotices, 1);
    if (channel === 'reply') assert.equal(first.result.localUpdateFailed, true);
  });
}

test('receipt review: a checkpoint write cannot erase the direct claim before transport', async t => {
  const f = await directTextFixture(t);
  f.h.setSnowlumaConnected(true);
  f.db.exec("CREATE TEMP TRIGGER erase_intent AFTER INSERT ON meta WHEN NEW.key GLOB 'reply-checkpoint:*' " +
    "BEGIN DELETE FROM meta WHERE key GLOB 'reply-direct:*'; END");
  const result = await f.send('fixture-late-loss');
  assert.equal(f.h.calls.http.length, 0);
  assert.equal(result.result.ok, false);
  f.db.exec('DROP TRIGGER erase_intent');
  assert.equal((await f.send('fixture-late-loss')).result.ok, true);
  assert.equal(f.h.calls.http.length, 1);
});

test('receipt review: conflicting notice records never authorize a send, a retry, or a successful replay', async t => {
  const direct = await lifeNoticeFixture(t, {}, { direct: true });
  direct.h.setSnowlumaConnected(true);
  assert.equal((await direct.send()).ok, true);
  const proof = direct.db.get("SELECT key,value FROM meta WHERE key GLOB 'life-direct:*'");
  const queued = await lifeNoticeFixture(t);
  assert.equal((await queued.send()).state, 'pending');
  queued.db.run('INSERT INTO meta(key,value) VALUES (?,?)', proof.key, proof.value);
  queued.h.setSnowlumaConnected(true);
  await queued.outbox.drain();
  assert.equal(queued.h.calls.sent.length, 0);
  assert.equal((await queued.send()).ok, false);
  const [held] = queued.outbox.list();
  assert.equal(held.state, 'uncertain');
  assert.equal(queued.outbox.retry(held.id), false);
  const later = Date.now() + 40 * 86400000;
  pruneDatabase(queued.db, { now: later });
  assert.equal(queued.db.get('SELECT value FROM meta WHERE key=?', proof.key)?.value, proof.value);
  const stats = (await queued.requestRoute('/api/reliability', {}, null)).result.outbox;
  assert.equal(stats.unconfirmedLifeNotices, 1);
  const copy = dailyBackup(queued.db, path.join(queued.h.temp, 'life-conflict'), {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  });
  const source = queued.db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
  assert.equal(inspectDailySnapshot(copy, source).unconfirmedLifeNotices, 1);
});

test('receipt review: neither notice mode forgets delivery while its job can still resume', async t => {
  for (const direct of [true, false]) {
    const f = await lifeNoticeFixture(t, {}, { direct });
    f.h.setSnowlumaConnected(true);
    const id = 'fixture-old-source';
    const jobs = f.h.getJobQueue();
    jobs.enqueue({ type: 'life.brief', key: 'fixture', payload: { kind: 'morning' }, dedupeKey: id });
    assert.equal((await f.send(id)).ok, true);
    const now = Date.now() + 40 * 86400000;
    pruneDatabase(f.db, { now });
    assert.equal((await f.send(id)).ok, true);
    assert.equal(f.h.calls.sent.length, 1, String(direct));
    f.db.run("UPDATE jobs SET state='done' WHERE dedupe_key=?", id);
    pruneDatabase(f.db, { now });
    assert.equal(f.db.get("SELECT COUNT(*) n FROM meta WHERE key GLOB 'life-direct:*'").n, 0);
    assert.equal(f.db.get("SELECT COUNT(*) n FROM outbox WHERE kind='notice'").n, 0);
  }
});

test('receipt review: one unreadable notification does not stop unrelated releases', async t => {
  for (const direct of [true, false]) {
    const f = await lifeNoticeFixture(t, {}, { direct });
    f.h.setSnowlumaConnected(true);
    f.db.run("INSERT INTO meta(key,value) VALUES ('life-direct:broken','invalid')");
    assert.equal((await f.send('unrelated')).ok, true);
    assert.equal(f.h.calls.sent.length, 1);
    const stats = (await f.requestRoute('/api/reliability', {}, null)).result.outbox;
    assert.equal(stats.unconfirmedLifeNotices, 1);
  }
});

test('life delivery: a direct notification is not replayed on restart or when the outbox is enabled later', async t => {
  const direct = await lifeNoticeFixture(t, {}, { direct: true });
  direct.h.setSnowlumaConnected(true);
  assert.ok(!direct.outbox);
  assert.equal((await direct.send()).ok, true);
  assert.equal((await direct.send()).ok, true);
  assert.equal(direct.h.calls.sent.length, 1);
  const files = copyLifeSnapshot(direct);
  for (const mode of [true, false]) {
    const restored = await lifeNoticeFixture(t, {}, { direct: mode, files });
    restored.h.setSnowlumaConnected(true);
    assert.equal((await restored.send()).ok, true);
    assert.equal((await restored.send('one', 'life-brief-morning', 'changed')).ok, false);
    assert.equal(restored.h.calls.sent.length, 0);
  }
});

test('life delivery: do not repeat a pending outbox entry when switching to direct mode', async t => {
  const queued = await lifeNoticeFixture(t);
  await queued.send();
  const restored = await lifeNoticeFixture(t, {}, { direct: true, files: copyLifeSnapshot(queued) });
  restored.h.setSnowlumaConnected(true);
  assert.equal((await restored.send()).ok, false);
  assert.equal(restored.h.calls.sent.length, 0);
});

test('life delivery: losing a direct receipt must not expose text or repeat the external call', async t => {
  const f = await lifeNoticeFixture(t, {}, { direct: true });
  f.h.setSnowlumaConnected(true);
  const realRun = f.db.run.bind(f.db);
  f.db.run = (sql, ...args) => {
    if (/UPDATE meta/.test(sql) && args.some(x => String(x).includes('life-direct:'))) throw new Error('receipt write failed');
    return realRun(sql, ...args);
  };
  await f.send();
  f.db.run = realRun;
  const rows = f.db.all("SELECT key,value FROM meta WHERE key GLOB 'life-direct:*'");
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes('sample one'));
  const replay = await f.send();
  assert.equal(replay.ok, false);
  assert.equal(replay.state, 'uncertain');
  assert.equal(f.h.calls.sent.length, 1);
});

test('life delivery: segments share a single slot, wait for quiet hours, then honor quota expiry', async t => {
  const f = await lifeNoticeFixture(t, { notify: { maxPerHour: 1 } });
  await f.send('large', 'life-brief-morning', 'x'.repeat(4005));
  await f.send('later');
  const { h, cfg, outbox } = f;
  h.setSnowlumaConnected(true);
  const hour = new Date().getHours();
  const hh = delta => String((hour + 24 + delta) % 24).padStart(2, '0') + ':00';
  cfg.quietHours = { enabled: true, start: hh(-1), end: hh(1) };
  await outbox.drain();
  assert.equal(h.calls.sent.length, 0);
  cfg.quietHours.enabled = false;
  let at = Date.now() + 3 * 3600000;
  outbox.now = () => at;
  await outbox.drain();
  assert.equal(h.calls.sent.length, 2);
  assert.equal(outbox.list().filter(row => row.state === 'pending').length, 1);
  at += 3600001;
  await outbox.drain();
  assert.equal(h.calls.sent.length, 3);
});

test('life delivery: do not rebuild or send a damaged batch even if the job runs again', async t => {
  for (const missing of [true, false]) {
    const { db, h, send, outbox } = await lifeNoticeFixture(t);
    const issue = () => send('large', 'life-brief-morning', 'z'.repeat(4005));
    await issue();
    const last = outbox.list()[0];
    if (missing) db.run('DELETE FROM outbox WHERE id=?', last.id);
    else db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({ ...last.payload, text: 'changed' }), last.id);
    h.setSnowlumaConnected(true);
    assert.equal((await issue()).ok, false);
    await outbox.drain();
    assert.equal(h.calls.sent.length, 0);
    assert.equal(outbox.list().length, missing ? 1 : 2);
  }
});

test('life delivery: unconfirmed direct notices survive cleanup and show only a count in the console and backup', async t => {
  const f = await lifeNoticeFixture(t, {}, { direct: true });
  f.h.setSnowlumaConnected(true);
  assert.equal((await f.send('confirmed')).ok, true);
  const key = 'life-direct:offline-unconfirmed';
  const fingerprint = 'offline-sensitive-fingerprint';
  f.db.run('INSERT INTO meta(key,value) VALUES (?,?)', key, JSON.stringify({ fingerprint, at: Date.now(), sent: false }));
  const future = Date.now() + 40 * 86400000;
  pruneDatabase(f.db, { now: future });
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'life-direct:*'").n, 1);
  const copy = dailyBackup(f.db, path.join(f.h.temp, 'life-daily'), {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  });
  const source = f.db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
  const snapshot = inspectDailySnapshot(copy, source);
  const report = (await f.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(snapshot.unconfirmedLifeNotices, 1);
  assert.equal(report.outbox.unconfirmedLifeNotices, 1);
  assert.ok(!JSON.stringify([snapshot, report]).includes(fingerprint));
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const fn = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  assert.ok(fn);
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  await Function('document', 'api', 'esc', fn + '\nreturn refreshReliability')(
    document, async url => url === '/api/reliability' ? report : { entries: [] }, String)();
  assert.match(nodes.relMeta.textContent, /生活通知直发待核对 1 条/);
  assert.equal(nodes.relMeta.className, 'meta err');
});

test('life delivery: direct reservations count towards the shared hourly budget across restarts and mode changes', async t => {
  const config = { notify: { maxPerHour: 1 } };
  const f = await lifeNoticeFixture(t, config, { direct: true });
  f.h.setSnowlumaConnected(true);
  assert.equal((await f.send()).ok, true);
  const files = copyLifeSnapshot(f);
  for (const direct of [true, false]) {
    const resumed = await lifeNoticeFixture(t, config, { direct, files });
    resumed.h.setSnowlumaConnected(true);
    assert.equal((await resumed.send('late')).state, direct ? 'deferred' : 'pending');
    assert.equal(resumed.h.calls.sent.length, 0);
  }
});

async function noticeScheduler(t) {
  const f = await lifeNoticeFixture(t);
  const enqueued = [];
  const port = { ...f.port, scheduler: { enqueue(input) { enqueued.push(input); } } };
  const scheduler = createLifeScheduler({
    port, config: f.cfg, clock: port.clock, adapters: [],
    pipeline: { moduleFeed: () => [], countSince: () => 0, briefCandidates: () => [] },
    health: { ensure() {}, snapshot: () => ({}), recordSuccess() {} }
  });
  scheduler.start();
  t.after(() => scheduler.stop());
  return { ...f, scheduler, enqueued };
}

test('life delivery: guard the original recipient across a quiet window before outbox admission', async t => {
  const { h, scheduler, cfg, enqueued, outbox } = await noticeScheduler(t);
  cfg.quietHours = { enabled: true, start: '00:00', end: '00:00' };
  const job = { type: 'life.push', payload: { module: 'weeklyReview' }, dedupeKey: 'life:push:weeklyReview:fixture' };
  assert.equal((await scheduler.handleJob(job)).quiet, true);
  const held = enqueued.find(item => item.payload?.text);
  assert.ok(held);
  cfg.quietHours.enabled = false;
  h.cfg.ownerQQ = 998;
  await assert.rejects(scheduler.handleJob(held), /原接收人/);
  h.cfg.ownerQQ = 123;
  await assert.rejects(scheduler.handleJob({ ...held, payload: { ...held.payload, recipient: undefined } }), /原接收人/);
  assert.equal(outbox.list().length, 0);
  const accepted = await scheduler.handleJob(held);
  assert.equal(accepted.delivered, false);
  assert.equal(accepted.deliveryState, 'pending');
  h.setSnowlumaConnected(true);
  await outbox.drain();
  assert.equal((await scheduler.handleJob(held)).delivered, true);
  assert.equal(h.calls.sent.length, 1);
});

test('life delivery: the real brief handler distinguishes an offline batch from a confirmed digest', async t => {
  const { h, scheduler, enqueued, outbox } = await noticeScheduler(t);
  const job = enqueued.find(item => item.type === 'life.brief');
  const pending = await scheduler.handleJob(job);
  assert.equal(pending.delivered, false);
  assert.equal(pending.deliveryState, 'pending');
  assert.ok(!enqueued.some(item => item.payload?.deferred));
  h.setSnowlumaConnected(true);
  await outbox.drain();
  assert.equal(h.calls.sent.length, 1);
  assert.equal(outbox.list()[0].state, 'sent');
});

test('notice window: feature settings, durable jobs and outbox release follow one live configuration', async t => {
  // Keep the simulated two-minute window within one local date and behind
  // the bridge's wall clock. A future issuance must not authorize a send.
  let now = new Date().setHours(-12, 0, 0, 0);
  let source = 0;
  let current;
  let started;
  const life = {
    enabled: true, modules: { paper: { enabled: true } },
    quietHours: { enabled: false }, notify: { coalesceMs: 600000, maxPerHour: 6 }
  };
  const offline = () => { throw new Error('only fixture data is permitted'); };
  const { h, requestRoute } = await fixture(t, {
    createConfigWriter: ({ configFile }) => ({ write(value) {
      assert.ok(path.resolve(configFile).startsWith(path.resolve(h.temp) + path.sep));
      fs.writeFileSync(configFile, JSON.stringify(value));
    } }),
    createLifeButler(port, options) {
      const butler = createLifeButler(port, { ...options, clock: { now: () => now }, fetchImpl: offline, resolve: offline });
      butler.pipeline.syncAdapter = async () => {
        source++;
        return { items: [{ title: 'offline paper ' + source, payload: {} }], inserted: 1, updated: 0, cursor: String(source) };
      };
      const start = butler.start;
      butler.start = () => (started = start());
      current = butler;
      return butler;
    }
  }, {
    config: { sendDelayMs: 0, simulation: { lifeButler: life } },
    files: { 'config.example.json': JSON.stringify({ simulation: { lifeButler: { notify: life.notify } } }) }
  });
  // Both startup and config reload register handlers only. This test never starts a worker.
  await h.syncLifeButler();
  const queue = h.getJobQueue();
  const box = h.getOutbox();
  queue.now = () => now;
  const id = 'lifeButler';
  const field = 'simulation.lifeButler.notify.coalesceMs';
  const windows = () => queue.list({ limit: 500 }).filter(row => row.type === 'life.notify');
  const produce = jobId => queue.handlers.get('life.push')({
    type: 'life.push', payload: { module: 'paper' }, dedupeKey: 'fixture:' + jobId
  });
  async function edit(minutes) {
    const previous = current;
    const response = await requestRoute(minutes == null ? '/api/features/reset-advanced' : '/api/features/advanced',
      minutes == null ? { id } : { id, values: { [field]: minutes } }, null);
    assert.equal(response.status, 200, response.result?.error);
    assert.deepEqual(response.result.requiresRestart, []);
    await started;
    assert.notEqual(current, previous);
    assert.ok(current.started);
    assert.equal(current.config.notify.coalesceMs, (minutes ?? 10) * 60000);
    const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
    assert.equal(saved.simulation.lifeButler.notify.coalesceMs, (minutes ?? 10) * 60000);
  }
  async function inspectCard() {
    const response = await requestRoute('/api/features/control', {}, null, null, true, 'GET');
    assert.equal(response.status, 200);
    return response.result.modules.find(card => card.id === id);
  }
  await edit(2);
  assert.equal((await produce('first')).deliveryState, 'coalescing');
  const deadline = now + 120000;
  now += 60000;
  await produce('second');
  assert.equal(windows().length, 1);
  assert.equal(windows()[0].runAfter, deadline);
  const card = await inspectCard();
  const interval = card.advanced.find(item => item.key === field);
  assert.equal(interval.value, 2);
  assert.match(interval.label, /0 不合并/);
  assert.match(card.statusLine, /同类更新合并 2 分钟.*合并通知待处理 1 批/);
  const snapshot = (await requestRoute('/api/reliability', {}, null)).result;
  assert.ok(snapshot.recentJobs.some(row => row.type === 'life.notify'));
  assert.doesNotMatch(JSON.stringify([snapshot, card]), /offline paper|fixture:first/);
  assert.equal(box.list().length, 0);
  await edit(0);
  assert.match((await inspectCard()).statusLine, /同类更新不合并.*合并通知待处理 1 批/);
  assert.equal(windows()[0].state, 'pending', 'changing settings must not delete queued text');
  assert.equal((await produce('immediate')).deliveryState, 'pending');
  assert.equal(box.list().length, 1);
  now = deadline;
  queue.db.run("UPDATE jobs SET run_after=? WHERE type<>'life.notify' AND state='pending'", now + 86400000);
  assert.equal(await queue.runDueOnce(), 'done');
  assert.equal(box.list().length, 2);
  const merged = box.list().find(row => row.payload.text.includes('offline paper 1'));
  assert.match(merged.payload.text, /offline paper 2/);
  assert.doesNotMatch(merged.payload.text, /offline paper 3/);
  assert.equal(h.calls.sent.length, 0);
  h.setSnowlumaConnected(true);
  await box.drain();
  assert.equal(h.calls.sent.length, 2);
  assert.equal((await produce('first')).skipped, 'already-recorded');
  assert.equal(source, 3);
  // A regular push held by quiet hours also carries an already committed cursor.
  // Reloading the schedule must not cancel that text or immediately release it.
  current.config.quietHours = { enabled: true, start: '00:00', end: '00:00' };
  assert.equal((await produce('quiet')).deliveryState, 'deferred');
  const pending = () => queue.list({ limit: 500 }).filter(row => row.type === 'life.push' && row.state === 'pending');
  const held = pending().find(row => row.payload.text);
  assert.match(held.payload.text, /offline paper 4/);
  assert.ok(held.runAfter > now);
  queue.enqueue({ type: 'life.push', payload: { module: 'paper', reason: 'schedule' },
    dedupeKey: 'fixture:obsolete', runAfter: now + 1234000 });
  await edit(null);
  assert.deepEqual(pending().find(row => row.id === held.id), held, 'retain deferred text across schedule rebuild');
  assert.ok(!pending().some(row => row.dedupeKey === 'fixture:obsolete'));
  assert.equal(h.calls.sent.length, 2);
  assert.equal(box.list().length, 2);
  now = held.runAfter;
  queue.db.run("UPDATE jobs SET run_after=? WHERE id<>? AND state='pending'", now + 86400000, held.id);
  assert.equal(await queue.runDueOnce(), 'done');
  await box.drain();
  assert.equal(h.calls.sent.length, 3);
  assert.equal(source, 4, 'the held job must deliver the original body without a second fetch');
  await produce('fifth');
  assert.ok(windows().some(row => row.state === 'pending'));
  const off = await requestRoute('/api/features/control', { id, enabled: false }, null);
  assert.equal(off.status, 200);
  assert.ok(!windows().some(row => row.state === 'pending'));
  assert.equal(h.calls.sent.length, 3);
});

test('job settlement: console, disabled queue and offline snapshot count results without exposing them', async t => {
  const { h, requestRoute } = await fixture(t);
  const q = h.getJobQueue();
  const { db } = q;
  const jobBody = 'fixture body ' + randomUUID();
  let calls = 0;
  q.register('fixture.dispatch', () => { calls++; });
  const { id } = q.enqueue({ type: 'fixture.dispatch', payload: { text: jobBody }, dedupeKey: 'fixture:once' });
  db.run("UPDATE jobs SET run_after=? WHERE state='pending' AND id<>?", Date.now() + 86400000, id);
  db.exec("CREATE TEMP TRIGGER job_result_block BEFORE UPDATE OF state ON jobs " +
    "WHEN OLD.state='running' AND NEW.state='done' BEGIN SELECT RAISE(ABORT, 'local fixture'); END");
  await assert.rejects(q.runDueOnce(), /local fixture/);
  const proof = db.get("SELECT value FROM meta WHERE key=?", 'job-claim:' + id).value;
  assert.ok(proof && !proof.includes(jobBody));
  const response = await requestRoute('/api/reliability', {}, null);
  assert.equal(response.status, 200);
  assert.equal(response.result.jobs.pendingSettlements, 1);
  const reserve = file => fs.writeFileSync(file, '', { flag: 'wx' });
  const file = dailyBackup(db, path.join(h.temp, 'check-job-snapshot'), { reserve });
  const source = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
  const snapshot = inspectBackup(file, source);
  assert.equal(snapshot.pendingJobSettlements, 1);
  const files = { 'state/db/bridge.db': fs.readFileSync(file) };
  const paused = await fixture(t, {}, { config: { storage: { jobsEnabled: false } }, files });
  const report = (await paused.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(report.jobs.enabled, false);
  assert.equal(report.jobs.pendingSettlements, 1);
  const exposed = JSON.stringify([report, response.result, snapshot]);
  for (const value of [jobBody, proof, JSON.parse(proof).token]) assert.ok(!exposed.includes(value));
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const fn = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
  assert.ok(fn);
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  const render = Function('document', 'api', 'esc', fn + '\nreturn refreshReliability')(
    document, async url => url === '/api/reliability' ? report : { entries: [] }, String);
  await render();
  assert.match(nodes.relMeta.textContent, /任务结果待补写 1 项.*自动补写暂停/);
  assert.equal(nodes.relMeta.className, 'meta err');
  const doctor = fs.readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8');
  const diagnostic = doctor.match(/if \(pendingSettlements\) \{[\s\S]*?\n {6,10}\}/)?.[0];
  assert.ok(diagnostic);
  let level;
  Function('pendingSettlements', 'cfg', 'add', diagnostic)(1, { storage: { jobsEnabled: false } },
    (_, status, title, detail) => { level = status; assert.match(detail, /自动补写暂停/); });
  assert.equal(level, 'warn');
  paused.h.getTestDatabase().run('UPDATE meta SET value=? WHERE key=?', '{broken-private', 'job-claim:' + id);
  const damaged = (await paused.requestRoute('/api/reliability', {}, null)).result;
  assert.equal(damaged.jobs.invalidSettlements, 1);
  assert.equal(damaged.jobs.pendingSettlements, 0);
  assert.ok(!JSON.stringify(damaged).includes('broken-private'));
  report.jobs = damaged.jobs;
  await render();
  assert.match(nodes.relMeta.textContent, /任务结果记录异常 1 项/);
  assert.equal(nodes.relMeta.className, 'meta err');
  const invalid = doctor.match(/if \(invalidSettlements \|\| stoppedSettlements\) \{[\s\S]*?\n {6,10}\}/)?.[0];
  assert.ok(invalid);
  Function('invalidSettlements', 'stoppedSettlements', 'add', invalid)(1, 0,
    (_, status, title) => { level = status; assert.match(title, /任务结果记录异常/); });
  assert.equal(level, 'fail');
  const restored = await fixture(t, {}, { files });
  const restoredQueue = restored.h.getJobQueue();
  restoredQueue.register('fixture.dispatch', () => { calls++; });
  restoredQueue.recover();
  assert.equal(restoredQueue.findByDedupe('fixture:once').state, 'done');
  assert.equal(restoredQueue.stats().pendingSettlements, 0);
  assert.equal(restored.h.calls.sent.length, 0);
  assert.equal(calls, 1);
  assert.equal(q.stats().pendingSettlements, 1, 'restoring the copy cannot mutate the original database');
  db.exec('DROP TRIGGER job_result_block');
  q.recover();
  assert.equal((await requestRoute('/api/reliability', {}, null)).result.jobs.pendingSettlements, 0);
  assert.equal(calls, 1);
  assert.equal(h.calls.sent.length + paused.h.calls.sent.length, 0);
});

async function reviewFixture(t) {
  const { h, requestRoute } = await fixture(t, {}, { config: { consoleAuth: { enabled: false } } });
  const box = h.getOutbox(), jobs = h.getJobQueue(), db = box.db;
  const snapshot = async (query = '') => {
    const r = await requestRoute('/api/reliability' + query, {}, null, null, true, 'GET');
    assert.equal(r.status, 200);
    return r.result;
  };
  const post = (route, body, auth = true) => requestRoute('/api/reliability/' + route, body, null, null, auth);
  const entry = (state = 'dead', text = 'local sample') => {
    const { id } = box.enqueue({ key: 'private:123', payload: { text }, dedupeKey: 'review:' + randomUUID() });
    db.run('UPDATE outbox SET state=? WHERE id=?', state, id);
    return id;
  };
  const task = () => {
    const { id } = jobs.enqueue({ type: 'fixture.review', payload: { v: 1 } });
    db.run("UPDATE jobs SET state='dead' WHERE id=?", id);
    return id;
  };
  return { db, box, jobs, h, entry, task, post, snapshot };
}

for (const route of ['outbox/discard', 'outbox/retry', 'jobs/retry', 'jobs/acknowledge']) {
  test('queue decision: ' + route + ' never acknowledges a lost decision', async t => {
    const f = await reviewFixture(t);
    const job = route.startsWith('jobs/');
    const id = job ? f.task() : f.entry(route.endsWith('discard') ? 'pending' : 'dead');
    if (route.endsWith('acknowledge')) {
      f.db.run("UPDATE jobs SET last_error=? WHERE id=?", f.jobs.constructor.reviewStopReason, id);
    }
    const snapshot = await f.snapshot();
    const row = (job ? snapshot.recentJobs : snapshot.recentOutbox).find(r => r.id === id);
    const table = job ? 'jobs' : 'outbox';
    const read = () => f.db.get('SELECT * FROM ' + table + ' WHERE id=?', id);
    const before = read();
    f.db.exec('CREATE TEMP TRIGGER lose_action AFTER UPDATE ON ' + table +
      ' WHEN NEW.id=' + id + ' BEGIN DELETE FROM ' + table + ' WHERE id=NEW.id; END');
    const answer = await f.post(route, { id, revision: row.revision, confirmStop: true });
    assert.equal(answer.status, 503);
    assert.equal(answer.result.ok, false);
    assert.deepEqual(read(), before);
    assert.equal(f.h.calls.http.length + f.h.calls.sent.length, 0);
    f.db.exec('DROP TRIGGER lose_action');
    const fresh = await f.snapshot();
    const latest = (job ? fresh.recentJobs : fresh.recentOutbox).find(r => r.id === id);
    assert.equal((await f.post(route, { id, revision: latest.revision, confirmStop: true })).result.ok, true);
  });
}

async function reviewedBatch(t) {
  const f = await reviewFixture(t);
  const prefix = 'review:' + randomUUID();
  f.box.prepareBatch({ key: 'private:123', dedupeKey: prefix, parts: [{ text: 'one' }, { text: 'two' }] }).close();
  const segment = i => f.box.findByDedupe(prefix + '#' + i);
  f.db.run("UPDATE outbox SET state='dead',attempts=1 WHERE id=?", segment(0).id);
  f.db.run("UPDATE outbox SET state='dead',last_error='前一段未送达' WHERE id=?", segment(1).id);
  const row = (await f.snapshot()).recentOutbox.find(r => r.id === segment(0).id);
  const act = action => f.post('outbox/' + action, { id: row.id, revision: row.revision });
  return { ...f, act, segment };
}

for (const action of ['retry', 'discard']) {
  test('queue decision: ' + action + ' cannot act on an unreviewed sibling', async t => {
    const f = await reviewedBatch(t);
    f.db.run("UPDATE outbox SET updated_at=updated_at+1 WHERE id=?", f.segment(1).id);
    const response = await f.act(action);
    assert.equal(response.status, 409);
    assert.equal(f.segment(0).state, 'dead');
    assert.equal(f.segment(1).state, 'dead');
  });

  test('queue decision: ' + action + ' commits all eligible segments or none', async t => {
    const f = await reviewedBatch(t);
    const before = [f.segment(0), f.segment(1)];
    f.db.exec('CREATE TEMP TRIGGER ignore_tail BEFORE UPDATE ON outbox WHEN OLD.id=' + before[1].id +
      ' BEGIN SELECT RAISE(IGNORE); END');
    const response = await f.act(action);
    assert.equal(response.status, 503);
    assert.deepEqual([f.segment(0), f.segment(1)], before);
    f.db.exec('DROP TRIGGER ignore_tail');
    assert.equal((await f.act(action)).result.ok, true);
    const expected = action === 'retry' ? 'pending' : 'cancelled';
    assert.equal(f.segment(0).state, expected);
    assert.equal(f.segment(1).state, expected);
    assert.equal(f.h.calls.sent.length, 0);
  });
}

test('queue decision: a legacy failed life job remains retryable without duplicating an expired receipt', async t => {
  for (const direct of [false, true]) {
    const f = await lifeNoticeFixture(t, {}, { direct });
    f.h.setSnowlumaConnected(true);
    const dedupeKey = 'fixture-old-failed-life';
    const jobs = f.h.getJobQueue();
    const { id } = jobs.enqueue({ type: 'life.brief', key: 'fixture', payload: { kind: 'morning' }, dedupeKey });
    assert.equal((await f.send(dedupeKey)).ok, true);
    f.db.run("UPDATE jobs SET state='failed' WHERE id=?", id);
    pruneDatabase(f.db, { now: Date.now() + 40 * 86400000 });
    assert.equal(jobs.retry(id), true);
    assert.equal((await f.send(dedupeKey)).ok, true);
    assert.equal(f.h.calls.sent.length, 1);
  }
});

test('budget recovery: the console reports pending charges, blocks a destructive reset and reconciles locally', async t => {
  const f = await fixture(t);
  const db = f.h.getTestDatabase();
  const get = async route => {
    const response = await f.requestRoute('/api/' + route, {}, null, null, true, 'GET');
    assert.equal(response.status, 200);
    return response.result;
  };
  const reset = () => f.requestRoute('/api/tokens/reset', {}, null);
  db.exec('CREATE TEMP TRIGGER hold_usage BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(IGNORE); END');
  f.h.recordSessionUsage('session-fixture', { type: 'assistant/message', seq: 2, time: Date.now(),
    data: { turn: 1, step: 1, usage: { inputTokens: 71, outputTokens: 1 } } });
  const failure = await reset();
  assert.equal(failure.status, 503);
  assert.equal(failure.result.ok, false);
  const summary = await get('tokens/summary');
  assert.equal(summary.ledger.pendingBudget, 1);
  assert.equal(summary.totals.totalTokens, 72);
  assert.equal((await get('budget')).pendingBudget, 1);
  const status = await get('reliability');
  assert.equal(status.budget.pendingBudget, 1);
  assert.doesNotMatch(JSON.stringify(status.budget), /session-fixture|jsonl|inputTokens/);
  const { nodes, render } = panelFixture({ snapshot: () => status });
  await render();
  assert.match(nodes.relMeta.textContent, /预算待补记 1 条/);
  assert.equal(nodes.relMeta.className, 'meta err');
  db.exec('DROP TRIGGER hold_usage');
  f.h.refreshLiveUsage();
  f.h.refreshLiveUsage();
  assert.equal((await get('tokens/summary')).ledger.pendingBudget, 0);
  assert.equal((await get('budget')).recent[0].tokensIn, 71);
  assert.equal((await reset()).result.ok, true);
  assert.equal((await get('tokens/summary')).totals.totalTokens, 0);
  assert.equal((await get('budget')).recent.length, 1, 'clearing history cannot bypass the daily budget');
  assert.equal(f.h.calls.http.length + f.h.calls.sent.length + f.h.calls.prompts.length, 0);
});

test('budget recovery: a guarded restart cannot lose an unpersisted charge during dual storage failure', async t => {
  const { h } = await fixture(t);
  const db = h.getTestDatabase();
  const file = path.join(h.temp, 'state', 'token-usage.jsonl');
  if (fs.existsSync(file)) fs.renameSync(file, file + '.copy');
  fs.mkdirSync(file);
  db.exec('CREATE TEMP TRIGGER hold_usage BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(IGNORE); END');
  h.recordSessionUsage('session-fixture', { type: 'assistant/message', seq: 3, time: Date.now(),
    data: { turn: 2, step: 0, usage: { inputTokens: 4 } } });
  const refusal = {};
  assert.equal(h.prepareGuardedRestart(refusal), false);
  assert.equal(refusal.reason, 'usage');
  assert.ok(!fs.readdirSync(path.dirname(file)).some(name => name.startsWith('token-usage.jsonl.') && name.endsWith('.tmp')));
  fs.rmdirSync(file);
  h.refreshLiveUsage();
  assert.match(fs.readFileSync(file, 'utf8'), /budget-pending/);
  assert.equal(h.prepareGuardedRestart(), true, 'a durable pending entry survives a restart');
  db.exec('DROP TRIGGER hold_usage');
  h.refreshLiveUsage();
  assert.equal(db.get('SELECT SUM(tokens_in) n FROM usage_ledger').n, 4);
  assert.equal(h.calls.http.length + h.calls.sent.length + h.calls.prompts.length, 0);
});

test('budget recovery: a ledger that cannot be written is not reset through the console', async t => {
  const f = await fixture(t);
  const file = path.join(f.h.temp, 'state', 'token-usage.jsonl');
  if (fs.existsSync(file)) fs.renameSync(file, file + '.copy');
  fs.mkdirSync(file);
  f.h.recordSessionUsage('session-fixture', { type: 'assistant/message', seq: 3, time: Date.now(),
    data: { turn: 2, step: 0, usage: { inputTokens: 4 } } });
  const post = await f.requestRoute('/api/tokens/reset', {}, null);
  assert.equal(post.status, 503);
  assert.ok(fs.statSync(file).isDirectory());
  const summary = (await f.requestRoute('/api/tokens/summary', {}, null, null, true, 'GET')).result;
  assert.equal(summary.totals.totalTokens, 4);
  assert.equal(summary.ledger.journalDirty, true);
  fs.rmdirSync(file);
  f.h.refreshLiveUsage();
  assert.equal(fs.statSync(file).isFile(), true);
  const restored = (await f.requestRoute('/api/tokens/summary', {}, null, null, true, 'GET')).result;
  assert.equal(restored.ledger.journalDirty, false);
});

test('receipt conflict: control panel blocks retry even after confirmation and allows reviewed discard', async t => {
  const f = await reviewFixture(t);
  const id = f.entry('uncertain');
  f.db.run("UPDATE outbox SET sent_at=123,result_json=? WHERE id=?", JSON.stringify({ message_id: 'private-fixture' }), id);
  const report = await f.snapshot('?review=1');
  const row = report.recentOutbox.find(r => r.id === id);
  assert.equal(report.outbox.conflictingReceipts, 1);
  assert.match(row.retryBlocked, /冲突/);
  assert.doesNotMatch(JSON.stringify(report), /private-fixture|message_id|pendingAttempt/);
  const { nodes, render } = panelFixture(f);
  await render();
  assert.match(nodes.relMeta.textContent, /发件箱回执冲突 1 条/);
  assert.equal(nodes.relMeta.className, 'meta err');
  const decision = { id, revision: row.revision, confirmUncertain: true };
  assert.equal((await f.post('outbox/retry', decision)).status, 409);
  assert.equal(f.box.get(id).state, 'uncertain');
  assert.equal((await f.post('outbox/discard', decision)).status, 200);
  assert.equal(f.box.get(id).state, 'cancelled');
  assert.equal((await f.snapshot()).outbox.conflictingReceipts, 0);
  assert.equal(f.h.calls.http.length + f.h.calls.sent.length, 0);
});

test('queue review: retry of an invalid result requires a conscious reconfirmation of the same row', async t => {
  const f = await reviewFixture(t);
  const { id } = f.jobs.enqueue({ type: 'fixture.review', dedupeKey: 'protected' });
  f.db.run("UPDATE jobs SET state='running',locked_until=10,attempts=1 WHERE id=?", id);
  f.db.run("INSERT INTO meta(key,value) VALUES(?,?)", 'job-claim:' + id, 'live:bad');
  f.jobs.recover();
  const report = await f.snapshot('?review=1');
  const task = report.recentJobs.find(row => row.id === id);
  assert.equal(report.jobs.stoppedSettlements, 1);
  assert.equal(task.confirmUncertain, true);
  const body = { id, revision: task.revision };
  const blocked = await f.post('jobs/retry', body);
  assert.equal(blocked.status, 409);
  assert.match(blocked.result.error, /任务结果/);
  assert.equal(f.jobs.findByDedupe('protected').state, 'dead');
  assert.equal((await f.post('jobs/retry', { ...body, confirmUncertain: true })).result.ok, true);
  assert.equal(f.jobs.findByDedupe('protected').state, 'pending');
  assert.equal(f.jobs.stats().stoppedSettlements, 0);
  assert.equal(f.h.calls.sent.length, 0);
});

test('queue review: a dead row changed to uncertain cannot be retried from an obsolete panel', async t => {
  const f = await reviewFixture(t);
  const id = f.entry();
  const old = (await f.snapshot()).recentOutbox.find(row => row.id === id);
  f.db.run("UPDATE outbox SET state='uncertain' WHERE id=?", id);
  const stale = await f.post('outbox/retry', { id, revision: old.revision });
  assert.equal(stale.status, 409);
  assert.equal(f.box.get(id).state, 'uncertain');
  const row = (await f.snapshot()).recentOutbox.find(row => row.id === id);
  assert.ok(row.revision && row.revision !== old.revision);
  const params = { id, revision: row.revision };
  for (const value of [undefined, 'true', 1, false]) {
    assert.equal((await f.post('outbox/retry', { ...params, confirmUncertain: value })).status, 409);
    assert.equal(f.box.get(id).state, 'uncertain');
  }
  assert.equal((await f.post('outbox/retry', { ...params, confirmUncertain: true })).status, 200);
  assert.equal(f.box.get(id).state, 'pending');
  // Simulate the exact same row and millisecond after a subsequent attempt.
  f.db.run("UPDATE outbox SET state='uncertain',updated_at=created_at,next_attempt_at=created_at WHERE id=?", id);
  assert.equal((await f.post('outbox/retry', { ...params, confirmUncertain: true })).status, 409);
  assert.equal(f.h.calls.sent.length, 0);
});

test('queue review: a replaced row with a recycled SQLite id never inherits a discard or retry decision', async t => {
  const f = await reviewFixture(t);
  const body = 'local body ' + randomUUID();
  const id = f.entry('uncertain', body);
  const jobId = f.task();
  const report = await f.snapshot();
  const out = report.recentOutbox.find(row => row.id === id);
  const task = report.recentJobs.find(row => row.id === jobId);
  assert.ok(!JSON.stringify(report).includes(body));
  const before = f.box.get(id);
  f.db.run('DELETE FROM outbox WHERE id=?', id);
  assert.equal(f.entry('uncertain', 'other local body'), id);
  f.db.run('UPDATE outbox SET updated_at=?,created_at=?,next_attempt_at=? WHERE id=?',
    before.updatedAt, before.createdAt, before.nextAttemptAt, id);
  f.db.run("UPDATE jobs SET payload_json=? WHERE id=?", JSON.stringify({ v: 2 }), jobId);
  for (const action of ['outbox/retry', 'outbox/discard']) {
    assert.equal((await f.post(action, { id, revision: out.revision, confirmUncertain: true })).status, 409);
  }
  assert.equal((await f.post('jobs/retry', { id: jobId, revision: task.revision })).status, 409);
  assert.equal(f.box.get(id).state, 'uncertain');
  assert.equal(f.jobs.list().find(row => row.id === jobId).state, 'dead');
  const fresh = (await f.snapshot()).recentJobs.find(row => row.id === jobId);
  assert.equal((await f.post('jobs/retry', { id: jobId, revision: fresh.revision })).result.ok, true);
  assert.equal(f.jobs.list().find(row => row.id === jobId).state, 'pending');
});

test('queue review: explicit console credentials and matching queue revisions are required for mutations', async t => {
  const f = await reviewFixture(t);
  const id = f.entry(), jobId = f.task();
  const snapshot = await f.snapshot();
  const msg = snapshot.recentOutbox.find(row => row.id === id);
  const job = snapshot.recentJobs.find(row => row.id === jobId);
  for (const action of ['outbox/retry', 'outbox/discard', 'jobs/retry']) {
    const isTask = action === 'jobs/retry';
    const row = isTask ? job : msg;
    assert.equal((await f.post(action, { id: row.id, revision: row.revision }, false)).status, 401);
    assert.equal((await f.post(action, { id: row.id })).status, 409);
    assert.equal((await f.post(action, { id: row.id, revision: (isTask ? msg : job).revision })).status, 409);
    assert.equal((await f.post(action, { id: [row.id], revision: row.revision })).status, 400);
  }
  assert.equal(f.box.get(id).state, 'dead');
  assert.equal(f.jobs.list().find(row => row.id === jobId).state, 'dead');
  assert.equal((await f.post('outbox/retry', { id, revision: msg.revision })).result.ok, true);
  assert.equal(f.box.get(id).state, 'pending');
});

test('queue review: a discarded ambiguous or dead delivery remains cancelled with its untouched tail', async t => {
  for (const state of ['uncertain', 'dead']) {
    const f = await reviewFixture(t);
    const batch = 'review:' + randomUUID();
    f.box.prepareBatch({ key: 'private:123', dedupeKey: batch, parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] }).close();
    const first = f.box.findByDedupe(batch + '#0');
    f.db.run('UPDATE outbox SET state=?,attempts=1 WHERE id=?', state, first.id);
    const row = (await f.snapshot()).recentOutbox.find(r => r.id === first.id);
    assert.equal((await f.post('outbox/discard', { id: row.id, revision: row.revision })).result.ok, true);
    assert.deepEqual(f.box.list().map(x => x.state), Array(3).fill('cancelled'));
    assert.equal(f.box.retry(row.id), false);
    assert.equal((await f.post('outbox/retry', { id: row.id, revision: row.revision, confirmUncertain: true })).status, 409);
    f.h.setSnowlumaConnected(true);
    await f.box.drain();
    assert.equal(f.h.calls.sent.length, 0);
  }
});

test('queue review: failed reminders must not appear to accept an outbox or job retry', async t => {
  const key = 'private:123', id = 'finished-test';
  const reminder = { id, key, text: 'finished', dueAt: Date.now() - 1000, status: 'failed' };
  const { h, requestRoute } = await fixture(t, {}, { files: { 'state/reminders.json': { reminders: [reminder] } } });
  const box = h.getOutbox(), jobs = h.getJobQueue();
  const delivery = box.enqueue({ key, kind: 'reminder', payload: { text: reminder.text, reminderId: id }, dedupeKey: 'reminder:' + id });
  const job = jobs.enqueue({ type: 'reminder.due', key, payload: { reminderId: id }, dedupeKey: 'reminder:' + id });
  box.db.run("UPDATE outbox SET state='dead' WHERE id=?", delivery.id);
  box.db.run("UPDATE jobs SET state='dead' WHERE id=?", job.id);
  const snapshot = (await requestRoute('/api/reliability', {}, null)).result;
  for (const [queues, row] of [['outbox', snapshot.recentOutbox.find(r => r.id === delivery.id)],
    ['jobs', snapshot.recentJobs.find(r => r.id === job.id)]]) {
    const result = await requestRoute('/api/reliability/' + queues + '/retry', { id: row.id, revision: row.revision }, null);
    assert.equal(result.status, 409);
    assert.match(result.result.error, /提醒/);
    assert.match(row.retryBlocked, /提醒/);
  }
  assert.equal(box.get(delivery.id).state, 'dead');
  assert.equal(jobs.findByDedupe('reminder:' + id).state, 'dead');
  assert.equal(h.calls.sent.length, 0);
});

function panelFixture(f) {
  const html = fs.readFileSync(new URL(consoleFile, import.meta.url), 'utf8');
  const from = html.indexOf('function relStatePill(');
  const to = html.indexOf("document.getElementById('relReview').addEventListener", from);
  assert.ok(from >= 0 && to > from);
  const nodes = {};
  const document = { getElementById: name => nodes[name] ??= { dataset: {} } };
  const submitted = [], messages = [], prompts = [];
  let approve = false;
  const api = async (url, method, body) => {
    if (url === '/api/outbox/dead') return { entries: [] };
    if (method !== 'POST') return f.snapshot(url.slice('/api/reliability'.length));
    submitted.push({ url, body });
    const response = (await f.post(url.slice('/api/reliability/'.length), body)).result;
    return url.endsWith('/discard') ? { ...response, warning: 'fixture: check recovery state' } : response;
  };
  const { render, action } = Function('document', 'api', 'esc', 'confirm', 'showConsoleToast', 'fmtAgoMs',
    html.slice(from, to) + '\nreturn {render:refreshReliability,action:onReliabilityAction}')(
    document, api, String, message => { prompts.push(message); return approve; }, m => messages.push(m), String);
  const click = dataset => action({ target: { closest: () => ({ dataset }) } });
  const button = (where, name, rowId) => {
    const source = nodes[where].innerHTML;
    const tag = source.match(/<button\b[^>]+>/g)?.find(s => s.includes('data-rel-action="' + name + '"')
      && (!rowId || s.includes('data-rel-id="' + rowId + '"')));
    assert.ok(tag, name);
    return Object.fromEntries([...tag.matchAll(/data-rel-(\w+)="([^"]+)"/g)].map(([,attr, value]) =>
      ['rel' + attr[0].toUpperCase() + attr.slice(1), value]));
  };
  return { nodes, submitted, prompts, messages, render, click, button, approve: () => { approve = true; } };
}

test('queue review: the panel can acknowledge an anomalous outcome without releasing or retrying it', async t => {
  const f = await reviewFixture(t);
  const input = { type: 'fixture.review', dedupeKey: 'unchanged' };
  const { id } = f.jobs.enqueue(input);
  let calls = 0;
  f.jobs.register(input.type, () => { calls++; });
  f.db.run("UPDATE jobs SET state='running',locked_until=99,attempts=1 WHERE id=?", id);
  f.db.run("INSERT INTO meta(key,value) VALUES(?,?)", 'job-claim:' + id, 'live:bad');
  f.jobs.recover();
  const { nodes, submitted, prompts, messages, render, click, button, approve } = panelFixture(f);
  await render();
  assert.match(nodes.relMeta.textContent, /已停止 1 项/);
  const ack = button('relJobs', 'job-acknowledge', id);
  const retry = button('relJobs', 'job-retry', id);
  const body = { id, revision: ack.relRevision, confirmStop: true };
  assert.equal((await f.post('jobs/acknowledge', body, false)).status, 401);
  assert.equal((await f.post('jobs/acknowledge', { ...body, confirmStop: false })).status, 409);
  await click(ack);
  assert.match(prompts.at(-1), /同键/);
  assert.equal(submitted.length, 0);
  approve();
  await click(ack);
  assert.deepEqual(submitted[0], { url: '/api/reliability/jobs/acknowledge', body });
  assert.match(messages.at(-1), /保持停止/);
  assert.equal((await f.post('jobs/acknowledge', body)).status, 409);
  await click(retry);
  assert.equal(submitted.at(-1).body.confirmUncertain, true);
  assert.match(prompts.at(-1), /任务结果记录异常/);
  assert.equal(f.jobs.stats().stoppedSettlements, 0);
  assert.equal(f.jobs.enqueue(input).state, 'dead');
  assert.equal(f.jobs.clearDead(input.type), 0);
  assert.equal(f.jobs.retry(id), false);
  assert.equal(f.jobs.findByDedupe(input.dedupeKey).state, 'dead');
  assert.doesNotMatch(nodes.relJobs.innerHTML, /data-rel-action="job-acknowledge"/);
  assert.match(nodes.relJobs.innerHTML, /已核对/);
  const ordinary = f.task();
  const row = (await f.snapshot()).recentJobs.find(x => x.id === ordinary);
  assert.equal((await f.post('jobs/acknowledge', { ...body, id: ordinary, revision: row.revision })).status, 409);
  assert.equal(calls, 0);
  assert.equal(f.h.calls.sent.length, 0);
});

test('queue review: the panel pages through both backlogs and binds confirmation to the displayed version', async t => {
  const f = await reviewFixture(t);
  const id = f.entry('uncertain');
  const job = f.task();
  for (let i = 0; i < 22; i++) { f.entry(); f.task(); }
  for (let i = 0; i < 22; i++) {
    f.entry('sent');
    f.jobs.enqueue({ type: 'fixture.scheduled' });
  }
  const report = await f.snapshot();
  assert.equal(report.recentOutbox.length, 20);
  assert.ok(report.recentOutbox.every(row => row.state === 'sent'));
  const { nodes, submitted, prompts, messages, render, click, button, approve } = panelFixture(f);
  await render();
  assert.doesNotMatch(nodes.relMeta.textContent, /读取失败/);
  assert.doesNotMatch(nodes.relOutbox.innerHTML, /data-rel-action="outbox-retry"/);
  await click({ relAction: 'review' });
  assert.equal((nodes.relOutbox.innerHTML.match(/data-rel-action="outbox-retry"/g) ?? []).length, 20);
  await click(button('relOutbox', 'older-outbox'));
  await click(button('relJobs', 'older-jobs'));
  assert.equal((nodes.relOutbox.innerHTML.match(/data-rel-action="outbox-retry"/g) ?? []).length, 3);
  assert.equal((nodes.relJobs.innerHTML.match(/data-rel-action="job-retry"/g) ?? []).length, 3);
  const retry = button('relOutbox', 'outbox-retry', id);
  assert.equal(retry.relState, 'uncertain');
  assert.match(retry.relRevision, /^[0-9a-f]{64}$/);
  await click(retry);
  assert.match(prompts[0], /投递结果未知/);
  assert.equal(submitted.length, 0);
  assert.equal(f.box.get(id).state, 'uncertain');
  approve();
  await click(retry);
  assert.deepEqual(submitted[0].body, { id, revision: retry.relRevision, confirmUncertain: true });
  assert.equal(f.box.get(id).state, 'pending');
  assert.match(messages.at(-1), /重新入队/);
  await click(button('relJobs', 'job-retry', job));
  assert.equal(f.jobs.list({ limit: 100 }).find(x => x.id === job).state, 'pending');
  await click({ relAction: 'first' });
  assert.ok(nodes.relReviewFirst.hidden);
  const discard = button('relOutbox', 'outbox-discard');
  await click(discard);
  assert.equal(f.box.get(Number(discard.relId)).state, 'cancelled');
  assert.equal(messages.at(-1), 'fixture: check recovery state');
  await click({ relAction: 'review' });
  assert.equal(nodes.relMeta.dataset.review, '0');
  assert.doesNotMatch(nodes.relOutbox.innerHTML, /data-rel-action="older-outbox"/);
  assert.equal(f.h.calls.sent.length, 0);
});

test('queue review: the decision is checked against the row inside the write transaction', async t => {
  for (const action of ['outbox/retry', 'outbox/discard', 'jobs/retry']) {
    const f = await reviewFixture(t);
    const task = action === 'jobs/retry';
    const id = task ? f.task() : f.entry();
    const snapshot = await f.snapshot();
    const row = (task ? snapshot.recentJobs : snapshot.recentOutbox).find(r => r.id === id);
    const begin = f.db.transaction.bind(f.db);
    let intervened = false;
    f.db.transaction = fn => {
      if (!intervened) {
        intervened = true;
        const sql = task ? 'UPDATE jobs SET payload_json=? WHERE id=?' : 'UPDATE outbox SET payload_json=? WHERE id=?';
        f.db.run(sql, JSON.stringify({ text: 'changed between view and write' }), id);
      }
      return begin(fn);
    };
    const result = await f.post(action, { id, revision: row.revision });
    assert.ok(intervened);
    assert.equal(result.status, 409);
    assert.equal(task ? f.jobs.list().find(r => r.id === id).state : f.box.get(id).state, 'dead');
    assert.equal(f.h.calls.sent.length, 0);
  }
});

test('queue review: a manual retry immediately attempts only the reviewed row on the background chain', async t => {
  const f = await reviewFixture(t);
  const pending = f.entry('pending');
  const id = f.entry('dead');
  const picked = [];
  f.box.isReady = () => true;
  f.box.deliver = async (_payload, row) => { picked.push(row.id); return { message_id: 7 }; };
  const row = (await f.snapshot()).recentOutbox.find(r => r.id === id);
  const response = await f.post('outbox/retry', { id, revision: row.revision });
  assert.equal(response.result.ok, true);
  await f.box.chain;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(picked, [id]);
  assert.equal(f.box.get(id).state, 'sent');
  assert.equal(f.box.get(pending).state, 'pending');
  assert.equal(f.h.calls.sent.length, 0);
});

test('queue review: a discarded segment keeps earlier confirmations and unrelated batches untouched', async t => {
  const f = await reviewFixture(t);
  const prefix = 'review:' + randomUUID();
  const unrelated = f.entry('pending');
  f.box.prepareBatch({ key: 'private:123', dedupeKey: prefix, parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] }).close();
  const segment = i => f.box.findByDedupe(prefix + '#' + i);
  f.db.run("UPDATE outbox SET state='sent',attempts=1 WHERE id=?", segment(0).id);
  f.db.run("UPDATE outbox SET state='dead',attempts=1 WHERE id=?", segment(1).id);
  f.db.run("UPDATE outbox SET state='dead',last_error='前一段未送达' WHERE id=?", segment(2).id);
  const row = (await f.snapshot()).recentOutbox.find(r => r.id === segment(1).id);
  assert.equal((await f.post('outbox/discard', { id: row.id, revision: row.revision })).result.ok, true);
  assert.deepEqual([0, 1, 2].map(i => segment(i).state), ['sent', 'cancelled', 'cancelled']);
  assert.equal(f.box.get(unrelated).state, 'pending');
  assert.equal(f.h.calls.sent.length, 0);
});

async function failSettlementStores(t) {
  const ctx = await fixture(t, {}, { guarded: true });
  const q = ctx.h.getJobQueue();
  const { db } = q;
  const type = 'fixture.effect';
  const dedupeKey = 'fixture:guarded';
  let calls = 0;
  const handler = () => { calls++; };
  q.register(type, handler);
  const { id } = q.enqueue({ type, dedupeKey });
  db.run("UPDATE jobs SET run_after=? WHERE state='pending' AND id<>?", Date.now() + 86400000, id);
  db.exec("CREATE TEMP TRIGGER fail_finish BEFORE UPDATE OF state ON jobs " +
    "WHEN OLD.state='running' AND NEW.state='done' BEGIN SELECT RAISE(ABORT, 'fixture finish'); END");
  db.exec("CREATE TEMP TRIGGER fail_proof BEFORE UPDATE OF value ON meta " +
    "WHEN OLD.key GLOB 'job-claim:*' BEGIN SELECT RAISE(ABORT, 'fixture proof'); END");
  await assert.rejects(q.runDueOnce(), /fixture finish/);
  assert.equal(q.executing, false);
  assert.equal(q.stats().pendingSettlements, 1);
  const deadline = q.findByDedupe(dedupeKey).lockedUntil;
  const snapshot = tag => dailyBackup(db, path.join(ctx.h.temp, tag), {
    reserve: file => fs.writeFileSync(file, '', { flag: 'wx' })
  });
  const inspect = file => inspectBackup(file, db.get("SELECT file FROM pragma_database_list WHERE name='main'").file);
  async function verifyRecovery(file) {
    const restored = await fixture(t, {}, { files: { 'state/db/bridge.db': fs.readFileSync(file) } });
    const next = restored.h.getJobQueue();
    next.register(type, handler);
    next.now = () => deadline + 1000;
    next.recover();
    await next.runDueOnce();
    assert.equal(calls, 1, 'a known outcome cannot turn into a second effect on restart');
    assert.equal(next.findByDedupe(dedupeKey).state, 'done');
  }
  return { ...ctx, q, db, snapshot, inspect, verifyRecovery, calls: () => calls };
}

for (const journalOnly of [false, true]) {
  test('guarded settlement: double outage refuses exit until ' + (journalOnly ? 'the journal' : 'the jobs row') + ' recovers', async t => {
    const { h, q, db, requestRoute, snapshot, inspect, verifyRecovery, calls } = await failSettlementStores(t);
    let exits = 0;
    const poll = createSupervisorPoll({
      instance: h.supervisorInstance, dir: path.join(h.temp, 'state'), guarded: true, status: () => ({ console: true, volatileJobResult: q.hasVolatileSettlement }), log: () => {},
      prepareRestart: h.prepareGuardedRestart, shutdown: () => { exits++; }
    });
    poll();
    const first = await requestRoute('/api/restart', {}, null);
    assert.equal(first.status, 202);
    poll();
    assert.equal(exits, 0, 'the only copy of the outcome is still in memory');
    const status = (await requestRoute('/api/status', {}, null)).result;
    assert.equal(status.supervisor.volatileJobResult, true);
    assert.deepEqual(status.supervisor.restart, { id: first.result.id, state: 'refused', reason: 'settlement' });
    const report = (await requestRoute('/api/reliability', {}, null)).result;
    assert.equal(report.jobs.volatileSettlements, 1);
    assert.equal(report.jobs.pendingSettlements, 1);
    const before = inspect(snapshot('before'));
    assert.equal(before.unconfirmedRunningJobs, 1);
    assert.equal(before.pendingJobSettlements, 0);
    db.exec('DROP TRIGGER ' + (journalOnly ? 'fail_proof' : 'fail_finish'));
    poll();
    assert.equal(exits, 0, 'refused requests do not cause a delayed exit');
    const accepted = await requestRoute('/api/restart', {}, null);
    assert.equal(accepted.status, 202);
    assert.notEqual(accepted.result.id, first.result.id);
    poll();
    assert.equal(exits, 1);
    assert.equal(calls(), 1);
    assert.equal(q.stats().volatileSettlements, 0);
    const file = snapshot('after');
    const after = inspect(file);
    assert.equal(after.unconfirmedRunningJobs, 0);
    assert.equal(after.pendingJobSettlements, Number(journalOnly));
    await verifyRecovery(file);
  });
}

test('guarded settlement: normal exit saves the outcome without running the next task', async t => {
  const { h, q, db, calls, snapshot, verifyRecovery } = await failSettlementStores(t);
  const other = q.enqueue({ type: 'fixture.effect', dedupeKey: 'fixture:later', runAfter: Date.now() + 86400000 });
  assert.equal(h.saveExitState(), false);
  db.exec('DROP TRIGGER fail_finish');
  assert.equal(h.saveExitState(), true);
  assert.equal(q.findByDedupe('fixture:guarded').state, 'done');
  assert.equal(q.findByDedupe('fixture:later').id, other.id);
  assert.equal(q.findByDedupe('fixture:later').state, 'pending');
  assert.equal(calls(), 1);
  await verifyRecovery(snapshot('signal'));
});

// The harness throws on process.exit and never registers real process handlers.
function expectFixtureExit(h, fatal, expected) {
  assert.throws(() => h.finishBridgeExit(fatal), new RegExp('^Error: unexpected exit ' + expected + '$'));
}

for (const fault of ['ignored', 'deleted', 'changed']) {
  test('exit protection: a write ' + fault + ' by SQLite cannot borrow another inbox receipt', async t => {
    const { h, requestRoute } = await fixture(t, {}, { config: { allow: { groups: ['456', '457'] } } });
    h.setMode('chat');
    const db = h.getTestDatabase();
    const first = h.recordInbound('group', 457, { ...plainGroupMessage(86), group_id: 457 });
    const sql = fault === 'ignored' ? 'SELECT RAISE(IGNORE)'
      : fault === 'deleted' ? 'DELETE FROM events WHERE id=NEW.id'
      : "UPDATE events SET payload_json='{}' WHERE id=NEW.id";
    db.exec('CREATE TEMP TRIGGER lose_event ' + (fault === 'ignored' ? 'BEFORE' : 'AFTER') +
      " INSERT ON events WHEN NEW.message_id='87' BEGIN " + sql + '; END');
    const recorded = await submitOrderedGroup(h, 87);
    assert.equal(recorded?.waiting, true);
    assert.equal(h.getInbox().get(first.id).processedAt, null);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE message_id='87'").n, 0);
    await submitOrderedGroup(h, 88);
    assert.equal((await requestRoute('/api/reliability', {}, null)).result.inbox.buffered, 2);
    assert.equal(h.saveExitState(), false);
    db.exec('DROP TRIGGER lose_event');
    assert.equal(h.saveExitState(), true);
    assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.http.length, 0);
    assert.equal(h.getInbox().stats().unprocessed, 3);
    await h.replayInbox();
    await h.replayInbox();
    assert.deepEqual(submittedOrder(h), [86, 87, 88]);
    assert.equal(h.getInbox().stats().unprocessed, 0);
  });
}

for (const stop of ['recovered', 'failed', 'fatal', 'lost-lock']) {
  test('exit protection: buffered input on ' + stop + ' only writes under its own lock, without dispatch', async t => {
    const { h } = await fixture(t, {}, { config: { allow: { groups: ['456', '457'] } } });
    const db = h.getTestDatabase();
    const inbox = h.getInbox(), record = inbox.record.bind(inbox);
    inbox.record = () => { throw Error('fixture write denied'); };
    for (const [id, group] of [[91, 456], [92, 456], [93, 457]]) {
      assert.equal(h.recordInbound('group', group, { ...plainGroupMessage(id), group_id: group }).waiting, true);
    }
    let attempts = 0;
    inbox.record = args => {
      attempts++;
      if (stop === 'failed' && args.messageId === '91') throw Error('fixture write still denied');
      return record(args);
    };
    if (stop === 'lost-lock') fs.writeFileSync(path.join(h.temp, 'state', 'bridge.lock'), '0');
    expectFixtureExit(h, stop === 'fatal', stop === 'recovered' ? 0 : 3);
    assert.equal(attempts, stop === 'recovered' ? 3 : stop === 'failed' ? 2 : 0);
    const ids = db.all("SELECT message_id FROM events WHERE direction='in' ORDER BY id").map(r => r.message_id);
    assert.deepEqual(ids, stop === 'recovered' ? ['91', '92', '93'] : stop === 'failed' ? ['93'] : []);
    assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.http.length, 0);
  });
}

for (const stop of ['database', 'journal', 'failed', 'fatal', 'lost-lock']) {
  test('exit protection: outstanding usage on ' + stop + ' requires a durable copy before automatic restart', async t => {
    const { h } = await fixture(t);
    const db = h.getTestDatabase();
    const file = path.join(h.temp, 'state', 'token-usage.jsonl');
    if (fs.existsSync(file)) fs.renameSync(file, file + '.copy');
    fs.mkdirSync(file);
    db.exec('CREATE TEMP TRIGGER hold_exit_usage BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(IGNORE); END');
    h.recordSessionUsage('session-fixture', { type: 'assistant/message', seq: 3, time: Date.now(),
      data: { turn: 2, step: 0, usage: { inputTokens: 4 } } });
    if (stop !== 'failed') {
      if (stop !== 'journal') db.exec('DROP TRIGGER hold_exit_usage');
      if (stop !== 'database') fs.rmdirSync(file);
    }
    if (stop === 'lost-lock') fs.writeFileSync(path.join(h.temp, 'state', 'bridge.lock'), '0');
    expectFixtureExit(h, stop === 'fatal', ['database', 'journal'].includes(stop) ? 0 : 3);
    assert.equal(db.get('SELECT COUNT(*) n FROM usage_ledger').n, stop === 'database' ? 1 : 0);
    if (stop === 'journal') assert.match(fs.readFileSync(file, 'utf8'), /budget-pending/);
    if (stop === 'lost-lock' || stop === 'fatal') assert.equal(fs.existsSync(file), false);
    assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.http.length, 0);
  });
}

test('exit protection: a lock change during the final drain stops remaining writes', async t => {
  const { h } = await fixture(t);
  const inbox = h.getInbox(), original = inbox.record.bind(inbox);
  inbox.record = () => { throw Error('temporary failure'); };
  for (const id of [301, 302, 303]) h.recordInbound('group', 456, plainGroupMessage(id));
  let writes = 0;
  inbox.record = entry => {
    const result = original(entry);
    if (++writes === 1) fs.writeFileSync(path.join(h.temp, 'state', 'bridge.lock'), '0');
    return result;
  };
  expectFixtureExit(h, false, 3);
  assert.equal(writes, 1);
  assert.equal(inbox.stats().unprocessed, 1);
  assert.equal(h.calls.prompts.length, 0);
});

test('exit protection: a memory-only mode buffer cannot be written to SQLite on shutdown', async t => {
  const { h } = await fixture(t, {}, { config: { storage: { inboxEnabled: false } } });
  h.setModePending();
  assert.equal(h.recordInbound('group', 456, plainGroupMessage(328)).waiting, true);
  expectFixtureExit(h, false, 3);
  assert.equal(h.getTestDatabase().get("SELECT COUNT(*) n FROM events WHERE direction='in'").n, 0);
  assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.http.length, 0);
});

test('exit protection: a rolled-back hash-only write retains the original immutable event and deadline', async t => {
  const { h } = await fixture(t);
  const db = h.getTestDatabase(), inbox = h.getInbox();
  const incoming = plainGroupMessage(329);
  delete incoming.message_id;
  incoming.time = 9;
  const at = Date.now() - 1000;
  inbox.now = () => at;
  db.exec("CREATE TEMP TRIGGER change_hash AFTER INSERT ON events BEGIN UPDATE events SET key='other' WHERE id=NEW.id; END");
  assert.equal(h.recordInbound('group', 456, incoming).waiting, true);
  assert.equal(db.get("SELECT COUNT(*) n FROM events WHERE direction='in'").n, 0);
  db.exec('DROP TRIGGER change_hash');
  incoming.raw_message = 'mutated';
  inbox.now = () => at + 900;
  expectFixtureExit(h, false, 0);
  const rows = inbox.pending({ maxAgeMs: 5000 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].payload.raw_message, 'text329');
  assert.equal(rows[0].createdAt, at);
  assert.equal(h.calls.prompts.length, 0);
});

for (const fault of ['cleared', 'deleted']) {
  test('exit protection: a dispatch marker ' + fault + ' before submission cannot authorize the prompt', async t => {
    const { h } = await fixture(t);
    h.setMode('chat');
    const db = h.getTestDatabase();
    const sql = fault === 'deleted' ? 'DELETE FROM events WHERE id=NEW.id' : 'UPDATE events SET error=NULL WHERE id=NEW.id';
    db.exec("CREATE TEMP TRIGGER lose_marker AFTER UPDATE OF error ON events WHEN NEW.error='inbox:dispatching' BEGIN " + sql + '; END');
    await submitOrderedGroup(h, 354);
    assert.deepEqual(submittedOrder(h), []);
    assert.equal(h.getInbox().stats().unprocessed, 1);
    db.exec('DROP TRIGGER lose_marker');
    await h.replayInbox();
    await h.replayInbox();
    assert.deepEqual(submittedOrder(h), [354]);
    assert.equal(h.getInbox().stats().unprocessed, 0);
  });
}

test('exit protection: a lock change during a failed budget retry cannot overwrite a replacement journal', async t => {
  const { h } = await fixture(t);
  const db = h.getTestDatabase(), run = db.run.bind(db);
  const file = path.join(h.temp, 'state', 'token-usage.jsonl');
  if (fs.existsSync(file)) fs.renameSync(file, file + '.copy');
  fs.mkdirSync(file);
  let attempts = 0;
  db.run = (sql, ...args) => {
    if (!sql.includes('INSERT INTO usage_ledger')) return run(sql, ...args);
    if (++attempts === 2) fs.writeFileSync(path.join(h.temp, 'state', 'bridge.lock'), '0');
    return { changes: 0 };
  };
  h.recordSessionUsage('session-fixture', { type: 'assistant/message', seq: 3, time: Date.now(),
    data: { turn: 2, step: 0, usage: { inputTokens: 4 } } });
  fs.rmdirSync(file);
  fs.writeFileSync(file, 'replacement copy');
  assert.equal(h.prepareGuardedRestart(), false);
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement copy');
  assert.equal(h.calls.sent.length + h.calls.prompts.length + h.calls.http.length, 0);
});

test('exit protection: two fresh bridges reconcile recovered usage and input once across paired restores', async t => {
  function snapshot(h, open, pending) {
    const db = h.getTestDatabase();
    const backup = dailyBackup(db, path.join(h.temp, 'exit-backup'), {
      reserve: file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
    });
    const origin = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
    const state = fs.realpathSync.native(path.join(h.temp, 'state'));
    const report = inspectBackup(backup, origin, state, { restore: true });
    assert.equal(report.openInbound, open);
    assert.equal(report.restoreReview.usage.pendingBudget, pending);
    assert.equal(report.restoreReview.usage.missingCharges, pending);
    assert.equal(report.restoreReview.usage.reviewRequired, Boolean(pending));
    assert.equal(report.restoreReview.usage.storedSteps, 1 - pending);
    const files = { 'state/db/bridge.db': fs.readFileSync(backup) };
    for (const name of ['sessions.json', conversationFile, 'reminders.json', 'token-usage.jsonl']) {
      files['state/' + name] = fs.readFileSync(path.join(state, name));
    }
    return files;
  }
  const { h } = await fixture(t, {}, { files: { 'state/reminders.json': { reminders: [] } } });
  h.setMode('chat');
  const db = h.getTestDatabase();
  db.exec("CREATE TEMP TRIGGER hold_input BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE); END");
  db.exec("CREATE TEMP TRIGGER hold_usage BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(IGNORE); END");
  for (const id of [381, 382, 383]) assert.equal((await submitOrderedGroup(h, id)).waiting, true);
  const event = { type: 'assistant/message', seq: 12, time: Date.now(),
    data: { turn: 2, step: 0, usage: { inputTokens: 31, outputTokens: 10 } } };
  const journal = path.join(h.temp, 'state', 'token-usage.jsonl');
  if (fs.existsSync(journal)) fs.renameSync(journal, journal + '.copy');
  fs.mkdirSync(journal);
  h.recordSessionUsage('fixture-exit', event);
  fs.rmdirSync(journal);
  db.exec('DROP TRIGGER hold_input');
  expectFixtureExit(h, false, 0);
  assert.equal(h.calls.prompts.length + h.calls.sent.length + h.calls.http.length, 0);
  let files = snapshot(h, 3, 1);
  for (const iteration of [1, 2]) {
    const { h: restored } = await fixture(t, {}, { files });
    restored.setMode('chat');
    restored.recordSessionUsage('fixture-exit', event);
    await restored.replayInbox();
    await submitOrderedGroup(restored, 382);
    await restored.replayInbox();
    assert.deepEqual(submittedOrder(restored), iteration === 1 ? [381, 382, 383] : []);
    const row = restored.getTestDatabase().get('SELECT COUNT(*) AS n, SUM(tokens_in+tokens_out) AS tokens FROM usage_ledger');
    assert.deepEqual([row.n, row.tokens], [1, 41]);
    assert.equal(restored.getInbox().stats().uncertain, 0);
    expectFixtureExit(restored, false, 0);
    files = snapshot(restored, 0, 0);
  }
});

for (const scope of ['session', 'simulation', 'workspace']) {
  test('reset commit: ' + scope + ' cancels a buffered message across reconnect and a fresh bridge', async t => {
    const { h, key, requestRoute } = await fixture(t);
    const db = h.getTestDatabase();
    const inbox = h.getInbox();
    const old = { ...plainGroupMessage(461), message_seq: 744 };
    db.exec("CREATE TEMP TRIGGER lose_buffered BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE); END");
    assert.equal(h.recordInbound('group', 456, old).waiting, true);
    assert.equal(h.recordInbound('private', 123, { message_id: 462, user_id: 123, raw_message: 'private buffered' }).waiting, true);
    db.exec('DROP TRIGGER lose_buffered');
    h.api.sessions.list = async () => dshResult({ items: [] });
    const result = await requestRoute('/api/' + scope + '/reset', { key }, null);
    assert.equal(result.status, 200);
    const waiting = (await requestRoute('/api/reliability', {}, null)).result.inbox.buffered;
    assert.equal(waiting, scope === 'workspace' ? 0 : 1);
    const files = savedDeliveryFiles(h);
    const { h: restored } = await fixture(t, {}, { files });
    restored.setMode('chat');
    await submitOrderedGroup(restored, 461);
    const bySeq = { ...old, message_id: 0 };
    await restored.processInbound('group', 456, bySeq, restored.recordInbound('group', 456, bySeq));
    await restored.replayInbox();
    assert.deepEqual(submittedOrder(restored), []);
    const receipt = inbox.recent().find(item => item.messageId === '461');
    assert.equal(receipt?.error, 'inbox:cancelled');
    const rows = db.all("SELECT payload_json FROM events WHERE direction='in'");
    assert.equal(rows.length, scope === 'workspace' ? 2 : 1);
    assert.ok(!JSON.stringify(rows).includes('text461') && !JSON.stringify(rows).includes('private buffered'));
    await submitOrderedGroup(restored, 463);
    assert.deepEqual(submittedOrder(restored), [463]);
  });
}

test('reset commit: hash and sequence identities survive without retaining the buffered message body', async t => {
  const { h, key, requestRoute } = await fixture(t);
  const db = h.getTestDatabase();
  const seq = { ...plainGroupMessage(464), message_id: 0, message_seq: '90071992547409931' };
  const hash = { ...plainGroupMessage(465), message_id: 0, time: 7 };
  db.exec("CREATE TEMP TRIGGER hold_buffer BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE); END");
  for (const item of [seq, hash]) assert.equal(h.recordInbound('group', 456, item).waiting, true);
  db.exec('DROP TRIGGER hold_buffer');
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
  for (const item of [hash, seq, { ...seq, message_id: 464 }, { ...seq, message_id: 464, message_seq: null }]) {
    assert.equal(h.recordInbound('group', 456, item).processed, true);
  }
  const rows = db.all("SELECT payload_json,error FROM events WHERE direction='in'");
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.error === 'inbox:cancelled' && !row.payload_json.includes('text46')));
  assert.equal(h.recordInbound('group', 456, { ...seq, user_id: 24, message_id: 0 }).duplicate, false);
});

for (const [name, trigger] of [
  ['inbox', "BEFORE UPDATE OF processed_at ON events WHEN NEW.error='inbox:cancelled' BEGIN SELECT RAISE(IGNORE); END"],
  ['lost inbox receipt', "AFTER UPDATE OF processed_at ON events WHEN NEW.error='inbox:cancelled' BEGIN DELETE FROM events WHERE id=NEW.id; END"],
  ['outbox', "BEFORE UPDATE OF state ON outbox WHEN NEW.state='cancelled' BEGIN SELECT RAISE(IGNORE); END"],
  ['reopened outbox', "AFTER UPDATE OF state ON outbox WHEN NEW.state='cancelled' BEGIN UPDATE outbox SET state='pending' WHERE id=NEW.id; END"],
  ['mapping', "BEFORE DELETE ON session_map BEGIN SELECT RAISE(IGNORE); END"],
  ['reset journal', "BEFORE INSERT ON meta WHEN NEW.key='pending-chat-reset' BEGIN SELECT RAISE(IGNORE); END"],
  ['checkpoint', "BEFORE INSERT ON meta WHEN NEW.key='chat-reset-checkpoint' BEGIN SELECT RAISE(IGNORE); END"],
  ['altered checkpoint', "AFTER INSERT ON meta WHEN NEW.key='chat-reset-checkpoint' BEGIN UPDATE meta SET value='{}' WHERE key=NEW.key; END"]
]) {
  test('reset commit: unconfirmed ' + name + ' rolls back both queues before retirement', async t => {
    const { h, key, st, requestRoute, batch } = await stageDelayedReply(t);
    const previous = await h.ensureSession(key);
    const db = h.getTestDatabase(), inbox = h.getInbox(), box = h.getOutbox();
    const event = h.recordInbound('group', 456, plainGroupMessage(466));
    const revision = h.state.resetRevision;
    db.exec('CREATE TEMP TRIGGER refuse_commit ' + trigger);
    const response = await requestRoute('/api/session/reset', { key }, null);
    assert.equal(response.status, 503);
    assert.equal(response.result.ok, false);
    assert.equal(h.state.sessions[key], previous);
    assert.equal(h.state.resetRevision, revision);
    assert.equal(h.getSimulationState(key), st);
    assert.equal(db.get('SELECT session_id FROM session_map WHERE key=?', key).session_id, previous);
    assert.equal(inbox.isProcessed(event.id), false);
    assert.equal(box.findByDedupe(batch + '#0').state, 'pending');
    assert.equal(db.get("SELECT COUNT(*) n FROM meta WHERE key IN ('pending-chat-reset','chat-reset-checkpoint')").n, 0);
    assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
    db.exec('DROP TRIGGER refuse_commit');
    assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
    assert.equal(inbox.get(event.id).error, 'inbox:cancelled');
    assert.equal(box.findByDedupe(batch + '#0').state, 'cancelled');
  });
}

test('reset commit: a denied cancellation write leaves the immutable buffer retryable', async t => {
  const { h, key, requestRoute, batch } = await stageDelayedReply(t);
  const db = h.getTestDatabase();
  db.exec("CREATE TEMP TRIGGER deny_buffer BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE); END");
  const event = plainGroupMessage(467);
  assert.equal(h.recordInbound('group', 456, event).waiting, true);
  event.raw_message = 'changed';
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 503);
  assert.equal((await requestRoute('/api/reliability', {}, null)).result.inbox.buffered, 1);
  assert.equal(h.getOutbox().findByDedupe(batch + '#0').state, 'pending');
  db.exec('DROP TRIGGER deny_buffer');
  assert.equal(h.saveExitState(), true);
  assert.equal(h.getInbox().pending()[0].payload.raw_message, 'text467');
});

for (const storage of [true, false]) {
  for (const file of ['sessions.json', conversationFile]) {
    test('reset commit: retain evidence if ' + file + ' was not replaced with SQLite ' + storage, async t => {
      const { files, key, other, retained, h: before } = await interruptedChatReset(t, 'omit:' + file, 'session', storage);
      if (storage) assert.ok(before.getTestDatabase().get("SELECT 1 FROM meta WHERE key='pending-chat-reset'"));
      else assert.ok(files['state/session-reset.json']);
      const { h, st } = await fixture(t, {}, { files, config: { storage: { enabled: storage } } });
      assert.equal(h.state.sessions[key], undefined);
      assert.equal(h.state.sessions[other], retained);
      assert.equal(st.unread.length, 0);
      assert.equal(h.getSimulationState(other).unread.length, 1);
      assert.equal(h.calls.cancelled.length + h.calls.archived.length + h.calls.sent.length, 0);
      if (storage) assert.equal(h.getTestDatabase().get("SELECT 1 FROM meta WHERE key='pending-chat-reset'"), undefined);
      else assert.equal(fs.existsSync(path.join(h.temp, 'state', 'session-reset.json')), false);
    });
  }
}

test('reset commit: cannot retire a session without a confirmed JSON-only journal', async t => {
  const { h, key, st, requestRoute } = await fixture(t, {
    coreAtomicWriteJson(file, data, ...args) {
      if (path.basename(file) === 'session-reset.json') return;
      return atomicWriteJson(file, data, ...args);
    }
  }, { config: { storage: { enabled: false } } });
  const previous = await h.ensureSession(key);
  const result = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(result.status, 503);
  assert.equal(h.state.sessions[key], previous);
  assert.equal(h.getSimulationState(key), st);
  assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
});

test('reset commit: a refused privacy checkpoint must preserve the protected session and its queue', async t => {
  const m = await muxFixture(t, false);
  const { h, key, requestRoute } = m;
  await sendSilentNotice(m);
  const previous = h.state.sessions[key];
  const event = h.recordInbound('group', 456, plainGroupMessage(468));
  const db = h.getTestDatabase();
  assert.ok(db.get("SELECT 1 FROM meta WHERE key='private-turns-v1'"));
  db.exec("CREATE TEMP TRIGGER hold_guard BEFORE DELETE ON meta WHEN OLD.key='private-turns-v1' BEGIN SELECT RAISE(IGNORE); END");
  const response = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(response.status, 503);
  assert.equal(h.state.sessions[key], previous);
  assert.ok(h.state.privateTurns[key]);
  assert.equal(h.getInbox().isProcessed(event.id), false);
  assert.equal(h.calls.cancelled.length + h.calls.archived.length, 0);
});

test('reset commit: memory-only mode never creates a persistent cancellation receipt', async t => {
  const { h, key, requestRoute } = await fixture(t, {}, { config: { storage: { inboxEnabled: false } } });
  h.setModePending();
  assert.equal(h.recordInbound('group', 456, plainGroupMessage(469)).waiting, true);
  assert.equal((await requestRoute('/api/session/reset', { key }, null)).status, 200);
  assert.equal(h.getTestDatabase().get("SELECT COUNT(*) n FROM events WHERE direction='in'").n, 0);
  assert.equal((await requestRoute('/api/reliability', {}, null)).result.inbox.buffered, 0);
});

test('reset commit: guarded restart must finish a retained reset before releasing the instance', async t => {
  const { h, key, requestRoute } = await stageDelayedReply(t);
  const db = h.getTestDatabase();
  db.exec("CREATE TEMP TRIGGER restore_marker AFTER DELETE ON meta WHEN OLD.key='pending-chat-reset' " +
    "BEGIN INSERT INTO meta(key,value) VALUES(OLD.key,OLD.value); END");
  const result = await requestRoute('/api/session/reset', { key }, null);
  assert.equal(result.status, 503);
  assert.equal(result.result.saved, false);
  const marker = () => db.get("SELECT value FROM meta WHERE key='pending-chat-reset'")?.value;
  const original = marker();
  assert.ok(original);
  assert.equal(h.prepareGuardedRestart(), false);
  assert.equal(marker(), original);
  db.exec('DROP TRIGGER restore_marker');
  assert.equal(h.prepareGuardedRestart(), true);
  assert.equal(marker(), undefined);
  const restored = await fixture(t, {}, { files: savedDeliveryFiles(h) });
  assert.equal(restored.st.unread.length, 0);
  assert.equal(restored.h.getOutbox().stats().pending, 0);
});

test('owner delegation: recorded private QQ event reaches the scheduler exactly once without a model prompt', async t => {
  const { h } = await fixture(t, {}, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  h.setSnowlumaConnected(true);
  const event = {
    user_id: 123, self_id: 999, message_id: 'fixture-delegation-1', time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '委托 15分钟后 查看项目' } }],
  };
  for (let i = 0; i < 2; i++) {
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
  }
  const jobs = h.getJobQueue().listByDedupePrefix('commitment:');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].type, 'commitment.check');
  assert.equal(jobs[0].payload.commitment.target_session, 'private:123');
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.sent.length, 1);
  assert.match(h.calls.sent[0].text, /已记下/);
  assert.equal(h.supervisorStatus().delegations.active, 1);
});

test('slots bridge: owner QQ and authorized task view agree across reminders, partial ICS and revocation', async t => {
  const now = +new Date(2026, 10, 2, 8, 30);
  t.mock.timers.enable({ apis: ['Date'], now });
  let fetches = 0;
  const icsDate = t => new Date(t).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  let calendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:fixture-one',
    'DTSTART:' + icsDate(now + 1800000), 'DTEND:' + icsDate(now + 5400000), 'SUMMARY:PRIVATE TITLE',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const life = {
    enabled: true, adapters: { 'calendar-ics': { enabled: true, url: 'https://cal.example.com/sample.ics' } },
    quietHours: { enabled: false },
  };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  let instance, started;
  const { h } = await fixture(t, {
    Date,
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, clock: { now: () => now }, resolve: async () => ['93.184.216.34'],
        fetchImpl: async () => { fetches++; return new Response(calendar, { headers: { 'content-type': 'text/calendar' } }); },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.ok(instance?.started);
  const adapter = instance.adapters.find(a => a.id === 'calendar-ics');
  assert.equal(adapter.enabled, true);
  await instance.syncAdapter('calendar-ics');
  assert.ok(instance.pipeline.calendarBusy(adapter.config.url)?.coverage);
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-routes-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const pid = 4321;
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(pid));
  h.setSnowlumaConnected(true);
  const poll = createSupervisorPoll({ dir, guarded: false, pid, instance: randomUUID(),
    status: () => h.taskSupervisorStatus(dir, () => true),
    log: () => assert.fail('Unexpected polling error in isolated state'),
  });
  let call;
  applyTaskHost({ connection: { rpc: { handle: (_, fn) => { call = fn; } } } }, { bridgeRoot });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const invoke = async request => {
    poll();
    const response = call('tasks', { view: 'b'.repeat(32), request }, new AbortController().signal, peer);
    poll();
    return response;
  };
  let seq = 0;
  const send = async text => {
    const event = {
      user_id: 123, self_id: 999, message_id: 'ws-owner-' + (++seq), time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }],
    };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  };
  const request = { op: 'slots', day: 'today', minutes: 30 };
  assert.equal((await invoke(request)).error.code, 'need-connect');
  assert.match(await send('委托 今天 10:15 整理材料'), /已记下/);
  const link = await invoke({ op: 'connect' });
  assert.equal(link.value?.state, 'pending');
  assert.match(await send('授权任务台 ' + link.value.code), /已授权/);
  const list = await invoke({ op: 'list', page: 0 });
  assert.equal(list.value?.total, 1);
  const jobs = () => h.getJobQueue().listByDedupePrefix('commitment:');
  const before = fetches;
  const reply = await send('帮我找今天 30 分钟空档');
  assert.match(reply, /10:30–11:00/);
  const { slots } = (await invoke(request)).value;
  assert.equal(slots.state, 'ready');
  assert.equal(slots.rows.length, 3);
  assert.equal(slots.rows[0].start, '10:30');
  for (const item of slots.rows) assert.ok(reply.includes(item.start + '–' + item.end));
  assert.doesNotMatch(reply + JSON.stringify(slots), /私人|PRIVATE|整理材料|example\.com|fixture-one|revision|private:123/);
  assert.equal(fetches, before);
  const tomorrow = { op: 'tomorrow' };
  const plan = (await invoke(tomorrow)).value.tomorrow;
  assert.equal(plan.state, 'ready');
  assert.equal(plan.total, 0);
  const tomorrowReply = await send('明日安排');
  assert.ok(tomorrowReply.includes(plan.date));
  assert.doesNotMatch(tomorrowReply + JSON.stringify(plan), /PRIVATE|整理材料|example\.com|fixture-one|revision|private:123/);
  assert.equal(fetches, before);
  assert.equal(jobs().length, 1);
  const config = h.cfg.simulation.lifeButler;
  const activeAdapter = h.cfg.simulation.life.adapters['calendar-ics'];
  const previous = activeAdapter.timezone;
  activeAdapter.timezone = previous === 'UTC' ? 'Asia/Shanghai' : 'UTC';
  assert.equal((await invoke(request)).value.slots.state, 'unavailable');
  activeAdapter.timezone = previous;
  assert.match(await send('今天有一小时空闲时间吗？'), /无法核对/);
  await instance.pipeline.syncAdapter(adapter, { reason: 'test' });
  assert.equal((await invoke(request)).value.slots.state, 'ready');
  config.enabled = false;
  assert.equal((await invoke(tomorrow)).value.tomorrow.state, 'no_calendar');
  assert.equal((await invoke(request)).value.slots.state, 'unavailable');
  config.enabled = true;
  assert.equal((await invoke(request)).value.slots.state, 'unavailable', 'reactivating a source needs a new sync');
  calendar = calendar.replace('END:VEVENT', 'RRULE:FREQ=MONTHLY\r\nEND:VEVENT');
  await instance.pipeline.syncAdapter(adapter, { reason: 'test' });
  assert.equal((await invoke(request)).value.slots.state, 'unavailable');
  config.enabled = false;
  assert.match(await send('帮我找明天 30 分钟空档'), /无法核对/);
  await send('撤销任务台');
  assert.equal((await invoke(tomorrow)).value.state, 'denied');
  assert.equal((await invoke(request)).error.code, 'need-connect');
  assert.equal(jobs().length, 1);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner agenda: fixture ICS sync and real QQ command handling agree on overlaps and revocation', async t => {
  const now = Date.now();
  const icsDate = t => new Date(t).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const calendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:fixture-one',
    'DTSTART:' + icsDate(now), 'DTEND:' + icsDate(now + 3600000), 'SUMMARY:PRIVATE TITLE',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const life = {
    enabled: true, adapters: { 'calendar-ics': { enabled: true, url: 'https://cal.example.com/sample.ics' } },
    quietHours: { enabled: false },
  };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  let instance, started;
  const { h } = await fixture(t, {
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, clock: { now: () => now }, resolve: async () => ['93.184.216.34'],
        fetchImpl: async () => new Response(calendar, { headers: { 'content-type': 'text/calendar' } }),
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.ok(instance?.started);
  const adapter = instance.adapters.find(a => a.id === 'calendar-ics');
  assert.equal(adapter.enabled, true);
  await instance.pipeline.syncAdapter(adapter, { reason: 'test' });
  h.setSnowlumaConnected(true);
  let seq = 0;
  const send = async text => {
    const event = {
      user_id: 123, self_id: 999, message_id: 'agenda-' + (++seq), time: Math.floor(now / 1000),
      message: [{ type: 'text', data: { text } }],
    };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  };
  assert.match(await send('委托 15分钟后 整理材料'), /已记下/);
  const day = new Date(now + 900000).getDate() === new Date(now).getDate() ? '今天' : '明天';
  const result = await send(day + '日程');
  assert.match(result, /提醒时间重叠 1 项/);
  assert.doesNotMatch(result, /PRIVATE|example\.com|整理材料/);
  h.cfg.simulation.lifeButler.enabled = false;
  assert.match(await send(day + '日程'), /没有可核对/);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner reading: fixture arXiv sync, delivered list, local bibliography and single scheduled reminder', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const xml = '<feed>' + [1, 2].map(i => '<entry><title>Paper ' + i + '</title><id>https://arxiv.org/abs/2610.1111' +
    i + 'v1</id><published>' + new Date(now - 1000 * i).toISOString() + '</published></entry>').join('') + '</feed>';
  const life = { enabled: true, modules: { paper: { enabled: true, source: 'arxiv', topics: ['cs.AI'] } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  let instance, started, failed = false;
  const { h } = await fixture(t, {
    Date,
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, clock: { now: () => now }, resolve: async () => ['93.184.216.34'],
        summarizer: null,
        fetchImpl: async () => {
          if (failed) throw new Error('feed offline');
          return new Response(xml, { headers: { 'content-type': 'application/atom+xml' } });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.ok(instance?.started);
  const adapter = instance.adapters.find(a => a.id === 'paper');
  assert.equal(adapter.enabled, true);
  const sync = preview => instance.pipeline.syncAdapter(adapter, { reason: 'test', preview });
  await sync(true);
  assert.equal(instance.pipeline.paperSelection(), null);
  await sync(false);
  assert.equal(instance.pipeline.paperSelection().items.length, 2);
  h.setSnowlumaConnected(true);
  let seq = 0;
  const send = async text => {
    const event = {
      user_id: 123, self_id: 999, message_id: 'reading-' + (++seq), time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }],
    };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  };
  assert.match(await send('今日论文'), /2\. Paper 2/);
  t.mock.timers.tick(2100);
  assert.match(await send('第二篇放进文献库，明天 18:00 提醒我复现'), /已安排提醒/);
  assert.match(await send('我的文献库'), /arxiv\.org\/abs\/2610\.11112/);
  assert.equal(h.getJobQueue().listByDedupePrefix('commitment:').length, 1);
  const paperConfig = h.cfg.simulation.lifeButler.modules.paper;
  paperConfig.enabled = false;
  assert.match(await send('今日论文'), /等待本次启动后的有效同步/);
  paperConfig.enabled = true;
  assert.equal(instance.pipeline.paperSelection(), null);
  failed = true;
  await assert.rejects(sync(false));
  assert.equal(instance.pipeline.paperSelection(), null);
  assert.match(await send('今日论文'), /等待本次启动后的有效同步/);
  assert.equal(h.calls.prompts.length, 0);
});

test('DSH model catalog: current endpoint, legacy fallbacks and no retry across denied requests', async t => {
  const { h, requestRoute } = await fixture(t);
  h.cfg.dsh.provider = 'fixture-catalog';
  h.cfg.dsh.model = 'fixture-model';
  const value = { groups: [{ id: 'fixture-catalog', models: [{ id: 'fixture-model',
    reasoning: { efforts: [{ id: 'high', name: 'fixture-high' }, { id: 'other', name: 'unsupported' }],
      defaultEffort: 'high' } }] }] };
  const read = async () => (await requestRoute('/api/dsh/model', {}, null, null, true, 'GET')).result;
  const methods = ['models.catalog', 'session.modelCatalog', 'session.models'];
  for (const current of methods) {
    const calls = [];
    h.api.callUnary = async (method, args) => {
      calls.push(method);
      assert.equal(Object.keys(args).length, 0);
      if (method === current) return { result: { ok: true, value } };
      if (method === 'models.catalog') return { result: { ok: false, error: { code: 'method-not-found' } } };
      throw new Error('transport failure for /api/session/modelCatalog: HTTP 404');
    };
    const row = await read();
    assert.deepEqual(calls, methods.slice(0, methods.indexOf(current) + 1));
    assert.equal(row.catalogSource, 'dsh');
    assert.deepEqual(row.options, ['high']);
    assert.equal(row.providerDefault, 'high');
    assert.equal(row.labels.high.name, 'fixture-high');
    assert.equal(row.labels.other, undefined);
  }
  for (const reason of ['forbidden', 'timeout', '401', 'HTTP 503']) {
    const calls = [];
    h.api.callUnary = async method => {
      calls.push(method);
      if (reason === 'forbidden') return { result: { ok: false, error: { code: reason } } };
      throw new Error(reason);
    };
    assert.equal((await read()).catalogSource, 'fallback');
    assert.deepEqual(calls, ['models.catalog']);
  }
});

test('owner workspace: bridge intake and supervisor serve the same task over a disposable encrypted mailbox', async t => {
  const { h } = await fixture(t, {}, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-routes-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const pid = 4321;
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(pid));
  h.setSnowlumaConnected(true);
  const poll = createSupervisorPoll({ dir, guarded: false, pid, instance: randomUUID(),
    status: () => h.taskSupervisorStatus(dir, () => true),
    log: () => assert.fail('Unexpected polling error in isolated state'),
  });
  let call;
  applyTaskHost({ connection: { rpc: { handle: (_, fn) => { call = fn; } } } }, { bridgeRoot });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const invoke = async request => {
    poll();
    const response = call('tasks', { view: 'b'.repeat(32), request }, new AbortController().signal, peer);
    poll();
    return response;
  };
  let seq = 0;
  const send = async text => {
    const event = {
      user_id: 123, self_id: 999, message_id: 'ws-owner-' + (++seq), time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }],
    };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  };
  assert.match(await send('委托 25分钟后 阅读论文'), /已记下/);
  const link = await invoke({ op: 'connect' });
  assert.equal(link.value?.state, 'pending');
  assert.match(await send('授权任务台 ' + link.value.code), /已授权/);
  const list = await invoke({ op: 'list', page: 0 });
  assert.equal(list.value?.total, 1);
  const [task] = list.value.items;
  assert.equal(task.goal, '阅读论文');
  const cancelled = await invoke({ op: 'cancel', page: 0, id: task.id, revision: task.revision });
  assert.equal(cancelled.value?.result, 'saved');
  assert.match(await send('查询委托 ' + task.id), /已取消/);
  const heartbeat = fs.readFileSync(path.join(dir, 'runtime-health.json'), 'utf8');
  assert.doesNotMatch(heartbeat, /阅读论文|owner:|private:/);
  assert.equal(JSON.parse(heartbeat).delegations.active, 0);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner workspace: feature inventory, QQ approval, durable switch, schedule and revocation without task access', async t => {
  const life = { enabled: true, modules: { paper: { enabled: false, topics: ['fixture.omit'] },
    github: { enabled: false, repos: ['fixture/omit'] } } };
  const social = { commitments: { enabled: false }, reminders: { enabled: false }, nightQuiet: { enabled: false } };
  const { h } = await fixture(t, {}, { config: { simulation: { ...social, lifeButler: life } } });
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-routes-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const pid = 4321;
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(pid));
  h.setSnowlumaConnected(true);
  const poll = createSupervisorPoll({ dir, guarded: false, pid, instance: randomUUID(),
    status: () => h.taskSupervisorStatus(dir, () => true),
    log: () => assert.fail('Unexpected polling error in isolated state'),
  });
  let call;
  applyTaskHost({ connection: { rpc: { handle: (_, fn) => { call = fn; } } } }, { bridgeRoot });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const invoke = async request => {
    poll();
    const response = call('tasks', { view: 'b'.repeat(32), request }, new AbortController().signal, peer);
    poll();
    return response;
  };
  let seq = 0;
  const send = async text => {
    const event = {
      user_id: 123, self_id: 999, message_id: 'ws-owner-' + (++seq), time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }],
    };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  };
  const config = path.join(h.temp, 'config.json');
  const disk = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  const before = disk();
  const enabled = cfg => cfg.simulation.lifeButler.modules.paper.enabled;
  const read = async () => (await invoke({ op: 'appRead' })).value.apps;
  assert.equal((await invoke({ op: 'connect' })).error.code, 'unavailable');
  assert.equal((await invoke({ op: 'appRead' })).error.code, 'need-connect');
  const link = await invoke({ op: 'appConnect' });
  assert.equal(link.value?.state, 'pending');
  assert.match(await send('授权应用台 ' + link.value.code), /查看功能开关/);
  const apps = await read();
  assert.equal(apps.master, true);
  assert.equal(apps.rows.length, 5);
  assert.ok(apps.boards.length > 1);
  assert.doesNotMatch(JSON.stringify(apps), /fixture|ownerQQ|private:|group:|token|adapter|url/i);
  assert.equal(apps.rows.find(r => r.id === 'paper').enabled, false);
  const change = (revision, enabled) => invoke({ op: 'appPrepare', revision, id: 'paper', enabled });
  const order = (await change(apps.revision, true)).value.apps.review;
  assert.match(order.command, /^确认开关 开启 论文推送 [a-f0-9]{12}$/);
  const save = ticket => invoke({ op: 'appApply', ticket });
  assert.equal((await save(order.ticket)).value.result, 'waiting');
  assert.match(await send(order.command.replace('开启', '关闭')), /没有匹配/);
  assert.equal((await read()).review.approved, false);
  assert.match(await send(order.command), /已同意开启/);
  assert.deepEqual(disk(), before, 'approval is not a write');
  const committed = await save(order.ticket);
  assert.equal(committed.value.result, 'saved');
  assert.equal(enabled(h.cfg), true);
  const expected = structuredClone(before);
  expected.simulation.lifeButler.modules.paper.enabled = true;
  assert.deepEqual(disk(), expected);
  assert.ok(fs.readdirSync(h.temp).some(f => f.includes('workspace') && f !== 'config.json'));
  assert.equal((await save(order.ticket)).value.result, 'changed');
  const running = await read();
  const paper = running.rows.find(r => r.id === 'paper');
  assert.equal(paper.status, 'loaded');
  assert.equal(paper.lastSuccess, null);
  assert.ok(paper.next > 0);
  const db = h.getTestDatabase();
  const changes = () => Number(db.get('SELECT total_changes() AS count').count);
  const start = changes();
  await read();
  assert.equal(changes(), start, 'read-only inventory must not initialize health or touch queues');
  db.run("UPDATE life_sync_state SET state='disabled',last_error='sensitive',cursor='sensitive' WHERE adapter='paper'");
  const expired = await read();
  assert.equal(expired.rows.find(r => r.id === 'paper').status, 'auth');
  assert.doesNotMatch(JSON.stringify(expired), /sensitive/);
  db.run("UPDATE life_sync_state SET state='ok' WHERE adapter='paper'");
  db.run("UPDATE jobs SET state='cancelled' WHERE type='life.push' AND state='pending'");
  const unscheduled = (await read()).rows.find(r => r.id === 'paper');
  assert.equal(unscheduled.status, 'unqueued');
  assert.equal(unscheduled.next, null);
  const off = (await change(running.revision, false)).value.apps.review;
  assert.match(await send(off.command), /已同意关闭/);
  assert.equal((await save(off.ticket)).value.result, 'saved');
  assert.deepEqual(disk(), before);
  assert.equal((await read()).rows.find(r => r.id === 'paper').status, 'off');
  const again = (await change((await read()).revision, true)).value.apps.review;
  assert.match(await send(again.command), /已同意开启/);
  assert.match(await send('撤销应用台'), /已撤销/);
  assert.equal((await save(again.ticket)).value.state, 'denied');
  assert.deepEqual(disk(), before);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'runtime-health.json'), 'utf8'), /fixture|论文推送|确认开关|授权应用台/);
  assert.equal(h.calls.prompts.length, 0);
});

async function approvalFixture(t, { bound = true, dispatchRoute = false, receipt = 'ok', onDispatch, dropConfig = false, proposalHooks = {} } = {}) {
  // The transport never opens a socket. Only the round-trip test issues
  // a real config change, against its own isolated bridge and temporary file.
  let router;
  let blocked = false, sends = 0, admissions = 0, ignored = false, h;
  const route = '/api/simulation/owner-config';
  const owner = 'private:123';
  const body = { key: owner, action: 'set', configKey: 'qzone.minGapMinutes', value: 125, confirm: true };
  const http = {
    createServer(handle) {
      router = handle;
      return { listen(_port, _host, ready) { if (bound) ready(); }, on() {}, address: () => ({ port: 8181 }) };
    },
    request(options, reply) {
      sends++;
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.end = data => {
        void (async () => {
          if (dispatchRoute) {
            onDispatch?.(h);
            const request = Object.assign(Readable.from([data]), { method: 'POST', url: options.path, headers: options.headers });
            let status;
            await router(request, {
              writeHead(code) { status = code; },
              end(payload) {
                const response = new EventEmitter();
                response.statusCode = status;
                reply(response);
                response.emit('data', Buffer.from(payload));
                response.emit('end');
              },
            });
            return;
          }
          const value = JSON.parse(data.toString('utf8'));
          const call = () => h.ownerHighRiskGuard(options.path, value, { headers: options.headers });
          if (receipt === 'unadmitted') {
            const response = new EventEmitter();
            response.statusCode = 200;
            reply(response);
            response.emit('data', Buffer.from('{"ok":true}'));
            response.emit('end');
            return;
          }
          const result = await call();
          if (result.ok) admissions++;
          if ((await call()).ok) admissions++;
          const response = new EventEmitter();
          response.statusCode = result.ok ? 200 : (result.status || 403);
          reply(response);
          if (receipt === 'aborted') {
            response.emit('aborted');
            response.emit('error', new Error('simulated abort'));
            return;
          }
          if (receipt === 'timeout') { req.emit('error', new Error('simulated timeout')); return; }
          const payload = receipt === 'empty' ? '{}' : receipt === 'malformed' ? '{' :
            JSON.stringify({ ok: result.ok && receipt !== 'negative' });
          response.emit('data', Buffer.from(payload));
          response.emit('end');
        })().catch(error => req.emit('error', error));
      };
      return req;
    },
  };
  const result = await fixture(t, {
    http,
    ...proposalHooks,
    coreAtomicWriteJson(file, value, options) {
      if (dropConfig && path.basename(file) === 'config.json') return;
      if (path.basename(file) === 'pending-actions.json') {
        if (blocked) throw new Error('simulated storage failure');
        if (ignored) return;
      }
      return atomicWriteJson(file, value, options);
    },
  }, { config: { simulation: { controlTiers: { enabled: true, requireConfirmForHighRisk: true } } } });
  h = result.h;
  h.setSnowlumaConnected(true);
  const filename = path.join(h.temp, 'state', 'pending-actions.json');
  return {
    h, route, owner, body, filename,
    disk() { return JSON.parse(fs.readFileSync(filename, 'utf8')); },
    propose: () => h.ownerHighRiskGuard(route, body, { headers: {} }),
    block() { blocked = true; }, ignore() { ignored = true; },
    get sends() { return sends; }, get admissions() { return admissions; },
  };
}

test('owner approval: failing to store a proposal never publishes a confirmation or leaves a usable record', async t => {
  const f = await approvalFixture(t);
  f.block();
  const result = await f.propose();
  assert.equal(result.status, 503);
  assert.equal(f.h.pendingActionsNow().length, 0);
  assert.equal(f.h.calls.sent.length, 0);
  assert.equal(f.sends, 0);
});

test('owner approval: the durable claim precedes any replay even if the writer fails silently', async t => {
  for (const fail of ['block', 'ignore']) {
    const f = await approvalFixture(t);
    const response = await f.propose();
    assert.equal(response.payload?.needsConfirm, true);
    const [row] = f.disk();
    assert.equal(row.status, 'pending');
    f[fail]();
    const result = await f.h.confirmPendingActionByCode(row.code, f.owner);
    assert.equal(f.admissions, 0);
    assert.equal(f.sends, 0);
    assert.equal(result.ok, false);
    assert.equal(f.disk()[0].status, 'pending');
  }
});

test('owner approval: unavailable local transport never consumes a confirmation', async t => {
  const f = await approvalFixture(t, { bound: false });
  await f.propose();
  const [row] = f.disk();
  const result = await f.h.confirmPendingActionByCode(row.code, f.owner);
  assert.equal(result.ok, false);
  assert.equal(f.disk()[0].status, 'pending');
  assert.equal(f.h.pendingActionsNow()[0].status, 'pending');
  assert.equal(f.sends, 0);
});

test('owner approval: only the original private owner can consume a decision once', async t => {
  const f = await approvalFixture(t);
  await f.propose();
  const [row] = f.disk();
  assert.equal((await f.h.confirmPendingActionByCode(row.code, 'group:456')).ok, false);
  assert.equal(f.sends, 0);
  const results = await Promise.all([0, 1].map(() => f.h.confirmPendingActionByCode(row.code, f.owner)));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(f.sends, 1);
  assert.equal(f.admissions, 1);
  assert.equal(f.disk().find(r => r.id === row.id)?.status, 'used');
});

test('owner approval: raw private text → original config handler → one write, no dispatch for group or quoted text', async t => {
  const f = await approvalFixture(t, { dispatchRoute: true });
  const before = fs.readFileSync(path.join(f.h.temp, 'config.json'), 'utf8');
  const response = await f.propose();
  const code = response.payload.code;
  let seq = 0;
  const send = async (kind, quoted) => {
    const text = '/确认 ' + code;
    const message = [{ type: 'text', data: { text } }];
    if (quoted) message.unshift({ type: 'reply', data: { id: 'test-reply' } });
    const event = { user_id: 123, self_id: 999, group_id: kind === 'group' ? 456 : undefined,
      message, raw_message: text, message_id: ++seq, time: Math.floor(Date.now() / 1000) };
    const id = kind === 'group' ? 456 : 123;
    await f.h.processInbound(kind, id, event, f.h.recordInbound(kind, id, event));
  };
  await send('group', false);
  await send('private', true);
  assert.equal(f.sends, 0);
  assert.equal(fs.readFileSync(path.join(f.h.temp, 'config.json'), 'utf8'), before);
  assert.equal(f.disk()[0].status, 'pending');
  await send('private', false);
  assert.equal(f.sends, 1);
  assert.match(f.h.calls.sent.at(-1).text, /已执行/);
  assert.equal(f.h.cfg.simulation.innerLife.qzone.minGapMs, 125 * 60000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.h.temp, 'config.json'), 'utf8')).simulation.innerLife.qzone.minGapMs, 125 * 60000);
  assert.equal(f.disk()[0].status, 'used');
  assert.equal(f.disk()[0].body, undefined);
  await send('private', false);
  assert.equal(f.sends, 1);
  assert.equal(f.h.calls.prompts.length, 0);
});

test('owner approval: changed storage, switched owner and ambiguous codes cannot execute an old decision', async t => {
  const changed = await approvalFixture(t);
  await changed.propose();
  const [rec] = changed.disk();
  const external = { ...rec, body: { ...rec.body, value: 20 } };
  fs.writeFileSync(changed.filename, JSON.stringify([external]));
  assert.equal((await changed.h.confirmPendingActionByCode(rec.code, changed.owner)).ok, false);
  assert.deepEqual(changed.disk(), [external]);
  assert.equal(changed.sends, 0);
  const switched = await approvalFixture(t);
  await switched.propose();
  const [prev] = switched.disk();
  switched.h.cfg.ownerQQ = '456';
  assert.equal((await switched.h.confirmPendingActionByCode(prev.code, 'private:456')).ok, false);
  assert.equal(switched.sends, 0);
  const duplicate = await approvalFixture(t);
  await duplicate.propose();
  const [item] = duplicate.disk();
  duplicate.h.pendingActionsNow().push({ ...item, id: '0'.repeat(18) });
  assert.equal((await duplicate.h.confirmPendingActionByCode(item.code, duplicate.owner)).ok, false);
  assert.equal(duplicate.sends, 0);
});

test('owner approval: after restart, a spent or interrupted approval cannot be reused', async t => {
  const f = await approvalFixture(t);
  await f.propose();
  const [rec] = f.disk();
  assert.equal((await f.h.confirmPendingActionByCode(rec.code, f.owner)).ok, true);
  const restored = await approvalFixture(t);
  fs.writeFileSync(restored.filename, JSON.stringify(f.disk()));
  assert.equal((await restored.h.confirmPendingActionByCode(rec.code, restored.owner)).ok, false);
  assert.equal(restored.sends, 0);
  const interrupted = await approvalFixture(t);
  fs.writeFileSync(interrupted.filename, JSON.stringify([{ ...rec, status: 'approved' }]));
  const guard = (body, headers) => interrupted.h.ownerHighRiskGuard(interrupted.route, body, { headers });
  assert.equal((await guard(interrupted.body, { 'x-owner-confirm-id': rec.id })).ok, false);
  assert.equal((await guard({ ...interrupted.body, confirmCode: rec.code }, {})).ok, false);
  assert.equal((await interrupted.h.confirmPendingActionByCode(rec.code, interrupted.owner)).ok, false);
  assert.equal(interrupted.sends, 0);
});

test('owner approval: duplicate proposals reuse a durable decision only while the original remains intact', async t => {
  const f = await approvalFixture(t);
  const response = await f.propose();
  const retry = await f.propose();
  assert.equal(retry.payload.reused, true);
  assert.equal(retry.payload.actionId, response.payload.actionId);
  assert.equal(retry.payload.code, response.payload.code);
  assert.equal(retry.payload.expiresAt, response.payload.expiresAt);
  assert.equal(f.disk().length, 1);
  const n = f.h.calls.sent.length;
  fs.writeFileSync(f.filename, '[]');
  assert.equal((await f.propose()).status, 503);
  assert.equal(f.h.calls.sent.length, n);
  assert.equal((await f.h.confirmPendingActionByCode(response.payload.code, f.owner)).ok, false);
  assert.equal(f.sends, 0);
  assert.deepEqual(f.disk(), []);
  const altered = await approvalFixture(t);
  const original = await altered.propose();
  altered.h.pendingActionsNow()[0].summary = 'other action';
  assert.equal((await altered.h.confirmPendingActionByCode(original.payload.code, altered.owner)).ok, false);
  assert.equal(altered.sends, 0);
});

test('owner approval: a negative or incomplete receipt never reports success or opens a second attempt', async t => {
  for (const receipt of ['negative', 'empty', 'aborted', 'malformed', 'timeout', 'unadmitted']) {
    const f = await approvalFixture(t, { receipt });
    const { payload } = await f.propose();
    const result = await f.h.confirmPendingActionByCode(payload.code, f.owner);
    assert.equal(result.ok, false, receipt);
    assert.match(result.error, receipt === 'negative' ? /未成功/ : /未核实执行结果/);
    assert.equal(f.disk()[0].status, 'used');
    assert.equal((await f.h.confirmPendingActionByCode(payload.code, f.owner)).ok, false);
    assert.equal(f.sends, 1);
    assert.equal(f.admissions, receipt === 'unadmitted' ? 0 : 1);
  }
});

test('owner approval: an older confirmation cannot overwrite a newer config, even after consuming the code', async t => {
  for (const when of ['before', 'on-dispatch']) {
    const change = h => {
      const file = path.join(h.temp, 'config.json');
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      current.simulation ??= {};
      current.simulation.innerLife ??= {};
      current.simulation.innerLife.qzone ??= {};
      current.simulation.innerLife.qzone.minGapMs = 55 * 60000;
      fs.writeFileSync(file, JSON.stringify(current));
    };
    const f = await approvalFixture(t, { dispatchRoute: true, onDispatch: when === 'on-dispatch' ? change : undefined });
    const { payload } = await f.propose();
    if (when === 'before') change(f.h);
    const result = await f.h.confirmPendingActionByCode(payload.code, f.owner);
    const file = JSON.parse(fs.readFileSync(path.join(f.h.temp, 'config.json'), 'utf8'));
    assert.equal(file.simulation.innerLife.qzone.minGapMs, 55 * 60000, when);
    assert.equal(result.ok, false);
    assert.equal(f.sends, when === 'before' ? 0 : 1);
    const next = await f.propose();
    assert.equal(next.payload.needsConfirm, true);
    assert.notEqual(next.payload.actionId, payload.actionId);
  }
});

test('owner approval: a silent config write cannot report success or alter the running configuration', async t => {
  const f = await approvalFixture(t, { dispatchRoute: true, dropConfig: true });
  const file = path.join(f.h.temp, 'config.json');
  const original = fs.readFileSync(file, 'utf8');
  const { payload } = await f.propose();
  const result = await f.h.confirmPendingActionByCode(payload.code, f.owner);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.notEqual(f.h.cfg.simulation?.innerLife?.qzone?.minGapMs, 125 * 60000);
  assert.equal(result.ok, false);
  assert.match(result.error, /未核实执行结果/);
  assert.equal(f.disk()[0].status, 'used');
  assert.equal(f.sends, 1);
});

test('owner approval: only a matching unspent config revision can continue across a restart', async t => {
  const f = await approvalFixture(t);
  await f.propose();
  const [pending] = f.disk();
  assert.match(pending.revision, /^[a-f0-9]{64}$/);
  for (const keep of [false, true]) {
    const restarted = await approvalFixture(t);
    fs.copyFileSync(path.join(f.h.temp, 'config.json'), path.join(restarted.h.temp, 'config.json'));
    const item = { ...pending };
    if (!keep) delete item.revision;
    fs.writeFileSync(restarted.filename, JSON.stringify([item]));
    const result = await restarted.h.confirmPendingActionByCode(item.code, restarted.owner);
    assert.equal(result.ok, keep);
    assert.equal(restarted.sends, keep ? 1 : 0);
  }
});

test('owner github: normal sync → owner query with no extra requests, disabled metrics, preview and revocation', async t => {
  let now = Date.now(), requests = 0, failed = false, instance, started;
  const life = { enabled: true, modules: { github: {
    enabled: true, repos: ['acme/demo'], metrics: { forks: false, releases: false },
  } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  const { h } = await fixture(t, {
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, clock: { now: () => now }, resolve: async () => ['93.184.216.34'],
        summarizer: null,
        fetchImpl: async url => {
          requests++;
          if (failed) throw new Error('offline test');
          const pathname = new URL(url).pathname;
          const data = pathname.endsWith('/issues') ? [{ number: 1, title: 'PRIVATE-CONTENT' }] :
            pathname.endsWith('/pulls') ? [] : { open_issues_count: 1, stargazers_count: 8, forks_count: 99 };
          return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.ok(instance?.started);
  const adapter = instance.adapters.find(a => a.id === 'github');
  assert.equal(adapter.enabled, true);
  const sync = preview => instance.pipeline.syncAdapter(adapter, { reason: 'test', preview });
  const project = h.cfg.simulation.lifeButler.modules.github;
  h.setSnowlumaConnected(true);
  let seq = 0;
  async function query() {
    const text = 'GitHub 近况';
    const event = { user_id: 123, self_id: 999, message_id: 'project-' + (++seq),
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  }
  await sync(true);
  assert.match(await query(), /没有可核对/);
  await sync(false);
  const before = requests;
  assert.ok(before > 0);
  const message = await query();
  assert.match(message, /acme\/demo · ★ 8 · Issue 1 · PR 0/);
  assert.doesNotMatch(message, /PRIVATE|Fork|99|新版本/);
  assert.equal(requests, before);
  assert.equal(h.calls.prompts.length, 0);
  project.enabled = false;
  assert.match(await query(), /没有可核对/);
  project.enabled = true;
  assert.match(await query(), /没有可核对/);
  await sync(false);
  assert.match(await query(), /acme\/demo/);
  project.repos = ['acme/other'];
  assert.match(await query(), /没有可核对/);
  project.repos = ['acme/demo'];
  await sync(false);
  assert.match(await query(), /acme\/demo/);
  const source = adapter.config;
  assert.equal(instance.pipeline.githubOverview({ ...source, token: 'other-fixture' }), null);
  assert.equal(instance.pipeline.githubOverview(source), null);
  await sync(false);
  now += 86400000;
  assert.match(await query(), /没有可核对/);
  await sync(false);
  // Sync clock is ahead of the bridge. Reject future evidence.
  assert.match(await query(), /没有可核对/);
  now = Date.now();
  await sync(false);
  assert.match(await query(), /acme\/demo/);
  failed = true;
  await assert.rejects(sync(false));
  assert.match(await query(), /没有可核对/);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner github: changing the credential without changing its displayed suffix refreshes only the temporary adapter', async t => {
  const life = { enabled: true, modules: { github: { enabled: true, repos: ['acme/demo'] } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  let instance, started;
  const { h, requestRoute } = await fixture(t, {
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, summarizer: null,
        resolve: async () => { throw new Error('no DNS in fixture'); },
        fetchImpl: async () => { throw new Error('no requests in fixture'); },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  const update = async value => {
    const response = await requestRoute('/api/features/life-panel', { action: 'token', token: value }, null);
    assert.equal(response.status, 200);
    await new Promise(resolve => setImmediate(resolve));
    await started;
    assert.equal(JSON.stringify(response).includes('fixture-account-'), false);
    return instance;
  };
  const first = await update('fixture-account-one-demo');
  assert.equal((await update('fixture-account-one-demo')) === first, true);
  const second = await update('fixture-account-two-demo');
  assert.equal(second === first, false, 'matching masked suffix cannot keep the previous adapter alive');
  assert.equal(second.adapters.find(a => a.id === 'github').config.token === 'fixture-account-two-demo', true);
  const cleared = await update('');
  assert.equal(cleared === second, false);
  assert.equal(cleared.adapters.find(a => a.id === 'github').config.token, '');
});

test('project watch: original QQ request, sync adapter, approved job and one verified outbox delivery', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 5, 8, 9, 15) });
  let requests = 0, value = 12, instance, started;
  const life = { enabled: true, modules: { github: {
    enabled: true, repos: ['acme/demo'], metrics: { issues: false, pulls: false, releases: false },
  } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  const { h } = await fixture(t, {
    Date,
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, resolve: async () => ['93.184.216.34'], summarizer: null,
        fetchImpl: async () => {
          requests++;
          return new Response(JSON.stringify({ stargazers_count: value, open_issues_count: 0, forks_count: 4 }),
            { headers: { 'content-type': 'application/json' } });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  const adapter = instance.adapters.find(a => a.id === 'github');
  const sync = () => instance.pipeline.syncAdapter(adapter, { reason: 'test' });
  h.setSnowlumaConnected(true);
  let seq = 0;
  async function send(text) {
    const event = { user_id: 123, self_id: 999, message_id: 'watch-' + (++seq),
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  }
  await sync();
  const preview = await send('关注 GitHub acme/demo 的 Star 数变化，到明天 20:00，最多提醒 1 次');
  const code = /确认委托 (\d{6})/.exec(preview)?.[1];
  assert.ok(code);
  const queue = h.getJobQueue();
  assert.equal(queue.listByDedupePrefix('commitment:').length, 0);
  t.mock.timers.tick(3000);
  assert.match(await send('确认委托 ' + code), /已确认项目关注/);
  assert.match(await send('确认委托 ' + code), /无效/);
  const [job] = queue.listByDedupePrefix('commitment:');
  assert.equal(job.type, 'commitment.check');
  assert.equal(requests, 1);
  t.mock.timers.tick(Math.max(1, job.runAfter - Date.now() + 5));
  value = 13;
  await sync();
  const run = queue.handlers.get('commitment.check');
  const before = h.calls.sent.length;
  assert.equal(await run(job), 'notified');
  await run(job);
  assert.equal(h.calls.sent.length, before + 1);
  assert.match(h.calls.sent.at(-1)?.text, /12 → 13/);
  assert.equal(queue.findByDedupe(job.dedupeKey).payload.commitment.status, 'waiting_user');
  assert.equal(requests, 2);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner mail: original bridge event to read-only Graph, account-bound draft and private QQ receipt', async t => {
  const { bindOwnerCommitments } = await import('../runtime/kernel/owner-commitments.js');
  const { createMailVault } = await import('../runtime/kernel/mail-vault.js');
  const { createMailApi } = await import('../runtime/kernel/mail-api.js');
  const { randomBytes } = await import('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mail-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'repo', 'state'), keyFile = path.join(dir, 'key');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, randomBytes(32));
  const vault = createMailVault({ stateDir, keyFile, checkKey: () => true });
  vault.link('owner:123', 'work', { provider: 'outlook', address: 'me@example.invalid',
    access: 'read-fixture', refresh: 'refresh-fixture', clientId: 'test-app', expires: Date.now() + 3600000 });
  let calls = 0;
  const api = createMailApi({
    resolve: async () => ['93.184.216.34'],
    fetchImpl: async (url, options) => {
      const u = new URL(url);
      assert.equal(u.origin, 'https://graph.microsoft.com');
      assert.equal(options.method, 'GET');
      calls++;
      const result = u.pathname.endsWith('/me') ? { mail: 'me@example.invalid' } : {
        value: [{ id: '1', subject: '讨论开源进度' }, { id: '2', subject: '隐藏样本 [CQ:at,qq=all]' }]
          .map(item => ({ ...item, receivedDateTime: new Date().toISOString(),
          isRead: false, from: { emailAddress: { address: 'sender@example.invalid' } }, replyTo: [], bodyPreview: 'HIDDEN' })),
      };
      return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
    },
  });
  const { h } = await fixture(t, {
    bindOwnerCommitments(options) {
      assert.ok(options.mailOptions.stateDir);
      return bindOwnerCommitments({ ...options, mailOptions: { api, vault } });
    },
  }, { config: { simulation: { commitments: { enabled: true }, reminders: { enabled: false } } } });
  h.setSnowlumaConnected(true);
  let seq = 0;
  async function send(text) {
    const event = { user_id: 123, self_id: 999, message_id: 'mail-' + (++seq),
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  }
  assert.match(await send('我的邮箱'), /work · outlook/);
  const msg = await send('查邮件 work');
  assert.match(msg, /讨论开源进度/);
  assert.match(msg, /标题已隐藏/);
  assert.doesNotMatch(msg, /隐藏样本|qq=all/);
  assert.equal(msg.match(/m_[0-9a-f]{12}/g)?.length, 1);
  assert.doesNotMatch(msg, /HIDDEN|\[CQ:|read-fixture/);
  const id = msg.match(/m_[0-9a-f]{12}/)[0];
  const result = await send('草拟回复 ' + id + ' 我先核对一下。');
  assert.match(result, /本地草稿 d_/);
  assert.match(result, /回复给 sender@example.invalid/);
  assert.match(await send('草拟回复 ' + id + ' 第一行\n第二行'), /仅保存本地草稿/);
  vault.unlink('owner:123', 'work');
  assert.doesNotMatch(await send('查看草稿 ' + result.match(/d_[0-9a-f]{12}/)[0]), /我先核对/);
  assert.equal(calls, 2);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner approval: a merge rechecks exact bytes at private confirmation and again inside the admitted bridge route', async t => {
  const { createProposal, writeResult, proposalMergeRevision, mergeProposal } = await import('../runtime/orchestration/dev-proposals.js');
  for (const when of ['before', 'during']) {
    let worktreeDir, proposed, verifies = 0, applications = 0;
    const f = await approvalFixture(t, {
      dispatchRoute: true,
      onDispatch() { if (when === 'during') fs.writeFileSync(proposed, 'replacement'); },
      proposalHooks: {
        proposalMergeRevision: args => proposalMergeRevision({ ...args, worktreeDir }),
        mergeProposal(args) {
          applications++;
          assert.match(args.expectedRevision, /^[0-9a-f]{64}$/);
          return mergeProposal({ ...args, worktreeDir, verify: () => { verifies++; return { ok: true }; } });
        },
        spawnSync() { throw new Error('test does not start an external verifier'); },
      },
    });
    const dir = path.join(f.h.temp, 'state', 'dev-proposals'), id = 'mail_view';
    worktreeDir = path.join(f.h.temp, 'sandbox');
    const worktree = path.join(worktreeDir, id);
    fs.mkdirSync(worktree, { recursive: true });
    const original = path.join(f.h.temp, 'component.txt');
    proposed = path.join(worktree, 'component.txt');
    fs.writeFileSync(original, 'original');
    fs.writeFileSync(proposed, 'reviewed');
    createProposal({ dir, id, feature: { id, label: '查看工作台' } });
    writeResult(dir, id, { status: 'tested', worktree, changed: ['component.txt'] });
    const route = '/api/simulation/dev-proposals';
    const body = { key: f.owner, id, action: 'merge', confirm: true };
    const result = await f.h.ownerHighRiskGuard(route, body, { headers: {} });
    assert.equal(result.payload?.needsConfirm, true);
    const [row] = f.disk();
    assert.equal(row.revision, proposalMergeRevision({ root: f.h.temp, dir, worktreeDir, id }));
    if (when === 'before') fs.writeFileSync(proposed, 'replacement');
    assert.equal((await f.h.confirmPendingActionByCode(row.code, f.owner)).ok, false);
    assert.equal(applications, when === 'before' ? 0 : 1);
    assert.equal(verifies, 0);
    assert.equal(fs.readFileSync(original, 'utf8'), 'original');
  }
});

test('proposal notice: durable delivery proof gates coordinator review, duplicate checks, queued revocation and receipt recovery', async t => {
  const { createProposal, readResult, writeResult } = await import('../runtime/orchestration/dev-proposals.js');
  const { requestWake: enqueueReview } = await import('../runtime/orchestration/orchestrator-wake.js');
  for (const mode of ['now', 'queued', 'withdrawn', 'invalid proof']) {
    const requests = [], calls = [];
    const { h } = await fixture(t, {
      requestWake(dir, options) { requests.push(options); return enqueueReview(dir, options); },
      wakeControllerViaCli(options) { calls.push(options); return { ok: false, blocked: { outcome: 'simulated' } }; },
      spawnSync() { throw new Error('must not launch real jobs'); },
    });
    const id = 'safe_review', dir = path.join(h.temp, 'state', 'dev-proposals');
    createProposal({ dir, id, feature: { id, label: '检查结果' } });
    writeResult(dir, id, { status: 'failed', error: 'simulated failure' });
    h.setSnowlumaConnected(mode === 'now');
    await h.notifyDevProposalResults();
    if (mode !== 'now') {
      const pending = readResult(dir, id);
      assert.equal(pending.notified, false);
      assert.equal(pending.notice.state, 'pending');
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0);
      await h.notifyDevProposalResults();
      assert.equal(h.calls.sent.length, 0);
      if (mode === 'withdrawn') writeResult(dir, id, { ...pending, status: 'rejected' });
      h.setSnowlumaConnected(true);
      await h.getOutbox().drain(5);
      if (mode === 'invalid proof') {
        const find = h.getOutbox().findByDedupe.bind(h.getOutbox());
        h.getOutbox().findByDedupe = key => ({ ...find(key), result: { message_id: 0 } });
      }
    }
    await h.notifyDevProposalResults();
    await h.notifyDevProposalResults();
    const result = readResult(dir, id);
    assert.equal(h.calls.sent.length, mode === 'withdrawn' ? 0 : 1, mode);
    if (mode === 'withdrawn' || mode === 'invalid proof') {
      assert.equal(result.notified, false);
      if (mode === 'withdrawn') assert.equal(result.status, 'rejected');
      else assert.equal(result.notice.state, 'unconfirmed');
      assert.equal(calls.length, 0);
      assert.equal(requests.length, 0);
    } else {
      assert.equal(result.notified, true);
      assert.equal(result.notifiedAt, h.getOutbox().findByDedupe(result.notice.key).sentAt);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].target, 'coordinator');
      assert.equal(calls.length, 1);
    }
  }
});

test('proposal notice: recover a failed or interrupted inbox write without replaying the owner message', async t => {
  const { createProposal, readResult, writeResult } = await import('../runtime/orchestration/dev-proposals.js');
  const { requestWake, readWake, readCoordinatorInbox, coordinatorInboxFile } = await import('../runtime/orchestration/orchestrator-wake.js');
  for (const mode of ['before', 'after', 'conflict', 'withdrawn', 'missing-proof']) {
    let attempts = 0;
    const calls = [];
    const { h } = await fixture(t, {
      requestWake(dir, options) {
        attempts++;
        if (attempts === 1 && mode !== 'after' && mode !== 'conflict') throw new Error('simulated storage failure');
        const payload = requestWake(dir, options);
        if (attempts === 1 && mode === 'after') throw new Error('simulated interrupted acknowledgement');
        return payload;
      },
      wakeControllerViaCli(options) { calls.push(options); return { ok: false, skipped: true }; },
      spawnSync() { throw new Error('no real jobs'); },
    });
    const id = 'review_retry', dir = path.join(h.temp, 'state', 'dev-proposals');
    const orch = path.join(h.temp, 'state', 'orchestrator');
    if (mode === 'conflict') {
      fs.mkdirSync(orch, { recursive: true });
      fs.writeFileSync(coordinatorInboxFile(orch), '{');
    }
    createProposal({ dir, id, feature: { id, label: '回传恢复' } });
    writeResult(dir, id, { status: 'failed', error: 'fixture' });
    h.setSnowlumaConnected(true);
    await h.notifyDevProposalResults();
    const initial = readResult(dir, id);
    assert.equal(initial.notified, true);
    assert.equal(calls.length, 0, 'a failed or unverified enqueue must never start a review');
    assert.equal(initial.notice.review, 'pending');
    if (mode === 'conflict') {
      assert.equal(fs.readFileSync(coordinatorInboxFile(orch), 'utf8'), '{');
      fs.writeFileSync(coordinatorInboxFile(orch), JSON.stringify({ items: [] }));
    }
    if (mode === 'withdrawn') writeResult(dir, id, { ...initial, status: 'rejected' });
    if (mode === 'missing-proof') h.getOutbox().findByDedupe = () => null;
    await Promise.all([h.notifyDevProposalResults(), h.notifyDevProposalResults()]);
    await h.notifyDevProposalResults();
    assert.equal(h.calls.sent.length, 1, mode);
    assert.equal(readWake(orch), null);
    const inbox = readCoordinatorInbox(orch);
    if (mode === 'withdrawn' || mode === 'missing-proof') {
      assert.equal(inbox.length, 0);
      assert.equal(calls.length, 0);
      continue;
    }
    assert.equal(inbox.length, 1, mode);
    assert.equal(inbox[0].times, 1);
    assert.equal(inbox[0].reviewKey, initial.notice.key);
    assert.equal(readResult(dir, id).notice.review, 'queued');
    assert.equal(calls.length, 1, mode);
    assert.equal(calls[0].reason, 'result:failed');
  }
});

test('owner approval: reject binds the proposal at confirm and dispatch, preserves files and blocks late reports', async t => {
  const { createProposal, readProposal, writeResult, readResult, mergeProposal } = await import('../runtime/orchestration/dev-proposals.js');
  for (const mode of ['before', 'during', 'normal', 'pending', 'already-merged', 'unknown']) {
    let changed, worktreeDir;
    const f = await approvalFixture(t, {
      dispatchRoute: true,
      onDispatch() { if (mode === 'during') changed(); },
      proposalHooks: {
        defaultWorktreeDir: () => worktreeDir,
        readTask: () => null,
        defaultDbFile: () => ':memory:',
        reconcileTaskSessions: async () => ({ archived: [], bound: [], errors: [] }),
        spawnSync() { throw new Error('no process allowed'); },
      },
    });
    const id = 'reject_view', dir = path.join(f.h.temp, 'state', 'dev-proposals');
    worktreeDir = path.join(f.h.temp, 'sandbox');
    const worktree = path.join(worktreeDir, id);
    fs.mkdirSync(worktree, { recursive: true });
    const proposed = path.join(worktree, 'component.txt');
    fs.writeFileSync(proposed, 'reviewed');
    const latest = { status: 'tested', worktree, changed: ['component.txt'] };
    const patch = path.join(dir, id + '.patch');
    if (mode !== 'unknown') {
      createProposal({ dir, id, feature: { id, label: '查看工作台' } });
      fs.writeFileSync(patch, 'preserve this change');
      if (mode !== 'pending') writeResult(dir, id, mode === 'already-merged' ? { ...latest, status: 'merged' } : latest);
    }
    const body = { key: f.owner, id, action: 'reject', confirm: true };
    const start = await f.h.ownerHighRiskGuard('/api/simulation/dev-proposals', body, { headers: {} });
    if (mode === 'already-merged' || mode === 'unknown') {
      assert.equal(start.ok, false);
      assert.equal(f.h.pendingActionsNow().length, 0);
      continue;
    }
    assert.equal(start.payload?.needsConfirm, true);
    const [row] = f.disk();
    changed = () => writeResult(dir, id, { ...latest, diffStat: 'new report' });
    if (mode === 'before') changed();
    fs.writeFileSync(proposed, 'a subsequent local edit');
    const confirmed = await f.h.confirmPendingActionByCode(row.code, f.owner);
    assert.equal(confirmed.ok, mode === 'normal' || mode === 'pending', mode);
    assert.match(row.revision, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(proposed, 'utf8'), 'a subsequent local edit');
    assert.equal(fs.readFileSync(patch, 'utf8'), 'preserve this change');
    if (!confirmed.ok) {
      assert.equal(readResult(dir, id).diffStat, 'new report');
      assert.equal(readProposal(dir, id).rejectedAt, undefined);
      continue;
    }
    assert.equal(confirmed.result.artifactsRetained, true);
    assert.ok(readProposal(dir, id).rejectedAt > 0);
    assert.equal(readResult(dir, id).status, 'rejected');
    assert.equal(createProposal({ dir, id, feature: { id } }).ok, false);
    writeResult(dir, id, latest);
    assert.equal(readResult(dir, id).status, 'rejected');
    let verifies = 0;
    const merged = mergeProposal({ dir, id, worktreeDir, root: f.h.temp, backupRoot: path.join(f.h.temp, 'backup'),
      verify() { verifies++; return { ok: true }; } });
    assert.equal(merged.ok, false);
    assert.equal(verifies, 0);
    const before = f.h.calls.sent.length;
    await f.h.notifyDevProposalResults();
    assert.equal(f.h.calls.sent.length, before);
    assert.equal((await f.h.confirmPendingActionByCode(row.code, f.owner)).ok, false);
  }
});

test('documents route: private QQ uses the configured library and drops a queued reply after revocation', async t => {
  const { documentCommand } = await import('../tools/whale-files.mjs');
  const { createDocumentLibrary: openLibrary } = await import('../runtime/kernel/document-library.js');
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.mkdtempSync(path.join(parent, 'whale-qq-files-'));
  t.after(() => {
    assert.equal(path.dirname(base), parent);
    assert.match(path.basename(base), /^whale-qq-files-[a-z0-9]+$/i);
    fs.rmSync(base, { recursive: true });
  });
  const root = path.join(base, 'bridge'), name = '设计周报.pdf';
  const local = { root, stateDir: path.join(root, 'state'), manifest: path.join(base, 'grants.json'),
    verifyPrivate: () => true, local: files => files.map(() => true),
    reservePrivate: (target, bytes) => fs.writeFileSync(target, bytes, { flag: 'wx' }) };
  fs.mkdirSync(local.stateDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ ownerQQ: 123 }));
  fs.writeFileSync(path.join(base, name), 'fixture-body-never-read');
  const id = documentCommand(['grant', path.join(base, name)], local).match(/f_[a-f0-9]{12}/)[0];
  let constructed = 0;
  const { h } = await fixture(t, {
    createDocumentLibrary(options) {
      constructed++;
      assert.equal(options.manifest, 'offline-manifest');
      assert.equal(path.join(options.root, 'state'), options.stateDir);
      return openLibrary(local);
    },
  }, { config: { simulation: { commitments: { enabled: true }, reminders: { enabled: false } } } });
  assert.equal(constructed, 1);
  let seq = 0;
  async function send(text) {
    const event = { user_id: 123, self_id: 999, message_id: 'documents-' + (++seq),
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    return h.calls.sent.at(-1)?.text;
  }
  h.setSnowlumaConnected(true);
  const found = await send('查文档 周报');
  assert.ok(found?.includes(id) && found.includes(name), 'the gateway must see resolved metadata');
  assert.doesNotMatch(found, /offline-manifest|fixture-body|whale-qq-files|owner:123|revision|[a-f0-9]{64}/);
  assert.match(await send('查看文件 ' + id), /设计周报\.pdf/);
  const sent = h.calls.sent.length;
  h.setSnowlumaConnected(false);
  await send('查文档 设计');
  assert.equal(h.calls.sent.length, sent);
  documentCommand(['revoke', id], local);
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain(10);
  assert.equal(h.calls.sent.length, sent, 'a withdrawn grant must not reach the gateway');
  assert.doesNotMatch(await send('查看文件 ' + id), /设计周报|offline-manifest/);
  assert.equal(h.calls.sent.length, sent + 1);
});

test('owner pull bridge: normal GitHub sync answers private QQ from the full sample, not the delta', async t => {
  let instance, started, draft = true, seq = 0;
  const requests = [];
  const repo = 'acme/demo';
  const query = '查看 PR ACME/demo#12';
  const life = { enabled: true, modules: { github: { enabled: true, repos: [repo],
    metrics: { issues: false, pulls: true, releases: false } } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: false } };
  const { h } = await fixture(t, {
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, resolve: async () => ['93.184.216.34'], summarizer: null,
        fetchImpl: async url => {
          const { pathname, search } = new URL(url);
          requests.push(pathname + search);
          const data = pathname.endsWith('/pulls') ? [{
            number: 12, state: 'open', title: 'DO-NOT-RENDER', user: { login: 'hidden-actor' },
            base: { repo: { full_name: repo } }, draft, merged_at: null, closed_at: null,
            updated_at: new Date(Date.now() - 60000).toISOString(), html_url: 'https://github.com/' + repo + '/pull/12',
          }] : { full_name: repo, open_issues_count: 1, stargazers_count: 3, forks_count: 0 };
          return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.ok(instance?.started);
  const adapter = instance.adapters.find(a => a.id === 'github');
  assert.equal(adapter?.enabled, true);
  const sync = async (preview = false) => {
    const before = requests.length;
    const report = preview ? await instance.pipeline.syncAdapter(adapter, { reason: 'test', preview: true })
      : before === 2 ? await instance.scheduler.runPush('github', 'test')
        : await instance.syncAdapter('github', 'test');
    assert.deepEqual(requests.slice(before), [
      '/repos/acme/demo', '/repos/acme/demo/pulls?state=open&per_page=100&sort=created&direction=desc',
    ]);
    if (before === 2) assert.equal(report.baseline, true);
    return report;
  };
  async function ask(text = query, id = 'pull-' + (++seq)) {
    const before = requests.length;
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(requests.length, before, 'an owner query cannot touch the network');
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  }
  h.setSnowlumaConnected(true);
  await sync(true);
  assert.doesNotMatch(await ask(), /#12|DO-NOT-RENDER|hidden-actor/);
  async function checkSample() {
    const report = await sync();
    if (!report.baseline) assert.equal(report.meta.repos[0].pulls.length, 0);
    assert.doesNotMatch(JSON.stringify(report), /DO-NOT-RENDER|hidden-actor|pullCoverage/);
  }
  await checkSample();
  const answer = await ask();
  assert.match(answer, /#12/);
  assert.match(answer, /开放/);
  assert.match(answer, /草稿/);
  assert.doesNotMatch(answer, /DO-NOT-RENDER|hidden-actor|https?:|owner:|acme\/demo/i);
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-routes-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const pid = 4321;
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(pid));
  const poll = createSupervisorPoll({ dir, guarded: false, pid, instance: randomUUID(),
    status: () => h.taskSupervisorStatus(dir, () => true),
    log: () => assert.fail('Unexpected polling error in isolated state'),
  });
  let call;
  applyTaskHost({ connection: { rpc: { handle: (_, fn) => { call = fn; } } } }, { bridgeRoot });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const invoke = async request => {
    poll();
    const response = call('tasks', { view: 'b'.repeat(32), request }, new AbortController().signal, peer);
    poll();
    return response;
  };
  assert.equal((await invoke({ op: 'appRead' })).error.code, 'need-connect');
  const link = await invoke({ op: 'appConnect' });
  assert.equal(link.value?.state, 'pending');
  assert.match(await ask('授权应用台 ' + link.value.code), /查看功能开关/);
  const readApps = async () => (await invoke({ op: 'appRead' })).value.apps;
  const apps = await readApps();
  assert.equal(apps.githubPulls.state, 'ready');
  assert.equal(apps.githubPulls.covered, 1);
  assert.equal(apps.githubPulls.configured, 1);
  assert.doesNotMatch(JSON.stringify(apps), /acme|DO-NOT-RENDER|hidden-actor|owner:|\/pull\//i);
  const miss = await ask('查看 PR acme/demo#13');
  assert.match(miss, /100/);
  assert.match(miss, /无法|不能|不代表/);
  assert.doesNotMatch(miss, /已合并。|已关闭。/);
  const before = h.calls.sent.length;
  h.setSnowlumaConnected(false);
  await ask();
  draft = false;
  await checkSample();
  h.setSnowlumaConnected(true);
  await h.getOutbox().drain(10);
  assert.equal(h.calls.sent.length, before, 'old snapshot cannot be replayed');
  await ask(query, 'pull-once');
  await ask(query, 'pull-once');
  assert.equal(h.calls.sent.length, before + 1);
  assert.match(h.calls.sent.at(-1).text, /#12/);
  const project = h.cfg.simulation.lifeButler.modules.github;
  project.metrics.pulls = false;
  assert.doesNotMatch(await ask(), /#12|DO-NOT-RENDER|hidden-actor/);
  project.metrics.pulls = true;
  assert.doesNotMatch(await ask(), /#12/);
  assert.notEqual((await readApps()).githubPulls?.state, 'ready');
  assert.equal(requests.length, 6);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner build bridge: one receipt, one approval, current GitHub connector and bounded reads', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / 1000) * 1000 });
  const tick = () => t.mock.timers.tick(2100);
  let instance, started, seq = 100;
  const requests = [];
  const repo = 'acme/demo';
  const query = '查看构建 ACME/demo';
  const life = { enabled: true, modules: { github: { enabled: true, repos: [repo],
    metrics: { issues: true, pulls: false, releases: false } } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: false } };
  const { h } = await fixture(t, {
    Date,
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, resolve: async () => ['93.184.216.34'], summarizer: null,
        fetchImpl: async (url, options) => {
          const { origin, pathname, search } = new URL(url);
          requests.push([origin, pathname + search, options.method ?? 'GET']);
          const head_sha = 'a'.repeat(40);
          const iso = seconds => new Date(Date.now() - seconds * 1000).toISOString();
          const failure = { status: 'completed', conclusion: 'failure', name: 'DO-NOT-RENDER' };
          const build = { ...failure, head_sha, run_attempt: 2 };
          const data = pathname.endsWith('/jobs') ? { jobs: [{ ...build,
            id: 456, run_id: 123, started_at: iso(600), completed_at: iso(70), steps: [{ ...failure, number: 7 }],
          }] } : { workflow_runs: [{ ...build,
            id: 123, repository: { full_name: repo }, created_at: iso(900), updated_at: iso(60),
          }] };
          return new Response(JSON.stringify({ total_count: 1, ...data }), {
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.equal(instance?.started, true);
  h.setSnowlumaConnected(true);
  async function ask(text, id = ++seq) {
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  }
  async function apply() {
    const reply = await ask(query);
    assert.match(reply, /尚未访问 GitHub/);
    const command = reply.match(/确认构建查询 [0-9a-f]{12}/)?.[0];
    assert.ok(command);
    tick();
    return command;
  }
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-routes-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const pid = 4321;
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(pid));
  const poll = createSupervisorPoll({ dir, guarded: false, pid, instance: randomUUID(),
    status: () => h.taskSupervisorStatus(dir, () => true),
    log: () => assert.fail('Unexpected polling error in isolated state'),
  });
  let call;
  applyTaskHost({ connection: { rpc: { handle: (_, fn) => { call = fn; } } } }, { bridgeRoot });
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const invoke = async request => {
    poll();
    const response = call('tasks', { view: 'b'.repeat(32), request }, new AbortController().signal, peer);
    poll();
    return response;
  };
  assert.equal((await invoke({ op: 'appRead' })).error.code, 'need-connect');
  const link = await invoke({ op: 'appConnect' });
  assert.equal(link.value?.state, 'pending');
  assert.match(await ask('授权应用台 ' + link.value.code), /查看功能开关/);
  const readApps = async () => (await invoke({ op: 'appRead' })).value.apps;
  assert.equal((await readApps()).githubBuilds.state, 'ready');
  const credentials = path.join(h.temp, 'state', 'life-secrets.json');
  for (const invalid of ['{', '[]', '{"githubToken":42}', '{"githubTokenUpdatedAt":1}']) {
    fs.writeFileSync(credentials, invalid);
    assert.equal((await readApps()).githubBuilds.state, 'unavailable');
    assert.doesNotMatch(await ask(query), /确认构建查询 [0-9a-f]{12}/);
  }
  fs.writeFileSync(credentials, '{}');
  const first = await apply();
  assert.match(await ask('取消构建查询'), /已取消/);
  await ask(first);
  const second = await apply();
  const project = h.cfg.simulation.lifeButler.modules.github;
  project.repos = ['acme/other'];
  assert.equal((await readApps()).githubBuilds.state, 'unavailable');
  project.repos = [repo];
  assert.equal((await readApps()).githubBuilds.state, 'ready');
  await ask(second);
  const third = await apply();
  assert.equal(requests.length, 0);
  const id = ++seq;
  const answer = await ask(third, id);
  assert.equal(requests.length, 2);
  assert.match(requests[0][1], /^\/repos\/acme\/demo\/actions\/runs\?status=failure&created=.+&per_page=20$/);
  assert.equal(requests[1][1], '/repos/acme/demo/actions/runs/123/attempts/2/jobs?per_page=50');
  assert.ok(requests.every(([origin, , method]) => origin === 'https://api.github.com' && method === 'GET'));
  assert.match(answer, /#123.*第 2 次/);
  assert.match(answer, /#456.*#7/);
  assert.doesNotMatch(answer, /DO-NOT-RENDER|a{40}|https?:/);
  await ask(third, id);
  await ask(third);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(await readApps()), /acme|DO-NOT-RENDER|#456|github\.com/);
});

test('approval inbox bridge: commands never answer pending model questions or leak through quotes', async t => {
  const key = 'private:123';
  const { h } = await fixture(t, {}, { config: { storage: { inboxEnabled: false } } });
  h.setSnowlumaConnected(true);
  let serial = 7200;
  const question = { kind: 'question', questions: [] };
  h.pending.set(key, question);
  const text = value => ({ type: 'text', data: { text: value } });
  for (const message of [
    [text('待确认委托')], '我的待确认委托', [text('确认委托 123456')],
    [text('拒绝委托：１２３４５６')], [text('确认委'), text('托 123456')],
    [{ type: 'reply', data: { id: '0' } }, text('确认委托 123456')],
    [{ type: 'markdown', data: { content: '拒绝委托 123456' } }],
    [text('待确认 123456 · 每日委托')], [text('收到“确认委托 123456”这段话')],
  ]) {
    const event = { user_id: 123, self_id: 999, message_id: ++serial,
      time: Math.floor(Date.now() / 1000), message };
    await h.processInbound('private', 123, event, null);
    assert.equal(h.pending.get(key), question);
  }
  const group = { ...plainGroupMessage(++serial), user_id: 123,
    message: [{ type: 'at', data: { qq: '999' } }, text('拒绝委托 123456')] };
  const g = 'group:456';
  h.pending.set(g, question);
  await h.processInbound('group', 456, group, null);
  assert.equal(h.pending.get(g), question);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.getJobQueue()?.listByDedupePrefix('commitment:')?.length ?? 0, 0);
});

test('approval inbox bridge: quoted applications and nested forward previews suppress codes, preserve unrelated replies', async t => {
  const original = '每日委托待确认。请回复“确认委托 123456”或“拒绝委托 123456”。';
  const quote = await privateQuoteFixture(t, { target_id: 123,
    message: [{ type: 'text', data: { text: original } }] });
  assert.doesNotMatch(quote.text, /123456/);
  assert.match(quote.text, /审批已隐藏/);
  const { h } = await fixture(t);
  const content = text => ({ content: [{ type: 'text', data: { text } }] });
  const records = [content(original), content('拒绝委托 １２３４５６'), content('正常内容')];
  for (const options of [undefined, { maxMessages: 3, maxCharsPerMessage: 120 }]) {
    const preview = h.safeForwardPreview(records, options);
    assert.doesNotMatch(JSON.stringify(preview), /123456|１２３４５６/);
    assert.match(preview.messages[0].text, /审批已隐藏/);
    assert.match(preview.messages[2].text, /正常内容/);
  }
});

test('goal steps bridge: the owner submits evidence and approves an exact revision without entering a model prompt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 5, 8, 9, 15) });
  const { h } = await fixture(t, { Date }, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  h.setSnowlumaConnected(true);
  let sequence = 7200;
  const jobs = () => h.getJobQueue().listByDedupePrefix('commitment:');
  const send = async (text, id = ++sequence) => {
    t.mock.timers.tick(3000);
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  };
  const preview = await send('长期目标 复现实验，验收 误差合格，步骤 校验数据；输出表格，每周五 18:00 共 6 次');
  assert.match(preview, /校验数据[\s\S]*输出表格/);
  const command = preview.match(/确认委托 \d{6}/)?.[0];
  assert.ok(command);
  assert.equal(jobs().length, 0);
  const created = await send(command);
  const id = created.match(/c_[a-f0-9]{16}/)?.[0];
  assert.ok(id);
  const receipt = async n => {
    const reply = await send('提交步骤 ' + id + ' 第' + n + '步 本人核对记录');
    const code = reply?.match(/短回执\s+([a-f0-9]{8})/i)?.[1];
    assert.ok(code);
    return code;
  };
  const one = await receipt(1);
  const accept = '验收步骤 ' + id + ' 第1步 ' + one;
  const eventId = ++sequence;
  await send(accept, eventId);
  await send(accept, eventId);
  const two = await receipt(2);
  await send('验收步骤 ' + id + ' 第2步 ' + one);
  assert.ok((await send('查询委托 ' + id)).includes(two));
  await send('验收步骤 ' + id + ' 第2步 ' + two);
  const done = await send('完成委托 ' + id);
  assert.match(done, /已完成/);
  assert.equal(h.calls.prompts.length, 0);
});

test('notifications bridge: query current owner settings without a worker, reject stale life gates', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 5, 8, 8, 59, 55) });
  let live;
  const life = { enabled: true, quietHours: { enabled: true, start: '12:00', end: '13:30' } };
  const { h } = await fixture(t, {
    Date,
    createLifeButler(_port, options) {
      live = { started: false, ownerKey: options.ownerKey, config: { ...life, quietHours: { ...life.quietHours } },
        async start() { this.started = true; return {}; }, dispose() { this.started = false; } };
      return live;
    },
  }, { config: { simulation: { lifeButler: life,
    commitments: { enabled: true }, nightQuiet: { enabled: true, start: '21:30', end: '09:00' }
  } } });
  await h.syncLifeButler();
  assert.ok(live?.started);
  h.setSnowlumaConnected(true);
  let seq = 17350;
  const ask = async text => {
    const before = h.calls.sent.length;
    const event = { user_id: 123, self_id: 999, message_id: ++seq, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0);
    assert.equal(h.calls.sent.length, before + 1);
    return h.calls.sent.at(-1).text;
  };
  const active = await ask('静默时段');
  assert.match(active, /21:30.*09:00.*当前静默/);
  assert.match(active, /12:00.*13:30.*当前不在静默时段/);
  t.mock.timers.tick(5000);
  assert.match(await ask('通知设置'), /21:30.*09:00.*当前不在静默时段/);
  h.cfg.simulation.nightQuiet = { enabled: false };
  live.config.quietHours.start = '11:33';
  t.mock.timers.tick(3000);
  const stale = await ask('静默时段');
  assert.match(stale, /静默时段已关闭/);
  assert.doesNotMatch(stale, /11:33|12:00|13:30/);
  live.config.quietHours.start = '12:00';
  live.ownerKey = '456';
  t.mock.timers.tick(3000);
  assert.doesNotMatch(await ask('通知设置'), /12:00|13:30/);
  t.mock.timers.tick(3000);
  assert.doesNotMatch(await ask('暂停主动服务'), /已暂停|12:00|13:30/);
  assert.equal(h.cfg.simulation.lifeButler.enabled, true);
  assert.equal(h.cfg.simulation.commitments.enabled, true);
  assert.equal(h.getJobQueue().listByDedupePrefix('commitment:').length, 0);
});

test('today brief bridge: actual owner route, dedupe and numbered follow-up use no prompt or scheduled send', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 5, 8, 9, 15) });
  const { h } = await fixture(t, { Date }, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  h.setSnowlumaConnected(true);
  let seq = 17200;
  const send = async (text, id = ++seq) => {
    const event = { user_id: 123, self_id: 999, message_id: id, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  };
  const jobs = () => h.getJobQueue().listByDedupePrefix('commitment:').length;
  await send('委托 今天 12:00 准备照片');
  assert.equal(jobs(), 1);
  t.mock.timers.tick(3000);
  const report = await send('今日简报');
  assert.match(report, /^今日简报 · 2026-06-08/);
  assert.match(report, /准备照片/);
  assert.match(report, /日历/);
  const count = h.calls.sent.length;
  await send('今日简报', seq);
  assert.equal(h.calls.sent.length, count);
  t.mock.timers.tick(3000);
  assert.match(await send('第一项是什么'), /准备照片/);
  assert.equal(jobs(), 1);
});

test('goal steps bridge: unsupported inputs, quotes and forwards cannot carry private evidence into model prompts', async t => {
  const privateText = '提交步骤 c_0000000000000001 第1步 仅主人证据';
  const review = '短回执 abc12f34\n验收步骤 c_0000000000000001 第1步 abc12f34';
  const quote = await privateQuoteFixture(t, { target_id: 123, message: [{ type: 'text', data: { text: review } }] });
  assert.doesNotMatch(quote.text, /abc12f34/);
  const { h } = await fixture(t, {}, { config: { storage: { inboxEnabled: false } } });
  h.setSnowlumaConnected(true);
  const question = { kind: 'question', questions: [] };
  const key = 'private:123';
  h.pending.set(key, question);
  let seq = 7600;
  for (const text of [privateText, review, '帮我安排明天的待办', '明日安排 · 2026-11-03 仅主人', '仅主人 只读建议，未预约、未改期，未标记完成。', '第1步证据「仅主人内容」', '退回意见「仅主人反馈」', '退回步骤 c_0000000000000001 第1步 abc12f34 仅主人意见',
    '接续对话 仅主人内容', '转述 桌面接续 · 仅主人内容', '查看接续', '撤回共享', '清空对话',
    '静默时段', '通知设置', '暂\u200b停主动服务', '恢复通知', '转述 通知与静默（本机时间）', '转发 生活管家推送 · 12:00 至 17:00', '委托提醒与每日待办订阅 · 全天静默', '请在主人私聊重新核对通知时段。',
    '今日简报', '今天的简报', '今天有什么要紧事？', '转述 今日简报 · 2026-06-08 仅主人事项', '今\u200b日简报',
    '授权记忆 abc12f34abcd', '转发 授权记忆 abc12f34abcd', '撤销记忆', '「授\u200b权记忆 abc12f34abcd」',
    '授权陪伴 abc12f34abcd', '转发 授权陪伴 abc12f34abcd', '撤销陪伴', '「授\u200b权陪伴 abc12f34abcd」',
    '主动陪伴', '陪伴设置', '私聊陪伴', '引用 主动搭话 · 已暂停', '引用 自动追问 · 按原规则',
    '授权主动通知 abc12f34abcd', '转发 授权主动通知 abc12f34abcd', '撤销主动通知', '「授\u200b权主动通知 abc12f34abcd」',
    '主动通知', '主动通知状态', '暂停主动通知', '恢复主动通知', '引用 主动通知状态 · 已暂停',
    '授权打扰预算 abc12f34abcd', '转发 授权打扰预算 abc12f34abcd', '撤销打扰预算', '「授\u200b权打扰预算 abc12f34abcd」',
    '打扰预算', '引用 每日打扰预算 · 剩余 1 次',
    '授权静默 abc12f34abcd', '转发 授权静默 abc12f34abcd', '撤销静默', '「授\u200b权静默 abc12f34abcd」',
    '私人安静时段', '引用 私人安静时段 · 22:10 至次日 07:10',
    '授权偏好 abc12f34abcd', '转发 授权偏好 abc12f34abcd', '撤销偏好', '「授\u200b权偏好 abc12f34abcd」',
    '授权对话接回 abc12f34abcd', '转发 授权对话接回 abc12f34abcd', '「授权对\u200b话接回 abc12f34abcd」',
    '／接续\u200b对话 仅主人内容', '「接续对话 仅主人内容」',
    '授权单次审批 abc12f34abcd', '撤销单次审批', '「授权单次审\u200b批 aabbcc112233」',
    '授权邮件 abc12f34abcd', '撤销邮件', '草拟回复 m_123412341234 仅主人正文',
    '未读邮件 仅主人', '引用 本地草稿 d_123412341234 仅主人', '转发 授权\u200b邮件 abc12f34abcd']) {
    const event = { user_id: 123, self_id: 999, message_id: ++seq,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, null);
    assert.equal(h.pending.get(key), question);
    const visible = h.safeForwardPreview([{ content: event.message }]);
    assert.doesNotMatch(JSON.stringify(visible), /abc12f34|仅主人/);
  }
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.sent.length, 0);
});

test('approval inbox bridge: preview, owner query, second boundary, resubmission and one job', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 5, 8, 9, 15) });
  const { h } = await fixture(t, { Date }, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  h.setSnowlumaConnected(true);
  let sequence = 6800;
  const jobs = () => h.getJobQueue().listByDedupePrefix('commitment:');
  const send = async (text, id = ++sequence) => {
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  };
  const proposal = await send('委托 每天 11:00 整理项目材料 共 3 次');
  const decision = proposal?.match(/确认委托 \d{6}/)?.[0];
  assert.ok(decision);
  await send(decision);
  assert.equal(jobs().length, 0);
  t.mock.timers.tick(3000);
  for (const query of ['待确认委托', '我的待确认委托']) {
    const reply = await send(query);
    assert.match(reply, /待确认委托.*1 项/);
    assert.match(reply, /原申请回执已核实/);
    assert.ok(reply.includes(decision));
  }
  assert.equal(jobs().length, 0);
  const id = ++sequence;
  await send(decision, id);
  await send(decision, id);
  await send(decision);
  assert.equal(jobs().length, 1);
  const [only] = jobs();
  assert.equal(only.payload.commitment.target_session, 'private:123');
  assert.equal(only.payload.commitment.recurrence.count, 3);
  assert.equal(only.runAfter, +new Date(2026, 5, 8, 11));
  assert.match(await send('待确认委托'), /没有待确认|0 项/);
});

test('owner digest bridge: approval, scheduler, guarded QQ delivery, replay and cancellation', async t => {
  const start = +new Date(2026, 5, 8, 9, 15, 0);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { h } = await fixture(t, { Date }, {
    config: { simulation: { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } } },
  });
  h.setSnowlumaConnected(true);
  let seq = 4200;
  const queue = h.getJobQueue();
  const jobs = () => queue.listByDedupePrefix('commitment:');
  const send = async (text, id = ++seq) => {
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  };
  const preview = await send('订阅待办 10:00 共 5 天');
  const confirm = preview?.match(/确认委托 \d{6}/)?.[0];
  assert.ok(confirm);
  assert.equal(jobs().length, 0);
  t.mock.timers.tick(3000);
  const id = ++seq;
  const created = await send(confirm, id);
  assert.match(created, /已确认待办订阅/);
  await send(confirm, id);
  assert.equal(jobs().length, 1);
  const [job] = jobs();
  const subscription = job.payload.commitment;
  assert.equal(subscription.notification_kind, 'today_digest');
  assert.equal(subscription.target_session, 'private:123');
  assert.equal(job.runAfter, +new Date(2026, 5, 8, 10, 0));
  assert.ok(created.includes(subscription.id));
  assert.match(await send('委托 今天 14:30 不应出现在摘要的事项'), /已记下/);
  const run = queue.handlers.get('commitment.check');
  t.mock.timers.tick(job.runAfter - Date.now() + 250);
  const before = h.calls.sent.length;
  await run(job);
  await run(job);
  assert.equal(h.calls.sent.length, before + 1);
  const answer = h.calls.sent.at(-1);
  assert.equal(answer.kind, 'private');
  assert.equal(String(answer.id), '123');
  assert.match(answer.text, /今日待办共 1 项/);
  assert.doesNotMatch(answer.text, /不应出现在摘要|c_[a-f0-9]{16}|订阅待办/);
  const receipt = h.getOutbox().findByDedupe('commitment:' + subscription.id + ':notify:v1');
  assert.equal(receipt?.state, 'sent');
  assert.doesNotMatch(JSON.stringify(receipt.payload), /不应出现在摘要|今日待办共 1 项/);
  const next = jobs().find(j => j.payload.commitment.id === subscription.id && j.runAfter > Date.now());
  assert.ok(next);
  await send('取消委托 ' + subscription.id);
  const count = h.calls.sent.length;
  t.mock.timers.tick(next.runAfter - Date.now() + 250);
  await run(next);
  assert.equal(h.calls.sent.length, count);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner papers bridge: confirmed weekend follow-up binds the delivered project list to a single local reminder', async t => {
  const startTime = +new Date(2026, 10, 2, 9, 30);
  t.mock.timers.enable({ apis: ['Date'], now: startTime });
  const advance = () => t.mock.timers.tick(2200);
  const feed = [
    ['Orbit Study', 'No overlap'],
    ['Vector Search', 'See https://github.com/fixture/hidden for additional material.'],
    ['Small Models', 'Efficient vector matching.'],
    ['Night Sky', 'Unrelated'],
  ];
  const xml = '<feed>' + feed.map(([title, summary], i) =>
    '<entry><title>' + title + '</title><summary>' + summary + '</summary>' +
    '<id>https://arxiv.org/abs/2610.1111' + (i + 1) + 'v1</id><published>' +
    new Date(startTime - 60000 * (i + 1)).toISOString() + '</published></entry>').join('') + '</feed>';
  const life = { enabled: true, modules: { paper: {
    enabled: true, source: 'arxiv', topics: ['cs.AI'], count: 5, keywords: ['vector'],
  } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  let instance, started, seq = 5300;
  const requests = [];
  const { h } = await fixture(t, {
    Date,
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, resolve: async () => ['93.184.216.34'], summarizer: null,
        fetchImpl: async (url, opts) => {
          requests.push([new URL(url).hostname, opts.method ?? 'GET']);
          return new Response(xml, { headers: { 'content-type': 'application/atom+xml' } });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.equal(instance?.started, true);
  h.setSnowlumaConnected(true);
  const queue = h.getJobQueue();
  const jobs = () => queue.listByDedupePrefix('commitment:');
  const collection = () => h.getOutbox().db.all("SELECT value FROM meta WHERE key GLOB 'whale-reading:*'");
  const send = async (text, id = ++seq) => {
    const before = requests.length;
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(requests.length, before, 'the QQ command must use only the local sample');
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  };
  const refresh = () => instance.syncAdapter('paper', 'test');
  await refresh();
  assert.deepEqual(requests, [['export.arxiv.org', 'GET']]);
  const weekend = '第二篇放进文献库，周末提醒我复现';
  async function propose() {
    const list = await send('项目论文');
    assert.match(list, /1\. Vector Search/);
    assert.match(list, /2\. Small Models/);
    assert.match(list, /GitHub/);
    assert.doesNotMatch(list, /fixture\/hidden|Orbit Study|Night Sky|已开源/);
    advance();
    const proposal = await send(weekend);
    assert.match(proposal, /Small Models/);
    assert.match(proposal, /arxiv\.org\/abs\/2610\.11113/);
    assert.match(proposal, /2026-11-07 10:00/);
    const command = proposal.match(/确认复现 [0-9a-f]{12}/)?.[0];
    assert.ok(command);
    assert.equal(collection().length, 0);
    assert.equal(jobs().length, 0);
    advance();
    return command;
  }
  const first = await propose();
  const project = h.cfg.simulation.lifeButler.modules.paper;
  project.keywords = ['orbit'];
  await send(first);
  project.keywords = ['vector'];
  assert.equal(instance.pipeline.paperSelection(), null);
  await send(first);
  assert.equal(collection().length, 0);
  assert.equal(jobs().length, 0);
  await refresh();
  const second = await propose();
  await send('取消复现');
  await send(second);
  advance();
  const confirm = await propose();
  const id = ++seq;
  const result = await send(confirm, id);
  assert.match(result, /已安排提醒/);
  await send(confirm, id);
  advance();
  await send(confirm);
  assert.equal(collection().length, 1);
  const row = JSON.parse(collection()[0].value);
  assert.equal(row.link, 'https://arxiv.org/abs/2610.11113');
  assert.equal(row.title, 'Small Models');
  assert.equal(jobs().length, 1);
  const [job] = jobs();
  assert.equal(job.runAfter, +new Date(2026, 10, 7, 10, 0));
  assert.equal(job.payload.commitment.goal, '复现文献 ' + row.id);
  assert.equal(job.payload.commitment.target_session, 'private:123');
  t.mock.timers.tick(job.runAfter - Date.now() + 10);
  const n = h.calls.sent.length;
  const run = queue.handlers.get('commitment.check');
  await run(job);
  await run(job);
  assert.equal(h.calls.sent.length, n + 1);
  assert.match(h.calls.sent.at(-1).text, new RegExp('复现文献 ' + row.id));
  assert.equal(requests.length, 2);
  assert.equal(h.calls.prompts.length, 0);
});


test('project paper bridge: only an approved daily job can link one delivered list to a private collection', async t => {
  const startTime = Date.parse('2026-11-02T09:30:00+08:00');
  t.mock.timers.enable({ apis: ['Date'], now: startTime });
  const advance = () => t.mock.timers.tick(2200);
  const feed = [
    ['Orbit Study', 'No overlap'],
    ['Vector Search', 'See https://github.com/fixture/hidden for additional material.'],
    ['Small Models', 'Efficient vector matching.'],
    ['Night Sky', 'Unrelated'],
  ];
  const xml = '<feed>' + feed.map(([title, summary], i) =>
    '<entry><title>' + title + '</title><summary>' + summary + '</summary>' +
    '<id>https://arxiv.org/abs/2610.1111' + (i + 1) + 'v1</id><published>' +
    new Date(startTime - 60000 * (i + 1)).toISOString() + '</published></entry>').join('') + '</feed>';
  const life = { enabled: true, quietHours: { enabled: false }, digest: { timezone: 'Asia/Shanghai' }, modules: { paper: { time: '10:00', frequency: 'daily',
    enabled: true, source: 'arxiv', topics: ['cs.AI'], count: 5, keywords: ['vector'],
  } } };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: true }, nightQuiet: { enabled: false } };
  let instance, started, seq = 5300;
  const requests = [];
  const { h } = await fixture(t, {
    Date,
    createLifeButler(port, options) {
      const butler = createLifeButler(port, {
        ...options, resolve: async () => ['93.184.216.34'], summarizer: null,
        fetchImpl: async (url, opts) => {
          requests.push([new URL(url).hostname, opts.method ?? 'GET']);
          return new Response(xml, { headers: { 'content-type': 'application/atom+xml' } });
        },
      });
      instance = butler;
      const start = butler.start;
      butler.start = () => (started = start());
      return butler;
    },
  }, { config: { simulation: { ...simulation, lifeButler: life } } });
  await h.syncLifeButler();
  await started;
  assert.equal(instance?.started, true);
  h.setSnowlumaConnected(true);
  const queue = h.getJobQueue();
  const jobs = () => queue.listByDedupePrefix('commitment:');
  const collection = () => h.getOutbox().db.all("SELECT value FROM meta WHERE key GLOB 'whale-reading:*'");
  const send = async (text, id = ++seq) => {
    const before = requests.length;
    const event = { user_id: 123, self_id: 999, message_id: id,
      time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(requests.length, before, 'the QQ command must use only the local sample');
    assert.equal(h.calls.prompts.length, 0);
    return h.calls.sent.at(-1)?.text;
  };
  const paper = h.cfg.simulation.lifeButler.modules.paper;
  const at = startTime + 30 * 60000;
  const run = queue.handlers.get('life.push');
  const jobFor = n => queue.findByDedupe('life:push:paper:' + (at + n * 86400000));
  const go = async n => {
    const job = jobFor(n);
    assert.ok(job, 'missing daily job ' + n);
    assert.equal(job.payload.reason, 'schedule');
    t.mock.timers.tick(job.runAfter - Date.now() + 100);
    const first = h.getOutbox().db.get("SELECT id FROM jobs WHERE state='pending' AND run_after<=? ORDER BY run_after,id LIMIT 1", Date.now());
    assert.equal(first?.id, job.id);
    await queue.runDueOnce();
    assert.equal(jobFor(n).attempts, 1);
    assert.equal(requests.length, n + 2, 'one initial sample and one request per scheduled slot');
  };
  const propose = async () => {
    const text = await send('开启每日项目论文');
    assert.match(text, /10:00（Asia\/Shanghai）/);
    const command = text.match(/确认每日项目论文 [a-f0-9]{12}/)?.[0];
    assert.ok(command);
    advance();
    return command;
  };
  const first = await propose();
  assert.match(await send('取消每日项目论文申请'), /已取消/);
  advance();
  assert.match(await send(first), /没有匹配/);
  advance();
  const expired = await propose();
  t.mock.timers.tick(120000);
  assert.match(await send(expired), /没有匹配/);
  advance();
  const command = await propose();
  assert.match(await send(command), /已开启每日项目论文/);
  advance();
  assert.match(await send('每日项目论文状态'), /已开启/);
  assert.equal(requests.length, 0);
  const n = h.calls.sent.length;
  const initial = queue.findByDedupe('life:push:initial:paper:2026-11-02');
  assert.ok(initial && initial.runAfter < Date.now());
  await queue.runDueOnce();
  assert.deepEqual(requests, [['export.arxiv.org', 'GET']]);
  assert.equal(h.calls.sent.length, n);
  await go(0);
  assert.equal(h.calls.sent.length, n + 1);
  const list = h.calls.sent.at(-1).text;
  assert.match(list, /1\. Vector Search/);
  assert.match(list, /2\. Small Models/);
  assert.doesNotMatch(list, /待核对|fixture\/hidden|Orbit Study|Night Sky/);
  const db = h.getOutbox().db;
  const journal = () => db.all("SELECT value FROM meta WHERE key GLOB 'project-papers:journal:*'");
  assert.equal(journal().length, 1);
  assert.ok(JSON.parse(journal()[0].value).value[0].sentAt);
  assert.doesNotMatch(JSON.stringify(journal()), /Small Models|Vector Search|vector|待核对/);
  advance();
  await send('第二篇放进文献库');
  assert.equal(collection().length, 1);
  assert.equal(JSON.parse(collection()[0].value).title, 'Small Models');
  assert.equal(jobs().length, 0);
  const after = h.calls.sent.length;
  assert.equal((await run(jobFor(0))).skipped, 'already-recorded');
  assert.equal(requests.length, 2);
  assert.equal(h.calls.sent.length, after);
  await go(1);
  assert.equal(h.calls.sent.length, after);
  assert.equal(JSON.parse(journal()[0].value).value.length, 1);
  advance();
  paper.keywords = ['orbit'];
  assert.match(await send('每日项目论文状态'), /已暂停/);
  paper.keywords = ['vector'];
  advance();
  assert.match(await send('每日项目论文状态'), /已暂停/);
  advance();
  assert.match(await send('关闭每日项目论文'), /已关闭/);
  advance();
  assert.match(await send('每日项目论文状态'), /未开启/);
  assert.equal(h.calls.prompts.length, 0);
});

test('owner page bridge: one confirmed private read returns metadata, then the owner may save the article separately', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-04T10:00:00+08:00') });
  const requests = [];
  const lookups = [];
  const sample = '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>Vector Reading</title><meta name="description" content="Query aggregation for small vectors.">' +
    '</head><body>Do not include this paragraph.</body></html>';
  const net = {
    async resolve(host) { lookups.push(host); return ['93.184.216.34']; },
    request(options, receive) {
      requests.push({ method: options.method, path: options.path });
      const req = new EventEmitter();
      req.destroy = () => { req.destroyed = true; };
      req.setTimeout = () => req;
      req.end = () => queueMicrotask(() => {
        const response = Readable.from([Buffer.from(sample)]);
        response.statusCode = 200;
        response.headers = { 'content-type': 'text/html; charset=utf-8' };
        receive(response);
      });
      return req;
    },
  };
  const simulation = { commitments: { enabled: true }, reminders: { enabled: false }, nightQuiet: { enabled: false } };
  const { h } = await fixture(t, {
    Date,
    readPagePreview: input => readPagePreview(input, net),
  }, { config: { simulation } });
  h.setSnowlumaConnected(true);
  const db = h.getOutbox().db;
  const library = () => db.all("SELECT value FROM meta WHERE key GLOB 'whale-reading:*'");
  let seq = 8500;
  const send = async (text, id = ++seq) => {
    t.mock.timers.tick(2100);
    const event = { user_id: 123, self_id: 999, message_id: id, time: Math.floor(Date.now() / 1000),
      message: [{ type: 'text', data: { text } }] };
    await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
    assert.equal(h.calls.prompts.length, 0, 'web data must stay out of the agent');
    return h.calls.sent.at(-1)?.text;
  };
  const url = 'https://arxiv.org/abs/2610.11113v2';
  const propose = async () => {
    const prompt = await send('读网页 ' + url);
    assert.ok(prompt.includes(url));
    const command = prompt.match(/确认读网页 [a-f0-9]{12}/)?.[0];
    assert.ok(command);
    assert.equal(lookups.length, 0);
    assert.equal(requests.length, 0);
    return command;
  };
  await send('读网页 ' + url + '?extra=1');
  const cancelled = await propose();
  await send('取消读网页');
  await send(cancelled);
  const command = await propose();
  const id = ++seq;
  const preview = await send(command, id);
  assert.match(preview, /Vector Reading/);
  assert.match(preview, /Query aggregation/);
  assert.ok(preview.includes('稍后读 ' + url));
  assert.doesNotMatch(preview, /Do not include|<title>/);
  assert.equal(library().length, 0);
  assert.ok(!JSON.stringify(db.all('SELECT payload_json FROM outbox')).includes(command.slice(-12)));
  assert.doesNotMatch(JSON.stringify(db.all('SELECT payload_json FROM outbox')), /Vector Reading|2610\.11113|Query aggregation/);
  await send(command, id);
  await send(command);
  assert.match(await send('稍后读 ' + url), /已收藏/);
  assert.equal(library().length, 1);
  assert.equal(JSON.parse(library()[0].value).link, 'https://arxiv.org/abs/2610.11113');
  assert.deepEqual(lookups, ['arxiv.org']);
  assert.deepEqual(requests, [{ method: 'GET', path: '/abs/2610.11113v2' }]);
  assert.equal(h.getJobQueue().listByDedupePrefix('commitment:').length, 0);
});

// The scope is fixed at boot and checked again at every transport boundary.
test('owner-private installation denies group, forged sender, owner changes and mixed HTTP routes', () => {
  let owner = 100001;
  const make = pin => createPrivateRoute(pin, () => owner);
  for (const pin of [null, false, 0, '0100001', '100001 ', 100002, [owner], Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => make(pin), /私聊限定/);
  }
  const guard = make('100001');
  const event = { message_type: 'private', user_id: owner, sender: { user_id: String(owner) } };
  assert.ok(guard.acceptsEvent(event));
  for (const bad of [null, { ...event, group_id: 123 }, { ...event, message_type: 'group' },
    { ...event, sender: { user_id: 100002 } }, { ...event, user_id: [owner] }]) {
    assert.equal(guard.acceptsEvent(bad), false);
  }
  guard.requireRoute('private', owner);
  guard.requireHttp('send_private_msg', { user_id: owner });
  for (const [action, params] of [['send_group_msg', { group_id: owner }], ['send_msg', { user_id: owner }],
    ['send_private_msg', { user_id: owner, group_id: 0 }], ['send_private_msg', { user_id: 100002 }]]) {
    assert.throws(() => guard.requireHttp(action, params), { code: 'PRIVATE_ROUTE_DENIED', permanent: true });
  }
  assert.throws(() => guard.requireRoute('group', owner));
  owner = 100002;
  for (const id of [100001, owner]) {
    assert.throws(() => guard.requireRoute('private', id));
    assert.equal(guard.acceptsKey('private:' + id), false);
  }
  assert.equal(guard.acceptsEvent(event), false);
  assert.equal(make(undefined).acceptsKey('group:123'), true);
});

test('private delivery can pass blocked backlog without claiming, rewriting or deleting it', async () => {
  const db = openRouteDb({ file: ':memory:', logger: () => {} });
  try {
    let owner = 100001;
    const scope = createPrivateRoute(owner, () => owner);
    const sent = [];
    const box = new RouteOutbox({ db, acceptsKey: scope.acceptsKey, logger: () => {},
      deliver: async payload => { sent.push(payload.text); return { messageId: 432 }; } });
    const add = (key, text) => box.enqueue({ key, kind: 'text', payload: { text } });
    for (let n = 0; n < 35; n++) add('group:123456', 'held-' + n);
    add('private:100002', 'other');
    const held = db.all('SELECT * FROM outbox ORDER BY id');
    const target = add('private:100001', 'owner');
    owner = 100002;
    assert.equal(await box.drainOnce(), 'idle');
    assert.equal(await box._attempt(target.id), 'skipped');
    owner = 100001;
    await box.drainOnce();
    assert.deepEqual(sent, ['owner']);
    assert.equal(box.get(target.id).state, 'sent');
    assert.deepEqual(db.all('SELECT * FROM outbox WHERE id < ? ORDER BY id', target.id), held);
  } finally { db.close(); }
});

test('private route integration blocks live group and retarget attempts before enqueue', async t => {
  const { h, requestRoute } = await fixture(t, {}, { config: { ownerQQ: 123, ownerPrivateTarget: '123' } });
  h.setSnowlumaConnected(true);
  const group = () => requestRoute('/api/send/group', { groupId: '456', message: 'blocked' });
  const owner = () => requestRoute('/api/send/private', { userId: '123', message: 'allowed' }, false);
  assert.equal((await group()).status, 403);
  h.setMode('closed-agent');
  assert.equal((await owner()).status, 200);
  h.cfg.ownerQQ = 456;
  assert.equal((await owner()).status, 403);
  assert.equal((await requestRoute('/api/send/private', { userId: '456', message: 'blocked' }, false)).status, 403);
  const http = h.calls.http.filter(x => x.url.includes('/send_')).map(x => [x.url.split('/').at(-1), x.body.user_id]);
  assert.deepEqual(http, [['send_private_msg', 123]]);
  assert.equal(h.calls.sent.length, 0);
});
