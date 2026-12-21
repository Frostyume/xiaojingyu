import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import http from 'node:http';
import { bridgeHarness } from './bridge-harness.mjs';
import * as docIngest from '../runtime/kernel/doc-ingest.js';
import * as imageIngest from '../runtime/kernel/image-ingest.js';
import { DOC_INGEST_LIMITS, DOC_INGEST_CODES, extractDocument } from '../runtime/kernel/doc-ingest.js';
import { IMAGE_INGEST_LIMITS, sanitizeImageBuffer } from '../runtime/kernel/image-ingest.js';

const ingestGlobals = { ...docIngest, ...imageIngest };

// ── 合成素材构造器（全部内存，无外部依赖） ─────────────────────────────────
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

function buildPng({ width = 2, height = 3, chunks = [] } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.alloc(Math.max(1, width * height * 3 + height), 0));
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr)];
  for (const [type, data] of chunks) parts.push(pngChunk(type, data));
  parts.push(pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function pngChunksOf(buffer) {
  const chunks = [];
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    chunks.push({ type, length, data: buffer.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return chunks;
}

function jpegSegment(marker, payload) {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function buildJpeg({ width = 4, height = 5, extra = [] } = {}) {
  const app0 = jpegSegment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
  const sof = Buffer.alloc(9);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 1;
  sof[6] = 1;
  sof[7] = 0x11;
  const sos = Buffer.from([1, 1, 0, 0, 63, 0]);
  const scan = Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), app0, ...extra,
    jpegSegment(0xc0, sof), jpegSegment(0xda, sos), scan, Buffer.from([0xff, 0xd9]),
  ]);
}

function riffChunk(fourcc, payload) {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, 4, 'latin1');
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload, payload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)]);
}

function buildWebp(chunks) {
  const body = Buffer.concat(chunks.map(([fourcc, payload]) => riffChunk(fourcc, payload)));
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 4, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write('WEBP', 8, 4, 'latin1');
  return Buffer.concat([head, body]);
}

function vp8lPayload(width, height) {
  const b = Buffer.alloc(5);
  b[0] = 0x2f;
  b.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1);
  return b;
}

function vp8xPayload(flags, width, height) {
  const b = Buffer.alloc(10);
  b[0] = flags;
  const w = width - 1;
  const h = height - 1;
  b[4] = w & 0xff; b[5] = (w >> 8) & 0xff; b[6] = (w >> 16) & 0xff;
  b[7] = h & 0xff; b[8] = (h >> 8) & 0xff; b[9] = (h >> 16) & 0xff;
  return b;
}

function buildZip(files, { declaredSize = null } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const raw = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8');
    const store = file.store === true;
    const data = store ? raw : zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw) >>> 0;
    const method = store ? 0 : 8;
    const nameBuf = Buffer.from(file.name, 'utf8');
    const usize = declaredSize !== null && file.name === 'word/document.xml' ? declaredSize : raw.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(usize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(usize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function buildDocx(paragraphs, options) {
  const body = paragraphs.map(p => '<w:p><w:r><w:t xml:space="preserve">' + p + '</w:t></w:r></w:p>').join('');
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body + '</w:body></w:document>';
  return buildZip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'word/document.xml', data: xml },
  ], options);
}

