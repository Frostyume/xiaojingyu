// Bilibili dedicated-account interactions (like / favorite collection
// membership) on the exact canonical video page. Everything happens through
// page DOM interaction in the existing persistent browser context; no raw
// cookie HTTP calls, no hidden APIs, and at most one bounded toggle/save per
// call. Every selector below is a candidate strategy until a real page
// observation confirms it; ambiguity degrades to "unsupported".

import { normalizeAccountVideo } from './bili-video-content.mjs';

const NAVIGATION_TIMEOUT_MS = 30_000;
// A real startup read navigated successfully but acted before the SPA bound its
// toolbar handlers (dialog_unavailable); the coordinator's QA waited 3000 ms
// after page.goto returned and then observed the correct ready state. Keep one
// bounded settle through the shared wait hook so tests inject immediateWait.
const NAVIGATION_SETTLE_MS = 3_000;
const STEP_TIMEOUT_MS = 10_000;
const READBACK_ATTEMPTS = 25;
const READBACK_POLL_MS = 200;
const MAX_COLLECTIONS = 100;
const COLLECTION_MAX_CHARS = 100;

export const ACCOUNT_ACTION_KINDS = Object.freeze(['state', 'like', 'favorite']);
export const ACCOUNT_ACTION_STATUSES = Object.freeze(new Set(['ready', 'already_set', 'changed', 'unsupported',
  'login_required', 'blocked', 'identity_mismatch', 'aborted', 'outcome_unknown', 'error']));
export const ACCOUNT_ACTION_REASONS = Object.freeze(new Set(['invalid_action', 'invalid_video_reference', 'invalid_video_page',
  'invalid_enabled', 'invalid_collection', 'page_navigation_failed', 'target_mismatch', 'login_required', 'risk_control_or_captcha',
  'selector_unresolved', 'selector_ambiguous', 'state_unreadable', 'dialog_unavailable', 'dialog_selector_unresolved',
  'dialog_selector_ambiguous', 'collection_not_found', 'collection_ambiguous', 'save_unavailable', 'readback_unavailable',
  'readback_mismatch', 'aborted', 'operation_timeout', 'operation_failed', 'repeat_after_browser_cleanup_error',
  'BILI_BROWSER_NOT_CONFIGURED', 'BILI_BROWSER_ACCOUNT_ACTIONS_UNAVAILABLE']));

const INVALID_REFERENCE_CODES = new Map([
  ['invalid-video-reference', 'invalid_video_reference'],
  ['invalid-video-page', 'invalid_video_page'],
  ['bilibili-short-link-unsupported', 'invalid_video_reference'],
  ['unapproved-bilibili-link-host', 'invalid_video_reference'],
  ['insecure-video-reference', 'invalid_video_reference'],
]);

// Only the toolbar structure observed before this candidate is accepted. The
// generic `.like`, `.collect`, `.submit` and `.close` fallbacks are deliberately
// absent: an unrecognized component must degrade to unsupported, never match an
// unrelated page control. REAL-LIKE-STATE.json (dedicated Xi account, read-only)
// shows the real selected like class list is
// `video-like video-toolbar-left-item on`; `active` is NOT emitted by the live
// toolbar. The favorite `on` marker is treated as a candidate selected marker
// until the root's separate real-account test confirms it.
const LIKE_SELECTORS = ['div.video-like.video-toolbar-left-item'];
const FAVORITE_SELECTORS = ['div.video-fav.video-toolbar-left-item'];
const LIKE_STATE_CONTRACT = Object.freeze({
  component: Object.freeze(['video-like', 'video-toolbar-left-item']),
  known: Object.freeze(['video-like', 'video-toolbar-left-item', 'on']),
  selected: Object.freeze(['on']),
});
const FAVORITE_STATE_CONTRACT = Object.freeze({
  component: Object.freeze(['video-fav', 'video-toolbar-left-item']),
  known: Object.freeze(['video-fav', 'video-toolbar-left-item', 'on']),
  selected: Object.freeze(['on']),
});
const CAPTCHA_SELECTORS = ['.geetest_box', '.geetest_panel', '.geetest_wrap'];
// Observed favorite dialog contract (REAL-DOM.json, dedicated Xi account,
// read-only observation): div.bili-dialog-m > .collection-m-exp >
// .group-list li, each row labelled by span.fav-title with a native
// input[type=checkbox]. Cancel is i.close; save is button.btn.submit-move,
// initially carrying the "disable" class. The real page keeps several hidden
// dialog roots alongside the one visible collection dialog, so every root,
// row, label, checkbox, save and cancel selector is scoped to the single
// visible root that contains .collection-m-exp. There is no unobserved
// fallback list and no first-match guessing.
const DIALOG_ROOT_SELECTORS = Object.freeze(['div.bili-dialog-m:visible']);
const DIALOG_CONTENT_SELECTOR = '.collection-m-exp';
const DIALOG_ROW_SELECTORS = Object.freeze(['.collection-m-exp .group-list li:visible']);
const DIALOG_LABEL_SELECTORS = Object.freeze(['span.fav-title']);
const DIALOG_CONTAINING_LABEL_SELECTORS = Object.freeze(['label']);
const DIALOG_CHECKBOX_SELECTORS = Object.freeze(['input[type=checkbox]']);
const DIALOG_SAVE_SELECTORS = Object.freeze(['button.btn.submit-move:visible']);
const DIALOG_CANCEL_SELECTORS = Object.freeze(['i.close:visible']);

