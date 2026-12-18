// Only the owner's local CLI mutates grants. Neither path enumeration nor
// opening an authorized document is needed to review its metadata.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isHardened, writePrivateFile, windowsDocumentCheck } from './state-acl.mjs';

const lifetime = 24 * 3600000;
const maxBytes = 128 * 1024;
const idPattern = /^f_[a-f0-9]{12}$/;
const hash = text => createHash('sha256').update(text).digest('hex');
const digest = data => hash(JSON.stringify(data));
const validTime = n => Number.isSafeInteger(n) && n > 0 && n <= 253402300799999;
const fail = () => { throw new Error('文档授权不可用，请在本机核对文件、清单和权限。'); };
function check(ok) { if (!ok) fail(); }
const info = file => fs.lstatSync(file, { bigint: true });
const identity = st => [st.dev, st.ino, st.birthtimeNs].join('/');
const stamp = st => [identity(st), st.nlink, st.mode, st.size, st.ctimeNs, st.mtimeNs].join('/');
const within = (root, file) => {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};

// Reject mapped network drives before probing files. Node lstat alone does
// not identify hidden files or every kind of Windows reparse point.
function localPaths(files, allowMissing = false) {
  if (!files.length) return [];
  if (process.platform === 'win32') return windowsDocumentCheck({ files, allowMissing }).allowed;
  // Reject common network-mounted Linux filesystems as well as UNC syntax.
  return files.map(file => {
    try {
      const type = fs.statfsSync(path.dirname(file)).type >>> 0;
      return ![0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997].includes(type);
    } catch { return false; }
  });
}

