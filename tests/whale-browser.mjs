import fs from 'node:fs';
import path from 'node:path';

export async function openWorkspace(t, client, hostRequest, withSidebar = false, { secure = false } = {}) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true, viewport: { width: 360, height: 740 } });
  const page = await context.newPage();
  const shell = '<html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>';
  if (secure) {
    // A local, intercepted secure origin gives the isolated Chromium fixture
    // access to real WebCrypto. No DNS, listener or remote page is required.
    const url = 'https://whale.invalid/';
    await page.route('**/*', route => route.request().url() === url && route.request().isNavigationRequest()
      ? route.fulfill({ body: shell, contentType: 'text/html; charset=utf-8' }) : route.abort());
    await page.goto(url);
  } else await page.setContent(shell);
  const calls = [], errors = [];
  if (hostRequest) await page.exposeFunction('hostRequest', hostRequest);
  page.on('request', request => calls.push(request.method()));
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: m => window.loaded.set(m.chunk ? './' + m.chunk : m.id, m) };
  });
  for (const name of ['rolldown-runtime', 'react', 'react-dom', 'react-dom-client']) {
    const filename = path.join(process.env.WHALE_TEST_REACT_DIR, 'client.' + name + '.js');
    await page.addScriptTag({ content: fs.readFileSync(filename, 'utf8') });
  }
  if (process.env.WHALE_TEST_CONNECTION_JS) {
    const mod = fs.readFileSync(process.env.WHALE_TEST_CONNECTION_JS, 'utf8');
    await page.addScriptTag({ content: mod });
    if (!await page.evaluate(() => window.loaded.has('@deepseek-ai/dsh-client-connection'))) throw new Error('missing DSH connection');
  }
  await page.addScriptTag({ content: client });
  await page.evaluate(withSidebar => {
    const cache = new Map();
    const load = id => {
      if (id === 'react') return load('./client.react.js');
      if (!cache.has(id)) cache.set(id, window.loaded.get(id).factory(load));
      return cache.get(id);
    };
    const React = load('react');
    const root = load('./client.react-dom-client.js').createRoot(document.querySelector('#root'));
    const modules = new Map();
    window.panel = 'whale-workspace';
    window.reply = { ok: true, value: {
      state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(), remainingMs: 30000, receive: 'ok', dsh: false,
      writable: true, storage: true, consolePort: 18080, volatileResult: true,
      delegations: { enabled: true, active: 2, awaiting: 0, paused: 0, blocked: 0, completedToday: 1,
        agenda: { at: Date.now(), today: { events: 2, reminders: 1, overlaps: 1 },
          tomorrow: { events: 0, reminders: 1, overlaps: 0 } } },
    } };
    const invoke = (_, endpoint, body) => endpoint === 'desktop'
      ? (window.runDesktop ? window.runDesktop(body) : { ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) } })
      : endpoint === 'tasks' ? window.runTask(body) : window.reply;
    let rpc = { call: invoke };
    if (window.loaded.has('@deepseek-ai/dsh-client-connection')) {
      const { installConnection } = load('@deepseek-ai/dsh-client-connection');
      const transport = { fetch: async (url, init) => {
        const message = JSON.parse(init.body);
        if (init.method !== 'POST' || message.type !== 'client-request' ||
            !['snapshot', 'tasks', 'desktop'].includes(message.method) || url !== 'whale-workspace/' + message.method) {
          throw new Error('invalid workspace envelope');
        }
        if (window.hostRequest) return Response.json(await window.hostRequest(message));
        const result = await invoke(null, message.method, message.payload);
        return Response.json({ type: 'server-response', rpcId: message.rpcId, result });
      } };
      let provided;
      installConnection({ provide(name, value) { if (name === 'connection') provided = value; } }, { transport });
      rpc = provided.rpc;
    }
    window.mount = local => {
      load('whale-workspace').apply({
        slots: {
          inject: (_, fn) => fn(),
          register: (record, component) => modules.set(record.name, [record, component]),
        },
        connection: { isLoopback: local, rpc },
        layout: {
          ...(withSidebar && { panelInfo: withSidebar === 'personal' ?
            { getSnapshot: () => ({ activePanelId: window.panel }) } : {} }),
          selectPanel(key) { window.panel = key; if (withSidebar) window.showPanel(key); },
        },
      });
      const [record, component] = modules.get('main');
      if (!withSidebar) { root.render(React.createElement(component, record.inject())); return; }
      if (withSidebar === 'personal') {
        if (modules.has('sidebar.footer.action')) throw Error('developer sidebar must stay independent');
        window.reply.value.bridgeSession = '4'.repeat(32);
        document.documentElement.style.setProperty('--dsh-frame-chrome-top', '32px');
        const h = React.createElement;
        window.showPanel = id => {
          window.panel = id;
          root.render(h('div', { style: { height: '100%', display: 'grid', gridTemplateColumns: '278px 1fr 70px',
            gridTemplateRows: '32px 1fr 40px' } },
            h('div', { style: { gridColumn: '1/-1' } }, '窗口标题栏'),
            h('aside', null, h('button', { onClick: () => window.showPanel('whale-workspace') }, '打开个人空间'),
              h('textarea', { 'aria-label': '开发草稿', style: { display: 'block' } })),
            h('main', null, id ? h(component, record.inject()) : '开发会话'),
            h('aside', null, '开发文件'),
            h('footer', { style: { gridColumn: '1/-1' } }, '工作区状态')));
        };
        window.showPanel(null);
        return;
      }
      const responsive = document.createElement('style');
      responsive.textContent = '@media(max-width:700px){#root aside{display:none}}';
      document.head.append(responsive);
      window.reply.value.bridgeSession = '4'.repeat(32);
      const [slot, Navigation] = modules.get('sidebar.footer.action');
      const props = slot.inject();
      window.showPanel = (activePanelId, wide = true) => {
        root.render(React.createElement('div', { style: { display: 'flex', height: '100%' } },
          React.createElement('aside', { style: { width: wide ? 260 : 56, flexShrink: 0 } },
            React.createElement(Navigation, { ...props, wide, usePanelInfo: get => get({ activePanelId }) })),
          React.createElement('main', { style: { flex: 1, minWidth: 0 } },
            activePanelId ? React.createElement(component, record.inject()) : '开发空间')));
      };
      window.showPanel(window.panel);
    };
    window.dispose = () => root.unmount();
    window.mount(true);
  }, withSidebar);
  const visible = text => page.getByText(text, { exact: true }).waitFor({ state: 'visible' });
  // Use the visible menu, including its keyboard/focus and dismissal logic.
  const button = name => {
    const target = page.getByRole('button', { name, exact: true });
    const reveal = async () => {
      if (!(await target.first().isVisible())) {
        const menus = page.locator('.wh-workspace details:is(.wh-more,.wh-options,.wh-chat-menu,.wh-tools):not([open])');
        for (const menu of await menus.all()) {
          if (await menu.locator('button').evaluateAll((items, label) => items.some(item =>
            (item.getAttribute('aria-label') || item.textContent.trim()) === label), name)) {
            await menu.locator('summary').first().click();
            break;
          }
        }
      }
    };
    for (const action of ['click', 'press', 'waitFor']) {
      const perform = target[action].bind(target);
      target[action] = async (...args) => {
        if (action !== 'waitFor' || !['hidden', 'detached'].includes(args[0]?.state)) await reveal();
        return perform(...args);
      };
    }
    return target;
  };
  return { page, visible, button, calls, errors };
}
