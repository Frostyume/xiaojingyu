import { randomUUID } from 'node:crypto';
import { validateProfile } from './profile-validation.mjs';
import {
  normalizeAccountVideo, normalizeSubtitleCursor, normalizeSubtitleTrack, pageSubtitleRows,
  subtitleCursorReasons, videoContentLimits,
} from './bili-video-content.mjs';
import { watchPlayerResponse } from './bili-page-player.mjs';
import { accountActionRaw, normalizeAccountAction, performAccountVideoAction } from './bili-account-actions.mjs';

const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav';
const HOME_URL = 'https://www.bilibili.com/';
const VIEW_URL = 'https://api.bilibili.com/x/web-interface/view';
const NAVIGATION_TIMEOUT_MS = 30_000;
const TEXT_TIMEOUT_MS = 10_000;
const OPERATION_TIMEOUT_MS = 60_000;
const FEED_WAIT_MS = 10_000;
const FEED_POLL_MS = 100;
const MAX_QUEUED = 3;
const CLEANUP_REASON = 'Bilibili browser cleanup is unconfirmed.';
const API_TIMEOUT_MS = videoContentLimits.requestTimeoutMs;
const MAX_API_BYTES = videoContentLimits.maxApiBytes;
const MAX_SUBTITLE_BYTES = videoContentLimits.maxSubtitleBytes;
const SNAPSHOT_TTL_MS = videoContentLimits.subtitleSnapshotTtlMs;
const SUBTITLE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*(?:hdslb\.com|bilibili\.com)$/i;
// Every subtitle track is treated as external text; these are the only reasons
// this reader is allowed to report.
const VIDEO_STATUSES = new Set(['ready', 'no_subtitle', 'subtitle_login_required', 'login_required', 'blocked', 'identity_mismatch',
  'restricted', 'error']);
const VIDEO_REASONS = new Set(['invalid_video_reference', 'subtitle_login_required', 'no_subtitle', 'video_unavailable', 'video_page_unavailable',
  'api_auth_required', 'api_forbidden', 'api_risk_control', 'http_auth_required', 'http_forbidden', 'http_risk_limited', 'redirect_refused',
  'player_response_unavailable', 'player_identity_mismatch',
  'unsafe_subtitle_url', 'subtitle_unavailable', 'malformed_response', 'response_too_large', 'request_failed', 'subtitle_url_missing',
  'operation_failed', 'repeat_after_browser_cleanup_error',
  'invalid_subtitle_offset', 'invalid_subtitle_snapshot', 'subtitle_snapshot_unavailable']);

export class BiliAccountActionNotImplementedError extends Error {
  constructor(action) {
    super(`Bilibili account action is not implemented: ${String(action)}`);
    this.name = 'BiliAccountActionNotImplementedError';
    this.code = 'BILI_ACCOUNT_ACTION_NOT_IMPLEMENTED';
  }
}

function abortError() {
  return new DOMException('Operation aborted.', 'AbortError');
}

function timeoutError() {
  const error = new Error('Bilibili operation timed out.');
  error.code = 'BILI_OPERATION_TIMEOUT';
  return error;
}

function cleanupError() {
  const error = new Error(CLEANUP_REASON);
  error.code = 'BILI_CLEANUP_UNCONFIRMED';
  return error;
}

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : abortError();
}

function combineSignals(signals, controller) {
  const removers = [];
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      controller.abort(signal.reason);
      continue;
    }
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    removers.push(() => signal.removeEventListener('abort', abort));
  }
  return () => removers.forEach((remove) => remove());
}

async function withDeadline(signals, operation, onAbort) {
  const controller = new AbortController();
  let pendingAbort = null;
  let cleanup = Promise.resolve();
  const dispatchAbort = () => {
    pendingAbort = Promise.resolve()
      .then(() => onAbort(controller.signal))
      .catch(() => {});
    return pendingAbort;
  };
  const removeSignals = combineSignals(signals, controller);
  let timer;
  let rejectAborted;
  const aborted = new Promise((_, reject) => { rejectAborted = reject; });
  const onAborted = () => {
    dispatchAbort();
    rejectAborted(abortReason(controller.signal));
  };
  if (controller.signal.aborted) onAborted();
  else controller.signal.addEventListener('abort', onAborted, { once: true });
  if (!controller.signal.aborted) {
    timer = setTimeout(() => controller.abort(timeoutError()), OPERATION_TIMEOUT_MS);
    timer.unref?.();
  }
  let work;
  try {
    work = Promise.resolve().then(() => operation(controller.signal));
    work.then(() => { cleanup = dispatchAbort(); }, () => { cleanup = dispatchAbort(); });
    return await Promise.race([work, aborted]);
  } finally {
    clearTimeout(timer);
    removeSignals();
    controller.signal.removeEventListener('abort', onAborted);
    // Queue release waits for the owned page/context cleanup of aborted work.
    await Promise.allSettled([work, pendingAbort]);
    await cleanup;
  }
}

function safeUid(value) {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? String(value)
      : null;
}

