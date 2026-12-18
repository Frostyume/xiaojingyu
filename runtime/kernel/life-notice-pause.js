import { readPauseState } from './workspace-pause.js';

// Life pushes can sit in the scheduler, behind another message in sendChain,
// or in the durable outbox. At each boundary use the original owner and age.
export function lifeNoticeGate(db, key, issuedAt, now) {
  if (typeof key !== 'string' || !/^private:[1-9]\d*$/.test(key)) return 'unavailable';
  const state = readPauseState(db, 'owner:' + key.slice(8), key);
  if (!state || !Number.isSafeInteger(now) || now < state.resumedAt ||
      !Number.isSafeInteger(issuedAt) || issuedAt <= 0 || issuedAt > now) return 'unavailable';
  if (state.paused === true) return 'paused';
  if (state.resumedAt) {
    // Only age out pre-resume notifications. Unrelated quiet windows keep
    // their own rules. Do not release yesterday's backlog after a resume.
    if (issuedAt <= state.resumedAt && issuedAt < new Date(now).setHours(0, 0, 0, 0)) return 'expired';
  }
  return 'open';
}
