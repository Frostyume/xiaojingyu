import { BiliBrowserSession } from './browser/bili-browser-session.mjs';
import {
  ACCOUNT_ACTION_REASONS, ACCOUNT_ACTION_STATUSES, normalizeAccountAction,
} from './browser/bili-account-actions.mjs';
import {
  boundedSubtitleTime, isSnapshotToken, normalizeAccountVideo, normalizeSubtitleCursor, subtitleCursorReasons, videoContentLimits,
} from './browser/bili-video-content.mjs';

function fail(code) { return Object.assign(new Error(code), { code }); }

const VERIFY_STATUSES = new Set(['ready', 'login_required', 'blocked', 'error', 'identity_mismatch']);
const UID = /^[1-9]\d{0,19}$/;
const NICKNAME_MAX = 200;
const VIDEO_STATUSES = new Set(['ready', 'no_subtitle', 'subtitle_login_required', 'login_required', 'blocked', 'identity_mismatch',
  'restricted', 'error', 'unavailable']);
const VIDEO_REASONS = new Set(['invalid_video_reference', 'subtitle_login_required', 'no_subtitle', 'video_unavailable', 'video_page_unavailable',
  'api_auth_required', 'api_forbidden', 'api_risk_control', 'http_auth_required', 'http_forbidden', 'http_risk_limited', 'redirect_refused',
  'player_response_unavailable', 'player_identity_mismatch',
  'unsafe_subtitle_url', 'subtitle_unavailable', 'subtitle_url_missing', 'malformed_response', 'response_too_large', 'request_failed',
  'operation_failed', 'repeat_after_browser_cleanup_error', 'BILI_BROWSER_NOT_CONFIGURED', 'BILI_BROWSER_READ_VIDEO_UNAVAILABLE',
  'invalid_subtitle_offset', 'invalid_subtitle_snapshot', 'subtitle_snapshot_unavailable']);
// Terminal identity observations where no content request was made.
const IDENTITY_STATUSES = new Set(['unavailable', 'identity_mismatch', 'login_required', 'blocked']);
const SUBTITLE_SOURCES = new Set(['platform_subtitle_track']);
const BV = /^BV[1-9A-HJ-NP-Za-km-z]{10}$/;

