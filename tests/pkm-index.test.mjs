import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPkmIndex, PKM_CODES, PKM_DEFAULTS } from '../runtime/kernel/pkm-index.js';

const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
const ITEM_KEYS = ['heading', 'id', 'label', 'relPath', 'rootId', 'snippet', 'updatedAt'];

function write(root, rel, content) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pkm-index-test-'));
  const root = path.join(base, 'notes');
  fs.mkdirSync(root);
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) { try { handle.close(); } catch { /* ignore */ } }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const indexDbPath = path.join(base, 'index', 'pkm.sqlite');
  return {
    base,
    root,
    indexDbPath,
    open(config, options = {}) {
      const pkm = createPkmIndex(config, { indexDbPath, ...options });
      handles.push(pkm);
      return pkm;
    },
  };
}

function assertItem(item, rootId = 'notes') {
  assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
  assert.match(item.id, /^k_[a-f0-9]{16}$/);
  assert.equal(item.rootId, rootId);
  for (const key of ['label', 'relPath', 'heading', 'snippet']) {
    assert.equal(typeof item[key], 'string');
    assert.ok(!UNSAFE.test(item[key]), `${key} 含有未清洗控制字符`);
  }
  assert.ok(Array.from(item.snippet).length <= PKM_DEFAULTS.maxSnippetChars);
  assert.ok(Number.isSafeInteger(item.updatedAt) && item.updatedAt > 0);
}

test('默认关闭与空白名单直接降级，不创建索引库也不扫描目录', t => {
  const w = workspace(t);
  write(w.root, 'secret.md', '# 机密\n不应被读取的内容。');
  assert.equal(PKM_DEFAULTS.enabled, false);
  assert.deepEqual(PKM_DEFAULTS.allowlist, []);
  assert.ok(PKM_DEFAULTS.maxFileBytes <= 256 * 1024);
  const cases = [
    [{ allowlist: [w.root] }, PKM_CODES.disabled],
    [{ enabled: false, allowlist: [w.root] }, PKM_CODES.disabled],
    [{ enabled: true, allowlist: [] }, PKM_CODES.unconfigured],
    [{ enabled: true, allowlist: 'not-an-array' }, PKM_CODES.unconfigured],
  ];
  for (const [config, code] of cases) {
    const pkm = w.open(config);
    const synced = pkm.sync();
    assert.equal(synced.ok, false);
    assert.equal(synced.code, code);
    assert.equal(typeof synced.message, 'string');
    const searched = pkm.search({ query: '机密' });
    assert.equal(searched.ok, false);
    assert.equal(searched.code, code);
    assert.equal(typeof searched.message, 'string');
    pkm.close();
  }
  const bare = createPkmIndex();
  assert.equal(bare.sync().code, PKM_CODES.disabled);
  assert.equal(bare.search({ query: '任意' }).code, PKM_CODES.disabled);
  bare.close();
  assert.equal(fs.existsSync(w.indexDbPath), false);
  assert.equal(fs.existsSync(path.dirname(w.indexDbPath)), false);
});

