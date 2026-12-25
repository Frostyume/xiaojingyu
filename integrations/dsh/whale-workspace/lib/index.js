import { answerMemory, memoryAccess, receiveMemory, dispatchMemory } from './memory-transport.js';
import { createMemoryModel } from './workspace-dialog-model.js';
import { createDesktopDialog } from './desktop-dialog.js';
import { receiveQuota } from './quota-transport.js';
import { receiveQuiet, receivePause, receiveCompanion } from './quiet-transport.js';
import { receivePreference } from './preference-transport.js';
import { receiveProposal, receiveTrack } from './proposal-transport.js';
import { receiveMail } from './mail-transport.js';
import { createConsoleClient } from './console-transport.js';
import { dialogTransport } from './dialog-transport.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createIdentity, isPublicKey, postRequest, liveDialogTurn, smallFile, validRequest, requestFile, answerFile, maxAge } from './task-link.js';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

export const name = 'whale-workspace';
export const inject = ['connection', 'webServer'];
const channel = '/whale-workspace';
const ttl = 30_000;
const dshIssues = new Set(['refused', 'timeout', 'auth', 'settings', 'mode', 'presets', 'missing', 'unknown']);

function stepTitle(value) {
  return typeof value === 'string' && value.length <= 40 && !!value.trim() &&
    !/\d{6}|\b[0-9a-f]{8}\b|[;；\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/iu.test(value);
}

function approvalFields(row) {
  const keys = Object.keys(row).sort().join(',');
  const base = 'acceptance,count,deadline,expires,first,goal,kind,receipt';
  return keys === base || (keys === base + ',stepTitles' && row.kind === 'weekly' &&
    Array.isArray(row.stepTitles) && row.stepTitles.length >= 2 && row.stepTitles.length <= 5 &&
    row.stepTitles.every(stepTitle));
}

// Only an accepted prefix, the current step and untouched later steps can be shown.
// Redaction may turn distinct titles into the same display text.
function goalSteps(item) {
  if (!Object.hasOwn(item, 'steps')) return null;
  const data = item.steps, invalid = { invalid: true };
  if (item.cadence !== 'weekly' || !Number.isSafeInteger(data?.accepted) ||
      Object.keys(data).sort().join(',') !== 'accepted,items' || !Array.isArray(data.items) ||
      data.items.length < 2 || data.items.length > 5 || data.accepted < 0 || data.accepted > data.items.length) return invalid;
  for (let i = 0; i < data.items.length; i++) {
    const step = data.items[i];
    if (!stepTitle(step?.title) || Object.keys(step).sort().join(',') !== 'state,title') return invalid;
    if (i === data.accepted) {
      if (!['pending', 'review', 'returned'].includes(step.state)) return invalid;
    } else if (step.state !== (i < data.accepted ? 'accepted' : 'pending')) return invalid;
  }
  return data;
}

// An earlier proposal deadline limits this snapshot, never the task grant.
function approvalExpiry(result, now) {
  const data = result.approvals;
  if (!Number.isSafeInteger(data?.at) || data.at <= 0 || data.at > now ||
      !Array.isArray(data.rows) || data.rows.length > 8 ||
      Object.keys(result).sort().join(',') !== 'approvals,readOnly,state,until' ||
      Object.keys(data).sort().join(',') !== 'at,rows') return 0;
  let expiry = result.until;
  for (const row of data.rows) {
    if (!Number.isSafeInteger(row?.expires) || row.expires <= now || row.expires - data.at > 600000 ||
        !approvalFields(row)) return 0;
    expiry = Math.min(expiry, row.expires);
  }
  return expiry;
}

// The bridge supplies calendar dates and times in its own local time zone.
const calendarDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
  new Date(value + 'T00:00:00Z').getUTCDate() === Number(value.slice(-2));
const syncTime = value => typeof value === 'string' && calendarDate(value.slice(0, 10)) &&
  /^ (?:[01]\d|2[0-3]):[0-5]\d$/.test(value.slice(10));
const clockMinute = value => typeof value === 'string' && /^\d\d:[0-5]\d$/.test(value)
  ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : NaN;

// A delegated task reply may carry a short-lived, read-only view of the
// delivery rules. Drop the optional view on protocol drift, keeping the tasks.
function validNotificationPolicy(value, sent, sampled, now) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'at,commitments,life,until' ||
      !Number.isSafeInteger(value.at) || value.at < sent || value.at > sampled ||
      !Number.isSafeInteger(value.until) || value.until <= now || value.until > value.at + ttl ||
      !(value.commitments || value.life)) return false;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  return [value.commitments, value.life].every(row => {
    if (row === null) return true;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const keys = Object.keys(row).sort().join(',');
    if (row.enabled === false) return keys === 'enabled';
    return row.enabled === true && keys === 'active,allDay,enabled,end,start' &&
      typeof row.start === 'string' && clock.test(row.start) && typeof row.end === 'string' && clock.test(row.end) &&
      row.allDay === (row.start === row.end) && typeof row.active === 'boolean' && (!row.allDay || row.active);
  });
}

function validCalendarExpiry(data) {
  return Number.isSafeInteger(data?.at) && data.at > 0 && Number.isSafeInteger(data.expires) &&
    data.expires > data.at && data.expires - data.at <= 300000;
}

function validSlots(data, request) {
  if (!validCalendarExpiry(data) || !['today', 'tomorrow'].includes(data.day) || data.day !== request.day ||
      ![30, 60].includes(data.minutes) || data.minutes !== request.minutes ||
      !Array.isArray(data.rows) || data.rows.length > 3) return false;
  const keys = Object.keys(data).sort().join(',');
  if (data.state === 'unavailable') return keys === 'at,day,expires,minutes,rows,state' && data.rows.length === 0;
  if (data.state !== 'ready' || keys !== 'at,date,day,expires,minutes,rows,state,syncedText' ||
      !calendarDate(data.date) || !syncTime(data.syncedText)) return false;
  let earliest = 9 * 60;
  for (const row of data.rows) {
    if (!row || Object.keys(row).sort().join(',') !== 'end,start') return false;
    const start = clockMinute(row.start), end = clockMinute(row.end);
    if (start < earliest || start % 15 !== 0 || end > 18 * 60 || end - start !== data.minutes) return false;
    earliest = end;
  }
  return true;
}

