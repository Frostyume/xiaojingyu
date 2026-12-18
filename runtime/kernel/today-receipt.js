import { todayLifetime } from './owner-today.js';

const stale = Object.freeze({ stale: true });
const staleBrief = Object.freeze({ stale: true, brief: true });
const timestamp = ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 253402300799999;

// Choose the newest request, even when its receipt is missing or damaged.
// A follow-up (todayPick) is not itself a new numbered list.
// The heading only blocks fallback when the structured marker was lost.
const recent = `FROM outbox WHERE key=? AND kind='commitment-reply' AND created_at>?
  AND CASE WHEN json_valid(payload_json) THEN
    json_type(payload_json) != 'object' OR json_type(payload_json,'$.today') IS NOT NULL
    OR json_type(payload_json,'$.brief') IS NOT NULL
    OR json_extract(payload_json,'$.text') GLOB '今日待办 · *'
    OR json_extract(payload_json,'$.text') GLOB '今日简报 · *'
  ELSE 1 END`;

// Do not let an older queued list displace a more recent request, even if
// the latter has not yet acquired its own gateway receipt.
export function currentTodayList(db, item, now) {
  try {
    const latest = db.get('SELECT id, dedupe_key ' + recent + ' ORDER BY id DESC LIMIT 1',
      item.key, now - 24 * 3600000);
    return latest?.id === item.id && latest?.dedupe_key === item.dedupeKey;
  } catch { return false; }
}

export function latestTodayReceipt({ db, outbox, owner, target, now, reference }) {
  if (typeof owner !== 'string' || !/^owner:[1-9]\d*$/.test(owner) ||
      target !== 'private:' + owner.slice(6) || !timestamp(now)) return stale;
  const cutoff = now - 24 * 3600000;
  try {
    const row = db.get('SELECT id, dedupe_key ' + recent + ' ORDER BY id DESC LIMIT 1', target, cutoff);
    if (!row) return null;
    if (!Number.isSafeInteger(row.id) || row.id <= 0 || !/^commitment-reply:[a-f0-9]{64}$/.test(row.dedupe_key)) return stale;

    const item = outbox.findByDedupe(row.dedupe_key);
    const p = item?.payload;
    const brief = !!p && (Object.hasOwn(p, 'brief') || String(p.text).startsWith('今日简报 · '));
    const invalid = brief ? staleBrief : stale;
    if (item?.id !== row.id || item.dedupeKey !== row.dedupe_key || item.key !== target ||
        item.kind !== 'commitment-reply' || item.state !== 'sent' || item.receiptConflict) return invalid;
    const message = item.result?.message_id;
    if (!(typeof message === 'string' || Number.isSafeInteger(message)) || !/^-?[1-9]\d*$/.test(String(message))) return invalid;
    if (p?.type !== 'command_reply' || p.owner !== owner || p.atUserId || p.replyToMessageId || p.todayPick ||
        Object.keys(p).sort().join(',') !== (brief ? 'brief,owner,text,today,type,validUntil' : 'owner,text,today,type,validUntil') ||
        typeof p.today !== 'string' || !/^[a-f0-9]{64}$/.test(p.today) || typeof p.text !== 'string' || !p.text) return invalid;
    if (brief && (!p.brief || !p.text.startsWith('今日简报 · ') || p.brief.at > item.createdAt)) return invalid;
    if (!timestamp(item.createdAt) || !timestamp(item.sentAt) || item.updatedAt !== item.sentAt ||
        item.createdAt > item.sentAt || item.sentAt > now || !timestamp(reference) || reference > now ||
        item.sentAt > reference + 999 || !timestamp(p.validUntil) || now >= p.validUntil ||
        p.validUntil > item.createdAt + todayLifetime ||
        new Date(item.createdAt).toDateString() !== new Date(now).toDateString()) return invalid;

    // QQ timestamps have second precision. A different earlier list could
    // still have been visible when the user asked, or arrived out of order.
    const ambiguous = db.get(`SELECT 1 ${recent}
      AND (id>? OR (id<? AND (? OR sent_at>=?) AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json,'$.today') IS NOT ? OR json_extract(payload_json,'$.text') IS NOT ?
      ELSE 1 END)) LIMIT 1`,
      target, cutoff, item.id, item.id, Number(item.sentAt >= reference), item.sentAt, p.today, p.text);
    return ambiguous ? invalid : item;
  } catch {
    return stale;
  }
}
