// Read-only personal knowledge index. Default-off; every indexed byte must
// come from an explicitly allowlisted absolute directory inside the canonical
// root. Notes are never modified, and search results never disclose a physical
// path or more than a bounded snippet.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAX_TIMESTAMP = 253402300799999;
const MAX_HARD_FILE_BYTES = 256 * 1024;
const SCHEMA_VERSION = '1';
const TEXT_EXTENSIONS = Object.freeze(['.md', '.markdown', '.txt']);
const BLOCKED_DIRS = new Set(['node_modules', 'state', 'secrets', 'credentials']);
const HIGH_RISK_EXT = new Set([
  '.key', '.pem', '.env', '.json', '.p12', '.pfx', '.crt', '.cer', '.der',
  '.jks', '.keystore', '.kdbx', '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
]);
const BLOCKED_FILE_BASE = /^(?:config(?:[._ -]|$)|console[-_]?token(?:[._ -]|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._ -]|$)|authorized_keys(?:[._ -]|$)|known_hosts(?:[._ -]|$)|credentials?(?:[._ -]|$)|secrets?(?:[._ -]|$)|tokens?(?:[._ -]|$)|passwords?(?:[._ -]|$)|passwd(?:[._ -]|$)|api[-_]?keys?(?:[._ -]|$)|private[-_]?keys?(?:[._ -]|$)|cookies?(?:[._ -]|$)|oauth(?:[._ -]|$))/i;
const FTS_OPERATORS = new Set(['and', 'or', 'not', 'near']);
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const UNSAFE_TEST = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
const HASH_RE = /^k_[a-f0-9]{16}$/;

export const PKM_CODES = Object.freeze({
  disabled: 'pkm-disabled',
  unconfigured: 'pkm-unconfigured',
  invalidQuery: 'pkm-invalid-query',
  indexNotReady: 'pkm-index-not-ready',
  ftsUnavailable: 'pkm-fts-unavailable',
  ftsQueryFailed: 'pkm-fts-query-failed',
  storeUnavailable: 'pkm-store-unavailable',
  searchFailed: 'pkm-search-failed',
  syncFailed: 'pkm-sync-failed',
});

export const PKM_DEFAULTS = Object.freeze({
  enabled: false,
  allowlist: Object.freeze([]),
  extensions: TEXT_EXTENSIONS,
  maxFileBytes: MAX_HARD_FILE_BYTES,
  maxFiles: 1000,
  maxChunks: 5000,
  chunkChars: 600,
  maxDepth: 16,
  maxEntries: 20000,
  maxSnippetChars: 180,
  maxQueryChars: 200,
});

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS pkm_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pkm_files (
    root_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    chunks_count INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (root_id, rel_path)
  );
  CREATE TABLE IF NOT EXISTS pkm_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref_id TEXT NOT NULL UNIQUE,
    root_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    heading TEXT NOT NULL,
    content TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pkm_files_root ON pkm_files(root_id);
  CREATE INDEX IF NOT EXISTS idx_pkm_chunks_root_path ON pkm_chunks(root_id, rel_path);
  CREATE INDEX IF NOT EXISTS idx_pkm_chunks_root ON pkm_chunks(root_id);
`;
const FTS_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS pkm_fts USING fts5(
    heading, content, root_id UNINDEXED, rel_path UNINDEXED, ref_id UNINDEXED,
    tokenize='trigram'
  );
`;

const failure = (code, message) => ({ ok: false, code, message });
const hashHex = value => createHash('sha256').update(value).digest('hex');
const charLength = value => Array.from(String(value ?? '')).length;

function sliceChars(value, max) {
  const chars = Array.from(String(value ?? ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

function cleanText(value, max = 200) {
  return sliceChars(String(value ?? '').replace(UNSAFE_CHARS, ' ').replace(/\s+/gu, ' ').trim(), max);
}

function safeTime(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(MAX_TIMESTAMP, Math.trunc(number)) : null;
}

function safeLimit(value, fallback, min, max) {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function normalizeExtensions(input) {
  if (!Array.isArray(input)) return PKM_DEFAULTS.extensions;
  const result = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const ext = item.trim().toLowerCase();
    if (TEXT_EXTENSIONS.includes(ext) && !result.includes(ext)) result.push(ext);
  }
  return result.length ? Object.freeze(result) : PKM_DEFAULTS.extensions;
}

function normalizeConfig(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    enabled: raw.enabled === true,
    allowlist: Array.isArray(raw.allowlist) ? raw.allowlist.slice(0, 64) : [],
    extensions: normalizeExtensions(raw.extensions),
    maxFileBytes: safeLimit(raw.maxFileBytes, PKM_DEFAULTS.maxFileBytes, 1, MAX_HARD_FILE_BYTES),
    maxFiles: safeLimit(raw.maxFiles, PKM_DEFAULTS.maxFiles, 1, 100000),
    maxChunks: safeLimit(raw.maxChunks, PKM_DEFAULTS.maxChunks, 1, 100000),
    chunkChars: safeLimit(raw.chunkChars, PKM_DEFAULTS.chunkChars, 32, 2000),
    maxDepth: safeLimit(raw.maxDepth, PKM_DEFAULTS.maxDepth, 1, 64),
    maxEntries: safeLimit(raw.maxEntries, PKM_DEFAULTS.maxEntries, 100, 1000000),
    maxSnippetChars: safeLimit(raw.maxSnippetChars, PKM_DEFAULTS.maxSnippetChars, 60, 240),
  };
}

function safeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 1024) return null;
  if (UNSAFE_TEST.test(relPath) || relPath.includes('\\') || relPath.startsWith('/') || relPath.includes(':')) return null;
  for (const part of relPath.split('/')) {
    if (!part || part === '.' || part === '..' || part.trim() !== part || part.endsWith('.')) return null;
  }
  return relPath;
}

