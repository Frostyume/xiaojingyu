import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { isHardened } from './state-acl.mjs';
import { openCredentialDatabase } from './db.js';
import { mailAddress, mailProvider } from './mail-api.js';

const duration = 30 * 86400000;
export const mailAlias = id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(id);
function verify(condition) {
  if (!condition) throw new Error('邮件授权不可用，请在本机核对账户和密钥文件');
}
export function qqCredentials(value) {
  return value?.provider === 'qq' && typeof value.address === 'string' &&
    value.address.endsWith('@qq.com') && mailAddress(value.address) === value.address &&
    typeof value.authorizationCode === 'string' && /^[a-zA-Z0-9]{8,128}$/.test(value.authorizationCode);
}

const mac = (key, parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
function encode(key, binding, data) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(binding)));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}
function decode(key, binding, data) {
  verify(typeof data === 'string' && data.length <= 160000);
  const packet = Buffer.from(data, 'base64url');
  verify(packet.length >= 28 && packet.toString('base64url') === data);
  const cipher = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12));
  cipher.setAAD(Buffer.from(JSON.stringify(binding)));
  cipher.setAuthTag(packet.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(packet.subarray(28)), cipher.final()]).toString('utf8'));
}

export function externalKeyPath(stateDir, keyFile) {
  verify(keyFile && path.isAbsolute(keyFile));
  const base = fs.realpathSync(path.dirname(stateDir));
  const dir = fs.realpathSync(path.dirname(keyFile));
  const file = path.join(dir, path.basename(keyFile));
  const relative = path.relative(base, file);
  verify(relative.startsWith('..' + path.sep) || path.isAbsolute(relative));
  if (process.platform === 'win32') verify(!file.startsWith('\\\\') && !path.basename(file).includes(':'));
  return file;
}

