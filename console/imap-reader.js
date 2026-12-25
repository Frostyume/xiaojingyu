// 零依赖只读 IMAP 客户端（仅 node:tls / node:dns/promises / node:net / TextDecoder）。
// 安全约束：
// - 强制 TLSv1.2+ 且验证证书（rejectUnauthorized: true）；
// - 连接前做公网 IP 校验（拒绝回环/私网/CGNAT/链路本地/多播/保留地址与 IP 字面量）；
// - LOGIN 一律使用 IMAP Literal，杜绝引号/空格/CRLF 注入；
// - 仅执行 EXAMINE INBOX（严格只读，绝不修改 \Seen、绝不删除、绝不拉取邮件正文）；
// - 任何失败仅返回固定安全中文提示，绝不回显 authCode 或底层栈信息。
import tls from 'node:tls';
import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { TextDecoder } from 'node:util';

const DEFAULT_TIMEOUT_MS = 12000;
const MAX_RECV_BYTES = 512 * 1024;
const MAX_TEXT_LEN = 160;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const SAFE_CTRL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export const MAIL_IMAP_PRESETS = Object.freeze({
  qq: Object.freeze({
    id: 'qq',
    label: 'QQ 邮箱',
    host: 'imap.qq.com',
    port: 993,
    sendId: false,
    hint: '请填写 QQ 邮箱 16 位 IMAP 授权码（网页版 QQ 邮箱 → 设置 → 账户 → 开启 IMAP/SMTP 服务获取），非 QQ 登录密码。',
  }),
  '163': Object.freeze({
    id: '163',
    label: '网易 163 邮箱',
    host: 'imap.163.com',
    port: 993,
    sendId: true,
    hint: '请填写 163 邮箱客户端授权密码（邮箱设置 → POP3/SMTP/IMAP 中开启 IMAP 获取）。',
  }),
  '126': Object.freeze({
    id: '126',
    label: '网易 126 邮箱',
    host: 'imap.126.com',
    port: 993,
    sendId: true,
    hint: '请填写 126 邮箱客户端授权密码（邮箱设置 → POP3/SMTP/IMAP 中开启 IMAP 获取）。',
  }),
  gmail: Object.freeze({
    id: 'gmail',
    label: 'Gmail',
    host: 'imap.gmail.com',
    port: 993,
    sendId: false,
    hint: '请填写 Google 账户 16 位应用专用密码（需先开启两步验证并开启 Gmail IMAP）。',
  }),
  outlook: Object.freeze({
    id: 'outlook',
    label: 'Outlook / Hotmail',
    host: 'outlook.office365.com',
    port: 993,
    sendId: false,
    hint: '若个人账户禁用基础密码，请使用应用密码或企业 IMAP 凭据。',
  }),
  custom: Object.freeze({
    id: 'custom',
    label: '自定义 IMAP (SSL/TLS)',
    host: '',
    port: 993,
    sendId: false,
    hint: '填写支持 SSL/TLS 的 IMAP 服务器地址与端口（通常为 993）。',
  }),
});

function normalizeCharset(rawCharset) {
  const cs = String(rawCharset || '').trim().toLowerCase();
  if (!cs || cs === 'utf-8' || cs === 'utf8') return 'utf-8';
  if (cs === 'gbk' || cs === 'gb18030' || cs === 'gb2312' || cs === 'x-gbk' || cs === 'csgb2312') return 'gb18030';
  if (cs === 'iso-8859-1' || cs === 'iso8859-1' || cs === 'latin1' || cs === 'latin-1') return 'iso-8859-1';
  return cs;
}

function makeDecoder(charset) {
  const normalized = normalizeCharset(charset);
  try {
    return new TextDecoder(normalized, { fatal: false });
  } catch {
    return new TextDecoder('utf-8', { fatal: false });
  }
}

