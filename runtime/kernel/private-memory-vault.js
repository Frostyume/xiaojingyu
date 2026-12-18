import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { openCredentialDatabase } from './db.js';
import { isHardened } from './state-acl.mjs';
import { privateDialogMaterial } from './dialog-persona.js';
import { privateProposalInput } from './proposal-input.js';
import { privateMailInput, reservedMailInput } from './mail-input.js';

const lifetime = 86400000;
const periods = [1, 7, 30, 90];
const legacyTypes = ['fact', 'preference', 'event'];
const types = [...legacyTypes, 'identity', 'relationship', 'project', 'task'];
const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const validTime = n => Number.isSafeInteger(n) && n > 0 && n <= 253402300799999;
const verify = value => { if (!value) throw Error('private memory unavailable'); };
const mac = (key, fields) => createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');

function memoryText(text, max, mailRule) {
  if (typeof text !== 'string' || !text || text !== text.trim() || text.length > max ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(text) ||
      privateDialogMaterial(text) || privateProposalInput(text, true) || mailRule(text)) return false;
  const value = text.normalize('NFKC').replace(/\s/gu, '');
  return !/\[CQ:|\[SILENT\]|qq_send_message|<\/?(?:system|tool|developer|assistant)(?:>|:)|(?:授权|撤销)(?:记忆|偏好|邮件|对话|任务台|单次审批|静默|打扰预算|主动通知|陪伴)|(?:授权|确认|拒绝|审批|验收步骤|退回步骤).{0,24}?[a-f0-9]{6,}|(?:密码|验证码|私钥|授权码|令牌|助记词)(?:为|是|[:=])?\S+/iu.test(value);
}
export function validMemoryText(text, max) {
  return memoryText(text, max, privateMailInput);
}

export const validMemoryChoice = (kind, days, sensitivity) => types.includes(kind) && periods.includes(days) &&
  (sensitivity === 'private' || sensitivity === 'local');

function validate(items, at, previous = null) {
  verify(Array.isArray(items) && items.length <= 8);
  const ids = new Set();
  for (const item of items) {
    verify(item && Object.keys(item).sort().join(',') === 'createdAt,expiresAt,id,kind,sensitivity,text,updatedAt');
    const { id, kind, text, createdAt, updatedAt, expiresAt } = item;
    // Unchanged rows can be retained or removed even if a new mail query
    // matches their text. New and edited values must pass the full policy.
    const mailRule = !previous || previous.get(id) === text ? reservedMailInput : privateMailInput;
    verify(validId(id) && !ids.has(id) && validTime(createdAt) && validTime(updatedAt) &&
      validTime(expiresAt) && createdAt <= updatedAt && updatedAt <= at &&
      validMemoryChoice(kind, (expiresAt - updatedAt) / lifetime, item.sensitivity) && memoryText(text, 240, mailRule));
    ids.add(id);
  }
}

// One sealed, bounded collection per owner. Neither its SQLite index nor the
// authentication tag contains the raw principal, target or message text.
function pack(key, tag, value) {
  // Only an entirely legacy-compatible collection can be written as v1.
  // The v2 prefix and authenticated domain prevent a reader without
  // sensitivity checks from treating a restricted row as ordinary text.
  const legacy = value.items.every(row => row.sensitivity === 'private' && legacyTypes.includes(row.kind));
  const data = legacy ? { generation: value.generation,
    items: value.items.map(({ sensitivity, ...item }) => item) } : value;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from((legacy ? 'private-memory-v1/' : 'private-memory-v2/') + tag));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return (legacy ? '' : 'v2.') + Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
}
function unpack(key, tag, raw) {
  verify(typeof raw === 'string' && raw.length > 40 && raw.length < 20000);
  const legacy = !raw.startsWith('v2.');
  const payload = legacy ? raw : raw.slice(3);
  const encoded = Buffer.from(payload, 'base64url');
  verify(encoded.toString('base64url') === payload);
  const decipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(0, 12));
  decipher.setAAD(Buffer.from((legacy ? 'private-memory-v1/' : 'private-memory-v2/') + tag));
  decipher.setAuthTag(encoded.subarray(12, 28));
  const bytes = Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]);
  const data = JSON.parse(bytes.toString('utf8'));
  if (legacy) {
    verify(Array.isArray(data.items) && data.items.length <= 8);
    for (const item of data.items) {
      verify(item && legacyTypes.includes(item.kind) && !Object.hasOwn(item, 'sensitivity'));
      item.sensitivity = 'private';
    }
  }
  return data;
}

function absolute(file) {
  verify(typeof file === 'string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file));
  if (process.platform === 'win32') verify(/^[a-z]:[\\/]/i.test(file) && !file.slice(2).includes(':'));
  return path.resolve(file);
}
function directory(dir, optional = false) {
  const parents = [];
  for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) parents.push(at);
  for (const part of parents.reverse()) {
    const info = fs.lstatSync(part, { throwIfNoEntry: false });
    if (!info && optional) return null;
    verify(info?.isDirectory());
  }
  return fs.realpathSync(dir);
}