test('Markdown 标题分段、纯文本切片与中英文检索', t => {
  const w = workspace(t);
  const longSection = '这是一段用于验证切片边界的说明。'.repeat(45);
  write(w.root, 'ml.md', [
    '开篇说明先于标题。',
    '# 机器学习笔记',
    '今天整理了 **machine learning** 的基础概念，重点是[泛化误差](https://example.invalid)。',
    '## 模型评估',
    '交叉验证可以帮助估计模型性能。precision and recall are important.',
    '### 数据准备',
    '数据清洗需要关注缺失值和异常值。',
    '```md',
    '# 代码块里的井号不是标题',
    '```',
    '## 长段落',
    longSection,
  ].join('\n'));
  write(w.root, 'travel.md', '# 旅行清单\n周末天气不错，带防晒霜和相机。\n## 阅读计划\nReading papers about databases and indexing.');
  write(w.root, 'plain.txt', '纯文本笔记 vector search keyword。\n# txt 里的井号保持纯文本');
  const pkm = w.open({ enabled: true, allowlist: [{ id: 'notes', path: w.root, label: '笔记' }] });
  assert.equal(pkm.search({ query: '机器学习' }).code, PKM_CODES.indexNotReady);
  const synced = pkm.sync();
  assert.equal(synced.ok, true);
  assert.equal(synced.fts5, true);
  assert.equal(synced.stats.filesAdded, 3);
  assert.equal(synced.stats.filesSkipped, 0);
  assert.ok(synced.stats.chunksTotal >= 7);

  const raw = new DatabaseSync(w.indexDbPath, { readOnly: true });
  const rows = raw.prepare('SELECT rel_path, heading, content, length(content) AS chars FROM pkm_chunks').all();
  const maxChars = raw.prepare('SELECT MAX(length(content)) AS max FROM pkm_chunks').get().max;
  raw.close();
  assert.ok(maxChars <= 600);
  assert.ok(rows.filter(row => row.rel_path === 'ml.md' && row.heading === '长段落').length >= 2);
  assert.ok(rows.every(row => !row.content.includes('**') && !row.content.includes('example.invalid')));
  assert.equal(rows.find(row => row.content.includes('代码块里的井号')).heading, '数据准备');

  const english = pkm.search({ query: 'machine learning' });
  assert.deepEqual(Object.keys(english).sort(), ['count', 'items', 'ok']);
  assert.equal(english.ok, true);
  assert.equal(english.count, 1);
  const [item] = english.items;
  assertItem(item);
  assert.equal(item.relPath, 'ml.md');
  assert.equal(item.heading, '机器学习笔记');
  assert.match(item.snippet, /machine learning/);
  assert.ok(!JSON.stringify(english).includes('example.invalid'));

  const cases = [
    ['交叉验证', '模型评估', 'ml.md'],
    ['缺失值', '数据准备', 'ml.md'],
    ['切片边界', '长段落', 'ml.md'],
    ['天气', '旅行清单', 'travel.md'],
    ['precision recall', '模型评估', 'ml.md'],
    ['vector', 'plain', 'plain.txt'],
    ['保持纯文本', 'plain', 'plain.txt'],
    ['机器学习 深度学习', '机器学习笔记', 'ml.md'],
  ];
  for (const [query, heading, relPath] of cases) {
    const result = pkm.search({ query });
    assert.equal(result.ok, true, query);
    assert.ok(result.count >= 1, query);
    const hit = result.items.find(entry => entry.heading === heading && entry.relPath === relPath);
    assert.ok(hit, `${query} 应命中 ${relPath} · ${heading}`);
    assertItem(hit);
  }

  assert.equal(pkm.search({ query: 'machine learning', rootId: 'notes' }).count, 1);
  const unknownRoot = pkm.search({ query: 'machine learning', rootId: 'missing' });
  assert.deepEqual(unknownRoot, { ok: true, count: 0, items: [] });
  const limited = pkm.search({ query: '模型 数据', limit: 1 });
  assert.equal(limited.ok, true);
  assert.equal(limited.count, 1);
  assert.equal(limited.items.length, 1);
  for (const query of ['', '   ', 'x'.repeat(201), 123, null, undefined]) {
    const invalid = pkm.search({ query });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, PKM_CODES.invalidQuery);
  }
});

test('FTS5 特殊符号与布尔注入安全词元化，不产生语法错误', t => {
  const w = workspace(t);
  write(w.root, 'search.md', '# 搜索安全\n机器学习与深度学习都可以被检索；NEAR foo-bar 关键词。\n# 旅行\n天气不错，适合散步。');
  const pkm = w.open({ enabled: true, allowlist: [{ id: 'notes', path: w.root, label: '笔记' }] });
  assert.equal(pkm.sync().ok, true);
  const queries = [
    '"', '***', 'NEAR', 'AND', 'OR', '-', ':', '(', ')', 'NEAR("x"* OR -y:)',
    '" OR 1=1 --', 'foo-bar', 'a:b', '((()))', '""***()', 'NOT OR AND NEAR',
    '"机器学习" AND (NEAR* OR -深度学习:)', '机器学习 OR 深度学习',
  ];
  for (const query of queries) {
    let result;
    assert.doesNotThrow(() => { result = pkm.search({ query, limit: 5 }); }, query);
    assert.equal(result.ok, true, query);
    assert.ok(Array.isArray(result.items));
    assert.equal(result.count, result.items.length);
    assert.ok(result.items.length <= 5);
    for (const item of result.items) assertItem(item);
    assert.doesNotMatch(JSON.stringify(result), /fts5:|syntax error|SQLITE_ERROR|no such/i);
  }
  assert.equal(pkm.search({ query: 'AND' }).count, 0);
  assert.equal(pkm.search({ query: 'NOT OR AND NEAR' }).count, 0);
  assert.equal(pkm.search({ query: '"' }).count, 0);
  assert.ok(pkm.search({ query: '"机器学习" AND (NEAR* OR -深度学习:)' }).count >= 1);
  assert.ok(pkm.search({ query: 'foo-bar' }).count >= 1);
  const normal = pkm.search({ query: '机器学习 OR 深度学习' });
  assert.deepEqual(Object.keys(normal).sort(), ['count', 'items', 'ok']);
});