function validTomorrow(data) {
  if (!validCalendarExpiry(data) || !calendarDate(data.date) ||
      Object.keys(data).sort().join(',') !== 'at,conflictCount,conflicts,date,expires,items,state,syncedText,total' ||
      !Number.isSafeInteger(data.total) || data.total < 0 || !Array.isArray(data.items) ||
      data.items.length !== Math.min(data.total, 3) || !Number.isSafeInteger(data.conflictCount) ||
      data.conflictCount < 0 || data.conflictCount > 540 || !Array.isArray(data.conflicts) ||
      data.conflicts.length !== Math.min(data.conflictCount, 3)) return false;
  const ready = data.state === 'ready';
  if (ready ? !syncTime(data.syncedText) : data.syncedText !== '' || data.conflictCount) return false;
  if (data.state === 'unavailable') return data.total === 0 && data.expires - data.at <= 30000;
  if (!ready && data.state !== 'no_calendar') return false;
  const conflicts = data.conflicts.map(clockMinute);
  if (conflicts.some((n, i) => !(n >= 540 && n < 1080) || (i && n <= conflicts[i - 1]))) return false;
  const seen = new Set();
  let earliest = 540, overdue = false;
  for (const item of data.items) {
    if (!item || Object.keys(item).sort().join(',') !== 'end,id,kind,start,title' ||
        typeof item.id !== 'string' || !/^c_[a-f0-9]{16}$/.test(item.id) || seen.has(item.id) ||
        typeof item.title !== 'string' || !item.title.trim() || item.title.length > 72 ||
        /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(item.title) ||
        !['waiting', 'overdue'].includes(item.kind) || (overdue && item.kind === 'waiting')) return false;
    seen.add(item.id);
    overdue = item.kind === 'overdue';
    if (item.start === '' && item.end === '') continue;
    const start = clockMinute(item.start), end = clockMinute(item.end);
    if (!ready || start < earliest || start % 15 !== 0 || end > 1080 || end - start !== 30 ||
        conflicts.some(n => n >= start && n < end)) return false;
    earliest = end;
  }
  return true;
}

// Keep the launch identity entirely inside this plugin instance. Brief status
// read glitches (single invalid/stale read) keep the session; a real channel
// loss, non-private snapshot or sustained failure breaks continuity at once.
function createMonitor(config) {
  let current, failures = 0, firstFailedAt = 0, lastGood = null;
  const reset = () => { current = undefined; failures = 0; firstFailedAt = 0; lastGood = null; };
  function observe() {
    const now = Date.now();
    let remote, launch;
    const value = readStatus(config, now, (key, instance, pid) => {
      remote = key;
      launch = [instance, pid, key];
    });
    if (value.state === 'snapshot' && remote) {
      failures = 0;
      firstFailedAt = 0;
      const binding = JSON.stringify([...launch, value.taskAccess, value.historyAccess, value.appAccess,
        value.taskReady, value.policyReady]);
      if (current?.binding !== binding || current.at > value.at || current.observed > now) {
        current = { binding, remote, instance: launch[0], id: randomBytes(16).toString('hex') };
      }
      current.taskWritable = value.taskReady === true && value.historyAccess !== true;
      current.at = value.at;
      current.observed = now;
      lastGood = value;
      return value;
    }
    if (value.state !== 'invalid' && value.state !== 'stale') {
      reset();
      return value;
    }
    if (current && lastGood) {
      const remainingMs = Math.min(Number.isFinite(lastGood.remainingMs) ? lastGood.remainingMs : 0,
        ttl - (now - lastGood.at));
      if (!failures) firstFailedAt = now;
      failures += 1;
      if (failures <= 2 && now - firstFailedAt < 10_000 && remainingMs > 2_000) {
        return { ...lastGood, remainingMs };
      }
    }
    reset();
    return value;
  }
  return {
    snapshot() {
      const value = observe();
      return current ? { ...value, bridgeSession: current.id } : value;
    },
    inspect(app, writable) {
      const value = observe();
      return (value.state === 'snapshot' && current &&
        (app ? value.appAccess : value.taskAccess && (!writable || !value.historyAccess))) ? current : null;
    },
  };
}

