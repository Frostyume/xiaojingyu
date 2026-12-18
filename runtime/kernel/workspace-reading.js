// The task mailbox authenticates the page. Reading a bibliography requires
// a separate, in-memory QQ consent and never authorizes a task or app change.
import { createHash, randomBytes } from 'node:crypto';
import { readingPage, savedPapers } from './owner-reading.js';

const minute = 60000;
const denied = Object.freeze({ state: 'denied' });
const unmatched = '没有匹配的有效阅读清单申请。请在自己的 DSH 工作台重新申请。';
const paperSize = 3;
const validId = id => typeof id === 'string' && /^p_[a-f0-9]{16}$/.test(id);

// Keep only stamps and ids in this grant. A fresh read always proves the
// current contents. Neither a browser visit nor a library read is a choice.
function paperResult(active, all, body) {
  const batch = active.batch;
  active.batch = null;
  const ticket = randomBytes(16).toString('hex');
  const result = (mode, rows, page = 0, total = rows.length) =>
    ({ state: 'ready', until: active.until, paper: { mode, page, total, ticket, rows } });
  const changed = () => {
    // Do not silently substitute the first paper after removal or replacement.
    active.choice = null;
    return result('changed', []);
  };
  if (body.op === 'readingPick') {
    const index = batch.ids.indexOf(body.id);
    const current = all.slice(batch.start, batch.start + paperSize);
    if (all.length !== batch.total || current.length !== batch.stamps.length ||
        current.some((item, i) => item.stamp !== batch.stamps[i])) return changed();
    active.choice = current[index].stamp;
    return result('chosen', [current[index].row]);
  }
  if (body.op === 'readingRecall' && active.choice !== undefined) {
    const selected = all.find(item => item.stamp === active.choice);
    return selected ? result('chosen', [selected.row]) : changed();
  }
  const page = Math.min(body.page ?? 0, Math.max(0, Math.ceil(all.length / paperSize) - 1));
  const start = page * paperSize;
  const items = all.slice(start, start + paperSize);
  const rows = items.map(item => item.row);
  active.batch = { ticket, start, total: all.length, ids: rows.map(row => row.id), stamps: items.map(item => item.stamp) };
  return result('candidates', rows, page, all.length);
}

export function createReadingWorkspace({ db, owner, allowed, now = Date.now }) {
  let pending, grant, previousTime;

  function reset() {
    pending = grant = previousTime = undefined;
  }

  function expire() {
    try {
      const at = now();
      const account = allowed() === true && owner();
      if (!Number.isSafeInteger(at) || at <= 0 || typeof account !== 'string' || !/^owner:[1-9]\d*$/.test(account) ||
          at < previousTime || (pending && pending.account !== account) || (grant && grant.account !== account)) {
        reset();
        return null;
      }
      previousTime = at;
      if (pending && at >= pending.until) pending = undefined;
      if (grant && at >= grant.until) grant = undefined;
      return { at, account };
    } catch {
      reset();
      return null;
    }
  }

  function consent(text, reference, messageId) {
    if (text === '撤销阅读清单') {
      reset();
      return { text: '已撤销阅读清单访问，原有收藏保持不变。' };
    }
    const current = expire();
    const request = pending;
    const code = /^授权阅读清单\s+([a-f0-9]{12})$/i.exec(text)?.[1]?.toLowerCase();
    if (!current || !request || code !== request.code || !messageId ||
        !Number.isSafeInteger(reference) || reference <= 0 || reference + 999 < request.at ||
        reference > current.at + 999) return { text: unmatched };

    const id = createHash('sha256').update(JSON.stringify([request.account, request.peer, code, messageId])).digest('hex');
    return {
      id,
      text: '已授权该 DSH 页面只读查看阅读清单，15 分钟后失效。随时发送“撤销阅读清单”收回权限。',
      committed() {
        if (!expire() || pending !== request) return;
        grant = { id, account: request.account, peer: request.peer, until: current.at + 15 * minute };
        pending = undefined;
      },
    };
  }

  function execute(peer, body) {
    const current = expire();
    if (!current || typeof peer !== 'string' || !peer || !body || typeof body !== 'object' || Array.isArray(body)) return denied;
    const { op, page } = body;
    const keys = Object.keys(body).sort().join(',');
    const locate = op === 'readingLocate';
    const paper = op === 'readingRecall' || op === 'readingCandidates' || op === 'readingPick';
    if (op === 'readingList' || locate) {
      if (keys !== (locate ? 'id,op,page' : 'op,page') || !Number.isInteger(page) || page < 0 || page > 19) return denied;
      if (locate && !validId(body.id)) return denied;
    } else if (paper) {
      if (op !== 'readingRecall' && grant?.peer !== peer) return denied;
      if (op === 'readingRecall' && keys !== 'op') return denied;
      if (op === 'readingCandidates' && (keys !== 'op,page' || !Number.isSafeInteger(page) || page < 0 || page >= 34)) return denied;
      if (op === 'readingPick' && (keys !== 'id,op,ticket' || !validId(body.id) || !grant.batch ||
          body.ticket !== grant.batch.ticket || !grant.batch.ids.includes(body.id))) return denied;
    } else if (keys !== 'op' || !['readingConnect', 'readingClose'].includes(op)) return denied;
    if (op === 'readingClose') {
      if (pending?.peer === peer) pending = undefined;
      if (grant?.peer === peer) grant = undefined;
      return { state: 'closed' };
    }
    if (op === 'readingConnect' && grant?.peer !== peer) {
      if (pending && pending.peer !== peer) return { state: 'busy' };
      pending ??= { ...current, peer, code: randomBytes(6).toString('hex'), until: current.at + 2 * minute };
    }
    if (pending?.peer === peer) return { state: 'pending', code: pending.code, until: pending.until };
    if (grant?.peer !== peer) return denied;

    const active = grant;
    try {
      if (paper) {
        const batch = active.batch;
        const all = savedPapers(db, active.account);
        if (!expire() || grant !== active || active.batch !== batch) return denied;
        return paperResult(active, all, body);
      }
      active.batch = null;
      const result = readingPage(db, active.account, page ?? 0, locate ? body.id : null);
      if (!expire() || grant !== active) return denied;
      return { state: 'ready', until: active.until, page: result.page, total: result.total,
        ...(locate ? { found: result.found } : {}),
        rows: result.rows.map(({ id, title, link, at }) => ({ id, title, link, at })) };
    } catch {
      reset();
      return denied;
    }
  }

  return { execute, consent, reset, expire, active: id => !!expire() && !!grant && grant.id === id };
}
