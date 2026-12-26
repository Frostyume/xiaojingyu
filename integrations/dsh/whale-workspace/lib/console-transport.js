// 本机控制台通道：插件宿主代为访问桥接控制台，渲染层只发「方法 + 路径 + JSON 体」。
// 令牌、端口与桥接目录都不出宿主；路径必须在白名单内，写操作逐条列出。
import http from 'node:http';
import path from 'node:path';
import { smallFile } from './task-link.js';

const MAX_BODY = 64 * 1024;
// 仅这两条本地媒体处理路径允许 ≤3MB 请求体（文档/图片 base64），其余路径维持 64KB。
const MAX_MEDIA_BODY = 3 * 1024 * 1024;
const MEDIA_BODY_PATHS = new Set(['/api/doc/extract', '/api/media/sanitize-image']);
const MAX_RESPONSE = 4 * 1024 * 1024;
const MAX_IMAGE = 1536 * 1024;
const MAX_PATH = 96;
const MAX_QUERY = 512;
const TIMEOUT = 8000;
const ROUTE_TIMEOUTS = new Map([
  ['/api/voice/lite/preview', 12000],
  ['/api/search/test', 45000],
  ['/api/features/life-panel', 45000],
  ['/api/stickers/sync', 45000],
  ['/api/esports/refresh', 45000],
  ['/api/slang/research', 45000],
  ['/api/mode', 45000],
  ['/api/presets', 3000],
  ['/api/doc/extract', 20000],
  ['/api/stickers', 15000],
  ['/api/sticker-library', 15000],
  ['/api/services/mail/save', 18000],
  ['/api/services/mail/unread', 18000],
]);
const STICKER_IMAGE_TIMEOUT = 15000;
const STICKER_IMAGE_TIMEOUT_PATH = /^\/api\/library\/stickers\/[^/]+\/image$/;
const timeoutFor = pathname => STICKER_IMAGE_TIMEOUT_PATH.test(pathname)
  ? STICKER_IMAGE_TIMEOUT : (ROUTE_TIMEOUTS.get(pathname) || TIMEOUT);