// Keep each task link inside the DSH permission scope that requested it.
// The browser gets a view, never OS paths, transport keys or QQ identity.
function createTaskHandler(config, ctx, monitor) {
  const dialogs = new WeakMap(), transport = dialogTransport(ctx);
  // A single opt-in return key per live DSH owner connection. Never retain
  // conversation data, the old link, a job, a tool grant or a credential file.
  const returns = new WeakMap();
  const lifetime = new AbortController();
  function discardReturn(connection) {
    const previous = returns.get(connection);
    if (!previous) return;
    previous.historyKey?.fill(0);
    clearTimeout(previous.timer);
    connection.removeEventListener('abort', previous.clear);
    lifetime.signal.removeEventListener('abort', previous.clear);
    returns.delete(connection);
  }
  function rememberReturn(connection, view, link, sync, at) {
    discardReturn(connection);
    const clear = () => discardReturn(connection);
    connection.addEventListener('abort', clear, { once: true });
    lifetime.signal.addEventListener('abort', clear, { once: true });
    const timer = setTimeout(clear, sync.until - at);
    timer.unref?.();
    returns.set(connection, { view, historyKey: link.historyKey, identity: link.identity, remote: link.session.remote,
      instance: link.session.instance, until: sync.until, remaining: sync.remaining, at, timer, clear });
    delete link.historyKey;
  }
  const memories = new WeakMap(), memoryModel = createMemoryModel({ ctx });
  const preferences = new WeakMap(), quietHours = new WeakMap(), quotas = new WeakMap(), pauses = new WeakMap();
  const settings = {
    quiet: { connections: quietHours, receive: receiveQuiet },
    quota: { connections: quotas, receive: receiveQuota },
    pause: { connections: pauses, receive: receivePause },
    companion: { connections: new WeakMap(), receive: receiveCompanion }
  };
  const tasks = new WeakMap(), apps = new WeakMap(), reading = new WeakMap(), mail = new WeakMap(), proposals = new WeakMap(), tracking = new WeakMap();
  // 单邮箱信箱需要串行投递，但排队只占用短窗口；等待超时或取消绝不落盘、不占槽。
  const GATE_WAIT_MS = 4000, GATE_MAX_QUEUE = 64, MAX_VIEWS = 16;
  let gateActive = false;
  const gateWaiters = [];
  function drainGate() {
    while (gateWaiters.length) {
      const next = gateWaiters.shift();
      if (next.grant()) return;
    }
    gateActive = false;
  }
  function makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      drainGate();
    };
  }
  function tryEnterGate(signal) {
    if (signal?.aborted) return { ok: false, code: 'forbidden' };
    if (!gateActive && gateWaiters.length === 0) {
      gateActive = true;
      return { ok: true, release: makeRelease() };
    }
    if (gateWaiters.length >= GATE_MAX_QUEUE) return { ok: false, code: 'busy' };
    return null;
  }
  function queueGate(signal) {
    return new Promise(resolve => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const drop = value => {
        if (settled) return false;
        settled = true;
        const i = gateWaiters.indexOf(item);
        if (i !== -1) gateWaiters.splice(i, 1);
        cleanup();
        resolve(value);
        return true;
      };
      const onAbort = () => drop({ ok: false, code: 'forbidden' });
      const timer = setTimeout(() => drop({ ok: false, code: 'busy' }), GATE_WAIT_MS);
      timer.unref?.();
      const item = { grant: () => drop({ ok: true, release: makeRelease() }) };
      signal?.addEventListener('abort', onAbort, { once: true });
      gateWaiters.push(item);
      if (signal?.aborted) onAbort();
    });
  }
  function forget(signal) {
    discardReturn(signal);
    for (const link of dialogs.get(signal)?.values() || []) transport.forget(link);
    for (const group of [dialogs, memories, preferences, ...Object.values(settings).map(s => s.connections), tasks, apps, reading, mail, proposals, tracking]) group.delete(signal);
  }

  async function requestTask(payload, signal, peer) {
    if (lifetime.signal.aborted) return failure('forbidden');
    const pinned = Object.hasOwn(payload, 'bridgeSession');
    // Older renderers consented to one request only. The two-step disclosure
    // is a host capability, never a parameter of the encrypted bridge protocol.
    let localAnswer = false;
    if (payload.request?.op === 'memoryAsk') {
      const { access, ...request } = payload.request;
      localAnswer = access === 'selected-local-v1' && !!request.mobile;
      if (!pinned || !Object.hasOwn(payload.request, 'access') || (!localAnswer && access !== 'selected-v1')) return failure('bad-request');
      payload = { ...payload, request };
    }
    if (!peer?.signal || !signal || Object.keys(payload).sort().join(',') !== (pinned ? 'bridgeSession,request,view' : 'request,view') ||
        (pinned && (typeof payload.bridgeSession !== 'string' || !/^[a-f0-9]{32}$/.test(payload.bridgeSession))) ||
        typeof payload.view !== 'string' || !/^[a-f0-9]{32}$/.test(payload.view) ||
        !validRequest(payload.request)) return failure('bad-request');
    if (!pinned && (payload.request.collect || ['memoryInbox', 'memoryDraftInbox', 'memoryReply'].includes(payload.request.op))) {
      return failure('bad-request');
    }
    const approvals = payload.request.op === 'approvals';
    const slots = payload.request.op === 'slots';
    const tomorrow = payload.request.op === 'tomorrow';
    const taskQuery = approvals || slots || tomorrow;
    const isApp = !approvals && payload.request.op.startsWith('app');
    const isReading = payload.request.op.startsWith('reading');
    const isDialog = payload.request.op.startsWith('dialog');
    const isMail = payload.request.op.startsWith('mail');
    const isProposal = payload.request.op.startsWith('proposal');
    const track = payload.request.op.startsWith('track');
    // The bare "pause" action belongs to a single task, with a separate grant.
    const setting = /^(quiet|quota|pause|companion)(?:Connect|Read|Save|Close)$/.exec(payload.request.op)?.[1];
    const isPreference = payload.request.op.startsWith('preference');
    const isMemory = payload.request.op.startsWith('memory');
    const connections = setting ? settings[setting].connections : isMemory ? memories : isPreference ? preferences : track ? tracking : isProposal ? proposals : isMail ? mail : isDialog ? dialogs : isReading ? reading : isApp ? apps : tasks;
    const writable = !!setting || isMemory || isPreference || isDialog || isReading || isMail || isProposal || track || taskQuery;
    const connection = peer.signal;
    const aborted = AbortSignal.any([signal, connection, lifetime.signal]);
    const dir = path.join(config.bridgeRoot, 'state');
    const { view, request } = payload;
    const returning = isDialog && ['return', 'continue'].includes(request.recover);
    const connectOp = setting ? setting + 'Connect' : isMemory ? 'memoryConnect' : isPreference ? 'preferenceConnect' : track ? 'trackConnect' : isProposal ? 'proposalConnect' : isMail ? 'mailConnect' : isDialog ? 'dialogConnect' : isReading ? 'readingConnect' : isApp ? 'appConnect' : 'connect';
    const isConnectOp = request.op === connectOp;
    const initialSession = monitor.inspect(isApp, writable);
    // An old screen's first click must not start a challenge on a new bridge.
    if (pinned && payload.bridgeSession !== initialSession?.id) return failure('bridge-changed');
    if (!initialSession) return failure('unavailable');
    if (aborted.aborted) return failure('forbidden');
    let gate = tryEnterGate(aborted);
    // 仅当槽正被占用时才异步排队；空闲快路径保持同步投递语义。
    if (gate === null) gate = await queueGate(aborted);
    if (!gate.ok) return failure(gate.code);
    const releaseGate = gate.release;
    let views, link = null, createdThisRequest = false, completedOk = false;
    const okResult = value => { completedOk = true; return { ok: true, value }; };
    try {
      const session = monitor.inspect(isApp, writable);
      if (pinned && payload.bridgeSession !== session?.id) return failure('bridge-changed');
      if (!session) return failure('unavailable');
      const { remote } = session;
      // Desktop may reuse one authenticated Peer across windows. A request
      // from a second window must not displace a previously granted view.
      const at = Date.now(), nonce = randomBytes(16).toString('hex');
      const ticket = isDialog && returns.get(connection);
      if (ticket && (at < ticket.at || at >= ticket.until)) discardReturn(connection);
      if (returning && (!pinned || !session.taskWritable || !ticket || ticket !== returns.get(connection) ||
          (request.recover === 'continue') !== !!ticket.historyKey ||
          ticket.view !== view || ticket.remote === remote || !session.instance ||
          ticket.instance === session.instance)) return failure('denied');
      if (ticket && ticket.view === view && ['dialogClose', 'dialogSyncOff', 'dialogClear'].includes(request.op)) {
        discardReturn(connection);
      }
      views = connections.get(connection);
      if (!views) {
        views = new Map();
        connections.set(connection, views);
      }
      for (const [id, active] of views) {
        if (active.session !== session || active.created > at || active.until <= at) {
          if (isDialog) transport.forget(active);
          views.delete(id);
          if (id === view && active.session !== session && !returning) return failure('denied');
        }
      }
      link = views.get(view) || null;
      if (link) link.lastUsed = at;
      if (!link && !isConnectOp) return failure('need-connect');
      if (isMemory && link?.collectDraft && !pinned) return failure('denied');
      if (isMemory && !memoryAccess(request, link, at)) {
        // A denied disclosure does not revoke an otherwise valid management grant.
        if (link?.authorized && (request.op === 'memoryAsk' || request.op === 'memoryExport')) {
          return okResult({ state: link.asking ? 'busy' : 'invalid' });
        }
        return failure('denied');
      }
      if (setting) {
        if (!session.taskWritable || (request.op === setting + 'Connect' && link && link.authorized !== true)) return failure('denied');
        if (request.op === setting + 'Save') {
          if (!link?.authorized || link.revision !== request.revision) return failure('denied');
          if (at >= link.visibleUntil) return failure('unavailable');
          // A timed-out write has an unknown outcome. Require an explicit read.
          link.visibleUntil = 0;
        }
      }
      if (isPreference && ((request.op === 'preferenceConnect' && link && link.authorized !== true) ||
          (request.op === 'preferenceSave' && (!link?.authorized || link.revision !== request.revision)))) return failure('denied');
      if (request.op === 'preferenceSave' && at >= link.visibleUntil) return failure('unavailable');
      // A combined grant must originate in a fresh view on this exact bridge.
      if (request.dual === true && link) return failure('denied');
      if ((request.dual === true || link?.dualRequested) && (!pinned || !session.taskWritable)) return failure('denied');
      const continuous = ['dialogSync', 'dialogSyncOff', 'dialogPulse'].includes(request.op);
      if ((continuous || request.taskAccess === true) && (!pinned || link?.authorized !== true || !session.taskWritable)) return failure('denied');
      const inspectDialog = request.op === 'dialogContext' || request.op === 'dialogWatch';
      if ((inspectDialog || (request.op === 'dialogSend' && Object.hasOwn(request, 'revision'))) &&
          link?.authorized !== true) return failure('denied');
      if (track && (!pinned || !session.taskWritable || (request.op === 'trackConnect' && link) ||
          (request.op === 'trackDecide' && (!link?.authorized || request.id !== link.id)))) return failure('denied');
      if (isProposal && request.op === 'proposalDecide' &&
          (!link?.authorized || !link.rows.has(request.id) || at >= link.visibleUntil)) return failure('denied');
      if (isMail && !link?.authorized && !['mailConnect', 'mailRead', 'mailClose'].includes(request.op)) return failure('denied');
      if (taskQuery && !link?.writable) return failure('denied');
      if (!link) {
        if (views.size >= MAX_VIEWS) {
          const candidates = [...views.entries()].filter(([id, candidate]) => id !== view && candidate.authorized !== true)
            .sort((a, b) => (a[1].lastUsed || a[1].created) - (b[1].lastUsed || b[1].created));
          for (const [id, candidate] of candidates) {
            if (views.size < MAX_VIEWS) break;
            if (isDialog) transport.forget(candidate);
            views.delete(id);
          }
        }
        if (views.size >= MAX_VIEWS) return failure('slot-full');
        // The two-minute request can be granted just before expiry.
        link = { session, identity: createIdentity(), created: at, lastUsed: at, until: at + 17 * 60000 };
        if (request.collect === 'draft-v1') link.collectDraft = true;
        if (request.dual === true) link.dualRequested = true;
        if (['once', 'context'].includes(request.recover)) link.allowReturn = true;
        if (['context', 'continue'].includes(request.recover)) {
          link.contextReturn = true;
          link.historyKey = returning ? Buffer.from(ticket.historyKey) : randomBytes(32);
        }
        if (returning) {
          discardReturn(connection); // One attempt, including unknown outcomes.
          link.identity = ticket.identity;
          link.returning = { until: ticket.until, remaining: ticket.remaining };
        }
        views.set(view, link);
        createdThisRequest = true;
      }
      let changed = false;
      const interrupted = () => failure(pinned && changed ? 'bridge-changed' : 'unavailable');
      const bound = () => {
        if (lifetime.signal.aborted || connection.aborted || peer.signal !== connection || peer.principal?.kind !== 'owner') {
          forget(connection);
          return false;
        }
        if (connections.get(connection) !== views) return false;
        if (monitor.inspect(isApp, writable) !== session) changed = true;
        return !changed;
      };
      if (aborted.aborted) return failure('forbidden');
      if (request.op === 'memoryAsk' && !await memoryModel.configured()) {
        return okResult({ state: 'offline' });
      }
      const configured = isDialog && request.op !== 'dialogClose' && !inspectDialog && await transport.configured();
      if (aborted.aborted || !bound() || Date.now() < at || Date.now() - at >= maxAge) {
        return interrupted();
      }
      // An aborted UI poll may already occupy the single mailbox. Wait for
      // the bridge to take that packet, without resending or deleting it.
      // Construct dialogFinish only after the wait to recheck its live proof.
      if (isDialog) {
        const slot = path.join(dir, requestFile);
        const deadline = performance.now() + 2400;
        while (fs.lstatSync(slot, { throwIfNoEntry: false })) {
          if (performance.now() >= deadline) return failure('busy');
          await sleep(80, null, { signal: aborted });
          const now = Date.now();
          if (aborted.aborted || !bound() || now < at || now - at >= maxAge || now >= link.until) return interrupted();
        }
      }
      const body = isDialog ? { ...transport.request(link, request, configured) } : request;
      // Attach only to the sealed handshake, never to a renderer payload.
      if (body.op === 'dialogConnect' && link.contextReturn) {
        if (!link.historyKey) return failure('denied');
        body.historyKey = link.historyKey.toString('hex');
        if (returning) {
          link.historyKey.fill(0);
          delete link.historyKey;
        }
      }
      if (isMemory && !dispatchMemory(body, link, Date.now())) return failure('denied');
      // Once handed off, a timeout is an unknown result. Never retry the decision.
      if (['proposalDecide', 'trackDecide', 'trackClose'].includes(request.op)) views.delete(view);
      // Only the host can request immediate consumption of a mobile question.
      // The renderer cannot supply this wire flag or request a fallback reply.
      const sealedBody = localAnswer ? { ...body, localOnly: true } : body;
      const envelope = link.identity.seal(remote, { at, nonce, body: sealedBody });
      try {
        postRequest(dir, envelope);
      } catch (error) {
        // EEXIST means the packet was never linked. Anything else can
        // include a failure after linking, so do not risk a second handoff.
        if (body.op === 'dialogFinish' && error?.code !== 'EEXIST') transport.forget(link);
        throw error;
      }
      if (body.op === 'dialogFinish') transport.forget(link);
      let last = '';
      while (!aborted.aborted && Date.now() - at < maxAge && Date.now() >= at) {
        await sleep(120, null, { signal: aborted });
        let raw;
        try { raw = smallFile(dir, answerFile, 65536); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (raw === last) continue;
        last = raw;
        const envelope = JSON.parse(raw);
        if (envelope.from !== remote) continue;
        let response;
        try { response = link.identity.open(envelope); } catch { continue; }
        if (response?.nonce !== nonce) continue;
        const now = Date.now();
        if (aborted.aborted || !bound() ||
            !Number.isSafeInteger(response.at) || response.at < at || response.at > now || now - at >= maxAge) {
          return interrupted();
        }
        const result = response.reply;
        if (track) {
          const value = receiveTrack(result, body, link, now, at);
          if (!['pending', 'ready'].includes(value.state)) views.delete(view);
          return okResult(value);
        }
        if (result && Object.hasOwn(result, 'plan')) return failure('unavailable');
        if (setting) {
          const { receive } = settings[setting];
          const value = receive(result, body, link, now, at);
          if (['denied', 'closed', 'busy'].includes(value.state) ||
              (body.op === setting + 'Connect' && !['pending', 'ready'].includes(value.state))) views.delete(view);
          return okResult(value);
        }
        if (result && Object.hasOwn(result, 'blocked') && Object.hasOwn(result, 'outcome')) return failure('unavailable');
        if (result?.rule !== undefined || result?.usage !== undefined || result?.limit !== undefined || result?.paused === true || result?.paused === null) return failure('unavailable');
        if (result?.state === 'watch' && request.op !== 'dialogWatch') return failure('unavailable');
        // Dialog transport must inspect the unmodified reply, including unexpected fields.
        if (!isDialog && result && Object.hasOwn(result, 'notificationPolicy') &&
            (request.op !== 'today' || !session.taskWritable || result.state !== 'ready' ||
             link.taskGrantUntil !== result.until || link.until !== result.until ||
             result.readOnly !== false || !result.today || !validNotificationPolicy(result.notificationPolicy, at, response.at, now))) {
          delete result.notificationPolicy;
        }
        if (isMemory) {
          const value = receiveMemory(result, body, link, now);
          if (value.state === 'reference') {
            // Release the queue slot before waiting for the model so nested reread never deadlocks.
            const live = () => views.get(view) === link && bound();
            const reread = () => requestTask({ ...payload, request: { op: 'memoryRead' } }, signal, peer);
            completedOk = true;
            releaseGate();
            return answerMemory(memoryModel, value, body, link, aborted, live, reread, { localAnswer });
          }
          if (['closed', 'denied', 'unconfigured'].includes(value.state) ||
              (body.op === 'memoryConnect' && (link.collectDraft === true ? value.state !== 'pending' :
                !['pending', 'ready'].includes(value.state)))) views.delete(view);
          return okResult(value);
        }
        if (result.state === 'reference' || result.state === 'export') return failure('unavailable');
        if (isPreference) {
          const value = receivePreference(result, body, link, now);
          if (value.state === 'closed' || value.state === 'denied' ||
              (body.op === 'preferenceConnect' && !['pending', 'ready'].includes(value.state))) views.delete(view);
          return okResult(value);
        }
        if (result.style !== undefined || result.outcome !== undefined) return failure('unavailable');
        if (isProposal) {
          const value = receiveProposal(result, body, link, now, at);
          if (!['pending', 'ready'].includes(value.state)) views.delete(view);
          return okResult(value);
        }
        if (result.proposal !== undefined || result.state === 'decided') return failure('unavailable');
        if (isMail) {
          if (result && typeof result === 'object' && !Array.isArray(result) &&
              Object.keys(result).sort().join(',') === 'code,state' &&
              ((result.state === 'setup' && result.code === 'mail-vault-unconfigured') ||
               (result.state === 'unpaired' && result.code === 'mail-account-unpaired'))) {
            views.delete(view);
            return okResult({ state: result.state, code: result.code });
          }
          const value = receiveMail(result, body, link, now);
          if (['denied', 'closed', 'busy'].includes(value.state)) views.delete(view);
          return okResult(value);
        }
        if (result.mail !== undefined) return failure('unavailable');
        if (isDialog) {
          const previouslyAuthorized = link.authorized;
          const proof = result.inference && liveDialogTurn(dir, link.identity, remote, nonce,
            result.inference.turn, result.inference.until, at);
          const value = transport.receive(result, body, link, now, configured,
            () => views.get(view) === link && bound() && (!proof || proof()));
          if (!previouslyAuthorized && value.state === 'ready') {
            discardReturn(connection);
            if (link.allowReturn) rememberReturn(connection, view, link, value.dialog.sync, now);
          } else if (ticket && ticket === returns.get(connection) && ticket.view === view) {
            if (value.state === 'ready') {
              const sync = value.dialog.sync;
              if (sync?.state !== 'active' || sync.until !== ticket.until || sync.remaining <= 0 ||
                  sync.remaining > ticket.remaining) discardReturn(connection);
              else { ticket.remaining = sync.remaining; ticket.at = now; }
            } else if (['denied', 'closed'].includes(value.state)) discardReturn(connection);
          }
          // The bridge grants one dialog at a time. Retire superseded links
          // only after a verified ready response, never on a new request.
          if (!previouslyAuthorized && value.state === 'ready') {
            for (const [key, previous] of views) {
              if (previous === link || !previous.authorized || previous.session !== session) continue;
              transport.forget(previous);
              views.delete(key);
            }
          }
          if (['denied', 'closed', 'busy'].includes(value.state)) views.delete(view);
          return okResult(value);
        }
        if (result.dialog !== undefined || result.inference !== undefined) return failure('unavailable');
        if (!approvals && result.approvals !== undefined) return failure('unavailable');
        if ((!slots || result.state !== 'ready') && result.slots !== undefined) return failure('unavailable');
        if ((!tomorrow || result.state !== 'ready') && result.tomorrow !== undefined) return failure('unavailable');
        if (taskQuery && result.state === 'pending') return failure('denied');
        if (['closed', 'denied', 'busy'].includes(result.state)) views.delete(view);
        if (result.state === 'ready' || result.state === 'pending') {
          if (!Number.isSafeInteger(result.until) || result.until <= now) return failure('denied');
          if (taskQuery && (result.readOnly !== false || result.until !== link.until)) return failure('denied');
          let expiry = approvals ? approvalExpiry(result, now) : (result.apps?.review?.until ?? result.until);
          if (approvals && !expiry) return failure('unavailable');
          if (slots || tomorrow) {
            const data = result[request.op];
            const keys = slots ? 'readOnly,slots,state,until' : 'readOnly,state,tomorrow,until';
            if (Object.keys(result).sort().join(',') !== keys ||
                !(slots ? validSlots(data, request) : validTomorrow(data)) ||
                data.at < at || data.at > response.at || data.expires <= now) {
              return failure('unavailable');
            }
            expiry = data.expires;
          }
          if (result.state === 'ready') {
            link.until = result.until;
            link.authorized = true;
          }
          if (!isApp && !isReading && !taskQuery) {
            if (result.state === 'ready' && Array.isArray(result.items)) {
              for (const item of result.items) {
                if (Object.hasOwn(item, 'stepTitles')) return failure('unavailable');
                const steps = goalSteps(item);
                if (!steps) continue;
                if (request.op === 'export') return failure('unavailable');
                item.steps = steps;
                if (steps.invalid || steps.accepted !== steps.items.length ||
                    !['active', 'waiting_user', 'waiting_external'].includes(item.status)) {
                  item.actions = (item.actions || []).filter(op => op !== 'complete');
                }
              }
            }
            link.writable = result.state === 'ready' && result.readOnly === false && Array.isArray(result.items);
            // A private policy is visible only after this view read an authorized
            // task list. Refreshing today must never grant or extend that access.
            if (link.writable && request.op === 'list') link.taskGrantUntil = result.until;
            else if (result.state !== 'ready' || result.readOnly !== false ||
                result.until !== link.taskGrantUntil) delete link.taskGrantUntil;
          }
          result.remainingMs = Math.min(result.state === 'pending' ? 120000 : 30000, result.until - now, expiry - now);
        }
        return okResult(result);
      }
      return failure('timeout');
    } catch (error) {
      return failure(error?.code === 'EEXIST' ? 'busy' : 'unavailable');
    } finally {
      if (views && link && views.get(view) === link && !link.authorized &&
          (returning || (createdThisRequest && !completedOk))) {
        if (isDialog) transport.forget(link);
        views.delete(view);
      }
      releaseGate();
    }
  }
  return { requestTask, forget, dispose: () => lifetime.abort() };
}

