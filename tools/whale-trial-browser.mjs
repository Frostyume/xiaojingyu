import { randomUUID } from 'node:crypto';

// This helper belongs only to a temporary Playwright context. Neither the QQ
// simulator nor its binding is installed in the workspace plugin.
function mountTrial({ key, maxChars, restartKey }) {
  const holder = document.createElement('div');
  holder.id = 'whale-trial';
  const shadow = holder.attachShadow({ mode: 'open' });
  function node(tag, text = '', cls = '') {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = text;
    return el;
  }
  function button(name, cls = '') {
    const el = node('button', name, cls);
    el.type = 'button';
    return el;
  }
  const style = node('style');
  style.textContent = `
    :host {
      all: initial; position: fixed; z-index: 2147483645; left: 12px; bottom: 66px;
      width: var(--trial-width, 248px); max-width: calc(100vw - 24px);
      font: 14px/1.55 "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
      color-scheme: light; --ink:#1a3246; --muted:#536578; --paper:#fff; --tint:#edf4fb;
      --line:#cbd9e6; --accent:#296197; --on:#fff; --badge:#ffdea3; --dark:#56330b;
      --shadow:0 12px 40px #10345122, 0 2px 6px #16324b0c;
      color:var(--ink); text-align:start; pointer-events:none
    }
    :host([data-dark]) {
      color-scheme:dark; --ink:#e7f1fa; --muted:#b4c8da; --paper:#1c2b3b; --tint:#253d55;
      --line:#40586f; --accent:#91c3f1; --on:#112336; --shadow:0 12px 36px #0005
    }
    *, *::before, *::after { box-sizing:border-box }
    [hidden] { display:none!important }
    form, button, textarea { pointer-events:auto; font:inherit; color:inherit }
    button { border:0; background:transparent; border-radius:10px; cursor:pointer; padding:7px 9px; font-weight:600; line-height:1.4 }
    button:hover { background:var(--tint) }
    :focus-visible { outline:2px solid var(--accent); outline-offset:3px }
    .launcher { display:flex; width:100%; gap:10px; align-items:center; justify-content:center; padding:8px;
      color:var(--ink); background:var(--paper); border:1px solid var(--line); box-shadow:0 2px 7px #1729400e; border-radius:13px }
    .badge { display:inline-flex; align-items:center; gap:5px; border-radius:7px; padding:4px 7px; font-size:12px;
      letter-spacing:.025em; background:var(--badge); color:var(--dark); white-space:nowrap }
    .badge::before { content:""; width:6px; height:6px; border-radius:50%; background:#a96012 }
    .launcher::after { content:""; width:7px; height:7px; border:solid var(--muted); border-width:1.5px 1.5px 0 0;
      transform:translateY(2px) rotate(-45deg) }
    .launcher[aria-expanded=true]::after { transform:translateY(-1px) rotate(135deg) }
    form { position:absolute; left:0; bottom:calc(100% + 8px); display:grid; grid-template-columns:minmax(0, 1fr); gap:10px;
      grid-auto-rows:max-content;
      padding:14px; width:100%; max-height:calc(100dvh - 142px); overflow:auto; overscroll-behavior:contain;
      border-radius:16px; background:var(--paper); border:1px solid var(--line); box-shadow:var(--shadow) }
    header, footer { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap }
    strong { font-size:16px; font-weight:650 }
    p { color:var(--muted); font-size:13px; margin:0 }
    .quiet { font-size:13px; color:var(--muted); padding:6px 9px }
    textarea { width:100%; min-width:0; max-height:30dvh; min-height:72px; padding:9px 10px; border:1px solid var(--line);
      border-radius:10px; background:var(--paper); line-height:1.55; resize:vertical; display:block; margin-top:5px }
    textarea::placeholder { color:var(--muted) }
    .send,.send:hover { padding:9px 12px; color:var(--on); background:var(--accent); font-size:13px }
    .send:hover { filter:brightness(.94) }
    button:disabled { cursor:default; opacity:.52 }
    .result { white-space:pre-wrap; overflow-wrap:anywhere; overflow:auto; max-height:24dvh; padding:10px;
      background:var(--tint); border-radius:10px; user-select:text; unicode-bidi:plaintext; scrollbar-width:thin }
    .result:empty { display:none }
    .restart { border-top:1px solid var(--line); border-radius:0 0 9px 9px; min-height:38px; padding-top:9px }
    form[data-review] > :not(header, .restart-review) { display:none }
    .restart-review { display:grid; gap:10px; min-width:0 }
    .restart-review h3 { margin:0; font:inherit; font-weight:650 }
    .restart-review footer { justify-content:flex-end; gap:6px }
    .restart-review button { min-height:40px }
    .restart-review .confirm { color:var(--dark); background:var(--badge) }
    .restart-review .confirm:hover { box-shadow:inset 0 0 0 1px currentColor }
    :host([data-compact]) { left:auto; bottom:auto; right:8px; top:var(--trial-top, 72px); width:min(300px, calc(100vw - 16px)) }
    :host([data-compact]) .launcher { width:auto; margin-inline-start:auto; gap:6px; padding:4px 8px 4px 4px; font-size:12px }
    :host([data-compact]) form { top:calc(100% + 6px); bottom:auto; max-height:calc(100dvh - var(--trial-top, 72px) - 56px) }
    :host([data-compact]) textarea { font-size:16px }
    :host([data-rail]) .launcher { padding:2px; border-radius:9px }
    :host([data-rail]) .caption, :host([data-rail]) .launcher::after { display:none }
  `;
  const launch = button('', 'launcher');
  launch.setAttribute('aria-label', '模拟 QQ 私聊');
  launch.setAttribute('aria-controls', 'whale-trial-form');
  launch.title = '隔离试用 · 模拟 QQ 私聊';
  launch.append(node('span', '隔离试用', 'badge'), node('span', '模拟 QQ 私聊', 'caption'));
  const form = node('form');
  form.id = 'whale-trial-form';
  form.autocomplete = 'off';
  form.setAttribute('aria-label', '模拟 QQ 私聊');
  const header = node('header');
  const close = button('收起', 'quiet');
  header.append(node('strong', '模拟主人私聊'), close);
  const label = node('label', '模拟私聊内容');
  const field = node('textarea');
  field.rows = 3;
  field.placeholder = '粘贴整行授权指令，或输入“我的委托”';
  field.autocomplete = 'off';
  field.spellcheck = false;
  field.setAttribute('aria-label', '模拟私聊内容');
  field.setAttribute('autocapitalize', 'off');
  field.setAttribute('autocorrect', 'off');
  label.append(field);
  const result = node('div', '', 'result');
  result.setAttribute('role', 'status');
  result.setAttribute('aria-live', 'polite');
  result.tabIndex = 0;
  const footer = node('footer');
  const example = button('填入每日计划示例', 'quiet');
  const guide = node('p', '发送示例后，在小鲸鱼输入框旁点“＋” → “每日审批”，申请单次审批。无需在模拟私聊中确认委托。');
  const clear = button('清空', 'quiet');
  const send = button('发送到模拟私聊', 'send');
  send.type = 'submit';
  footer.append(clear, send);
  form.append(header, node('p', '仅在本机试用，不发送真实 QQ 消息或定时提醒。请勿输入真实账号或口令。'),
    example, guide,
    node('p', '“＋” → “临时邮件”可连接演练邮箱 trial。只显示虚构邮件头，草稿随试用结束清除。'),
    node('p', '私人记忆仅在本次试用中加密保存。只用虚构内容，关闭试用后清除。'),
    label, footer, result);
  const restart = button('重启模拟桥接', 'quiet restart');
  const review = node('section', '', 'restart-review');
  const cancel = button('取消');
  const confirm = button('确认重启', 'confirm');
  review.hidden = true;
  if (restartKey) {
    review.id = 'trial-restart-review';
    review.tabIndex = -1;
    review.setAttribute('aria-labelledby', 'trial-restart-title');
    restart.setAttribute('aria-controls', review.id);
    const title = node('h3', '重启本次试用的桥接？');
    title.id = 'trial-restart-title';
    const warning = node('p', '只影响本次隔离试用。当前授权将失效，已创建的委托会保留。面板输入会清空，未保存的草稿可能丢失。');
    warning.id = 'trial-restart-warning';
    confirm.setAttribute('aria-describedby', warning.id);
    const choices = node('footer');
    choices.append(cancel, confirm);
    review.append(title, warning, choices);
    form.append(restart, review);
  }
  shadow.append(style, launch, form);

  let version = 0, busy = false, restarting = false, workspace;
  function showReview(open) {
    review.hidden = !open;
    form.toggleAttribute('data-review', open);
    restart.setAttribute('aria-expanded', String(open));
  }
  function wipe() {
    version++;
    showReview(false);
    result.textContent = '';
    field.value = '';
    send.disabled = true;
    restart.disabled = example.disabled = busy;
  }
  function collapse(focus = true) {
    wipe();
    form.hidden = true;
    launch.setAttribute('aria-expanded', 'false');
    if (focus) launch.focus();
  }
  collapse(false);
  launch.onclick = () => {
    if (!form.hidden) { collapse(); return; }
    form.hidden = false;
    launch.setAttribute('aria-expanded', 'true');
    if (busy) result.textContent = restarting ? '正在重启模拟桥接…' : '上一条仍在处理，请勿重复发送。';
    (restarting ? result : field).focus();
  };
  close.onclick = () => collapse();
  clear.onclick = () => { wipe(); field.focus(); };
  const update = () => {
    send.disabled = busy || !field.value.trim();
    example.disabled = busy || !!field.value;
    restart.disabled = busy;
    clear.disabled = field.disabled = cancel.disabled = confirm.disabled = restarting;
  };
  const visible = () => !form.hidden && !document.hidden && workspace?.isConnected && holder.isConnected;
  restart.addEventListener('click', event => {
    if (!restartKey || !event.isTrusted || busy || !visible() || !review.hidden) return;
    result.textContent = '';
    showReview(true);
    form.scrollTop = 0;
    cancel.focus();
  });
  cancel.onclick = () => {
    if (busy || !visible() || review.hidden) return;
    showReview(false);
    restart.focus();
  };
  confirm.addEventListener('click', async event => {
    if (!restartKey || !event.isTrusted || busy || !visible() || review.hidden) return;
    const current = ++version;
    busy = restarting = true;
    field.value = result.textContent = '';
    update();
    confirm.textContent = '正在重启…';
    review.focus();
    let ok = false;
    try { ok = await window.__whaleTrialRestart(restartKey) === true; }
    catch { /* Never surface bridge errors or replay an uncertain restart. */ }
    busy = restarting = false;
    confirm.textContent = '确认重启';
    update();
    if (current !== version || !visible()) { result.textContent = ''; return; }
    showReview(false);
    result.textContent = ok ?
      '模拟桥接已重启。若工作空间提示连接变化，点“重新连接工作空间”，再为需要的功能重新授权。' :
      '未能确认重启成功。请先在工作空间刷新或重新连接，核对委托和授权状态。不会自动重试。';
    result.scrollTop = 0;
    form.scrollTop = form.scrollHeight;
    result.focus();
  });
  example.onclick = () => {
    if (busy || !review.hidden || !visible() || field.value) return;
    // Use the existing owner command and leave time to review before the first run.
    const time = new Date().getHours() === 9 ? '15:00' : '09:30';
    field.value = '委托 每天 ' + time + ' 整理资料 共 3 次';
    result.textContent = '';
    update();
    field.focus();
  };
  field.oninput = update;
  shadow.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && !form.hidden) {
      event.preventDefault();
      if (!review.hidden && !busy) cancel.click();
      else collapse();
      return;
    }
    if (!review.hidden && event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    if (event.key === 'Enter' && event.target === field && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat && !send.disabled) form.requestSubmit();
    }
  });
  for (const event of ['click', 'keyup', 'pointerdown']) shadow.addEventListener(event, e => e.stopPropagation());
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || !review.hidden || !visible()) return;
    const text = field.value.trim();
    if (!text || text.length > maxChars || /[\p{Cc}\p{Cs}]/u.test(text)) {
      result.textContent = '请输入一条完整指令，单行最多 ' + maxChars + ' 字。';
      return;
    }
    const current = ++version;
    busy = true;
    field.value = '';
    update();
    result.textContent = '正在等待本机回复…';
    let reply;
    try { reply = await window.__whaleTrialSubmit(key, text); }
    catch { reply = '暂时无法确认结果，请先查询状态，避免重复提交。'; }
    busy = false;
    update();
    if (form.hidden || document.hidden || !workspace?.isConnected) return;
    if (current !== version) { result.textContent = ''; return; }
    result.textContent = reply;
    result.scrollTop = 0;
    form.scrollTop = form.scrollHeight;
  };

  // The native modal top layer makes the rest of the document inert. Attach
  // the same fixed control there without adding flow content to the panel.
  function position() {
    if (!workspace?.isConnected) return;
    const { left, top } = workspace.getBoundingClientRect();
    // Leave space above the native sidebar settings for the isolated launcher.
    const side = document.querySelector('.wh-native-nav');
    side?.style.setProperty('--wh-trial-gap', left >= 236 ? '76px' : '6px');
    holder.toggleAttribute('data-compact', left < 236 || innerHeight < 510);
    holder.toggleAttribute('data-rail', left < 236 && top < 42);
    holder.style.setProperty('--trial-width', Math.min(260, Math.max(218, left - 24)) + 'px');
    holder.style.setProperty('--trial-top', top >= 42 ? '5px' : '124px');
  }
  const sizing = new ResizeObserver(position);
  function sync() {
    const next = document.querySelector('.wh-workspace');
    if (next !== workspace) {
      collapse(false);
      workspace = next;
      sizing.disconnect();
      if (workspace) sizing.observe(workspace);
    }
    if (!workspace) { holder.remove(); return; }
    const target = Array.from(document.querySelectorAll('dialog:modal')).at(-1) || document.body;
    if (holder.parentNode !== target) target.append(holder);
    holder.toggleAttribute('data-dark', document.body.hasAttribute('data-ds-dark-theme'));
    position();
  }
  const observer = new MutationObserver(sync);
  observer.observe(document.body, { childList:true, subtree:true, attributes:true, attributeFilter:['open','data-ds-dark-theme'] });
  window.addEventListener('resize', position);
  window.addEventListener('pagehide', () => { collapse(false); holder.remove(); observer.disconnect(); sizing.disconnect(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) collapse(false); });
  sync();
}

