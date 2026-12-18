import fs from 'node:fs';
import { makeLiveFixture } from './live-ui-fixture.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');

// Shared offline browser harness for the 运行中心 / 实时状态 pages.
// React is a minimal stand-in and the host RPC is answered by `route`, which runs in Node.
// Nothing here touches a real bridge, a real token or the network.
//
//   const ui = await openCenter(t, { route: (method, path, body) => ({ status: 200, json: { ok: true } }) });
//   if (!ui) return t.skip('需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
//   await ui.view('群聊剧场');            // open the center page and select a view tab
//   ui.calls                               // every console RPC as { method, path, body }
//   await ui.waitForCall(c => c.path === '/api/x')
//
// `route` may return undefined (→ 200 {ok:true}), `{ status, json }`, or throw `{ code: 'timeout' }`-like errors
// by returning `{ error: 'timeout' }` (the host's ownFailure codes).
export async function openCenter(t, { route, live = makeLiveFixture(), width = 1280, height = 900 } = {}) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  const calls = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.exposeFunction('__consoleRoute', async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith('/api/live/snapshot')) return { status: 200, json: live };
    let result;
    try { result = route ? await route(method, path, body) : undefined; } catch (error) { return { error: String(error?.code || error?.message || 'failed') }; }
    if (result && result.error) return { error: String(result.error) };
    return result ?? { status: 200, json: { ok: true } };
  });
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(() => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const reply = { ok: true, value: {
      state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(), remainingMs: 30000, receive: 'ok', dsh: false,
      writable: true, storage: true, consolePort: 18080, volatileResult: true,
      delegations: { enabled: true, active: 2, awaiting: 0, paused: 0, blocked: 0, completedToday: 1,
        agenda: { at: Date.now(), today: { events: 2, reminders: 1, overlaps: 1 },
          tomorrow: { events: 0, reminders: 1, overlaps: 0 } } },
    } };
    const rpc = { call: async (_, method, body) => {
      if (method === 'console') {
        const answer = await window.__consoleRoute(String(body?.method || ''), String(body?.path || ''), body?.body);
        if (answer.error) return { ok: false, error: { code: answer.error } };
        return { ok: true, value: { status: answer.status ?? 200, json: answer.json ?? {} } };
      }
      if (method === 'consoleImage') return { ok: true, value: { status: 200, dataUrl: '' } };
      if (method === 'desktop') return { ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) } };
      return reply;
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
  });
  const open = async name => {
    const target = page.locator('button[aria-label="' + name + '"]');
    if (!(await target.isVisible())) await page.locator('.wh-pop summary').first().click();
    await target.click();
  };
  const view = async label => {
    if (!(await page.locator('.wh-center').count())) await open('运行中心');
    await page.locator('.wh-center .wh-panel, .wh-center .wh-initial').first().waitFor({ state: 'visible' });
    const chip = page.locator('.wh-center > .wh-chips > button', { hasText: label });
    if ((await chip.getAttribute('aria-pressed')) !== 'true') await chip.click();
    await page.waitForFunction(text => new RegExp('^' + text + ' · ').test(document.querySelector('.wh-center .wh-live-status')?.textContent || ''), label);
  };
  const waitForCall = (predicate, timeout = 8000) => page.waitForFunction(() => true).then(async () => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const hit = calls.find(predicate);
      if (hit) return hit;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('expected RPC call did not happen; saw: ' + calls.map(c => c.method + ' ' + c.path).join(', '));
  });
  const status = () => page.locator('.wh-center .wh-live-status').first().innerText();
  return { page, open, view, calls, errors, waitForCall, status };
}