function invalid(code) {
  throw Object.assign(new Error(code), { code });
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Operation aborted.', 'AbortError');
  }
}

function defaultWait(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, milliseconds);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Strict offline normalization: invalid arguments are rejected here, before any
// browser, queue or page exists. No arbitrary actions, URLs or code pass.
const ACCOUNT_ARGUMENT_KEYS = new Set(['kind', 'video', 'page', 'enabled', 'collection', 'signal']);

export function normalizeAccountAction(kind, input = {}) {
  if (!ACCOUNT_ACTION_KINDS.includes(kind)) invalid('invalid_action');
  const args = input && typeof input === 'object' ? input : {};
  if (Object.keys(args).some(key => !ACCOUNT_ARGUMENT_KEYS.has(key))) invalid('invalid_action');
  let reference;
  try {
    reference = normalizeAccountVideo(args.video, args.page);
  } catch (error) {
    invalid(INVALID_REFERENCE_CODES.get(error?.code) ?? 'invalid_video_reference');
  }
  let enabled = null;
  if (kind !== 'state') {
    if (typeof args.enabled !== 'boolean') invalid('invalid_enabled');
    enabled = args.enabled;
  }
  let collection = null;
  if (kind === 'favorite') {
    if (typeof args.collection !== 'string' || !args.collection.trim() || args.collection.length > COLLECTION_MAX_CHARS
      || /[\u0000-\u001f\u007f]/.test(args.collection)) {
      invalid('invalid_collection');
    }
    collection = args.collection.trim();
  }
  return Object.freeze({ kind, reference, enabled, collection });
}

export function accountActionRaw(descriptor, fields = {}) {
  const status = ACCOUNT_ACTION_STATUSES.has(fields.status) ? fields.status : 'error';
  const reason = ACCOUNT_ACTION_REASONS.has(fields.reason) ? fields.reason : null;
  return {
    status,
    reason,
    like: null,
    favorite: null,
    collections: null,
    collection: descriptor?.kind === 'favorite' ? descriptor.collection : null,
    collection_selected: null,
    changed: false,
    may_have_written: false,
    identity_verified: false,
    ...fields,
    status,
    reason,
  };
}

async function resolveUnique(page, selectors, signal) {
  for (const selector of selectors) {
    throwIfAborted(signal);
    let count;
    try {
      count = await page.locator(selector).count();
    } catch {
      throwIfAborted(signal);
      return { failure: 'selector_unresolved' };
    }
    throwIfAborted(signal);
    // An ambiguous strategy is evidence that the target cannot be identified
    // safely; never fall through to a narrower selector and act on a guess.
    if (count > 1) return { failure: 'selector_ambiguous' };
    if (count === 1) return { locator: page.locator(selector) };
  }
  return { failure: 'selector_unresolved' };
}

