// Memory OS：Memory OS 三域隐私隔离 + .whale AES-256-GCM 加密主权迁移包离线单测。
// 全部离线，仅使用 node:crypto 与运行时拼接的合成口令，无敏感字面量。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  MEMORY_DOMAIN_KINDS,
  WHALE_BUNDLE_MAGIC,
  WHALE_BUNDLE_VERSION,
  WHALE_BUNDLE_FORMAT,
  WHALE_BUNDLE_MAX_BYTES,
  SOVEREIGNTY_CODES,
  parseMemoryDomain,
  classifyMemoryDomain,
  canAccessMemoryDomain,
  filterByMemoryDomain,
  hasUnsafeObjectKey,
  exportWhaleBundle,
  inspectWhaleBundleHeader,
  importWhaleBundle,
} from '../runtime/kernel/memory-sovereignty.js';

const PASS = 'whale-' + 'sovereign-' + 'pass01';
const WRONG_PASS = 'whale-' + 'sovereign-' + 'wrong02';
const FIXED_AT = Date.now() - 60_000;

// 手工构造合法/非法 .whale 容器（用于验证导入侧的原型污染与 counts 校验）。
function craftBundle(payload, passphrase, headerOverrides = {}) {
  const header = {
    format: WHALE_BUNDLE_FORMAT,
    version: WHALE_BUNDLE_VERSION,
    exportedAt: FIXED_AT,
    kdf: { alg: 'scrypt', N: 16384, r: 8, p: 1 },
    cipher: 'aes-256-gcm',
    counts: { memories: 0, relationships: 0, preferences: 0 },
    ...headerOverrides,
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(headerBytes);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(headerBytes.length, 0);
    return Buffer.concat([
      Buffer.from(WHALE_BUNDLE_MAGIC, 'ascii'),
      lenBuf,
      headerBytes,
      salt,
      iv,
      cipher.getAuthTag(),
      ciphertext,
    ]);
  } finally {
    key.fill(0);
  }
}

test('1. 冻结常量与 parseMemoryDomain 严格解析', () => {
  assert.deepEqual([...MEMORY_DOMAIN_KINDS], ['L-Private', 'L-DM', 'L-Social']);
  assert.ok(Object.isFrozen(MEMORY_DOMAIN_KINDS));
  assert.equal(WHALE_BUNDLE_MAGIC, 'WHALE1');
  assert.equal(WHALE_BUNDLE_VERSION, 1);
  assert.equal(WHALE_BUNDLE_FORMAT, 'whale-sovereignty-v1');
  assert.equal(WHALE_BUNDLE_MAX_BYTES, 16 * 1024 * 1024);
  assert.ok(Object.isFrozen(SOVEREIGNTY_CODES));
  assert.deepEqual({ ...SOVEREIGNTY_CODES }, {
    invalidDomain: 'memory-invalid-domain',
    weakPassphrase: 'bundle-weak-passphrase',
    invalidBundle: 'bundle-invalid',
    bundleTooLarge: 'bundle-too-large',
    authFailed: 'bundle-auth-failed',
    tamperedHeader: 'bundle-tampered-header',
    corruptPayload: 'bundle-corrupt-payload',
    unsafeKey: 'bundle-unsafe-key',
  });

  assert.deepEqual(parseMemoryDomain('L-Private'), { kind: 'L-Private', groupId: null, raw: 'L-Private' });
  assert.deepEqual(parseMemoryDomain('L-DM'), { kind: 'L-DM', groupId: null, raw: 'L-DM' });
  assert.deepEqual(parseMemoryDomain('L-Social:group-77'), { kind: 'L-Social', groupId: 'group-77', raw: 'L-Social:group-77' });
  assert.deepEqual(parseMemoryDomain('L-Social:a.b:c_d-e'), { kind: 'L-Social', groupId: 'a.b:c_d-e', raw: 'L-Social:a.b:c_d-e' });
  assert.equal(parseMemoryDomain('L-Social:' + 'x'.repeat(64)).kind, 'L-Social', '64 字符 id 边界合法');

  const badDomains = [
    null, undefined, '', 123, {}, [], 'l-private', 'l-dm', 'L-social:g1',
    'L-Social:', 'L-Social:*', 'L-Social:..', 'L-Social:.', 'L-Social:a..b', 'L-Social:g1/x',
    'L-Social:g 1', 'L-Social:' + 'x'.repeat(65), 'L-Social:g1\u0000', 'L-Social:g1\n', '*', '..', 'unknown',
  ];
  for (const bad of badDomains) {
    assert.equal(parseMemoryDomain(bad), null, '应拒绝: ' + JSON.stringify(bad));
  }
});

