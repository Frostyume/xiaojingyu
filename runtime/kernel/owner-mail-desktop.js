import { displayMailText, mailAddress } from './mail-api.js';
import { mailAlias } from './mail-vault.js';

const failure = () => new Error('未能核对邮箱、授权或本地草稿，请重新查询。');
function requireValid(condition) {
  if (!condition) throw failure();
}
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const plain = (value, limit) => typeof value === 'string' && !!value && !/\p{Cs}/u.test(value) &&
  value === displayMailText(value, limit);
const address = value => typeof value === 'string' && value === mailAddress(value);
const messageId = value => typeof value === 'string' && /^m_[a-f0-9]{12}$/.test(value);
const draftId = value => typeof value === 'string' && /^d_[a-f0-9]{12}$/.test(value);

function account(row, at) {
  requireValid(mailAlias(row.alias) && ['gmail', 'outlook', 'qq'].includes(row.provider) &&
    typeof row.grant === 'string' && /^[a-f0-9]{32}$/.test(row.grant) && time(row.until) && row.until > at);
  const { alias, provider, grant, until } = row;
  return { alias, provider, grant, until };
}

// Internal typed interface for the separately authorized desktop mail view.
// It has no transport, model, send operation or arbitrary command parser.
export function createDesktopMail({ db, vault, owner, target, now, allowed, live, load, headers,
  saveHeader, saveDraft, removeDraft, recentDrafts, read }) {
  function scope() {
    const principal = owner(), start = now();
    function current() {
      return allowed() === true && owner() === principal && target() === 'private:' + principal.slice(6) &&
        time(now()) && now() >= start;
    }
    requireValid(vault && /^owner:[1-9]\d*$/.test(principal) && time(start) && current());
    return { principal, current };
  }

  function accounts() {
    if (!vault) throw Object.assign(failure(), { code: 'mail-vault-unconfigured' });
    try {
      const { principal, current } = scope();
      if (typeof vault.initialized === 'function' && !vault.initialized()) {
        throw Object.assign(failure(), { code: 'mail-vault-unconfigured' });
      }
      const rows = vault.list(principal);
      requireValid(Array.isArray(rows));
      const list = rows.map(row => account(row, now()));
      requireValid(current());
      return list;
    } catch (error) {
      if (error?.code === 'mail-vault-unconfigured' || error?.code === 'mail-account-unpaired') throw error;
      if (error?.code === 'ENOENT') throw Object.assign(failure(), { code: 'mail-vault-unconfigured' });
      throw failure();
    }
  }

  function access(alias, check) {
    const { principal, current } = scope();
    const authorized = () => check() === true && current();
    requireValid(mailAlias(alias) && authorized());
    const row = vault.get(principal, alias);
    requireValid(row?.owner === principal && row.alias === alias && address(row.address));
    account(row, now());
    return { row, authorized };
  }

  // Lock only around local work. Recheck the page and the actual mailbox
  // grant after waiting for the lock and once more before committing.
  function commit(row, authorized, work) {
    return db.transaction(() => {
      requireValid(authorized() && live(row));
      const page = work();
      requireValid(live(row) && authorized() && time(page.until) && now() < page.until);
      return page;
    });
  }

  async function fetch(alias, check) {
    try {
      const { row, authorized } = access(alias, check);
      return await load(row, authorized, (current, data) => {
        const safe = headers(data);
        return commit(current, authorized, () => {
          let until = current.until;
          const items = safe.items.map(item => {
            requireValid(plain(item.subject, 120));
            const saved = saveHeader(current, item);
            until = Math.min(until, saved.until);
            return { id: saved.id, from: item.from, replyTo: item.replyTo, subject: item.subject, at: item.at };
          });
          return { items, more: safe.more, until };
        });
      });
    } catch { throw failure(); }
  }

  function page(row) {
    const recent = recentDrafts(row);
    let until = row.until;
    const items = recent.items.map(item => {
      const { id, from, replyTo, subject, body, address: sender } = item;
      requireValid(draftId(id) && item.alias === row.alias && sender === row.address && address(from) &&
        address(replyTo) && plain(subject, 124) && plain(body, 400) && body.length <= 400);
      until = Math.min(until, item.until);
      return { id, from, replyTo, subject, body, address: sender };
    });
    return { items, more: recent.more, until };
  }

  function drafts(alias, check) {
    try {
      const { row, authorized } = access(alias, check);
      return commit(row, authorized, () => page(row));
    } catch { throw failure(); }
  }

  function save(alias, id, body, check) {
    try {
      requireValid(messageId(id) && plain(body, 400) && body.length <= 400);
      const { row, authorized } = access(alias, check);
      return commit(row, authorized, () => {
        const item = read(row, id);
        requireValid(item && address(item.from) && address(item.replyTo) && plain(item.subject, 120));
        const saved = saveDraft(row, item, body);
        const result = page(row);
        requireValid(saved && result.items[0]?.id === saved.id && now() < item.until);
        return result;
      });
    } catch { throw failure(); }
  }

  function remove(alias, id, check) {
    try {
      requireValid(draftId(id));
      const { row, authorized } = access(alias, check);
      return commit(row, authorized, () => {
        const item = read(row, id);
        requireValid(item && item.alias === alias && item.address === row.address);
        removeDraft(id);
        const result = page(row);
        requireValid(!result.items.some(entry => entry.id === id) && now() < item.until);
        return result;
      });
    } catch { throw failure(); }
  }

  return { accounts, fetch, drafts, save, delete: remove };
}