test('FTS5 不可用或查询失败时回退受控子串匹配并给出明确降级码', t => {
  const w = workspace(t);
  write(w.root, 'notes.md', '# 降级检索\n机器学习与本地笔记检索仍然可用。');
  const pkm = w.open({ enabled: true, allowlist: [{ id: 'notes', path: w.root, label: '笔记' }] }, { fts5: false });
  const synced = pkm.sync();
  assert.equal(synced.ok, true);
  assert.equal(synced.fts5, false);
  assert.equal(synced.degraded, true);
  assert.equal(synced.code, PKM_CODES.ftsUnavailable);
  const found = pkm.search({ query: '机器学习' });
  assert.equal(found.ok, true);
  assert.equal(found.count, 1);
  assert.equal(found.degraded, true);
  assert.equal(found.code, PKM_CODES.ftsUnavailable);
  assertItem(found.items[0]);
  assert.match(found.items[0].snippet, /机器学习/);
  const shortQuery = pkm.search({ query: '检索' });
  assert.equal(shortQuery.ok, true);
  assert.equal(shortQuery.count, 1);

  const w2 = workspace(t);
  write(w2.root, 'notes.md', '# 缺失表\n机器学习检索测试。');
  const pkm2 = w2.open({ enabled: true, allowlist: [{ id: 'notes', path: w2.root, label: '笔记' }] });
  assert.equal(pkm2.sync().fts5, true);
  const raw = new DatabaseSync(w2.indexDbPath);
  raw.exec('DROP TABLE pkm_fts');
  raw.close();
  const afterDrop = pkm2.search({ query: '机器学习' });
  assert.equal(afterDrop.ok, true);
  assert.equal(afterDrop.count, 1);
  assert.equal(afterDrop.degraded, true);
  assert.equal(afterDrop.code, PKM_CODES.ftsUnavailable);

  const w3 = workspace(t);
  write(w3.root, 'notes.md', '# 查询失败\n机器学习检索测试。');
  const pkm3 = w3.open({ enabled: true, allowlist: [{ id: 'notes', path: w3.root, label: '笔记' }] });
  assert.equal(pkm3.sync().fts5, true);
  const raw3 = new DatabaseSync(w3.indexDbPath);
  raw3.exec('DROP TABLE pkm_fts');
  raw3.exec('CREATE TABLE pkm_fts(x TEXT)');
  raw3.close();
  const fallback = pkm3.search({ query: '机器学习' });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.count, 1);
  assert.equal(fallback.degraded, true);
  assert.equal(fallback.code, PKM_CODES.ftsQueryFailed);
  assertItem(fallback.items[0]);
});