const TOKEN_TTL = 10000;
const QUERY = /^[A-Za-z0-9%._~!$&'()*+,;=:@/?-]*$/;
const IMAGE_PATHS = [
  /^\/api\/library\/stickers\/[^/]+\/image$/,
  /^\/api\/library\/images\/[^/]+$/,
  /^\/api\/sticker-library\/image\/(?:mood|scene)\/[^/]+\/[^/]+$/,
  /^\/live-assets\/whale-pixel-(wave|sit|idle|excited|pout)\.png$/,
  /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/,
];

const get = new Set([
  '/api/status', '/api/live/snapshot', '/api/features', '/api/features/control', '/api/features/life-panel',
  '/api/reliability', '/api/outbox/dead', '/api/sessions', '/api/pending',
  '/api/roles', '/api/roles/content', '/api/roles/persona', '/api/presets',
  '/api/preset/sim-prompt', '/api/preset/sim-prompt/backups',
  '/api/social', '/api/social/state', '/api/simulation/config', '/api/simulation/group-profiles', '/api/simulation/reminders',
  '/api/simulation/activity', '/api/simulation/state', '/api/simulation/states', '/api/simulation/initial-prompt',
  '/api/simulation/tool-log', '/api/simulation/feedback', '/api/simulation/memory',
  '/api/simulation/person-dossier', '/api/simulation/person-dossiers',
  '/api/slang', '/api/slang/config', '/api/stickers', '/api/stickers/pending', '/api/sticker-library', '/api/library/images',
  '/api/memory/facts', '/api/memory/personal', '/api/memory/dream', '/api/memory/curiosity', '/api/memory/weekly-report', '/api/owner/control', '/api/cognition/proposals', '/api/budget', '/api/rice',
  '/api/tokens/summary', '/api/tokens/series', '/api/tokens/recent', '/api/tokens/turns',
  '/api/outer-world/status', '/api/outer-world/notes', '/api/esports/broadcasts',
  '/api/relationships', '/api/relationships/summary', '/api/relationships/timeline',
  '/api/mood/history', '/api/voice-style', '/api/voice/list', '/api/voice/lite/status', '/api/signature', '/api/security',
  '/api/whitelist', '/api/blacklist', '/api/content', '/api/transport', '/api/mode', '/api/role', '/api/role-mode',
  '/api/config/schema', '/api/onboarding/status', '/api/brief/proactive', '/api/daily-report/preview', '/api/dsh/model', '/api/dsh/effort',
  '/api/inner-life/status', '/api/inner-life/candidates', '/api/inner-life/ai-tips',
  '/api/inner-life/owner-features', '/api/inner-life/share-modules', '/api/inner-life/qzone',
  '/api/governance/status', '/api/governance/token-bill', '/api/governance/audit/receipt', '/api/life/radar-packs', '/api/services/status', '/api/services/mail/status', '/api/services/mobile-channel/status', '/api/services/diagnose', '/api/services/updater/status',
]);
const post = new Set([
  '/api/features/control', '/api/features/advanced', '/api/features/reset-advanced', '/api/features/life-panel',
  '/api/life/github/discover-repos', '/api/life/radar-packs/apply',
  '/api/blacklist', '/api/whitelist', '/api/security',
  '/api/reliability/outbox/retry', '/api/reliability/outbox/discard', '/api/reliability/jobs/retry', '/api/reliability/jobs/acknowledge',
  '/api/config/validate', '/api/config/apply',
  '/api/onboarding/probe', '/api/onboarding/preset', '/api/onboarding/save', '/api/onboarding/detect-models', '/api/onboarding/quick-value', '/api/onboarding/complete',
  '/api/delegations/create',
  '/api/doc/extract', '/api/media/sanitize-image', '/api/voice/lite/preview',
  '/api/relationships/set', '/api/relationships/delete', '/api/relationships/group-toggle', '/api/relationships/reset',
  '/api/memory/personal', '/api/memory/personal/delete', '/api/memory/personal/clear', '/api/memory/dream', '/api/memory/curiosity', '/api/owner/control', '/api/cognition/proposals/decide',
  '/api/signature/preview', '/api/signature/apply', '/api/signature/toggle', '/api/voice-style',
  '/api/mode', '/api/role', '/api/role-mode', '/api/roles/create', '/api/roles/update', '/api/roles/rename',
  '/api/roles/delete', '/api/roles/limit', '/api/roles/persona', '/api/roles/persona/delete',
  '/api/preset/sim-prompt', '/api/preset/sim-prompt/restore',
  '/api/slang', '/api/slang/clear', '/api/slang/extract', '/api/slang/research', '/api/slang/config',
  '/api/slang/batch-confirm', '/api/slang/batch-reject', '/api/slang/batch-delete',
  '/api/stickers/sync', '/api/stickers/note', '/api/stickers/remark',
  '/api/outer-world/run', '/api/outer-world/stop', '/api/esports/refresh', '/api/search/test',
  '/api/tokens/reset', '/api/session/reset', '/api/social/flush',
  '/api/dsh/effort', '/api/console/token', '/api/console/notify-ai', '/api/test-send', '/api/voice/send',
  '/api/restart', '/api/workspace/reset',
  '/api/inner-life/run', '/api/inner-life/share', '/api/inner-life/life-share', '/api/inner-life/qzone',
  '/api/inner-life/collect-stickers', '/api/inner-life/candidates/refresh', '/api/inner-life/ai-tips',
  '/api/inner-life/ai-tips/preview', '/api/inner-life/share-modules', '/api/inner-life/owner-features',
  '/api/inner-life/qzone-comments/check',
  '/api/simulation/config', '/api/simulation/group-profile', '/api/simulation/reminder/add', '/api/simulation/reminder/cancel',
  '/api/simulation/activity', '/api/simulation/reset', '/api/simulation/context/compact', '/api/simulation/wake',
  '/api/simulation/initial-prompt', '/api/simulation/tool-log/clear', '/api/simulation/feedback-clear',
  '/api/simulation/memory-update', '/api/simulation/memory-remove', '/api/simulation/memory-clear',
  '/api/governance/memory/inspect-bundle', '/api/governance/audit/emergency-stop', '/api/governance/skills/dry-run',
  '/api/services/snowluma/start', '/api/services/snowluma/stop', '/api/services/snowluma/config', '/api/services/snowluma/embed', '/api/services/snowluma/webui-token/clear', '/api/services/llm/select', '/api/services/llm/save',
  '/api/services/mail/save', '/api/services/mail/delete', '/api/services/mail/unread', '/api/services/mail/drafts/save', '/api/services/mail/drafts/delete',
  '/api/services/mobile-channel/save', '/api/services/mobile-channel/test',
  '/api/services/diagnose/heal', '/api/services/updater/check',
  '/api/services/ui/appearance',
  '/api/simulation/person-dossier',
]);
// 动态条目：黑话单条操作。方法逐条判定，未列出的方法一律拒绝。
const dynamic = [
  { test: pathname => /^\/api\/slang\/[^/]+$/.test(pathname), methods: new Set(['PATCH', 'DELETE']) },
  { test: pathname => /^\/api\/slang\/[^/]+\/(?:confirm|reject)$/.test(pathname), methods: new Set(['POST']) },
];

function allowed(method, pathname) {
  if (method === 'GET' && get.has(pathname)) return true;
  if (method === 'POST' && post.has(pathname)) return true;
  return dynamic.some(rule => rule.methods.has(method) && rule.test(pathname));
}

const validToken = value => typeof value === 'string' && value.length >= 16 && value.length <= 128 &&
  /^[A-Za-z0-9_-]+$/.test(value);

function readToken(root, stateDir) {
  try {
    const config = JSON.parse(smallFile(root, 'config.json', 262144));
    if (validToken(config?.consoleToken)) return config.consoleToken;
  } catch { /* 没有可用的手填令牌时回退到 state/console-token。 */ }
  try {
    const value = smallFile(stateDir || path.join(root, 'state'), 'console-token', 256).trim();
    if (validToken(value)) return value;
  } catch { /* 令牌缺失时请求会被控制台拒绝，界面显示需要令牌。 */ }
  return null;
}

export function createConsoleClient({ root, stateDir, port, now = Date.now }) {
  let cached = null;
  function token() {
    if (cached && now() - cached.at < TOKEN_TTL) return cached.value;
    cached = { at: now(), value: readToken(root, stateDir) };
    return cached.value;
  }
  async function call(method, target, data, signal, limit) {
    const bound = typeof port === 'function' ? port() : port;
    if (!Number.isInteger(bound) || bound <= 0 || bound > 65535) throw failure('unavailable');
    if (signal?.aborted) throw failure('forbidden');
    const headers = { accept: 'application/json' };
    const secret = token();
    if (secret) headers['x-console-token'] = secret;
    if (data) Object.assign(headers, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length });
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: bound, method, path: target, headers }, response => {
        const parts = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > limit) { request.destroy(failure('too-large')); return; }
          parts.push(chunk);
        });
        response.on('end', () => resolve({
          status: response.statusCode ?? 0,
          type: String(response.headers['content-type'] || ''),
          buffer: Buffer.concat(parts),
        }));
        response.on('error', () => reject(failure('unavailable')));
      });
      const pathname = target.split('?')[0];
      request.setTimeout(timeoutFor(pathname), () => request.destroy(failure('timeout')));
      request.on('error', error => reject(ownFailure(error)));
      const abort = () => request.destroy(failure('forbidden'));
      signal?.addEventListener('abort', abort, { once: true });
      request.on('close', () => signal?.removeEventListener('abort', abort));
      if (data) request.write(data);
      request.end();
    });
  }
  const request = async function request(payload, signal) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw failure('bad-request');
    const { method, path: target, body } = payload;
    const keys = Object.keys(payload).sort().join(',');
    if ((method === 'GET' && keys !== 'method,path') || (method !== 'GET' && keys !== 'body,method,path') ||
        typeof target !== 'string' || !target.startsWith('/') || !['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
      throw failure('bad-request');
    }
    const mark = target.indexOf('?');
    const pathname = mark === -1 ? target : target.slice(0, mark);
    const query = mark === -1 ? '' : target.slice(mark + 1);
    if (pathname.length > MAX_PATH || query.length > MAX_QUERY || !QUERY.test(query) || !allowed(method, pathname)) {
      throw failure('bad-request');
    }
    let data = null;
    if (method !== 'GET') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('bad-request');
      data = Buffer.from(JSON.stringify(body), 'utf8');
      const limit = MEDIA_BODY_PATHS.has(pathname) ? MAX_MEDIA_BODY : MAX_BODY;
      if (data.length > limit) throw failure('bad-request');
    }
    const raw = await call(method, target, data, signal, MAX_RESPONSE);
    // A rotated token takes effect at once on the console. Never keep sending the old one.
    if (method === 'POST' && pathname === '/api/console/token') cached = null;
    let json = null;
    if (raw.buffer.length) {
      try { json = JSON.parse(raw.buffer.toString('utf8')); } catch { throw failure('bad-response'); }
    }
    return { status: raw.status, json };
  };
  request.image = async function image(payload, signal) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).join(',') !== 'path' ||
        typeof payload.path !== 'string' || !payload.path.startsWith('/') || payload.path.length > 200 ||
        payload.path.includes('..') || payload.path.includes('\\') || payload.path.includes('?') ||
        !IMAGE_PATHS.some(rule => rule.test(payload.path))) {
      throw failure('bad-request');
    }
    const raw = await call('GET', payload.path, null, signal, MAX_IMAGE);
    if (raw.status !== 200 || !raw.type.startsWith('image/')) throw failure('bad-response');
    return { status: raw.status, dataUrl: 'data:' + raw.type.split(';')[0] + ';base64,' + raw.buffer.toString('base64') };
  };
  return request;
}

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// 只把本通道自己的失败码交给渲染层；系统错误码一律折叠成 unavailable。
function ownFailure(error) {
  return error?.code === 'timeout' || error?.code === 'too-large' ? failure(error.code) : failure('unavailable');
}

export const consoleSurface = { get, post };