// Only counts belong in an owner snapshot. Task titles and calendar details
// require a separate dialog grant and never pass through this projection.
function briefCounts(value, published, now) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'at,date,events,overdue,overlaps,reminders,scheduled,total,until,waiting') return null;
  const { at, until, date, total, waiting, overdue, scheduled, events, reminders, overlaps } = value;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (![at, until, total, waiting, overdue, scheduled, reminders].every(count) ||
      at > published || now >= until || until > at + 300000 || waiting + overdue + scheduled !== total ||
      typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) return null;
  const start = new Date(date + 'T00:00:00');
  const day = [start.getFullYear(), String(start.getMonth() + 1).padStart(2, '0'),
    String(start.getDate()).padStart(2, '0')].join('-');
  if (date !== day || at < start.getTime() || until > start.setHours(24, 0, 0, 0)) return null;
  if (!(events === null && overlaps === null) &&
      (!count(events) || !count(overlaps) || overlaps > reminders || (!events && overlaps))) return null;
  return { at, until, date, total, waiting, overdue, scheduled, events, reminders, overlaps };
}

// Project only the bridge supervisor's protocol 2 counters for the public dashboard.
// Never transmit names, account ids, messages, paths, tokens, pid or launch nonce.
export function readWorkspace(config, now = Date.now(), onKey = null) {
  return readStatus(config, now, key => onKey?.(key));
}