test('增量新增、修改、mtime 刷新、删除、移出后缀与重复同步幂等', t => {
  const w = workspace(t);
  const fileA = write(w.root, 'a.md', '# 第一版\n旧关键词 alpha 内容。');
  write(w.root, 'b.md', '# 保留\n持久关键词 beta 内容。');
  const pkm = w.open({ enabled: true, allowlist: [{ id: 'notes', path: w.root, label: '笔记' }] });
  const first = pkm.sync();
  assert.equal(first.ok, true);
  assert.equal(first.stats.filesAdded, 2);
  assert.equal(first.stats.filesIndexed, 2);
  assert.equal(first.stats.filesUpdated, 0);
  assert.equal(first.stats.chunksTotal, 2);
  const searchOld = pkm.search({ query: '旧关键词' });
  assert.equal(searchOld.count, 1);
  const oldId = searchOld.items[0].id;

  const second = pkm.sync();
  assert.equal(second.ok, true);
  assert.equal(second.stats.filesAdded, 0);
  assert.equal(second.stats.filesUpdated, 0);
  assert.equal(second.stats.filesRemoved, 0);
  assert.equal(second.stats.filesUnchanged, 2);
  assert.equal(second.stats.filesIndexed, 0);
  assert.equal(second.stats.chunksWritten, 0);
  assert.equal(second.stats.chunksTotal, first.stats.chunksTotal);
  assert.deepEqual(pkm.search({ query: '旧关键词' }).items, searchOld.items);

  const later = new Date(Date.now() + 5000);
  fs.utimesSync(fileA, later, later);
  const touched = pkm.sync();
  assert.equal(touched.ok, true);
  assert.equal(touched.stats.filesUnchanged, 2);
  assert.equal(touched.stats.filesUpdated, 0);
  assert.equal(touched.stats.metadataUpdated, 1);
  assert.equal(touched.stats.chunksWritten, 0);
  assert.equal(touched.stats.chunksRemoved, 0);
  assert.equal(pkm.search({ query: '旧关键词' }).items[0].id, oldId);

  write(w.root, 'a.md', '# 第二版\n新关键词 gamma 内容。');
  const modified = pkm.sync();
  assert.equal(modified.ok, true);
  assert.equal(modified.stats.filesAdded, 0);
  assert.equal(modified.stats.filesUpdated, 1);
  assert.equal(modified.stats.filesUnchanged, 1);
  assert.equal(modified.stats.filesRemoved, 0);
  assert.equal(modified.stats.chunksWritten, 1);
  assert.equal(modified.stats.chunksRemoved, 1);
  assert.equal(modified.stats.chunksTotal, 2);
  assert.equal(pkm.search({ query: '旧关键词' }).count, 0);
  const newSearch = pkm.search({ query: '新关键词' });
  assert.equal(newSearch.count, 1);
  assert.equal(newSearch.items[0].heading, '第二版');
  assert.notEqual(newSearch.items[0].id, oldId);

  fs.rmSync(path.join(w.root, 'b.md'));
  const deleted = pkm.sync();
  assert.equal(deleted.ok, true);
  assert.equal(deleted.stats.filesRemoved, 1);
  assert.equal(deleted.stats.filesUnchanged, 1);
  assert.equal(deleted.stats.filesUpdated, 0);
  assert.equal(deleted.stats.chunksTotal, 1);
  assert.equal(pkm.search({ query: '持久关键词' }).count, 0);
  assert.equal(pkm.search({ query: '新关键词' }).count, 1);

  write(w.root, 'move.md', '# 迁移\n移动关键词 delta 内容。');
  assert.equal(pkm.sync().stats.filesAdded, 1);
  assert.equal(pkm.search({ query: '移动关键词' }).count, 1);
  fs.renameSync(path.join(w.root, 'move.md'), path.join(w.root, 'move.png'));
  const moved = pkm.sync();
  assert.equal(moved.ok, true);
  assert.equal(moved.stats.filesRemoved, 1);
  assert.equal(moved.stats.filesUnchanged, 1);
  assert.ok(moved.stats.filesSkipped >= 1);
  assert.ok(moved.stats.skipReasons.extension >= 1);
  assert.equal(pkm.search({ query: '移动关键词' }).count, 0);
  assert.equal(moved.stats.chunksTotal, 1);
});

