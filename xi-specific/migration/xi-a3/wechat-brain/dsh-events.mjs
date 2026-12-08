// Real remote.mux event transport for the WeChat same-Xi brain
// (XI-NIGHT-ZCODE-20261105-05).
//
// This adapts the ACTUAL DSH remote.mux contract from
// upstream/channels/dsh/client.js (read under the authorized scope) — not an
// invented protocol:
//   - connect:  WebSocket <baseUrl>/api/remote.mux with the session cookie
//               (token exchange `GET /?token=...`, redirect manual);
//   - follow:   send {type:'open', streamId, endpoint:'session/follow',
//               payload:{args:{request:{address:{kind:'session',sessionId},
//               maxMessages}}}};
//   - frames:   {type:'item',streamId,value} where value.type === 'event'
//               carries the live session event (value.event); value.type ===
//               'snapshot' is the OPENING HISTORY (projections + records) and
//               is deliberately NOT fed to the consumer — replay/history must
//               never become a fresh reply;
//   - per-stream {type:'end'}: the server reclaimed the follow (archive/idle)
//               → re-subscribe after a delay while the session is still
//               wanted (the client's own reconnect semantics);
//   - per-stream {type:'error',error}: code 'session/not-found' is a
//               permanent unsubscribe; anything else is transient → reconnect;
//   - socket close/error → reconnect with the cookie re-exchanged.
// One consumer per transport instance (one session), so a second QQ listener
// is never created and the QQ collectors are untouched. Auth/call/socket are
// injected so offline tests run the real frame schema with zero credentials
// and zero network. The default socket is the Node global WebSocket.

const FOLLOW_MAX_MESSAGES = 200; // client.js FOLLOW_SNAPSHOT_MESSAGES
const STREAM_RESUBSCRIBE_DELAY_MS = 2000; // client.js's own reconnect delay
const CONNECT_RETRY_BASE_MS = 500;
const CONNECT_RETRY_MAX_MS = 5000;
const AUTH_TIMEOUT_MS = 5000;

class DshEventsError extends Error {
  constructor(code) {
    super(code);
    this.name = 'DshEventsError';
    this.code = code;
  }
}

