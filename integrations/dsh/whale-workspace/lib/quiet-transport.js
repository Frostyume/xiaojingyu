import { validQuietRule } from './task-link.js';

const invalid = () => { throw new Error('Invalid setting response'); };
const revisionId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export function receiveQuiet(result, request, link, now, sent) {
  return receiveSetting(result, request, link, now, sent, 'quiet', (keys, { rule }) => {
    if (keys !== 'outcome,revision,rule,state,until,updatedAt' || !validQuietRule(rule)) invalid();
    return { fields: { rule }, cleared: rule === null,
      matches: request.rule?.start === rule?.start && request.rule?.end === rule?.end };
  });
}

export function receivePause(result, request, link, now, sent) {
  return receiveSetting(result, request, link, now, sent, 'pause', (keys, { paused }) => {
    if (keys !== 'outcome,paused,revision,state,until,updatedAt' || (paused !== true && paused !== null)) invalid();
    return { fields: { paused }, cleared: paused === null, matches: request.paused === paused };
  });
}

export function receiveCompanion(result, request, link, now, sent) {
  return receiveSetting(result, request, link, now, sent, 'companion', (keys, { blocked }) => {
    if (keys !== 'blocked,outcome,revision,state,until,updatedAt' ||
        ![null, 'topic', 'followup', 'both'].includes(blocked)) invalid();
    return { fields: { blocked }, cleared: blocked === null, matches: request.blocked === blocked };
  });
}

export function receiveSetting(result, request, link, now, sent, scope, validate) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) invalid();
  const keys = Object.keys(result).sort().join(',');
  const { state, code, until, revision, updatedAt, outcome } = result;
  if (['busy', 'closed', 'denied', 'unavailable'].includes(state)) {
    if (keys !== 'state' || (state === 'closed' && request.op !== scope + 'Close')) invalid();
    return { state };
  }
  if (!Number.isSafeInteger(until) || until <= now || !Number.isSafeInteger(sent) || sent > now) invalid();
  const remaining = until - now;
  if (state === 'pending') {
    if (keys !== 'code,state,until' || ![scope + 'Read', scope + 'Connect'].includes(request.op) ||
        link.authorized || typeof code !== 'string' || !/^[a-f0-9]{12}$/.test(code) ||
        remaining > 120000 || (link.challengeUntil && until !== link.challengeUntil)) invalid();
    link.challengeUntil = until;
    return { state, code, until, remainingMs: remaining };
  }
  if (state !== 'ready') invalid();
  const { fields, cleared, matches, expires = until } = validate(keys, result);
  if (!revisionId(revision) || !Number.isSafeInteger(updatedAt) ||
      (cleared ? updatedAt !== 0 : updatedAt <= 0 || updatedAt > 253402300799999) ||
      remaining > 900000 || (!link.authorized && !link.challengeUntil && request.op !== scope + 'Connect') ||
      (link.authorized && until !== link.until)) invalid();
  if (request.op === scope + 'Save') {
    if (!link.authorized || link.revision !== request.revision) invalid();
    if (revision === request.revision || (outcome !== 'stale' &&
        (outcome !== (cleared ? 'deleted' : 'saved') || !matches))) invalid();
  } else if (![scope + 'Connect', scope + 'Read'].includes(request.op) || outcome !== 'current') invalid();

  // Budget the lifetime from the start of the round trip. Never let a late
  // reply extend the bridge's management grant or the short edit window.
  const visibleUntil = Math.min(expires, until, sent + 30000);
  if (visibleUntil <= now) invalid();
  Object.assign(link, { authorized: true, revision, until, visibleUntil });
  return { state, until, revision, ...fields, updatedAt, outcome, remainingMs: visibleUntil - now };
}