// Reads the stable aria state of a toolbar control. aria-pressed/checked/
// selected true/false always wins. Class inference is only allowed for an
// exact known Bili component contract; any unrecognized class or an explicit
// non-boolean aria value is unreadable, never guessed as false. Dialog
// checkboxes use the native checked property instead.
async function readToggleState(locator, contract, signal) {
  for (const attribute of ['aria-pressed', 'aria-checked', 'aria-selected']) {
    throwIfAborted(signal);
    const value = await locator.getAttribute(attribute);
    throwIfAborted(signal);
    if (value === null) continue;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return null;
  }
  if (!contract) return null;
  throwIfAborted(signal);
  const classes = String(await locator.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  throwIfAborted(signal);
  if (classes.length === 0) return null;
  if (!contract.component.every(name => classes.includes(name))) return null;
  if (classes.some(name => !contract.known.includes(name))) return null;
  return classes.some(name => contract.selected.includes(name));
}

// The observed dialog checkbox is a native input. Its live checked property is
// the actual state; aria/class markers are not used for this control.
async function readNativeChecked(locator, signal) {
  throwIfAborted(signal);
  if (typeof locator.isChecked !== 'function') return null;
  try {
    const checked = await locator.isChecked({ timeout: STEP_TIMEOUT_MS });
    throwIfAborted(signal);
    return typeof checked === 'boolean' ? checked : null;
  } catch {
    throwIfAborted(signal);
    return null;
  }
}

async function isLocatorVisible(locator, signal) {
  throwIfAborted(signal);
  if (typeof locator.isVisible !== 'function') return true;
  try {
    const visible = await locator.isVisible();
    throwIfAborted(signal);
    return visible !== false;
  } catch {
    throwIfAborted(signal);
    return true;
  }
}

// Save is enabled only when the button is intrinsically enabled and does not
// carry the observed "disable" class. Any other class is not treated as state.
async function isSaveEnabled(locator, signal) {
  throwIfAborted(signal);
  const classes = String(await locator.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  throwIfAborted(signal);
  if (classes.includes('disable')) return false;
  if (typeof locator.isEnabled === 'function') {
    throwIfAborted(signal);
    const enabled = await locator.isEnabled();
    throwIfAborted(signal);
    if (!enabled) return false;
  }
  return true;
}

async function navigateToVideo(page, descriptor, signal) {
  let response;
  try {
    response = await page.goto(descriptor.reference.canonical_url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
  } catch {
    throwIfAborted(signal);
    return { status: 'error', reason: 'page_navigation_failed' };
  }
  throwIfAborted(signal);
  const httpStatus = typeof response?.status === 'function' ? response.status() : null;
  if (httpStatus === 401) return { status: 'login_required', reason: 'login_required' };
  if (httpStatus === 403 || httpStatus === 412 || httpStatus === 429) return { status: 'blocked', reason: 'risk_control_or_captcha' };
  let finalUrl;
  try {
    finalUrl = new URL(page.url());
  } catch {
    return { status: 'error', reason: 'page_navigation_failed' };
  }
  if (finalUrl.hostname === 'passport.bilibili.com') return { status: 'login_required', reason: 'login_required' };
  const videoPath = new RegExp('^/video/' + descriptor.reference.bvid + '/?$');
  const observedPage = finalUrl.searchParams.get('p');
  if (finalUrl.origin !== 'https://www.bilibili.com' || !videoPath.test(finalUrl.pathname)
    || (observedPage === null ? descriptor.reference.page !== 1 : Number(observedPage) !== descriptor.reference.page)) {
    return { status: 'error', reason: 'target_mismatch' };
  }
  throwIfAborted(signal);
  for (const selector of CAPTCHA_SELECTORS) {
    const count = await page.locator(selector).count();
    throwIfAborted(signal);
    if (count > 0) return { status: 'blocked', reason: 'risk_control_or_captcha' };
  }
  throwIfAborted(signal);
  return null;
}

// The page keeps hidden dialog roots in the DOM. Only the visible root that
// contains the collection content is a candidate; two such roots remain
// ambiguous and are never resolved with first().
async function resolveVisibleDialogRoot(page, signal) {
  for (const selector of DIALOG_ROOT_SELECTORS) {
    throwIfAborted(signal);
    let root;
    let count;
    try {
      root = page.locator(selector).filter({ has: page.locator(DIALOG_CONTENT_SELECTOR) });
      count = await root.count();
    } catch {
      throwIfAborted(signal);
      return { failure: 'dialog_selector_unresolved' };
    }
    throwIfAborted(signal);
    if (count > 1) return { failure: 'dialog_selector_ambiguous' };
    if (count === 1) return { root };
  }
  return { failure: 'dialog_selector_unresolved' };
}

async function openFavoriteDialog(page, signal, wait) {
  const favorite = await resolveUnique(page, FAVORITE_SELECTORS, signal);
  if (favorite.failure) return { failure: favorite.failure };
  throwIfAborted(signal);
  // One open click only. The toolbar can be visible before SPA hydration, so
  // readiness is polled for the unique visible dialog root and rows (5s bound)
  // instead of clicking the control repeatedly.
  await favorite.locator.click({ timeout: STEP_TIMEOUT_MS });
  throwIfAborted(signal);
  for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
    throwIfAborted(signal);
    const resolved = await resolveVisibleDialogRoot(page, signal);
    if (resolved.failure === 'dialog_selector_ambiguous') return { failure: resolved.failure };
    if (!resolved.failure) {
      for (const selector of DIALOG_ROW_SELECTORS) {
        const count = await resolved.root.locator(selector).count();
        throwIfAborted(signal);
        if (count >= 1) return { opened: true, root: resolved.root };
      }
    }
    await wait(READBACK_POLL_MS, signal);
  }
  return { failure: 'dialog_unavailable' };
}

// Closing never saves: only a dialog-scoped cancel control is clicked, and the
// session closes the page afterwards, which discards the dialog either way.
async function closeFavoriteDialogWithoutSave(root, signal) {
  for (const selector of DIALOG_CANCEL_SELECTORS) {
    throwIfAborted(signal);
    const locator = root.locator(selector);
    const count = await locator.count();
    throwIfAborted(signal);
    if (count > 1) return;
    if (count === 1) {
      try { await locator.click({ timeout: STEP_TIMEOUT_MS }); } catch { /* Page closure also discards the dialog. */ }
      throwIfAborted(signal);
      return;
    }
  }
  throwIfAborted(signal);
}

async function readDialogRows(root, signal) {
  let rowStrategy = null;
  for (const selector of DIALOG_ROW_SELECTORS) {
    throwIfAborted(signal);
    const count = await root.locator(selector).count();
    throwIfAborted(signal);
    if (count >= 1) { rowStrategy = selector; break; }
  }
  if (!rowStrategy) return { failure: 'dialog_selector_unresolved' };
  const total = await root.locator(rowStrategy).count();
  throwIfAborted(signal);
  const rows = [];
  for (let index = 0; index < total && index < MAX_COLLECTIONS; index += 1) {
    throwIfAborted(signal);
    const row = root.locator(rowStrategy).nth(index);
    let label = null;
    for (const selector of DIALOG_LABEL_SELECTORS) {
      throwIfAborted(signal);
      const count = await row.locator(selector).count();
      throwIfAborted(signal);
      if (count > 1) return { failure: 'dialog_selector_ambiguous' };
      if (count === 1) {
        // Compare the whole displayed label. Truncating here could make a
        // longer collection alias match a shorter requested name.
        label = String(await row.locator(selector).innerText({ timeout: STEP_TIMEOUT_MS }) ?? '').trim();
        throwIfAborted(signal);
        break;
      }
    }
    if (!label) return { failure: 'dialog_selector_unresolved' };
    let checkbox = null;
    for (const selector of DIALOG_CHECKBOX_SELECTORS) {
      throwIfAborted(signal);
      const count = await row.locator(selector).count();
      throwIfAborted(signal);
      if (count > 1) return { failure: 'dialog_selector_ambiguous' };
      if (count === 1) { checkbox = row.locator(selector); break; }
    }
    if (!checkbox) return { failure: 'dialog_selector_unresolved' };
    // The native input may be visually hidden; its containing label is the
    // observed activation target and must also be unique.
    let labelLocator = null;
    for (const selector of DIALOG_CONTAINING_LABEL_SELECTORS) {
      throwIfAborted(signal);
      const count = await row.locator(selector).count();
      throwIfAborted(signal);
      if (count > 1) return { failure: 'dialog_selector_ambiguous' };
      if (count === 1) { labelLocator = row.locator(selector); break; }
    }
    if (!labelLocator) return { failure: 'dialog_selector_unresolved' };
    const selected = await readNativeChecked(checkbox, signal);
    if (selected === null) return { failure: 'state_unreadable' };
    rows.push({ name: label, selected, checkbox, labelLocator });
  }
  return { rows };
}

const plainRows = rows => rows.map(({ name, selected }) => ({ name, selected }));

async function findDialogSave(root, signal) {
  for (const selector of DIALOG_SAVE_SELECTORS) {
    throwIfAborted(signal);
    const count = await root.locator(selector).count();
    throwIfAborted(signal);
    if (count > 1) return { failure: 'dialog_selector_ambiguous' };
    if (count === 1) return { locator: root.locator(selector) };
  }
  return { failure: 'save_unavailable' };
}

// The observed save button starts disabled ("disable" class) and becomes
// enabled once the checkbox change is registered. Wait a bounded time for the
// enabled save; never click it while disabled.
async function waitForEnabledSave(save, signal, wait) {
  for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
    throwIfAborted(signal);
    if (await isSaveEnabled(save, signal)) return true;
    await wait(READBACK_POLL_MS, signal);
  }
  throwIfAborted(signal);
  return false;
}

// A dialog closed by hiding it (without removing the nodes) has no visible
// matching root or rows. Hidden leftover roots never keep the dialog "open".
async function dialogRowsGone(page, signal, wait) {
  for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
    throwIfAborted(signal);
    const resolved = await resolveVisibleDialogRoot(page, signal);
    if (resolved.failure === 'dialog_selector_unresolved') return true;
    if (!resolved.failure) {
      let remaining = 0;
      for (const selector of DIALOG_ROW_SELECTORS) {
        const count = await resolved.root.locator(selector).count();
        throwIfAborted(signal);
        remaining += count;
      }
      if (remaining === 0) return true;
    }
    await wait(READBACK_POLL_MS, signal);
  }
  return false;
}

