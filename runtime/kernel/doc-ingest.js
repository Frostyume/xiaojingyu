// V2.5 纯内存本地文档解析：Markdown / TXT / DOCX / PDF。
// 零外部依赖（仅 node:zlib）、零落盘、零网络；只返回清洗后的短基名与摘录，不回显物理路径。
import zlib from 'node:zlib';

export const DOC_INGEST_LIMITS = Object.freeze({
  maxBytes: 2 * 1024 * 1024,
  maxChars: 120000,
  maxSections: 24,
  maxSectionChars: 1600,
  maxSummaryChars: 3600,
});

export const DOC_INGEST_CODES = Object.freeze({
  unsupported: 'doc-unsupported',
  tooLarge: 'doc-too-large',
  empty: 'doc-empty',
  corrupt: 'doc-corrupt',
  sensitive: 'doc-sensitive-blocked',
});

const DOCX_XML_MAX_BYTES = 4 * 1024 * 1024;
const PRIVATE_KEY_RE = /-----BEGIN [^\r\n-]{0,80}PRIVATE KEY-----/;
const TOKEN_RE = /(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{10,}/i;
const CONSOLE_TOKEN_RE = /\bconsoleToken\b/i;
const ASSIGN_RE = /(?:password|passwd|passphrase|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|secret|authorization|cookie|otp|sessionid|console[-_]?token)["']?\s*[:=]\s*\S+/i;
const CN_SECRET_RE = /(?:密码|口令|私钥|密钥|验证码|授权码)\s*(?:是|为|[:=：])\s*\S/;
const SENSITIVE_REPLY = '检测到疑似密钥或私钥内容，已拦截，未提取或上传';
const PDF_EMPTY_REPLY = '该 PDF 未包含可提取文字层，可截图使用图片分析';

function failure(code, message) {
  return { ok: false, code, message };
}

function detectKind(name, mime) {
  const lower = typeof name === 'string' ? name.normalize('NFKC').toLowerCase() : '';
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot + 1) : '';
  if (ext === 'md' || ext === 'markdown') return { kind: 'markdown', ext };
  if (ext === 'txt') return { kind: 'text', ext };
  if (ext === 'docx') return { kind: 'docx', ext };
  if (ext === 'pdf') return { kind: 'pdf', ext };
  const type = typeof mime === 'string' ? mime.toLowerCase().split(';')[0].trim() : '';
  if (type === 'text/markdown' || type === 'text/x-markdown') return { kind: 'markdown', ext: 'md' };
  if (type === 'text/plain') return { kind: 'text', ext: 'txt' };
  if (type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return { kind: 'docx', ext: 'docx' };
  if (type === 'application/pdf') return { kind: 'pdf', ext: 'pdf' };
  return null;
}

function safeBaseName(name, fallback) {
  const raw = typeof name === 'string' ? name : '';
  let base = raw.split(/[\\/]/).pop() || '';
  base = base.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu, ' ');
  base = base.replace(/[<>:"|?*]/g, '_').replace(/\s+/gu, ' ').trim();
  const chars = Array.from(base);
  if (chars.length > 96) base = chars.slice(0, 96).join('');
  if (!base || /^\.+$/.test(base)) return fallback;
  return base;
}

function cleanDocText(value) {
  let text = String(value ?? '').replace(/^\uFEFF/, '');
  text = text.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n');
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
  text = text.replace(/[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '');
  text = text.replace(/\ufffd/g, '');
  return text;
}

function isSensitive(text) {
  return PRIVATE_KEY_RE.test(text) || TOKEN_RE.test(text) || CONSOLE_TOKEN_RE.test(text) ||
    ASSIGN_RE.test(text) || CN_SECRET_RE.test(text);
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !value.trim()) return { empty: true };
  const clean = value.replace(/\s+/g, '');
  const maxBase64 = Math.ceil(DOC_INGEST_LIMITS.maxBytes / 3) * 4;
  if (clean.length > maxBase64 + 4) return { tooLarge: true };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return { invalid: true };
  const buffer = Buffer.from(clean, 'base64');
  if (buffer.length > DOC_INGEST_LIMITS.maxBytes) return { tooLarge: true };
  return { buffer };
}

// ── Markdown / TXT 分段 ─────────────────────────────────────────────────────
function naturalChunks(text, size = 1200) {
  const chars = Array.from(text);
  const chunks = [];
  let index = 0;
  while (index < chars.length) {
    const end = Math.min(index + size, chars.length);
    let cut = end;
    if (end < chars.length) {
      const floor = index + Math.floor(size * 0.5);
      for (let i = end - 1; i >= floor; i--) {
        if (chars[i] === '\n') { cut = i + 1; break; }
      }
      if (cut === end) {
        for (let i = end - 1; i >= floor; i--) {
          if (chars[i] === ' ' || chars[i] === '\t' || chars[i] === '，' || chars[i] === '。' || chars[i] === '；' || chars[i] === ';') {
            cut = i + 1;
            break;
          }
        }
      }
    }
    const piece = chars.slice(index, cut).join('').trim();
    if (piece) chunks.push(piece);
    index = cut;
  }
  return chunks;
}

function markdownSections(text) {
  const lines = text.split('\n');
  const sections = [];
  let heading = '';
  let buffer = [];
  const flush = () => {
    const body = buffer.join('\n').trim();
    buffer = [];
    if (heading) {
      if (body) sections.push({ heading: heading.slice(0, 96), text: body });
    } else if (body) {
      sections.push({ heading: '引言', text: body });
    }
  };
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match && match[2].trim()) {
      flush();
      heading = match[2].trim();
    } else buffer.push(line);
  }
  flush();
  return sections;
}

function naturalSections(text, kind) {
  const chunks = naturalChunks(text, 1200);
  return chunks.map((chunk, index) => ({
    heading: chunks.length === 1 ? '正文' : (kind === 'pdf' ? '片段 ' : '片段 ') + (index + 1),
    text: chunk,
  }));
}

// ── DOCX：纯 JS 解析 ZIP + word/document.xml ────────────────────────────────
function parseZipEntries(buffer) {
  if (buffer.length < 22) return null;
  const minEocd = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= minEocd; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const total = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (!total || total > 4096 || cdOffset + cdSize > buffer.length) return null;
  const entries = new Map();
  let pos = cdOffset;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > buffer.length) return null;
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    entries.set(name, { method, compressedSize, uncompressedSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntry(buffer, entry) {
  if (!entry || entry.localOffset + 30 > buffer.length || buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) return null;
  if (entry.uncompressedSize > DOCX_XML_MAX_BYTES) return { tooLarge: true };
  const nameLen = buffer.readUInt16LE(entry.localOffset + 26);
  const extraLen = buffer.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > buffer.length) return null;
  const data = buffer.subarray(start, end);
  if (entry.method === 0) {
    if (data.length > DOCX_XML_MAX_BYTES) return { tooLarge: true };
    return { buffer: data };
  }
  if (entry.method !== 8) return null;
  try {
    const out = zlib.inflateRawSync(data, { maxOutputLength: DOCX_XML_MAX_BYTES + 1 });
    if (out.length > DOCX_XML_MAX_BYTES) return { tooLarge: true };
    return { buffer: out };
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength/i.test(String(error?.message))) {
      return { tooLarge: true };
    }
    return null;
  }
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXml(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      try { return String.fromCodePoint(code); } catch { return ''; }
    }
    return XML_ENTITIES[body] ?? whole;
  });
}

