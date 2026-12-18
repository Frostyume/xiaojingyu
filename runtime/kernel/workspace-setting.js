import { createHash, randomBytes } from 'node:crypto';

const minute = 60000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const token = bytes => randomBytes(bytes).toString('hex');
const opaque = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };
const lostAccess = new Error('setting access expired');
const expiredView = new Error('setting view expired');

function validOwner(account, session) {
  return typeof account === 'string' && /^owner:[1-9]\d*$/.test(account) && session === 'private:' + account.slice(6);
}

function valid(spec, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const { name, field } = spec;
  const keys = Object.keys(body);
  if (body.op !== name + 'Save') return keys.length === 1 && keys[0] === 'op' &&
    [name + 'Connect', name + 'Read', name + 'Close'].includes(body.op);
  return keys.length === 4 && [field, 'op', 'turn', 'revision'].every(key => Object.hasOwn(body, key)) &&
    opaque(body.turn) && opaque(body.revision) && (body[field] === null || spec.valid(body[field]));
}

function keysFor(name, { account, session }) {
  if (!validOwner(account, session)) throw Error();
  const tag = digest(['private-' + name + '-v1', account, session]);
  return { key: 'whale-' + name + ':' + tag, generation: 'whale-' + name + '-generation:' + tag };
}

function encode(spec, data, updatedAt) {
  return JSON.stringify({ ...spec.fields(data), updatedAt });
}

// A generation commits to either the exact setting or its deliberate deletion.
// Each setting uses its own namespace and its own owner/session binding.
function seal(key, epoch, raw) {
  return epoch + digest([key, epoch, raw]);
}

function snapshot(spec, db, context) {
  const { key, generation } = keysFor(spec.name, context);
  const { raw, stamp } = db.get('SELECT (SELECT value FROM meta WHERE key=?) AS raw, ' +
    '(SELECT value FROM meta WHERE key=?) AS stamp', key, generation);
  if (stamp === null && raw === null) return { data: null, updatedAt: 0, stamp };
  if (typeof stamp !== 'string' || !/^[a-f0-9]{96}$/.test(stamp) ||
      (raw !== null && (typeof raw !== 'string' || raw.length > 128)) ||
      stamp !== seal(key, stamp.slice(0, 32), raw)) throw Error();
  if (raw === null) {
    if (spec.retainClearTime) throw Error();
    return { data: null, updatedAt: 0, stamp };
  }
  const row = JSON.parse(raw);
  const data = spec.value(row);
  const { updatedAt } = row;
  const cleared = spec.retainClearTime && data === null;
  if ((!cleared && !spec.valid(data)) || !time(updatedAt) || encode(spec, data, updatedAt) !== raw) throw Error();
  return { data, updatedAt, stamp };
}

// Service-side lookup is independent of the temporary desktop editing grant.
// Callers must distinguish "no extra rule" from "cannot verify this rule".
export function readSettingState(spec, db, account, session) {
  try {
    const { data, updatedAt, stamp } = snapshot(spec, db, { account, session });
    if (spec.revisioned) {
      // Scope even the never-configured generation to this principal and service.
      const revision = digest(['setting-revision-v1', spec.name, account, session, stamp]).slice(0, 32);
      return { data, updatedAt, revision };
    }
    return { data, updatedAt };
  }
  catch { throw new Error(spec.error); }
}

export function readSetting(spec, db, account, session) {
  return readSettingState(spec, db, account, session).data;
}

function persist(spec, db, context, before, data, at) {
  if (data === null && before.data === null) return before;
  const { key, generation } = keysFor(spec.name, context);
  const raw = data === null && !spec.retainClearTime ? null : encode(spec, data, at);
  const stamp = seal(key, token(16), raw);
  function put(name, value) {
    if (db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      name, value).changes !== 1) throw Error();
  }
  put(generation, stamp);
  if (raw !== null) put(key, raw);
  else if (db.run('DELETE FROM meta WHERE key=?', key).changes !== 1) throw Error();
  const saved = snapshot(spec, db, context);
  if (saved.stamp !== stamp || saved.updatedAt !== (raw === null ? 0 : at)) throw Error();
  return saved;
}