// Native checkbox interaction. A visible input is clicked once. A hidden input
// (or an input whose click is not actionable) is toggled by one click on its
// containing <label>; the live checked property is then verified. No retry and
// no second label click.
async function toggleDialogCheckbox(row, desired, signal) {
  const { checkbox, labelLocator } = row;
  const before = await readNativeChecked(checkbox, signal);
  if (before === null) return { failure: 'state_unreadable' };
  if (before === desired) return { selected: before };
  const visible = await isLocatorVisible(checkbox, signal);
  if (visible) {
    try {
      await checkbox.click({ timeout: STEP_TIMEOUT_MS });
    } catch {
      throwIfAborted(signal);
      // A click may have activated the control before reporting failure; read
      // the actual property and only try the containing label if still needed.
      const afterFailure = await readNativeChecked(checkbox, signal);
      if (afterFailure === desired) return { selected: afterFailure };
      await labelLocator.click({ timeout: STEP_TIMEOUT_MS }).catch(() => {});
    }
  } else {
    await labelLocator.click({ timeout: STEP_TIMEOUT_MS }).catch(() => {});
  }
  throwIfAborted(signal);
  const selected = await readNativeChecked(checkbox, signal);
  if (selected === null) return { failure: 'state_unreadable' };
  return { selected };
}

