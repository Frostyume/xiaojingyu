import { createHash } from 'node:crypto';
import { validRequest } from './task-link.js';

const token = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const valid = ok => { if (!ok) throw new Error('Invalid private memory response'); };
const fields = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) &&
  Object.keys(row).sort().join(',') === keys;
const day = 86400000;
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const signature = ({ id, kind, sensitivity, text, createdAt, updatedAt, expiresAt }) =>
  digest([id, kind, sensitivity, text, createdAt, updatedAt, expiresAt]);
const referenceDigest = ({ id, text, expiresAt }) => digest([id, text, expiresAt]);
const error = state => ({ ok: true, value: { state } });

function checkItem(item, now) {
  valid(fields(item, 'createdAt,expiresAt,id,kind,sensitivity,text,updatedAt'));
  const { id, kind, sensitivity, text, createdAt, updatedAt, expiresAt } = item;
  valid(token(id) && ['identity', 'preference', 'relationship', 'project', 'event', 'task', 'fact'].includes(kind) &&
    ['private', 'local'].includes(sensitivity) &&
    typeof text === 'string' && text && text === text.trim() && text.length <= 240 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(text) &&
    [createdAt, updatedAt, expiresAt].every(Number.isSafeInteger) &&
    0 < createdAt && createdAt <= updatedAt && updatedAt <= now && now < expiresAt && expiresAt <= 253402300799999 &&
    [1, 7, 30, 90].includes((expiresAt - updatedAt) / day));
}

// This capability belongs to one authenticated renderer view. The QQ
// question and model answer are compared by digest, never cached as text.
// A pending receipt proves the user selected a pre-arrival handoff on
// this exact view. It carries no draft body or existence indicator.
const collections = new WeakMap();
const questions = new WeakMap(), replies = new WeakMap(), pending = new WeakMap();
const receipt = r => digest([r.mobile, r.ask, r.id, r.revision, r.text]);
function approved(request, link, now) {
  const proof = replies.get(link);
  return !!proof && proof.identity === link.identity && proof.session === link.session &&
    now >= proof.at && now < proof.until && proof.digest === receipt(request);
}
export function dispatchMemory(request, link, now) {
  if (request.op === 'memoryReply') {
    if (!memoryAccess(request, link, now)) return false;
    pending.set(link, { turn: request.turn, ...replies.get(link) });
  } else pending.delete(link);
  replies.delete(link);
  if (request.op === 'memoryAsk' && request.mobile) return memoryAccess(request, link, now);
  questions.delete(link);
  return true;
}

export function memoryAccess(request, link, now) {
  if (!validRequest(request)) return false;
  if (request.op === 'memoryConnect') return !link;
  if (!link) return false;
  if (request.op === 'memoryClose') return true;
  if (link.asking) return false;
  if (request.op === 'memoryRead') return true;
  if (request.op === 'memoryInbox' || request.op === 'memoryDraftInbox') return link.authorized === true && now >= link.displayedAt && now < link.until;
  if (link.authorized !== true || link.revision !== request.revision || !Number.isSafeInteger(now) ||
      !(link.displayedAt <= now && now < link.visibleUntil && link.visibleUntil <= link.until) ||
      !(link.rows instanceof Map)) return false;
  if (request.op === 'memoryReply') return !!link.rows.get(request.id)?.reference && approved(request, link, now);
  if (request.op === 'memoryAsk' && request.mobile) {
    const q = questions.get(link);
    if (!q || q.id !== request.mobile || q.digest !== digest(request.text) || q.revision !== request.revision ||
        now < q.at || now >= q.until) return false;
  }
  if (request.op === 'memorySave') return request.id === '' || link.rows.has(request.id);
  if (request.op === 'memoryForget') return link.rows.has(request.id);
  return ['memoryAsk', 'memoryExport'].includes(request.op) && !!link.rows.get(request.id)?.reference;
}

