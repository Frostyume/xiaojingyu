// V2.5 纯内存图片预处理：魔数核验 + 尺寸读数 + 剥离 EXIF/IPTC/XMP/tEXt/eXIf 元数据。
// 不信任扩展名或传入 mime；只接受静态 PNG / JPEG / WebP，零外部依赖、零落盘、零网络。
export const IMAGE_INGEST_LIMITS = Object.freeze({
  maxBytes: 2 * 1024 * 1024,
  maxDimension: 4096,
  allowedMimes: Object.freeze(['image/png', 'image/jpeg', 'image/webp']),
});

const fail = (code, message) => ({ ok: false, code, message });
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'sRGB', 'cHRM', 'pHYs']);

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return { buffer: input };
  if (input instanceof Uint8Array) return { buffer: Buffer.from(input.buffer, input.byteOffset, input.byteLength) };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { invalid: true };
  const raw = input.dataBase64;
  if (typeof raw !== 'string' || !raw.trim()) return { invalid: true };
  const clean = raw.replace(/\s+/g, '');
  const maxBase64 = Math.ceil(IMAGE_INGEST_LIMITS.maxBytes / 3) * 4 + 8;
  if (clean.length > maxBase64) return { tooLarge: true };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return { invalid: true };
  const buffer = Buffer.from(clean, 'base64');
  if (buffer.length > IMAGE_INGEST_LIMITS.maxBytes) return { tooLarge: true };
  return { buffer };
}

function sanitizePng(buffer) {
  const parts = [buffer.subarray(0, 8)];
  let offset = 8, width = 0, height = 0, stripped = false, seenIhdr = false, seenIend = false, chunks = 0;
  while (offset < buffer.length) {
    if (++chunks > 20000) return fail('image-corrupt', 'PNG 块数量异常');
    if (offset + 12 > buffer.length) return fail('image-corrupt', 'PNG 数据已截断');
    const length = buffer.readUInt32BE(offset);
    if (offset + 12 + length > buffer.length) return fail('image-corrupt', 'PNG 数据已截断');
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('image-corrupt', 'PNG 块类型无效');
    if (!seenIhdr) {
      if (type !== 'IHDR' || length !== 13) return fail('image-corrupt', 'PNG 缺少有效的 IHDR');
      width = buffer.readUInt32BE(offset + 8);
      height = buffer.readUInt32BE(offset + 12);
      if (!width || !height) return fail('image-dimensions-invalid', '图片尺寸无效');
      if (width > IMAGE_INGEST_LIMITS.maxDimension || height > IMAGE_INGEST_LIMITS.maxDimension) {
        return fail('image-dimensions-invalid', '图片尺寸超过 4096 上限');
      }
      seenIhdr = true;
    } else if (type === 'IHDR') {
      return fail('image-corrupt', 'PNG 出现重复的 IHDR');
    }
    if (seenIend) return fail('image-corrupt', 'PNG 在 IEND 之后仍有数据');
    if (PNG_KEEP.has(type)) parts.push(buffer.subarray(offset, offset + 12 + length));
    else stripped = true;
    offset += 12 + length;
    if (type === 'IEND') {
      if (length !== 0) return fail('image-corrupt', 'PNG 的 IEND 块无效');
      seenIend = true;
    }
  }
  if (!seenIhdr || !seenIend || offset !== buffer.length) return fail('image-corrupt', 'PNG 数据不完整');
  return { ok: true, mime: 'image/png', width, height, metadataStripped: stripped, buffer: Buffer.concat(parts) };
}

