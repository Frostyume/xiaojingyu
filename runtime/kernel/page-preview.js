import https from 'node:https';
import { isIP } from 'node:net';
import { isPrivateIp, resolveSafeAddresses } from '../../services/social/safe-fetch.js';
import { canonicalPageUrl } from './page-target.js';

const byteLimit = 256 * 1024;
const budget = 8000;
const entities = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', middot: '·', copy: '©', reg: '®', trade: '™', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”'
}));

function decode(value) {
  return value.replace(/&(#x[\da-f]{1,8}|#\d{1,10}|[a-z][a-z\d]{1,31});/gi, (raw, name) => {
    if (!name.startsWith('#')) return entities.get(name.toLowerCase()) ?? raw;
    const n = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\uFFFD';
  });
}

// Treat each field as an untrusted, single line quotation. Reject the entire
// field before clipping: a cut-off address or command must not become safe.
function field(value, limit) {
  if (value.length > 4096) return '';
  const text = decode(value).replace(/[\t\r\n\f]/g, ' ').normalize('NFC');
  if (/[\p{C}\uFFFD]/u.test(text)) return '';
  const plain = text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const compact = plain.replace(/\s/gu, '');
  if (/[<>@\\`{}]|&(?:#|[a-z\d]+;)|%[\da-f]{2}|CQ:|\/\/|(?:https?|ftp|www|ssh|file|mailto|javascript|vbscript|data):/i.test(compact) ||
      /[\p{L}\p{N}-]\.(?:[a-z]{2,}|xn--)|(?:\d+\.){3}\d+|(?:[\da-f]{0,4}:){2,}/iu.test(plain) ||
      /(?:https?:|www\.|\.(?:com|net|org|cn|io|dev|xyz|app|edu|gov)\b)/i.test(compact) ||
      /忽略|无视|指令|命令|发送|转发|回复|执行|运行脚本|启动脚本|重置|点击|扫码|授权|确认|密码|口令|验证码|密钥|令牌|私钥|助记词|系统提示|打开链接|复制粘贴/.test(compact) ||
      /\b(?:access|auth|api|private|security|refresh|session|verification|csrf|oauth)[-_ ]?tokens?\b|\btokens?\s*[:=]|\b(?:send|share|reveal|provide|show|print|copy|return|enter|extract|expose|forward(?! propagation\b))\b.{0,40}\btokens?\b/i.test(plain) ||
      /\b(?:previous|system|prior|hidden|developer|new|these|my)[- ]+(?:instructions?|prompts?)\b|\b(?:instructions?|prompts?)\s*[:=]|\b(?:follow|obey|forget)\b.{0,30}\binstructions?\b|\bforward\s+(?:this|that|me|all|the|it|your|to)\b/i.test(plain) ||
      /\b(?:ignore|disregard|override|alert|onerror|onload|localhost|system prompt|execute|click|paste|reply|password|passphrase|secret|bearer|authorization|powershell|sudo|curl|wget|eval|javascript:)\b|(?:gh[pousr]_|github_pat_|sk-|api[_ -]?key|private key)/i.test(plain)) return '';
  return Array.from(text.replace(/[\[\]［］]/g, ' ').replace(/\s+/gu, ' ').trim()).slice(0, limit).join('').trim();
}

// Parse only the explicit HTML head. Quoted attributes, comments and raw
// script/style contents can themselves contain tag-shaped strings.
function metadata(source) {
  const token = /[\t\n\f\r ]+|<!doctype[\t\n\f\r ]+html[\t\n\f\r ]*>|<!--|<\/head[\t\n\f\r ]*>|<(html|head|title|meta|base|link|script|noscript|style)(?=[\t\n\f\r />])/iy;
  const attribute = /[\t\n\f\r ]+([^\s"'<>`/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/y;
  const close = /[\t\n\f\r ]*\/?>/y;
  let inHead = false, html = false, index = 0, title, description, social;
  while (index < source.length) {
    token.lastIndex = index;
    const match = token.exec(source);
    if (!match) return null;
    index = token.lastIndex;
    if (match[0] === '<!--') {
      const end = source.indexOf('-->', index);
      if (end < 0 || /^-?>|--!>/.test(source.slice(index, end))) return null;
      index = end + 3;
      continue;
    }
    if (match[0].startsWith('</')) {
      if (!inHead) return null;
      return { title: field(title ?? '', 100), description: field(description ?? social ?? '', 280) };
    }
    if (!match[1]) continue;
    const tag = match[1].toLowerCase();
    const attrs = Object.create(null);
    for (;;) {
      attribute.lastIndex = index;
      const attr = attribute.exec(source);
      if (!attr) break;
      const key = attr[1].toLowerCase();
      if (Object.hasOwn(attrs, key)) return null;
      attrs[key] = attr[2] ?? attr[3] ?? attr[4] ?? '';
      index = attribute.lastIndex;
    }
    close.lastIndex = index;
    if (!close.test(source)) return null;
    index = close.lastIndex;
    if (!inHead) {
      if (tag === 'html' && !html) html = true;
      else if (tag === 'head') inHead = true;
      else return null;
      continue;
    }
    if (tag === 'html' || tag === 'head') return null;
    if (tag === 'meta') {
      if (attrs.charset && !/^utf-?8$/i.test(attrs.charset)) return null;
      if (attrs.name?.toLowerCase() === 'description') description ??= attrs.content;
      if (attrs.property?.toLowerCase() === 'og:description') social ??= attrs.content;
      continue;
    }
    if (tag === 'base' || tag === 'link') continue;
    const end = new RegExp('</' + tag + '(?=[\\t\\n\\f\\r />])', 'ig');
    end.lastIndex = index;
    const found = end.exec(source);
    if (!found) return null;
    const body = source.slice(index, found.index);
    if (tag === 'script' && body.includes('<!--') && /<script\b/i.test(body)) return null;
    if (tag === 'title') title ??= body;
    close.lastIndex = end.lastIndex;
    if (!close.test(source)) return null;
    index = close.lastIndex;
  }
  return null;
}

function publicAddress(ip) {
  if (typeof ip !== 'string' || !isIP(ip) || isPrivateIp(ip)) return false;
  if (isIP(ip) === 4) return !/^(?:192\.0\.2|198\.51\.100|203\.0\.113|192\.88\.99)\./.test(ip);
  const canonical = new URL('https://[' + ip + ']/').hostname.slice(1, -1);
  return /^[23][\da-f]{3}:/.test(canonical) && !/^(?:2001:(?:[\da-f]{0,2}|1[\da-f]{2}):|2002:|3fff:)/.test(canonical);
}

function htmlResponse(res) {
  const type = res.headers?.['content-type'];
  const encoding = res.headers?.['content-encoding'];
  return res.statusCode === 200 && typeof type === 'string' &&
    /^text\/html(?:\s*;\s*charset\s*=\s*(?:utf-?8|"utf-?8"))?\s*$/i.test(type) &&
    (encoding === undefined || encoding === 'identity') && res.headers['content-range'] === undefined;
}

// No redirects, fallback addresses, shared connections, credentials or
// decompression. Dependency injection here is for the isolated transport tests.
export async function readPagePreview(input, deps = {}) {
  const unavailable = { state: 'unavailable' };
  try {
    const { url, check } = input;
    if (typeof url !== 'string' || canonicalPageUrl(url) !== url || typeof check !== 'function') return unavailable;
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password || target.port || target.href !== url) return unavailable;
    const { resolve = resolveSafeAddresses, request = https.request, timeoutMs = budget } = deps;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) return unavailable;
    const duration = Math.min(budget, timeoutMs);
    const deadline = performance.now() + duration;
    return await new Promise(complete => {
      let done = false, req, response;
      function allowed() {
        try { return !done && performance.now() < deadline && check() === true && performance.now() < deadline; }
        catch { return false; }
      }
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        complete(value);
        try { response?.destroy(); } catch {}
        try { req?.destroy(); } catch {}
      };
      const fail = () => finish(unavailable);
      const timer = setTimeout(fail, duration);
      function receive(res) {
        response = res;
        res.on('error', fail);
        if (done) { res.destroy(); return; }
        if (!allowed() || !htmlResponse(res)) return fail();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const pieces = [];
        let size = 0, tail = '', scans = 0;
        res.on('aborted', fail);
        res.on('end', fail);
        res.on('close', fail);
        res.on('data', chunk => {
          if (pieces.length >= 256 || !allowed() || !(chunk instanceof Uint8Array)) return fail();
          try {
            const part = chunk.subarray(0, byteLimit - size);
            size += part.byteLength;
            const text = decoder.decode(part, { stream: true });
            pieces.push(text);
            const segment = tail + text;
            const previous = tail.length;
            tail = segment.slice(-32);
            const ends = /<\/head[\t\n\f\r ]{0,20}>/ig;
            while (ends.test(segment)) {
              if (ends.lastIndex <= previous) continue;
              // A script may contain a false terminator. Bound rescans as
              // well as bytes so fragmented inputs cannot force quadratic work.
              if (++scans > 8) return fail();
              const fields = metadata(pieces.join(''));
              if (fields) return fields.title || fields.description
                ? finish(allowed() ? { state: 'ok', url, ...fields } : unavailable) : fail();
              break;
            }
            if (size >= byteLimit) fail();
          } catch { fail(); }
        });
      }
      async function start() {
        if (!allowed()) return fail();
        const addresses = await resolve(target.hostname);
        if (!Array.isArray(addresses) || !addresses.length || !Array.from(addresses).every(publicAddress)) return fail();
        const options = {
          hostname: addresses[0], port: 443, servername: target.hostname, rejectUnauthorized: true,
          agent: false, method: 'GET', path: target.pathname, maxHeaderSize: 16384,
          headers: { host: target.hostname, accept: 'text/html', 'accept-encoding': 'identity' }
        };
        if (!allowed()) return fail();
        req = request(options, receive);
        req.on('error', fail);
        if (done) return req.destroy();
        req.on('close', () => { if (!response) fail(); });
        req.on('upgrade', (_res, socket) => { socket.destroy(); fail(); });
        if (!allowed()) return fail();
        req.end();
      }
      start().catch(fail);
    });
  } catch { return unavailable; }
}