function extractDocxText(xml) {
  const paragraphs = [];
  const paraRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g;
  let para;
  while ((para = paraRe.exec(xml))) {
    const inner = para[1] || '';
    const pieces = [];
    const runRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab(?:\s[^>]*)?\/>|<w:br(?:\s[^>]*)?\/>/g;
    let run;
    while ((run = runRe.exec(inner))) {
      if (run[0].startsWith('<w:tab')) pieces.push('\t');
      else if (run[0].startsWith('<w:br')) pieces.push('\n');
      else pieces.push(decodeXml(run[1]));
    }
    const line = pieces.join('').replace(/[ \t]+$/g, '').trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join('\n');
}

// ── PDF：未压缩 / FlateDecode 内容流中的 Tj / TJ 文本算子 ────────────────────
function decodePdfBytes(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buffer.length; i += 2) out += String.fromCharCode((buffer[i] << 8) | buffer[i + 1]);
    return out;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return buffer.toString('latin1'); }
}

function readPdfLiteral(source, start) {
  let depth = 1;
  let i = start + 1;
  const bytes = [];
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1];
      i += 2;
      if (next === undefined) break;
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else if (next === 'b') bytes.push(8);
      else if (next === 'f') bytes.push(12);
      else if (next === '(') bytes.push(40);
      else if (next === ')') bytes.push(41);
      else if (next === '\\') bytes.push(92);
      else if (next === '\r') { if (source[i] === '\n') i += 1; }
      else if (next === '\n') { /* 行延续 */ }
      else if (next >= '0' && next <= '7') {
        let oct = next;
        while (oct.length < 3 && source[i] >= '0' && source[i] <= '7') { oct += source[i]; i += 1; }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else bytes.push(next.charCodeAt(0) & 0xff);
      continue;
    }
    if (ch === '(') { depth += 1; bytes.push(40); i += 1; continue; }
    if (ch === ')') {
      depth -= 1;
      i += 1;
      if (depth === 0) break;
      bytes.push(41);
      continue;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }
  return depth === 0 ? { bytes, next: i } : null;
}