function decodeQuotedPrintableBytes(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '_') {
      bytes.push(0x20);
    } else if (ch === '=' && i + 2 < text.length && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodeEncodedWordBytes(encoding, payload) {
  if (encoding === 'b') {
    try {
      return Buffer.from(String(payload || '').replace(/\s+/g, ''), 'base64');
    } catch {
      return null;
    }
  }
  if (encoding === 'q') {
    try {
      return decodeQuotedPrintableBytes(String(payload || ''));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 解码 RFC 2047 邮件头编码词（=?charset?B|Q?...?=）。
 * 支持 UTF-8 / GBK / GB18030 / GB2312 / ISO-8859-1，合并相邻同字符集编码词字节以避免多字节汉字截断；
 * 任何畸形输入均原样容错，绝不抛错。
 */
export function decodeMimeWords(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const collapsed = raw.replace(/(\?=)[ \t\r\n]+(=\?)/g, '$1$2');
    const tokenRe = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g;
    let out = '';
    let lastIndex = 0;
    let pendingCharset = null;
    let pendingChunks = [];

    const flushPending = () => {
      if (!pendingCharset || pendingChunks.length === 0) return;
      const merged = Buffer.concat(pendingChunks);
      out += makeDecoder(pendingCharset).decode(merged);
      pendingCharset = null;
      pendingChunks = [];
    };

    for (const match of collapsed.matchAll(tokenRe)) {
      const idx = match.index ?? 0;
      if (idx > lastIndex) {
        flushPending();
        out += collapsed.slice(lastIndex, idx);
      }
      const charset = normalizeCharset(match[1]);
      const encoding = match[2].toLowerCase();
      const payload = match[3];
      const bytes = decodeEncodedWordBytes(encoding, payload);
      if (!bytes) {
        flushPending();
        out += match[0];
      } else if (pendingCharset === charset) {
        pendingChunks.push(bytes);
      } else {
        flushPending();
        pendingCharset = charset;
        pendingChunks.push(bytes);
      }
      lastIndex = idx + match[0].length;
    }
    flushPending();
    if (lastIndex < collapsed.length) out += collapsed.slice(lastIndex);
    return out;
  } catch {
    return raw;
  }
}

function isPublicIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b, c] = nums;
  if (a === 0) return false; // 0.0.0.0/8 unspecified
  if (a === 10) return false; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast 224/4 + reserved 240/4
  return true;
}

function expandIpv6(raw) {
  let addr = raw.toLowerCase();
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = addr.slice(lastColon + 1);
    const v4Octets = v4Part.split('.');
    if (v4Octets.length !== 4) return null;
    const nums = v4Octets.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
    if (nums.some((n) => n < 0 || n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;
  const hextets = full.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1));
  if (hextets.some((v) => v < 0)) return null;
  return hextets;
}

export function isPublicIp(ip) {
  if (typeof ip !== 'string') return false;
  const trimmed = ip.trim();
  if (!trimmed || trimmed.includes('%')) return false;
  const version = net.isIP(trimmed);
  if (version === 4) return isPublicIpv4(trimmed);
  if (version !== 6) return false;
  const h = expandIpv6(trimmed);
  if (!h) return false;
  // :: (unspecified) and ::1 (loopback)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0) {
    if (h[7] === 0 || h[7] === 1) return false;
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isPublicIpv4(v4);
  }
  // ::/96 deprecated IPv4-compatible
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return false;
  // 64:ff9b::/96 NAT64 well-known prefix
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return false;
  // 100::/64 discard prefix
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return false;
  // 2001:db8::/32 documentation
  if (h[0] === 0x2001 && h[1] === 0x0db8) return false;
  // fc00::/7 ULA
  if ((h[0] & 0xfe00) === 0xfc00) return false;
  // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfe80) return false;
  // fec0::/10 deprecated site-local
  if ((h[0] & 0xffc0) === 0xfec0) return false;
  // ff00::/8 multicast
  if ((h[0] & 0xff00) === 0xff00) return false;
  return true;
}

function makeImapError(code, safeMessage) {
  const err = new Error(safeMessage);
  err.imapCode = code;
  return err;
}

