// Desktop-source DSH generation.
//
// Creates a DSH-backed askXi generator for the desktop chat panel. Each
// trusted desktop conversation gets its own DSH session under a shared
// workspace. Two turns in the same conversation reuse the session; separate
// owners are isolated into separate sessions.
//
// RPC names, payload shapes, and event ordering follow brain-reference.mjs
// (the reviewed WeChat adapter) exactly: workspace/create -> session/create
// with agentPreset -> eventSubscribe armed BEFORE session/prompt -> turn
// collected from assistant/message text blocks -> turn/end finalizes.
//
// No WeChat adapter is called. No account/peer is invented. Desktop is never
// represented as QQ.

const MAX_PROMPT_CHARS = 32000;
const MAX_REPLY_CHARS = 4000;
const REPOSITORY_PROMPT_CHARS = 160000;
const REPOSITORY_REPLY_CHARS = 150000;
const CANCEL_BUDGET_MS = 5000;

class DesktopDshError extends Error {
  constructor(code) {
    super(code);
    this.name = 'DesktopDshError';
    this.code = code;
  }
}

const fail = (code) => { throw new DesktopDshError(code); };

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function raceAbort(promise, signal, code = 'desktop-dsh-aborted') {
  if (signal?.aborted) return Promise.reject(new DesktopDshError(code));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DesktopDshError(code));
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

const boundedCancel = (promise) => {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), CANCEL_BUDGET_MS);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise).catch(() => undefined), budget]).finally(() => clearTimeout(timer));
};

function renderRecall(items) {
  if (items === undefined || items === null) return '';
  if (!Array.isArray(items) || items.length > 8) fail('desktop-dsh-invalid-recall');
  const blocks = items.map((item) => {
    if (!isPlainObject(item)) fail('desktop-dsh-invalid-recall');
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    const source = typeof item.source === 'string' ? item.source.trim() : '';
    if (!text || text.length > 2000 || !source || source.length > 200 || /[\r\n]/.test(source)) {
      fail('desktop-dsh-invalid-recall');
    }
    return `[相关记忆 来源:${source}] ${text.replaceAll('\r', '').replaceAll('\n', ' ')}`;
  });
  return blocks.length ? `${blocks.join('\n')}\n` : '';
}

function composePrompt({ owner, conversationId, text, recall, repository }) {
  const limit = repository ? REPOSITORY_PROMPT_CHARS : MAX_PROMPT_CHARS;
  const truncated = text.length > limit ? text.slice(0, limit) : text;
  const parts = [
    renderRecall(recall),
    `[渠道:Desktop 桌面][所有者:${owner}][会话:${conversationId}]`,
    truncated,
  ];
  const prompt = parts.join('\n');
  if (repository && prompt.length > limit) fail('desktop-dsh-repository-prompt-too-large');
  return prompt.length > limit ? prompt.slice(0, limit) : prompt;
}