function extractPdfTextFromStream(source) {
  const chunks = [];
  let operands = [];
  let i = 0;
  const n = source.length;
  const emit = text => { if (typeof text === 'string' && text) chunks.push(text); };
  const separate = sep => {
    if (!chunks.length) return;
    const last = chunks[chunks.length - 1];
    if (last === '\n' || last === ' ') return;
    chunks.push(sep);
  };
  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\0') { i += 1; continue; }
    if (ch === '%') { while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1; continue; }
    if (ch === '(') {
      const res = readPdfLiteral(source, i);
      if (!res) break;
      operands.push({ string: decodePdfBytes(res.bytes) });
      i = res.next;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<') { operands = []; i += 2; continue; }
    if (ch === '>' && source[i + 1] === '>') { i += 2; continue; }
    if (ch === '<') {
      const end = source.indexOf('>', i + 1);
      if (end < 0) break;
      const hex = source.slice(i + 1, end).replace(/[^0-9a-fA-F]/g, '');
      if (hex.length % 2 === 0) operands.push({ string: decodePdfBytes(Buffer.from(hex, 'hex')) });
      i = end + 1;
      continue;
    }
    if (ch === '/') {
      i += 1;
      while (i < n && !/[\s/\[\]<>(){}%]/.test(source[i])) i += 1;
      continue;
    }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}') { i += 1; continue; }
    if (/[+\-.\d]/.test(ch)) {
      const number = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(source.slice(i, i + 32));
      if (number) { operands.push({ number: Number(number[0]) }); i += number[0].length; continue; }
      i += 1;
      continue;
    }
    if (/[A-Za-z'"*]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z*]/.test(source[j])) j += 1;
      if (j === i) j = i + 1;
      const op = source.slice(i, j);
      i = j;
      if (op === 'Tj' || op === "'" || op === '"') {
        for (let k = operands.length - 1; k >= 0; k--) {
          if (typeof operands[k].string === 'string') { emit(operands[k].string); break; }
        }
      } else if (op === 'TJ') {
        for (const item of operands) {
          if (typeof item.string === 'string') emit(item.string);
          else if (typeof item.number === 'number' && item.number <= -180) emit(' ');
        }
      } else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'Tm') {
        separate('\n');
      }
      operands = [];
      continue;
    }
    i += 1;
  }
  return chunks.join('');
}

