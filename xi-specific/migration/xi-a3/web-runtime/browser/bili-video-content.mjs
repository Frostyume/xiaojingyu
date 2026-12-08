import { parseBilibiliReference } from '../../../../companion/bilibili-links.mjs';

const VIDEO_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const SHORT_HOSTS = new Set(['b23.tv']);
const BV_PATH = /^\/video\/(BV[1-9A-HJ-NP-Za-km-z]{10})\/?$/;
// Tracking names removed by the existing parser before its credential check.
const SHARE_KEYS = /^(share_medium|share_source|share_session_id|bbid|ts|vd_source|spm_id_from)$/i;
const CREDENTIAL_KEY = /(?:password|passwd|secret|token|api[_-]?key|authorization|credential|cookie|session)/i;

function videoFailure(code) {
  return Object.assign(new Error(code), { code });
}

function validPage(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 100;
}

function canonical(bv, page) {
  return 'https://www.bilibili.com/video/' + bv + '/' + (page !== 1 ? '?p=' + page : '');
}

// Only the existing parser's share/p-parameters are allowed; any other query
// name (keys, tokens, search terms) or duplicate p rejects the reference.
function checkedSearch(raw) {
  const pages = [];
  for (const [key, value] of raw.searchParams) {
    if (key === 'p') pages.push(value);
    else if (!SHARE_KEYS.test(key) || CREDENTIAL_KEY.test(key)) throw videoFailure('invalid-video-reference');
  }
  if (pages.length > 1 || (pages.length === 1 && !/^[1-9]\d{0,2}$/.test(pages[0]))) throw videoFailure('invalid-video-page');
  const page = pages.length ? Number(pages[0]) : 1;
  if (!validPage(page)) throw videoFailure('invalid-video-page');
  return page;
}

// The existing parser silently upgrades plain http links, so the scheme and
// the fragment are judged here straight from the input text. Relative and
// protocol-relative inputs are rejected before this runs.
function normalizeUrl(input) {
  if (!/^https?:/i.test(input) || input.includes('#')) throw videoFailure('invalid-video-reference');
  const insecure = /^http:/i.test(input);
  let raw;
  try {
    raw = new URL(input);
  } catch {
    throw videoFailure('invalid-video-reference');
  }
  if (raw.username || raw.password) throw videoFailure('invalid-video-reference');
  const host = raw.hostname.toLowerCase();
  if (SHORT_HOSTS.has(host)) throw videoFailure('bilibili-short-link-unsupported');
  if (!VIDEO_HOSTS.has(host)) throw videoFailure('unapproved-bilibili-link-host');
  // Only the explicit default port is acceptable (URL normalizes it away).
  if (raw.port) throw videoFailure('invalid-video-reference');
  if (raw.hash) throw videoFailure('invalid-video-reference');
  // An insecure link is never upgraded: only the exact https form is accepted.
  if (insecure) throw videoFailure('insecure-video-reference');
  const match = BV_PATH.exec(raw.pathname);
  if (!match) throw videoFailure('invalid-video-reference');
  return { bvid: match[1], page: checkedSearch(raw) };
}

// Strict offline normalization for the dedicated-account video reader. Only a
// bare BV or an exact known Bilibili video HTTPS URL is accepted; short links and
// arbitrary URLs are rejected explicitly rather than resolved or searched.
export function normalizeAccountVideo(video, page) {
  if (typeof video !== 'string' || video.length < 1 || video.length > 2048) throw videoFailure('invalid-video-reference');
  if (page !== undefined && page !== null && !validPage(page)) throw videoFailure('invalid-video-page');
  let reference;
  try {
    reference = parseBilibiliReference(video);
  } catch {
    throw videoFailure('invalid-video-reference');
  }
  if (reference.short) throw videoFailure('bilibili-short-link-unsupported');
  const explicit = page !== undefined && page !== null;
  let parsed;
  if (reference.bvid === video) {
    parsed = { bvid: reference.bvid, page: reference.page ?? 1 };
  } else if (!/^[a-z][a-z0-9+.-]*:/i.test(video)) {
    // Anything that is not a bare BV or an explicit URL scheme (protocol
    // relative, relative path, spaced text) is not accepted.
    throw videoFailure('invalid-video-reference');
  } else {
    parsed = normalizeUrl(video);
    // The existing parser and the strict checks must agree on BV and page;
    // disagreement means the input is not the plain form allowed here.
    if (parsed.bvid !== reference.bvid || parsed.page !== reference.page) throw videoFailure('invalid-video-reference');
  }
  const selected = explicit ? page : parsed.page;
  if (!validPage(selected)) throw videoFailure('invalid-video-page');
  return Object.freeze({ bvid: parsed.bvid, page: selected, canonical_url: canonical(parsed.bvid, selected), source: 'bilibili-video-page' });
}

