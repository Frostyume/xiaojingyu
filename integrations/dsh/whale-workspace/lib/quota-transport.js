import { validQuotaLimit } from './task-link.js';
import { receiveSetting } from './quiet-transport.js';

function validUsage(value, sent, now) {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'at,day,reserved,until,used') return false;
  const { day, used, reserved, at, until } = value;
  if (![used, reserved, used + reserved, at, until].every(Number.isSafeInteger) ||
      used < 0 || reserved < 0 || at < sent || at > now || until <= now) return false;
  const stamp = new Date(at);
  const pad = n => String(n).padStart(2, '0');
  return day === [stamp.getFullYear(), pad(stamp.getMonth() + 1), pad(stamp.getDate())].join('-') &&
    until === stamp.setHours(24, 0, 0, 0);
}

export function receiveQuota(result, request, link, now, sent) {
  return receiveSetting(result, request, link, now, sent, 'quota', (keys, { limit, usage }) => {
    if (keys !== 'limit,outcome,revision,state,until,updatedAt,usage' ||
        !validQuotaLimit(limit) || !validUsage(usage, sent, now)) throw new Error('Invalid quota response');
    return { fields: { limit, usage }, cleared: limit === null, matches: request.limit === limit,
      expires: usage?.until ?? new Date(sent).setHours(24, 0, 0, 0) };
  });
}