function buildPdf({ streams = [], encrypt = false, header = '%PDF-1.4' } = {}) {
  const parts = [Buffer.from(header + '\n', 'latin1')];
  streams.forEach((stream, index) => {
    const content = Buffer.isBuffer(stream.content) ? stream.content : Buffer.from(stream.content, 'latin1');
    const data = stream.flate ? zlib.deflateSync(content) : content;
    const dict = '<< /Length ' + data.length + (stream.flate ? ' /Filter /FlateDecode' : '') + ' >>';
    parts.push(Buffer.from((index + 1) + ' 0 obj\n' + dict + '\nstream\n', 'latin1'));
    parts.push(data);
    parts.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  });
  if (encrypt) parts.push(Buffer.from('trailer\n<< /Encrypt 9 0 R >>\n', 'latin1'));
  parts.push(Buffer.from('%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

const b64 = buffer => buffer.toString('base64');

// ── 常量契约 ───────────────────────────────────────────────────────────────
test('doc/image ingest constants expose the frozen contract values', () => {
  assert.equal(Object.isFrozen(DOC_INGEST_LIMITS), true);
  assert.deepEqual({ ...DOC_INGEST_LIMITS }, {
    maxBytes: 2 * 1024 * 1024, maxChars: 120000, maxSections: 24, maxSectionChars: 1600, maxSummaryChars: 3600,
  });
  assert.equal(Object.isFrozen(DOC_INGEST_CODES), true);
  assert.deepEqual({ ...DOC_INGEST_CODES }, {
    unsupported: 'doc-unsupported', tooLarge: 'doc-too-large', empty: 'doc-empty',
    corrupt: 'doc-corrupt', sensitive: 'doc-sensitive-blocked',
  });
  assert.equal(Object.isFrozen(IMAGE_INGEST_LIMITS), true);
  assert.equal(IMAGE_INGEST_LIMITS.maxBytes, 2 * 1024 * 1024);
  assert.equal(IMAGE_INGEST_LIMITS.maxDimension, 4096);
  assert.deepEqual([...IMAGE_INGEST_LIMITS.allowedMimes], ['image/png', 'image/jpeg', 'image/webp']);
  assert.equal(Object.isFrozen(IMAGE_INGEST_LIMITS.allowedMimes), true);
});

// ── Markdown / TXT ─────────────────────────────────────────────────────────
test('extractDocument: markdown splits by headings into bounded sections with a budgeted summary', () => {
  const md = '# 年度计划\n\n第一段内容。\n\n## 季度目标\n\n- 目标一\n- 目标二\n\n# 风险\n\n预算与人力。\n';
  const result = extractDocument({ name: 'C:\\Users\\secret\\plan.md', mime: 'text/markdown', text: md });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'ok');
  assert.equal(result.kind, 'markdown');
  assert.equal(result.safeName, 'plan.md');
  assert.equal(result.truncated, false);
  assert.equal(result.sections.length, 3);
  assert.deepEqual(result.sections.map(s => s.heading), ['年度计划', '季度目标', '风险']);
  assert.deepEqual(result.sections.map(s => s.index), [0, 1, 2]);
  assert.match(result.sections[0].excerpt, /第一段内容/);
  assert.match(result.sections[1].excerpt, /目标一/);
  assert.ok(result.sections.every(s => s.chars > 0 && s.chars <= DOC_INGEST_LIMITS.maxSectionChars));
  assert.ok(Array.from(result.summaryText).length <= DOC_INGEST_LIMITS.maxSummaryChars);
  assert.match(result.summaryText, /【年度计划】/);
  assert.match(result.summaryText, /【季度目标】/);
  assert.equal(JSON.stringify(result).includes('Users'), false, '不得回显物理路径');
  const fromBase64 = extractDocument({ name: 'plan.md', dataBase64: Buffer.from(md, 'utf8').toString('base64') });
  assert.deepEqual(fromBase64.sections.map(s => s.heading), ['年度计划', '季度目标', '风险']);
});

test('extractDocument: txt without headings uses ~1200-char natural chunks; limits mark truncated', () => {
  const text = '甲'.repeat(3000);
  const result = extractDocument({ name: 'notes.txt', mime: 'text/plain', text });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'text');
  assert.equal(result.totalChars, 3000);
  assert.equal(result.truncated, false);
  assert.equal(result.sections.length, 3);
  assert.deepEqual(result.sections.map(s => s.chars), [1200, 1200, 600]);
  assert.deepEqual(result.sections.map(s => s.heading), ['片段 1', '片段 2', '片段 3']);
  assert.equal(Array.from(result.sections[0].excerpt).length, 1200, '1200 字段落不需要截断摘录');
  assert.equal(result.sections[0].excerpt.endsWith('…'), false);

  // 单段超过 1600 字：excerpt 按码点截断到 1600 并带省略号，chars 仍记录完整段长。
  const longBody = extractDocument({ name: 'long-section.md', text: '# 长章节\n\n' + '乙'.repeat(2000) });
  assert.equal(longBody.sections.length, 1);
  assert.equal(longBody.sections[0].chars, 2000);
  assert.equal(Array.from(longBody.sections[0].excerpt).length, DOC_INGEST_LIMITS.maxSectionChars);
  assert.ok(longBody.sections[0].excerpt.endsWith('…'));

  // 超过 24 节：截断为 24 段并标记 truncated。
  const many = Array.from({ length: 30 }, (_, i) => '# 小节 ' + (i + 1) + '\n正文 ' + (i + 1)).join('\n\n');
  const capped = extractDocument({ name: 'many.md', text: many });
  assert.equal(capped.sections.length, DOC_INGEST_LIMITS.maxSections);
  assert.equal(capped.truncated, true);

  // 超过 120000 字：按 maxChars 截断并标记 truncated。
  const long = extractDocument({ name: 'long.txt', text: '文'.repeat(130000) });
  assert.equal(long.ok, true);
  assert.equal(long.truncated, true);
  assert.equal(long.totalChars, DOC_INGEST_LIMITS.maxChars);

  // 摘要预算 ≤ 3600 字（多节长摘录场景）。
  const wide = Array.from({ length: 10 }, (_, i) => '# 章节 ' + (i + 1) + '\n' + '长'.repeat(1500)).join('\n\n');
  const summary = extractDocument({ name: 'wide.md', text: wide });
  assert.equal(summary.sections.length, 10);
  assert.ok(Array.from(summary.summaryText).length <= DOC_INGEST_LIMITS.maxSummaryChars);
  assert.ok(Array.from(summary.summaryText).length > 3000);
});

test('extractDocument: rejects unsupported, empty, oversized docs and strips BOM/control characters', () => {
  for (const name of ['photo.png', 'archive.zip', 'script.js', '']) {
    const result = extractDocument({ name, text: 'hello' });
    assert.deepEqual([result.ok, result.code], [false, 'doc-unsupported'], name);
  }
  const unknown = extractDocument({ name: 'data', mime: 'application/octet-stream', text: 'x' });
  assert.equal(unknown.code, 'doc-unsupported');
  assert.equal(extractDocument({ name: 'a.md' }).code, 'doc-empty');
  assert.equal(extractDocument({ name: 'a.md', text: '   \n\t  ' }).code, 'doc-empty');
  assert.equal(extractDocument({ name: 'a.txt', dataBase64: '' }).code, 'doc-empty');
  const tooLargeText = extractDocument({ name: 'a.txt', text: 'a'.repeat(2 * 1024 * 1024 + 1) });
  assert.deepEqual([tooLargeText.ok, tooLargeText.code], [false, 'doc-too-large']);
  const tooLargeB64 = extractDocument({
    name: 'a.md', dataBase64: Buffer.alloc(2 * 1024 * 1024 + 10, 65).toString('base64'),
  });
  assert.deepEqual([tooLargeB64.ok, tooLargeB64.code], [false, 'doc-too-large']);
  const clean = extractDocument({ name: 'a.txt', text: '\uFEFF第一行\u0000含控制符\u202E隐藏\r\n第二行\u2028分隔' });
  assert.equal(clean.ok, true);
  assert.equal(/[\u0000\u202e\u2028\r]/.test(clean.summaryText), false);
  assert.match(clean.summaryText, /第一行含控制符隐藏/);
});

test('extractDocument: blocks private keys, high-risk tokens, consoleToken and credential assignments', () => {
  const pemRsaBegin = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
  const pemRsaEnd = '-----END ' + 'RSA PRIVATE KEY-----';
  const pemPrivBegin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const blocked = [
    ['key.md', `# 备份\n${pemRsaBegin}\nMIIEow\n${pemRsaEnd}`],
    ['token.txt', '请把 sk-1234567890abcdef 填进环境变量'],
    ['gh.md', 'token: ghp_abcdefghijklmnopqrstuvwxyz'],
    ['gl.txt', 'glpat-abcdefghij123456'],
    ['slack.txt', 'xoxb-1234567890-abcdefghij'],
    ['console.md', 'consoleToken = "fixture-console-token"'],
    ['assign.txt', 'password' + '=' + 'hunter2hunter2'],
    ['zh.md', '数据库密码：Passw0rd!x'],
  ];
  for (const [name, text] of blocked) {
    const result = extractDocument({ name, text });
    assert.deepEqual([result.ok, result.code], [false, 'doc-sensitive-blocked'], name);
    assert.equal(result.message, '检测到疑似密钥或私钥内容，已拦截，未提取或上传');
    assert.equal(JSON.stringify(result).includes('hunter2'), false);
    assert.equal(JSON.stringify(result).includes('sk-1234567890abcdef'), false);
  }
  // 隐藏字符拆开的 token 也必须在清洗后被拦截。
  const split = extractDocument({ name: 'hidden.txt', text: '前言 sk-\u200b1234567890abcdef 结语' });
  assert.equal(split.code, 'doc-sensitive-blocked');
  // DOCX 正文里同样拦截。
  const docx = buildDocx(['会议纪要', pemPrivBegin + 'MIIE']);
  const result = extractDocument({ name: 'leak.docx', dataBase64: b64(docx) });
  assert.deepEqual([result.ok, result.code], [false, 'doc-sensitive-blocked']);
});

// ── DOCX ───────────────────────────────────────────────────────────────────
test('extractDocument: DOCX (stored and deflated zip members) extracts paragraphs and decodes XML entities', () => {
  const docx = buildDocx([
    '季度总结 &amp; 计划',
    '第一段：纯本地解析 &lt;DOCX&gt; &quot;无需上传&quot;',
    '第三段：&#x4E2D;&#25991; 正常',
  ]);
  const result = extractDocument({ name: 'C:\\Users\\me\\report.docx', dataBase64: b64(docx) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'ok');
  assert.equal(result.kind, 'docx');
  assert.equal(result.safeName, 'report.docx');
  assert.equal(result.sections.length, 1);
  assert.match(result.summaryText, /季度总结 & 计划/);
  assert.match(result.summaryText, /第一段：纯本地解析 <DOCX> "无需上传"/);
  assert.match(result.summaryText, /第三段：中文 正常/);
  assert.equal(JSON.stringify(result).includes('Users'), false);

  // store 模式（method=0）也应能解析。
  const stored = buildZip([
    { name: 'word/document.xml', data: '<w:document><w:body><w:p><w:r><w:t>存储模式</w:t></w:r></w:p></w:body></w:document>', store: true },
  ]);
  const storedResult = extractDocument({ name: 'stored.docx', dataBase64: b64(stored) });
  assert.equal(storedResult.ok, true);
  assert.match(storedResult.summaryText, /存储模式/);
});

test('extractDocument: DOCX rejects bad magic, corrupt zip, missing document.xml and decompression bombs', () => {
  const notZip = extractDocument({ name: 'bad.docx', dataBase64: b64(Buffer.from('not a zip file at all')) });
  assert.deepEqual([notZip.ok, notZip.code], [false, 'doc-corrupt']);

  const corrupted = Buffer.from(buildDocx(['hello']));
  corrupted.fill(0x00, 40, 70);
  const corruptResult = extractDocument({ name: 'corrupt.docx', dataBase64: b64(corrupted) });
  assert.deepEqual([corruptResult.ok, corruptResult.code], [false, 'doc-corrupt']);

  const noDoc = buildZip([{ name: 'word/other.xml', data: '<xml/>' }]);
  const missing = extractDocument({ name: 'missing.docx', dataBase64: b64(noDoc) });
  assert.deepEqual([missing.ok, missing.code], [false, 'doc-corrupt']);

  // 声明未压缩体积 > 4MB：直接 doc-too-large。
  const bomb = buildDocx(['小内容'], { declaredSize: 5 * 1024 * 1024 });
  const bombResult = extractDocument({ name: 'bomb.docx', dataBase64: b64(bomb) });
  assert.deepEqual([bombResult.ok, bombResult.code], [false, 'doc-too-large']);

  // 谎报体积的压缩炸弹：真实解压 > 4MB，由 inflate 上限拦截为 doc-too-large。
  const bigXml = '<w:document><w:body><w:p><w:r><w:t>' + 'A'.repeat(5 * 1024 * 1024) + '</w:t></w:r></w:p></w:body></w:document>';
  const lying = buildZip([{ name: 'word/document.xml', data: bigXml }], { declaredSize: 64 });
  const lyingResult = extractDocument({ name: 'liar.docx', dataBase64: b64(lying) });
  assert.deepEqual([lyingResult.ok, lyingResult.code], [false, 'doc-too-large']);
});

// ── PDF ────────────────────────────────────────────────────────────────────
test('extractDocument: PDF extracts Tj/TJ from plain and FlateDecode streams with paren and octal escapes', () => {
  const plain = 'BT /F1 12 Tf 72 720 Td (Quarterly Report \\(Q4\\)) Tj ET\n' +
    'BT 72 700 Td [(Line one) -250 (Line two)] TJ ET\n' +
    'BT 72 680 Td (outer (inner) end) Tj ET\n' +
    'BT 72 660 Td (A\\101B\\053C) Tj ET';
  const flate = 'BT /F1 12 Tf (Compressed stream text) Tj ET';
  const pdf = buildPdf({ streams: [{ content: plain }, { content: flate, flate: true }] });
  const result = extractDocument({ name: 'C:\\tmp\\paper.pdf', dataBase64: b64(pdf) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'ok');
  assert.equal(result.kind, 'pdf');
  assert.equal(result.safeName, 'paper.pdf');
  assert.match(result.summaryText, /Quarterly Report \(Q4\)/);
  assert.match(result.summaryText, /Line one Line two/);
  assert.match(result.summaryText, /outer \(inner\) end/);
  assert.match(result.summaryText, /AAB\+C/);
  assert.match(result.summaryText, /Compressed stream text/);
  assert.equal(JSON.stringify(result).includes('tmp'), false);

  // 纯扫描件（无可提取文字层）→ doc-empty 且给出截图提示。
  const scanned = buildPdf({ streams: [{ content: '0 0 m 100 100 l S', flate: false }] });
  const empty = extractDocument({ name: 'scan.pdf', dataBase64: b64(scanned) });
  assert.deepEqual([empty.ok, empty.code], [false, 'doc-empty']);
  assert.equal(empty.message, '该 PDF 未包含可提取文字层，可截图使用图片分析');
});

test('extractDocument: PDF rejects bad magic, encrypted PDFs and garbage base64', () => {
  const badMagic = extractDocument({ name: 'x.pdf', dataBase64: b64(Buffer.from('not a pdf')) });
  assert.deepEqual([badMagic.ok, badMagic.code], [false, 'doc-corrupt']);
  const encrypted = buildPdf({ streams: [{ content: '(secret) Tj' }], encrypt: true });
  const enc = extractDocument({ name: 'enc.pdf', dataBase64: b64(encrypted) });
  assert.deepEqual([enc.ok, enc.code], [false, 'doc-corrupt']);
  assert.match(enc.message, /加密 PDF 暂不支持本地解析/);
  const badB64 = extractDocument({ name: 'x.pdf', dataBase64: '!!!not-base64!!!' });
  assert.deepEqual([badB64.ok, badB64.code], [false, 'doc-corrupt']);
});

// ── 图片：PNG ───────────────────────────────────────────────────────────────
test('sanitizeImageBuffer: PNG strips tEXt/zTXt/iTXt/eXIf/tIME chunks and keeps valid critical chunks', () => {
  const png = buildPng({
    width: 7, height: 5,
    chunks: [
      ['gAMA', Buffer.from([0, 0, 0, 1])],
      ['tEXt', Buffer.from('Comment\0SECRET-EXIF-TOKEN-123', 'latin1')],
      ['zTXt', Buffer.from('Location\0\0SECRET-ZTXT', 'latin1')],
      ['iTXt', Buffer.from('Author\0\0\0\0\0SECRET-ITXT', 'latin1')],
      ['eXIf', Buffer.from('Exif\0\0SECRET-GPS-DATA', 'latin1')],
      ['tIME', Buffer.from([0x07, 0xea, 12, 20, 10, 30, 0])],
    ],
  });
  const result = sanitizeImageBuffer(png);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'ok');
  assert.equal(result.mime, 'image/png');
  assert.equal(result.width, 7);
  assert.equal(result.height, 5);
  assert.equal(result.originalBytes, png.length);
  assert.equal(result.metadataStripped, true);
  assert.equal(result.exifStripped, true);
  assert.equal(result.sanitizedBytes, Buffer.from(result.dataBase64, 'base64').length);
  assert.ok(result.sanitizedBytes < result.originalBytes);

  const output = Buffer.from(result.dataBase64, 'base64');
  const text = output.toString('latin1');
  for (const needle of ['SECRET-EXIF-TOKEN', 'SECRET-ZTXT', 'SECRET-ITXT', 'SECRET-GPS-DATA', 'tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']) {
    assert.equal(text.includes(needle), false, `输出不应包含 ${needle}`);
  }
  const types = pngChunksOf(output).map(c => c.type);
  assert.equal(types[0], 'IHDR');
  assert.equal(types.at(-1), 'IEND');
  assert.ok(types.includes('IDAT'));
  assert.ok(types.includes('gAMA'), '非元数据白名单块应保留');
  for (const type of types) {
    assert.ok(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'sRGB', 'cHRM', 'pHYs'].includes(type), type);
  }
  assert.equal(output.readUInt32BE(16), 7);
  assert.equal(output.readUInt32BE(20), 5);

  // 无元数据的 PNG：metadataStripped=false 但 exifStripped 恒为 true。
  const clean = sanitizeImageBuffer({ dataBase64: b64(buildPng({ width: 3, height: 4 })), mime: 'image/jpeg' });
  assert.equal(clean.ok, true);
  assert.equal(clean.mime, 'image/png', '不信任传入 mime');
  assert.equal(clean.metadataStripped, false);
  assert.equal(clean.exifStripped, true);
  assert.equal(clean.width, 3);
  assert.equal(clean.height, 4);
});

test('sanitizeImageBuffer: PNG rejects truncated data, invalid dimensions and oversized buffers', () => {
  const png = buildPng({ width: 4, height: 4 });
  const truncated = png.subarray(0, png.length - 12);
  assert.deepEqual([sanitizeImageBuffer(truncated).ok, sanitizeImageBuffer(truncated).code], [false, 'image-corrupt']);

  const wide = buildPng({ width: 5000, height: 4 });
  const wideResult = sanitizeImageBuffer(wide);
  assert.deepEqual([wideResult.ok, wideResult.code], [false, 'image-dimensions-invalid']);

  const huge = Buffer.alloc(2 * 1024 * 1024 + 10, 0);
  png.copy(huge);
  const hugeResult = sanitizeImageBuffer(huge);
  assert.deepEqual([hugeResult.ok, hugeResult.code], [false, 'image-too-large']);

  const notPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 0)]);
  assert.deepEqual([sanitizeImageBuffer(notPng).ok, sanitizeImageBuffer(notPng).code], [false, 'image-corrupt']);
});