const sensitive = /(?:password|passwd|credential|secret|token|cookie|oauth|api[-_ ]?key|private[-_ ]?key|id_rsa|id_ed25519|密钥|私钥|密码|令牌|凭据|口令|(?:^|[._ -])(?:config|secrets?|auth|key|env|state|node_modules)(?:[._ -]|$))/i;
function externalPath({ root, stateDir }, input, manifest = false) {
  check(typeof input === 'string' && input.length <= 1024 && path.isAbsolute(input) &&
    !/^[\\/]{2}/.test(input) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(input));
  if (process.platform === 'win32') check(/^[a-z]:[\\/]/i.test(input));
  const file = process.platform === 'win32' ? input.replaceAll('/', '\\') : input;
  const parts = file.slice(path.parse(file).root.length).split(path.sep);
  for (const part of parts) {
    check(part && part.trim() === part && !part.startsWith('.') && !part.endsWith('.') &&
      !/[\\:<>*?"|]/.test(part) && !/^(?:~\$|(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))/i.test(part) &&
      !sensitive.test(part.normalize('NFKC')));
  }
  const name = path.basename(file);
  const normalized = name.normalize('NFKC');
  check(!/[\p{C}\p{Zl}\p{Zp}\/\\:*?"<>|]|\[cq\b/iu.test(normalized) &&
    !/access[-_ ]?key|(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{12,}/i.test(normalized));
  check(manifest ? /\.json$/i.test(name) : name.length <= 160 && /\.(txt|md|pdf|docx|xlsx|pptx)$/i.test(name));
  check(!within(root, file) && !within(stateDir, file));
  return file;
}

function inspect(file, allowMissing = false) {
  const dir = path.dirname(file);
  for (let current = path.parse(file).root; current !== dir;) {
    const next = path.relative(current, dir).split(path.sep)[0];
    current = path.join(current, next);
    check(info(current).isDirectory());
  }
  check(path.relative(dir, fs.realpathSync.native(dir)) === '');
  let st;
  try { st = info(file); } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    throw error;
  }
  check(st.isFile() && st.nlink === 1n && st.ino !== 0n && path.relative(file, fs.realpathSync.native(file)) === '');
  return st;
}

function protectedFile(file, verifyPrivate) {
  const before = inspect(file);
  check(before.size <= maxBytes && (process.platform === 'win32' || before.uid === BigInt(process.getuid())) &&
    verifyPrivate(file));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const expected = stamp(before);
    check(stamp(fs.fstatSync(fd, { bigint: true })) === expected);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    check(n === Number(before.size) && stamp(inspect(file)) === expected);
    return { stamp: expected, identity: identity(before), text: bytes.toString('utf8', 0, n) };
  } finally { fs.closeSync(fd); }
}

function context(options, owner, init = false, reading = false) {
  const { root, stateDir, manifest, now = Date.now, verifyPrivate = isHardened, local = localPaths } = options;
  check(typeof owner === 'string' && /^owner:[1-9]\d*$/.test(owner) &&
    path.isAbsolute(root) && path.isAbsolute(stateDir));
  const file = externalPath(options, manifest, true);
  const site = digest([path.resolve(root), file, owner]);
  const batch = options.batch || (process.platform === 'win32' && !options.local && windowsDocumentCheck);
  const checked = reading && batch && batch({ manifest: file, site, owner, at: now(),
    root: path.resolve(root) + path.sep, state: path.resolve(stateDir) + path.sep });
  check((checked || local([file], init)[0]) && path.relative(root, fs.realpathSync.native(root)) === '');
  if (fs.existsSync(stateDir)) check(path.relative(stateDir, fs.realpathSync.native(stateDir)) === '');
  const dir = identity(info(path.dirname(file)));
  const binding = [path.resolve(root), file, dir, owner];
  const previous = inspect(file, init) && protectedFile(file, checked ? () => true : verifyPrivate);
  let grants = [];
  if (previous) {
    if (checked) check(checked.hash === hash(previous.text));
    const { checksum, payload } = JSON.parse(previous.text);
    check(typeof payload === 'string' && checksum === hash(site + payload));
    const data = JSON.parse(payload);
    check(data.version === 1 && data.owner === owner && Array.isArray(data.grants) && data.grants.length <= 32 &&
      data.binding === digest([binding, previous.identity, data.grants]));
    grants = data.grants;
    if (checked) check(checked.allowed.length === grants.length);
    const ids = new Set();
    for (const g of grants) {
      check(typeof g.id === 'string' && idPattern.test(g.id) && !ids.has(g.id) &&
        typeof g.file === 'string' && typeof g.identity === 'string' && /^[a-f0-9]{32}$/.test(g.generation) &&
        validTime(g.at) && g.until === g.at + lifetime && validTime(g.until));
      ids.add(g.id);
    }
  }
  function current() {
    const st = inspect(file, !previous);
    check(dir === identity(info(path.dirname(file))) && (previous ? stamp(st) === previous.stamp : !st));
  }
  return { file, grants, binding, site, current, now, local, verifyPrivate, checked };
}

function liveGrants(ctx, options) {
  const at = ctx.now();
  check(validTime(at));
  const grants = ctx.grants.filter((g, i) => g.at <= at && at < g.until && (!ctx.checked || ctx.checked.allowed[i]));
  for (const grant of grants) externalPath(options, grant.file);
  const permitted = ctx.checked ? null : ctx.local(grants.map(g => g.file));
  const items = [];
  for (const [i, g] of grants.entries()) {
    if (permitted && !permitted[i]) continue;
    try {
      const st = inspect(g.file);
      const size = Number(st.size), mtimeMs = Number(st.mtimeMs);
      if (identity(st) !== g.identity || !Number.isSafeInteger(size) || size < 0 || !validTime(mtimeMs)) continue;
      items.push({ id: g.id, name: path.basename(g.file), size, mtimeMs, until: g.until,
        revision: digest([ctx.binding, g, stamp(st)]) });
    } catch { /* Missing or replaced files never transfer an existing grant. */ }
  }
  ctx.current();
  const end = ctx.now();
  check(validTime(end) && end >= at);
  return items.filter(item => end < item.until);
}

// Construction deliberately does no I/O. The bridge has no mutation API.
export function createDocumentLibrary(options) {
  return { snapshot(owner) {
    try { return { items: liveGrants(context(options, owner, false, true), options) }; }
    catch { fail(); }
  } };
}

function removeOwn(file, expected) {
  try {
    const st = info(file);
    if (st.isFile() && st.nlink === 1n && identity(st) === expected) fs.unlinkSync(file);
  } catch { /* Keep unexpected changes for the local owner. */ }
}

function publish(ctx, options, owner, grants, confirm) {
  const { reservePrivate = writePrivateFile } = options;
  const temp = ctx.file + '.' + randomBytes(12).toString('hex') + '.tmp';
  reservePrivate(temp, '');
  const empty = protectedFile(temp, ctx.verifyPrivate);
  check(!empty.text);
  try {
    const binding = digest([ctx.binding, empty.identity, grants]);
    const payload = JSON.stringify({ version: 1, owner, grants, binding });
    const text = JSON.stringify({ checksum: hash(ctx.site + payload), payload });
    check(Buffer.byteLength(text) <= maxBytes);
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      check(stamp(fs.fstatSync(fd, { bigint: true })) === empty.stamp);
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const ready = protectedFile(temp, ctx.verifyPrivate);
    check(ready.identity === empty.identity && ready.text === text);
    check(confirm());
    ctx.current();
    check(stamp(inspect(temp)) === ready.stamp);
    fs.renameSync(temp, ctx.file);
    const saved = protectedFile(ctx.file, ctx.verifyPrivate);
    check(saved.identity === empty.identity && saved.text === text && confirm());
  } finally { removeOwn(temp, empty.identity); }
}

// Called only from the local CLI. Serialize cooperating writers and compare
// the original manifest one last time after potentially slow ACL checks.
export function updateDocumentGrants(options, owner, op, value, confirm) {
  try {
    check(op === 'grant' || op === 'revoke' || op === 'revoke-all');
    const ctx = context(options, owner, op === 'grant');
    const lock = ctx.file + '.lock';
    const fd = fs.openSync(lock, 'wx', 0o600);
    const held = identity(fs.fstatSync(fd, { bigint: true }));
    try {
      ctx.current();
      let grants = ctx.grants, added;
      if (op === 'grant') {
        const file = externalPath(options, value);
        check(ctx.local([file])[0]);
        const st = inspect(file);
        const at = ctx.now();
        check(validTime(at) && validTime(at + lifetime) && validTime(Number(st.mtimeMs)) && Number.isSafeInteger(Number(st.size)));
        grants = grants.filter(g => g.until > at && path.relative(g.file, file) !== '');
        check(grants.length < 32);
        added = { id: 'f_' + randomBytes(6).toString('hex'), generation: randomBytes(16).toString('hex'),
          file, identity: identity(st), at, until: at + lifetime };
        grants.push(added);
      } else if (op === 'revoke') {
        check(typeof value === 'string' && idPattern.test(value) && grants.some(g => g.id === value));
        grants = grants.filter(g => g.id !== value);
      } else {
        check(value === undefined);
        grants = [];
      }
      publish(ctx, options, owner, grants, () => confirm() && identity(info(lock)) === held &&
        (!added || identity(inspect(added.file)) === added.identity));
      return added ? { id: added.id, until: added.until } : null;
    } finally {
      fs.closeSync(fd);
      removeOwn(lock, held);
    }
  } catch { fail(); }
}