function createTurnTracker({ sessionId, eventSubscribe, maxTurns = 16, maxTurnTextChars = 65536, maxBuffered = 4 } = {}) {
  if (typeof eventSubscribe !== 'function') fail('desktop-dsh-invalid-config');
  const turns = new Map();
  const stale = new Set();
  const buffered = [];
  const waiters = [];
  const readyWaiters = [];
  let ready = false;
  let unsub = null;
  let dead = null;

  const flush = () => {
    while (buffered.length && waiters.length) {
      const done = buffered.shift();
      waiters.shift().resolve(done);
    }
  };
  const rejectAll = (error) => {
    while (waiters.length) waiters.shift().reject(error);
  };

  const handlers = {
    onEvent(frame) {
      if (dead) return;
      if (!isPlainObject(frame)) return;
      if (frame.sessionId !== undefined && frame.sessionId !== sessionId) return;
      const event = isPlainObject(frame.event) ? frame.event : null;
      if (event === null) return;
      const data = isPlainObject(event.data) ? event.data : {};
      if (event.type === 'turn/start' && (Number.isSafeInteger(data.turn) || (typeof data.turn === 'string' && data.turn.length > 0))) {
        if (stale.has(data.turn)) return;
        if (turns.size >= maxTurns) {
          const oldest = turns.keys().next().value;
          turns.delete(oldest);
          stale.add(oldest);
        }
        turns.set(data.turn, { text: '', oversized: false });
        return;
      }
      if (event.type === 'assistant/chunk') return;
      if (event.type === 'assistant/message') {
        const turn = turns.get(data.turn);
        if (!turn) return;
        for (const block of data.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            if (turn.text.length < maxTurnTextChars) turn.text += block.text;
            else turn.oversized = true;
          }
        }
        return;
      }
      if (event.type === 'turn/end') {
        if (stale.has(data.turn)) return;
        const turn = turns.get(data.turn);
        turns.delete(data.turn);
        if (!turn) return;
        if (buffered.length >= maxBuffered) buffered.shift();
        buffered.push({ turn: data.turn, reason: typeof data.reason === 'string' ? data.reason : data.reason?.kind ?? null, text: turn.text, oversized: turn.oversized === true });
        flush();
        return;
      }
    },
    onError(error) {
      if (dead) return;
      dead = error instanceof Error ? error : new DesktopDshError('desktop-dsh-event-stream-error');
      rejectAll(dead);
    },
    onEnd() {
      if (dead) return;
      dead = new DesktopDshError('desktop-dsh-event-stream-ended');
      rejectAll(dead);
    },
    onReady() {
      if (ready) return;
      ready = true;
      while (readyWaiters.length) readyWaiters.shift().resolve();
    },
  };

  try {
    unsub = eventSubscribe({ sessionId }, handlers);
  } catch (error) {
    dead = error instanceof Error ? error : new DesktopDshError('desktop-dsh-event-stream-unavailable');
  }
  if (unsub !== null && unsub !== undefined && typeof unsub !== 'function') fail('desktop-dsh-invalid-event-seam');

  function waitReady(signal) {
    if (dead) return Promise.reject(dead);
    if (ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      readyWaiters.push(waiter);
      const onAbort = () => {
        const index = readyWaiters.indexOf(waiter);
        if (index !== -1) readyWaiters.splice(index, 1);
        reject(new DesktopDshError('desktop-dsh-aborted'));
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      waiter.resolve = (value) => {
        cleanup();
        resolve(value);
      };
    });
  }

  function waitNext(signal) {
    if (buffered.length) return Promise.resolve(buffered.shift());
    if (dead) return Promise.reject(dead);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      waiters.push(waiter);
      const onAbort = () => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new DesktopDshError('desktop-dsh-aborted'));
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      waiter.resolve = (value) => {
        cleanup();
        resolve(value);
      };
    });
  }

  function abandon() {
    for (const id of turns.keys()) stale.add(id);
    turns.clear();
    buffered.length = 0;
    rejectAll(new DesktopDshError('desktop-dsh-aborted'));
  }

  return {
    waitNext,
    waitReady,
    abandon,
    isDead: () => dead !== null,
    deadError: () => dead,
    dispose() {
      try { unsub?.(); } catch { /* best-effort */ }
      dead = dead ?? new DesktopDshError('desktop-dsh-event-stream-disposed');
      rejectAll(dead);
    },
  };
}