// ── 图片：JPEG ─────────────────────────────────────────────────────────────
test('sanitizeImageBuffer: JPEG strips APP1 EXIF/XMP, APP13 IPTC and COM while keeping scan data', () => {
  const exif = jpegSegment(0xe1, Buffer.from('Exif\0\0SECRET-GPS-JPEG-999', 'latin1'));
  const xmp = jpegSegment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SECRET-XMP</x:xmpmeta>', 'latin1'));
  const iptc = jpegSegment(0xed, Buffer.from('Photoshop 3.0\0SECRET-IPTC', 'latin1'));
  const comment = jpegSegment(0xfe, Buffer.from('SECRET-COMMENT', 'latin1'));
  const jpeg = buildJpeg({ width: 12, height: 9, extra: [exif, xmp, iptc, comment] });
  const result = sanitizeImageBuffer({ dataBase64: b64(jpeg), mime: 'image/webp' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'ok');
  assert.equal(result.mime, 'image/jpeg');
  assert.equal(result.width, 12);
  assert.equal(result.height, 9);
  assert.equal(result.metadataStripped, true);
  assert.equal(result.exifStripped, true);
  assert.ok(result.sanitizedBytes < result.originalBytes);
  const output = Buffer.from(result.dataBase64, 'base64');
  assert.equal(output[0], 0xff);
  assert.equal(output[1], 0xd8);
  assert.equal(output[output.length - 2], 0xff);
  assert.equal(output[output.length - 1], 0xd9);
  const text = output.toString('latin1');
  for (const needle of ['SECRET-GPS-JPEG', 'SECRET-XMP', 'SECRET-IPTC', 'SECRET-COMMENT', 'Exif\0\0', 'Photoshop 3.0']) {
    assert.equal(text.includes(needle), false, `输出不应包含 ${needle}`);
  }
  assert.ok(text.includes('JFIF'), 'APP0 保留');
  // 扫描数据里被字节填充的 FF00 与 RST 标记应原样保留。
  assert.ok(text.includes('\x12\x34\xff\x00\x56\xff\xd0\x78'));

  // 无 APP1/APP13/COM：metadataStripped=false。
  const clean = sanitizeImageBuffer(buildJpeg({ width: 2, height: 2 }));
  assert.equal(clean.ok, true);
  assert.equal(clean.metadataStripped, false);
  assert.equal(clean.exifStripped, true);

  const noEoi = buildJpeg().subarray(0, 30);
  assert.equal(sanitizeImageBuffer(noEoi).code === 'image-corrupt' || sanitizeImageBuffer(noEoi).code === 'image-unsupported', true);
  const badSegment = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x01]), Buffer.from([0xff, 0xd9])]);
  assert.deepEqual([sanitizeImageBuffer(badSegment).ok, sanitizeImageBuffer(badSegment).code], [false, 'image-corrupt']);
});

