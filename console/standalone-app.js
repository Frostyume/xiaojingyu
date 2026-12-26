// 独立工作台 /app：零敏感数据的静态外壳 + 受控制台强鉴权的 /api/standalone/*。
import fs from 'node:fs';
import path from 'node:path';
import { CONSOLE_SECURITY_HEADERS } from './auth.js';
import { isStandaloneShell } from './policy.js';
import { buildStandaloneProviderRouter, createStandaloneLlmContext } from './standalone-llm-ctx.js';
import { createWorkspaceRpcHost } from '../integrations/dsh/whale-workspace/lib/index.js';

const STANDALONE_MANIFEST = Object.freeze({
  name: '小鲸鱼',
  short_name: '小鲸鱼',
  start_url: '/app',
  display: 'standalone',
  icons: [
    Object.freeze({ src: '/live-assets/whale-pixel-idle.png', sizes: '192x192', type: 'image/png' }),
  ],
});

const APP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#07111f">
<title>小鲸鱼</title>
<link rel="manifest" href="/app/manifest.json">
<!-- 同步 html 背景为 #07111f（标准模式）/ #f2f7fd（简约模式），匹配 .wh-winbar 消除首屏闪白 -->
<style>html,body{margin:0;height:100%;background:#07111f;}#root{height:100%;}html[data-wh-winbar]{background:#07111f;--dsh-frame-chrome-top:34px;}html[data-wh-winbar] body{display:flex;flex-direction:column;height:100%;overflow:hidden;}html[data-wh-winbar] #root{flex:1;min-height:0;height:auto;}html[data-wh-winbar] .wh-standalone-unlock{top:34px!important;}html[data-wh-winbar="standard"],html[data-wh-winbar="standard"] body{background:#07111f;}html[data-wh-winbar="minimal"],html[data-wh-winbar="minimal"] body{background:#f2f7fd;}.wh-winbar{position:relative;z-index:200;flex:0 0 34px;height:34px;display:flex;align-items:center;justify-content:space-between;box-sizing:border-box;user-select:none;-webkit-user-select:none;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:12px;transition:background .18s ease,color .18s ease,border-color .18s ease;}.wh-winbar[data-theme="standard"]{background:linear-gradient(90deg,#07111f 0%,#0b1930 55%,#07111f 100%);border-bottom:1px solid rgba(126,200,255,0.14);color:#dbe9ff;}.wh-winbar[data-theme="minimal"]{background:#edf4fc;border-bottom:1px solid #d4e4f6;color:#1b2d42;}.wh-winbar-brand{display:flex;align-items:center;gap:8px;padding:0 12px;font-weight:600;letter-spacing:.02em;white-space:nowrap;flex:0 0 auto;user-select:none;-webkit-user-select:none;}.wh-winbar-drag{flex:1 1 auto;height:100%;min-width:24px;}.wh-winbar-controls{display:flex;align-items:stretch;height:100%;flex:0 0 auto;}.wh-winbar-btn{width:46px;height:34px;border:0;margin:0;padding:0;background:transparent;color:inherit;display:inline-flex;align-items:center;justify-content:center;cursor:default;outline:none;transition:background .12s ease,color .12s ease;}.wh-winbar[data-theme="standard"] .wh-winbar-btn:hover{background:rgba(126,200,255,0.14);}.wh-winbar[data-theme="minimal"] .wh-winbar-btn:hover{background:rgba(43,114,194,0.10);}.wh-winbar[data-theme="standard"] .wh-winbar-btn:focus-visible,.wh-winbar[data-theme="minimal"] .wh-winbar-btn:focus-visible{box-shadow:inset 0 0 0 1px currentColor;}.wh-winbar .wh-winbar-btn--close:hover{background:#e81123;color:#fff;}</style>
</head>
<body>
<div id="root" class="wh-workspace" lang="zh-CN"></div>
<script src="/app/host-bridge.js"></script>
<script src="/app/client.js"></script>
</body>
</html>`;

// 极简安全 Service Worker：只预缓存静态外壳；非 GET、跨源、/api/* 或带 ? 查询串的请求一律跳过。
const STANDALONE_SW_JS = `/* 小鲸鱼独立工作台 Service Worker：只缓存静态外壳，绝不缓存 API 数据或令牌。 */
const CACHE_NAME = 'whale-standalone-shell-v1';
const SHELL_ASSETS = ['/app', '/app/manifest.json', '/live-assets/whale-pixel-idle.png'];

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
  if (req.url.indexOf('?') !== -1) return;
  if (SHELL_ASSETS.indexOf(route) === -1) return;
  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => undefined);
      }
      return res;
    }).catch(() => caches.match(req).then((cached) => cached || caches.match('/app')))
  );
});
`;

// 浏览器端极薄宿主：令牌仅保存在闭包内存，不写任何持久化位置，也不进入 URL。
const HOST_BRIDGE_JS = `/* 小鲸鱼独立工作台宿主桥：访问令牌仅保存在闭包内存。 */
(function () {
  'use strict';
  let consoleToken = '';
  let moduleEntry = null;
  let unlocked = false;
  let mounted = false;
  let overlay = null;
  let overlayInput = null;
  let overlayError = null;
  let overlayButton = null;
  let busy = false;
  let portraitsReady = null;
  let winbar = null;
  let winbarObserver = null;

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i += 1) {
        node.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return node;
  }

  function createWhaleIcon() {
    const svg = svgEl('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' });
    svg.append(
      svgEl('path', {
        d: 'M2.2 8.8c0-2.6 2.2-4.6 5.1-4.6 2.4 0 4.3 1.4 4.8 3.4l1.7-1.1c.2 1.2-.1 2.2-1 2.9.2.3.7.7 1 .8-.8.5-1.7.6-2.4.2-.8 1.5-2.5 2.4-4.5 2.4-2.6 0-4.7-1.7-4.7-4z',
        fill: '#5cc8ff',
        opacity: '0.92',
      }),
      svgEl('circle', { cx: 6, cy: 8.2, r: 0.9, fill: '#07111f' }),
      svgEl('path', { d: 'M5.2 11.4c1 .5 2.4.5 3.6 0', stroke: '#dbe9ff', 'stroke-width': 0.9, 'stroke-linecap': 'round', opacity: '0.7' })
    );
    return svg;
  }

  function createMinIcon() {
    const svg = svgEl('svg', { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', 'aria-hidden': 'true' });
    svg.append(svgEl('path', { d: 'M1 5h8', stroke: 'currentColor', 'stroke-width': 1 }));
    return svg;
  }

  function createMaxIcon(maximized) {
    const svg = svgEl('svg', { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', 'aria-hidden': 'true' });
    if (maximized) {
      svg.append(
        svgEl('rect', { x: 1.5, y: 3, width: 5.5, height: 5.5, stroke: 'currentColor', 'stroke-width': 1 }),
        svgEl('path', { d: 'M3.5 3V1.5h5v5H7', stroke: 'currentColor', 'stroke-width': 1 })
      );
    } else {
      svg.append(svgEl('rect', { x: 1.5, y: 1.5, width: 7, height: 7, stroke: 'currentColor', 'stroke-width': 1 }));
    }
    return svg;
  }

  function createCloseIcon() {
    const svg = svgEl('svg', { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', 'aria-hidden': 'true' });
    svg.append(svgEl('path', { d: 'M1.5 1.5l7 7M8.5 1.5l-7 7', stroke: 'currentColor', 'stroke-width': 1.1, 'stroke-linecap': 'round' }));
    return svg;
  }

  function isInsideButton(target) {
    return Boolean(target && typeof target.closest === 'function' && target.closest('button'));
  }

  function syncWinbarTheme(bar) {
    const target = bar || winbar;
    if (!target) return;
    const rootEl = document.getElementById('root');
    const raw = rootEl ? rootEl.getAttribute('data-appearance') : '';
    const theme = raw === 'minimal' ? 'minimal' : 'standard';
    target.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-wh-winbar', theme);
    const bg = theme === 'minimal' ? '#f2f7fd' : '#07111f';
    document.documentElement.style.background = bg;
    if (document.body) document.body.style.background = bg;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
  }

  function mountTauriWinbar() {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== 'function') return null;
    const existing = document.querySelector('.wh-winbar');
    if (existing) {
      winbar = existing;
      syncWinbarTheme(existing);
      return existing;
    }
    const bar = make('header', 'wh-winbar');
    bar.setAttribute('data-tauri-drag-region', '');
    bar.setAttribute('data-theme', 'standard');

    const brand = make('div', 'wh-winbar-brand');
    brand.setAttribute('data-tauri-drag-region', '');
    brand.append(createWhaleIcon(), make('span', 'wh-winbar-title', '小鲸鱼'));

    const drag = make('div', 'wh-winbar-drag');
    drag.setAttribute('data-tauri-drag-region', '');

    const controls = make('div', 'wh-winbar-controls');

    const minBtn = make('button', 'wh-winbar-btn wh-winbar-btn--min');
    minBtn.type = 'button';
    minBtn.setAttribute('aria-label', '最小化');
    minBtn.setAttribute('title', '最小化');
    minBtn.append(createMinIcon());
    minBtn.addEventListener('click', function () {
      internals.invoke('window_control', { action: 'minimize' }).catch(function () {});
    });

    const maxBtn = make('button', 'wh-winbar-btn wh-winbar-btn--max');
    maxBtn.type = 'button';
    maxBtn.setAttribute('aria-label', '最大化');
    maxBtn.setAttribute('title', '最大化');
    maxBtn.append(createMaxIcon(false));

    function updateMaxState(maximized) {
      if (typeof maximized !== 'boolean') return;
      maxBtn.setAttribute('aria-label', maximized ? '还原' : '最大化');
      maxBtn.setAttribute('title', maximized ? '还原' : '最大化');
      maxBtn.replaceChildren(createMaxIcon(maximized));
    }

    function toggleMaximize() {
      internals.invoke('window_control', { action: 'toggle-maximize' })
        .then(updateMaxState)
        .catch(function () {});
    }

    maxBtn.addEventListener('click', toggleMaximize);

    const closeBtn = make('button', 'wh-winbar-btn wh-winbar-btn--close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '隐藏到托盘');
    closeBtn.setAttribute('title', '隐藏到托盘');
    closeBtn.append(createCloseIcon());
    closeBtn.addEventListener('click', function () {
      internals.invoke('window_control', { action: 'hide' }).catch(function () {});
    });

    controls.append(minBtn, maxBtn, closeBtn);
    bar.append(brand, drag, controls);

    bar.addEventListener('mousedown', function (event) {
      if (event.button !== 0 || isInsideButton(event.target)) return;
      event.preventDefault();
      internals.invoke('window_control', { action: 'drag' }).catch(function () {});
    });
    bar.addEventListener('dblclick', function (event) {
      if (isInsideButton(event.target)) return;
      toggleMaximize();
    });

    const rootEl = document.getElementById('root');
    if (document.body) {
      document.body.style.display = 'flex';
      document.body.style.flexDirection = 'column';
      document.body.style.height = '100%';
      document.body.style.overflow = 'hidden';
      document.body.insertBefore(bar, document.body.firstChild);
    }
    if (rootEl) {
      rootEl.style.flex = '1';
      rootEl.style.minHeight = '0';
      if (typeof MutationObserver === 'function' && !winbarObserver) {
        winbarObserver = new MutationObserver(function () { syncWinbarTheme(bar); });
        winbarObserver.observe(rootEl, { attributes: true, attributeFilter: ['data-appearance'] });
      }
    }
    winbar = bar;
    syncWinbarTheme(bar);
    return bar;
  }

  function buildOverlay() {
    if (overlay) return overlay;
    const mask = make('div', 'wh-standalone-unlock');
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.setAttribute('aria-label', '输入访问令牌');
    mask.style.cssText = [
      'position:fixed', 'top:' + (winbar ? '34px' : '0'), 'right:0', 'bottom:0', 'left:0',
      'z-index:1000', 'display:flex', 'align-items:center', 'justify-content:center',
      'padding:24px', 'background:rgba(11,18,32,.72)', 'backdrop-filter:blur(8px)',
      'font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif', 'color:#e6edf7'
    ].join(';');
    const card = make('div', 'wh-standalone-unlock-card');
    card.style.cssText = [
      'width:min(360px,100%)', 'box-sizing:border-box', 'padding:24px', 'border-radius:18px',
      'background:#101a2e', 'border:1px solid #223250', 'box-shadow:0 18px 48px rgba(0,0,0,.45)'
    ].join(';');
    const title = make('h1', '', '小鲸鱼');
    title.style.cssText = 'margin:0 0 6px;font-size:20px;color:#7dd3fc;';
    const subtitle = make('p', '', '输入访问令牌');
    subtitle.style.cssText = 'margin:0 0 16px;font-size:14px;color:#8ea3c4;';
    const form = make('form', 'wh-standalone-unlock-form');
    const label = make('label', '', '访问令牌');
    label.setAttribute('for', 'wh-standalone-token');
    label.style.cssText = 'display:block;margin-bottom:6px;font-size:13px;color:#e6edf7;';
    const input = make('input', '');
    input.id = 'wh-standalone-token';
    input.type = 'password';
    input.placeholder = '请输入访问令牌';
    input.autocomplete = 'off';
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('aria-label', '访问令牌');
    input.style.cssText = [
      'display:block', 'width:100%', 'box-sizing:border-box', 'height:44px', 'padding:0 12px', 'border-radius:10px',
      'border:1px solid #223250', 'background:#0b1220', 'color:#e6edf7', 'font-size:16px', 'outline:none'
    ].join(';');
    const button = make('button', '', '解锁');
    button.type = 'submit';
    button.style.cssText = [
      'width:100%', 'min-height:44px', 'margin-top:12px', 'border-radius:10px', 'border:1px solid rgba(92,200,255,.55)',
      'background:#173a5c', 'color:#7dd3fc', 'font-size:14px', 'font-weight:600', 'cursor:pointer'
    ].join(';');
    const error = make('p', 'wh-standalone-unlock-error', '');
    error.setAttribute('role', 'alert');
    error.setAttribute('aria-live', 'polite');
    error.style.cssText = 'min-height:20px;margin:10px 0 0;font-size:13px;color:#f87171;';
    form.append(label, input, button, error);
    const hint = make('p', '', '桌面端通常自动解锁；本机令牌位于配置目录 state/console-token 或 config.json 的 consoleToken。');
    hint.style.cssText = 'margin:12px 0 0;font-size:12px;line-height:1.5;color:#7f93b2;';
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (busy) return;
      const value = input.value.trim();
      if (!value) {
        error.textContent = '请输入访问令牌';
        input.focus();
        return;
      }
      void unlock(value);
    });
    card.append(title, subtitle, form, hint);
    mask.append(card);
    overlay = mask;
    overlayInput = input;
    overlayError = error;
    overlayButton = button;
    return overlay;
  }

  function focusAndSelectToken() {
    if (!overlayInput) return;
    overlayInput.focus();
    try { if (typeof overlayInput.select === 'function') overlayInput.select(); } catch (err) {}
  }

  function showUnlock(message) {
    unlocked = false;
    const mask = buildOverlay();
    if (!mask.isConnected) document.body.append(mask);
    if (overlayError) overlayError.textContent = message || '';
    focusAndSelectToken();
  }

  function hideUnlock() {
    if (overlay && overlay.isConnected) overlay.remove();
    if (overlayInput) overlayInput.value = '';
    if (overlayError) overlayError.textContent = '';
  }

  function setBusy(value) {
    busy = value;
    if (!overlayButton) return;
    overlayButton.disabled = value;
    overlayButton.textContent = value ? '验证中…' : '解锁';
  }

  function fetchInfo() {
    const headers = consoleToken ? { 'x-console-token': consoleToken } : {};
    return fetch('/api/standalone/info', { headers: headers, cache: 'no-store' });
  }

  function failure(code) {
    return { ok: false, error: { code: code, message: code, details: {} } };
  }

  async function postRpc(endpoint, payload, signal) {
    let res;
    try {
      res = await fetch('/api/standalone/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(consoleToken ? { 'x-console-token': consoleToken } : {}) },
        body: JSON.stringify({ endpoint: endpoint, payload: payload === undefined ? {} : payload }),
        signal: signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return failure('unavailable');
    }
    if (res.status === 401) {
      consoleToken = '';
      showUnlock('访问令牌已失效，请重新输入');
      return failure('unauthorized');
    }
    try {
      return await res.json();
    } catch (err) {
      return failure('bad-response');
    }
  }

  function mountApp() {
    if (mounted || !unlocked || !moduleEntry) return;
    const rootEl = document.getElementById('root');
    if (!rootEl) return;
    const slots = new Map();
    const ReactShim = {
      useRef: function () { return { current: rootEl }; },
      createElement: function () { return null; },
      useEffect: function (fn) { return fn(); },
    };
    const host = {
      standalone: true,
      slots: {
        inject: function (_, fn) { return fn(); },
        register: function (record, component) { slots.set(record.name, [record, component]); },
      },
      connection: {
        isLoopback: true,
        generation: {
          getSnapshot: function () { return { id: 'standalone-1' }; },
          subscribe: function () { return function () {}; },
        },
        rpc: {
          call: function (_, endpoint, payload, signal) { return postRpc(endpoint, payload, signal); },
        },
      },
      layout: {
        selectPanel: function () {},
        panelInfo: { getSnapshot: function () { return { activePanelId: 'whale-workspace' }; } },
      },
      openSnowlumaWebui: async function (url) {
        var target = typeof url === 'string' ? url.trim() : '';
        if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d{1,5}\\/?$/.test(target)) {
          return { ok: false, mode: 'invalid', error: '仅允许打开本机回环 SnowLuma 地址' };
        }
        var parsedPort = Number(target.split(':')[2].replace(/\\/$/, ''));
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          return { ok: false, mode: 'invalid', error: '仅允许打开有效端口的本机回环 SnowLuma 地址' };
        }
        var internals = window.__TAURI_INTERNALS__;
        if (internals && typeof internals.invoke === 'function') {
          try {
            var opened = await internals.invoke('open_snowluma_webui', { url: target });
            return { ok: true, mode: 'tauri', url: opened || target };
          } catch (err) {
            return { ok: false, mode: 'tauri', error: String((err && err.message) || err || '打开窗口失败') };
          }
        }
        return { ok: false, mode: 'browser', url: target };
      },
    };
    try {
      const api = moduleEntry.factory(function () { return ReactShim; });
      api.apply(host);
      const main = slots.get('main');
      if (!main) throw new Error('main-slot-missing');
      main[1](main[0].inject());
      syncWinbarTheme(winbar);
      mounted = true;
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('standalone workspace mount failed', err);
      const rootNode = document.getElementById('root');
      if (rootNode) {
        rootNode.replaceChildren();
        const box = make('p', '', '工作台加载失败，请刷新页面重试。');
        box.style.cssText = 'padding:24px;color:#f87171;font-family:system-ui,sans-serif;';
        rootNode.append(box);
      }
    }
  }

  window.__ModuleLoader__ = {
    load: function (entry) {
      if (!entry || entry.id !== 'whale-workspace') return;
      moduleEntry = entry;
      mountApp();
    },
  };

  async function loadPortraits() {
    window.__WHALE_PORTRAITS__ = window.__WHALE_PORTRAITS__ || {};
    try {
      const res = await fetch('/app/portraits.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('portraits-unavailable');
      const data = await res.json();
      window.__WHALE_PORTRAITS__ = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (err) {
      window.__WHALE_PORTRAITS__ = {};
    }
  }

  async function takeLaunchToken() {
    try {
      const internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === 'function') {
        const token = await internals.invoke('take_launch_token');
        if (typeof token === 'string' && token) consoleToken = token;
      }
    } catch (err) {}
  }

  async function enterApp(info) {
    if (portraitsReady) await portraitsReady;
    window.__WHALE_STANDALONE_INFO__ = info || {};
    setBusy(false);
    unlocked = true;
    hideUnlock();
    mountApp();
  }

  async function unlock(token) {
    consoleToken = token;
    setBusy(true);
    if (overlayError) overlayError.textContent = '';
    try {
      const res = await fetchInfo();
      if (res.status === 401) {
        consoleToken = '';
        setBusy(false);
        if (overlayError) overlayError.textContent = '访问令牌不正确，请重试';
        focusAndSelectToken();
        return;
      }
      if (!res.ok) {
        consoleToken = '';
        setBusy(false);
        if (overlayError) overlayError.textContent = '登录失败，请稍后重试';
        focusAndSelectToken();
        return;
      }
      const info = await res.json().catch(function () { return {}; });
      await enterApp(info);
    } catch (err) {
      consoleToken = '';
      setBusy(false);
      if (overlayError) overlayError.textContent = '无法连接服务，请确认桥接已启动';
      focusAndSelectToken();
    }
  }

  async function boot() {
    mountTauriWinbar();
    window.__WHALE_PORTRAITS__ = window.__WHALE_PORTRAITS__ || {};
    portraitsReady = loadPortraits();
    await takeLaunchToken();
    try {
      const res = await fetchInfo();
      if (res.ok) {
        const info = await res.json().catch(function () { return {}; });
        await enterApp(info);
        return;
      }
      if (res.status === 401) {
        consoleToken = '';
        showUnlock('');
        return;
      }
      consoleToken = '';
      showUnlock('无法连接服务，请稍后重试');
    } catch (err) {
      consoleToken = '';
      showUnlock('无法连接服务，请确认桥接已启动');
    }
  }

  if (window.isSecureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/app/sw.js', { scope: '/app' }).catch(function () {});
  }
  void boot();
})();
`;

const PORTRAIT_KEYS = ['face', 'hero', 'thinking'];
const PORTRAIT_PATTERN = /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]+=*$/u;
const RPC_ENDPOINTS = new Set(['snapshot', 'tasks', 'desktop', 'console', 'consoleImage']);
const RPC_DEFAULT_BODY_LIMIT = 256 * 1024;
const RPC_CONSOLE_BODY_LIMIT = 3.5 * 1024 * 1024;

function staticHeaders(headers, extra = {}) {
  return {
    ...CONSOLE_SECURITY_HEADERS,
    ...(headers && typeof headers === 'object' ? headers : {}),
    ...extra,
  };
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  return Object.getPrototypeOf(proto) === null && proto.constructor?.name === 'Object';
}

function normalizeActiveSelection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  if (source !== 'dsh' && source !== 'provider') return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!provider || !model) return null;
  const reasoningEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : '';
  return { source, provider, model, reasoningEffort };
}

function resolveActiveSelection({ cfg, providers, dshProvider }) {
  const config = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  let dshDesc = {};
  try {
    const described = typeof dshProvider?.describe === 'function' ? dshProvider.describe() : null;
    if (described && typeof described === 'object' && !Array.isArray(described)) dshDesc = described;
  } catch { /* ignore */ }
  const dshReady = dshDesc.configured === true;
  const dshProviderName = String(config?.dsh?.provider || 'deepseek-account').trim() || 'deepseek-account';
  const dshModel = String(config?.dsh?.model || dshDesc.defaultModel || 'deepseek-flash').trim() || 'deepseek-flash';
  const dshEffort = String(config?.dsh?.reasoningEffort || 'low').trim() || 'low';
  const list = (Array.isArray(providers) ? providers : [])
    .filter((provider) => provider && provider.id !== 'dsh' && provider.kind !== 'dsh');
  const explicit = normalizeActiveSelection(config.standaloneModel);
  if (explicit) {
    if (explicit.source === 'dsh' && !explicit.reasoningEffort) {
      return { ...explicit, reasoningEffort: dshEffort };
    }
    return explicit;
  }
  const cfgHasHints = Boolean(config && typeof config === 'object' && (
    Object.hasOwn(config, 'dsh') || Object.hasOwn(config, 'standaloneModel') ||
    Object.hasOwn(config, 'providers') || Object.hasOwn(config, 'standaloneOllama')
  ));
  if (!dshReady && !cfgHasHints) return undefined;
  const configured = list.find((provider) => provider?.configured === true);
  if (configured) {
    return {
      source: 'provider',
      provider: String(configured.id || ''),
      model: String(configured.defaultModel || (Array.isArray(configured.models) ? configured.models[0] : '') || ''),
      reasoningEffort: '',
    };
  }
  if (dshReady) {
    return { source: 'dsh', provider: dshProviderName, model: dshModel, reasoningEffort: dshEffort };
  }
  if (list.length > 0) {
    const first = list[0];
    return {
      source: 'provider',
      provider: String(first.id || ''),
      model: String(first.defaultModel || (Array.isArray(first.models) ? first.models[0] : '') || ''),
      reasoningEffort: '',
    };
  }
  return { source: 'none', provider: '', model: '', reasoningEffort: '' };
}

function failure(code, message = code, details = {}) {
  return { ok: false, error: { code, message, details } };
}

export function createStandaloneAppHandler({
  root,
  stateDir,
  getPort,
  getCfg,
  getAuthRequired,
  getRouter,
  router,
  portraitsPath,
  fetchImpl,
  dshProvider,
} = {}) {
  const rootDir = typeof root === 'string' && root ? root : process.cwd();
  const pubClientPath = path.join(rootDir, 'integrations', 'dsh', 'whale-workspace', 'lib', 'client.js');
  const privClientPath = path.join(rootDir, 'plugins', 'whale-workspace', 'lib', 'client.js');
  const resolveClientPath = () => (fs.existsSync(pubClientPath) ? pubClientPath : privClientPath);
  const callGetCfg = typeof getCfg === 'function' ? getCfg : () => ({});
  const callGetAuthRequired = typeof getAuthRequired === 'function' ? getAuthRequired : () => false;
  const callGetPort = typeof getPort === 'function' ? getPort : () => undefined;
  const peerController = new AbortController();
  const peer = { principal: { kind: 'owner' }, signal: peerController.signal };
  const resolvedStateDir = stateDir || path.join(rootDir, 'state');
  let host = null;
  let cachedRouter = null;
  let cachedRouterKey = null;
  let hasCachedRouter = false;

  function activeRouter() {
    if (typeof getRouter === 'function') return getRouter();
    if (router && typeof router === 'object') return router;
    const cfg = callGetCfg() ?? {};
    let key = null;
    try { key = JSON.stringify(cfg); } catch {}
    if (!hasCachedRouter || key === null || key !== cachedRouterKey) {
      cachedRouter = buildStandaloneProviderRouter({ cfg, stateDir: resolvedStateDir, dshProvider, fetchImpl });
      cachedRouterKey = key;
      hasCachedRouter = true;
    }
    return cachedRouter;
  }

  function resetRouter() {
    cachedRouter = null;
    cachedRouterKey = null;
    hasCachedRouter = false;
  }

  function readPortraits() {
    const file = typeof portraitsPath === 'string' && portraitsPath
      ? portraitsPath
      : process.env.XIAOJINGYU_PORTRAITS_FILE;
    if (!file) return {};
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const safe = {};
    for (const key of PORTRAIT_KEYS) {
      const value = parsed[key];
      if (typeof value === 'string' && PORTRAIT_PATTERN.test(value)) safe[key] = value;
    }
    return safe;
  }

  function ensureHost() {
    if (host) return host;
    const ctx = createStandaloneLlmContext({ getRouter: activeRouter });
    if (!ctx.connection) ctx.connection = { isLoopback: true };
    host = createWorkspaceRpcHost(ctx, {
      bridgeRoot: rootDir,
      ...(stateDir !== undefined ? { stateDir } : {}),
      consolePort: callGetPort(),
    });
    return host;
  }

  function dispose() {
    try { peerController.abort(); } catch {}
    try { host?.dispose(); } catch {}
  }

  async function handle({ req, res, url, headers, readBody, sendJson } = {}) {
    const method = req?.method;
    const pathname = url?.pathname ?? '';

    if (isStandaloneShell(method, pathname)) {
      if (pathname === '/app') {
        const appHeaders = staticHeaders(headers, {
          'content-type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `${CONSOLE_SECURITY_HEADERS['Content-Security-Policy']}; frame-src http://127.0.0.1:*`,
        });
        for (const key of Object.keys(appHeaders)) {
          if (key !== 'Content-Security-Policy' && key.toLowerCase() === 'content-security-policy') {
            delete appHeaders[key];
          }
        }
        res.writeHead(200, appHeaders);
        res.end(APP_HTML);
        return true;
      }
      if (pathname === '/app/manifest.json') {
        res.writeHead(200, staticHeaders(headers, { 'content-type': 'application/manifest+json; charset=utf-8' }));
        res.end(JSON.stringify(STANDALONE_MANIFEST));
        return true;
      }
      if (pathname === '/app/sw.js') {
        res.writeHead(200, staticHeaders(headers, {
          'content-type': 'application/javascript; charset=utf-8',
          'service-worker-allowed': '/app',
        }));
        res.end(STANDALONE_SW_JS);
        return true;
      }
      if (pathname === '/app/host-bridge.js') {
        res.writeHead(200, staticHeaders(headers, { 'content-type': 'application/javascript; charset=utf-8' }));
        res.end(HOST_BRIDGE_JS);
        return true;
      }
      if (pathname === '/app/client.js') {
        let body;
        try {
          body = fs.readFileSync(resolveClientPath());
        } catch {
          res.writeHead(404, staticHeaders(headers, { 'content-type': 'text/plain; charset=utf-8' }));
          res.end('客户端脚本缺失');
          return true;
        }
        res.writeHead(200, staticHeaders(headers, { 'content-type': 'application/javascript; charset=utf-8' }));
        res.end(body);
        return true;
      }
      if (pathname === '/app/portraits.json') {
        res.writeHead(200, staticHeaders(headers, { 'content-type': 'application/json; charset=utf-8' }));
        res.end(JSON.stringify(readPortraits()));
        return true;
      }
      return true;
    }

    if (pathname === '/api/standalone/info') {
      if (method !== 'GET') return false;
      const cfg = callGetCfg() ?? {};
      let providers = [];
      try { providers = activeRouter()?.list?.() ?? []; } catch { providers = []; }
      const portraits = readPortraits();
      const payload = {
        ok: true,
        mode: 'standalone',
        authRequired: Boolean(callGetAuthRequired()),
        providers,
        hasPortraits: Object.keys(portraits).length > 0,
        appearanceMode: cfg?.ui?.appearanceMode === 'minimal' ? 'minimal' : 'standard',
      };
      const activeSelection = resolveActiveSelection({ cfg, providers, dshProvider });
      if (activeSelection !== undefined) payload.activeSelection = activeSelection;
      sendJson(payload);
      return true;
    }

    if (pathname === '/api/standalone/rpc') {
      if (method !== 'POST') return false;
      let body;
      try {
        // 先按统一上限读取以确定 endpoint；解析后对非 console 再执行 256KB 硬上限。
        body = await readBody(RPC_CONSOLE_BODY_LIMIT);
      } catch (error) {
        const status = Number(error?.statusCode) || 400;
        const code = status === 413 ? 'too-large' : 'bad-request';
        sendJson(failure(code, typeof error?.message === 'string' ? error.message : code), status);
        return true;
      }
      if (!isPlainObject(body)) {
        sendJson(failure('bad-request'), 400);
        return true;
      }
      const { endpoint, payload } = body;
      if (typeof endpoint !== 'string' || !RPC_ENDPOINTS.has(endpoint) || !isPlainObject(payload)) {
        sendJson(failure('bad-request'), 400);
        return true;
      }
      if (endpoint !== 'console') {
        let serializedBytes = 0;
        try {
          serializedBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
        } catch {
          sendJson(failure('bad-request'), 400);
          return true;
        }
        const declared = Number(req?.headers?.['content-length']);
        if ((Number.isFinite(declared) && declared > RPC_DEFAULT_BODY_LIMIT) || serializedBytes > RPC_DEFAULT_BODY_LIMIT) {
          sendJson(failure('too-large', '请求体过大（超过 256KB）'), 413);
          return true;
        }
      }
      // 请求级取消：浏览器切页/关闭触发 fetch abort 时即时中止服务端 tasks 轮询，
      // 但不 abort 连接级 peerController（peer.signal 保持恒定以维系连接内 view 授权）。
      const reqController = new AbortController();
      const onReqAbort = () => { try { reqController.abort(); } catch {} };
      const onReqClose = () => { if (!req?.complete || !res?.writableEnded) onReqAbort(); };
      const onResClose = () => { if (!res?.writableEnded) onReqAbort(); };
      req?.on?.('aborted', onReqAbort);
      req?.on?.('close', onReqClose);
      res?.on?.('close', onResClose);
      const rpcSignal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([peerController.signal, reqController.signal])
        : reqController.signal;
      let result;
      try {
        result = await ensureHost().handle(endpoint, payload, rpcSignal, peer);
      } catch {
        result = failure('unavailable');
      } finally {
        try { req?.removeListener?.('aborted', onReqAbort); } catch {}
        try { req?.removeListener?.('close', onReqClose); } catch {}
        try { res?.removeListener?.('close', onResClose); } catch {}
      }
      if (res?.writableEnded || res?.destroyed) return true;
      sendJson(result, 200);
      return true;
    }

    return false;
  }

  return { handle, dispose, resetRouter, activeRouter };
}