test('严格白名单：拒绝相对/UNC/穿越/链接根目录，拒绝越界符号链接与敏感文件目录', t => {
  const w = workspace(t);
  const outside = path.join(w.base, 'outside');
  fs.mkdirSync(outside);
  write(outside, 'secret.md', '# 外部秘密\n外泄秘密词。');
  write(w.root, 'safe.md', '# 安全\n公开检索词。');
  write(w.root, 'nested/legit.md', '# 嵌套\n嵌套公开词。');
  const blockedMarkers = new Map([
    ['.env', 'SECRET_ENV_MARKER'],
    ['config.json', 'CONFIG_MARKER'],
    ['console-token', 'CONSOLE_MARKER'],
    ['private.key', 'KEY_MARKER'],
    ['cert.pem', 'PEM_MARKER'],
    ['.git/config.md', 'GIT_MARKER'],
    ['node_modules/pkg/readme.md', 'NODE_MODULES_MARKER'],
    ['state/token.md', 'STATE_MARKER'],
    ['.hidden/note.md', 'HIDDEN_DIR_MARKER'],
    ['password.md', 'PASSWORD_MARKER'],
  ]);
  for (const [rel, marker] of blockedMarkers) write(w.root, rel, `# 敏感\n${marker}`);
  write(w.root, 'image.png', 'PNG_MARKER');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, path.join(w.root, 'escape'), linkType);
  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(w.root, 'link.md'), 'file');
    fileLink = true;
  } catch { /* Windows 非管理员可能禁止文件符号链接；目录 junction 已覆盖逃逸场景 */ }
  const rootLink = path.join(w.base, 'root-link');
  fs.symlinkSync(w.root, rootLink, linkType);

  const pkm = w.open({
    enabled: true,
    allowlist: [
      { id: 'notes', path: w.root, label: '安全\u202e笔记\u0007' },
      { id: 'rel', path: 'relative/notes', label: '相对' },
      { id: 'unc', path: '\\\\server\\share\\notes', label: 'UNC' },
      { id: 'trav', path: w.root + path.sep + '..' + path.sep + 'outside', label: '穿越' },
      { id: 'link', path: rootLink, label: '根链接' },
      { id: 'dup', path: w.root, label: '重复' },
    ],
  });
  const synced = pkm.sync();
  assert.equal(synced.ok, true);
  assert.equal(synced.stats.roots, 1);
  assert.equal(synced.stats.rejectedRoots, 5);
  assert.equal(synced.stats.filesAdded, 2);
  assert.ok(synced.stats.filesSkipped >= 7);
  assert.ok(synced.stats.skipReasons.blocked >= 6);
  assert.ok(synced.stats.skipReasons.extension >= 1);
  assert.ok(synced.stats.blockedDirs >= 4);
  assert.ok(synced.stats.symlinksSkipped >= 1);
  assert.ok(synced.stats.skipReasons.symlink >= 1);
  if (fileLink) assert.ok(synced.stats.symlinksSkipped >= 2);

  for (const marker of ['外泄秘密词', ...blockedMarkers.values(), 'PNG_MARKER']) {
    assert.equal(pkm.search({ query: marker }).count, 0, marker);
  }
  const safe = pkm.search({ query: '公开检索词' });
  assert.equal(safe.ok, true);
  assert.equal(safe.count, 1);
  assertItem(safe.items[0]);
  assert.equal(safe.items[0].relPath, 'safe.md');
  assert.equal(safe.items[0].label, '安全 笔记');
  assert.ok(!UNSAFE.test(safe.items[0].label));
  assert.ok(!JSON.stringify(safe).includes(w.root));
  assert.ok(!JSON.stringify(safe).includes(outside));
  assert.equal(pkm.search({ query: '嵌套公开词' }).count, 1);

  const bad = w.open({ enabled: true, allowlist: [{ id: 'rel', path: 'relative/notes' }] }, {
    indexDbPath: path.join(w.base, 'bad.sqlite'),
  });
  const rejected = bad.sync();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, PKM_CODES.unconfigured);
  assert.equal(rejected.rejectedRoots, 1);
  assert.equal(bad.search({ query: '公开' }).code, PKM_CODES.unconfigured);
});