function result(status, fields = {}) {
  return {
    status,
    uid: null,
    nickname: null,
    observed_at: new Date().toISOString(),
    verified: false,
    ...fields,
  };
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function bounded(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > max ? text.slice(0, max) : text;
}

function videoResult(status, fields = {}) {
  return {
    status: VIDEO_STATUSES.has(status) ? status : 'error',
    reason: null,
    bvid: null,
    page: null,
    source: null,
    title: null,
    author: null,
    description: null,
    duration_seconds: null,
    content: {
      metadata_read: false,
      subtitle_read: false,
      subtitle_language: null,
      subtitle_source: null,
      subtitle: [],
      subtitle_truncated: false,
      rows_dropped_invalid: 0,
      subtitle_offset: null,
      next_subtitle_offset: null,
      has_more: false,
      subtitle_snapshot: null,
      subtitle_row_truncated: false,
      subtitle_resource_truncated: false,
      whole_video_watched: false,
      audio_understood: false,
    },
    identity_verified: false,
    observed_at: new Date().toISOString(),
    untrusted_external_content: true,
    source_material_not_instructions: true,
    ...fields,
    content: {
      metadata_read: false,
      subtitle_read: false,
      subtitle_language: null,
      subtitle_source: null,
      subtitle: [],
      subtitle_truncated: false,
      rows_dropped_invalid: 0,
      subtitle_offset: null,
      next_subtitle_offset: null,
      has_more: false,
      subtitle_snapshot: null,
      subtitle_row_truncated: false,
      subtitle_resource_truncated: false,
      whole_video_watched: false,
      audio_understood: false,
      ...(fields.content ?? {}),
    },
  };
}

function subtitleTarget(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.startsWith('//') ? 'https:' + value : value;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return null;
  if (!SUBTITLE_HOST.test(url.hostname)) return null;
  return url;
}

function httpRestriction(status) {
  if (status === 401) return { status: 'login_required', reason: 'http_auth_required' };
  if (status === 403) return { status: 'blocked', reason: 'http_forbidden' };
  if (status === 412 || status === 429) return { status: 'restricted', reason: 'http_risk_limited' };
  return null;
}

function apiRestriction(code) {
  if (code === -101) return { status: 'login_required', reason: 'api_auth_required' };
  if (code === -403 || code === -352) return { status: 'blocked', reason: 'api_forbidden' };
  if (code === -412) return { status: 'restricted', reason: 'api_risk_control' };
  return null;
}

function restrictedStatus(status, reason) {
  if (['redirect_refused', 'response_too_large'].includes(reason)) return 'restricted';
  if (reason === 'http_auth_required') return 'login_required';
  if (reason === 'http_forbidden') return 'blocked';
  if (reason === 'http_risk_limited') return 'restricted';
  return status;
}

function delay(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(wake, milliseconds);
    timer.unref?.();
    signal?.addEventListener('abort', wake, { once: true });
  });
}

async function extractVideoLeads(page) {
  return page.locator('a[href]').evaluateAll((anchors) => {
    // All logic lives inside the callback: it runs in the page, where outer
    // closures are unavailable.
    const durationLine = /^\d{1,3}:\d{2}(?::\d{2})?$/;
    const countLine = /^\d+(?:\.\d+)?[万亿]?$/;
    // The cover anchor overlays play count / danmaku count / duration, e.g.
    // "667.1万\n5.8万\n44:42". That combination is stats, never a title. A
    // single number stays acceptable so short genuine numeric titles survive.
    const isStatsOverlay = (text) => {
      const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
      if (lines.length === 0) return false;
      if (!lines.every((line) => durationLine.test(line) || countLine.test(line))) return false;
      return lines.length >= 2 || durationLine.test(lines[0]);
    };
    const titleCandidate = (value) => {
      const text = typeof value === 'string' ? value.trim() : '';
      if (!text || isStatsOverlay(text)) return null;
      return text.slice(0, 240);
    };
    // Anchors for the same BV appear in cover-first order; the first anchor
    // often carries only stats, so BVs are grouped and each group keeps the
    // first reliable title found on any visible same-BV anchor.
    const groups = new Map();
    for (const anchor of anchors) {
      const style = anchor.ownerDocument.defaultView?.getComputedStyle(anchor);
      const rect = anchor.getBoundingClientRect();
      if (!style || style.display === 'none' || style.visibility === 'hidden' ||
          style.visibility === 'collapse' || Number(style.opacity) === 0 ||
          rect.width <= 0 || rect.height <= 0) continue;
      let url;
      try {
        url = new URL(anchor.getAttribute('href'), 'https://www.bilibili.com/');
      } catch {
        continue;
      }
      const match = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(url.pathname);
      if (url.origin !== 'https://www.bilibili.com' || url.protocol !== 'https:' || !match) continue;
      const bv = match[1];
      if (!groups.has(bv)) groups.set(bv, null);
      if (groups.get(bv)) continue;
      const title = titleCandidate(anchor.getAttribute('title')) ??
        titleCandidate(anchor.getAttribute('aria-label')) ??
        titleCandidate(anchor.innerText);
      if (title) groups.set(bv, title);
    }
    const videos = [];
    for (const [bv, title] of groups) {
      if (!title) continue;
      videos.push({ url: `https://www.bilibili.com/video/${bv}/`, title });
      if (videos.length === 30) break;
    }
    return videos;
  });
}

export class BiliBrowserSession {
  #chromium;
  #profileDir;
  #approvedRoot;
  #expectedUid;
  #now;
  #wait;
  #createPromise = null;
  #context = null;
  #contextOwned = false;
  #closing = false;
  #cleanupUncertain = false;
  #closePromise = null;
  #active = 0;
  #queued = 0;
  #waiters = [];
  #closeController = new AbortController();
  #idlePromise = null;
  #idleResolve = null;
  #resources = new Set();
  #currentPage = null;
  #currentContext = null;
  #operationContext = null;
  #readIdentityVerified = null;
  // The single subtitle continuation snapshot: only opaque fields, bound to the
  // video identity and selected track, dropped on timeline changes.
  #subtitleSnapshot = null;

  constructor({ chromium = null, profileDir, approvedRoot, expectedUid, now = Date.now, wait = delay } = {}) {
    if (typeof expectedUid !== 'string' || !/^[1-9][0-9]*$/.test(expectedUid)) {
      throw new TypeError('expectedUid must be a decimal UID string.');
    }
    this.#chromium = chromium;
    this.#profileDir = profileDir;
    this.#approvedRoot = approvedRoot;
    this.#expectedUid = expectedUid;
    this.#now = now;
    this.#wait = wait;
  }

