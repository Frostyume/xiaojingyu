import { createHash, randomBytes } from 'node:crypto';
import { displayMailText, mailAddress } from './mail-api.js';
import { mailAlias } from './mail-vault.js';

const minute = 60000;
const denied = Object.freeze({ state: 'denied' });
const unmatched = '没有匹配的有效邮件申请。请从自己的 DSH 页面重新连接。';
const time = t => Number.isSafeInteger(t) && t > 0 && t <= 253402300799999;
const token = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const headerId = id => typeof id === 'string' && /^m_[a-f0-9]{12}$/.test(id);
const draftId = id => typeof id === 'string' && /^d_[a-f0-9]{12}$/.test(id);
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const empty = (status, alias = '') => ({ status, alias, items: [], more: false });
const drafts = status => ['drafts', 'saved', 'deleted'].includes(status);
const address = s => typeof s === 'string' && mailAddress(s) === s;
const plain = (s, limit) => typeof s === 'string' && !!s && !/\p{Cs}/u.test(s) && displayMailText(s, limit) === s;
const draftBody = s => plain(s, 400) && s.length <= 400;

function requireValid(value) {
  if (!value) throw new Error('邮件不可用');
}

function request(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort().join(',');
  const { op, turn, id, alias } = body;
  if (['mailConnect', 'mailRead', 'mailClose'].includes(op)) return keys === 'op';
  if (!token(turn)) return false;
  if (op === 'mailFetch' || op === 'mailDrafts') return keys === 'alias,op,turn' && mailAlias(alias);
  if (op === 'mailSave') return keys === 'body,id,op,turn' && headerId(id) && draftBody(body.body);
  return op === 'mailDelete' && keys === 'id,op,turn' && draftId(id);
}

// The vault's grant and expiry bind even a mailbox relinked under the same
// alias. Do not keep credential rows or expose these bindings to the page.
function catalog(rows, at) {
  requireValid(Array.isArray(rows) && rows.length > 0 && rows.length <= 32);
  const entries = rows.map(({ alias, provider, grant, until }) => {
    requireValid(mailAlias(alias) && ['gmail', 'outlook', 'qq'].includes(provider) &&
      token(grant) && time(until) && until > at);
    return { alias, provider, grant, until };
  }).sort((a, b) => a.alias.localeCompare(b.alias));
  requireValid(new Set(entries.map(e => e.alias)).size === entries.length &&
    new Set(entries.map(e => e.grant)).size === entries.length);
  return { signature: hash(entries), accounts: entries.map(({ alias, provider }) => ({ alias, provider })),
    limit: Math.min(...entries.map(e => e.until)) };
}

function project(status, alias, page, at) {
  requireValid(time(page?.until) && page.until > at && typeof page.more === 'boolean' &&
    Array.isArray(page.items) && page.items.length <= 5);
  const seen = new Set();
  const items = page.items.map(row => {
    const { id, from, replyTo, subject } = row;
    requireValid(!seen.has(id) && plain(subject, 124));
    seen.add(id);
    if (status === 'headers') {
      requireValid(headerId(id) && (from === null || address(from)) &&
        (replyTo === null || (from !== null && address(replyTo))) && time(row.at));
      return { id, from, replyTo, subject, at: row.at };
    }
    requireValid(draftId(id) && address(from) && address(replyTo) && address(row.address) && draftBody(row.body));
    return { id, from, replyTo, subject, body: row.body, address: row.address };
  });
  return { status, alias, items, more: page.more };
}