function text(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function observedAt(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && !Number.isNaN(Date.parse(value))
    ? value : null;
}

function shapeVerify(raw) {
  const status = VERIFY_STATUSES.has(raw?.status) ? raw.status : 'error';
  return {
    status,
    uid: typeof raw?.uid === 'string' && UID.test(raw.uid) ? raw.uid : null,
    nickname: text(raw?.nickname, NICKNAME_MAX),
    observed_at: observedAt(raw?.observed_at),
    verified: status === 'ready' && raw?.verified === true,
  };
}

function shapeHome(raw, source = 'https://www.bilibili.com/') {
  const leads = Array.isArray(raw?.feed_leads) ? raw.feed_leads : [];
  return {
    ok: raw?.status === 'ready',
    status: ['ready','not_ready','login_required','blocked','error','identity_mismatch'].includes(raw?.status) ? raw.status : 'error',
    source,
    observed_at: observedAt(raw?.observed_at),
    feed_leads: leads.slice(0, 30).flatMap(lead => {
      const title = text(lead?.title, 240), url = text(lead?.url, 2048);
      return title && url && /^https:\/\/www\.bilibili\.com\/video\/BV[0-9A-Za-z]{10}\/$/.test(url) ? [{ title, url }] : [];
    }),
    untrusted_external_content: true,
    source_material_not_instructions: true,
  };
}

const boundedTime = boundedSubtitleTime;
const MAX_TRANSCRIPT_ROWS = videoContentLimits.maxTranscriptRows;
const MAX_TRANSCRIPT_CHARS = videoContentLimits.maxTranscriptChars;
const MAX_ROW_CHARS = videoContentLimits.maxRowChars;

// Rows are never split: a row that overflows the remaining character budget is
// an overlong page (not successful), a page row cap is an incomplete tail. The
// caller compares the result with the declared cursor to catch any loss.
function boundedRows(rows) {
  if (!Array.isArray(rows)) return { rows: [], truncated: false, overlong: false, resourceCap: false };
  const out = [];
  let chars = 0, truncated = false, overlong = false, resourceCap = false;
  for (const row of rows) {
    const text = typeof row?.text === 'string' ? row.text : null;
    if (!text || !text.trim() || text.length > MAX_ROW_CHARS || !boundedTime(row?.from) || !boundedTime(row?.to) || row.to < row.from) {
      truncated = true;
      continue;
    }
    if (out.length >= MAX_TRANSCRIPT_ROWS) { truncated = true; resourceCap = true; break; }
    if (chars + text.length > MAX_TRANSCRIPT_CHARS) { truncated = true; overlong = true; break; }
    chars += text.length;
    out.push({ from: row.from, to: row.to, text });
  }
  return { rows: out, truncated, overlong, resourceCap };
}

const CURSOR_FIELDS = ['subtitle_offset', 'next_subtitle_offset', 'has_more', 'subtitle_snapshot'];

// The raw four cursor fields, validated exactly as the session contract states.
// A continuation request must echo the requested token and offset; a first read
// is either fully legacy (no cursor fields at all) or a complete cursor where a
// real pagination has a valid token and coherent offsets. Partial fields, wrong
// types or any incoherence return null: the page cannot be reported ready.
function pageCursor(rawContent, requestedOffset, requestedSnapshot, continuation) {
  const present = CURSOR_FIELDS.filter(field => Object.hasOwn(rawContent, field));
  if (present.length === 0) return continuation ? null : { legacy: true };
  if (present.length !== CURSOR_FIELDS.length) return null;
  const offset = rawContent.subtitle_offset;
  const next = rawContent.next_subtitle_offset;
  const hasMore = rawContent.has_more;
  const snapshot = rawContent.subtitle_snapshot;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset !== requestedOffset) return null;
  if (typeof hasMore !== 'boolean' || !isSnapshotToken(snapshot)) return null;
  if (hasMore) {
    if (!Number.isSafeInteger(next) || next <= offset) return null;
  } else if (next !== null) return null;
  if (continuation && snapshot !== requestedSnapshot) return null;
  return { offset, next, hasMore, snapshot };
}