function sanitizeJpeg(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return fail('image-corrupt', 'JPEG 文件头无效');
  if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) {
    return fail('image-corrupt', 'JPEG 缺少结束标记或已截断');
  }
  const parts = [buffer.subarray(0, 2)];
  let offset = 2, width = 0, height = 0, stripped = false;
  let seenSof = false, seenSos = false, seenEoi = false, segments = 0;
  while (offset < buffer.length) {
    if (++segments > 20000) return fail('image-corrupt', 'JPEG 段数量异常');
    if (buffer[offset] !== 0xff) return fail('image-corrupt', 'JPEG 段标记无效');
    const markStart = offset;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return fail('image-corrupt', 'JPEG 已截断');
    const marker = buffer[offset++];
    if (marker === 0x00) return fail('image-corrupt', 'JPEG 段标记无效');
    if (marker === 0xd9) {
      parts.push(buffer.subarray(markStart, offset));
      seenEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(buffer.subarray(markStart, offset));
      continue;
    }
    if (marker === 0xd8) return fail('image-corrupt', 'JPEG 出现重复的文件头');
    if (offset + 2 > buffer.length) return fail('image-corrupt', 'JPEG 段长度已截断');
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return fail('image-corrupt', 'JPEG 段长度无效');
    const segEnd = offset + length;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (seenSof) return fail('image-corrupt', 'JPEG 含多个 SOF 段');
      if (length < 9) return fail('image-corrupt', 'JPEG SOF 段无效');
      height = buffer.readUInt16BE(offset + 3);
      width = buffer.readUInt16BE(offset + 5);
      if (!width || !height) return fail('image-dimensions-invalid', '图片尺寸无效');
      if (width > IMAGE_INGEST_LIMITS.maxDimension || height > IMAGE_INGEST_LIMITS.maxDimension) {
        return fail('image-dimensions-invalid', '图片尺寸超过 4096 上限');
      }
      seenSof = true;
    }
    // 剥离 APP1（EXIF/XMP）、APP13（IPTC）、COM（注释）段；保留扫描数据。
    const drop = marker === 0xe1 || marker === 0xed || marker === 0xfe;
    if (drop) stripped = true;
    if (!drop) parts.push(buffer.subarray(markStart, segEnd));
    offset = segEnd;
    if (marker === 0xda) {
      if (!seenSof) return fail('image-corrupt', 'JPEG 在帧头之前出现扫描段');
      seenSos = true;
      const scanStart = offset;
      while (offset < buffer.length) {
        if (buffer[offset] !== 0xff) { offset += 1; continue; }
        let next = offset + 1;
        while (next < buffer.length && buffer[next] === 0xff) next += 1;
        if (next >= buffer.length) { offset = next; break; }
        const code = buffer[next];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) { offset = next + 1; continue; }
        break;
      }
      parts.push(buffer.subarray(scanStart, offset));
    }
  }
  if (!seenSof || !seenSos || !seenEoi) return fail('image-corrupt', 'JPEG 数据不完整');
  if (offset !== buffer.length) return fail('image-corrupt', 'JPEG 在结束标记之后仍有数据');
  return { ok: true, mime: 'image/jpeg', width, height, metadataStripped: stripped, buffer: Buffer.concat(parts) };
}

function readU24LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
}