// Enforce the displayed selection even when two rows have the same body.
// Keep only a digest in the host link, never a second copy of the notebook.
export function receiveMemory(result, request, link, now) {
  const { state, until, items, revision, outcome } = result;
  const { op } = request;
  if (op === 'memoryReply' || state === 'accepted') {
    const sent = pending.get(link);
    pending.delete(link);
    valid(op === 'memoryReply' && sent && sent.turn === request.turn && sent.digest === receipt(request) &&
      sent.identity === link.identity && sent.session === link.session && sent.at <= now && now < sent.until &&
      fields(result, 'state') && ['accepted', 'denied', 'invalid', 'unavailable', 'busy'].includes(state));
    return { state };
  }
  if (['denied', 'busy', 'closed', 'unavailable', 'unconfigured', 'invalid', 'full'].includes(state)) {
    valid(fields(result, 'state') && (state !== 'closed' || op === 'memoryClose') &&
      (state !== 'full' || op === 'memorySave'));
    return { state };
  }
  valid(Number.isSafeInteger(until) && until > now && until <= now + 900000 && (!link.authorized || until === link.until));
  const collect = link.collectDraft === true;
  const original = collections.get(link);
  if (op === 'memoryConnect') valid(validRequest(request) && collect === (request.collect === 'draft-v1'));
  if (collect && !link.authorized) {
    // Both clocks are local. A response minted before the view existed
    // cannot approve an earlier draft even if its deadline is still live.
    const issued = until - (state === 'pending' ? 120000 : 900000);
    valid(Number.isSafeInteger(link.created) && issued >= link.created && issued <= now);
    valid(op === 'memoryConnect' ? !original && state === 'pending' :
      op === 'memoryRead' && original && original.identity === link.identity && original.session === link.session &&
      now >= original.at && (state === 'pending' || (state === 'ready' && issued < original.until)));
  }
  if (state === 'pending') {
    valid(!link.authorized && ['memoryConnect', 'memoryRead'].includes(op) &&
      fields(result, collect ? 'code,collect,state,until' : 'code,state,until') &&
      until <= now + 120000 && typeof result.code === 'string' && /^[a-f0-9]{12}$/.test(result.code));
    if (collect) {
      valid(result.collect === 'draft-v1');
      if (original) valid(original.until === until && original.digest === digest(result.code));
      else collections.set(link, { at: now, until, digest: digest(result.code), identity: link.identity, session: link.session });
    }
    return { state, until, code: result.code, remainingMs: until - now, ...(collect && { collect: result.collect }) };
  }
  valid(token(revision));
  if (op === 'memoryExport' || state === 'export') {
    const { item } = result;
    valid(op === 'memoryExport' && state === 'export' && fields(result, 'item,revision,state,until') &&
      memoryAccess(request, link, now) && revision === request.revision);
    checkItem(item, now);
    valid(item.sensitivity === 'private' && item.id === request.id &&
      signature(item) === link.rows.get(item.id).signature);
    // Returning one record does not renew the displayed list or its grant.
    return { state, until, revision, item, remainingMs: link.visibleUntil - now };
  }
  if (state === 'reference') {
    valid(op === 'memoryAsk' && fields(result, 'expiresAt,id,revision,state,text,until') &&
      memoryAccess(request, link, now) && revision === request.revision && result.id === request.id &&
      result.expiresAt > now && link.rows.get(result.id).reference.wire === referenceDigest(result));
    return { state, text: result.text };
  }
  const collecting = op === 'memoryDraftInbox';
  const inbox = collecting || op === 'memoryInbox';
  const incoming = op === 'memoryInbox' && Object.hasOwn(result, 'mobile');
  const hasDraft = collecting && Object.hasOwn(result, 'draft');
  valid(!inbox || memoryAccess(request, link, now));
  valid(state === 'ready' && fields(result, hasDraft ? 'draft,items,outcome,revision,state,until' :
    incoming ? 'items,mobile,outcome,revision,state,until' : 'items,outcome,revision,state,until') &&
    Array.isArray(items) && items.length <= 8);
  const rows = new Map();
  let visibleUntil = Math.min(now + 30000, until);
  for (const item of items) {
    checkItem(item, now);
    valid(!rows.has(item.id));
    rows.set(item.id, { signature: signature(item), reference: item.sensitivity === 'private'
      ? { wire: referenceDigest(item), content: digest([item.id, item.text]) } : null });
    visibleUntil = Math.min(visibleUntil, item.expiresAt);
  }
  if (op === 'memoryRead' || inbox || (op === 'memoryConnect' && !collect)) {
    valid(outcome === 'current');
    if (link.authorized && revision === link.revision) {
      valid(rows.size === link.rows.size && items.every(item =>
        link.rows.get(item.id)?.signature === rows.get(item.id).signature));
    }
  } else {
    // A just-expired update may legitimately refresh the list as stale.
    // Only export is forbidden from returning a replacement list.
    valid(validRequest(request) && link.authorized === true && link.revision === request.revision &&
      revision !== request.revision && (op !== 'memoryAsk' || link.rows.get(request.id)?.reference));
    if (outcome === 'saved') {
      valid(op === 'memorySave' && items.some(item =>
        (request.id ? item.id === request.id : !link.rows.has(item.id)) && item.text === request.text &&
        item.kind === request.kind && item.sensitivity === request.sensitivity &&
        item.expiresAt - item.updatedAt === request.days * day));
    } else if (outcome === 'forgotten') valid(op === 'memoryForget' && !rows.has(request.id));
    else valid(outcome === 'stale' && ['memoryAsk', 'memorySave', 'memoryForget'].includes(op));
  }
  // A one-shot draft can shorten the visible window. It has no question
  // handle, grants no model access and is never kept in the host link.
  let draft;
  if (hasDraft) {
    const d = result.draft;
    valid(fields(d, 'text,until') && Number.isSafeInteger(d.until) && d.until > now &&
      d.until <= Math.min(until, now + 120000) && typeof d.text === 'string' &&
      d.text.length > 0 && d.text.length <= 240 && d.text === d.text.trim() &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(d.text) &&
      !/\[CQ:/iu.test(d.text.normalize('NFKC').replace(/\s/gu, '')));
    visibleUntil = Math.min(visibleUntil, d.until);
    draft = { text: d.text, remainingMs: visibleUntil - now };
  }
  let mobile;
  questions.delete(link);
  if (incoming) {
    const q = result.mobile;
    valid(fields(q, 'id,text,until') && token(q.id) && Number.isSafeInteger(q.until) &&
      q.until > now && q.until <= Math.min(until, now + 120000) &&
      validRequest({ op: 'memoryAsk', id: q.id, revision, turn: q.id, text: q.text }));
    mobile = { id: q.id, text: q.text, remainingMs: q.until - now };
    questions.set(link, { id: q.id, digest: digest(q.text), revision, until: q.until, at: now });
  }
  collections.delete(link);
  Object.assign(link, { authorized: true, until, revision, displayedAt: now, visibleUntil, rows });
  return { state, until, items, revision, outcome, remainingMs: visibleUntil - now,
    ...(mobile && { mobile }), ...(draft && { draft }) };
}

// The first model request contains only the question. A tool read and
// presentation of its answer each require a fresh, owner-bound list.
export async function answerMemory(model, reference, request, link, signal, bound, reread, { localAnswer = false } = {}) {
  let last = Date.now();
  if (request?.op !== 'memoryAsk' || !memoryAccess(request, link, last)) return error('denied');
  const { id, text: question } = request;
  const { revision, until, identity, session } = link;
  const visibleUntil = Math.min(link.visibleUntil, request.mobile ? questions.get(link).until : until);
  questions.delete(link);
  const selected = link.rows.get(id);
  const original = selected.signature, content = selected.reference.content;
  if (reference?.state !== 'reference' || typeof reference.text !== 'string' ||
      digest([id, reference.text]) !== content) return error('denied');

  let active = true, attempted = false, accessed = false, failure;
  function current() {
    if (!active) return false;
    try {
      const live = !signal.aborted && bound() === true;
      const at = Date.now(), row = link.rows.get(id);
      if (live && !signal.aborted && link.identity === identity && link.session === session &&
          link.authorized === true && link.revision === revision && link.until === until &&
          row?.signature === original && row.reference?.content === content &&
          Number.isSafeInteger(at) && at >= last && at >= link.displayedAt &&
          at < visibleUntil && at < link.visibleUntil && at < until) {
        last = at;
        return true;
      }
    } catch { /* Losing the authenticated peer is final for this question. */ }
    active = false;
    return false;
  }
  function refuse(reason = 'denied') {
    active = false;
    failure ??= reason;
    throw new Error('无法核实所选记忆。');
  }
  async function verify() {
    if (!current()) refuse();
    let pending;
    // requestTask checks memoryAccess synchronously. Restore the guard before
    // yielding to the mailbox so a second renderer action cannot slip in.
    link.asking = false;
    try { pending = reread(); } finally { link.asking = true; }
    const fresh = await pending;
    link.visibleUntil = Math.min(visibleUntil, link.visibleUntil);
    if (!current()) refuse();
    if (fresh?.value?.state === 'busy' || fresh?.error?.code === 'busy') refuse('busy');
    const value = fresh?.value;
    if (fresh?.ok !== true || value?.state !== 'ready' || value.outcome !== 'current' ||
        value.revision !== revision || value.until !== until || !Array.isArray(value.items)) refuse();
    const matches = value.items.filter(item => item?.id === id);
    if (matches.length !== 1 || matches[0].sensitivity !== 'private' || signature(matches[0]) !== original) refuse();
    return matches[0].text;
  }
  // Preparing either provider call and advancing the native loop can take
  // time. A cached view does not prove the bridge still permits disclosure.
  // This guard can return only a boolean, once for each send boundary.
  let checked = 0, checking = false;
  async function verifySelectedMemory(...args) {
    if (args.length || checking || attempted !== accessed || checked !== Number(accessed)) refuse();
    checking = true;
    checked++;
    try {
      await verify();
      if (!current()) refuse();
      return true;
    } catch { refuse(); }
    finally { checking = false; }
  }
  async function readSelectedMemory(...args) {
    if (attempted || checking || args.length) refuse();
    attempted = true;
    try {
      const value = await verify();
      if (!current() || digest([id, value]) !== content) refuse();
      accessed = true;
      return value;
    } catch { refuse(); }
  }

  link.asking = true;
  try {
    // Release the outer requestTask mailbox before even an eager tool call.
    await Promise.resolve();
    if (!current()) return error('denied');
    if (model.ready() !== true) return error('offline');
    const text = await model.ask({
      text: question, persona: '小鲸鱼。仅回答这次提问，不宣称记住了内容。',
      history: [], current, signal, readSelectedMemory, verifySelectedMemory
    });
    if (!accessed || !current() || typeof text !== 'string' || !text.trim()) return error(failure ?? 'denied');
    await verify();
    if (!current()) return error('denied');
    const remainingMs = Math.min(visibleUntil, link.visibleUntil) - last;
    if (remainingMs <= 0 || remainingMs > 30000) return error('unavailable');
    // Chat can consume a mobile question without minting a return receipt.
    if (request.mobile && !localAnswer) {
      const reply = { mobile: request.mobile, ask: request.turn, id, revision, text };
      replies.set(link, { identity, session, at: last, until: last + remainingMs, digest: receipt(reply) });
    }
    return { ok: true, value: { state: 'answer', text, remainingMs } };
  } catch {
    return error(failure ?? (current() ? 'unavailable' : 'denied'));
  } finally {
    active = false;
    link.asking = false;
    link.visibleUntil = Math.min(visibleUntil, link.visibleUntil);
  }
}