// ── 图片：WebP ─────────────────────────────────────────────────────────────
test('sanitizeImageBuffer: WebP parses VP8L/VP8X dimensions and strips EXIF/XMP sub-chunks with flag cleanup', () => {
  const plain = buildWebp([['VP8L', vp8lPayload(6, 4)]]);
  const plainResult = sanitizeImageBuffer(plain);
  assert.equal(plainResult.ok, true, JSON.stringify(plainResult));
  assert.equal(plainResult.mime, 'image/webp');
  assert.equal(plainResult.width, 6);
  assert.equal(plainResult.height, 4);
  assert.equal(plainResult.metadataStripped, false);
  assert.equal(plainResult.exifStripped, true);

  const extended = buildWebp([
    ['VP8X', vp8xPayload(0x08 | 0x04, 8, 6)],
    ['VP8L', vp8lPayload(8, 6)],
    ['EXIF', Buffer.from('Exif\0\0SECRET-WEBP-EXIF', 'latin1')],
    ['XMP ', Buffer.from('<x:xmpmeta>SECRET-WEBP-XMP</x:xmpmeta>', 'latin1')],
  ]);
  const result = sanitizeImageBuffer({ dataBase64: b64(extended) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.mime, 'image/webp');
  assert.equal(result.width, 8);
  assert.equal(result.height, 6);
  assert.equal(result.metadataStripped, true);
  const output = Buffer.from(result.dataBase64, 'base64');
  const text = output.toString('latin1');
  assert.equal(text.includes('SECRET-WEBP-EXIF'), false);
  assert.equal(text.includes('SECRET-WEBP-XMP'), false);
  assert.equal(text.includes('EXIF'), false);
  assert.equal(text.includes('XMP '), false);
  assert.equal(text.slice(0, 4), 'RIFF');
  assert.equal(text.slice(8, 12), 'WEBP');
  assert.equal(output.readUInt32LE(4) + 8, output.length, 'RIFF 总长度需重算一致');
  const vp8x = text.indexOf('VP8X');
  assert.ok(vp8x > 0);
  assert.equal(output[vp8x + 8] & (0x08 | 0x04), 0, 'VP8X 的 EXIF/XMP 标志位应清除');

  // 动画 WebP 拒绝。
  const animated = buildWebp([
    ['VP8X', vp8xPayload(0x02, 8, 6)],
    ['VP8L', vp8lPayload(8, 6)],
  ]);
  const animResult = sanitizeImageBuffer(animated);
  assert.deepEqual([animResult.ok, animResult.code], [false, 'image-unsupported']);

  const badRiff = Buffer.from(plain);
  badRiff.writeUInt32LE(plain.length + 100, 4);
  assert.equal(sanitizeImageBuffer(badRiff).code, 'image-corrupt');
});

test('sanitizeImageBuffer: SVG and unknown magic are rejected; empty/invalid input degrades', () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const svgResult = sanitizeImageBuffer(svg);
  assert.deepEqual([svgResult.ok, svgResult.code], [false, 'image-unsupported']);
  assert.equal(svgResult.message, '仅支持静态 PNG / JPEG / WebP 图片');
  assert.equal(sanitizeImageBuffer(Buffer.from('GIF89a......')).code, 'image-unsupported');
  assert.equal(sanitizeImageBuffer(Buffer.from('<html></html>')).code, 'image-unsupported');
  assert.equal(sanitizeImageBuffer({ dataBase64: '', mime: 'image/png' }).code, 'image-corrupt');
  assert.equal(sanitizeImageBuffer({ dataBase64: '!!!' }).code, 'image-corrupt');
  assert.equal(sanitizeImageBuffer(null).code, 'image-corrupt');
  assert.equal(sanitizeImageBuffer(Buffer.alloc(0)).code, 'image-corrupt');
  const gifLikeLarge = Buffer.alloc(2 * 1024 * 1024 + 1, 0x47);
  assert.equal(sanitizeImageBuffer(gifLikeLarge).code, 'image-too-large');
});