// Positive allowlist plus coherence: unknown, private or raw fields never
// survive, and a raw result is only reported as ok/ready+subtitle_read when it
// is identity-verified, bound to the requested source, and carries metadata
// plus a valid bounded transcript. Everything else degrades safely.
function shapeVideo(raw, fallback = {}, request = undefined) {
  const requestedBvid = typeof fallback.bvid === 'string' && BV.test(fallback.bvid) ? fallback.bvid : null;
  const requestedPage = Number.isSafeInteger(fallback.page) && fallback.page >= 1 && fallback.page <= 100 ? fallback.page : null;
  const requested = requestedBvid && requestedPage
    ? 'https://www.bilibili.com/video/' + requestedBvid + '/' + (requestedPage !== 1 ? '?p=' + requestedPage : '')
    : null;
  const bvid = typeof raw?.bvid === 'string' && BV.test(raw.bvid) && (!requestedBvid || raw.bvid === requestedBvid) ? raw.bvid : requestedBvid;
  const page = Number.isSafeInteger(raw?.page) && raw.page >= 1 && raw.page <= 100 && (!requestedPage || raw.page === requestedPage) ? raw.page
    : requestedPage;
  // A raw result naming a different video or page than the one requested is not
  // coherent with this call, whatever content it claims.
  const identityConflict = (typeof raw?.bvid === 'string' && requestedBvid && raw.bvid !== requestedBvid)
    || (Number.isSafeInteger(raw?.page) && requestedPage && raw.page !== requestedPage);
  const canonical = bvid && page ? 'https://www.bilibili.com/video/' + bvid + '/' + (page !== 1 ? '?p=' + page : '') : null;
  const sourceBound = canonical !== null && requested !== null && canonical === requested;
  const verified = raw?.identity_verified === true;
  const rawContent = raw?.content && typeof raw.content === 'object' ? raw.content : {};
  const claimed = VIDEO_STATUSES.has(raw?.status) ? raw.status : 'error';
  let status = claimed;
  // Identity statuses are truthful observations whatever the content state;
  // content statuses require a verified identity bound to the requested input.
  if (!IDENTITY_STATUSES.has(claimed) && !(verified && sourceBound && !identityConflict)) status = 'error';
  const metadataRead = status !== 'error' && rawContent.metadata_read === true;
  const title = text(raw?.title, 300), author = text(raw?.author, 200), description = text(raw?.description, 2_000);
  const duration = boundedTime(raw?.duration_seconds) ? raw.duration_seconds : null;
  const completeMetadata = metadataRead && title !== null && author !== null && duration !== null;
  const continuation = request !== undefined && request.subtitle_snapshot !== undefined;
  const requestedOffset = request === undefined ? 0 : (request.subtitle_offset ?? 0);
  let transcript = { rows: [], truncated: false, overlong: false, resourceCap: false };
  if (status === 'ready' && rawContent.subtitle_read === true && completeMetadata && SUBTITLE_SOURCES.has(rawContent.subtitle_source)) {
    transcript = boundedRows(rawContent.subtitle);
  }
  let subtitleRead = status === 'ready' && rawContent.subtitle_read === true && completeMetadata && transcript.rows.length > 0;
  // Cursor coherence is decided from the raw four fields only. Any loss while
  // shaping a paginated page (filtered/clipped rows, row or char budget) or any
  // incoherent cursor means the page cannot be continued, so it is not ready.
  let cursor = subtitleRead ? pageCursor(rawContent, requestedOffset, request ? request.subtitle_snapshot : undefined, continuation) : null;
  if (cursor && !cursor.legacy
      && (cursor.offset + transcript.rows.length > videoContentLimits.maxSnapshotRows
        || cursor.hasMore && (cursor.offset + transcript.rows.length !== cursor.next || cursor.next > videoContentLimits.maxSnapshotRows))) {
    cursor = null;
  }
  if (subtitleRead && (!cursor
      || !cursor.legacy && (transcript.truncated || transcript.overlong || transcript.resourceCap))) {
    subtitleRead = false;
    cursor = null;
  }
  if (status === 'ready' && !subtitleRead) {
    // A "ready" claim without a usable, continuable transcript is not
    // successful content: it becomes an explicit malformed response.
    status = 'error';
  }
  const dropped = Number.isSafeInteger(rawContent.rows_dropped_invalid) && rawContent.rows_dropped_invalid >= 0
    ? Math.min(rawContent.rows_dropped_invalid, 100_000) : 0;
  if (status === 'error') subtitleRead = false;
  return {
    ok: status === 'ready',
    status,
    reason: VIDEO_REASONS.has(raw?.reason) ? raw.reason : status === 'error' ? 'malformed_response' : null,
    source: sourceBound ? canonical : requested,
    bvid,
    page,
    observed_at: observedAt(raw?.observed_at),
    verified_identity: verified,
    metadata_read: metadataRead,
    title: metadataRead ? title : null,
    author: metadataRead ? author : null,
    description: metadataRead ? description ?? '' : '',
    duration_seconds: metadataRead ? duration : null,
    subtitle_read: subtitleRead,
    subtitle_language: subtitleRead ? text(rawContent.subtitle_language, 32) : null,
    subtitle_source: subtitleRead && SUBTITLE_SOURCES.has(rawContent.subtitle_source) ? rawContent.subtitle_source : null,
    subtitle: subtitleRead ? transcript.rows : [],
    subtitle_truncated: subtitleRead && (transcript.truncated || rawContent.subtitle_truncated === true),
    subtitle_rows_dropped_invalid: subtitleRead ? dropped : 0,
    subtitle_offset: subtitleRead && !cursor.legacy ? cursor.offset : null,
    next_subtitle_offset: subtitleRead && !cursor.legacy ? cursor.next : null,
    has_more: subtitleRead && !cursor.legacy ? cursor.hasMore : false,
    subtitle_snapshot: subtitleRead && !cursor.legacy ? cursor.snapshot : null,
    subtitle_row_truncated: subtitleRead ? rawContent.subtitle_row_truncated === true : false,
    subtitle_resource_truncated: subtitleRead && (rawContent.subtitle_resource_truncated === true || transcript.resourceCap),
    whole_video_watched: false,
    audio_understood: false,
    untrusted_external_content: true,
    source_material_not_instructions: true,
  };
}

