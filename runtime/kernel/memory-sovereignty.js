// Memory OS 三域隐私隔离 + .whale AES-256-GCM 加密主权迁移包（纯 node:crypto，零外部依赖）。
//
// 三域失败关闭：未知/缺失 domain 一律保守降级 L-Private；群聊（即使伪造 isOwner）绝不越域。
// .whale 容器：[6B magic 'WHALE1'][4B uint32BE headerLen][headerBytes UTF-8 JSON][16B salt][12B iv][16B authTag][ciphertext]
// headerBytes 作为 GCM AAD；派生密钥在 finally 中清零；拒绝 __proto__/constructor/prototype 原型污染键。
import crypto from 'node:crypto';

export const MEMORY_DOMAIN_KINDS = Object.freeze(['L-Private', 'L-DM', 'L-Social']);
export const WHALE_BUNDLE_MAGIC = 'WHALE1';
export const WHALE_BUNDLE_VERSION = 1;
export const WHALE_BUNDLE_FORMAT = 'whale-sovereignty-v1';
export const WHALE_BUNDLE_MAX_BYTES = 16 * 1024 * 1024;
export const SOVEREIGNTY_CODES = Object.freeze({
  invalidDomain: 'memory-invalid-domain',
  weakPassphrase: 'bundle-weak-passphrase',
  invalidBundle: 'bundle-invalid',
  bundleTooLarge: 'bundle-too-large',
  authFailed: 'bundle-auth-failed',
  tamperedHeader: 'bundle-tampered-header',
  corruptPayload: 'bundle-corrupt-payload',
  unsafeKey: 'bundle-unsafe-key',
});

const SOCIAL_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const MAGIC_BYTES = 6;
const HEADER_LEN_BYTES = 4;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FIXED_TAIL_BYTES = SALT_BYTES + IV_BYTES + TAG_BYTES;
const MIN_BUNDLE_BYTES = MAGIC_BYTES + HEADER_LEN_BYTES + FIXED_TAIL_BYTES;

// ---------- 三域隐私隔离 ----------

export function parseMemoryDomain(domain) {
  if (typeof domain !== 'string' || CONTROL_CHARS_RE.test(domain)) return null;
  if (domain === 'L-Private') return { kind: 'L-Private', groupId: null, raw: 'L-Private' };
  if (domain === 'L-DM') return { kind: 'L-DM', groupId: null, raw: 'L-DM' };
  if (domain.startsWith('L-Social:')) {
    const id = domain.slice('L-Social:'.length);
    if (!SOCIAL_ID_RE.test(id)) return null;
    // 显式拒绝路径穿越形态的 id（'.'、'..' 及含 '..'）。
    if (id === '.' || id.includes('..')) return null;
    return { kind: 'L-Social', groupId: id, raw: domain };
  }
  return null;
}

function isValidSocialId(id) {
  if (typeof id !== 'string' || !SOCIAL_ID_RE.test(id) || id === '.' || id.includes('..')) return false;
  return true;
}

export function classifyMemoryDomain(record) {
  const rec = record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  const direct = parseMemoryDomain(rec.domain);
  if (direct) return direct.raw;
  if (rec.visibility === 'owner' || rec.visibility === 'desktop-private' || rec.privacy === 'owner') return 'L-Private';
  const ownerKey = typeof rec.ownerKey === 'string' ? rec.ownerKey : '';
  if (ownerKey.startsWith('private:') || rec.visibility === 'dm') return 'L-DM';
  if (ownerKey.startsWith('group:')) {
    const id = ownerKey.slice('group:'.length);
    return isValidSocialId(id) ? 'L-Social:' + id : 'L-Private';
  }
  return 'L-Private';
}

export function canAccessMemoryDomain(domain, viewer) {
  const parsed = parseMemoryDomain(domain);
  if (!parsed) return false;
  if (!viewer || typeof viewer !== 'object' || Array.isArray(viewer)) return false;
  const surface = viewer.surface;
  if (surface !== 'desktop' && surface !== 'dm' && surface !== 'group') return false;
  const isOwner = viewer.isOwner === true;
  if (parsed.kind === 'L-Private') return surface === 'desktop' && isOwner;
  if (parsed.kind === 'L-DM') return isOwner && (surface === 'desktop' || surface === 'dm');
  if (parsed.kind === 'L-Social') {
    if (surface === 'desktop' && isOwner) return true;
    return surface === 'group' && String(viewer.groupId ?? '') === parsed.groupId;
  }
  return false;
}

export function filterByMemoryDomain(records, viewer) {
  if (!Array.isArray(records)) return [];
  return records.filter((record) => canAccessMemoryDomain(classifyMemoryDomain(record), viewer));
}

// ---------- 原型污染检测 ----------