test('单文件大小、最大文件数与最大 chunk 数严格生效并计数', t => {
  const w = workspace(t);
  write(w.root, 'big.md', '# 超大\n超限标记 ' + 'x'.repeat(262144));
  write(w.root, 'a.md', '# 甲\n甲关键词。');
  write(w.root, 'b.md', '# 乙\n乙关键词。');
  write(w.root, 'c.md', '# 丙\n丙关键词。');
  const oversized = w.open({
    enabled: true,
    allowlist: [{ id: 'notes', path: w.root, label: '笔记' }],
    maxFileBytes: 10 * 1024 * 1024,
  });
  const sizeSync = oversized.sync();
  assert.equal(sizeSync.ok, true);
  assert.ok(sizeSync.stats.skipReasons.oversized >= 1);
  assert.equal(sizeSync.stats.filesAdded, 3);
  assert.equal(oversized.search({ query: '超限标记' }).count, 0);
  assert.equal(oversized.search({ query: '甲关键词' }).count, 1);

  const w2 = workspace(t);
  write(w2.root, 'a.md', '# 甲\n甲关键词。');
  write(w2.root, 'b.md', '# 乙\n乙关键词。');
  write(w2.root, 'c.md', '# 丙\n丙关键词。');
  const limitedFiles = w2.open({
    enabled: true,
    allowlist: [{ id: 'notes', path: w2.root, label: '笔记' }],
    maxFiles: 2,
  });
  const filesFirst = limitedFiles.sync();
  assert.equal(filesFirst.ok, true);
  assert.equal(filesFirst.stats.filesAdded, 2);
  assert.equal(filesFirst.stats.filesSkipped, 1);
  assert.equal(filesFirst.stats.skipReasons.maxFiles, 1);
  assert.equal(filesFirst.stats.chunksTotal, 2);
  assert.equal(limitedFiles.search({ query: '甲关键词' }).count, 1);
  assert.equal(limitedFiles.search({ query: '乙关键词' }).count, 1);
  assert.equal(limitedFiles.search({ query: '丙关键词' }).count, 0);
  const filesSecond = limitedFiles.sync();
  assert.equal(filesSecond.stats.filesAdded, 0);
  assert.equal(filesSecond.stats.filesUnchanged, 2);
  assert.equal(filesSecond.stats.filesSkipped, 1);
  assert.equal(filesSecond.stats.skipReasons.maxFiles, 1);

  const w3 = workspace(t);
  write(w3.root, 'a.md', '# 甲一\n甲关键词。\n# 甲二\n甲二关键词。');
  write(w3.root, 'b.md', '# 乙\n乙关键词。');
  const limitedChunks = w3.open({
    enabled: true,
    allowlist: [{ id: 'notes', path: w3.root, label: '笔记' }],
    maxChunks: 2,
  });
  const chunksFirst = limitedChunks.sync();
  assert.equal(chunksFirst.ok, true);
  assert.equal(chunksFirst.stats.chunksTotal, 2);
  assert.equal(chunksFirst.stats.filesAdded, 1);
  assert.equal(chunksFirst.stats.filesSkipped, 1);
  assert.equal(chunksFirst.stats.skipReasons.maxChunks, 1);
  assert.equal(limitedChunks.search({ query: '甲关键词' }).count, 1);
  assert.equal(limitedChunks.search({ query: '甲二关键词' }).count, 1);
  assert.equal(limitedChunks.search({ query: '乙关键词' }).count, 0);
  const chunksSecond = limitedChunks.sync();
  assert.equal(chunksSecond.stats.chunksTotal, 2);
  assert.equal(chunksSecond.stats.filesUnchanged, 1);
  assert.equal(chunksSecond.stats.filesSkipped, 1);
});

test('返回字段严格脱敏：清洗控制与双向字符、截断摘要、不泄漏物理路径或全文', t => {
  const w = workspace(t);
  const tailMarker = '尾部绝不应出现在摘要中的标记';
  const body = `\uFEFF# 安全\u202e标题\u2066\u0007\n\u001b[31m前导\u200b内容 ALPHA关键词在这里 \u202e\u0000 ${'长正文内容'.repeat(160)} ${tailMarker}`;
  write(w.root, 'sanitize.md', body);
  const pkm = w.open({
    enabled: true,
    allowlist: [{ id: 'notes', path: w.root, label: '笔记\u202e\u0007' }],
  });
  assert.equal(pkm.sync().ok, true);
  const result = pkm.search({ query: 'ALPHA\u202e关键词', limit: 5 });
  assert.equal(result.ok, true);
  assert.ok(result.count >= 1);
  const item = result.items.find(entry => entry.relPath === 'sanitize.md');
  assert.ok(item);
  assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
  assert.ok(!UNSAFE.test(JSON.stringify(item)));
  assert.equal(item.label, '笔记');
  assert.match(item.heading, /^安全/);
  assert.match(item.snippet, /ALPHA关键词/);
  assert.ok(Array.from(item.snippet).length <= 180);
  assert.ok(item.snippet.includes('…'));
  assert.ok(Array.from(item.snippet).length < Array.from(body).length);
  assert.ok(!item.snippet.includes(tailMarker));
  assert.ok(!JSON.stringify(result).includes(tailMarker));
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(w.root));
  assert.ok(!serialized.includes(w.root.replaceAll('\\', '/')));
  assert.ok(!serialized.includes(w.indexDbPath));
  assert.ok(!serialized.includes('"content"'));
  assert.ok(!serialized.includes('"path"'));
});