function sanitizeWebp(buffer) {
  if (buffer.length < 20) return fail('image-corrupt', 'WebP 数据不完整');
  const riffSize = buffer.readUInt32LE(4);
  if (riffSize + 8 !== buffer.length || riffSize < 12) return fail('image-corrupt', 'WebP RIFF 长度不一致');
  const chunks = [];
  let offset = 12, width = 0, height = 0, stripped = false, vp8xFlags = -1;
  while (offset < buffer.length) {
    if (chunks.length > 64) return fail('image-corrupt', 'WebP 子块数量异常');
    if (offset + 8 > buffer.length) return fail('image-corrupt', 'WebP 子块已截断');
    const fourcc = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    const next = dataEnd + (size & 1);
    if (dataEnd > buffer.length || next > buffer.length) return fail('image-corrupt', 'WebP 子块长度无效');
    const payload = buffer.subarray(dataStart, dataEnd);
    if (fourcc === 'VP8X') {
      if (size !== 10 || chunks.length !== 0) return fail('image-corrupt', 'WebP VP8X 块无效');
      vp8xFlags = payload[0];
      if (vp8xFlags & 0x02) return fail('image-unsupported', '仅支持静态 PNG / JPEG / WebP 图片');
      width = 1 + readU24LE(payload, 4);
      height = 1 + readU24LE(payload, 7);
      chunks.push({ fourcc, payload });
    } else if (fourcc === 'VP8 ') {
      if (size < 10 || payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
        return fail('image-corrupt', 'WebP VP8 帧头无效');
      }
      if (!width) { width = payload.readUInt16LE(6) & 0x3fff; height = payload.readUInt16LE(8) & 0x3fff; }
      chunks.push({ fourcc, payload });
    } else if (fourcc === 'VP8L') {
      if (size < 5 || payload[0] !== 0x2f) return fail('image-corrupt', 'WebP VP8L 帧头无效');
      const bits = payload.readUInt32LE(1);
      if (!width) { width = 1 + (bits & 0x3fff); height = 1 + ((bits >>> 14) & 0x3fff); }
      chunks.push({ fourcc, payload });
    } else if (fourcc === 'ANIM' || fourcc === 'ANMF') {
      return fail('image-unsupported', '仅支持静态 PNG / JPEG / WebP 图片');
    } else if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      stripped = true;
    } else {
      chunks.push({ fourcc, payload });
    }
    offset = next;
  }
  if (offset !== buffer.length) return fail('image-corrupt', 'WebP 子块长度不一致');
  if (!width || !height) return fail('image-corrupt', 'WebP 缺少帧头');
  if (width > IMAGE_INGEST_LIMITS.maxDimension || height > IMAGE_INGEST_LIMITS.maxDimension) {
    return fail('image-dimensions-invalid', '图片尺寸超过 4096 上限');
  }
  const out = [];
  for (const chunk of chunks) {
    let payload = chunk.payload;
    if (chunk.fourcc === 'VP8X' && vp8xFlags >= 0) {
      const copy = Buffer.from(payload);
      copy[0] = copy[0] & ~0x0c; // 清除 EXIF(0x08) 与 XMP(0x04) 标志位
      payload = copy;
    }
    const header = Buffer.alloc(8);
    header.write(chunk.fourcc, 0, 4, 'latin1');
    header.writeUInt32LE(payload.length, 4);
    out.push(header, payload);
    if (payload.length & 1) out.push(Buffer.from([0]));
  }
  const body = Buffer.concat(out);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'latin1');
  riff.writeUInt32LE(body.length + 4, 4);
  riff.write('WEBP', 8, 4, 'latin1');
  return { ok: true, mime: 'image/webp', width, height, metadataStripped: stripped, buffer: Buffer.concat([riff, body]) };
}

export function sanitizeImageBuffer(input) {
  const decoded = toBuffer(input);
  if (decoded.tooLarge) return fail('image-too-large', '图片超过 2 MiB 上限，已拒绝处理');
  if (decoded.invalid) return fail('image-corrupt', '图片内容为空或无法解码');
  const buffer = decoded.buffer;
  if (!buffer.length) return fail('image-corrupt', '图片内容为空或无法解码');
  if (buffer.length > IMAGE_INGEST_LIMITS.maxBytes) return fail('image-too-large', '图片超过 2 MiB 上限，已拒绝处理');
  const png = buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
  const jpeg = buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 &&
    buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
  const webp = buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP';
  let result;
  if (png) result = sanitizePng(buffer);
  else if (jpeg) result = sanitizeJpeg(buffer);
  else if (webp) result = sanitizeWebp(buffer);
  else return fail('image-unsupported', '仅支持静态 PNG / JPEG / WebP 图片');
  if (!result.ok) return result;
  return {
    ok: true,
    code: 'ok',
    mime: result.mime,
    width: result.width,
    height: result.height,
    originalBytes: buffer.length,
    sanitizedBytes: result.buffer.length,
    metadataStripped: result.metadataStripped,
    exifStripped: true,
    dataBase64: result.buffer.toString('base64'),
  };
}