const fail = (code) => { throw new DshEventsError(code); };

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createRemoteMuxEventTransport({
  baseUrl,
  token,
  // No default fetcher: the caller must inject it, so nothing here can touch
  // the network by accident (offline fixtures inject a synthetic).
  fetcher,
  socketFactory,
  maxMessages = FOLLOW_MAX_MESSAGES,
  streamResubscribeDelayMs = STREAM_RESUBSCRIBE_DELAY_MS,
  connectRetryBaseMs = CONNECT_RETRY_BASE_MS,
  connectRetryMaxMs = CONNECT_RETRY_MAX_MS,
  clock = Date.now,
} = {}) {
  if (typeof baseUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) fail('invalid_config: baseUrl');
  if (typeof token !== 'string' || token === '' || token.length > 512) fail('invalid_config: token');
  if (typeof fetcher !== 'function') fail('invalid_config: fetcher');
  if (typeof socketFactory !== 'function') fail('invalid_config: socketFactory');
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 4096) fail('invalid_config: maxMessages');
  if (!Number.isSafeInteger(streamResubscribeDelayMs) || streamResubscribeDelayMs < 100 || streamResubscribeDelayMs > 60000) fail('invalid_config: streamResubscribeDelayMs');
  if (!Number.isSafeInteger(connectRetryBaseMs) || connectRetryBaseMs < 50 || connectRetryBaseMs > 30000) fail('invalid_config: connectRetryBaseMs');
  if (!Number.isSafeInteger(connectRetryMaxMs) || connectRetryMaxMs < connectRetryBaseMs || connectRetryMaxMs > 120000) fail('invalid_config: connectRetryMaxMs');
  if (typeof clock !== 'function') fail('invalid_config: clock');

  let cookie = null;
  let destroyed = false;
  let active = null; // the single consumer (one session per transport)
  const stats = {
    connects: 0,
    reconnects: 0,
    followOpens: 0,
    events: 0,
    snapshotsIgnored: 0,
    streamEnds: 0,
    streamErrors: 0,
    resubscribes: 0,
    socketCloses: 0,
  };

  async function ensureCookie(signal) {
    if (cookie) return cookie;
    const response = await fetcher(`${baseUrl}/?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(AUTH_TIMEOUT_MS)].filter(Boolean)),
    });
    cookie = response.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    await response.body?.cancel();
    if (!cookie) fail('auth_failed');
    return cookie;
  }

  function schedule(entry, delayMs, reason) {
    if (destroyed || !entry.want || entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (destroyed || !entry.want) return;
      connect(entry, reason);
    }, delayMs);
    entry.timer.unref?.();
  }

  function teardownSocket(entry) {
    if (entry.socket) {
      try {
        entry.socket.close();
      } catch { /* already closing */ }
      entry.socket = null;
    }
    if (entry.streamId) entry.streamId = null;
  }

  function connect(entry, reason) {
    if (destroyed || !entry.want || entry.socket) return;
    if (reason === 'reconnect') stats.reconnects += 1;
    const run = (async () => {
      const cookieValue = await ensureCookie(undefined);
      if (destroyed || !entry.want) return;
      let socket;
      try {
        socket = socketFactory({
          url: `${baseUrl.replace(/^http/, 'ws')}/api/remote.mux`,
          headers: { cookie: cookieValue },
        });
      } catch (error) {
        stats.socketCloses += 1;
        schedule(entry, backoffMs(entry), 'reconnect');
        return;
      }
      if (!isPlainObject(socket) || typeof socket.addEventListener !== 'function' || typeof socket.send !== 'function') {
        fail('invalid_config: socketFactory must return a ws-shaped socket');
      }
      entry.socket = socket;
      entry.streamId = null;
      let socketOpen = false;
      let ended = false;
      const cleanupSocket = () => {
        if (entry.socket === socket) entry.socket = null;
        entry.streamId = null; // one consumer per transport: the id is ours
      };
      const end = () => {
        if (ended) return;
        ended = true;
        cleanupSocket();
        stats.socketCloses += 1;
        // Socket-level disconnection drops the cached cookie: the reconnect
        // re-exchanges it, exactly like the real client's endStream path.
        cookie = null;
        if (entry.want && !destroyed) {
          entry.handlers.onError?.(new DshEventsError('transport_disconnected'));
          schedule(entry, backoffMs(entry), 'reconnect');
        }
      };
      socket.addEventListener('open', () => {
        if (ended || destroyed || !entry.want) return;
        socketOpen = true;
        stats.connects += 1;
        if (reason === 'resubscribe') stats.resubscribes += 1;
        const streamId = `wx-follow-${clock()}-${Math.random().toString(16).slice(2)}`;
        entry.streamId = streamId;
        entry.streamOpen = true;
        stats.followOpens += 1;
        try {
          socket.send(JSON.stringify({
            type: 'open',
            streamId,
            endpoint: 'session/follow',
            payload: { args: { request: { address: { kind: 'session', sessionId: entry.sessionId }, maxMessages } } },
          }));
        } catch {
          entry.streamOpen = false;
          end();
        }
      });
      socket.addEventListener('message', (event) => {
        if (ended || destroyed) return;
        let msg;
        try {
          msg = JSON.parse(typeof event.data === 'string' ? event.data : '');
          if (!isPlainObject(msg) || typeof msg.type !== 'string' || typeof msg.streamId !== 'string') {
            throw new Error('unexpected frame');
          }
        } catch {
          return; // malformed frames are dropped, exactly like the real client
        }
        if (msg.streamId !== entry.streamId) return; // frames for other streams
        if (msg.type === 'item' && isPlainObject(msg.value)) {
          const value = msg.value;
          if (value.type === 'event') {
            stats.events += 1;
            entry.handlers.onEvent({ sessionId: entry.sessionId, event: value.event });
          } else if (value.type === 'snapshot') {
            // Opening history: projections + past records. Never delivered as
            // a live event — history must not become a fresh reply. The
            // snapshot's arrival IS the follow-readiness signal (the real
            // server always opens a follow with it).
            stats.snapshotsIgnored += 1;
            if (!entry.ready) {
              entry.ready = true;
              entry.handlers.onReady?.();
            }
          }
          // $events-style waterfall/emit frames are not part of a follow
          // stream and are ignored here.
          return;
        }
        if (msg.type === 'end') {
          // The server ended this follow (reclaimed/archived/idle cleanup).
          stats.streamEnds += 1;
          entry.streamOpen = false;
          cleanupSocket();
          if (entry.want && !destroyed) {
            // Still wanted → re-subscribe after the real client's delay.
            schedule(entry, streamResubscribeDelayMs, 'resubscribe');
          } else {
            entry.handlers.onEnd?.();
          }
          return;
        }
        if (msg.type === 'error') {
          stats.streamErrors += 1;
          entry.streamOpen = false;
          const code = typeof msg.error?.code === 'string' ? msg.error.code : null;
          if (code === 'session/not-found') {
            // Permanent: the session no longer exists at DSH.
            entry.want = false;
            cleanupSocket();
            entry.handlers.onError?.(new DshEventsError('session_not_found'));
            return;
          }
          // Transient: reconnect (cookie re-exchange happens in connect()).
          schedule(entry, backoffMs(entry), 'reconnect');
          return;
        }
      });
      socket.addEventListener('close', () => {
        if (ended) return;
        socketOpen = false;
        end();
      });
      socket.addEventListener('error', () => {
        if (ended) return;
        end();
      });
    })();
    void run.catch(() => {});
  }

  function backoffMs(entry) {
    const attempt = Math.min(entry.attempts += 1, 16);
    return Math.min(connectRetryMaxMs, connectRetryBaseMs * 2 ** (attempt - 1));
  }

  function subscribe({ sessionId }, handlers) {
    if (destroyed) fail('transport_destroyed');
    if (!isPlainObject(handlers) || typeof handlers.onEvent !== 'function') fail('invalid_seam');
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 256) fail('invalid_seam');
    if (active) fail('session_already_subscribed'); // one consumer per transport/session
    const entry = {
      sessionId,
      handlers: {
        onEvent: (frame) => {
          try {
            handlers.onEvent(frame);
          } catch { /* consumer errors never break the transport */ }
        },
        onError: (error) => {
          try {
            handlers.onError?.(error);
          } catch { /* ignore */ }
        },
        onEnd: () => {
          try {
            handlers.onEnd?.();
          } catch { /* ignore */ }
        },
        onReady: () => {
          try {
            handlers.onReady?.();
          } catch { /* ignore */ }
        },
      },
      want: true,
      socket: null,
      streamId: null,
      streamOpen: false,
      timer: null,
      attempts: 0,
    };
    active = entry;
    connect(entry, 'initial');
    return () => {
      if (active !== entry) return;
      active = null;
      entry.want = false;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      teardownSocket(entry);
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (active) {
      active.want = false;
      if (active.timer) clearTimeout(active.timer);
      teardownSocket(active);
      active = null;
    }
  }

  return Object.freeze({
    subscribe,
    destroy,
    stats: () => Object.freeze({ ...stats }),
  });
}