function createConversationBrain({
  dshCall, eventSubscribe, clock, presetName, workspaceDir, workspaceTitle,
  existingWorkspaceId, selectModelPayload, sessionKey, requestPrefix,
}) {
  let sessionId = null;
  let tracker = null;
  let stopped = false;
  let generating = false;
  let workspaceIdCache = existingWorkspaceId ?? null;
  const scopes = new Set();

  async function discardSession() {
    const doomed = sessionId;
    sessionId = null;
    if (tracker) {
      const deadTracker = tracker;
      tracker = null;
      deadTracker.dispose();
    }
    if (doomed !== null) {
      await boundedCancel(
        Promise.resolve()
          .then(() => dshCall('session/cancel', { sessionId: doomed }, { signal: undefined }))
          .catch(() => undefined),
      );
      await boundedCancel(
        Promise.resolve()
          .then(() => dshCall('workspace/archiveSession', { sessionId: doomed }, { signal: undefined }))
          .catch(() => undefined),
      );
    }
  }

  async function ensureSession(signal) {
    if (sessionId !== null) return sessionId;
    let workspaceId = workspaceIdCache;
    if (workspaceId === null) {
      const ws = await raceAbort(dshCall('workspace/create', { path: workspaceDir }, { signal }), signal);
      workspaceId = ws?.workspace?.workspaceId ?? ws?.workspaceId ?? null;
      if (typeof workspaceId !== 'string' || workspaceId === '') fail('desktop-dsh-workspace-unavailable');
      workspaceIdCache = workspaceId;
      if (workspaceTitle !== undefined) {
        await raceAbort(dshCall('workspace/rename', { workspaceId, title: workspaceTitle }, { signal }), signal);
      }
    }
    const created = await raceAbort(
      dshCall('session/create', { workspaceId, agentPreset: presetName }, { signal }),
      signal,
    );
    const provisionalId = created?.sessionId ?? created?.session?.sessionId ?? null;
    if (typeof provisionalId !== 'string' || provisionalId === '' || provisionalId.length > 256) fail('desktop-dsh-session-unavailable');
    let provisionalTracker = null;
    try {
      provisionalTracker = createTurnTracker({ sessionId: provisionalId, eventSubscribe });
      if (provisionalTracker.isDead()) throw provisionalTracker.deadError();
      if (selectModelPayload !== undefined) {
        try {
          await raceAbort(dshCall('session/selectModel', { sessionId: provisionalId, ...selectModelPayload }, { signal }), signal);
        } catch (error) {
          throw error instanceof DesktopDshError && error.code === 'desktop-dsh-aborted'
            ? error
            : new DesktopDshError('desktop-dsh-model-selection-failed');
        }
      }
    } catch (error) {
      try { provisionalTracker?.dispose(); } catch { /* best-effort */ }
      await boundedCancel(
        Promise.resolve()
          .then(() => dshCall('workspace/archiveSession', { sessionId: provisionalId }, { signal: undefined }))
          .catch(() => undefined),
      );
      throw error;
    }
    tracker = provisionalTracker;
    sessionId = provisionalId;
    return provisionalId;
  }

  function ensureTracker() {
    if (tracker === null || tracker.isDead()) {
      if (sessionId === null) fail('desktop-dsh-session-unavailable');
      tracker = createTurnTracker({ sessionId, eventSubscribe });
      if (tracker.isDead()) throw tracker.deadError() ?? new DesktopDshError('desktop-dsh-event-stream-unavailable');
    }
    return tracker;
  }

  async function generate({ owner, conversationId, text, history, signal, repository = false } = {}) {
    signal?.throwIfAborted();
    if (stopped) fail('desktop-dsh-stopped');
    if (generating) fail('desktop-dsh-generation-busy');
    generating = true;
    const scope = new AbortController();
    scopes.add(scope);
    const onExternalAbort = () => scope.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (signal?.aborted) scope.abort();
    const requestId = `${requestPrefix}-${clock()}-${Math.floor(Math.random() * 1e9)}`;
    let promptSent = false;
    let turnConsumed = false;
    try {
      const prompt = composePrompt({ owner, conversationId, text, recall: history, repository });
      if (stopped || scope.signal.aborted) fail('desktop-dsh-aborted');
      const session = await ensureSession(scope.signal);
      const activeTracker = ensureTracker();
      await raceAbort(activeTracker.waitReady(scope.signal), scope.signal);
      if (stopped || scope.signal.aborted) fail('desktop-dsh-aborted');
      const wait = activeTracker.waitNext(scope.signal);
      wait.catch(() => {});
      const turn = await raceAbort(
        (async () => {
          promptSent = true;
          await dshCall('session/prompt', { sessionId: session, text: prompt, requestId }, { signal: scope.signal });
          return wait;
        })(),
        scope.signal,
      );
      turnConsumed = true;
      if (stopped) fail('desktop-dsh-stopped');
      if (scope.signal.aborted) fail('desktop-dsh-aborted');
      if (!isPlainObject(turn) || typeof turn.text !== 'string') fail('desktop-dsh-invalid-reply');
      const replyText = turn.text.trim();
      if (replyText === '') return '';
      if (replyText.length > (repository ? REPOSITORY_REPLY_CHARS : MAX_REPLY_CHARS))
        fail('desktop-dsh-reply-too-large');
      return replyText;
    } catch (error) {
      const activeTracker = tracker;
      if (promptSent && !turnConsumed && activeTracker && !stopped) {
        activeTracker.abandon();
        await discardSession();
      } else if (sessionId !== null && !stopped) {
        await boundedCancel(dshCall('session/cancel', { sessionId }, { signal: undefined }));
      }
      throw error;
    } finally {
      scopes.delete(scope);
      signal?.removeEventListener('abort', onExternalAbort);
      generating = false;
      scope.abort();
    }
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    for (const scope of scopes) scope.abort();
    tracker?.dispose();
    if (sessionId !== null) {
      const session = sessionId;
      await boundedCancel(
        Promise.resolve()
          .then(() => dshCall('session/cancel', { sessionId: session }, { signal: undefined }))
          .catch(() => undefined),
      );
    }
  }

  return {
    generate,
    stop,
    status: () => Object.freeze({
      sessionKey,
      hasSession: sessionId !== null,
      stopped,
      generating,
      eventStreamDead: tracker?.isDead() ?? false,
    }),
  };
}