function extractPdf(buffer) {
  const raw = buffer.toString('latin1');
  if (!/^%PDF-/.test(raw.slice(0, 16))) return { corrupt: 'PDF 文件头无效' };
  if (/\/Encrypt\b/.test(raw)) return { corrupt: '加密 PDF 暂不支持本地解析' };
  const pieces = [];
  let index = 0;
  while (index < raw.length) {
    const start = raw.indexOf('stream', index);
    if (start < 0) break;
    if (start > 0 && /[A-Za-z]/.test(raw[start - 1])) { index = start + 6; continue; }
    const windowStart = Math.max(0, start - 2048);
    const header = raw.slice(windowStart, start);
    let dataStart = start + 6;
    if (raw[dataStart] === '\r') dataStart += 1;
    if (raw[dataStart] === '\n') dataStart += 1;
    const end = raw.indexOf('endstream', dataStart);
    if (end < 0) break;
    let dataEnd = end;
    while (dataEnd > dataStart && (raw[dataEnd - 1] === '\n' || raw[dataEnd - 1] === '\r')) dataEnd -= 1;
    let content = null;
    if (/\/FlateDecode\b/.test(header)) {
      try {
        content = zlib.inflateSync(Buffer.from(raw.slice(dataStart, dataEnd), 'latin1'), { maxOutputLength: 8 * 1024 * 1024 }).toString('latin1');
      } catch { content = null; }
    } else {
      content = raw.slice(dataStart, dataEnd);
    }
    if (content) {
      const extracted = extractPdfTextFromStream(content);
      if (extracted.trim()) pieces.push(extracted);
    }
    index = end + 9;
  }
  return { text: pieces.join('\n') };
}