async function observeVideoState(page, descriptor, { signal, wait }) {
  const like = await resolveUnique(page, LIKE_SELECTORS, signal);
  const likeState = like.failure ? null : await readToggleState(like.locator, LIKE_STATE_CONTRACT, signal);
  throwIfAborted(signal);
  const favorite = await resolveUnique(page, FAVORITE_SELECTORS, signal);
  const favoriteState = favorite.failure ? null : await readToggleState(favorite.locator, FAVORITE_STATE_CONTRACT, signal);
  throwIfAborted(signal);
  let collections = null;
  let dialogFailure = null;
  const opened = await openFavoriteDialog(page, signal, wait);
  if (opened.failure) {
    dialogFailure = opened.failure;
  } else {
    const rows = await readDialogRows(opened.root, signal);
    if (rows.failure) {
      dialogFailure = rows.failure;
    } else {
      collections = plainRows(rows.rows);
    }
    await closeFavoriteDialogWithoutSave(opened.root, signal);
  }
  const failure = like.failure
    ?? (likeState === null ? 'state_unreadable' : undefined)
    ?? favorite.failure
    ?? (favoriteState === null ? 'state_unreadable' : undefined)
    ?? dialogFailure;
  return accountActionRaw(descriptor, {
    status: failure ? 'unsupported' : 'ready',
    reason: failure ?? null,
    like: likeState,
    favorite: favoriteState,
    collections,
  });
}