test('2. classifyMemoryDomain 未知/缺失一律保守降级 L-Private，filterByMemoryDomain 严格过滤', () => {
  assert.equal(classifyMemoryDomain({ domain: 'L-Social:g1' }), 'L-Social:g1');
  assert.equal(classifyMemoryDomain({ domain: 'L-DM' }), 'L-DM');
  assert.equal(classifyMemoryDomain({ domain: 'L-Private' }), 'L-Private');
  assert.equal(classifyMemoryDomain({ domain: 'L-DM', visibility: 'owner' }), 'L-DM', '合法 domain 优先');
  assert.equal(classifyMemoryDomain({ domain: 'L-Social:*', visibility: 'owner' }), 'L-Private', '非法 domain 不扩大可见域');
  assert.equal(classifyMemoryDomain({ visibility: 'owner' }), 'L-Private');
  assert.equal(classifyMemoryDomain({ visibility: 'desktop-private' }), 'L-Private');
  assert.equal(classifyMemoryDomain({ privacy: 'owner' }), 'L-Private');
  assert.equal(classifyMemoryDomain({ ownerKey: 'private:1001' }), 'L-DM');
  assert.equal(classifyMemoryDomain({ visibility: 'dm', ownerKey: 'group:g1' }), 'L-DM', 'visibility=dm 先于 group ownerKey');
  assert.equal(classifyMemoryDomain({ ownerKey: 'group:g1' }), 'L-Social:g1');
  assert.equal(classifyMemoryDomain({ ownerKey: 'group:group-77' }), 'L-Social:group-77');
  assert.equal(classifyMemoryDomain({ ownerKey: 'group:..' }), 'L-Private', '非法群 id 降级 L-Private');
  assert.equal(classifyMemoryDomain({ ownerKey: 'group:' }), 'L-Private');
  assert.equal(classifyMemoryDomain({ ownerKey: 'group:g 1' }), 'L-Private');
  assert.equal(classifyMemoryDomain({ visibility: 'owner', ownerKey: 'group:g1' }), 'L-Private', 'owner 优先于 group');
  assert.equal(classifyMemoryDomain({}), 'L-Private');
  assert.equal(classifyMemoryDomain({ domain: 'weird' }), 'L-Private');
  assert.equal(classifyMemoryDomain(null), 'L-Private');
  assert.equal(classifyMemoryDomain(undefined), 'L-Private');
  assert.equal(classifyMemoryDomain('L-Social:g1'), 'L-Private', '非对象输入保守降级');
  assert.equal(classifyMemoryDomain({ ownerKey: 'random:1' }), 'L-Private');

  const records = [
    { id: 'm1', fact: '私密偏好', visibility: 'owner' },
    { id: 'm2', fact: '私聊约定', ownerKey: 'private:1001' },
    { id: 'm3', fact: '一群话题', ownerKey: 'group:g1' },
    { id: 'm4', fact: '二群话题', domain: 'L-Social:g2' },
    { id: 'm5', fact: '未知域默认私密', domain: 'L-Social:*' },
    { id: 'm6', fact: '缺省记录' },
  ];
  const ids = (viewer) => filterByMemoryDomain(records, viewer).map((r) => r.id);
  assert.deepEqual(ids({ surface: 'group', groupId: 'g1' }), ['m3']);
  assert.deepEqual(ids({ surface: 'group', groupId: 'g1', isOwner: true }), ['m3'], '伪造 owner 的群聊仍只看得到本群');
  assert.deepEqual(ids({ surface: 'dm', isOwner: true }), ['m2']);
  assert.deepEqual(ids({ surface: 'desktop', isOwner: true }), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  assert.deepEqual(ids({ surface: 'desktop', isOwner: false }), []);
  assert.deepEqual(filterByMemoryDomain(null, { surface: 'desktop', isOwner: true }), []);
  assert.deepEqual(filterByMemoryDomain('oops', { surface: 'desktop', isOwner: true }), []);
});

test('3. 跨域防泄漏矩阵：群聊/远程 DM/桌面主人判定表（失败关闭）', () => {
  const domains = ['L-Private', 'L-DM', 'L-Social:g1', 'L-Social:g2'];
  const desktopOwner = { surface: 'desktop', isOwner: true };
  const desktopGuest = { surface: 'desktop', isOwner: false };
  const dmOwner = { surface: 'dm', isOwner: true };
  const dmGuest = { surface: 'dm', isOwner: false };
  const groupG1 = { surface: 'group', groupId: 'g1' };
  const groupG1ForgedOwner = { surface: 'group', groupId: 'g1', isOwner: true };
  const groupG2 = { surface: 'group', groupId: 'g2' };
  const groupNoId = { surface: 'group' };
  const badSurface = { surface: 'admin', isOwner: true };

  // 仅桌面主人可读全部三域
  for (const d of domains) assert.equal(canAccessMemoryDomain(d, desktopOwner), true, 'desktop owner: ' + d);
  // 桌面非主人一律拒
  for (const d of domains) assert.equal(canAccessMemoryDomain(d, desktopGuest), false, 'desktop guest: ' + d);
  // 远程 DM 主人：只能读 L-DM，不能读 L-Private 或任何 L-Social
  assert.equal(canAccessMemoryDomain('L-Private', dmOwner), false, '远程 DM 不能读 L-Private');
  assert.equal(canAccessMemoryDomain('L-DM', dmOwner), true);
  assert.equal(canAccessMemoryDomain('L-Social:g1', dmOwner), false);
  assert.equal(canAccessMemoryDomain('L-Social:g2', dmOwner), false);
  for (const d of domains) assert.equal(canAccessMemoryDomain(d, dmGuest), false, 'dm guest: ' + d);
  // 群聊（含伪造 isOwner:true）：绝不能读出 L-Private / L-DM / 其他群 L-Social
  for (const groupViewer of [groupG1, groupG1ForgedOwner]) {
    assert.equal(canAccessMemoryDomain('L-Private', groupViewer), false, '群聊不能读 L-Private');
    assert.equal(canAccessMemoryDomain('L-DM', groupViewer), false, '群聊不能读 L-DM');
    assert.equal(canAccessMemoryDomain('L-Social:g2', groupViewer), false, '群聊不能读其他群 L-Social');
    assert.equal(canAccessMemoryDomain('L-Social:g1', groupViewer), true, '群聊可读本群 L-Social');
  }
  assert.equal(canAccessMemoryDomain('L-Social:g1', groupG2), false);
  assert.equal(canAccessMemoryDomain('L-Social:g2', groupG2), true);
  for (const d of domains) assert.equal(canAccessMemoryDomain(d, groupNoId), false, '无 groupId 群聊全拒');
  for (const d of domains) assert.equal(canAccessMemoryDomain(d, badSurface), false, '非法 surface 全拒');
  for (const d of domains) {
    assert.equal(canAccessMemoryDomain(d, null), false);
    assert.equal(canAccessMemoryDomain(d, 'desktop'), false);
  }
  // 非法 domain 一律拒绝
  for (const bad of ['L-Social:*', 'L-Social:', '', '..', 'private']) {
    assert.equal(canAccessMemoryDomain(bad, desktopOwner), false, '非法域拒绝: ' + bad);
  }
});

test('4. .whale 导出 → inspect 不泄密 → 正确口令导入全量逐字段一致', () => {
  const persona = { name: '小鲸鱼测试人格', tone: '温和', version: 2 };
  const memories = [
    { id: 'mem-1', fact: '主人喜欢在周末去山里徒步（机密记忆正文）', visibility: 'owner' },
    { id: 'mem-2', fact: '主人私聊里约定过早起提醒', ownerKey: 'private:1001' },
    { id: 'mem-3', fact: '一群人常聊的话题', ownerKey: 'group:g1' },
    { id: 'mem-4', fact: '显式域记录', domain: 'L-Social:g2' },
    { id: 'mem-5', fact: '显式私密域', domain: 'L-Private' },
  ];
  const relationships = [
    { id: 'rel-1', name: '阿明', stage: 'friend' },
    { id: 'rel-2', name: '小周', stage: 'colleague' },
  ];
  const preferences = { language: 'zh-CN', tone: 'warm', quietHours: '23:00-08:00' };

  const exported = exportWhaleBundle({ passphrase: PASS, persona, memories, relationships, preferences, exportedAt: FIXED_AT });
  assert.equal(exported.ok, true);
  assert.ok(Buffer.isBuffer(exported.bundle));
  assert.ok(exported.bundle.length <= WHALE_BUNDLE_MAX_BYTES);
  assert.equal(exported.bundle.subarray(0, 6).toString('ascii'), WHALE_BUNDLE_MAGIC);
  const headerLen = exported.bundle.readUInt32BE(6);
  assert.ok(10 + headerLen + 16 + 12 + 16 < exported.bundle.length, '容器必须含头部 + 固定尾 + 密文');
  assert.deepEqual(exported.header, {
    format: WHALE_BUNDLE_FORMAT,
    version: 1,
    exportedAt: FIXED_AT,
    kdf: { alg: 'scrypt', N: 16384, r: 8, p: 1 },
    cipher: 'aes-256-gcm',
    counts: { memories: 5, relationships: 2, preferences: 3 },
  });

  // inspect 只读头部且不泄密
  const inspected = inspectWhaleBundleHeader(exported.bundle);
  assert.equal(inspected.ok, true);
  assert.deepEqual(inspected.header, exported.header);
  const headerJson = JSON.stringify(inspected.header);
  for (const needle of ['机密记忆正文', '阿明', PASS, 'zh-CN']) {
    assert.equal(headerJson.includes(needle), false, 'header 不得含: ' + needle);
  }
  // 容器明文（含 header）不含正文与口令
  const rawText = exported.bundle.toString('utf8');
  for (const needle of ['机密记忆正文', '阿明', PASS, 'zh-CN']) {
    assert.equal(rawText.includes(needle), false, 'bundle 明文不得含: ' + needle);
  }

  // 正确口令导入：全量逐字段一致（缺失 domain 的 memory 导出时已保守补 L-Private）
  const imported = importWhaleBundle({ bundle: exported.bundle, passphrase: PASS });
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.header, exported.header);
  assert.deepEqual(imported.data.persona, persona);
  assert.deepEqual(imported.data.relationships, relationships);
  assert.deepEqual(imported.data.preferences, preferences);
  assert.deepEqual(imported.data.memories, [
    { id: 'mem-1', fact: '主人喜欢在周末去山里徒步（机密记忆正文）', visibility: 'owner', domain: 'L-Private' },
    { id: 'mem-2', fact: '主人私聊里约定过早起提醒', ownerKey: 'private:1001', domain: 'L-Private' },
    { id: 'mem-3', fact: '一群人常聊的话题', ownerKey: 'group:g1', domain: 'L-Private' },
    { id: 'mem-4', fact: '显式域记录', domain: 'L-Social:g2' },
    { id: 'mem-5', fact: '显式私密域', domain: 'L-Private' },
  ]);

  // 空数据默认态往返
  const empty = exportWhaleBundle({ passphrase: PASS, exportedAt: FIXED_AT });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.header.counts, { memories: 0, relationships: 0, preferences: 0 });
  const emptyImport = importWhaleBundle({ bundle: empty.bundle, passphrase: PASS });
  assert.equal(emptyImport.ok, true);
  assert.deepEqual(emptyImport.data, { persona: {}, memories: [], relationships: [], preferences: {} });

  // 同一输入两次导出：salt/iv 随机 → 密文不同但都可导入
  const exportedAgain = exportWhaleBundle({ passphrase: PASS, persona, memories, relationships, preferences, exportedAt: FIXED_AT });
  assert.equal(exportedAgain.ok, true);
  assert.notEqual(exportedAgain.bundle.toString('base64'), exported.bundle.toString('base64'));
  assert.equal(importWhaleBundle({ bundle: exportedAgain.bundle, passphrase: PASS }).ok, true);
});

