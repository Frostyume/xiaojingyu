// The durable outbox claim is the reservation. Do not charge pending rows or
// create a second ledger that could survive a failed transport attempt.
const kinds = new Set(['today_digest', 'github_watch', 'optional_followup']);
const pad = n => String(n).padStart(2, '0');
const validTime = at => Number.isSafeInteger(at) && at > 0 && at <= 253402300799999;

export function isBudgetedNotification(item) {
  return item?.kind === 'commitment' && kinds.has(item.payload?.kind);
}

// Called before enqueue and under the SQLite writer lock at final delivery.
// The latter already owns one sending row, so compare all other reservations.
export function quotaDelay({ db, account, session, at, limit, claim }) {
  if (limit === null) return 0;
  if (!Number.isInteger(limit) || limit < 0 || limit > 99) return 60000;
  const { usage, sending } = inspectUsage(db, account, session, at) ?? {};
  if (!usage || (claim && usage.reserved < 1)) return 60000;
  if (usage.used + usage.reserved - (claim ? 1 : 0) < limit) return 0;
  // Independent workers may both own a sending row before either enters
  // its guard. Stagger their rechecks instead of holding both until tomorrow.
  const competing = claim && sending > 1 && usage.used + usage.reserved - sending < limit;
  const wait = competing ? 1200 + ((claim.id * 659) % 3000) : 60000;
  return Math.max(1, Math.min(usage.until - at, wait));
}

export function quotaUsage(db, account, session, at) {
  return inspectUsage(db, account, session, at)?.usage ?? null;
}

function inspectUsage(db, account, session, at) {
  if (typeof account !== 'string' || !/^owner:[1-9]\d*$/.test(account) ||
      session !== 'private:' + account.slice(6) || !validTime(at)) return null;
  const local = new Date(at);
  const day = [local.getFullYear(), pad(local.getMonth() + 1), pad(local.getDate())].join('-');
  const since = new Date(at).setHours(0, 0, 0, 0);
  const until = new Date(at).setHours(24, 0, 0, 0);
  if (at < since || at >= until || !validTime(until)) return null;
  try {
    // An in-flight request can complete after midnight. An unresolved result
    // consumes the day it was recorded, even if subsequently discarded.
    const rows = db.all(
      "SELECT state, updated_at, sent_at, locked_until, result_json, dedupe_key, " +
      "json_extract(payload_json,'$.kind') AS category, json_extract(payload_json,'$.owner') AS principal, " +
      "json_extract(payload_json,'$.target_session') AS target, json_extract(payload_json,'$.type') AS type, " +
      "json_extract(payload_json,'$.dedupe_key') AS marker FROM outbox WHERE key=? AND kind='commitment' AND " +
      "(state='sending' OR sent_at>=? OR (updated_at>=? AND (state IN ('sent','uncertain') " +
      "OR (state='cancelled' AND last_error LIKE '原投递结果未知，%'))))",
      session, since, since);
    let used = 0, reserved = 0, sending = 0;
    for (const row of rows) {
      if (row.category === 'explicit_reminder') continue;
      if (!kinds.has(row.category) || row.principal !== account || row.target !== session ||
          row.type !== 'commitment_notification' || !row.marker || row.marker !== row.dedupe_key ||
          !validTime(row.updated_at) || row.updated_at > at) return null;
      if (row.state === 'sent' && row.sent_at === row.updated_at && row.locked_until === null) {
        const result = JSON.parse(row.result_json);
        const id = result?.message_id;
        if ((typeof id === 'string' || Number.isSafeInteger(id)) && /^-?[1-9]\d*$/.test(String(id)) &&
            result.pendingAttempt === undefined) {
          used++;
          continue;
        }
      }
      if (row.state === 'sending' && row.locked_until > at) sending++;
      reserved++;
    }
    return { usage: { day, used, reserved, at, until }, sending };
  } catch { return null; }
}