export async function assertPublicImapHost(host, lookupImpl = dnsLookup) {
  if (typeof host !== 'string') {
    throw makeImapError('invalid-host', 'IMAP 服务器地址无效');
  }
  const normalized = host.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized || normalized.length > 253 || /[\u0000-\u001f\u007f\s]/.test(normalized)) {
    throw makeImapError('invalid-host', 'IMAP 服务器地址无效');
  }
  if (net.isIP(normalized) !== 0) {
    throw makeImapError('ssrf', 'IMAP 服务器须填写域名，不允许直接填写 IP 地址');
  }
  if (
    normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized === 'local'
    || normalized.endsWith('.local')
    || normalized === 'internal'
    || normalized.endsWith('.internal')
  ) {
    throw makeImapError('ssrf', '不允许连接本机或内网 IMAP 地址');
  }
  if (!HOSTNAME_RE.test(normalized)) {
    throw makeImapError('invalid-host', 'IMAP 服务器域名格式无效');
  }
  let records;
  try {
    records = await lookupImpl(normalized, { all: true });
  } catch {
    throw makeImapError('dns', '无法解析 IMAP 服务器域名，请检查服务器地址与网络');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw makeImapError('dns', '无法解析 IMAP 服务器域名，请检查服务器地址与网络');
  }
  for (const record of records) {
    const addr = typeof record === 'string' ? record : record?.address;
    if (!addr || !isPublicIp(addr)) {
      throw makeImapError('ssrf', 'IMAP 服务器解析到了本机或非公网地址，已拒绝连接');
    }
  }
  const first = typeof records[0] === 'string' ? records[0] : records[0].address;
  return { host: normalized, address: first };
}

function mapSafeError(err) {
  if (err?.imapCode) return err.message;
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toUpperCase();
  if (code === 'ETIMEDOUT' || msg.includes('TIMEOUT')) {
    return '连接 IMAP 服务器超时，请检查服务器地址、端口和网络';
  }
  if (
    code.startsWith('ERR_TLS')
    || code.startsWith('CERT_')
    || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
    || code === 'SELF_SIGNED_CERT_IN_CHAIN'
    || code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
    || msg.includes('TLS')
    || msg.includes('CERTIFICATE')
  ) {
    return 'TLS 安全连接失败，请确认端口支持 SSL/TLS（通常为 993）';
  }
  return '无法连接 IMAP 服务器，请检查服务器地址、端口与网络';
}

function sanitizeHeaderText(raw, maxLen = MAX_TEXT_LEN) {
  const cleaned = String(raw ?? '')
    .replace(SAFE_CTRL_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trim();
}

function parseHeaders(headerText) {
  const unfolded = String(headerText || '').replace(/\r?\n[ \t]+/g, ' ');
  const out = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!(key in out)) out[key] = val;
  }
  return out;
}

function parseInternalDate(metaText) {
  const m = /INTERNALDATE\s+"([^"]+)"/i.exec(metaText);
  if (!m) return 0;
  const ts = Date.parse(m[1]);
  return Number.isFinite(ts) ? ts : 0;
}

function parseCapabilityTokens(text) {
  const tokens = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const bracket = /\[CAPABILITY\s+([^\]]+)\]/i.exec(line);
    if (bracket) {
      for (const tok of bracket[1].trim().split(/\s+/)) {
        if (tok) tokens.add(tok.toUpperCase());
      }
      continue;
    }
    const untagged = /^\*\s+CAPABILITY\s+(.+)$/i.exec(line.trim());
    if (untagged) {
      for (const tok of untagged[1].trim().split(/\s+/)) {
        if (tok) tokens.add(tok.toUpperCase());
      }
    }
  }
  return tokens;
}

