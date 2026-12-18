// Local, explicit initialization only. Importing this module never opens a
// database, starts a connector, reads a key or changes permissions.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as privateFiles from '../runtime/kernel/state-acl.mjs';

function check(ok) {
  if (!ok) throw new Error('memory initialization failed');
}
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function directory(dir, external = false) {
  const parents = [];
  for (let p = dir; p !== path.dirname(p); p = path.dirname(p)) parents.push(p);
  for (const part of parents.reverse()) {
    check(fs.lstatSync(part).isDirectory());
    if (external) check(!stat(path.join(part, '.git')));
  }
  return fs.realpathSync(dir);
}

function keyPath(raw) {
  check(typeof raw === 'string' && raw === raw.trim() && path.isAbsolute(raw) &&
    !/^[\\/]{2}|[\\/]$|[\p{Cc}\p{Cf}\p{Cs}]/u.test(raw));
  const win = process.platform === 'win32';
  if (win) check(/^[a-z]:[\\/]/i.test(raw));
  const components = win ? raw.slice(3).split(/[\\/]/) : raw.slice(1).split('/');
  for (const part of components) {
    check(part && part !== '.' && part !== '..');
    if (win) check(!/[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu.test(part));
  }
  return path.join(directory(path.dirname(raw), true), path.basename(raw));
}

function checkEmpty(root) {
  const state = path.join(root, 'state');
  if (!stat(state)) return;
  check(fs.lstatSync(state).isDirectory());
  // Include SQLite sidecars and an interrupted initial publication.
  check(!fs.readdirSync(state).some(name => /^private-memory\.v1\.sqlite(?:$|[-.])/i.test(name)));
}

export function memoryCommand(args, { root, env, acl }) {
  if (args.length !== 1 || args[0] !== 'init') {
    return { ok: false, message: '仅支持在本机使用 init 初始化私人记忆密钥。' };
  }
  if (!env.WHALE_MEMORY_KEY_FILE) return { ok: false, message: '请先设置 WHALE_MEMORY_KEY_FILE。' };
  try {
    const base = directory(path.resolve(root));
    const file = keyPath(env.WHALE_MEMORY_KEY_FILE);
    const relative = path.relative(base, file);
    check(relative.startsWith('..' + path.sep) || path.isAbsolute(relative));
    check(!stat(file));
    if (env.WHALE_MAIL_KEY_FILE) check(path.relative(keyPath(env.WHALE_MAIL_KEY_FILE), file) !== '');
    checkEmpty(base);
    // The ACL module creates exclusively and verifies the file before writing.
    // Never try to repair, delete or replace an existing file on failure.
    const key = randomBytes(32);
    try { acl.writePrivateFile(file, key); }
    finally { key.fill(0); }
    const created = fs.lstatSync(file);
    check(created.isFile() && created.nlink === 1 && created.size === 32 && acl.isHardened(file) === true);
    return { ok: true, message: '已创建独立的私人记忆密钥。请妥善保管，丢失后无法读取原有记忆。' };
  } catch {
    return { ok: false, message: '未能确认密钥初始化。请检查外部目录、文件权限、邮箱密钥和已有记忆库。请勿覆盖原有密钥。' };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = memoryCommand(process.argv.slice(2), {
    root: fileURLToPath(new URL('../', import.meta.url)), env: process.env, acl: privateFiles,
  });
  if (result.ok) console.log(result.message);
  else {
    console.error(result.message);
    process.exitCode = 1;
  }
}
