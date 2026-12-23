// Preferences use their own ephemeral key pair and grant. Only allow the
// documented enums and timestamps to pass from the bridge into the renderer.
const invalid = () => { throw new Error('Invalid preference response'); };
const token = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const styles = ['brief', 'conclusion', 'steps', 'default'];

export function receivePreference(result, request, link, now) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) invalid();
  const keys = Object.keys(result).sort().join(',');
  const { state, until, style, revision, updatedAt, outcome } = result;
  if (['busy', 'closed', 'denied', 'unavailable'].includes(state)) {
    if (keys !== 'state' || (state === 'closed' && request.op !== 'preferenceClose')) invalid();
    return { state };
  }
  if (!Number.isSafeInteger(until) || until <= now) invalid();
  const remaining = until - now;
  if (state === 'pending') {
    if (!['preferenceRead', 'preferenceConnect'].includes(request.op) || link.authorized ||
        keys !== 'code,state,until' || typeof result.code !== 'string' || !/^[a-f0-9]{12}$/.test(result.code) ||
        remaining > 120000) invalid();
    return { state, code: result.code, until, remainingMs: remaining };
  }
  if (keys !== 'outcome,revision,state,style,until,updatedAt' || state !== 'ready' ||
      !token(revision) || !styles.includes(style) || !Number.isSafeInteger(updatedAt) ||
      (style === 'default' ? updatedAt !== 0 : updatedAt <= 0 || updatedAt > 253402300799999) ||
      remaining > 900000 || (link.authorized && until !== link.until)) invalid();

  if (request.op === 'preferenceSave') {
    if (!link.authorized || link.revision !== request.revision || revision === request.revision) invalid();
    if (outcome !== 'stale' && (style !== request.style ||
        outcome !== (style === 'default' ? 'deleted' : 'saved'))) invalid();
  } else if (!['preferenceConnect', 'preferenceRead'].includes(request.op) || outcome !== 'current') invalid();

  link.authorized = true;
  link.until = until;
  link.revision = revision;
  link.visibleUntil = Math.min(until, now + 30000);
  return { state, until, style, revision, updatedAt, outcome, remainingMs: Math.min(30000, remaining) };
}