export function hasUnsafeObjectKey(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && hasUnsafeObjectKey(item, seen)) return true;
    }
    return false;
  }
  const names = Object.getOwnPropertyNames(value);
  for (const name of names) {
    if (UNSAFE_OBJECT_KEYS.has(name)) return true;
  }
  for (const name of names) {
    let child;
    try { child = value[name]; } catch { child = undefined; }
    if (child && typeof child === 'object' && hasUnsafeObjectKey(child, seen)) return true;
  }
  return false;
}

// ---------- .whale 容器 ----------

function countPreferences(preferences) {
  if (Array.isArray(preferences)) return preferences.length;
  if (preferences && typeof preferences === 'object') return Object.keys(preferences).length;
  return 0;
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidHeaderShape(header) {
  if (!header || typeof header !== 'object' || Array.isArray(header)) return false;
  if (hasUnsafeObjectKey(header)) return false;
  if (header.format !== WHALE_BUNDLE_FORMAT) return false;
  if (header.version !== WHALE_BUNDLE_VERSION) return false;
  if (!Number.isFinite(Number(header.exportedAt))) return false;
  const kdf = header.kdf;
  if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf) || kdf.alg !== 'scrypt') return false;
  if (!Number.isSafeInteger(kdf.N) || !Number.isSafeInteger(kdf.r) || !Number.isSafeInteger(kdf.p)) return false;
  if (kdf.N <= 0 || kdf.r <= 0 || kdf.p <= 0) return false;
  if (header.cipher !== 'aes-256-gcm') return false;
  const counts = header.counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return false;
  if (!isNonNegativeInt(counts.memories) || !isNonNegativeInt(counts.relationships) || !isNonNegativeInt(counts.preferences)) return false;
  return true;
}

function readStructure(bundle) {
  if (!Buffer.isBuffer(bundle)) return { ok: false, code: SOVEREIGNTY_CODES.invalidBundle };
  if (bundle.length > WHALE_BUNDLE_MAX_BYTES) return { ok: false, code: SOVEREIGNTY_CODES.bundleTooLarge };
  if (bundle.length < MIN_BUNDLE_BYTES) return { ok: false, code: SOVEREIGNTY_CODES.invalidBundle };
  if (bundle.subarray(0, MAGIC_BYTES).toString('ascii') !== WHALE_BUNDLE_MAGIC) {
    return { ok: false, code: SOVEREIGNTY_CODES.invalidBundle };
  }
  const headerLen = bundle.readUInt32BE(MAGIC_BYTES);
  const headerStart = MAGIC_BYTES + HEADER_LEN_BYTES;
  if (headerLen <= 0 || headerStart + headerLen + FIXED_TAIL_BYTES > bundle.length) {
    return { ok: false, code: SOVEREIGNTY_CODES.invalidBundle };
  }
  const headerEnd = headerStart + headerLen;
  const headerBytes = bundle.subarray(headerStart, headerEnd);
  const salt = bundle.subarray(headerEnd, headerEnd + SALT_BYTES);
  const iv = bundle.subarray(headerEnd + SALT_BYTES, headerEnd + SALT_BYTES + IV_BYTES);
  const authTag = bundle.subarray(headerEnd + SALT_BYTES + IV_BYTES, headerEnd + FIXED_TAIL_BYTES);
  const ciphertext = bundle.subarray(headerEnd + FIXED_TAIL_BYTES);
  return { ok: true, headerBytes, salt, iv, authTag, ciphertext };
}

export function inspectWhaleBundleHeader(bundle) {
  const structure = readStructure(bundle);
  if (!structure.ok) return { ok: false, code: structure.code };
  let header;
  try {
    header = JSON.parse(structure.headerBytes.toString('utf8'));
  } catch {
    return { ok: false, code: SOVEREIGNTY_CODES.tamperedHeader };
  }
  if (!isValidHeaderShape(header)) return { ok: false, code: SOVEREIGNTY_CODES.tamperedHeader };
  return { ok: true, header };
}