test('5. 导出参数校验：弱口令 / 非法域 / 非数组 / 原型污染键 / 超限', () => {
  // 弱口令（含码点口径：4 个 emoji 是 4 个码点但 8 个 UTF-16 单元，仍应拒绝）
  for (const weak of [undefined, null, '', '1234567', '🐳'.repeat(4), 12345678, {}]) {
    assert.deepEqual(exportWhaleBundle({ passphrase: weak }), { ok: false, code: SOVEREIGNTY_CODES.weakPassphrase });
  }
  assert.equal(exportWhaleBundle({ passphrase: '鲸'.repeat(8), exportedAt: FIXED_AT }).ok, true, '8 个码点应通过');

  // 非法 domain / 非数组
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, memories: [{ fact: 'x', domain: 'L-Social:*' }] }), { ok: false, code: SOVEREIGNTY_CODES.invalidDomain });
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, memories: [{ fact: 'x', domain: 'L-Social:' }] }), { ok: false, code: SOVEREIGNTY_CODES.invalidDomain });
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, memories: [{ fact: 'x', domain: '..' }] }), { ok: false, code: SOVEREIGNTY_CODES.invalidDomain });
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, memories: [{ fact: 'x', domain: 123 }] }), { ok: false, code: SOVEREIGNTY_CODES.invalidDomain });
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, memories: 'oops' }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, relationships: {} }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });

  // 原型污染键（自有键 __proto__ / constructor / prototype）一律拒绝且不污染原型
  const protoPersona = JSON.parse('{"__proto__":{"polluted":true},"name":"测试"}');
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, persona: protoPersona }), { ok: false, code: SOVEREIGNTY_CODES.unsafeKey });
  const ctorMemory = JSON.parse('{"fact":"x","constructor":{"prototype":{"polluted":true}}}');
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, memories: [ctorMemory] }), { ok: false, code: SOVEREIGNTY_CODES.unsafeKey });
  const protoPrefs = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, preferences: protoPrefs }), { ok: false, code: SOVEREIGNTY_CODES.unsafeKey });
  const protoRel = JSON.parse('[{"prototype":{"polluted":true}}]');
  assert.deepEqual(exportWhaleBundle({ passphrase: PASS, relationships: protoRel }), { ok: false, code: SOVEREIGNTY_CODES.unsafeKey });
  assert.equal(({}).polluted, undefined, '不得发生原型污染');

  // hasUnsafeObjectKey 单元
  assert.equal(hasUnsafeObjectKey({ a: 1, b: { c: [1, 2, { d: 'ok' }] } }), false);
  assert.equal(hasUnsafeObjectKey({ constructor: {} }), true, '自有 constructor 键命中');
  assert.equal(hasUnsafeObjectKey([{ ok: true }, { prototype: {} }]), true);
  assert.equal(hasUnsafeObjectKey(protoPersona), true);
  assert.equal(hasUnsafeObjectKey('text'), false);
  assert.equal(hasUnsafeObjectKey(null), false);

  // 导出超限（> 16MB）
  const tooBig = exportWhaleBundle({ passphrase: PASS, persona: { note: 'a'.repeat(WHALE_BUNDLE_MAX_BYTES) } });
  assert.deepEqual(tooBig, { ok: false, code: SOVEREIGNTY_CODES.bundleTooLarge });
});