function readLockCandidates(dir) {
  let bridge = null;
  let standalone = null;
  let lastError = null;
  let found = false;
  try {
    const raw = smallFile(dir, 'bridge.lock', 32);
    found = true;
    if (/^[1-9]\d*$/.test(raw)) bridge = raw;
  } catch (error) {
    if (error?.code !== 'ENOENT') lastError = error;
  }
  try {
    const raw = smallFile(dir, 'standalone.lock', 512);
    found = true;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        parsed.ownerTag === 'whale-standalone' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      standalone = String(parsed.pid);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) lastError = error;
  }
  if (!found) throw lastError ?? Object.assign(new Error('offline'), { code: 'ENOENT' });
  if (lastError && bridge === null && standalone === null) throw lastError;
  return { bridge, standalone };
}

function readStatus(config, now, onPrivate) {
  const root = config?.bridgeRoot;
  if (!root) return { state: 'unconfigured' };
  if (typeof root !== 'string' || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) return { state: 'invalid' };
  const customStateDir = config?.stateDir;
  if (customStateDir !== undefined && (typeof customStateDir !== 'string' || !path.isAbsolute(customStateDir) || /^[\\/]{2}/.test(customStateDir))) {
    return { state: 'invalid' };
  }
  try {
    const dir = customStateDir || path.join(root, 'state');
    if (!fs.lstatSync(dir).isDirectory()) return { state: 'invalid' };
    const locks1 = readLockCandidates(dir);
    const row = JSON.parse(smallFile(dir, 'runtime-health.json', 16_384));
    const locks2 = readLockCandidates(dir);
    const pidStr = row?.protocol === 2 && Number.isSafeInteger(row.pid) && row.pid > 0 ? String(row.pid) : '';
    const lockMatched = pidStr && (
      (locks1.bridge === pidStr && locks2.bridge === pidStr) ||
      (locks1.standalone === pidStr && locks2.standalone === pidStr)
    );
    if (!lockMatched ||
        typeof row.instance !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(row.instance) ||
        !Number.isSafeInteger(row.startedAt) || !Number.isSafeInteger(row.at) ||
        row.startedAt < 0 || row.at < row.startedAt || row.at > now) return { state: 'invalid' };
    if (now - row.at >= ttl) return { state: 'stale' };
    const bool = value => typeof value === 'boolean' ? value : null;
    // Held requests remain in queued. Flushing counts the unfinished tail of
    // detached batches, not confirmed submissions. Never expose the breakdown by chat.
    const isCount = value => Number.isSafeInteger(value) && value >= 0;
    const held = row.backlog?.held;
    const promptQueue = {};
    if (isCount(row.queued) && isCount(held) && held <= row.queued) {
      promptQueue.waiting = row.queued - held;
      promptQueue.held = held;
    }
    if (isCount(row.flushing)) promptQueue.flushing = row.flushing;
    const counts = row.delegations;
    const fields = ['active', 'awaiting', 'paused', 'blocked', 'completedToday'];
    const delegations = typeof counts?.enabled === 'boolean' && fields.every(key =>
      Number.isSafeInteger(counts[key]) && counts[key] >= 0)
      ? { enabled: counts.enabled, ...Object.fromEntries(fields.map(key => [key, counts[key]])) } : null;
    const agenda = counts?.agenda;
    const dayCounts = day => {
      const keys = ['events', 'reminders', 'overlaps'];
      if (!day || keys.some(k => !Number.isSafeInteger(day[k]) || day[k] < 0) ||
          day.overlaps > day.reminders || (!day.events && day.overlaps)) return null;
      return Object.fromEntries(keys.map(k => [k, day[k]]));
    };
    let remainingMs = ttl - (now - row.at);
    if (delegations?.enabled && Number.isSafeInteger(agenda?.at) && agenda.at >= 0 && agenda.at <= row.at &&
        Number.isSafeInteger(agenda.until) && agenda.until > now && agenda.until <= agenda.at + 86_400_000) {
      const today = dayCounts(agenda.today), tomorrow = dayCounts(agenda.tomorrow);
      if (today && tomorrow) {
        delegations.agenda = { at: agenda.at, today, tomorrow };
        remainingMs = Math.min(remainingMs, agenda.until - now);
      }
    }
    const channelReady = isPublicKey(row.workspacePublic) && row.storage === true && row.stateWritable === true;
    const historyAccess = channelReady && delegations?.enabled === false && row.workspaceTaskHistory === true && row.workspaceTasks === true;
    const taskAccess = historyAccess || (channelReady && delegations?.enabled === true && row.workspaceTasks !== false);
    const appAccess = channelReady && row.workspaceApps === true;
    if (taskAccess && !historyAccess && row.workspaceTasks === true) {
      const brief = briefCounts(counts.brief, row.at, now);
      if (brief) {
        delegations.brief = brief;
        remainingMs = Math.min(remainingMs, brief.until - now);
      }
    }
    if (taskAccess || appAccess) onPrivate(row.workspacePublic, row.instance, row.pid);
    const port = config.consolePort;
    return {
      state: 'snapshot', ...(historyAccess ? { historyAccess: true } : {}), ...(taskAccess ? { taskAccess: true } : {}), ...(appAccess ? { appAccess: true } : {}), delegations, at: row.at, remainingMs,
      receive: ['ok', 'degraded', 'disconnected'].includes(row.receive) ? row.receive : 'unknown',
      qq: bool(row.qq), dsh: bool(row.dsh), storage: bool(row.storage), writable: bool(row.stateWritable),
      ...(row.dsh === false && dshIssues.has(row.dshIssue) ? { dshIssue: row.dshIssue } : {}),
      ...(typeof row.policyReady === 'boolean' ? { policyReady: row.policyReady } : {}),
      // taskAccess retains compatibility with bridges that predate workspaceTasks.
      ...(channelReady && delegations?.enabled === true && row.workspaceTasks === true ? { taskReady: true } : {}),
      ...(row.workspaceAutoConnect === true ? { autoConnect: true } : {}),
      backupError: bool(row.backupError), volatileResult: bool(row.volatileJobResult),
      privateUnverified: bool(row.privateStateUnverified),
      ...(Object.keys(promptQueue).length ? { promptQueue } : {}),
      // 控制台端口只在宿主配置的端口与桥接运行记录一致时提供。
      consolePort: row.console === true && Number.isInteger(port) && port > 0 && port <= 65535 &&
        port === row.consolePort ? port : null,
    };
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'offline' : 'invalid' };
  }
}