async function setVideoLike(page, descriptor, { signal, receipt, wait }) {
  const like = await resolveUnique(page, LIKE_SELECTORS, signal);
  if (like.failure) return accountActionRaw(descriptor, { status: 'unsupported', reason: like.failure });
  const observed = await readToggleState(like.locator, LIKE_STATE_CONTRACT, signal);
  if (observed === null) return accountActionRaw(descriptor, { status: 'unsupported', reason: 'state_unreadable' });
  if (observed === descriptor.enabled) {
    return accountActionRaw(descriptor, { status: 'already_set', like: observed, changed: false });
  }
  // The state read is the last await before the click: an abort that arrived
  // during that read must stop here, before the receipt or any click.
  throwIfAborted(signal);
  receipt.may_have_written = true;
  await like.locator.click({ timeout: STEP_TIMEOUT_MS });
  for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
    throwIfAborted(signal);
    const state = await readToggleState(like.locator, LIKE_STATE_CONTRACT, signal);
    throwIfAborted(signal);
    if (state === descriptor.enabled) {
      return accountActionRaw(descriptor, { status: 'changed', like: state, changed: true });
    }
    await wait(READBACK_POLL_MS, signal);
  }
  throwIfAborted(signal);
  const finalState = await readToggleState(like.locator, LIKE_STATE_CONTRACT, signal).catch(() => null);
  return accountActionRaw(descriptor, {
    status: 'outcome_unknown', reason: 'readback_unavailable', like: finalState, may_have_written: true,
  });
}

