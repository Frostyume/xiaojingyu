import { createHash, randomBytes } from 'node:crypto';
import { desktopDailyGoal } from './schedule-receipt.js';

const lifetime = 120000;
const denied = Object.freeze({ state: 'denied' });
const unmatched = '没有匹配的有效单次审批申请。请在自己的 DSH 页面重新申请。';
const time = t => Number.isSafeInteger(t) && t > 0 && t <= 253402300799999;
const token = s => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function request(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort().join(',');
  if (body.op === 'proposalDecide') return keys === 'accept,id,op,turn' &&
    token(body.turn) && token(body.id) && typeof body.accept === 'boolean';
  return keys === 'op' && ['proposalConnect', 'proposalRead', 'proposalClose'].includes(body.op);
}

// The public row contains only the original unabridged display fields. Keep
// the identity of each issued proof on this side of the encrypted mailbox.
function freeze(entries, at, formatTime) {
  const proofs = new Map(), unique = new Set();
  const rows = entries.map(({ id, goal, first, count, expiresAt, proof }) => {
    if (!token(id) || proofs.has(id) || !proof || typeof proof !== 'object' || unique.has(proof) ||
        !desktopDailyGoal(goal) || !Number.isInteger(count) || count < 2 || count > 31 ||
        !time(expiresAt) || expiresAt <= at || expiresAt > at + 600000 ||
        typeof first !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(first)) throw new Error('invalid preview');
    const start = new Date(first.replace(' ', 'T') + ':00').getTime();
    if (!time(start) || formatTime(start) !== first || start + 60000 <= expiresAt) throw new Error('invalid time');
    proofs.set(id, proof);
    unique.add(proof);
    return Object.freeze({ id, goal, first, count, expiresAt });
  });
  return { proofs, rows, limit: Math.min(...rows.map(r => r.expiresAt)) };
}