function failure(code) {
  return { ok: false, error: { code, message: code, details: {} } };
}

// The opt-in installer links this package to its bridge distribution. Never
// guess from the DSH working directory or search for other installations.
function linkedRoot() {
  try {
    const source = fs.realpathSync(fileURLToPath(import.meta.url));
    const root = path.resolve(path.dirname(source), '../../..');
    if (source === path.join(root, 'plugins/whale-workspace/lib/index.js') &&
        fs.statSync(path.join(root, 'src/bridge.js')).isFile()) return root;
  } catch { /* An independently installed package requires an explicit path. */ }
  return undefined;
}

export function createWorkspaceRpcHost(ctx, config = {}) {
  const bridgeRoot = config.bridgeRoot ?? process.env.XIAOJINGYU_BRIDGE_ROOT ?? linkedRoot();
  const stateDir = config.stateDir;
  const consolePort = config.consolePort ?? Number(process.env.XIAOJINGYU_CONSOLE_PORT);
  const options = { bridgeRoot, ...(stateDir !== undefined ? { stateDir } : {}), consolePort };
  let monitor, tasks, desktop, consoleClient;
  function renew() {
    monitor = createMonitor(options);
    tasks = createTaskHandler(options, ctx, monitor);
    desktop = createDesktopDialog(ctx, bridgeRoot);
    consoleClient = createConsoleClient({
      root: bridgeRoot,
      stateDir,
      port: () => { const value = monitor.snapshot(); return value.state === 'snapshot' ? value.consolePort : null; },
    });
  }
  function dispose() {
    tasks.dispose();
    desktop.dispose();
  }
  function forget(peerSignal) {
    tasks.forget(peerSignal);
    desktop.forget(peerSignal);
  }
  async function handle(endpoint, payload, signal, peer) {
    if (peer?.principal?.kind !== 'owner' || peer?.signal?.aborted) {
      forget(peer?.signal);
      return failure('forbidden');
    }
    if (signal?.aborted) return failure('forbidden');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure('bad-request');
    if (endpoint === 'tasks') return tasks.requestTask(payload, signal, peer);
    if (endpoint === 'desktop') return desktop.request(payload, signal, peer);
    if (endpoint === 'console' || endpoint === 'consoleImage') {
      if (ctx.connection?.isLoopback === false) return failure('forbidden');
      try {
        return { ok: true, value: endpoint === 'console' ? await consoleClient(payload, signal) : await consoleClient.image(payload, signal) };
      } catch (error) { return failure(typeof error?.code === 'string' ? error.code : 'unavailable'); }
    }
    if (endpoint !== 'snapshot' || Object.keys(payload).length !== 0) return failure('bad-request');
    return { ok: true, value: monitor.snapshot() };
  }
  renew();
  return { handle, renew, dispose, forget };
}

export function apply(ctx, config = {}) {
  const host = createWorkspaceRpcHost(ctx, config);
  // Desktop can keep the same owner Peer when its official account signs out.
  // Rotate the private view epoch and bridge binding without reading credentials.
  ctx.on?.('deepseek-account/signed-out', () => {
    host.dispose();
    host.renew();
  });
  ctx.effect?.(() => host.dispose, 'whale-workspace: desktop conversations');
  // Connection owns registration disposal via the invoking Cordis context.
  ctx.connection.rpc.handle(channel, host.handle);
}