// The encrypted workspace mailbox identifies the page. No task, application
// or dialog grant gives it access to mail. No mail text enters the dialog.
export function createMailWorkspace({ mail, owner, allowed, now = Date.now }) {
  let pending, grant, previousTime;

  function reset() {
    pending = grant = previousTime = undefined;
  }

  function observeOwner(principal) {
    const entry = grant || pending;
    if (entry && entry.account !== principal) reset();
  }

  // This path also runs on the supervisor heartbeat. It never opens a vault.
  function expire() {
    try {
      const account = mail && allowed() === true && owner();
      const at = now();
      if (!time(at) || at < previousTime || typeof account !== 'string' || !/^owner:[1-9]\d*$/.test(account)) {
        reset();
        return null;
      }
      observeOwner(account);
      previousTime = at;
      if (pending && at >= pending.until) pending = undefined;
      if (grant && at >= grant.until) grant = undefined;
      if (grant?.job && at >= grant.job.until) {
        grant.job = null;
        grant.view = empty('error', grant.view.alias);
      }
      return { at, account };
    } catch {
      reset();
      return null;
    }
  }

  // Revalidate both before and after reading the local account list. The
  // clock, page, owner or process lock may have changed in the meantime.
  function bound(entry) {
    if (!entry || !expire() || entry !== (grant || pending)) return false;
    try {
      const fresh = catalog(mail.accounts(), now());
      if (fresh.signature === entry.signature && expire() && entry === (grant || pending)) return true;
    } catch { /* fail closed */ }
    if (entry === (grant || pending)) reset();
    return false;
  }

  function consent(text, reference, messageId) {
    const current = expire();
    const entry = grant || pending;
    if (!current || !time(reference) || reference > current.at || current.at - reference >= 2 * minute ||
        !(typeof messageId === 'string' || Number.isSafeInteger(messageId)) ||
        !/^[^\s\p{C}]+$/u.test(String(messageId)) || /^-?0+$/.test(String(messageId)) ||
        (entry && Math.floor(reference / 1000) < Math.floor(entry.at / 1000))) return { text: unmatched };
    if (text === '撤销邮件') {
      reset();
      return { text: '已撤销桌面邮件访问。原账户授权和本地草稿保留。' };
    }
    const code = /^授权邮件 +([a-f0-9]{12})$/i.exec(text)?.[1]?.toLowerCase();
    if (!pending || code !== pending.code || !bound(entry)) return { text: unmatched };
    const id = hash([entry.account, entry.peer, entry.signature, code, String(messageId)]);
    const until = Math.min(entry.limit, current.at + 15 * minute);
    return {
      id,
      text: '已授权此 DSH 页面最多 15 分钟，可查已配对邮箱的未读邮件头，查看、保存和删除本地草稿。不能读邮件正文或发信。发送“撤销邮件”收回访问。',
      committed() {
        if (entry !== pending || !bound(entry) || now() >= until) return;
        grant = { ...entry, id, at: current.at, until, turns: new Set(), view: empty('idle'), job: null };
        pending = undefined;
      },
    };
  }

  function publish(g, status, alias, page) {
    const next = project(status, alias, page, now());
    g.until = Math.min(g.until, page.until);
    g.view = next;
  }

  // Never hold the supervisor's RPC open for an IMAP or OAuth round trip.
  // Both the grant and this individual operation must still be live.
  function fetch(g, alias, deadline, ownsLock) {
    const job = { until: Math.min(g.until, now() + 30000) };
    g.job = job;
    g.view = empty('loading', alias);
    const check = () => g === grant && g.job === job && bound(g) && g.job === job &&
      ownsLock() === true && now() < job.until;
    Promise.resolve().then(() => {
      requireValid(check() && now() < deadline);
      return mail.fetch(alias, check);
    }).then(page => {
      requireValid(check());
      publish(g, 'headers', alias, page);
    }).catch(() => {
      if (g === grant && g.job === job) g.view = empty('error', alias);
    }).finally(() => {
      if (g === grant && g.job === job) g.job = null;
    });
  }

  function operate(g, body, deadline, ownsLock) {
    const { op, turn, id } = body;
    const previous = g.view;
    const alias = body.alias ?? previous.alias;
    const check = () => g === grant && bound(g) && ownsLock() === true && now() < deadline;
    if (turn) {
      if (g.turns.has(turn)) return operate(g, { op: 'mailRead' }, deadline, ownsLock);
      // Consume before touching the store. A failed or lost response must
      // never cause a write to be retried by replaying the same operation.
      g.turns.add(turn);
      if (g.job) return;
    }
    try {
      if (!turn && !drafts(previous.status)) return;
      requireValid(g.accounts.some(a => a.alias === alias) && check());
      if (op === 'mailFetch') return fetch(g, alias, deadline, ownsLock);
      let page, status;
      if (op === 'mailSave') {
        const source = previous.items.find(i => i.id === id);
        requireValid(previous.status === 'headers' && source?.from && source.replyTo);
        status = 'saved';
        page = mail.save(alias, id, body.body, check);
        const first = page?.items?.[0];
        requireValid(first?.body === body.body && first.from === source.from && first.replyTo === source.replyTo);
      } else if (op === 'mailDelete') {
        requireValid(drafts(previous.status) && previous.items.some(i => i.id === id));
        status = 'deleted';
        page = mail.delete(alias, id, check);
        requireValid(!page.items.some(i => i.id === id));
      } else {
        // Re-read in case a draft was deleted on QQ. A replay or read must
        // not announce a previous write as a fresh success.
        status = 'drafts';
        page = mail.drafts(alias, check);
      }
      requireValid(check());
      publish(g, status, alias, page);
    } catch {
      g.view = empty('error', g.accounts.some(a => a.alias === alias) ? alias : '');
    }
  }

  function execute(peer, body, deadline, ownsLock) {
    try {
      const current = expire();
      const scoped = () => ownsLock() === true && now() < deadline;
      if (!current || typeof peer !== 'string' || !peer || !request(body) || !scoped()) return denied;
      if (body.op === 'mailClose') {
        if ((grant || pending)?.peer === peer) reset();
        return { state: 'closed' };
      }
      const entry = grant || pending;
      if (entry && entry.peer !== peer) return body.op === 'mailConnect' ? { state: 'busy' } : denied;
      if (body.op === 'mailConnect' && !entry) {
        let accounts;
        try {
          accounts = mail.accounts();
        } catch (error) {
          if (error?.code === 'mail-vault-unconfigured') return { state: 'setup', code: 'mail-vault-unconfigured' };
          if (error?.code === 'mail-account-unpaired') return { state: 'unpaired', code: 'mail-account-unpaired' };
          throw error;
        }
        if (Array.isArray(accounts) && accounts.length === 0) {
          return { state: 'unpaired', code: 'mail-account-unpaired' };
        }
        const list = catalog(accounts, current.at);
        pending = { ...current, ...list, peer, code: randomBytes(6).toString('hex'),
          until: Math.min(list.limit, current.at + 2 * minute) };
      }
      if (pending && ['mailConnect', 'mailRead'].includes(body.op)) {
        if (!bound(pending) || !scoped()) return denied;
        return { state: 'pending', until: pending.until, code: pending.code };
      }
      const g = grant;
      if (!g || !bound(g) || !scoped()) return denied;
      if (body.turn && !g.turns.has(body.turn) && g.turns.size >= 100) return denied;
      operate(g, body, deadline, ownsLock);
      if (!bound(g) || !scoped()) return denied;
      return { state: 'ready', until: g.until, mail: structuredClone({ accounts: g.accounts, ...g.view }) };
    } catch { reset(); return denied; }
  }

  return { execute, consent, reset, observeOwner, expire, active: id => !!grant && id === grant.id && bound(grant) };
}
