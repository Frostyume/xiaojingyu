// A decision belongs only to the last validated, briefly visible native view.
// Keep a digest, never approval text, on the per-peer transport link.
import { createHash } from 'node:crypto';
import { validTrackPlan } from './task-link.js';

const shape = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === keys;
const invalid = () => { throw new Error('invalid proposal view'); };
const token = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const time = v => Number.isSafeInteger(v) && v > 0 && v < 253402300800000;

export function receiveProposal(result, body, link, now, requested = now) {
  if (shape(result, 'state') && ['closed', 'denied', 'busy', 'empty'].includes(result.state)) return result;
  if (body.op === 'proposalDecide') {
    if (!shape(result, 'accept,id,state,taskId') || result.state !== 'decided' || !link.authorized ||
        !link.rows.has(body.id) || result.id !== body.id || typeof body.accept !== 'boolean' || result.accept !== body.accept ||
        (body.accept ? typeof result.taskId !== 'string' || !/^c_[a-f0-9]{16}$/.test(result.taskId) : result.taskId !== null)) invalid();
    return result;
  }
  if (!['proposalConnect', 'proposalRead'].includes(body.op) || !time(result?.until) ||
      result.until <= now || result.until > now + 120000) invalid();
  if (result.state === 'pending') {
    if (!shape(result, 'code,state,until') || link.authorized || typeof result.code !== 'string' ||
        !/^[0-9a-f]{12}$/.test(result.code)) invalid();
    return { ...result, remainingMs: result.until - now };
  }
  if (!shape(result, 'proposal,state,until') || result.state !== 'ready' ||
      !shape(result.proposal, 'rows') || !Array.isArray(result.proposal.rows) ||
      !result.proposal.rows.length || result.proposal.rows.length > 8 ||
      (link.authorized && result.until > link.until)) invalid();
  const rows = new Set();
  for (const row of result.proposal.rows) {
    if (!shape(row, 'count,expiresAt,first,goal,id') || !token(row.id) || rows.has(row.id) ||
        typeof row.goal !== 'string' || !row.goal || row.goal.length > 200 || row.goal.trim() !== row.goal ||
        /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(row.goal) ||
        /\p{Nd}{6}|授权|审批|确认委托|拒绝委托/u.test(row.goal.normalize('NFKC').replace(/\s/gu, '')) ||
        typeof row.first !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d$/.test(row.first) ||
        !Number.isInteger(row.count) || row.count < 2 || row.count > 31 ||
        !time(row.expiresAt) || row.expiresAt < result.until || row.expiresAt > now + 600000) invalid();
    rows.add(row.id);
  }
  // After preview expiry the bridge rotates all handles. Decisions must
  // target the new ids, while the displayed plans must still match exactly.
  const contents = result.proposal.rows.map(({ goal, first, count, expiresAt }) => [goal, first, count, expiresAt]);
  const digest = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
  if (link.authorized) {
    if (link.digest !== digest) invalid();
    const previous = [...link.rows], changed = [...rows].some((id, i) => id !== previous[i]);
    if (changed && (now < link.visibleUntil || [...rows].some(id => link.rows.has(id)))) invalid();
    if (!changed && requested >= link.latestUntil) invalid();
  }
  // The bridge starts its preview between request and response. Display
  // only the guaranteed interval; allow handle rotation in the overlap.
  const remainingMs = Math.min(requested + 30000, result.until) - now;
  if (remainingMs <= 0 || requested > now) invalid();
  Object.assign(link, { authorized: true, until: result.until, rows, digest, visibleUntil: now + remainingMs, latestUntil: now + 30000 });
  return { ...result, remainingMs };
}

// Check the exact weekly scope on both sides of the renderer boundary. The
// link retains only its digest, so the server cannot substitute another plan.
function trackKey(plan) {
  return JSON.stringify([plan.goal, plan.acceptance, plan.steps, plan.weekday, plan.time, plan.count]);
}

function validTrackFirst(first, plan) {
  if (typeof first !== 'string' || !/^\d{4}-\d{2}-\d{2} \d\d:\d\d$/.test(first) ||
      first.slice(11) !== plan.time) return false;
  const day = new Date(first.slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === first.slice(0, 10) &&
    (day.getUTCDay() || 7) === plan.weekday;
}

const trackDigest = plan => createHash('sha256').update(trackKey(plan)).digest('hex');

export function receiveTrack(result, body, link, now, requested) {
  if (shape(result, 'state') && ['denied', 'busy', 'invalid', 'stale', 'duplicate'].includes(result.state)) return result;
  if (body.op === 'trackClose') {
    if (!shape(result, 'state') || result.state !== 'closed') invalid();
    return result;
  }
  if (body.op === 'trackDecide') {
    if (!shape(result, 'accept,id,state,taskId') || result.state !== 'decided' ||
        !link.authorized || result.id !== body.id || result.id !== link.id || now >= link.until ||
        result.accept !== body.accept || typeof result.taskId !== 'string' ||
        (body.accept ? !/^c_[0-9a-f]{16}$/.test(result.taskId) : result.taskId !== '')) invalid();
    return result;
  }
  if (!time(result?.until) || result.until <= now || result.until > now + 120000 || now < requested) invalid();
  if (result.state === 'pending') {
    if (!shape(result, 'code,state,until') || typeof result.code !== 'string' ||
        !/^[a-f0-9]{12}$/.test(result.code) || link.authorized) invalid();
    const mark = createHash('sha256').update(result.code).digest('hex');
    if (body.op === 'trackConnect' && !link.scope && validTrackPlan(body.plan)) {
      link.scope = trackDigest(body.plan);
      link.challenge = mark;
      link.until = result.until;
    } else if (body.op !== 'trackRead' || mark !== link.challenge || result.until !== link.until) invalid();
  } else {
    if (!shape(result, 'first,id,plan,state,until') || result.state !== 'ready' || body.op !== 'trackRead' ||
        !token(result.id) || !validTrackPlan(result.plan) || trackDigest(result.plan) !== link.scope ||
        !validTrackFirst(result.first, result.plan) ||
        (link.authorized && (result.id !== link.id || result.until !== link.until || result.first !== link.first))) invalid();
    link.id = result.id;
    link.first = result.first;
    link.until = result.until;
    link.authorized = true;
  }
  return { ...result, remainingMs: result.until - now };
}
