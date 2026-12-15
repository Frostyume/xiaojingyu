import crypto from 'node:crypto';
import { normalizePendingLifeShare } from './life-share.js';

// Use exactly the same persisted draft identity for dispatch and offline review.
// Matching a draft alone does not authorize delivery.
export function shareDeliveryGuard(source, draft, moduleId = '', force = false) {
  const current = source === 'life' ? normalizePendingLifeShare(draft) : draft;
  return {
    source, deliveryId: current.delivery.id, moduleId, force,
    fingerprint: crypto.createHash('sha256').update(JSON.stringify([source, moduleId, force, current])).digest('hex')
  };
}

export function shareDraftMatches(key, guard, draft) {
  if (!guard || !/^[a-f0-9-]{36}$/i.test(guard.deliveryId) || typeof guard.force !== 'boolean'
      || draft?.target !== key || draft?.delivery?.id !== guard.deliveryId) return false;
  const { source, moduleId, force } = guard;
  return guard.fingerprint === shareDeliveryGuard(source, draft, moduleId, force).fingerprint;
}

// Use the same shape checks when reading a live ledger or its backup.
export function validateCommentState(raw) {
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const pending = raw?.pendingCommentReply;
  if (!record(raw) || (raw.posts !== undefined && !record(raw.posts))
      || [raw.count, raw.mentionCount].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
      || [raw.replied, raw.mentions].some(rows => rows !== undefined && (!Array.isArray(rows)
        || rows.some(row => !record(row) || !row.key)))
      || (pending != null && (!record(pending) || typeof pending.tid !== 'string' || !pending.tid.trim()
        || typeof pending.reply !== 'string' || !pending.reply.trim()
        || !Number.isFinite(pending.expiresAt)))) throw new Error('Invalid comment state');
  return raw;
}