  async #loadChromium() {
    if (!this.#chromium) {
      const { chromium } = await import('playwright-core');
      if (!chromium || typeof chromium.launchPersistentContext !== 'function') {
        throw new TypeError('A Playwright chromium implementation is required.');
      }
      this.#chromium = chromium;
    }
    return this.#chromium;
  }

  #assertUsable() {
    if (this.#closing) throw abortError();
  }

  #assertOpen(signal) {
    this.#assertUsable();
    if (this.#cleanupUncertain) throw cleanupError();
    if (signal?.aborted) throw abortReason(signal);
  }

  #assertNotAborted(signal) {
    if (signal?.aborted) throw abortReason(signal);
  }

  // Operation-wide stop conditions for reads that must not touch content once
  // the session is closing or the operation was aborted.
  #assertReadable(signal) {
    this.#assertUsable();
    this.#assertNotAborted(signal);
  }

  #track(resource) {
    const entry = { resource, closing: null };
    this.#resources.add(entry);
    return entry;
  }

  async #closeEntry(entry) {
    if (!entry || !this.#resources.has(entry)) return;
    if (!entry.closing) {
      entry.closing = (async () => {
        try {
          await entry.resource.close();
          this.#resources.delete(entry);
        } catch {
          this.#cleanupUncertain = true;
          throw cleanupError();
        }
      })();
    }
    return entry.closing;
  }

  async #closeContext(context) {
    if (!context) return;
    // Closing the browser version invalidates any transcript it produced.
    this.#subtitleSnapshot = null;
    let failure = null;
    for (const entry of [...this.#resources]) {
      if (entry.resource !== context) continue;
      try {
        await this.#closeEntry(entry);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
    if (this.#context === context) {
      this.#context = null;
      this.#contextOwned = false;
      this.#createPromise = null;
    }
  }

  // Abort closes the page and context this operation currently owns. The cached
  // creation is dropped only after context closure is confirmed, so a later
  // queued operation can relaunch normally; a page-only failure keeps it.
  async #abortOwned(signal) {
    if (!signal?.aborted) return;
    const page = this.#currentPage;
    const context = this.#currentContext ?? this.#operationContext ?? this.#context;
    this.#subtitleSnapshot = null;
    this.#currentPage = null;
    this.#currentContext = null;
    this.#operationContext = null;
    if (page) {
      const entry = [...this.#resources].find((candidate) => candidate.resource === page);
      await this.#closeEntry(entry).catch(() => {});
    }
    if (context) {
      try {
        await this.#closeContext(context);
        if (this.#context === context) {
          this.#context = null;
          this.#contextOwned = false;
        }
      } catch {
        throw cleanupError();
      }
      if (this.#createPromise) {
        this.#createPromise = null;
      }
    }
    if (this.#cleanupUncertain) throw cleanupError();
  }

  #getContext() {
    if (this.#closing) throw abortError();
    if (this.#cleanupUncertain) throw cleanupError();
    if (!this.#createPromise) {
      const current = (async () => {
        const profileDir = await validateProfile(this.#profileDir, this.#approvedRoot);
        this.#assertUsable();
        const chromium = await this.#loadChromium();
        this.#assertUsable();
        const context = await chromium.launchPersistentContext(profileDir, {
          channel: 'msedge',
          headless: true,
          timeout: NAVIGATION_TIMEOUT_MS,
        });
        this.#context = context;
        this.#contextOwned = true;
        this.#track(context);
        if (this.#closing) {
          try {
            await this.#closeContext(context);
          } catch {
            throw cleanupError();
          }
          throw abortError();
        }
        return context;
      })();
      this.#createPromise = current;
      current.catch(() => {
        if (this.#createPromise === current) this.#createPromise = null;
      });
    }
    return this.#createPromise;
  }

  async #newPage(context, signal) {
    this.#assertNotAborted(signal);
    const page = await context.newPage();
    const entry = this.#track(page);
    this.#currentPage = page;
    this.#currentContext = context;
    if (this.#closing || signal?.aborted) {
      this.#currentPage = null;
      this.#currentContext = null;
      try {
        await this.#closeEntry(entry);
      } catch {
        throw cleanupError();
      }
      this.#assertNotAborted(signal);
      throw abortError();
    }
    return page;
  }

  async #exclusive(signal, operation) {
    if (this.#closing) throw abortError();
    if (this.#cleanupUncertain) throw cleanupError();
    if (signal?.aborted) throw abortReason(signal);
    if (this.#active > 0 && this.#queued >= MAX_QUEUED) {
      const error = new Error('Bilibili operation queue is full.');
      error.code = 'BILI_QUEUE_FULL';
      throw error;
    }
    let waiter = null;
    if (this.#active > 0) {
      this.#queued += 1;
      await new Promise((resolve, reject) => {
        waiter = { resolve, reject, signal, abort: null };
        waiter.abort = () => {
          const index = this.#waiters.indexOf(waiter);
          if (index < 0) return;
          this.#waiters.splice(index, 1);
          this.#queued -= 1;
          reject(abortReason(signal));
        };
        this.#waiters.push(waiter);
        signal?.addEventListener('abort', waiter.abort, { once: true });
        if (signal?.aborted) waiter.abort();
      });
    }
    if (this.#active === 0) {
      this.#idlePromise = new Promise((resolve) => { this.#idleResolve = resolve; });
    }
    this.#active += 1;
    try {
      this.#assertOpen(signal);
      return await withDeadline([signal, this.#closeController.signal], operation, operationSignal => this.#abortOwned(operationSignal));
    } finally {
      if (waiter) signal?.removeEventListener('abort', waiter.abort);
      this.#operationContext = null;
      this.#active -= 1;
      if (this.#active === 0) {
        this.#idleResolve?.();
        this.#idleResolve = null;
      }
      const next = this.#waiters.shift();
      if (next) {
        this.#queued -= 1;
        next.signal?.removeEventListener('abort', next.abort);
        next.resolve();
      }
    }
  }

  async #readIdentity(signal) {
    // Every identity outcome of this call is recorded; any outcome that is not
    // verified (including a thrown error) retires the subtitle snapshot, so it
    // can never be continued after a failed identity check.
    let verified = false;
    try {
      const context = await this.#getContext();
      this.#assertNotAborted(signal);
      const page = await this.#newPage(context, signal);
      try {
        const response = await page.goto(NAV_URL, {
          waitUntil: 'domcontentloaded',
          timeout: NAVIGATION_TIMEOUT_MS,
        });
        this.#assertNotAborted(signal);
        const status = response?.status();
        if (status === 401 || status === 403) return result('blocked');
        if (status != null && (status < 200 || status >= 300)) return result('error');
        let finalUrl;
        try {
          finalUrl = new URL(page.url());
        } catch {
          return result('error');
        }
        const expectedUrl = new URL(NAV_URL);
        if (finalUrl.origin !== expectedUrl.origin || finalUrl.pathname !== expectedUrl.pathname) {
          return result('error');
        }
        const body = await page.locator('body').innerText({ timeout: TEXT_TIMEOUT_MS });
        this.#assertNotAborted(signal);
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          return result('error');
        }
        if (payload?.code === -101) return result('login_required');
        if (payload?.code !== 0 || payload?.data?.isLogin !== true) return result('error');
        const uid = safeUid(payload.data.mid);
        if (!uid || typeof payload.data.uname !== 'string' || !payload.data.uname.trim()) {
          return result('error');
        }
        const nickname = payload.data.uname.trim();
        if (uid !== this.#expectedUid) return result('identity_mismatch', { uid, nickname });
        verified = true;
        return result('ready', { uid, nickname, verified: true });
      } finally {
        if (this.#currentPage === page) {
          this.#currentPage = null;
          this.#currentContext = null;
        }
        const entry = [...this.#resources].find((candidate) => candidate.resource === page);
        try {
          await this.#closeEntry(entry);
        } catch (error) {
          await this.#closeContext(context).catch(() => {});
          throw error;
        }
      }
    } finally {
      if (!verified) this.#subtitleSnapshot = null;
    }
  }

  async #readFeed(signal, target = new URL(HOME_URL)) {
    const identity = await this.#readIdentity(signal);
    if (!identity.verified) return identity;
    this.#assertNotAborted(signal);
    const context = await this.#getContext();
    this.#assertNotAborted(signal);
    const page = await this.#newPage(context, signal);
    try {
      const response = await page.goto(target.href, {
        waitUntil: 'domcontentloaded',
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      this.#assertNotAborted(signal);
      const status = response?.status();
      if (status === 401 || status === 403) return result('blocked');
      if (status != null && (status < 200 || status >= 300)) return result('error');
      let finalUrl;
      try {
        finalUrl = new URL(page.url());
      } catch {
        return result('error');
      }
      if (finalUrl.origin !== target.origin || finalUrl.pathname !== target.pathname ||
          finalUrl.searchParams.get('keyword') !== target.searchParams.get('keyword')) {
        return result('error');
      }
      const deadline = this.#now() + FEED_WAIT_MS;
      let leads;
      do {
        leads = await extractVideoLeads(page);
        this.#assertNotAborted(signal);
        if (leads.length > 0 || this.#now() >= deadline) break;
        await this.#wait(Math.min(FEED_POLL_MS, Math.max(0, deadline - this.#now())), signal);
      } while (!signal?.aborted);
      return {
        status: leads.length > 0 ? 'ready' : 'not_ready',
        observed_at: new Date().toISOString(),
        source: target.href,
        feed_leads: leads,
      };
    } finally {
      if (this.#currentPage === page) {
        this.#currentPage = null;
        this.#currentContext = null;
      }
      const entry = [...this.#resources].find((candidate) => candidate.resource === page);
      try {
        await this.#closeEntry(entry);
      } catch (error) {
        await this.#closeContext(context).catch(() => {});
        throw error;
      }
    }
  }

  // Bounded GET through the existing context's API request client, which shares
  // the dedicated profile cookie jar. No redirects, retries or extra contexts.
  // Playwright buffers the whole body before it is available, so the declared
  // length is only a pre-buffer guard; the actual byte count is checked after.
  async #apiGet(context, href, signal, maxBytes) {
    this.#assertReadable(signal);
    let response;
    try {
      response = await context.request.get(href, {
        failOnStatusCode: false,
        maxRedirects: 0,
        maxRetries: 0,
        timeout: API_TIMEOUT_MS,
      });
    } catch {
      // An abort between get() and the response reaching us cannot hand back a
      // response object; the owned context is closed by #abortOwned.
      this.#assertReadable(signal);
      return { failure: 'request_failed' };
    }
    // From here on the response is owned by this function and always disposed,
    // including an abort raised by the very first readability check.
    try {
      this.#assertReadable(signal);
      const status = typeof response?.status === 'function' ? response.status() : null;
      if (!Number.isSafeInteger(status)) return { failure: 'malformed_response' };
      let finalUrl = null;
      try {
        finalUrl = typeof response?.url === 'function' ? response.url() : null;
      } catch {
        finalUrl = null;
      }
      if (typeof finalUrl !== 'string') return { failure: 'malformed_response', http: status };
      // The final URL must equal the exact requested href, signed query included;
      // a mismatched or 3xx final URL is a refused redirect (no further call).
      if (finalUrl !== href || (status >= 300 && status < 400)) return { failure: 'redirect_refused', http: status };
      const restricted = httpRestriction(status);
      if (restricted) return { failure: restricted.reason, http: status };
      if (status !== 200) return { failure: 'request_failed', http: status };
      const headers = typeof response.headers === 'function' ? response.headers() : {};
      const declared = Number.parseInt(headers?.['content-length'] ?? '', 10);
      if (Number.isSafeInteger(declared) && declared > maxBytes) return { failure: 'response_too_large', http: status };
      const bytes = await response.body();
      this.#assertReadable(signal);
      const length = bytes?.length;
      if (!bytes || typeof length !== 'number' || !Number.isFinite(length)) return { failure: 'malformed_response', http: status };
      if (length > maxBytes) return { failure: 'response_too_large', http: status };
      return { status, bytes };
    } catch {
      // Re-raises abort/cleanup so the caller stops; otherwise a request failure.
      this.#assertReadable(signal);
      return { failure: 'request_failed' };
    } finally {
      if (response && typeof response.dispose === 'function') {
        try { await response.dispose(); } catch { /* Context closure still cleans it. */ }
      }
    }
  }

  async #apiJson(context, href, signal, maxBytes) {
    const response = await this.#apiGet(context, href, signal, maxBytes);
    if (response.failure) return response;
    try {
      const text = Buffer.from(response.bytes).toString('utf8');
      return { data: JSON.parse(text) };
    } catch {
      return { failure: 'malformed_response', http: response.status };
    }
  }

  // Opens one owned page on the session context, registers the player
  // observation before navigating to the canonical video URL, and lets the
  // ordinary page produce /x/player/wbi/v2 itself. Never clicks, signs or
  // re-requests that endpoint.
  async #pagePlayer(context, reference, selected, signal) {
    const page = await this.#newPage(context, signal);
    let observation = null;
    try {
      observation = watchPlayerResponse(page, {
        aid: selected.aid,
        cid: selected.cid,
        bvid: reference.bvid,
        maxBytes: MAX_API_BYTES,
        timeoutMs: API_TIMEOUT_MS,
        signal,
      });
      // Navigation never outlives the session's abort/close. A page response
      // may settle before goto() resolves, so both run concurrently.
      let navigation = null;
      let navigationFailure = null;
      const navigating = Promise.resolve()
        .then(() => page.goto(reference.canonical_url, {
          waitUntil: 'domcontentloaded',
          timeout: NAVIGATION_TIMEOUT_MS,
        }))
        .then((value) => { navigation = value; }, () => { navigationFailure = true; });
      await Promise.race([navigating, observation.observed, observation.closed]);
      this.#assertReadable(signal);
      const observed = await Promise.race([observation.observed, observation.closed]);
      // Abort, close and timeout win over any page status.
      if (observed.cancelled) return observed;
      if (navigationFailure) return { cancelled: 'navigation_failed' };
      const status = typeof navigation?.status === 'function' ? navigation.status() : null;
      // A context cancelled by close may hand back a stale successful body; the
      // session stop conditions are checked again after the await.
      this.#assertReadable(signal);
      if (Number.isSafeInteger(status) && (status < 200 || status >= 400)) {
        return { failure: status === 401 ? 'http_auth_required' : status === 403 ? 'http_forbidden' : 'request_failed' };
      }
      if (observed.failure) return observed;
      const data = observed.data;
      const envelope = data && typeof data === 'object' ? data : null;
      const body = envelope?.code === 0 && envelope.data && typeof envelope.data === 'object' ? envelope.data : null;
      if (!envelope || typeof envelope.code !== 'number' || !Number.isSafeInteger(envelope.code)) {
        return Number.isSafeInteger(observed.http) && observed.http !== 200
          ? { failure: observed.http === 401 ? 'http_auth_required' : observed.http === 403 ? 'http_forbidden' : 'request_failed' }
          : { failure: 'malformed_response' };
      }
      // The body identity is authoritative and is never filled in from the
      // request. A non-zero code without a body is decided below.
      if (!body) {
        return envelope.code === 0 ? { mismatch: true } : { data: envelope };
      }
      const bodyAid = positiveInteger(body.aid);
      const bodyCid = positiveInteger(body.cid);
      if (bodyAid !== selected.aid || bodyCid !== selected.cid || body.bvid !== reference.bvid) {
        return { mismatch: true };
      }
      return { data: envelope };
    } finally {
      observation?.detach();
      if (this.#currentPage === page) {
        this.#currentPage = null;
        this.#currentContext = null;
      }
      const entry = [...this.#resources].find((candidate) => candidate.resource === page);
      try {
        await this.#closeEntry(entry);
      } catch (error) {
        await this.#closeContext(context).catch(() => {});
        throw error;
      }
    }
  }

  // Serves one page from the single snapshot. The snapshot is re-verified as
  // live under this operation, bound to the requested video/page and selected
  // track; it is never repaired by a new download. Callers only reach this
  // after #readIdentity verified the account for this same operation.
  #readSubtitlePage(reference, cursor, base, signal) {
    this.#assertReadable(signal);
    const snapshot = this.#subtitleSnapshot;
    if (!snapshot || snapshot.token !== cursor.snapshot || snapshot.bvid !== reference.bvid || snapshot.page !== reference.page) {
      return videoResult('error', { ...base, reason: 'subtitle_snapshot_unavailable' });
    }
    // Identity was re-verified by this operation; an expired snapshot never
    // resurrects through pause/resume or an interrupted operation.
    const created = snapshot.created;
    if (!this.#readIdentityVerified || !Number.isFinite(created) || this.#now() - created >= SNAPSHOT_TTL_MS || this.#now() < created) {
      this.#subtitleSnapshot = null;
      return videoResult('error', { ...base, reason: 'subtitle_snapshot_unavailable' });
    }
    const total = snapshot.rows.length;
    if (cursor.offset >= total) {
      return videoResult('error', { ...base, reason: 'invalid_subtitle_offset' });
    }
    const page = pageSubtitleRows(snapshot.rows, cursor.offset);
    if (page.rows.length === 0) {
      return videoResult('error', { ...base, reason: 'operation_failed' });
    }
    return this.#subtitleReadyVideo(reference, base, snapshot, {
      offset: cursor.offset, page: page.rows, next: page.next, token: snapshot.token,
    });
  }

  // Shared ready shape for the first page and every continuation page.
  #subtitleReadyVideo(reference, base, snapshot, page) {
    const hasMore = page.next !== null;
    return videoResult('ready', {
      ...base,
      content: {
        metadata_read: true,
        subtitle_read: true,
        subtitle_language: snapshot.language,
        subtitle_source: snapshot.source,
        subtitle: page.page,
        subtitle_truncated: snapshot.truncated,
        rows_dropped_invalid: snapshot.dropped,
        subtitle_offset: page.offset,
        next_subtitle_offset: page.next,
        has_more: hasMore,
        subtitle_snapshot: page.token,
        subtitle_row_truncated: snapshot.rowTruncated,
        subtitle_resource_truncated: snapshot.resourceTruncated,
      },
      title: snapshot.metadata.title,
      author: snapshot.metadata.author,
      description: snapshot.metadata.description,
      duration_seconds: snapshot.metadata.duration_seconds,
    });
  }

  async #readVideo(reference, cursor, signal) {
    const continuation = cursor.snapshot !== null;
    // A new first read replaces any previous snapshot before identity is even
    // checked (inside the exclusive operation, never while merely queued).
    if (!continuation) this.#subtitleSnapshot = null;
    const identity = await this.#readIdentity(signal);
    this.#readIdentityVerified = identity.verified === true;
    this.#assertReadable(signal);
    const base = {
      bvid: reference.bvid,
      page: reference.page,
      source: reference.canonical_url,
      identity_verified: identity.verified === true,
    };
    // Identity failure always answers with its real status (also for a
    // continuation) and has already retired the snapshot in #readIdentity.
    if (!identity.verified) {
      // Expired, wrong-UID and blocked identities stop before any content request.
      const status = ['login_required', 'blocked', 'identity_mismatch'].includes(identity.status) ? identity.status : 'error';
      return videoResult(status, base);
    }
    if (continuation) {
      this.#assertReadable(signal);
      return this.#readSubtitlePage(reference, cursor, base, signal);
    }
    const context = await this.#getContext();
    this.#assertReadable(signal);
    this.#operationContext = context;
    const view = await this.#apiJson(context, `${VIEW_URL}?bvid=${encodeURIComponent(reference.bvid)}`, signal, MAX_API_BYTES);
    if (view.failure) return videoResult(restrictedStatus('error', view.failure), { ...base, reason: view.failure });
    const viewCode = view.data?.code;
    if (viewCode !== 0) {
      const restricted = apiRestriction(viewCode);
      return restricted
        ? videoResult(restricted.status, { ...base, reason: restricted.reason })
        : videoResult('error', { ...base, reason: 'video_unavailable' });
    }
    const data = view.data?.data;
    if (!data || typeof data !== 'object' || data.bvid !== reference.bvid) {
      return videoResult('error', { ...base, reason: 'malformed_response' });
    }
    const aid = positiveInteger(data.aid);
    const pages = data.pages;
    const selected = Array.isArray(pages) ? pages[reference.page - 1] : undefined;
    const cid = positiveInteger(selected?.cid);
    if (!aid || !selected || typeof selected !== 'object' || !cid) {
      return videoResult('error', { ...base, reason: 'video_page_unavailable' });
    }
    const duration = typeof selected.duration === 'number' && Number.isFinite(selected.duration) && selected.duration >= 0
      && selected.duration <= 86_400 * 366 ? selected.duration : null;
    const metadata = {
      title: bounded(data.title, 300) || null,
      author: bounded(data.owner?.name, 200) || null,
      description: bounded(data.desc, 2_000),
      duration_seconds: duration,
    };
    const content = { metadata_read: true };
    this.#assertReadable(signal);
    const player = await this.#pagePlayer(context, reference, { aid, cid }, signal);
    if (player.cancelled) {
      this.#assertReadable(signal);
      return videoResult('error', { ...base, ...metadata, content, reason: 'player_response_unavailable' });
    }
    if (player.failure) {
      const status = restrictedStatus('error', player.failure);
      const reason = player.failure === 'request_failed' ? 'player_response_unavailable' : player.failure;
      return videoResult(status, { ...base, ...metadata, content, reason });
    }
    if (player.mismatch) {
      return videoResult('error', { ...base, ...metadata, content, reason: 'player_identity_mismatch' });
    }
    const playerCode = player.data?.code;
    if (playerCode !== 0) {
      const restricted = apiRestriction(playerCode);
      return restricted
        ? videoResult(restricted.status, { ...base, ...metadata, content, reason: restricted.reason })
        : videoResult('error', { ...base, ...metadata, content, reason: 'subtitle_unavailable' });
    }
    // Authoritative shape: { code: 0, data: { need_login_subtitle, subtitle: { subtitles } } }.
    // Identity was already verified above, so a login request here is about the
    // subtitle track only, never proof that the account identity expired.
    const playerData = player.data?.data;
    const subtitle = playerData?.subtitle;
    const needLogin = playerData?.need_login_subtitle === true || subtitle?.need_login_subtitle === true;
    if (needLogin) {
      return videoResult('subtitle_login_required', { ...base, ...metadata, content, reason: 'subtitle_login_required' });
    }
    // Absence is only an explicit array; a missing or non-array subtitle field is
    // a malformed response, never "no subtitles".
    const listed = subtitle && typeof subtitle === 'object' ? subtitle.subtitles : undefined;
    if (!Array.isArray(listed)) {
      return videoResult('error', { ...base, ...metadata, content, reason: 'malformed_response' });
    }
    if (listed.length === 0) {
      return videoResult('no_subtitle', { ...base, ...metadata, content, reason: 'no_subtitle' });
    }
    // Tracks that exist but carry no usable URL are a failure, not an absence.
    const tracks = listed.filter(track => track && typeof track === 'object' && typeof track.subtitle_url === 'string' && track.subtitle_url);
    if (tracks.length === 0) {
      return videoResult('error', { ...base, ...metadata, content, reason: 'subtitle_url_missing' });
    }
    // At most one platform-supplied track is fetched, through the same context.
    const chosen = tracks.find(track => typeof track.lan === 'string' && /^zh/i.test(track.lan)) ?? tracks[0];
    const target = subtitleTarget(chosen.subtitle_url);
    if (!target) {
      return videoResult('error', { ...base, ...metadata, content, reason: 'unsafe_subtitle_url' });
    }
    const language = bounded(chosen.lan, 32) || null;
    const withTrack = { ...base, ...metadata, content: { ...content, subtitle_language: language, subtitle_source: 'platform_subtitle_track' } };
    const transcript = await this.#apiGet(context, target.href, signal, MAX_SUBTITLE_BYTES);
    if (transcript.failure) {
      return videoResult(restrictedStatus('error', transcript.failure), { ...withTrack, reason: transcript.failure });
    }
    let track;
    try {
      track = JSON.parse(Buffer.from(transcript.bytes).toString('utf8'));
    } catch {
      // Retains metadata/subtitle flags without ever claiming a subtitle read.
      return videoResult('error', { ...withTrack, reason: 'malformed_response' });
    }
    if (!track || typeof track !== 'object' || !Array.isArray(track.body)) {
      return videoResult('error', { ...withTrack, reason: 'malformed_response' });
    }
    const normalized = normalizeSubtitleTrack(track);
    if (normalized.rows.length === 0) {
      return videoResult('error', { ...withTrack, reason: 'malformed_response' });
    }
    this.#assertReadable(signal);
    const token = randomUUID();
    const created = this.#now();
    const snapshot = Object.freeze({
      token,
      bvid: reference.bvid,
      page: reference.page,
      aid,
      cid,
      trackIndex: listed.indexOf(chosen),
      language,
      source: 'platform_subtitle_track',
      created,
      rows: Object.freeze(normalized.rows),
      dropped: normalized.dropped,
      rowTruncated: normalized.rowTruncated,
      resourceTruncated: normalized.resourceTruncated,
      truncated: normalized.rowTruncated || normalized.resourceTruncated || normalized.dropped > 0,
      metadata: Object.freeze({ ...metadata }),
    });
    const first = pageSubtitleRows(snapshot.rows, 0);
    // Committed only after every check passed, so an aborted read stores nothing.
    this.#subtitleSnapshot = snapshot;
    return this.#subtitleReadyVideo(reference, base, snapshot, { offset: 0, page: first.rows, next: first.next, token });
  }

  async readVideo(args) {
    // A null/non-object argument still yields explicit invalid_* reasons rather
    // than a caught failure.
    const { video, page, subtitle_offset: subtitleOffset, subtitle_snapshot: subtitleSnapshot, signal } = args && typeof args === 'object' ? args : {};
    // Reference parsing and cursor checks happen before any queue, launch or request.
    let reference;
    try {
      reference = normalizeAccountVideo(video, page);
    } catch {
      return videoResult('error', { reason: 'invalid_video_reference', content: { metadata_read: false } });
    }
    const cursor = normalizeSubtitleCursor(subtitleOffset, subtitleSnapshot);
    if (!cursor) {
      const reasons = subtitleCursorReasons(subtitleOffset, subtitleSnapshot);
      return videoResult('error', {
        bvid: reference.bvid,
        page: reference.page,
        source: reference.canonical_url,
        reason: reasons.includes('invalid_subtitle_offset') ? 'invalid_subtitle_offset' : 'invalid_subtitle_snapshot',
      });
    }
    // Records the identity of the current read so an interrupted read can still
    // report that the account was verified before any content request.
    this.#readIdentityVerified = null;
    try {
      return await this.#exclusive(signal, (operationSignal) => this.#readVideo(reference, cursor, operationSignal));
    } catch (error) {
      if (error?.code === 'BILI_QUEUE_FULL' || error?.code === 'BILI_CLEANUP_UNCONFIRMED') throw error;
      if (this.#cleanupUncertain) {
        return videoResult('error', { bvid: reference.bvid, page: reference.page, source: reference.canonical_url, reason: 'repeat_after_browser_cleanup_error' });
      }
      return videoResult('error', {
        bvid: reference.bvid,
        page: reference.page,
        source: reference.canonical_url,
        identity_verified: this.#readIdentityVerified === true,
        reason: 'operation_failed',
      });
    } finally {
      this.#readIdentityVerified = null;
    }
  }

  // One dedicated-account interaction. Identity is verified inside the same
  // exclusive operation before the target page is even opened, and the write
  // receipt preserves an uncertain write when abort/timeout interrupts the
  // operation after a click may have been dispatched.
  async #accountAction(kind, args) {
    const input = args && typeof args === 'object' ? args : {};
    let descriptor;
    try {
      descriptor = normalizeAccountAction(kind, input);
    } catch (error) {
      return accountActionRaw(null, { status: 'error', reason: error?.code ?? 'operation_failed' });
    }
    const receipt = { may_have_written: false };
    let identityVerified = false;
    try {
      return await this.#exclusive(input.signal, async (operationSignal) => {
        const identity = await this.#readIdentity(operationSignal);
        identityVerified = identity.verified === true;
        this.#assertReadable(operationSignal);
        if (!identityVerified) {
          const status = ['login_required', 'blocked', 'identity_mismatch'].includes(identity.status) ? identity.status : 'error';
          return accountActionRaw(descriptor, { status, identity_verified: false });
        }
        const context = await this.#getContext();
        this.#assertReadable(operationSignal);
        this.#operationContext = context;
        const page = await this.#newPage(context, operationSignal);
        try {
          const raw = await performAccountVideoAction(page, descriptor, { signal: operationSignal, receipt });
          return accountActionRaw(descriptor, { ...raw, identity_verified: true });
        } finally {
          if (this.#currentPage === page) {
            this.#currentPage = null;
            this.#currentContext = null;
          }
          const entry = [...this.#resources].find((candidate) => candidate.resource === page);
          try {
            await this.#closeEntry(entry);
          } catch (error) {
            await this.#closeContext(context).catch(() => {});
            throw error;
          }
        }
      });
    } catch (error) {
      if (error?.code === 'BILI_QUEUE_FULL' || error?.code === 'BILI_CLEANUP_UNCONFIRMED') throw error;
      if (receipt.may_have_written) {
        return accountActionRaw(descriptor, {
          status: 'outcome_unknown', reason: 'operation_failed', may_have_written: true, identity_verified: identityVerified,
        });
      }
      if (this.#cleanupUncertain) {
        return accountActionRaw(descriptor, {
          status: 'error', reason: 'repeat_after_browser_cleanup_error', identity_verified: identityVerified,
        });
      }
      const aborted = error?.name === 'AbortError' || error?.code === 'BILI_OPERATION_TIMEOUT';
      return accountActionRaw(descriptor, {
        status: aborted ? 'aborted' : 'error',
        reason: aborted ? (error?.code === 'BILI_OPERATION_TIMEOUT' ? 'operation_timeout' : 'aborted') : 'operation_failed',
        identity_verified: identityVerified,
      });
    }
  }

  async accountState(args = {}) {
    return this.#accountAction('state', args);
  }

  async accountLike(args = {}) {
    return this.#accountAction('like', args);
  }

  async accountFavorite(args = {}) {
    return this.#accountAction('favorite', args);
  }

  async perform(action) {
    const kind = action && typeof action === 'object' ? action.kind : action;
    if (kind === 'account_state') return this.accountState(action);
    if (kind === 'account_like') return this.accountLike(action);
    if (kind === 'account_favorite') return this.accountFavorite(action);
    throw new BiliAccountActionNotImplementedError(action?.kind ?? action);
  }

  async verifyIdentity({ signal } = {}) {
    try {
      return await this.#exclusive(signal, (operationSignal) => this.#readIdentity(operationSignal));
    } catch (error) {
      if (error?.code === 'BILI_QUEUE_FULL' || error?.code === 'BILI_CLEANUP_UNCONFIRMED') throw error;
      return result('error');
    }
  }

  async browseHome({ signal } = {}) {
    try {
      return await this.#exclusive(signal, (operationSignal) => this.#readFeed(operationSignal));
    } catch (error) {
      if (error?.code === 'BILI_QUEUE_FULL' || error?.code === 'BILI_CLEANUP_UNCONFIRMED') throw error;
      return result('error');
    }
  }

  async searchVideos({ topic, signal } = {}) {
    if (typeof topic !== 'string' || !topic.trim() || topic.length > 90) return result('error');
    const target = new URL('https://search.bilibili.com/video');
    target.searchParams.set('keyword', topic.trim());
    try {
      return await this.#exclusive(signal, active => this.#readFeed(active, target));
    } catch (error) {
      if (error?.code === 'BILI_QUEUE_FULL' || error?.code === 'BILI_CLEANUP_UNCONFIRMED') throw error;
      return result('error');
    }
  }

  async verifySession(options) {
    const identity = await this.verifyIdentity(options);
    if (!identity.verified) return identity;
    return { status: 'ready', uid: identity.uid, nickname: identity.nickname };
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#subtitleSnapshot = null;
    this.#closeController.abort(abortError());
    for (const waiter of this.#waiters.splice(0)) {
      this.#queued -= 1;
      waiter.signal?.removeEventListener('abort', waiter.abort);
      waiter.reject(abortError());
    }
    this.#closePromise = (async () => {
      if (this.#active > 0) await this.#idlePromise;
      const creation = this.#createPromise;
      if (creation) {
        try {
          await creation;
        } catch (error) {
          if (error?.code === 'BILI_CLEANUP_UNCONFIRMED') throw error;
        }
      }
      let failure = null;
      for (const entry of [...this.#resources]) {
        try {
          await this.#closeEntry(entry);
        } catch (error) {
          failure ??= error;
        }
      }
      this.#context = null;
      this.#contextOwned = false;
      if (failure || this.#cleanupUncertain || this.#resources.size > 0) throw cleanupError();
    })();
    return this.#closePromise;
  }
}

export function createBiliBrowserSession(options) {
  return new BiliBrowserSession(options);
}