// The requested reference is normalized offline before any session exists, so
// identity-only outcomes still bind their source to exactly what was asked for.
function requestedReference(args) {
  try {
    return normalizeAccountVideo(args?.video, args?.page);
  } catch {
    return null;
  }
}

const ACCOUNT_SESSION_METHODS = Object.freeze({ account_state: 'accountState', account_like: 'accountLike', account_favorite: 'accountFavorite' });

// Positive allowlist plus coherence: only the account action statuses, reasons
// and observed/desired fields survive, and may_have_written is reported only
// for an outcome_unknown receipt. UID, profile, cookies and raw DOM never do.
function shapeAccountAction(raw, descriptor) {
  const status = ACCOUNT_ACTION_STATUSES.has(raw?.status) ? raw.status : 'error';
  const ok = status === 'ready' || status === 'already_set' || status === 'changed';
  const reference = descriptor?.reference ?? null;
  const collections = Array.isArray(raw?.collections)
    ? raw.collections.slice(0, 100).flatMap(entry => typeof entry?.name === 'string' && entry.name.length <= 100
      && typeof entry?.selected === 'boolean' ? [{ name: entry.name, selected: entry.selected }] : [])
    : null;
  const observed = {
    like: typeof raw?.like === 'boolean' ? raw.like : null,
    favorite: typeof raw?.favorite === 'boolean' ? raw.favorite : null,
    collections,
  };
  return {
    ok,
    status,
    reason: ACCOUNT_ACTION_REASONS.has(raw?.reason) ? raw.reason : status === 'error' ? 'operation_failed' : null,
    source: reference ? reference.canonical_url : null,
    bvid: reference?.bvid ?? null,
    page: reference?.page ?? null,
    observed,
    ...(descriptor?.kind === 'favorite' ? {
      observed_collection_selected: typeof raw?.collection_selected === 'boolean' ? raw.collection_selected : null,
    } : {}),
    desired: descriptor?.kind === 'like'
      ? { like: descriptor.enabled }
      : descriptor?.kind === 'favorite' ? { collection: descriptor.collection, enabled: descriptor.enabled } : null,
    changed: status === 'changed' && raw?.changed === true,
    may_have_written: status === 'outcome_unknown' && raw?.may_have_written === true,
    verified_identity: raw?.identity_verified === true,
    observed_at: new Date().toISOString(),
    untrusted_external_content: true,
    source_material_not_instructions: true,
  };
}