// Each invocation gets a separate challenge, grant, revocation and view.
// Only the protocol and the meta storage format are shared.
export function createSettingWorkspace(spec, { db, owner, target, allowed, now = Date.now }) {
  const { name, field, label, grantReply, revokeReply } = spec;
  const unmatched = '没有匹配的' + spec.title + '申请，或指令已过期。请在自己的 DSH 小鲸鱼页面重新申请。';
  let pending, grant, revocation, previousTime;
  function reset() {
    pending = grant = revocation = previousTime = undefined;
  }
  function observeOwner(principal) {
    const entry = grant || pending || revocation;
    if (entry && entry.account !== principal) reset();
  }
  function expire() {
    try {
      const account = allowed() === true && owner();
      const session = account && target();
      const at = now();
      if (!validOwner(account, session) || !time(at) || at < previousTime) {
        reset();
        return null;
      }
      observeOwner(account);
      const entry = grant || pending || revocation;
      if (entry && at >= entry.until) reset();
      previousTime = at;
      return { account, session, at };
    } catch { reset(); return null; }
  }

  function consent(input, stamp) {
    const context = expire();
    const entry = grant || pending || revocation;
    if (!context || typeof input !== 'string' || !time(stamp) || stamp > context.at ||
        context.at - stamp >= 2 * minute || (entry && Math.floor(stamp / 1000) < Math.floor(entry.at / 1000))) {
      return { text: unmatched };
    }
    if (input === '撤销' + label) {
      reset();
      previousTime = context.at;
      // The receipt authorizes only its own QQ acknowledgement.
      revocation = { ...context, id: token(32), until: stamp + 2 * minute };
      return { text: revokeReply, id: revocation.id };
    }
    if (!pending || input !== '授权' + label + ' ' + pending.code) return { text: unmatched };
    const id = token(32), until = context.at + 15 * minute;
    return { id, text: grantReply, committed() {
      const current = expire();
      if (!current || pending !== entry || current.at >= until) return;
      grant = { ...context, peer: entry.peer, id, until, turns: new Set() };
      pending = undefined;
    } };
  }

  function show(g, value, outcome, live) {
    const at = live();
    if (!at) return denied;
    const { data, updatedAt, stamp } = value;
    const until = Math.min(at + 30000, g.until, spec.viewEnd?.(at) ?? Infinity);
    const extra = spec.report?.(db, g.account, g.session, at);
    if (spec.report) {
      const current = live();
      if (!current) return denied;
      if (current >= until) return unavailable;
    }
    if (!g.view || g.view.stamp !== stamp || at >= g.view.until || outcome !== 'current') {
      g.view = { stamp, revision: token(16) };
    }
    g.view.until = until;
    return { state: 'ready', until: g.until, revision: g.view.revision, [field]: data,
      updatedAt: data === null ? 0 : updatedAt, outcome, ...extra };
  }

  function execute(peer, body, deadline, ownsLock) {
    try {
      const scoped = () => {
        if (ownsLock() !== true) return null;
        const context = expire();
        return context && context.at < deadline ? context : null;
      };
      if (!valid(spec, body) || typeof peer !== 'string' || !peer || !time(deadline)) return denied;
      const context = scoped();
      if (!context) return denied;
      const entry = grant || pending;
      if (body.op === name + 'Close') {
        if (entry?.peer === peer) reset();
        return { state: 'closed' };
      }
      if (entry && entry.peer !== peer) return body.op === name + 'Connect' ? { state: 'busy' } : denied;
      if (!entry && body.op === name + 'Connect') {
        snapshot(spec, db, context);
        if (scoped()?.account !== context.account) return denied;
        revocation = undefined;
        pending = { ...context, peer, code: token(6), until: context.at + 2 * minute };
      }
      if (pending && body.op !== name + 'Save') return { state: 'pending', code: pending.code, until: pending.until };
      const g = grant;
      if (!g) return denied;
      const live = () => {
        const current = scoped();
        return current && g === grant ? current.at : 0;
      };
      if (body.op !== name + 'Save') {
        const value = snapshot(spec, db, g);
        return show(g, value, 'current', live);
      }
      const view = g.view;
      if (!view) return denied;
      const { revision, turn } = body;
      const data = body[field] === null ? null : spec.value(spec.fields(body[field]));
      const replay = g.turns.has(turn);
      g.turns.add(turn);
      const apply = () => {
        // BEGIN IMMEDIATE may wait for another writer. Recheck the grant,
        // exact displayed generation and time limits while holding the lock.
        if (!live()) return null;
        const value = snapshot(spec, db, g);
        const at = live();
        if (!at) return null;
        if (replay || view !== g.view || revision !== view.revision || at >= view.until || value.stamp !== view.stamp) {
          return { value, outcome: 'stale' };
        }
        const saved = persist(spec, db, g, value, data, at);
        const done = live();
        if (!done) throw lostAccess;
        if (done >= view.until) throw expiredView;
        return { value: saved, outcome: data === null ? 'deleted' : 'saved' };
      };
      let decision;
      try { decision = db.transaction(apply); }
      catch (error) {
        if (error !== expiredView) throw error;
        if (!live()) return denied;
        decision = { value: snapshot(spec, db, g), outcome: 'stale' };
      }
      return decision ? show(g, decision.value, decision.outcome, live) : denied;
    } catch (error) {
      reset();
      return error === lostAccess ? denied : unavailable;
    }
  }

  return { execute, consent, reset, expire, observeOwner,
    active: id => !!expire() && typeof id === 'string' && (grant?.id === id || revocation?.id === id) };
}
