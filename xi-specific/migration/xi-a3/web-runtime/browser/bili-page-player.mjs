// Captures the /x/player/wbi/v2 response the ordinary video page itself sends
// during a normal navigation. Nothing is signed, guessed or re-requested here.

const PLAYER_ORIGIN = 'https://api.bilibili.com';
const PLAYER_PATH = '/x/player/wbi/v2';
const DEFAULT_WAIT_MS = 15_000;
const DEFAULT_MAX_BYTES = 1_500_000;

function safeId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,17}$/.test(value) ? value : null;
}

function endpointUrl(value) {
  if (typeof value !== 'string') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.origin !== PLAYER_ORIGIN || url.pathname !== PLAYER_PATH) return null;
  if (url.username || url.password) return null;
  return url;
}

function singleParam(url, name) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? safeId(values[0]) : null;
}

// Request identity: aid/cid must be single safe decimals equal to the selected
// page; a bvid, if present, must be a single value equal to the same BV.
export function matchPlayerRequest(value, { aid, cid, bvid }) {
  const url = endpointUrl(value);
  if (!url) return null;
  const reqAid = singleParam(url, 'aid');
  const reqCid = singleParam(url, 'cid');
  const reqBvids = url.searchParams.getAll('bvid');
  if (reqBvids.length > 1) return null;
  const reqBvid = reqBvids.length === 1 ? reqBvids[0] : null;
  if (reqAid !== String(aid) || reqCid !== String(cid)) return null;
  if (reqBvid !== null && reqBvid !== bvid) return null;
  return { aid: reqAid, cid: reqCid, bvid: reqBvid };
}

function header(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name);
  return key ? headers[key] : null;
}

// Registers listeners on an already created page, before any navigation.
// Awaits one outcome:
//   { data, http }            matched response with a bounded JSON body
//   { failure, http? }        matched response that cannot be used
//   { cancelled: code }       aborted / page_closed / timeout, or closed by detach
// `closed` settles (never rejects) whenever the observation ends, for callers
// that race it against navigation. detach() removes every listener, timer and
// pending body/header wait, so a late body can never resolve a settled
// observation.
export function watchPlayerResponse(page, { aid, cid, bvid, maxBytes = DEFAULT_MAX_BYTES, timeoutMs = DEFAULT_WAIT_MS, signal } = {}) {
  let settled = false;
  let sawMatch = false;
  const listeners = [];
  let timer = null;
  let cancelPending = () => {};
  const pending = new Promise((_, reject) => {
    cancelPending = (code) => reject(Object.assign(new Error(code), { code }));
  });
  pending.catch(() => {});

  const cleanup = () => {
    clearTimeout(timer);
    for (const [event, handler] of listeners.splice(0)) {
      try { page.off(event, handler); } catch { /* Page already closed. */ }
    }
    signal?.removeEventListener('abort', onAbort);
  };
  let deliver = null;
  const observed = new Promise((resolve) => { deliver = resolve; });
  let closeDeliver = null;
  const closed = new Promise((resolve) => { closeDeliver = resolve; });
  const settle = (code, outcome) => {
    if (settled) return false;
    settled = true;
    cancelPending(code);
    cleanup();
    deliver(outcome);
    if (outcome.cancelled) closeDeliver(outcome);
    else if (code === 'settled') closeDeliver({ cancelled: 'done' });
    return true;
  };

  const onAbort = () => { settle('aborted', { cancelled: 'aborted' }); };
  const onClose = () => { settle('page_closed', { cancelled: 'page_closed' }); };
  const onResponse = (response) => {
    if (settled || sawMatch) return;
    let request = null;
    let requestUrl = null;
    try {
      request = typeof response?.request === 'function' ? response.request() : null;
      requestUrl = typeof request?.url === 'function' ? request.url() : null;
    } catch {
      return;
    }
    if (!matchPlayerRequest(requestUrl, { aid, cid, bvid })) return;
    sawMatch = true;
    Promise.resolve()
      .then(async () => {
        const status = typeof response.status === 'function' ? response.status() : null;
        const finalUrl = typeof response.url === 'function' ? response.url() : null;
        // The final URL must still be the same endpoint with the same identity.
        if (typeof finalUrl !== 'string' || finalUrl !== requestUrl || !matchPlayerRequest(finalUrl, { aid, cid, bvid })) {
          return { failure: 'redirect_refused', http: status };
        }
        if (status === 401) return { failure: 'http_auth_required', http: status };
        if (status === 403) return { failure: 'http_forbidden', http: status };
        if (status === 412 || status === 429) return { failure: 'http_risk_limited', http: status };
        if (status !== 200) return { failure: 'request_failed', http: status };
        let headers = {};
        try {
          if (typeof response.headers === 'function') headers = await Promise.race([response.headers(), pending]);
        } catch {
          headers = {};
        }
        if (settled) return null;
        const declared = Number.parseInt(String(header(headers, 'content-length') ?? ''), 10);
        if (Number.isSafeInteger(declared) && declared > maxBytes) return { failure: 'response_too_large', http: status };
        let bytes;
        try {
          bytes = await Promise.race([Promise.resolve().then(() => response.body()), pending]);
        } catch {
          return settled ? null : { failure: 'request_failed', http: status };
        }
        if (settled) return null;
        const length = bytes?.length;
        if (!bytes || typeof length !== 'number' || !Number.isFinite(length)) return { failure: 'malformed_response', http: status };
        if (length > maxBytes) return { failure: 'response_too_large', http: status };
        let data;
        try {
          data = JSON.parse(Buffer.from(bytes).toString('utf8'));
        } catch {
          return { failure: 'malformed_response', http: status };
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return { failure: 'malformed_response', http: status };
        return { data, http: status };
      })
      .then((outcome) => { if (outcome) settle('settled', outcome); }, () => { settle('settled', { failure: 'request_failed' }); });
  };

  if (signal?.aborted) {
    const result = { cancelled: 'aborted' };
    return { observed: Promise.resolve(result), closed: Promise.resolve(result), detach() { settle('aborted', result); } };
  }
  for (const entry of [['response', onResponse], ['close', onClose]]) {
    listeners.push(entry);
    page.on(...entry);
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  timer = setTimeout(() => { settle('timeout', { cancelled: 'timeout' }); }, timeoutMs);
  timer.unref?.();

  return {
    observed,
    closed,
    detach() { settle('aborted', { cancelled: 'aborted' }); },
  };
}