async function setVideoCollection(page, descriptor, { signal, receipt, wait }) {
  const opened = await openFavoriteDialog(page, signal, wait);
  if (opened.failure) return accountActionRaw(descriptor, { status: 'unsupported', reason: opened.failure });
  const rows = await readDialogRows(opened.root, signal);
  if (rows.failure) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, { status: 'unsupported', reason: rows.failure });
  }
  const snapshot = plainRows(rows.rows);
  const matches = rows.rows.filter(row => row.name === descriptor.collection);
  if (matches.length === 0) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, { status: 'unsupported', reason: 'collection_not_found', collections: snapshot });
  }
  if (matches.length > 1) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, { status: 'unsupported', reason: 'collection_ambiguous', collections: snapshot });
  }
  const target = matches[0];
  if (target.selected === descriptor.enabled) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, {
      status: 'already_set', collections: snapshot, collection_selected: target.selected, changed: false,
    });
  }
  const save = await findDialogSave(opened.root, signal);
  if (save.failure) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, { status: 'unsupported', reason: save.failure, collections: snapshot });
  }
  // One checkbox interaction inside the dialog, still no account write. The
  // native checked property is confirmed before the save; an unconfirmed toggle
  // is closed without saving rather than retried.
  throwIfAborted(signal);
  const toggled = await toggleDialogCheckbox(target, descriptor.enabled, signal);
  if (toggled.failure) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, { status: 'unsupported', reason: toggled.failure, collections: snapshot });
  }
  throwIfAborted(signal);
  if (toggled.selected !== descriptor.enabled) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, {
      status: 'unsupported', reason: 'readback_mismatch', collections: snapshot, collection_selected: toggled.selected,
    });
  }
  if (!await waitForEnabledSave(save.locator, signal, wait)) {
    await closeFavoriteDialogWithoutSave(opened.root, signal);
    return accountActionRaw(descriptor, { status: 'unsupported', reason: 'save_unavailable', collections: snapshot });
  }
  // Only the save click can write; from here the write may have been dispatched.
  // The checkbox read and enabled-save check are the last awaits before it.
  throwIfAborted(signal);
  receipt.may_have_written = true;
  await save.locator.click({ timeout: STEP_TIMEOUT_MS });
  if (!await dialogRowsGone(page, signal, wait)) {
    return accountActionRaw(descriptor, {
      status: 'outcome_unknown', reason: 'readback_unavailable', collections: snapshot, may_have_written: true,
    });
  }
  throwIfAborted(signal);
  const reopened = await openFavoriteDialog(page, signal, wait);
  if (reopened.failure) {
    return accountActionRaw(descriptor, {
      status: 'outcome_unknown', reason: 'readback_unavailable', collections: snapshot, may_have_written: true,
    });
  }
  const again = await readDialogRows(reopened.root, signal);
  if (again.failure) {
    await closeFavoriteDialogWithoutSave(reopened.root, signal);
    return accountActionRaw(descriptor, {
      status: 'outcome_unknown', reason: 'readback_unavailable', collections: snapshot, may_have_written: true,
    });
  }
  const confirmed = plainRows(again.rows);
  const rematch = again.rows.filter(row => row.name === descriptor.collection);
  await closeFavoriteDialogWithoutSave(reopened.root, signal);
  if (rematch.length !== 1) {
    return accountActionRaw(descriptor, {
      status: 'outcome_unknown', reason: 'readback_unavailable', collections: confirmed, may_have_written: true,
    });
  }
  if (rematch[0].selected === descriptor.enabled) {
    return accountActionRaw(descriptor, {
      status: 'changed', collections: confirmed, collection_selected: rematch[0].selected, changed: true,
    });
  }
  return accountActionRaw(descriptor, {
    status: 'outcome_unknown', reason: 'readback_mismatch', collections: confirmed,
    collection_selected: rematch[0].selected, may_have_written: true,
  });
}

function failureReason(signal, error) {
  if (signal?.aborted) return 'aborted';
  if (error?.code === 'BILI_OPERATION_TIMEOUT' || error?.name === 'TimeoutError') return 'operation_timeout';
  return 'operation_failed';
}

// The page is an already created, session-owned page on the persistent context.
// Identity is verified by the session inside the same exclusive operation
// before this runs. The receipt records that a write may have been dispatched;
// any failure after that is reported as outcome_unknown, never retried.
export async function performAccountVideoAction(page, descriptor, { signal, receipt = { may_have_written: false }, wait = defaultWait } = {}) {
  if (!descriptor || !page || typeof page.locator !== 'function' || typeof page.goto !== 'function') {
    return accountActionRaw(descriptor, { status: 'error', reason: 'operation_failed' });
  }
  try {
    throwIfAborted(signal);
    const navigation = await navigateToVideo(page, descriptor, signal);
    if (navigation) return accountActionRaw(descriptor, navigation);
    // The toolbar can render before the SPA binds its click handlers; a live
    // read that navigated successfully still failed with dialog_unavailable.
    // One bounded, abortable settle through the shared wait hook matches the
    // coordinator's 3000 ms QA delay. Abort is checked before and after, and the
    // settle is never repeated, so it adds no retry or extra interaction.
    throwIfAborted(signal);
    await wait(NAVIGATION_SETTLE_MS, signal);
    throwIfAborted(signal);
    if (descriptor.kind === 'state') return await observeVideoState(page, descriptor, { signal, wait });
    if (descriptor.kind === 'like') return await setVideoLike(page, descriptor, { signal, receipt, wait });
    return await setVideoCollection(page, descriptor, { signal, receipt, wait });
  } catch (error) {
    if (receipt.may_have_written) {
      return accountActionRaw(descriptor, { status: 'outcome_unknown', reason: failureReason(signal, error), may_have_written: true });
    }
    const reason = failureReason(signal, error);
    if (reason === 'aborted' || reason === 'operation_timeout') {
      return accountActionRaw(descriptor, { status: 'aborted', reason });
    }
    return accountActionRaw(descriptor, { status: 'error', reason: 'operation_failed' });
  }
}