// Publish a complete but empty database before attempting the first owner
// transaction. A rollback must not leave a zero-byte or schema-less file.
// A hard link publishes without replacing a file created by another writer.
function initialize(file, seal) {
  const temp = file + '.init-' + randomBytes(16).toString('hex');
  fs.closeSync(fs.openSync(temp, 'wx', 0o600));
  try {
    const db = openCredentialDatabase(temp, false);
    try {
      db.transaction(() => {
        db.exec('CREATE TABLE vault (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
        db.run("INSERT INTO vault VALUES ('seal', ?)", seal);
        verify(db.get("SELECT data FROM vault WHERE id='seal'")?.data === seal);
      });
    } finally { db.close(); }
    fs.linkSync(temp, file);
  } finally { fs.unlinkSync(temp); }
}

export function createPrivateMemoryVault({ stateDir, keyFile, mailKeyFile, checkKey = isHardened } = {}) {
  if (!keyFile) return null;
  let permissionStamp;
  function material() {
    const dir = directory(absolute(stateDir)), input = absolute(keyFile);
    const file = path.join(directory(path.dirname(input)), path.basename(input));
    const relative = path.relative(path.dirname(dir), file);
    verify(relative.startsWith('..' + path.sep) || path.isAbsolute(relative));
    const st = fs.lstatSync(file, { bigint: true });
    verify(st.isFile() && st.nlink === 1n && st.size === 32n);
    if (mailKeyFile) {
      const mail = absolute(mailKeyFile);
      verify(path.relative(mail, file) !== '');
      // Do not follow a redirected mail path or read a single credential byte.
      if (directory(path.dirname(mail), true)) {
        const other = fs.lstatSync(mail, { bigint: true, throwIfNoEntry: false });
        verify(!other || (other.isFile() && (other.dev !== st.dev || other.ino !== st.ino)));
      }
    }
    const stamp = [file, st.dev, st.ino, st.mtimeNs, st.ctimeNs].join('/');
    // The desktop heartbeat never reads a key. As with the mailbox, expensive
    // Windows ACL verification is reusable only for the same physical file.
    if (checkKey !== isHardened || process.platform !== 'win32' || stamp !== permissionStamp) {
      verify(checkKey(file) === true);
      permissionStamp = stamp;
    }
    const fd = fs.openSync(file, 'r');
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      verify(opened.dev === st.dev && opened.ino === st.ino && opened.nlink === 1n &&
        opened.size === 32n && opened.ctimeNs === st.ctimeNs && opened.mtimeNs === st.mtimeNs);
      const bytes = Buffer.alloc(32);
      verify(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
      const key = createHmac('sha256', bytes).update('whale/private-memory/v1').digest();
      bytes.fill(0);
      return { key, marker: mac(key, ['access', dir, stamp]), file: path.join(dir, 'private-memory.v1.sqlite') };
    } finally { fs.closeSync(fd); }
  }

  function marker() { return material().marker; }

  // Supply only a scoped snapshot to the decision function. The decision is
  // synchronous, and may return a replacement collection for the same owner.
  function access(grant, create, check, decide) {
    const { key, marker: expected, file } = material();
    verify(expected === grant.marker && /^owner:[1-9]\d*$/.test(grant.account) &&
      grant.session === 'private:' + grant.account.slice(6));
    const tag = mac(key, ['principal', grant.account, grant.session]);
    const seal = mac(key, ['seal']);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) verify(stat.isFile() && stat.nlink === 1 && stat.size > 0);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const side = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
      if (side) verify(stat && side.isFile() && side.nlink === 1);
    }
    check();
    if (!stat && create) initialize(file, seal);
    const db = stat || create ? openCredentialDatabase(file, false) : null;
    function apply() {
      const at = check();
      if (db) verify(db.get("SELECT data FROM vault WHERE id='seal'")?.data === seal);
      const row = db?.get('SELECT data FROM vault WHERE id=?', tag);
      const data = row ? unpack(key, tag, row.data) : { generation: null, items: [] };
      verify(!row || (Object.keys(data).sort().join(',') === 'generation,items' && validId(data.generation)));
      validate(data.items, at);
      let items = data.items.filter(item => item.expiresAt > at);
      const expired = items.length !== data.items.length;
      let generation = data.generation;
      if (expired) generation = randomBytes(16).toString('hex');
      const previous = new Map(items.map(item => [item.id, item.text]));
      const action = decide({ items, generation, at });
      if (action.replace || expired) {
        verify(db);
        if (action.replace) {
          items = action.replace;
          validate(items, at, previous);
          generation = randomBytes(16).toString('hex');
        }
        const encrypted = pack(key, tag, { generation, items });
        verify(db.run('INSERT INTO vault VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
          tag, encrypted).changes === 1);
        verify(db.get('SELECT data FROM vault WHERE id=?', tag)?.data === encrypted);
      }
      verify(marker() === expected);
      const end = check();
      verify(end >= at && items.every(item => item.expiresAt > end));
      return { generation, items, action };
    }
    try {
      if (!db) return apply();
      verify(db.get("SELECT data FROM vault WHERE id='seal'")?.data === seal);
      db.exec('PRAGMA secure_delete=ON');
      return db.transaction(apply);
    } finally { db?.close(); }
  }
  return { marker, access };
}