export async function openTrialBrowser({ url, env, headless = false, submit, restart, executablePath }) {
  let browser;
  try {
    const address = new URL(url);
    if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' ||
        address.username || address.password || !address.port || !env || typeof submit !== 'function') {
      throw new Error();
    }
    const { chromium } = await import('playwright');
    browser = await chromium.launch({
      env, headless, executablePath,
      args: ['--no-proxy-server', '--disable-background-networking', '--disable-sync', '--no-pings', '--disable-component-update'],
    });
    const context = await browser.newContext({
      locale: 'zh-CN', viewport: headless ? { width: 1440, height: 900 } : null,
      acceptDownloads: false, serviceWorkers: 'block', permissions: [],
    });
    const page = await context.newPage();
    const socketOrigin = 'ws://' + address.host;
    const matches = (raw, origin = address.origin) => {
      try {
        const target = new URL(raw);
        return !target.username && !target.password && target.origin === origin &&
          (target.protocol === 'http:' || target.protocol === 'ws:');
      } catch { return false; }
    };
    let active = false, opened = false, submitting = false;
    context.on('page', other => { if (other !== page) void other.close().catch(() => {}); });
    page.on('download', file => { void file.cancel().catch(() => {}); });
    page.on('close', () => { active = false; });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame() && !matches(frame.url())) {
        active = false;
        void page.close().catch(() => {});
      }
    });
    // Let the browser perform DSH's own handshake, including its subprotocol.
    // Intercept and close only destinations outside this session's loopback port.
    await context.routeWebSocket(url => !matches(url.href, socketOrigin),
      socket => socket.close({ code: 1008 }));
    await context.route(/.*/, async route => {
      const req = route.request();
      try {
        if (!matches(req.url())) return await route.abort('blockedbyclient');
        if (!req.isNavigationRequest()) return await route.continue();
        if (opened || req.frame() !== page.mainFrame()) return await route.abort('blockedbyclient');
        opened = true;
        // Chromium must receive the document directly from the local server
        // to classify DSH's own WebSocket as same-network.
        await route.continue();
      } catch { await route.abort('blockedbyclient').catch(() => {}); }
    });

    await page.addInitScript(origin => {
      if (window !== window.top) return;
      const policy = document.createElement('meta');
      policy.httpEquiv = 'Content-Security-Policy';
      policy.content = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; " +
        "object-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'none'; " +
        "connect-src 'self' " + origin;
      const observe = new MutationObserver(addPolicy);
      function addPolicy() {
        if (!document.head) return;
        observe.disconnect();
        document.head.prepend(policy);
      }
      observe.observe(document, { childList: true, subtree: true });
      addPolicy();
    }, socketOrigin);

    const intro = page.getByRole('dialog').filter({ hasText: '开始使用' });
    const preview = page.getByRole('dialog').filter({ hasText: '预览版说明' });
    await page.addLocatorHandler(intro, () => page.keyboard.press('Escape'));
    await page.addLocatorHandler(preview, () => preview.getByRole('button', { name: '继续', exact: true }).click());
    // DSH rc.2 exchanges its one-time link for a cookie with a 303. Use the
    // context cookie jar and validate the destination before navigating. Never
    // forward the bootstrap link to a redirect or put it in the visible tab.
    const initial = await context.request.get(address.href, { maxRedirects: 0 });
    const location = initial.headers().location;
    const destination = location && new URL(location, address);
    if (![302, 303].includes(initial.status()) || !destination || !matches(destination.href) ||
        destination.search || destination.hash) throw Error();
    await initial.dispose();
    await page.goto(destination.href, { waitUntil: 'domcontentloaded' });
    await page.getByText('小鲸鱼', { exact: true }).first().click();
    await page.locator('.wh-workspace').waitFor({ state: 'visible' });
    // Locator handlers only run during Playwright actions. A human opening
    // the window must also land on the composer without a sign-in prompt.
    await page.locator('.wh-desktop-form textarea').waitFor({ state: 'visible' });
    await intro.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
    if (await intro.isVisible()) await page.keyboard.press('Escape');
    await page.locator('.wh-desktop-form textarea').click({ trial: true });
    await intro.waitFor({ state: 'hidden' });

    const key = randomUUID(), maxChars = 480;
    const blocked = '本次试用不可用，请核对窗口。';
    const uncertain = '暂时无法确认结果，请先查询状态，避免重复提交。';
    const current = source => active && source.page === page && source.frame === page.mainFrame() &&
      !page.isClosed() && matches(source.frame.url()) && matches(page.url());
    await page.exposeBinding('__whaleTrialSubmit', async (source, proof, text) => {
      if (!current(source) || proof !== key || submitting || typeof text !== 'string' ||
          !text || text !== text.trim() || text.length > maxChars || /[\p{Cc}\p{Cs}]/u.test(text)) return blocked;
      submitting = true;
      try {
        const visible = await page.evaluate(() => !document.hidden && !!document.querySelector('.wh-workspace') &&
          !!document.getElementById('whale-trial')?.shadowRoot?.querySelector('form:not([hidden],[data-review])'));
        if (!visible || !current(source)) return blocked;
        const reply = await submit(text);
        return current(source) && typeof reply === 'string' && reply.trim() ? reply : uncertain;
      } catch { return uncertain; }
      finally { submitting = false; }
    });
    const restartKey = typeof restart === 'function' ? randomUUID() : null;
    if (restartKey) await page.exposeBinding('__whaleTrialRestart', async (source, proof) => {
      if (!current(source) || proof !== restartKey || submitting) return false;
      submitting = true;
      try {
        const reviewing = await page.evaluate(() => !document.hidden && !!document.querySelector('.wh-workspace') &&
          !!document.getElementById('whale-trial')?.shadowRoot?.querySelector(
            'form[data-review]:not([hidden]) .restart-review:not([hidden]) .confirm:disabled'));
        if (!reviewing || !current(source)) return false;
        return await restart() === true && current(source);
      } catch { return false; }
      finally { submitting = false; }
    });
    await page.evaluate(mountTrial, { key, maxChars, restartKey });
    active = true;
    return { browser, page };
  } catch {
    await browser?.close().catch(() => {});
    // Do not forward Chromium or navigation errors: they can include the startup token.
    throw new Error('无法打开本机隔离试用窗口，请检查 Chromium、DSH 和工作空间插件。');
  }
}