test('索引未建好降级、持久化重开、rootId 过滤与移除白名单后的隔离', t => {
  const w = workspace(t);
  const work = path.join(w.base, 'work');
  fs.mkdirSync(work);
  write(w.root, 'a.md', '# 笔记\n学习经验共享词 notesonly。');
  write(work, 'b.md', '# 工作\n项目经验共享词 workonly。');
  const allow = [{ id: 'notes', path: w.root, label: '笔记' }, work];
  const pkm = w.open({ enabled: true, allowlist: allow });
  const notReady = pkm.search({ query: '共享词' });
  assert.equal(notReady.ok, false);
  assert.equal(notReady.code, PKM_CODES.indexNotReady);
  assert.equal(fs.existsSync(w.indexDbPath), false);
  assert.equal(fs.existsSync(path.dirname(w.indexDbPath)), false);
  const synced = pkm.sync();
  assert.equal(synced.ok, true);
  assert.equal(synced.stats.roots, 2);
  assert.equal(synced.stats.filesAdded, 2);
  const all = pkm.search({ query: '共享词' });
  assert.deepEqual(Object.keys(all).sort(), ['count', 'items', 'ok']);
  assert.equal(all.count, 2);
  for (const item of all.items) assertItem(item, item.rootId);
  const noteItem = all.items.find(entry => entry.relPath === 'a.md');
  const workItem = all.items.find(entry => entry.relPath === 'b.md');
  assert.equal(noteItem.rootId, 'notes');
  assert.equal(noteItem.label, '笔记');
  assert.match(workItem.rootId, /^r_[a-f0-9]{8}$/);
  assert.equal(workItem.label, 'work');
  assert.equal(pkm.search({ query: '共享词', rootId: 'notes' }).count, 1);
  assert.equal(pkm.search({ query: '共享词', rootId: workItem.rootId }).count, 1);
  assert.equal(pkm.search({ query: '共享词', rootId: 'missing' }).count, 0);
  assert.equal(pkm.search({ query: '共享词', limit: 1 }).count, 1);
  pkm.close();

  const reopened = w.open({ enabled: true, allowlist: allow });
  const persisted = reopened.search({ query: '共享词' });
  assert.equal(persisted.ok, true);
  assert.equal(persisted.count, 2);
  assert.equal(reopened.search({ query: 'notesonly' }).count, 1);
  const resynced = reopened.sync();
  assert.equal(resynced.ok, true);
  assert.equal(resynced.stats.filesUnchanged, 2);
  assert.equal(resynced.stats.filesAdded, 0);
  reopened.close();

  const narrowed = w.open({ enabled: true, allowlist: [{ id: 'notes', path: w.root, label: '笔记' }] });
  const filtered = narrowed.search({ query: '共享词' });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.count, 1);
  assert.equal(filtered.items[0].relPath, 'a.md');
  const cleaned = narrowed.sync();
  assert.equal(cleaned.ok, true);
  assert.ok(cleaned.stats.filesRemoved >= 1);
  assert.equal(cleaned.stats.filesUnchanged, 1);
  assert.equal(narrowed.search({ query: 'workonly' }).count, 0);
  assert.equal(narrowed.search({ query: 'notesonly' }).count, 1);
});

test('传入专用 db 时自管 pkm_* 表且不破坏既有表，坏索引路径优雅降级', t => {
  const w = workspace(t);
  write(w.root, 'db.md', '# 本地库\n专用数据库关键词。');
  const dedicated = new DatabaseSync(':memory:');
  dedicated.exec('CREATE TABLE keep_me(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  dedicated.prepare('INSERT INTO keep_me(value) VALUES(?)').run('keep');
  const pkm = createPkmIndex({
    enabled: true,
    allowlist: [{ id: 'notes', path: w.root, label: '笔记' }],
  }, { db: dedicated });
  const before = pkm.search({ query: '专用数据库关键词' });
  assert.equal(before.ok, false);
  assert.equal(before.code, PKM_CODES.indexNotReady);
  const synced = pkm.sync();
  assert.equal(synced.ok, true);
  assert.equal(synced.stats.filesAdded, 1);
  const found = pkm.search({ query: '专用数据库关键词' });
  assert.equal(found.ok, true);
  assert.equal(found.count, 1);
  assertItem(found.items[0]);
  assert.deepEqual(dedicated.prepare('SELECT value FROM keep_me').all().map(row => row.value), ['keep']);
  assert.equal(dedicated.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'keep_me'").get().n, 1);
  pkm.close();
  assert.equal(dedicated.prepare('SELECT 1 AS x').get().x, 1);
  dedicated.close();

  const bad = w.open({
    enabled: true,
    allowlist: [{ id: 'notes', path: w.root, label: '笔记' }],
  }, { indexDbPath: w.base });
  const failed = bad.sync();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, PKM_CODES.storeUnavailable);
});