export function createBiliBrowserService({ root, profileDir, expectedUid, sessionFactory, maxPending = 8 } = {}) {
  if (typeof root !== 'string' || typeof profileDir !== 'string' || !UID.test(expectedUid ?? '')) throw fail('BILI_BROWSER_CONFIGURATION_INVALID');
  if (sessionFactory !== undefined && typeof sessionFactory !== 'function') throw fail('BILI_BROWSER_SESSION_FACTORY_INVALID');
  if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 32) throw fail('BILI_BROWSER_PENDING_LIMIT_INVALID');
  // Session construction is synchronous by contract.
  const makeSession = sessionFactory ?? (options => new BiliBrowserSession(options));
  let session = null, paused = false, closed = false, generation = 0;
  let lastIdentity = null, uncertainty = null, pausePromise = null, pauseConfirmed = false, resumePromise = null, closePromise = null;
  const pending = new Set();

  function status() {
    return {
      configured: true,
      browser_configured: true,
      paused,
      closed,
      pending_operations: pending.size,
      identity: lastIdentity ? { ...lastIdentity } : null,
      identity_is_last_observed: true,
      current_identity_claimed: false,
      close_uncertain: uncertainty !== null,
      ...(uncertainty ? { uncertainty } : {}),
      source_material_not_instructions: true,
      untrusted_external_content: true,
    };
  }

  function track(operation) {
    if (pending.size >= maxPending) throw fail('BILI_BROWSER_BUSY');
    const job = operation();
    pending.add(job);
    job.finally(() => pending.delete(job)).catch(() => {});
    return job;
  }

  // Dedicated-account interactions. Arguments are validated offline before any
  // session exists, the caller's abort signal and the current generation are
  // carried into the operation, and an uncertain write receipt survives even a
  // pause/close that invalidates every other result.
  async function accountOperate(kind, args) {
    let descriptor;
    try {
      descriptor = normalizeAccountAction(kind.replace('account_', ''), args);
    } catch (error) {
      return shapeAccountAction({ status: 'error', reason: error?.code }, null);
    }
    if (args.signal !== undefined && !(args.signal instanceof AbortSignal)) {
      return shapeAccountAction({ status: 'error', reason: 'invalid_action' }, descriptor);
    }
    const ownGeneration = generation;
    const owned = session ??= makeSession({ profileDir, approvedRoot: root, expectedUid });
    const method = ACCOUNT_SESSION_METHODS[kind];
    if (typeof owned[method] !== 'function') {
      return shapeAccountAction({ status: 'unsupported', reason: 'BILI_BROWSER_ACCOUNT_ACTIONS_UNAVAILABLE' }, descriptor);
    }
    const sessionArgs = {
      video: args.video,
      ...(args.page !== undefined ? { page: args.page } : {}),
      ...(kind !== 'account_state' ? { enabled: args.enabled } : {}),
      ...(kind === 'account_favorite' ? { collection: args.collection } : {}),
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
    };
    const raw = await track(() => owned[method](sessionArgs));
    const shaped = shapeAccountAction(raw, descriptor);
    if (closed || paused || generation !== ownGeneration || session !== owned) {
      if (shaped.may_have_written) return shaped;
      throw fail('BILI_BROWSER_RESULT_DISCARDED');
    }
    return shaped;
  }

  async function operate(kind, input = {}) {
    const args = input && typeof input === 'object' ? input : {};
    if (closed) throw fail('BILI_BROWSER_CLOSED');
    if (paused || pausePromise) throw fail('BILI_BROWSER_PAUSED');
    if (uncertainty) throw fail('BILI_BROWSER_CLOSE_UNCERTAIN');
    if (resumePromise) await resumePromise;
    if (closed) throw fail('BILI_BROWSER_CLOSED');
    if (paused || pausePromise) throw fail('BILI_BROWSER_PAUSED');
    if (ACCOUNT_SESSION_METHODS[kind]) return accountOperate(kind, args);
    // Only the public video/page selection and the optional subtitle cursor
    // cross into the session, checked offline before a session can exist.
    const videoArgs = kind === 'video' ? {
      video: args.video,
      page: args.page,
      ...(args.subtitle_offset !== undefined ? { subtitle_offset: args.subtitle_offset } : {}),
      ...(args.subtitle_snapshot !== undefined ? { subtitle_snapshot: args.subtitle_snapshot } : {}),
    } : {};
    const reference = kind === 'video' ? requestedReference(args) : null;
    const fallback = reference ?? videoArgs;
    const cursorArgs = kind === 'video' && (args.subtitle_offset !== undefined || args.subtitle_snapshot !== undefined);
    if (cursorArgs && !normalizeSubtitleCursor(args.subtitle_offset, args.subtitle_snapshot)) {
      const reasons = subtitleCursorReasons(args.subtitle_offset, args.subtitle_snapshot);
      return shapeVideo({
        status: 'error',
        bvid: reference?.bvid ?? null,
        page: reference?.page ?? null,
        reason: reasons.includes('invalid_subtitle_offset') ? 'invalid_subtitle_offset' : 'invalid_subtitle_snapshot',
      }, fallback);
    }
    const ownGeneration = generation;
    const owned = session ??= makeSession({ profileDir, approvedRoot: root, expectedUid });
    // A legacy injected session without a video reader is explicitly
    // unconfigured for this tool (safe unavailable contract), not a generic
    // failure. No channel is opened: an injected session's close is its owner's.
    if (kind === 'video' && typeof owned.readVideo !== 'function') {
      const raw = { status: 'unavailable', reason: 'BILI_BROWSER_NOT_CONFIGURED' };
      // The injected session channel is not ours to close; the next operation
      // re-checks the same injected dependency.
      return shapeVideo(raw, fallback);
    }
    if (kind === 'search' && typeof owned.searchVideos !== 'function') {
      return { status: 'unavailable', feed_leads: [] };
    }
    const raw = await track(() => kind === 'verify'
      ? owned.verifyIdentity({ signal: undefined })
      : kind === 'video'
        ? owned.readVideo(videoArgs)
        : kind === 'search'
          ? owned.searchVideos({ topic: args.topic })
          : owned.browseHome({ signal: undefined }));
    if (closed || paused || generation !== ownGeneration || session !== owned) throw fail('BILI_BROWSER_RESULT_DISCARDED');
    if (kind === 'video') {
      if (raw?.identity_verified === true) {
        lastIdentity = { status: 'ready', verified: true, uid: expectedUid, nickname: lastIdentity?.nickname ?? null, observed_at: observedAt(raw?.observed_at) };
      }
      return shapeVideo(raw, fallback, cursorArgs ? args : undefined);
    }
    if (kind === 'search') {
      const target = new URL('https://search.bilibili.com/video');
      target.searchParams.set('keyword', args.topic.trim());
      return shapeHome(raw, target.href);
    }
    if (kind === 'home') return shapeHome(raw);
    const result = shapeVerify(raw);
    if (!result.verified) result.status = result.status === 'ready' ? 'error' : result.status;
    // Only a ready+verified observation is compared to the trusted uid. Other
    // statuses are truthful observations and are returned, never thrown.
    if (result.status === 'ready' && result.uid !== expectedUid) {
      lastIdentity = { ...result, status: 'identity_mismatch', verified: false };
      return { ...lastIdentity };
    }
    lastIdentity = { ...result };
    return result;
  }

  function confirmPause() {
    const owned = session;
    session = null;
    return Promise.resolve()
      .then(() => owned?.close())
      .then(() => Promise.allSettled([...pending]));
  }

  function pause() {
    if (closePromise) return Promise.reject(fail('BILI_BROWSER_CLOSED'));
    if (uncertainty) return Promise.reject(fail('BILI_BROWSER_CLOSE_UNCERTAIN'));
    if (pausePromise) return pausePromise;
    paused = true;
    pauseConfirmed = false;
    generation += 1;
    pausePromise = (async () => {
      try {
        await confirmPause();
        pauseConfirmed = true;
      } catch (caught) {
        uncertainty = typeof caught?.code === 'string' ? caught.code : 'BILI_BROWSER_CLOSE_UNCERTAIN';
        await Promise.allSettled([...pending]);
        throw fail('BILI_BROWSER_CLOSE_UNCERTAIN');
      }
    })();
    return pausePromise;
  }

  async function resume() {
    if (closed) throw fail('BILI_BROWSER_CLOSED');
    if (uncertainty) throw fail('BILI_BROWSER_CLOSE_UNCERTAIN');
    if (resumePromise) return resumePromise;
    resumePromise = (async () => {
      if (pausePromise) await pausePromise;
      if (closed) throw fail('BILI_BROWSER_CLOSED');
      if (uncertainty) throw fail('BILI_BROWSER_CLOSE_UNCERTAIN');
      if (!pauseConfirmed || session || pending.size) throw fail('BILI_BROWSER_PAUSE_NOT_CONFIRMED');
      paused = false;
      pauseConfirmed = false;
      pausePromise = null;
      generation += 1;
      return status();
    })();
    try { return await resumePromise; }
    finally { resumePromise = null; }
  }

  return Object.freeze({
    status,
    verify: () => operate('verify'),
    home: () => operate('home'),
    search: topic => operate('search', { topic }),
    readVideo: (args = {}) => operate('video', args),
    accountState: (args = {}) => operate('account_state', args),
    accountLike: (args = {}) => operate('account_like', args),
    accountFavorite: (args = {}) => operate('account_favorite', args),
    pause,
    resume,
    trustedProfile() {
      if (!paused || !pauseConfirmed || closed || uncertainty || session || pending.size) throw fail('BILI_BROWSER_PAUSE_NOT_CONFIRMED');
      return { approvedRoot: root, profileDir, expectedUid };
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      paused = true;
      generation += 1;
      closePromise = (async () => {
        if (pausePromise) await pausePromise;
        try {
          await confirmPause();
          pauseConfirmed = true;
          return { closed: true };
        } catch (caught) {
          uncertainty = typeof caught?.code === 'string' ? caught.code : 'BILI_BROWSER_CLOSE_UNCERTAIN';
          await Promise.allSettled([...pending]);
          throw fail('BILI_BROWSER_CLOSE_UNCERTAIN');
        }
      })();
      return closePromise;
    },
  });
}
