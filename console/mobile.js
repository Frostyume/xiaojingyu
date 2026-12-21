// 手机端轻量 PWA 伴侣壳：/mobile 静态页、manifest.json 与安全 Service Worker。
// 只提供静态外壳；页面数据仍走 /api/* 强令牌鉴权（由 console/auth.js 统一把关）。
import fs from 'node:fs';
import path from 'node:path';

const MOBILE_MANIFEST = Object.freeze({
  name: '小鲸鱼伴侣',
  short_name: '小鲸鱼',
  start_url: '/mobile',
  display: 'standalone',
  background_color: '#0b1220',
  theme_color: '#0b1220',
  icons: [
    Object.freeze({ src: '/live-assets/whale-pixel-idle.png', sizes: '192x192', type: 'image/png' }),
  ],
});

// 极简安全 Service Worker：只预缓存静态外壳；非 GET、跨源或 /api/* 请求一律直接跳过，
// 绝不缓存任何 API 数据、响应或令牌。
const MOBILE_SW_JS = `/* 小鲸鱼手机壳 Service Worker：只缓存静态外壳，绝不缓存 API 数据或令牌。 */
const CACHE_NAME = 'whale-mobile-shell-v2';
const SHELL_ASSETS = ['/mobile', '/live-assets/whale-pixel-idle.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .catch(() => undefined)
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let parsed;
  try { parsed = new URL(req.url); } catch (err) { return; }
  if (parsed.origin !== self.location.origin) return;
  const route = parsed.pathname;
  if (route.indexOf('/api/') === 0) return;
  if (parsed.search) return;
  if (SHELL_ASSETS.indexOf(route) === -1) return;
  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => undefined);
      }
      return res;
    }).catch(() => caches.match(req).then((cached) => cached || caches.match('/mobile')))
  );
});
`;

export function handleMobileRequest({ req, res, url, root, headers, sendJson }) {
  if (req.method !== 'GET') return false;
  const { pathname } = url;
  if (pathname === '/mobile') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    try {
      res.end(fs.readFileSync(path.join(root, 'web', 'mobile.html'), 'utf8'));
    } catch {
      res.end('手机伴侣页缺失：web/mobile.html');
    }
    return true;
  }
  if (pathname === '/mobile/manifest.json') {
    res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', ...headers });
    res.end(JSON.stringify(MOBILE_MANIFEST));
    return true;
  }
  if (pathname === '/mobile/sw.js') {
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'service-worker-allowed': '/mobile',
      ...headers,
    });
    res.end(MOBILE_SW_JS);
    return true;
  }
  return false;
}