function createImapStream(socket, maxBytes) {
  let buffer = Buffer.alloc(0);
  let totalBytes = 0;
  let closed = false;
  let fatalError = null;
  let pending = null;

  const fail = (err) => {
    if (fatalError) return;
    fatalError = err;
    const waiter = pending;
    pending = null;
    waiter?.reject(err);
  };

  const tryFulfill = () => {
    if (!pending) return;
    if (pending.kind === 'line') {
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const lineBuf = buffer.subarray(0, nlIdx);
      buffer = buffer.subarray(nlIdx + 1);
      const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
      const line = lineBuf.subarray(0, end).toString('utf8');
      const waiter = pending;
      pending = null;
      waiter.resolve(line);
    } else if (pending.kind === 'bytes') {
      if (buffer.length < pending.count) return;
      const out = buffer.subarray(0, pending.count);
      buffer = buffer.subarray(pending.count);
      const waiter = pending;
      pending = null;
      waiter.resolve(out);
    }
  };

  const onData = (chunk) => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += data.length;
    if (totalBytes > maxBytes) {
      fail(makeImapError('too-large', '邮箱服务器返回数据超过安全上限'));
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);
    tryFulfill();
  };

  const onError = (err) => fail(err);
  const onClose = () => {
    closed = true;
    fail(makeImapError('closed', '与 IMAP 服务器的连接已断开'));
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  socket.on('end', onClose);

  return {
    readLine() {
      if (fatalError) return Promise.reject(fatalError);
      return new Promise((resolve, reject) => {
        pending = { kind: 'line', resolve, reject };
        tryFulfill();
      });
    },
    readBytes(count) {
      if (count <= 0) return Promise.resolve(Buffer.alloc(0));
      if (fatalError) return Promise.reject(fatalError);
      return new Promise((resolve, reject) => {
        pending = { kind: 'bytes', count, resolve, reject };
        tryFulfill();
      });
    },
    async readLogicalLine() {
      const segments = [];
      const literals = [];
      let line = await this.readLine();
      while (true) {
        segments.push(line);
        const litMatch = /\{(\d+)\}$/.exec(line);
        if (!litMatch) break;
        const size = Number(litMatch[1]);
        if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
          throw makeImapError('too-large', '邮箱服务器返回数据超过安全上限');
        }
        literals.push(await this.readBytes(size));
        line = await this.readLine();
      }
      return { line: segments.join(' '), segments, literals };
    },
    async readTagged(tag) {
      const untagged = [];
      const prefix = `${tag} `;
      while (true) {
        const entry = await this.readLogicalLine();
        if (entry.line.startsWith(prefix)) {
          const rest = entry.line.slice(prefix.length).trim();
          const sp = rest.indexOf(' ');
          const status = (sp === -1 ? rest : rest.slice(0, sp)).toUpperCase();
          return { status, line: entry.line, untagged };
        }
        untagged.push(entry);
      }
    },
    write(data) {
      if (closed || fatalError) {
        throw fatalError || makeImapError('closed', '与 IMAP 服务器的连接已断开');
      }
      socket.write(data);
    },
    detach() {
      socket.removeListener?.('data', onData);
      socket.removeListener?.('error', onError);
      socket.removeListener?.('close', onClose);
      socket.removeListener?.('end', onClose);
    },
  };
}

function connectTls(tlsConnectImpl, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      socket = tlsConnectImpl(options, () => {
        if (settled) return;
        settled = true;
        resolve(socket);
      });
    } catch (err) {
      finishErr(err);
      return;
    }
    if (!socket) {
      finishErr(makeImapError('connect', '无法建立 TLS 连接'));
      return;
    }
    socket.once('error', finishErr);
    if (socket.authorized === true && socket.readyState === 'open') {
      settled = true;
      resolve(socket);
    }
  });
}