const safeEntryName = name => safeRelativePath(name) !== null && name.length <= 255;

function canonicalAbsolutePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 1024 || UNSAFE_TEST.test(rawPath)) return null;
  if (process.platform === 'win32') {
    if (/^[\\/]{2}/.test(rawPath) || !/^[A-Za-z]:[\\/]/.test(rawPath)) return null;
  } else if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return null;
  if (rawPath.split(/[\\/]+/).some(part => part === '..')) return null;
  if (!path.isAbsolute(rawPath)) return null;
  const resolved = path.resolve(rawPath);
  return resolved === path.parse(resolved).root ? null : resolved;
}

function isBlockedDirName(name) {
  const value = String(name ?? '');
  const lower = value.normalize('NFKC').toLowerCase();
  return !lower || lower.startsWith('.') || UNSAFE_TEST.test(value) ||
    BLOCKED_DIRS.has(lower) || BLOCKED_FILE_BASE.test(lower);
}

function isBlockedFileName(name) {
  const value = String(name ?? '');
  const lower = value.normalize('NFKC').toLowerCase();
  if (!lower || lower.startsWith('.') || UNSAFE_TEST.test(value)) return true;
  if (lower === 'config.json' || lower === 'console-token') return true;
  if (BLOCKED_FILE_BASE.test(lower)) return true;
  if (/(?:^|\.)env(?:\.|$)/i.test(lower)) return true;
  return HIGH_RISK_EXT.has(path.extname(lower));
}

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function relativeInside(root, target) {
  const rel = path.relative(root, target);
  if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return null;
  return rel.split(path.sep).join('/');
}

function sameRelative(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function labelFor(rawLabel, canonicalRoot) {
  const base = cleanText(path.basename(canonicalRoot), 60) || '知识库';
  if (rawLabel != null && typeof rawLabel !== 'string') return null;
  let label = cleanText(rawLabel ?? base, 60);
  if (!label || /[\\/:]/.test(label) || label.includes(canonicalRoot)) label = base;
  if (!label || /[\\/:]/.test(label)) label = '知识库';
  return label;
}

function resolveRoots(allowlist) {
  const roots = [];
  const ids = new Set();
  const paths = new Set();
  let rejected = 0;
  for (const entry of allowlist) {
    try {
      const item = typeof entry === 'string' ? { path: entry } : entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
      if (!item) { rejected++; continue; }
      const resolved = canonicalAbsolutePath(item.path);
      if (!resolved) { rejected++; continue; }
      const before = fs.lstatSync(resolved);
      if (before.isSymbolicLink() || !before.isDirectory()) { rejected++; continue; }
      const canonical = fs.realpathSync.native(resolved);
      const stat = fs.lstatSync(canonical);
      if (stat.isSymbolicLink() || !stat.isDirectory()) { rejected++; continue; }
      const base = path.basename(canonical);
      if (isBlockedDirName(base)) { rejected++; continue; }
      if (item.id != null && typeof item.id !== 'string') { rejected++; continue; }
      const id = item.id == null || item.id === ''
        ? 'r_' + hashHex(pathKey(canonical)).slice(0, 8)
        : item.id;
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id) || ids.has(id)) { rejected++; continue; }
      const key = pathKey(canonical);
      if (paths.has(key)) { rejected++; continue; }
      const label = labelFor(item.label, canonical);
      if (!label) { rejected++; continue; }
      ids.add(id);
      paths.add(key);
      roots.push({ id, label, path: canonical, dev: stat.dev });
    } catch { rejected++; }
  }
  return { roots, rejected };
}

function normalizeDbPath(input) {
  if (input === undefined || input === null || input === '') return { ok: true, path: ':memory:', persistent: false };
  if (input === ':memory:') return { ok: true, path: ':memory:', persistent: false };
  const resolved = canonicalAbsolutePath(input);
  return resolved ? { ok: true, path: resolved, persistent: true } : { ok: false };
}