// ── 主入口 ─────────────────────────────────────────────────────────────────
export function extractDocument({ name = '', mime = '', dataBase64 = '', text = '' } = {}) {
  const detected = detectKind(name, mime);
  if (!detected) {
    return failure(DOC_INGEST_CODES.unsupported, '仅支持 Markdown（.md）、纯文本（.txt）、Word（.docx）与 PDF（.pdf）文档');
  }
  const { kind } = detected;
  const safeName = safeBaseName(name, 'document.' + detected.ext);
  let body = '';

  if (kind === 'docx' || kind === 'pdf') {
    const decoded = decodeBase64(dataBase64);
    if (decoded.empty) {
      return failure(DOC_INGEST_CODES.empty, kind === 'pdf' ? PDF_EMPTY_REPLY : '文档内容为空');
    }
    if (decoded.tooLarge) return failure(DOC_INGEST_CODES.tooLarge, '文档超过 2 MiB 上限，已拒绝解析');
    if (decoded.invalid) return failure(DOC_INGEST_CODES.corrupt, '文档内容不是合法的 base64 编码');
    const buffer = decoded.buffer;
    if (!buffer.length) return failure(DOC_INGEST_CODES.empty, kind === 'pdf' ? PDF_EMPTY_REPLY : '文档内容为空');
    if (kind === 'docx') {
      if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
        return failure(DOC_INGEST_CODES.corrupt, 'DOCX 文件头无效（不是有效的 ZIP 容器）');
      }
      const entries = parseZipEntries(buffer);
      if (!entries) return failure(DOC_INGEST_CODES.corrupt, 'DOCX 容器已损坏或不完整，无法解析');
      const entry = entries.get('word/document.xml');
      if (!entry) return failure(DOC_INGEST_CODES.corrupt, 'DOCX 缺少 word/document.xml，无法解析');
      const read = readZipEntry(buffer, entry);
      if (!read) return failure(DOC_INGEST_CODES.corrupt, 'DOCX 正文已损坏，无法解压');
      if (read.tooLarge) return failure(DOC_INGEST_CODES.tooLarge, 'DOCX 解压后超过 4 MiB 上限，已拒绝解析');
      body = cleanDocText(extractDocxText(read.buffer.toString('utf8')));
      if (!body.trim()) return failure(DOC_INGEST_CODES.empty, '未从 DOCX 中提取到可读文字内容');
    } else {
      const parsed = extractPdf(buffer);
      if (parsed.corrupt) {
        return failure(DOC_INGEST_CODES.corrupt, parsed.corrupt === 'PDF 文件头无效'
          ? 'PDF 文件头无效（缺少 %PDF- 魔数）' : parsed.corrupt);
      }
      body = cleanDocText(parsed.text || '');
      if (!body.trim()) return failure(DOC_INGEST_CODES.empty, PDF_EMPTY_REPLY);
    }
  } else {
    let raw = '';
    if (typeof text === 'string' && text.length) raw = text;
    else if (typeof dataBase64 === 'string' && dataBase64.trim()) {
      const decoded = decodeBase64(dataBase64);
      if (decoded.tooLarge) return failure(DOC_INGEST_CODES.tooLarge, '文档超过 2 MiB 上限，已拒绝解析');
      if (decoded.invalid) return failure(DOC_INGEST_CODES.corrupt, '文档内容不是合法的 base64 编码');
      if (decoded.empty || !decoded.buffer.length) return failure(DOC_INGEST_CODES.empty, '文档内容为空');
      raw = decoded.buffer.toString('utf8');
    } else {
      return failure(DOC_INGEST_CODES.empty, '文档内容为空');
    }
    if (Buffer.byteLength(raw, 'utf8') > DOC_INGEST_LIMITS.maxBytes) {
      return failure(DOC_INGEST_CODES.tooLarge, '文档超过 2 MiB 上限，已拒绝解析');
    }
    body = cleanDocText(raw);
    if (!body.trim()) return failure(DOC_INGEST_CODES.empty, '未提取到可读文字内容');
  }

  if (isSensitive(body)) return failure(DOC_INGEST_CODES.sensitive, SENSITIVE_REPLY);

  let work = body;
  let truncated = false;
  const allChars = Array.from(work);
  if (allChars.length > DOC_INGEST_LIMITS.maxChars) {
    work = allChars.slice(0, DOC_INGEST_LIMITS.maxChars).join('');
    truncated = true;
  }
  const rawSections = kind === 'markdown' ? markdownSections(work) : naturalSections(work, kind);
  if (!rawSections.length) return failure(DOC_INGEST_CODES.empty, '未提取到可读文字内容');
  if (rawSections.length > DOC_INGEST_LIMITS.maxSections) truncated = true;
  const sections = [];
  for (const item of rawSections.slice(0, DOC_INGEST_LIMITS.maxSections)) {
    const chars = Array.from(item.text);
    const excerpt = chars.length > DOC_INGEST_LIMITS.maxSectionChars
      ? chars.slice(0, DOC_INGEST_LIMITS.maxSectionChars - 1).join('') + '…'
      : item.text;
    sections.push({ index: sections.length, heading: item.heading, chars: chars.length, excerpt });
  }

  let summaryText = '';
  for (const section of sections) {
    const piece = '【' + section.heading + '】\n' + section.excerpt;
    const joiner = summaryText ? '\n\n' : '';
    const next = summaryText + joiner + piece;
    if (Array.from(next).length <= DOC_INGEST_LIMITS.maxSummaryChars) { summaryText = next; continue; }
    const used = Array.from(summaryText).length + Array.from(joiner).length;
    const room = DOC_INGEST_LIMITS.maxSummaryChars - used;
    if (room > 16) {
      summaryText += joiner + Array.from(piece).slice(0, room - 1).join('') + '…';
    }
    break;
  }

  return {
    ok: true,
    code: 'ok',
    kind,
    safeName,
    totalChars: Array.from(work).length,
    truncated,
    sections,
    summaryText,
  };
}