export function createDesktopDshGenerator({
  dshCall,
  eventSubscribe,
  clock = Date.now,
  presetName = 'qq-chat',
  workspaceDir,
  workspaceTitle,
  existingWorkspaceId,
  selectModelPayload,
} = {}) {
  if (typeof dshCall !== 'function') fail('desktop-dsh-invalid-config');
  if (typeof eventSubscribe !== 'function') fail('desktop-dsh-invalid-config');
  if (typeof clock !== 'function') fail('desktop-dsh-invalid-config');
  if (typeof presetName !== 'string' || presetName === '' || presetName.length > 128) fail('desktop-dsh-invalid-config');
  if (existingWorkspaceId === undefined && (typeof workspaceDir !== 'string' || workspaceDir === '' || workspaceDir.length > 1024)) {
    fail('desktop-dsh-invalid-config');
  }
  if (existingWorkspaceId !== undefined && (typeof existingWorkspaceId !== 'string' || existingWorkspaceId === '' || existingWorkspaceId.length > 256)) {
    fail('desktop-dsh-invalid-config');
  }
  if (workspaceTitle !== undefined && (typeof workspaceTitle !== 'string' || workspaceTitle === '' || workspaceTitle.length > 256)) {
    fail('desktop-dsh-invalid-config');
  }
  if (selectModelPayload !== undefined && !isPlainObject(selectModelPayload)) fail('desktop-dsh-invalid-config');

  const conversations = new Map();
  let shutdown;

  function getOrCreateBrain(owner, conversationId) {
    const key = JSON.stringify([owner, conversationId]);
    let brain = conversations.get(key);
    if (!brain) {
      brain = createConversationBrain({
        dshCall, eventSubscribe, clock, presetName, workspaceDir, workspaceTitle,
        existingWorkspaceId, selectModelPayload,
        sessionKey: `desktop:${owner}:${conversationId}`,
        requestPrefix: 'desk',
      });
      conversations.set(key, brain);
    }
    return brain;
  }

  async function askXi({ owner, conversationId, text, history, signal, repository = false } = {}) {
    if (shutdown) fail('desktop-dsh-stopped');
    if (typeof owner !== 'string' || owner.trim() === '') fail('desktop-dsh-invalid-owner');
    if (typeof conversationId !== 'string' || conversationId === '') fail('desktop-dsh-invalid-conversation');
    if (typeof text !== 'string' || text.trim() === '') fail('desktop-dsh-invalid-text');
    const brain = getOrCreateBrain(owner, conversationId);
    return brain.generate({ owner, conversationId, text, history, signal, repository });
  }

  function stopAll() {
    shutdown ??= Promise.resolve().then(async () => {
      await Promise.all(Array.from(conversations.values(), (brain) => brain.stop()));
      conversations.clear();
    });
    return shutdown;
  }

  return Object.freeze({ askXi, stopAll });
}