export function formatImapQuoted(value) {
  if (typeof value !== 'string' || !/^[\x20-\x7e]+$/.test(value)) return null;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function runImapSession(account, opts, mode) {
  const host = typeof account?.host === 'string' ? account.host.trim() : '';
  const port = Number.isInteger(account?.port) && account.port >= 1 && account.port <= 65535 ? account.port : 993;
  const address = typeof account?.address === 'string' ? account.address : '';
  const authCode = typeof account?.authCode === 'string' ? account.authCode : '';
  const provider = typeof account?.provider === 'string' ? account.provider : '';

  if (!host || !address || !authCode) {
    return { ok: false, error: '邮箱配置不完整，请填写服务器、邮箱地址与授权码' };
  }

  const lookupImpl = typeof opts?.lookupImpl === 'function' ? opts.lookupImpl : dnsLookup;
  const tlsConnectImpl = typeof opts?.tlsConnectImpl === 'function' ? opts.tlsConnectImpl : tls.connect;
  const allowLoopbackForTest = opts?.allowLoopbackForTest === true;
  const rawTimeout = Number(opts?.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(Math.trunc(rawTimeout), 30000) : DEFAULT_TIMEOUT_MS;

  let socket = null;
  let stream = null;
  let timer = null;
  let tagSeq = 0;
  const nextTag = () => {
    tagSeq += 1;
    return `A${String(tagSeq).padStart(4, '0')}`;
  };

  const sessionPromise = (async () => {
    let connectHost = host;
    let servername = host;
    if (allowLoopbackForTest) {
      if (/[\u0000-\u001f\u007f\s]/.test(host) || host.length > 253) {
        throw makeImapError('invalid-host', 'IMAP 服务器地址无效');
      }
    } else {
      const checked = await assertPublicImapHost(host, lookupImpl);
      connectHost = checked.address;
      servername = checked.host;
    }

    socket = await connectTls(tlsConnectImpl, {
      host: connectHost,
      port,
      servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });

    stream = createImapStream(socket, MAX_RECV_BYTES);

    // 1. Read server greeting.
    const greeting = await stream.readLine();
    if (!/^\*\s+(OK|PREAUTH)\b/i.test(greeting)) {
      throw makeImapError('greeting', 'IMAP 服务器未返回有效问候信息');
    }
    const caps = parseCapabilityTokens(greeting);

    // 2. Read CAPABILITY (non-fatal if omitted/rejected).
    const capTag = nextTag();
    stream.write(`${capTag} CAPABILITY\r\n`);
    const capRes = await stream.readTagged(capTag);
    for (const u of capRes.untagged) {
      for (const tok of parseCapabilityTokens(u.line)) caps.add(tok);
    }
    for (const tok of parseCapabilityTokens(capRes.line)) caps.add(tok);

    // 3. LOGIN using IMAP literals first (immune to quotes/spaces/CRLF injection).
    // If a server (e.g. QQMail XMIMAP4Server) rejects literal syntax with BAD
    // (never on NO auth failure), retry once with RFC 3501 quoted strings.
    const addrBuf = Buffer.from(address, 'utf8');
    const passBuf = Buffer.from(authCode, 'utf8');
    const loginTag = nextTag();
    stream.write(`${loginTag} LOGIN {${addrBuf.length}}\r\n`);
    const cont1 = await stream.readLine();
    let loginRes;
    if (cont1.startsWith(`${loginTag} `)) {
      const isBadSyntax = new RegExp(`^${loginTag}\\s+BAD\\b`, 'i').test(cont1);
      const qAddr = isBadSyntax ? formatImapQuoted(address) : null;
      const qPass = isBadSyntax ? formatImapQuoted(authCode) : null;
      if (!qAddr || !qPass) {
        throw makeImapError('auth', '邮箱认证失败：请检查邮箱地址与授权码/应用专用密码（非登录密码）');
      }
      const qTag = nextTag();
      stream.write(`${qTag} LOGIN ${qAddr} ${qPass}\r\n`);
      loginRes = await stream.readTagged(qTag);
    } else {
      if (!cont1.startsWith('+')) {
        throw makeImapError('auth', '邮箱认证失败：请检查邮箱地址与授权码/应用专用密码（非登录密码）');
      }
      stream.write(addrBuf);
      stream.write(` {${passBuf.length}}\r\n`);
      const cont2 = await stream.readLine();
      if (cont2.startsWith(`${loginTag} `) || !cont2.startsWith('+')) {
        throw makeImapError('auth', '邮箱认证失败：请检查邮箱地址与授权码/应用专用密码（非登录密码）');
      }
      stream.write(passBuf);
      stream.write('\r\n');
      loginRes = await stream.readTagged(loginTag);
    }
    if (loginRes.status !== 'OK') {
      throw makeImapError('auth', '邮箱认证失败：请检查邮箱地址与授权码/应用专用密码（非登录密码）');
    }
    for (const tok of parseCapabilityTokens(loginRes.line)) caps.add(tok);

    // 4. Send IMAP ID when required (e.g. NetEase 163/126) or advertised.
    const shouldSendId = account?.sendId === true
      || MAIL_IMAP_PRESETS[provider]?.sendId === true
      || caps.has('ID');
    if (shouldSendId) {
      const idTag = nextTag();
      stream.write(`${idTag} ID ("name" "xiaojingyu" "version" "2.0.0" "vendor" "xiaojingyu")\r\n`);
      await stream.readTagged(idTag).catch(() => null);
    }

    // 5. EXAMINE INBOX (strictly read-only).
    const exTag = nextTag();
    stream.write(`${exTag} EXAMINE INBOX\r\n`);
    const exRes = await stream.readTagged(exTag);
    if (exRes.status !== 'OK') {
      throw makeImapError('examine', '读取收件箱失败，请稍后重试');
    }
    let exists = 0;
    let uidValidity = null;
    for (const u of exRes.untagged) {
      const m = /^\*\s+(\d+)\s+EXISTS\b/i.exec(u.line.trim());
      if (m) exists = Number(m[1]) || 0;
      const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(u.line);
      if (uv) uidValidity = Number(uv[1]) || null;
    }

    const doLogout = async () => {
      try {
        const outTag = nextTag();
        stream.write(`${outTag} LOGOUT\r\n`);
        await Promise.race([
          stream.readTagged(outTag).catch(() => null),
          new Promise((r) => setTimeout(r, 300)),
        ]);
      } catch { /* ignore */ }
    };

    if (mode === 'test') {
      await doLogout();
      return { ok: true, exists };
    }

    if (exists === 0) {
      await doLogout();
      return { ok: true, exists: 0, uidValidity, totalUnread: 0, more: false, items: [] };
    }

    // 6. UID SEARCH UNSEEN NOT DELETED (avoid using message sequence numbers as UID range).
    const maxItems = Math.max(1, Math.min(50, Number(opts?.limit) || 10));
    const searchTag = nextTag();
    stream.write(`${searchTag} UID SEARCH UNSEEN NOT DELETED\r\n`);
    const searchRes = await stream.readTagged(searchTag);
    if (searchRes.status !== 'OK') {
      throw makeImapError('search', '读取收件箱失败，请稍后重试');
    }
    const uidSet = new Set();
    for (const u of searchRes.untagged) {
      const m = /^\*\s+SEARCH(?:\s+(.*))?$/i.exec(u.line.trim());
      if (!m || !m[1]) continue;
      for (const tok of m[1].trim().split(/\s+/)) {
        if (/^\d+$/.test(tok)) {
          const n = Number(tok);
          if (Number.isSafeInteger(n) && n > 0) uidSet.add(n);
        }
      }
    }
    const allUids = [...uidSet].sort((a, b) => b - a);
    if (allUids.length === 0) {
      await doLogout();
      return { ok: true, exists, uidValidity, totalUnread: 0, more: false, items: [] };
    }

    const selected = allUids.slice(0, maxItems);
    const fetchTag = nextTag();
    stream.write(`${fetchTag} UID FETCH ${selected.join(',')} (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM REPLY-TO SUBJECT DATE)])\r\n`);
    const fetchRes = await stream.readTagged(fetchTag);
    if (fetchRes.status !== 'OK') {
      throw makeImapError('fetch', '读取收件箱失败，请稍后重试');
    }

    const items = [];
    for (const u of fetchRes.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/i.test(u.line)) continue;
      const metaText = u.segments.join(' ');
      const uidMatch = /\bUID\s+(\d+)\b/i.exec(metaText);
      const uid = uidMatch ? Number(uidMatch[1]) : 0;
      let at = parseInternalDate(metaText);
      const headerBuf = u.literals[0] || Buffer.alloc(0);
      const headers = parseHeaders(headerBuf.toString('utf8'));
      if (!at && headers.date) {
        const parsed = Date.parse(headers.date);
        if (Number.isFinite(parsed)) at = parsed;
      }
      const subject = sanitizeHeaderText(decodeMimeWords(headers.subject || ''), MAX_TEXT_LEN);
      const from = sanitizeHeaderText(decodeMimeWords(headers.from || ''), MAX_TEXT_LEN);
      const replyTo = sanitizeHeaderText(decodeMimeWords(headers['reply-to'] || ''), MAX_TEXT_LEN);
      items.push({ uid, subject, from, replyTo, at });
    }
    items.sort((a, b) => b.uid - a.uid);

    await doLogout();
    return {
      ok: true,
      exists,
      uidValidity,
      totalUnread: allUids.length,
      more: allUids.length > maxItems,
      items,
    };
  })();

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(makeImapError('timeout', '连接 IMAP 服务器超时，请检查服务器地址、端口和网络'));
      try { socket?.destroy(); } catch { /* ignore */ }
    }, timeoutMs);
  });

  try {
    return await Promise.race([sessionPromise, timeoutPromise]);
  } catch (err) {
    return { ok: false, error: mapSafeError(err) };
  } finally {
    if (timer) clearTimeout(timer);
    try { stream?.detach(); } catch { /* ignore */ }
    try { socket?.destroy(); } catch { /* ignore */ }
  }
}

export function testImapConnection(account, opts = {}) {
  return runImapSession(account, opts, 'test');
}

export function fetchImapUnread(account, opts = {}) {
  return runImapSession(account, opts, 'unread');
}