// A distinct QQ grant covers one decision on the already delivered daily
// proposals present at connect time. Later proposals require a fresh grant.
export function createProposalWorkspace({ db, owner, target, allowed, approvalSource,
  now = Date.now, formatTime, tasks, runCommand, invalidate }) {
  const { approvals, outbox } = approvalSource || {};
  let pending, grant, previousTime;

  function reset() {
    pending = grant = previousTime = undefined;
  }

  function observeOwner(principal) {
    const entry = grant || pending;
    if (entry && entry.account !== principal) reset();
  }

  function expire() {
    try {
      const account = approvals && outbox && allowed() === true && owner();
      const session = account && target();
      const at = now();
      if (typeof account !== 'string' || !/^owner:[1-9]\d*$/.test(account) ||
          session !== 'private:' + account.slice(6) || !time(at) || at < previousTime) {
        reset();
        return null;
      }
      observeOwner(account);
      previousTime = at;
      const entry = grant || pending;
      if (entry && at >= entry.until) reset();
      return { account, session, at };
    } catch {
      reset();
      return null;
    }
  }

  function live(entry) {
    return !!entry && !!expire() && entry === (grant || pending);
  }

  function current(entry) {
    if (!live(entry)) return false;
    try {
      for (const proof of entry.proofs.values()) {
        if (approvals.desktopCurrent({ owner: entry.account, session: entry.session, proof }) !== true) {
          reset();
          return false;
        }
      }
      return live(entry);
    } catch {
      reset();
      return false;
    }
  }

  function consent(text, reference, messageId) {
    const context = expire();
    const entry = grant || pending;
    if (!context || !time(reference) || reference > context.at || context.at - reference >= lifetime ||
        !(typeof messageId === 'string' || Number.isSafeInteger(messageId)) ||
        !/^[^\s\p{C}]+$/u.test(String(messageId)) || /^-?0+$/.test(String(messageId)) ||
        (entry && Math.floor(reference / 1000) < Math.floor(entry.at / 1000))) return { text: unmatched };
    if (text === '撤销单次审批') {
      reset();
      return { text: '已撤销桌面单次审批。已确认的委托保留，待确认申请仍可在 QQ 核对。' };
    }
    const code = /^授权单次审批 ([0-9a-f]{12})$/.exec(text)?.[1];
    if (!pending || code !== pending.code || !current(entry)) return { text: unmatched };
    const id = hash(['proposal-grant', entry.account, entry.peer, code, String(messageId), entry.rows.map(r => r.id)]);
    const until = Math.min(context.at + lifetime, entry.limit);
    return {
      id,
      text: '已授权此 DSH 页面在最多 2 分钟内，从申请时已送达的 ' + entry.rows.length +
        ' 项每日委托中批准或拒绝一项。批准后会按计划在 QQ 私聊提醒。发送“撤销单次审批”可收回权限。',
      committed() {
        if (pending !== entry || !current(entry) || now() >= until) return;
        grant = { ...entry, id, at: context.at, until, viewUntil: 0, used: false };
        pending = undefined;
      },
    };
  }

  function display(g) {
    const at = now();
    if (g.viewUntil && at >= g.viewUntil) {
      // A delayed request carrying a handle from a stale screen must not
      // become valid again after a refresh. Keep the original proofs.
      const next = new Map();
      g.rows = g.rows.map(row => {
        const id = randomBytes(16).toString('hex');
        next.set(id, g.proofs.get(row.id));
        return Object.freeze({ ...row, id });
      });
      g.proofs = next;
    }
    g.viewUntil = Math.min(at + 30000, g.until);
    return { state: 'ready', until: g.until, proposal: { rows: g.rows.map(row => ({ ...row })) } };
  }

  function decide(g, { id, turn, accept }, scoped) {
    if (g.used || !g.proofs.has(id) || now() >= g.viewUntil) return denied;
    g.used = true;
    let refresh = false;
    const eventId = hash(['proposal-decision', g.id, g.account, g.peer, id, turn, accept]);
    try {
      const result = db.transaction(() => runCommand(() => {
        // BEGIN IMMEDIATE may have waited. Recheck the same batch, page and
        // mailbox lock immediately before applying the single decision.
        if (!current(g) || !scoped()) return denied;
        if (now() >= g.viewUntil) {
          refresh = true;
          return denied;
        }
        const decision = approvals.desktopDecide({
          owner: g.account, session: g.session, proof: g.proofs.get(id), accept, eventId, tasks,
        });
        if (decision?.ok !== true) return denied;
        const taskId = decision.task?.id;
        if (!live(g) || !scoped() || now() >= g.viewUntil || (accept ? typeof taskId !== 'string' || !/^c_[a-f0-9]{16}$/.test(taskId)
          : decision.task !== null)) throw new Error('invalid decision');
        return { state: 'decided', id, accept, taskId: accept ? taskId : null };
      }));
      if (result.state === 'decided') invalidate();
      return result;
    } finally {
      if (grant === g && refresh) g.used = false;
      else if (grant === g) reset();
    }
  }

  function execute(peer, body, deadline, ownsLock) {
    try {
      const context = expire();
      const scoped = () => ownsLock() === true && now() < deadline;
      if (!context || typeof peer !== 'string' || !peer || !request(body) || !scoped()) return denied;
      const entry = grant || pending;
      if (body.op === 'proposalClose') {
        if (entry?.peer === peer) reset();
        return { state: 'closed' };
      }
      if (entry && entry.peer !== peer) return body.op === 'proposalConnect' ? { state: 'busy' } : denied;
      if (!entry && body.op === 'proposalConnect') {
        const rows = approvals.desktopPreview({ owner: context.account, session: context.session, outbox, formatTime });
        if (!Array.isArray(rows) || rows.length > 8 || !scoped()) return denied;
        if (!rows.length) return { state: 'empty' };
        const batch = freeze(rows, context.at, formatTime);
        pending = { ...context, ...batch, peer, code: randomBytes(6).toString('hex'),
          until: Math.min(context.at + lifetime, batch.limit) };
      }
      if (pending && body.op !== 'proposalDecide') {
        if (!current(pending) || !scoped()) return denied;
        return { state: 'pending', code: pending.code, until: pending.until };
      }
      const g = grant;
      if (!g || g.used || !current(g) || !scoped()) return denied;
      if (body.op === 'proposalDecide') return decide(g, body, scoped);
      return display(g);
    } catch { reset(); return denied; }
  }

  return { execute, consent, reset, observeOwner, expire,
    active: id => !!grant && !grant.used && grant.id === id && current(grant) };
}
