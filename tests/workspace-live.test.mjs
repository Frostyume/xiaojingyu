import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeLiveFixture } from './live-ui-fixture.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');

// 页面只在离线浏览器里渲染：React 用最小替身，宿主 RPC 由本测试回答，不触碰真实桥接。
async function openLive(t) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(live => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const reply = { ok: true, value: {
      state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(), remainingMs: 30000, receive: 'ok', dsh: false,
      writable: true, storage: true, consolePort: 18080, volatileResult: true,
      delegations: { enabled: true, active: 2, awaiting: 0, paused: 0, blocked: 0, completedToday: 1,
        agenda: { at: Date.now(), today: { events: 2, reminders: 1, overlaps: 1 },
          tomorrow: { events: 0, reminders: 1, overlaps: 0 } } },
    } };
    window.paths = [];
    const rpc = { call: (_, method, body) => {
      if (method === 'console') {
        const target = String(body?.path || '');
        window.paths.push(target);
        if (target.startsWith('/api/live/snapshot')) return Promise.resolve({ ok: true, value: { status: 200, json: live } });
        return Promise.resolve({ ok: true, value: { status: 200, json: { ok: true } } });
      }
      if (method === 'consoleImage') return Promise.resolve({ ok: true, value: { status: 200, dataUrl: '' } });
      if (method === 'desktop') return Promise.resolve({ ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) } });
      return Promise.resolve(reply);
    } };
    const entry = window.loaded.get('whale-workspace');
    const api = entry.factory(() => ({
      useRef: () => ({ current: rootEl }),
      createElement: () => null,
      useEffect: fn => { window.dispose = fn(); return window.dispose; },
    }));
    api.apply({
      slots: { inject: (_, fn) => fn(), register: (record, component) => modules.set(record.name, [record, component]) },
      connection: { isLoopback: true, generation: 1, rpc },
      layout: { selectPanel() {} },
    });
    const [record, component] = modules.get('main');
    component(record.inject());
  }, makeLiveFixture());
  const open = async name => {
    const target = page.locator('button[aria-label="' + name + '"]');
    if (!(await target.isVisible())) await page.locator('.wh-pop summary').first().click();
    await target.click();
  };
  return { page, open, errors };
}

test('live page polls on its own and renders the fixture without a manual refresh', async t => {
  const live = await openLive(t);
  if (!live) return t.skip('需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
  const { page, open, errors } = live;
  await open('实时状态');
  await page.locator('.wh-live .wh-panel').first().waitFor({ state: 'visible' });
  assert.match(await page.locator('.wh-live-status').first().innerText(), /^实时状态 · \d{2}:\d{2}:\d{2} · 每 1\.5 秒刷新$/);
  assert.ok(await page.locator('.wh-live .wh-panel').count() >= 10);
  const text = await page.locator('.wh-live').innerText();
  for (const expected of ['小鲸鱼', '开心', 'DSH · 就绪', '夜间静默 23:30–08:00']) assert.ok(text.includes(expected), expected);
  const before = await page.evaluate(() => window.paths.length);
  await page.waitForFunction(count => window.paths.length > count, before);
  const paths = await page.evaluate(() => window.paths);
  assert.ok(paths.length > 0 && paths.every(item => item.startsWith('/api/')), paths.join(' '));
  assert.deepEqual(errors, []);
});

test('center page renders on first navigation and keeps its thirteen views', async t => {
  const live = await openLive(t);
  if (!live) return t.skip('需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
  const { page, open, errors } = live;
  await open('运行中心');
  await page.locator('.wh-center .wh-panel').first().waitFor({ state: 'visible' });
  assert.match(await page.locator('.wh-center .wh-live-status').first().innerText(), /^运行总览 · /);
  assert.deepEqual(await page.locator('.wh-center > .wh-chips > button').allInnerTexts(),
    ['运行总览', '功能控制', '会话与审批', '人格与角色', '群聊剧场', '群聊洞察', '资源库', '黑话词库',
      '令牌与花费', '访问与安全', '调试与运维', '可靠性与配置', '工具参考']);
  for (const label of ['可靠性与配置', '访问与安全', '调试与运维', '令牌与花费']) {
    await page.locator('.wh-center > .wh-chips > button', { hasText: label }).click();
    await page.locator('.wh-center .wh-panel').first().waitFor({ state: 'visible' });
    assert.match(await page.locator('.wh-center .wh-live-status').first().innerText(), new RegExp('^' + label + ' · '));
  }
  assert.deepEqual(errors, []);
});