// ── 桥接离线路由 ───────────────────────────────────────────────────────────
function request(port, pathname, { method = 'GET', token = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { host: `127.0.0.1:${port}` };
    if (token) headers['x-console-token'] = token;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers.origin = `http://127.0.0.1:${port}`;
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('bridge routes /api/doc/extract and /api/media/sanitize-image work behind console auth with a 3MB body limit', async t => {
  const h = await bridgeHarness({ globals: ingestGlobals });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await h.close();
  });
  server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const token = String(h.cfg.consoleToken);
  const call = (pathname, opts = {}) => request(port, pathname, { token, ...opts });

  // 未带控制台令牌：401。
  assert.equal((await request(port, '/api/doc/extract', { method: 'POST', body: { name: 'a.md', text: 'x' } })).status, 401);
  assert.equal((await request(port, '/api/media/sanitize-image', { method: 'POST', body: { dataBase64: 'AA==' } })).status, 401);

  // Markdown 抽取：200 + 结构完整。
  const doc = await call('/api/doc/extract', { method: 'POST', body: { name: 'C:\\Users\\me\\weekly.md', mime: 'text/markdown', text: '# 周报\n\n本周完成两件事。' } });
  assert.equal(doc.status, 200, doc.text);
  assert.equal(doc.json.ok, true);
  assert.equal(doc.json.kind, 'markdown');
  assert.equal(doc.json.safeName, 'weekly.md');
  assert.equal(doc.json.sections.length, 1);
  assert.match(doc.json.summaryText, /本周完成两件事/);
  assert.equal(doc.text.includes('Users'), false, '不回显物理路径');

  // 敏感文档：400 + doc-sensitive-blocked。
  const blocked = await call('/api/doc/extract', { method: 'POST', body: { name: 'leak.txt', text: 'sk-1234567890abcdef' } });
  assert.equal(blocked.status, 400, blocked.text);
  assert.equal(blocked.json.ok, false);
  assert.equal(blocked.json.code, 'doc-sensitive-blocked');
  assert.equal(blocked.text.includes('sk-1234567890abcdef'), false);

  // 超过 1MB 但在 3MB 内的文档请求体：媒体路径放宽生效。
  const bigText = '甲'.repeat(600000); // UTF-8 3 字节/字 ≈ 1.8MB > 1MB
  const big = await call('/api/doc/extract', { method: 'POST', body: { name: 'big.md', text: bigText } });
  assert.equal(big.status, 200, big.text.slice(0, 200));
  assert.equal(big.json.ok, true);
  assert.equal(big.json.truncated, true);
  assert.equal(big.json.totalChars, DOC_INGEST_LIMITS.maxChars);

  // 图片去 EXIF：200 + metadataStripped + exifStripped。
  const png = buildPng({ width: 6, height: 5, chunks: [['tEXt', Buffer.from('Comment\0BRIDGE-SECRET-EXIF', 'latin1')]] });
  const image = await call('/api/media/sanitize-image', { method: 'POST', body: { dataBase64: b64(png), mime: 'image/png' } });
  assert.equal(image.status, 200, image.text.slice(0, 300));
  assert.equal(image.json.ok, true);
  assert.equal(image.json.mime, 'image/png');
  assert.equal(image.json.width, 6);
  assert.equal(image.json.height, 5);
  assert.equal(image.json.metadataStripped, true);
  assert.equal(image.json.exifStripped, true);
  const out = Buffer.from(image.json.dataBase64, 'base64');
  assert.equal(out.toString('latin1').includes('BRIDGE-SECRET-EXIF'), false);
  assert.equal(out[0], 0x89);
  assert.equal(out[1], 0x50);

  // SVG：400 + image-unsupported。
  const svg = await call('/api/media/sanitize-image', { method: 'POST', body: { dataBase64: b64(Buffer.from('<svg/>')) } });
  assert.equal(svg.status, 400, svg.text);
  assert.equal(svg.json.code, 'image-unsupported');
  assert.equal(svg.text.includes('<svg'), false);

  // 响应不含控制台令牌。
  assert.equal(doc.text.includes(token), false);
});