// The account database is separate from conversation backups. Opening the
// bridge with no pairing must never create an empty credential store.
export function createMailVault({ stateDir, keyFile, now = Date.now, checkKey = isHardened }) {
  const file = path.join(stateDir, 'mail-accounts.v1.sqlite');
  let permissionStamp;
  function readKey() {
    const external = externalKeyPath(stateDir, keyFile);
    const st = fs.lstatSync(external, { bigint: true });
    verify(st.isFile() && st.nlink === 1n && st.size === 32n);
    const stamp = [external, st.dev, st.ino, st.mtimeNs, st.ctimeNs].join('/');
    if (permissionStamp !== stamp) {
      verify(checkKey(external));
      permissionStamp = stamp;
    }
    const fd = fs.openSync(external, 'r');
    try {
      const actual = fs.fstatSync(fd, { bigint: true });
      verify(actual.dev === st.dev && actual.ino === st.ino && actual.ctimeNs === st.ctimeNs);
      const key = fs.readFileSync(fd);
      verify(key.length === 32);
      return key;
    } finally { fs.closeSync(fd); }
  }

  function access(owner, mode, fn) {
    verify(/^owner:[1-9]\d*$/.test(owner));
    const key = readKey();
    if (!fs.existsSync(file) && mode === 'read') return fn(null, key);
    // A CLI-only installation can pair its first mailbox before the bridge
    // has ever run. Read paths stay side-effect free.
    if (mode === 'link' && !fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { mode: 0o700, recursive: true });
    verify(fs.lstatSync(stateDir).isDirectory());
    if (fs.existsSync(file)) {
      const st = fs.lstatSync(file);
      verify(st.isFile() && st.nlink === 1);
    } else verify(mode === 'link');
    const db = openCredentialDatabase(file, mode === 'read');
    try {
      const check = mac(key, ['mail-v1']);
      if (mode === 'link') {
        db.exec('CREATE TABLE IF NOT EXISTS seal (id INTEGER PRIMARY KEY, check_value TEXT NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL)');
        db.run('INSERT OR IGNORE INTO seal VALUES (1, ?)', check);
      }
      verify(db.get('SELECT check_value FROM seal WHERE id=1')?.check_value === check);
      const body = () => fn(db, key);
      return mode === 'read' ? body() : db.transaction(body);
    } finally { db.close(); }
  }

  function decryptAccount(key, owner, row) {
    if (!row) return null;
    const account = decode(key, ['account-v1', owner, row.id], row.data);
    verify(account.owner === owner && mailAlias(account.alias) &&
      mac(key, [owner, account.alias]) === row.id && account.until === account.created + duration);
    if (account.provider === 'qq') {
      verify(qqCredentials(account) && account.version === 1 &&
        Object.keys(account).sort().join(',') === 'address,alias,authorizationCode,created,grant,owner,provider,until,version');
    } else {
      mailProvider(account.provider);
      verify(!Object.hasOwn(account, 'authorizationCode'));
    }
    verify(Number.isSafeInteger(account.created) && account.created > 0);
    return account;
  }
  function unpack(key, owner, row) {
    const account = decryptAccount(key, owner, row);
    return account && now() >= account.created && now() < account.until ? account : null;
  }
  function get(owner, alias) {
    verify(mailAlias(alias));
    return access(owner, 'read', (db, key) => unpack(key, owner,
      db?.get('SELECT id,data FROM accounts WHERE id=?', mac(key, [owner, alias]))));
  }
  function list(owner) {
    return access(owner, 'read', (db, key) => (db?.all('SELECT id,data FROM accounts WHERE owner=?', mac(key, [owner])) || [])
      .map(row => unpack(key, owner, row)).filter(Boolean)
      .map(({ alias, provider, until, grant }) => ({ alias, provider, until, grant }))
      .sort((a, b) => a.alias.localeCompare(b.alias)));
  }
  function link(owner, alias, credentials, { exclusive = false } = {}) {
    verify(mailAlias(alias) && mailAddress(credentials.address) === credentials.address && !!credentials.address);
    if (credentials.provider === 'qq') {
      verify(qqCredentials(credentials) &&
        Object.keys(credentials).sort().join(',') === 'address,authorizationCode,provider');
      exclusive = true;
    } else {
      mailProvider(credentials.provider);
      verify(!Object.hasOwn(credentials, 'authorizationCode') && credentials.clientId && credentials.refresh &&
        credentials.access && credentials.expires > now());
    }
    const created = now();
    const account = { ...credentials, owner, alias, created, until: created + duration,
      grant: randomBytes(16).toString('hex'), version: 1 };
    return access(owner, 'link', (db, key) => {
      const id = mac(key, [owner, alias]);
      // Reclaim expired credentials only on a successful pairing for the same
      // owner. A stalled clock or a damaged record must not release a slot.
      const ownerTag = mac(key, [owner]);
      for (const row of db.all('SELECT id,data FROM accounts WHERE owner=?', ownerTag)) {
        const prior = decryptAccount(key, owner, row);
        verify(prior.created <= created);
        if (prior.until <= created) {
          verify(db.run('DELETE FROM accounts WHERE id=? AND owner=?', row.id, ownerTag).changes === 1);
        }
      }
      const previous = decryptAccount(key, owner, db.get('SELECT id,data FROM accounts WHERE id=?', id));
      if (exclusive || previous?.provider === 'qq') verify(!previous);
      verify(db.get('SELECT COUNT(*) AS n FROM accounts WHERE owner=? AND id<>?', mac(key, [owner]), id).n < 8);
      const data = encode(key, ['account-v1', owner, id], account);
      verify(data.length <= 160000);
      db.run('INSERT OR REPLACE INTO accounts VALUES (?, ?, ?)', id, mac(key, [owner]), data);
      return account;
    });
  }
  function rotate(row, tokens) {
    const { owner, alias } = row;
    return access(owner, 'rotate', (db, key) => {
      const id = mac(key, [owner, alias]);
      const current = unpack(key, owner, db.get('SELECT id,data FROM accounts WHERE id=?', id));
      verify(current && current.provider !== 'qq' && current.provider === row.provider &&
        current.grant === row.grant && current.version === row.version && !Object.hasOwn(tokens, 'authorizationCode'));
      verify(tokens.access && tokens.expires > now());
      const next = { ...current, version: current.version + 1, access: tokens.access,
        refresh: tokens.refresh || current.refresh, expires: tokens.expires };
      const data = encode(key, ['account-v1', owner, id], next);
      verify(data.length <= 160000);
      verify(db.run('UPDATE accounts SET data=? WHERE id=?', data, id).changes === 1);
      return next;
    });
  }
  function unlink(owner, alias) {
    verify(mailAlias(alias));
    return access(owner, 'unlink', (db, key) =>
      db.run('DELETE FROM accounts WHERE id=?', mac(key, [owner, alias])).changes === 1);
  }
  const binding = (r, purpose) => ['mail-data-v1', r.owner, r.alias, r.grant, purpose];
  return {
    link, list, get, rotate, unlink,
    initialized() { return fs.existsSync(file); },
    box(row, purpose, value) { return encode(readKey(), binding(row, purpose), value); },
    unbox(row, purpose, value) { return decode(readKey(), binding(row, purpose), value); },
  };
}