export const videoContentLimits = Object.freeze({
  maxApiBytes: 1_500_000,
  maxSubtitleBytes: 1_500_000,
  maxTranscriptRows: 300,
  maxTranscriptChars: 12_000,
  maxRowChars: 500,
  requestTimeoutMs: 15_000,
  // Snapshot normalization: the whole normalized transcript is held once per
  // successful first read, then served page by page.
  maxSnapshotRows: 10_000,
  maxSnapshotRowBytes: 1_500_000,
  subtitleSnapshotTtlMs: 10 * 60_000,
});

// Same accepted range as the service row check, so normalization never emits a
// row the service would drop (which would shift the caller's cursor).
export function boundedSubtitleTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86_400 * 366;
}

// Strict offline check for the continuation arguments. Both are optional;
// offset must be a non-negative safe integer, snapshot a canonical v4 UUID.
// Anything else (null, string, float, NaN, uppercase/braced/urn UUIDs, overlong)
// is rejected before any session, queue or launch, as is a positive offset
// without its snapshot.
export function normalizeSubtitleCursor(offset, snapshot) {
  const selected = offset === undefined ? 0 : offset;
  if (!Number.isSafeInteger(selected) || selected < 0) return null;
  if (snapshot !== undefined && !isSnapshotToken(snapshot)) return null;
  // Without a token an offset is a first read from the beginning; a positive
  // offset without its snapshot must never be served as a new first page.
  if (snapshot === undefined && selected > 0) return null;
  return { offset: selected, snapshot: snapshot ?? null };
}

// Explicit safe reasons for rejected cursor arguments, never echoing input.
export function subtitleCursorReasons(offset, snapshot) {
  const reasons = [];
  const selected = offset === undefined ? 0 : offset;
  if (!Number.isSafeInteger(selected) || selected < 0) reasons.push('invalid_subtitle_offset');
  if (snapshot !== undefined && !isSnapshotToken(snapshot)) reasons.push('invalid_subtitle_snapshot');
  if (snapshot === undefined && Number.isSafeInteger(selected) && selected > 0) reasons.push('invalid_subtitle_snapshot');
  return reasons;
}

// Canonical lowercase RFC 4122 version-4 shape only.
export function isSnapshotToken(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// Normalizes every usable row of the downloaded track exactly once: rows are
// still capped at 500 chars each, invalid/blank rows are counted as dropped,
// and the total stop is explicit (rows and serialized bytes). Any stop keeps
// only the complete prefix; nothing is half-written.
export function normalizeSubtitleTrack(track) {
  const rows = [];
  // The snapshot serializes as the JSON array itself, so '[]' plus one comma
  // per non-first row counts against the same 1.5MB hard cap.
  let dropped = 0, rowTruncated = false, resourceTruncated = false, bytes = 2;
  const body = track && typeof track === 'object' && Array.isArray(track.body) ? track.body : null;
  if (!body) return { rows, dropped, rowTruncated: false, resourceTruncated: true };
  for (const entry of body) {
    const content = entry && typeof entry === 'object' ? entry.content : undefined;
    const from = entry && typeof entry === 'object' ? entry.from : undefined;
    const to = entry && typeof entry === 'object' ? entry.to : undefined;
    if (typeof content !== 'string' || !boundedSubtitleTime(from) || !boundedSubtitleTime(to) || to < from) {
      dropped += 1;
      continue;
    }
    const text = content.trim();
    if (!text) {
      dropped += 1;
      continue;
    }
    const clipped = text.length > videoContentLimits.maxRowChars ? text.slice(0, videoContentLimits.maxRowChars) : text;
    if (text.length > videoContentLimits.maxRowChars) rowTruncated = true;
    const row = { from, to, text: clipped };
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + (rows.length > 0 ? 1 : 0);
    if (rows.length >= videoContentLimits.maxSnapshotRows || bytes + rowBytes > videoContentLimits.maxSnapshotRowBytes) {
      resourceTruncated = true;
      break;
    }
    bytes += rowBytes;
    rows.push(Object.freeze(row));
  }
  return { rows, dropped, rowTruncated, resourceTruncated };
}

// Cuts one page from already-normalized rows. A row is never split: a row that
// does not fit the remaining character budget starts the next page, so the
// returned next offset always advances and the pages concatenate losslessly.
export function pageSubtitleRows(rows, offset) {
  const page = [];
  let chars = 0;
  let index = offset;
  while (index < rows.length) {
    const row = rows[index];
    if (page.length >= videoContentLimits.maxTranscriptRows) break;
    if (chars + row.text.length > videoContentLimits.maxTranscriptChars) break;
    chars += row.text.length;
    page.push(row);
    index += 1;
  }
  return { rows: page, next: index >= rows.length ? null : index };
}