function plainMarkdownLine(line) {
  let value = line.replace(UNSAFE_CHARS, ' ');
  value = value.replace(/^ {0,3}(?:> ?)+/, '');
  value = value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  value = value.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  value = value.replace(/<[^>]*>/g, ' ');
  value = value.replace(/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/, '');
  value = value.replace(/^\[[ xX]\][ \t]+/, '');
  value = value.replace(/`+/g, '');
  value = value.replace(/(\*\*|__|~~)/g, '');
  value = value.replace(/(^|[^\w])\*([^*]+)\*/g, '$1$2');
  value = value.replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, '$1$2');
  return value.replace(/\s+/gu, ' ').trim();
}

function splitBounded(text, maxChars) {
  const chars = Array.from(text);
  const result = [];
  let pos = 0;
  while (pos < chars.length) {
    while (pos < chars.length && /\s/u.test(chars[pos])) pos++;
    if (pos >= chars.length) break;
    const remaining = chars.length - pos;
    let length = Math.min(maxChars, remaining);
    if (remaining > maxChars) {
      const floor = Math.max(1, Math.floor(maxChars * 0.5));
      for (let i = maxChars; i >= floor; i--) {
        if (/[。！？!?；;，,.\s]/u.test(chars[pos + i - 1])) { length = i; break; }
      }
    }
    const piece = chars.slice(pos, pos + length).join('').trim();
    if (piece) result.push(piece);
    pos += length;
  }
  return result;
}

function markdownChunks(source, title, maxChars) {
  const raw = String(source ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const sections = [];
  let heading = cleanText(title, 100) || '正文';
  let buffer = [];
  let fence = null;
  const flush = () => {
    const content = buffer.filter(Boolean).join(' ').replace(/\s+/gu, ' ').trim();
    if (content) sections.push({ heading, content });
    buffer = [];
  };
  for (const rawLine of lines) {
    const line = rawLine.replace(UNSAFE_CHARS, ' ');
    if (fence) {
      const close = (fence.char === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/).exec(line);
      if (close && close[1].length >= fence.length) { fence = null; continue; }
      const text = line.replace(/\s+/gu, ' ').trim();
      if (text) buffer.push(text);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    const match = /^ {0,3}(#{1,3})(?!#)(.*)$/.exec(line);
    if (match) {
      const body = match[2].replace(/^[ \t]*/, '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      if (body) {
        flush();
        heading = cleanText(body, 100) || cleanText(title, 100) || '正文';
        continue;
      }
      if (match[2] === '' || /^[ \t]+$/.test(match[2])) continue;
    }
    const text = plainMarkdownLine(line);
    if (text) buffer.push(text);
  }
  flush();
  const chunks = [];
  for (const section of sections) {
    for (const content of splitBounded(section.content, maxChars)) {
      chunks.push({ heading: section.heading, content });
    }
  }
  return chunks;
}

function plainTextChunks(source, title, maxChars) {
  const heading = cleanText(title, 100) || '正文';
  const text = String(source ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    .split('\n').map(line => line.replace(UNSAFE_CHARS, ' ')).join(' ').replace(/\s+/gu, ' ').trim();
  return splitBounded(text, maxChars).map(content => ({ heading, content }));
}

function chunkFile(text, ext, title, maxChars) {
  return ext === '.txt' ? plainTextChunks(text, title, maxChars) : markdownChunks(text, title, maxChars);
}

function queryTerms(query) {
  const words = query.match(/[\p{L}\p{N}]+/gu) || [];
  const terms = [];
  const seen = new Set();
  for (const word of words) {
    const key = word.toLowerCase();
    if (!key || FTS_OPERATORS.has(key) || seen.has(key)) continue;
    seen.add(key);
    terms.push(word);
    if (terms.length >= 8) break;
  }
  return terms;
}

const escapeLike = value => value.replace(/[\\%_]/g, '\\$&');

function makeSnippet(raw, terms, maxChars) {
  const text = cleanText(raw, 4000);
  if (!text) return '';
  const chars = Array.from(text);
  const max = Math.max(20, maxChars);
  if (chars.length <= max) return text;
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const index = lower.indexOf(String(term).toLowerCase());
    if (index >= 0 && (at < 0 || index < at)) at = index;
  }
  const focus = at >= 0 ? Array.from(text.slice(0, at)).length : 0;
  let start = Math.max(0, focus - Math.floor(max * 0.3));
  if (start + max > chars.length) start = Math.max(0, chars.length - max);
  let end = Math.min(chars.length, start + max);
  for (let guard = 0; guard < 4; guard++) {
    const prefix = start > 0;
    const suffix = end < chars.length;
    const budget = max - (prefix ? 1 : 0) - (suffix ? 1 : 0);
    if (end - start <= budget) break;
    if (!suffix) start = Math.max(0, end - budget);
    else end = start + budget;
  }
  const prefix = start > 0;
  const suffix = end < chars.length;
  return cleanText((prefix ? '…' : '') + chars.slice(start, end).join('') + (suffix ? '…' : ''), max);
}

function projectItem(row, roots, terms, maxSnippetChars) {
  const root = roots.get(row.root_id);
  if (!root) return null;
  const relPath = safeRelativePath(row.rel_path);
  const id = typeof row.ref_id === 'string' && HASH_RE.test(row.ref_id) ? row.ref_id : null;
  if (!relPath || !id) return null;
  return {
    id,
    rootId: root.id,
    label: root.label,
    relPath,
    heading: cleanText(row.heading, 100) || '正文',
    snippet: makeSnippet(row.content, terms, maxSnippetChars),
    updatedAt: safeTime(row.updated_at) ?? 0,
  };
}

function dbHasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = ? LIMIT 1").get(name));
}

function readMeta(db, key) {
  try {
    const row = db.prepare('SELECT value FROM pkm_meta WHERE key = ?').get(key);
    return row ? String(row.value) : null;
  } catch { return null; }
}

function writeMeta(db, key, value) {
  db.prepare('INSERT INTO pkm_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function indexReady(store) {
  try {
    return dbHasTable(store.db, 'pkm_meta') && dbHasTable(store.db, 'pkm_files') &&
      dbHasTable(store.db, 'pkm_chunks') && readMeta(store.db, 'schema_version') === SCHEMA_VERSION &&
      safeTime(readMeta(store.db, 'indexed_at')) !== null;
  } catch { return false; }
}

function secureRead(absPath, expected, maxFileBytes) {
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch {
    return { ok: false, reason: 'unreadable' };
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, reason: 'special' };
    if (opened.dev !== expected.dev) return { ok: false, reason: 'mount' };
    if (opened.size !== expected.size || opened.mtimeMs !== expected.mtimeMs) return { ok: false, reason: 'unstable' };
    if (opened.size > maxFileBytes) return { ok: false, reason: 'oversized' };
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = fs.readSync(fd, buffer, total, buffer.length - total, total);
      if (count <= 0) break;
      total += count;
    }
    if (total > maxFileBytes) return { ok: false, reason: 'oversized' };
    const after = fs.fstatSync(fd);
    if (after.dev !== expected.dev || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || total !== opened.size) {
      return { ok: false, reason: 'unstable' };
    }
    return { ok: true, buffer: buffer.subarray(0, total), size: opened.size, mtimeMs: opened.mtimeMs };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore close errors */ }
  }
}

function createSyncStats(roots, rejectedRoots) {
  return {
    roots,
    rejectedRoots,
    dirsScanned: 0,
    entriesScanned: 0,
    filesScanned: 0,
    filesIndexed: 0,
    filesAdded: 0,
    filesUpdated: 0,
    filesUnchanged: 0,
    filesRemoved: 0,
    filesSkipped: 0,
    skipReasons: {
      blocked: 0, extension: 0, oversized: 0, maxFiles: 0, maxChunks: 0,
      unreadable: 0, unstable: 0, special: 0, outsideRoot: 0, mount: 0, symlink: 0,
    },
    metadataUpdated: 0,
    blockedDirs: 0,
    symlinksSkipped: 0,
    mountsSkipped: 0,
    dirsSkipped: 0,
    unreadableDirs: 0,
    chunksWritten: 0,
    chunksRemoved: 0,
    chunksTotal: 0,
    scanTruncated: false,
  };
}

/**
 * Create an isolated read-only PKM index handle.
 *
 * @param {{enabled?: boolean, allowlist?: Array<string|{id?: string, path: string, label?: string}>,
 *   extensions?: string[], maxFileBytes?: number, maxFiles?: number, maxChunks?: number,
 *   chunkChars?: number, indexDbPath?: string}} config
 * @param {{indexDbPath?: string, db?: object, now?: () => number, fts5?: boolean}} [options]
 */
export function createPkmIndex(config = {}, options = {}) {
  const settings = normalizeConfig(config);
  const opts = options && typeof options === 'object' ? options : {};
  const dbOption = opts.db && typeof opts.db === 'object' ? opts.db : null;
  const pathInfo = normalizeDbPath(opts.indexDbPath ?? config?.indexDbPath);
  const allowFts = opts.fts5 !== false;
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;
  let store = null;

  function closeStore(onlyOwned = false) {
    if (!store) return;
    if (store.owned || !onlyOwned) {
      if (store.owned) { try { store.db.close(); } catch { /* ignore close errors */ } }
      store = null;
    }
  }

  function initializeWritableStore(target) {
    target.db.exec(SCHEMA_SQL);
    let fts5 = false;
    if (allowFts) {
      try {
        target.db.exec(FTS_SQL);
        target.db.prepare('SELECT rowid FROM pkm_fts LIMIT 1').get();
        fts5 = true;
      } catch { fts5 = false; }
    }
    target.fts5 = fts5;
    target.initialized = true;
  }

  function openStore(create) {
    if (create) {
      if (store && store.readonly) closeStore(true);
      if (store) {
        if (!store.initialized) {
          try { initializeWritableStore(store); } catch { return failure(PKM_CODES.storeUnavailable, '知识索引数据库不可用。'); }
        }
        return { ok: true, store };
      }
    } else if (store) {
      return { ok: true, store };
    }
    try {
      if (dbOption) {
        if (typeof dbOption.exec !== 'function' || typeof dbOption.prepare !== 'function') {
          return failure(PKM_CODES.storeUnavailable, '传入的知识索引数据库句柄不可用。');
        }
        store = { db: dbOption, owned: false, readonly: false, initialized: false, fts5: false };
        if (create) initializeWritableStore(store);
        return { ok: true, store };
      }
      if (!pathInfo.ok) return failure(PKM_CODES.storeUnavailable, '知识索引路径无效。');
      if (!create) {
        if (!pathInfo.persistent || !fs.existsSync(pathInfo.path)) {
          return failure(PKM_CODES.indexNotReady, '知识索引尚未建立，请先同步目录。');
        }
        const db = new DatabaseSync(pathInfo.path, { readOnly: true });
        store = { db, owned: true, readonly: true, initialized: false, fts5: false, dbPath: pathInfo.path };
        return { ok: true, store };
      }
      if (pathInfo.persistent) fs.mkdirSync(path.dirname(pathInfo.path), { recursive: true });
      const db = new DatabaseSync(pathInfo.path);
      try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* best effort */ }
      store = { db, owned: true, readonly: false, initialized: false, fts5: false, dbPath: pathInfo.path };
      try { initializeWritableStore(store); } catch (error) {
        closeStore(true);
        throw error;
      }
      return { ok: true, store };
    } catch {
      closeStore(true);
      return failure(PKM_CODES.storeUnavailable, '知识索引数据库不可用。');
    }
  }

  function gate() {
    if (!settings.enabled) {
      return failure(PKM_CODES.disabled, '个人知识库索引默认关闭；需显式开启并配置只读目录白名单。');
    }
    if (!settings.allowlist.length) {
      return failure(PKM_CODES.unconfigured, '个人知识库尚未配置只读目录白名单。');
    }
    return null;
  }

  function prepareWritable() {
    const opened = openStore(true);
    if (!opened.ok) return opened;
    const active = opened.store;
    const db = active.db;
    const fts5 = active.fts5 && dbHasTable(db, 'pkm_fts');
    const stmts = {
      ftsInsert: fts5 ? db.prepare('INSERT INTO pkm_fts(rowid, heading, content, root_id, rel_path, ref_id) VALUES (?, ?, ?, ?, ?, ?)') : null,
      ftsDelete: fts5 ? db.prepare('DELETE FROM pkm_fts WHERE rowid = ?') : null,
      chunkIds: db.prepare('SELECT id FROM pkm_chunks WHERE root_id = ? AND rel_path = ?'),
      deleteChunks: db.prepare('DELETE FROM pkm_chunks WHERE root_id = ? AND rel_path = ?'),
      deleteFile: db.prepare('DELETE FROM pkm_files WHERE root_id = ? AND rel_path = ?'),
      countChunks: db.prepare('SELECT COUNT(*) AS n FROM pkm_chunks WHERE root_id = ? AND rel_path = ?'),
      upsertFile: db.prepare(
        'INSERT INTO pkm_files(root_id, rel_path, mtime_ms, size, sha256, chunks_count, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(root_id, rel_path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size, ' +
        'sha256 = excluded.sha256, chunks_count = excluded.chunks_count, indexed_at = excluded.indexed_at'
      ),
      insertChunk: db.prepare(
        'INSERT INTO pkm_chunks(ref_id, root_id, rel_path, chunk_index, heading, content, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ),
    };
    return { ok: true, store: active, db, fts5, stmts };
  }

  function removeChunkRows(ctx, rootId, relPath) {
    const ids = ctx.stmts.chunkIds.all(rootId, relPath).map(row => Number(row.id));
    if (ctx.stmts.ftsDelete) for (const id of ids) ctx.stmts.ftsDelete.run(id);
    ctx.stmts.deleteChunks.run(rootId, relPath);
    return ids.length;
  }

  function skipFile(ctx, reason) {
    ctx.stats.filesSkipped++;
    if (Object.hasOwn(ctx.stats.skipReasons, reason)) ctx.stats.skipReasons[reason]++;
  }

  function processFile(ctx, root, absPath, relPath, name, stat, existing, seen) {
    if (!safeEntryName(name) || !safeRelativePath(relPath) || isBlockedFileName(name)) return skipFile(ctx, 'blocked');
    const ext = path.extname(name).toLowerCase();
    if (!ctx.extensions.has(ext)) return skipFile(ctx, 'extension');
    if (stat.size > ctx.settings.maxFileBytes) return skipFile(ctx, 'oversized');
    if (ctx.accepted >= ctx.settings.maxFiles) return skipFile(ctx, 'maxFiles');
    let real;
    try { real = fs.realpathSync.native(absPath); } catch { return skipFile(ctx, 'unreadable'); }
    const realRel = relativeInside(root.path, real);
    if (!realRel || !sameRelative(realRel, relPath)) return skipFile(ctx, 'outsideRoot');
    const read = secureRead(absPath, stat, ctx.settings.maxFileBytes);
    if (!read.ok) return skipFile(ctx, read.reason);
    let realAfter;
    try { realAfter = fs.realpathSync.native(absPath); } catch { return skipFile(ctx, 'unreadable'); }
    const relAfter = relativeInside(root.path, realAfter);
    if (!relAfter || !sameRelative(relAfter, relPath)) return skipFile(ctx, 'outsideRoot');
    const sha256 = hashHex(read.buffer);
    const old = existing.get(relPath);
    const oldChunks = old ? Number(ctx.stmts.countChunks.get(root.id, relPath).n) : 0;
    if (old) {
      const sameMtime = Number(old.mtime_ms) === read.mtimeMs;
      const sameSize = Number(old.size) === read.size;
      const sameHash = old.sha256 === sha256;
      if (sameMtime && sameSize && sameHash) {
        seen.add(relPath);
        ctx.accepted++;
        ctx.stats.filesUnchanged++;
        return;
      }
      if (!sameMtime && sameSize && sameHash) {
        ctx.stmts.upsertFile.run(root.id, relPath, read.mtimeMs, read.size, sha256, oldChunks, ctx.syncedAt);
        seen.add(relPath);
        ctx.accepted++;
        ctx.stats.filesUnchanged++;
        ctx.stats.metadataUpdated++;
        return;
      }
    }
    const title = cleanText(path.basename(name, path.extname(name)), 80) || '正文';
    const chunks = chunkFile(read.buffer.toString('utf8'), ext, title, ctx.settings.chunkChars);
    if (ctx.totalChunks - oldChunks + chunks.length > ctx.settings.maxChunks) return skipFile(ctx, 'maxChunks');
    if (old) {
      const removed = removeChunkRows(ctx, root.id, relPath);
      ctx.totalChunks -= removed;
      ctx.stats.chunksRemoved += removed;
    }
    const updatedAt = safeTime(read.mtimeMs) ?? ctx.syncedAt;
    ctx.stmts.upsertFile.run(root.id, relPath, read.mtimeMs, read.size, sha256, chunks.length, ctx.syncedAt);
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index];
      const refId = 'k_' + hashHex(JSON.stringify([root.id, relPath, index, chunk.heading, chunk.content])).slice(0, 16);
      const inserted = ctx.stmts.insertChunk.run(refId, root.id, relPath, index, chunk.heading, chunk.content, updatedAt);
      if (ctx.stmts.ftsInsert) ctx.stmts.ftsInsert.run(Number(inserted.lastInsertRowid), chunk.heading, chunk.content, root.id, relPath, refId);
    }
    ctx.totalChunks += chunks.length;
    ctx.stats.chunksWritten += chunks.length;
    seen.add(relPath);
    ctx.accepted++;
    if (old) ctx.stats.filesUpdated++;
    else ctx.stats.filesAdded++;
    ctx.stats.filesIndexed++;
  }

  function syncRoot(ctx, root) {
    const existing = new Map(ctx.db.prepare(
      'SELECT rel_path, mtime_ms, size, sha256, chunks_count FROM pkm_files WHERE root_id = ?'
    ).all(root.id).map(row => [row.rel_path, row]));
    const seen = new Set();
    function walk(absDir, relDir, depth) {
      if (ctx.stats.scanTruncated) return;
      if (ctx.stats.entriesScanned >= ctx.settings.maxEntries) {
        ctx.stats.scanTruncated = true;
        return;
      }
      let names;
      try { names = fs.readdirSync(absDir); } catch { ctx.stats.unreadableDirs++; return; }
      names.sort();
      ctx.stats.dirsScanned++;
      for (const name of names) {
        if (ctx.stats.entriesScanned >= ctx.settings.maxEntries) {
          ctx.stats.scanTruncated = true;
          return;
        }
        ctx.stats.entriesScanned++;
        if (!safeEntryName(name)) {
          ctx.stats.filesScanned++;
          skipFile(ctx, 'blocked');
          continue;
        }
        const absPath = path.join(absDir, name);
        const relPath = relDir ? relDir + '/' + name : name;
        let stat;
        try { stat = fs.lstatSync(absPath); } catch {
          ctx.stats.filesScanned++;
          skipFile(ctx, 'unreadable');
          continue;
        }
        if (stat.isSymbolicLink()) {
          ctx.stats.symlinksSkipped++;
          ctx.stats.skipReasons.symlink++;
          continue;
        }
        if (stat.dev !== root.dev) {
          ctx.stats.mountsSkipped++;
          ctx.stats.skipReasons.mount++;
          continue;
        }
        if (stat.isDirectory()) {
          if (isBlockedDirName(name)) { ctx.stats.blockedDirs++; continue; }
          if (depth + 1 > ctx.settings.maxDepth) { ctx.stats.dirsSkipped++; continue; }
          let real;
          try { real = fs.realpathSync.native(absPath); } catch { ctx.stats.unreadableDirs++; continue; }
          const realRel = relativeInside(root.path, real);
          if (!realRel || !sameRelative(realRel, relPath)) { ctx.stats.dirsSkipped++; continue; }
          walk(absPath, relPath, depth + 1);
          if (ctx.stats.scanTruncated) return;
          continue;
        }
        if (stat.isFile()) {
          ctx.stats.filesScanned++;
          processFile(ctx, root, absPath, relPath, name, stat, existing, seen);
          continue;
        }
        ctx.stats.filesScanned++;
        skipFile(ctx, 'special');
      }
    }
    walk(root.path, '', 0);
    for (const [relPath, row] of existing) {
      if (seen.has(relPath)) continue;
      const removed = removeChunkRows(ctx, root.id, relPath);
      ctx.stmts.deleteFile.run(root.id, relPath);
      ctx.stats.filesRemoved++;
      ctx.stats.chunksRemoved += removed;
      ctx.totalChunks -= removed;
    }
  }

  function cleanupStaleRoots(ctx, roots) {
    const valid = new Set(roots.map(root => root.id));
    const present = new Set();
    for (const row of ctx.db.prepare('SELECT root_id FROM pkm_files UNION SELECT root_id FROM pkm_chunks').all()) {
      present.add(row.root_id);
    }
    for (const rootId of present) {
      if (valid.has(rootId)) continue;
      const fileCount = Number(ctx.db.prepare('SELECT COUNT(*) AS n FROM pkm_files WHERE root_id = ?').get(rootId).n);
      const ids = ctx.db.prepare('SELECT id FROM pkm_chunks WHERE root_id = ?').all(rootId).map(row => Number(row.id));
      if (ctx.stmts.ftsDelete) for (const id of ids) ctx.stmts.ftsDelete.run(id);
      ctx.db.prepare('DELETE FROM pkm_chunks WHERE root_id = ?').run(rootId);
      ctx.db.prepare('DELETE FROM pkm_files WHERE root_id = ?').run(rootId);
      ctx.stats.filesRemoved += fileCount;
      ctx.stats.chunksRemoved += ids.length;
      ctx.totalChunks -= ids.length;
    }
  }

  function sync() {
    const blocked = gate();
    if (blocked) return blocked;
    const { roots, rejected } = resolveRoots(settings.allowlist);
    if (!roots.length) {
      return { ...failure(PKM_CODES.unconfigured, '知识目录白名单没有可用的绝对目录。'), rejectedRoots: rejected };
    }
    const prepared = prepareWritable();
    if (!prepared.ok) return prepared;
    const { db, fts5, stmts } = prepared;
    const syncedAt = safeTime(clock()) ?? safeTime(Date.now()) ?? 1;
    const stats = createSyncStats(roots.length, rejected);
    let inTx = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      if (fts5) {
        const chunkCount = Number(db.prepare('SELECT COUNT(*) AS n FROM pkm_chunks').get().n);
        const ftsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM pkm_fts').get().n);
        if (readMeta(db, 'fts_ready') !== '1' || chunkCount !== ftsCount) {
          db.exec('DELETE FROM pkm_fts');
          db.exec('INSERT INTO pkm_fts(rowid, heading, content, root_id, rel_path, ref_id) ' +
            'SELECT id, heading, content, root_id, rel_path, ref_id FROM pkm_chunks');
        }
      }
      const ctx = {
        db, stmts, settings, syncedAt, stats,
        extensions: new Set(settings.extensions),
        accepted: 0,
        totalChunks: Number(db.prepare('SELECT COUNT(*) AS n FROM pkm_chunks').get().n),
      };
      cleanupStaleRoots(ctx, roots);
      for (const root of roots) syncRoot(ctx, root);
      stats.chunksTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM pkm_chunks').get().n);
      writeMeta(db, 'schema_version', SCHEMA_VERSION);
      writeMeta(db, 'indexed_at', String(syncedAt));
      writeMeta(db, 'fts_ready', fts5 ? '1' : '0');
      db.exec('COMMIT');
      inTx = false;
      const result = { ok: true, stats, syncedAt, fts5 };
      if (!fts5) {
        result.degraded = true;
        result.code = PKM_CODES.ftsUnavailable;
        result.message = '当前环境未启用 FTS5，检索将使用受控子串匹配。';
      }
      return result;
    } catch {
      if (inTx) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } }
      return failure(PKM_CODES.syncFailed, '知识索引同步失败，本次更改已回滚。');
    }
  }

  function ftsSearch(db, terms, rootIds, limit, operator) {
    const joiner = operator === 'AND' ? ' AND ' : ' OR ';
    const expression = terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(joiner);
    const placeholders = rootIds.map(() => '?').join(',');
    return db.prepare(
      'SELECT c.ref_id, c.root_id, c.rel_path, c.heading, c.content, c.updated_at ' +
      'FROM pkm_fts JOIN pkm_chunks c ON c.id = pkm_fts.rowid ' +
      `WHERE pkm_fts MATCH ? AND c.root_id IN (${placeholders}) ` +
      'ORDER BY bm25(pkm_fts, 5.0, 1.0) ASC, c.updated_at DESC, c.ref_id ASC LIMIT ?'
    ).all(expression, ...rootIds, limit);
  }

  function substringSearch(db, terms, rootIds, limit) {
    const placeholders = rootIds.map(() => '?').join(',');
    const conditions = terms.map(() => "(LOWER(heading) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\')").join(' OR ');
    const params = [];
    for (const term of terms) {
      const pattern = '%' + escapeLike(term.toLowerCase()) + '%';
      params.push(pattern, pattern);
    }
    const rows = db.prepare(
      `SELECT ref_id, root_id, rel_path, heading, content, updated_at FROM pkm_chunks ` +
      `WHERE root_id IN (${placeholders}) AND (${conditions})`
    ).all(...rootIds, ...params);
    const lowered = terms.map(term => term.toLowerCase());
    const scored = [];
    for (const row of rows) {
      const haystack = String(row.heading || '').toLowerCase() + ' ' + String(row.content || '').toLowerCase();
      const matched = lowered.filter(term => haystack.includes(term)).length;
      if (matched > 0) scored.push({ row, matched });
    }
    scored.sort((a, b) =>
      b.matched - a.matched ||
      (safeTime(b.row.updated_at) ?? 0) - (safeTime(a.row.updated_at) ?? 0) ||
      String(a.row.ref_id).localeCompare(String(b.row.ref_id)));
    return scored.slice(0, limit).map(item => item.row);
  }

  function search({ query, limit = 5, rootId } = {}) {
    const blocked = gate();
    if (blocked) return blocked;
    const { roots, rejected } = resolveRoots(settings.allowlist);
    if (!roots.length) {
      return { ...failure(PKM_CODES.unconfigured, '知识目录白名单没有可用的绝对目录。'), rejectedRoots: rejected };
    }
    if (typeof query !== 'string') return failure(PKM_CODES.invalidQuery, '检索词必须为文本。');
    const normalized = query.normalize('NFKC').replace(UNSAFE_CHARS, ' ').replace(/\s+/gu, ' ').trim();
    if (!normalized || charLength(normalized) > PKM_DEFAULTS.maxQueryChars) {
      return failure(PKM_CODES.invalidQuery, '检索词需为 1–200 个字符。');
    }
    const terms = queryTerms(normalized);
    const max = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 20) : 5;
    const scoped = rootId === undefined || rootId === null ? roots : roots.filter(root => root.id === rootId);
    const opened = openStore(false);
    if (!opened.ok) return opened;
    try {
      if (!indexReady(opened.store)) {
        return failure(PKM_CODES.indexNotReady, '知识索引尚未建立，请先同步目录。');
      }
      if (!scoped.length || !terms.length) return { ok: true, count: 0, items: [] };
      const db = opened.store.db;
      const useFts = allowFts && dbHasTable(db, 'pkm_fts') && readMeta(db, 'fts_ready') === '1';
      const rootMap = new Map(scoped.map(root => [root.id, root]));
      const rootIds = scoped.map(root => root.id);
      let rows = null;
      let ftsIssue = null;
      if (useFts && terms.every(term => charLength(term) >= 3)) {
        try {
          rows = ftsSearch(db, terms, rootIds, max, 'AND');
          if (!rows.length && terms.length > 1) rows = ftsSearch(db, terms, rootIds, max, 'OR');
        } catch {
          rows = null;
          ftsIssue = PKM_CODES.ftsQueryFailed;
        }
      }
      if (rows === null) rows = substringSearch(db, terms, rootIds, max);
      const items = rows.map(row => projectItem(row, rootMap, terms, settings.maxSnippetChars)).filter(Boolean);
      const result = { ok: true, count: items.length, items };
      if (!useFts) {
        result.degraded = true;
        result.code = PKM_CODES.ftsUnavailable;
        result.message = '当前索引未启用 FTS5，已使用受控子串匹配。';
      } else if (ftsIssue) {
        result.degraded = true;
        result.code = ftsIssue;
        result.message = 'FTS5 检索暂不可用，已使用受控子串匹配。';
      }
      return result;
    } catch {
      return failure(PKM_CODES.searchFailed, '知识索引暂不可用，未执行检索。');
    }
  }

  function close() {
    closeStore(false);
  }

  return { sync, search, close };
}