test('6. 安全性负面：错口令 / 篡改密文 / 篡改头 AAD / 截断 / 坏 magic / 超限', () => {
  const exported = exportWhaleBundle({
    passphrase: PASS,
    persona: { name: '负面测试' },
    memories: [{ id: 'm1', fact: '这条记录只应被正确口令读出', domain: 'L-DM' }],
    relationships: [],
    preferences: { language: 'zh-CN' },
    exportedAt: FIXED_AT,
  });
  assert.equal(exported.ok, true);
  const bundle = exported.bundle;
  const headerLen = bundle.readUInt32BE(6);
  const headerStart = 10;
  const cipherStart = 10 + headerLen + 16 + 12 + 16;

  // 错口令 / 空口令 → authFailed
  assert.deepEqual(importWhaleBundle({ bundle, passphrase: WRONG_PASS }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });
  assert.deepEqual(importWhaleBundle({ bundle, passphrase: '' }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });
  assert.deepEqual(importWhaleBundle({ bundle }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });

  // 篡改密文 1 bit → authFailed（末尾字节与首字节各测一次）
  const tamperTail = Buffer.from(bundle);
  tamperTail[tamperTail.length - 1] ^= 0x01;
  assert.deepEqual(importWhaleBundle({ bundle: tamperTail, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });
  const tamperHead = Buffer.from(bundle);
  tamperHead[cipherStart] ^= 0x80;
  assert.deepEqual(importWhaleBundle({ bundle: tamperHead, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });

  // 篡改头部 1 bit（保持 JSON 合法、仅改 exportedAt 数字，验证 headerBytes 作为 GCM AAD 生效）→ authFailed
  const tamperAad = Buffer.from(bundle);
  const headerText = tamperAad.subarray(headerStart, headerStart + headerLen).toString('utf8');
  const atIdx = headerText.indexOf('"exportedAt":');
  assert.ok(atIdx > 0, 'header 应含 exportedAt');
  const digitPos = headerStart + atIdx + '"exportedAt":'.length;
  const digitChar = tamperAad[digitPos];
  assert.ok(digitChar >= 0x30 && digitChar <= 0x39, 'exportedAt 后应紧跟数字');
  tamperAad[digitPos] = digitChar === 0x39 ? 0x30 : digitChar + 1;
  const inspectedTampered = inspectWhaleBundleHeader(tamperAad);
  assert.equal(inspectedTampered.ok, true, '头部仍结构合法（仅数字变动）');
  assert.notEqual(inspectedTampered.header.exportedAt, FIXED_AT);
  assert.deepEqual(importWhaleBundle({ bundle: tamperAad, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.authFailed }, 'AAD 不匹配必须拒解');

  // 篡改头部字节使 JSON 损坏：inspect → tamperedHeader；import 仍统一 authFailed
  const brokenHeader = Buffer.from(bundle);
  brokenHeader[headerStart] ^= 0x01;
  assert.deepEqual(inspectWhaleBundleHeader(brokenHeader), { ok: false, code: SOVEREIGNTY_CODES.tamperedHeader });
  assert.deepEqual(importWhaleBundle({ bundle: brokenHeader, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });

  // 截断 / 坏 magic / 非 Buffer → invalidBundle
  assert.deepEqual(importWhaleBundle({ bundle: bundle.subarray(0, 20), passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(importWhaleBundle({ bundle: bundle.subarray(0, 4), passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(importWhaleBundle({ bundle: bundle.subarray(0, 10 + headerLen + 10), passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  const badMagic = Buffer.from(bundle);
  badMagic[0] = 0x58;
  assert.deepEqual(importWhaleBundle({ bundle: badMagic, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(inspectWhaleBundleHeader(badMagic), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(importWhaleBundle({ bundle: 'not-a-buffer', passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(importWhaleBundle({ bundle: new Uint8Array(bundle), passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  assert.deepEqual(importWhaleBundle({ bundle: null, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.invalidBundle });
  // 只截断密文尾部：结构仍完整但认证失败 → authFailed
  assert.deepEqual(importWhaleBundle({ bundle: bundle.subarray(0, bundle.length - 3), passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.authFailed });

  // 超出上限 → bundleTooLarge
  const huge = Buffer.alloc(WHALE_BUNDLE_MAX_BYTES + 1, 0x41);
  assert.deepEqual(inspectWhaleBundleHeader(huge), { ok: false, code: SOVEREIGNTY_CODES.bundleTooLarge });
  assert.deepEqual(importWhaleBundle({ bundle: huge, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.bundleTooLarge });
});

test('7. 导入侧原型污染 / 载荷畸形 / counts 不一致校验', () => {
  // 加密载荷内含自有键 __proto__ → 导入拒绝且不污染原型
  const unsafePayload = {
    format: WHALE_BUNDLE_FORMAT,
    version: 1,
    exportedAt: FIXED_AT,
    persona: JSON.parse('{"__proto__":{"polluted":true},"name":"x"}'),
    memories: [],
    relationships: [],
    preferences: {},
  };
  const unsafeBundle = craftBundle(unsafePayload, PASS);
  assert.deepEqual(importWhaleBundle({ bundle: unsafeBundle, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.unsafeKey });
  assert.equal(({}).polluted, undefined, '导入被拒后不得污染原型');

  // counts 不一致 → corruptPayload
  const mismatch = craftBundle(
    { format: WHALE_BUNDLE_FORMAT, version: 1, exportedAt: FIXED_AT, persona: {}, memories: [], relationships: [], preferences: {} },
    PASS,
    { counts: { memories: 2, relationships: 0, preferences: 0 } },
  );
  assert.deepEqual(importWhaleBundle({ bundle: mismatch, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.corruptPayload });

  // 载荷结构畸形 → corruptPayload
  const badShape = craftBundle(
    { format: WHALE_BUNDLE_FORMAT, version: 1, exportedAt: FIXED_AT, persona: {}, memories: 'oops', relationships: [], preferences: {} },
    PASS,
  );
  assert.deepEqual(importWhaleBundle({ bundle: badShape, passphrase: PASS }), { ok: false, code: SOVEREIGNTY_CODES.corruptPayload });

  // 正常手工包（counts 一致）可读
  const crafted = craftBundle(
    {
      format: WHALE_BUNDLE_FORMAT,
      version: 1,
      exportedAt: FIXED_AT,
      persona: { name: '手工包人格' },
      memories: [{ fact: '手工包记忆', domain: 'L-DM' }],
      relationships: [],
      preferences: { a: 1 },
    },
    PASS,
    { counts: { memories: 1, relationships: 0, preferences: 1 } },
  );
  const craftedImport = importWhaleBundle({ bundle: crafted, passphrase: PASS });
  assert.equal(craftedImport.ok, true);
  assert.deepEqual(craftedImport.data.persona, { name: '手工包人格' });
  assert.deepEqual(craftedImport.data.memories, [{ fact: '手工包记忆', domain: 'L-DM' }]);
  assert.deepEqual(craftedImport.data.preferences, { a: 1 });
});