export function exportWhaleBundle({
  passphrase,
  persona = {},
  memories = [],
  relationships = [],
  preferences = {},
  exportedAt = Date.now(),
} = {}) {
  if (typeof passphrase !== 'string' || passphrase.length === 0 || Array.from(passphrase).length < 8) {
    return { ok: false, code: SOVEREIGNTY_CODES.weakPassphrase };
  }
  if (!Array.isArray(memories) || !Array.isArray(relationships)) {
    return { ok: false, code: SOVEREIGNTY_CODES.invalidBundle };
  }
  const normalizedMemories = [];
  for (const item of memories) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, code: SOVEREIGNTY_CODES.invalidBundle };
    }
    const copy = { ...item };
    if (copy.domain !== undefined && copy.domain !== null) {
      const parsed = parseMemoryDomain(copy.domain);
      if (!parsed) return { ok: false, code: SOVEREIGNTY_CODES.invalidDomain };
      copy.domain = parsed.raw;
    } else {
      copy.domain = 'L-Private';
    }
    normalizedMemories.push(copy);
  }
  if (hasUnsafeObjectKey(persona) || hasUnsafeObjectKey(normalizedMemories)
      || hasUnsafeObjectKey(relationships) || hasUnsafeObjectKey(preferences)) {
    return { ok: false, code: SOVEREIGNTY_CODES.unsafeKey };
  }
  const stamp = Number.isFinite(Number(exportedAt)) ? Number(exportedAt) : Date.now();
  const preferencesCount = countPreferences(preferences);
  const header = {
    format: WHALE_BUNDLE_FORMAT,
    version: WHALE_BUNDLE_VERSION,
    exportedAt: stamp,
    kdf: { alg: 'scrypt', N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p },
    cipher: 'aes-256-gcm',
    counts: {
      memories: normalizedMemories.length,
      relationships: relationships.length,
      preferences: preferencesCount,
    },
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const payload = {
    format: WHALE_BUNDLE_FORMAT,
    version: WHALE_BUNDLE_VERSION,
    exportedAt: stamp,
    persona,
    memories: normalizedMemories,
    relationships,
    preferences,
  };
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const totalBytes = MAGIC_BYTES + HEADER_LEN_BYTES + headerBytes.length + FIXED_TAIL_BYTES + plain.length;
  if (totalBytes > WHALE_BUNDLE_MAX_BYTES) {
    return { ok: false, code: SOVEREIGNTY_CODES.bundleTooLarge };
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  let key;
  try {
    key = crypto.scryptSync(passphrase, salt, 32, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p });
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(headerBytes);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const headerLenBuf = Buffer.alloc(HEADER_LEN_BYTES);
    headerLenBuf.writeUInt32BE(headerBytes.length, 0);
    const bundle = Buffer.concat([
      Buffer.from(WHALE_BUNDLE_MAGIC, 'ascii'),
      headerLenBuf,
      headerBytes,
      salt,
      iv,
      authTag,
      ciphertext,
    ]);
    if (bundle.length > WHALE_BUNDLE_MAX_BYTES) {
      return { ok: false, code: SOVEREIGNTY_CODES.bundleTooLarge };
    }
    return { ok: true, bundle, header };
  } finally {
    if (key) key.fill(0);
  }
}

export function importWhaleBundle({ bundle, passphrase } = {}) {
  const structure = readStructure(bundle);
  if (!structure.ok) return { ok: false, code: structure.code };
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    return { ok: false, code: SOVEREIGNTY_CODES.authFailed };
  }
  let key;
  let plain;
  try {
    key = crypto.scryptSync(passphrase, structure.salt, 32, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, structure.iv);
    decipher.setAAD(structure.headerBytes);
    decipher.setAuthTag(structure.authTag);
    plain = Buffer.concat([decipher.update(structure.ciphertext), decipher.final()]);
  } catch {
    return { ok: false, code: SOVEREIGNTY_CODES.authFailed };
  } finally {
    if (key) key.fill(0);
  }
  let header;
  try {
    header = JSON.parse(structure.headerBytes.toString('utf8'));
  } catch {
    return { ok: false, code: SOVEREIGNTY_CODES.tamperedHeader };
  }
  if (!isValidHeaderShape(header)) return { ok: false, code: SOVEREIGNTY_CODES.tamperedHeader };
  let payload;
  try {
    payload = JSON.parse(plain.toString('utf8'));
  } catch {
    return { ok: false, code: SOVEREIGNTY_CODES.corruptPayload };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: SOVEREIGNTY_CODES.corruptPayload };
  }
  if (hasUnsafeObjectKey(payload)) {
    return { ok: false, code: SOVEREIGNTY_CODES.unsafeKey };
  }
  if (!Array.isArray(payload.memories) || !Array.isArray(payload.relationships)
      || !payload.persona || typeof payload.persona !== 'object' || Array.isArray(payload.persona)
      || !payload.preferences || typeof payload.preferences !== 'object' || Array.isArray(payload.preferences)) {
    return { ok: false, code: SOVEREIGNTY_CODES.corruptPayload };
  }
  const counts = header.counts;
  if (payload.memories.length !== counts.memories
      || payload.relationships.length !== counts.relationships
      || countPreferences(payload.preferences) !== counts.preferences) {
    return { ok: false, code: SOVEREIGNTY_CODES.corruptPayload };
  }
  return {
    ok: true,
    header,
    data: {
      persona: payload.persona,
      memories: payload.memories,
      relationships: payload.relationships,
      preferences: payload.preferences,
    },
  };
}
