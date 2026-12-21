import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ONBOARDING_PRESETS } from '../runtime/kernel/onboarding.js';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const EPOCH = '7'.repeat(32);

// 与后端 /api/onboarding/status 契约一致的离线桩数据（不依赖桥接、不访问网络）。
const SUMMARY = {
  dshReady: true,
  snowlumaConnected: true,
  storageEnabled: true,
  mode: 'reserved2',
  activePreset: null,
  checks: [
    { id: 'dsh', label: 'DSH 思考引擎', level: 'ok', detail: '已就绪' },
    { id: 'storage', label: '本地 SQLite 存储', level: 'ok', detail: '已启用（本地 WAL）' },
    { id: 'qq', label: 'QQ 渠道（SnowLuma）', level: 'ok', detail: '已连接' },
    { id: 'pkm', label: '本地知识库（PKM）', level: 'info', detail: '默认关闭 · 可通过向导第 2 步试检目录' },
    { id: 'calendar', label: '日历写入（CalDAV）', level: 'info', detail: '默认关闭 · 需显式开启并确认卡片' },
    { id: 'mail', label: '邮件审批发件', level: 'info', detail: '默认关闭 · 需配置收件白名单后启用' },
  ],
};

async function openPersonal(t) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [], network = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!/^(?:data|about):/.test(request.url())) network.push(request.url());
  });
  page.setDefaultTimeout(8000);
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(({ presets, summary, epoch }) => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const snapshot = { ok: true, value: {
      state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(), remainingMs: 30000, receive: 'ok', dsh: false,
      writable: true, storage: true, consolePort: 18080, volatileResult: true,
      delegations: { enabled: true, active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 },
    } };
    window.consoleCalls = [];
    const consoleReply = payload => {
      const body = payload && typeof payload.body === 'object' && payload.body ? payload.body : {};
      const target = String((payload && payload.path) || '');
      if (target === '/api/onboarding/status') return { status: 200, json: { ok: true, presets, summary } };
      if (target === '/api/onboarding/preset') {
        const preset = presets.find(item => item.id === body.presetId);
        if (!preset) return { status: 400, json: { ok: false, error: '未知的预设场景' } };
        if (body.dryRun !== false) {
          return { status: 200, json: { ok: true, dryRun: true, presetId: preset.id, name: preset.name,
            changes: Object.entries(preset.patch).map(([key, value]) => ({ key, value })), cautions: preset.cautions } };
        }
        return { status: 200, json: { ok: true, dryRun: false, presetId: preset.id, applied: Object.keys(preset.patch) } };
      }
      if (target === '/api/onboarding/probe') {
        if (body.kind === 'pkm') {
          if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(String(body.dirPath || ''))) {
            return { status: 200, json: { ok: false, code: 'pkm-path-not-absolute', message: '仅支持本机绝对目录路径，不支持相对路径、网络共享（UNC）或 .. 跳转' } };
          }
          return { status: 200, json: { ok: true, code: 'ok', message: '目录安全可读（试检未修改任何文件）',
            stats: { eligibleFiles: 3, skippedSensitive: 2, skippedSymlinks: 1, truncated: false, sampleNames: ['a.md', 'sub/b.txt'] } } };
        }
        if (body.kind === 'calendar') {
          if (String(body.url || '').startsWith('https://')) {
            return { status: 200, json: { ok: true, code: 'ok', kind: body.calendarKind || 'ics', host: 'cal.example.com',
              message: '地址格式与 HTTPS/私网边界校验通过（试检未发起外网连接）' } };
          }
          return { status: 200, json: { ok: false, code: 'calendar-url-invalid', message: '仅支持 https:// 日历地址，拒绝明文 http 及其他协议' } };
        }
        if (body.kind === 'mail') {
          return { status: 200, json: { ok: true, code: 'ok', normalizedCount: 2, exactCount: 1, domainCount: 1,
            dailyLimit: Number(body.dailyLimit) || 10, message: '收件白名单规则校验通过' } };
        }
        return { status: 400, json: { ok: false, code: 'probe-kind-invalid', message: '不支持的试检类型' } };
      }
      return { status: 200, json: {} };
    };
    const rpc = { call: (_, method, payload) => {
      if (method === 'console') {
        window.consoleCalls.push(JSON.parse(JSON.stringify(payload)));
        return Promise.resolve({ ok: true, value: consoleReply(payload) });
      }
      if (method === 'snapshot') return Promise.resolve(snapshot);
      if (method === 'desktop') return Promise.resolve({ ok: true, value: { state: 'ready', messages: [], turn: '', epoch } });
      if (method === 'tasks') return Promise.resolve({ ok: true, value: { state: 'snapshot' } });
      return Promise.resolve({ ok: true, value: { status: 200, json: {} } });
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
      layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'whale-workspace' }) }, selectPanel() {} },
    });
    const [record, component] = modules.get('main');
    component(record.inject());
  }, { presets: ONBOARDING_PRESETS, summary: SUMMARY, epoch: EPOCH });
  await page.locator('.wh-personal-side .wh-native-nav').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea')?.disabled === false);
  return { page, errors, network };
}

test('sidebar simple/expert mode: default expert shows 11 items, simple folds 7 into 更多与运维 and restores', async t => {
  const ui = await openPersonal(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const nav = page.locator('.wh-personal-side .wh-native-nav');
  const items = nav.locator('.wh-native-items');
  const modeBtn = page.locator('button[aria-label="切换导航视图模式"]');
  const labels = async locator => locator.locator('button').evaluateAll(list => list.map(el => el.getAttribute('aria-label')));

  // 默认专家模式：11 项全部直接展示，无简洁分组。
  assert.equal(await modeBtn.innerText(), '切到简洁导航');
  assert.equal(await items.locator('button').count(), 11);
  assert.deepEqual(await labels(items), ['与我对话', '今日概览', '任务中心', '实时状态', '运行中心', '我的日程',
    '邮件中心', '记忆管理', '应用中心', '社交陪伴', '系统设置']);
  assert.equal(await nav.locator('.wh-side-more').count(), 0);

  // 先切到一个将被收纳的页面（我的日程），再切简洁导航：分组自动展开、高亮不丢。
  await items.getByRole('button', { name: '我的日程', exact: true }).click();
  await page.locator('.wh-body[data-page="calendar"]').waitFor({ state: 'attached' });
  assert.equal(await items.locator('button[aria-current="page"]').getAttribute('aria-label'), '我的日程');

  await modeBtn.click();
  assert.equal(await modeBtn.innerText(), '切回完整导航');
  assert.equal(await items.locator('button').count(), 4);
  assert.deepEqual(await labels(items), ['与我对话', '今日概览', '任务中心', '记忆管理']);
  const more = nav.locator('details.wh-side-more');
  await more.waitFor({ state: 'attached' });
  assert.equal(await more.locator('summary').innerText(), '更多与运维');
  assert.equal(await more.locator('button').count(), 7);
  assert.deepEqual(await labels(more), ['实时状态', '运行中心', '我的日程', '邮件中心', '应用中心', '社交陪伴', '系统设置']);
  assert.equal(await more.evaluate(el => el.open), true, '当前页被收纳时自动展开');
  assert.equal(await more.locator('button[aria-current="page"]').getAttribute('aria-label'), '我的日程');
  assert.equal(await page.locator('.wh-body[data-page="calendar"]').count(), 1, '切换导航模式不得丢失当前页');

  // 折叠分组后再切回完整导航：11 项回到主列表，简洁分组移除。
  await more.locator('summary').click();
  assert.equal(await more.evaluate(el => el.open), false);
  await modeBtn.click();
  assert.equal(await modeBtn.innerText(), '切到简洁导航');
  assert.equal(await items.locator('button').count(), 11);
  assert.deepEqual(await labels(items), ['与我对话', '今日概览', '任务中心', '实时状态', '运行中心', '我的日程',
    '邮件中心', '记忆管理', '应用中心', '社交陪伴', '系统设置']);
  assert.equal(await nav.locator('.wh-side-more').count(), 0);
  assert.equal(await items.locator('button[aria-current="page"]').getAttribute('aria-label'), '我的日程');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('onboarding wizard: three steps preview/apply a preset, probe data sources and render six self-checks', async t => {
  const ui = await openPersonal(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const calls = () => page.evaluate(() => window.consoleCalls);
  const trigger = page.locator('button[aria-label="打开配置向导"]');
  await trigger.waitFor({ state: 'visible' });
  assert.match(await trigger.innerText(), /配置向导/);
  await trigger.click();

  const dialog = page.locator('dialog.wh-onboard-dialog');
  await dialog.waitFor({ state: 'visible' });
  assert.deepEqual(await dialog.locator('.wh-onboard-step').allInnerTexts(), ['1. 选使用场景', '2. 试检数据源', '3. 运行自检']);
  assert.equal(await dialog.locator('.wh-onboard-step').nth(0).getAttribute('aria-current'), 'step');

  // Step 1：打开即请求 status，渲染 3 套预设卡片。
  await page.waitForFunction(() => document.querySelectorAll('.wh-onboard-preset').length === 3);
  const cards = dialog.locator('.wh-onboard-preset');
  const cardTexts = await cards.allInnerTexts();
  for (const [index, expected] of ['仅桌面个人助理', '桌面 + 主人私聊提醒', '完整双端（桌面 + QQ 陪伴）'].entries()) {
    assert.ok(cardTexts[index].includes(expected), expected);
  }
  const firstCall = (await calls())[0];
  assert.deepEqual(firstCall, { method: 'GET', path: '/api/onboarding/status' });

  const previewBtn = dialog.getByRole('button', { name: '预览变更', exact: true });
  const applyBtn = dialog.getByRole('button', { name: '确认应用预设', exact: true });
  assert.equal(await previewBtn.isDisabled(), true);
  assert.equal(await applyBtn.isDisabled(), true);

  await cards.nth(0).click();
  assert.equal(await cards.nth(0).getAttribute('aria-pressed'), 'true');
  assert.equal(await previewBtn.isEnabled(), true);
  assert.equal(await applyBtn.isDisabled(), true, '预览前不得激活确认应用预设');

  await previewBtn.click();
  await page.waitForFunction(() => document.querySelector('.wh-onboard-preview')?.textContent.includes('features.voice'));
  const previewText = await dialog.locator('.wh-onboard-preview').innerText();
  for (const expected of ['simulation.lifeButler.enabled → 开启', 'features.voice → 关闭', '不会主动向群聊或空间发送内容']) {
    assert.ok(previewText.includes(expected), expected);
  }
  let presetCalls = (await calls()).filter(call => call.path === '/api/onboarding/preset');
  assert.deepEqual(presetCalls.at(-1), { method: 'POST', path: '/api/onboarding/preset', body: { presetId: 'desktop-only', dryRun: true } });
  assert.equal(await applyBtn.isEnabled(), true, '预览完成后才激活确认应用预设');

  await applyBtn.click();
  await page.waitForFunction(() => document.querySelector('.wh-onboard-status')?.textContent.includes('已应用预设'));
  presetCalls = (await calls()).filter(call => call.path === '/api/onboarding/preset');
  assert.deepEqual(presetCalls.at(-1), { method: 'POST', path: '/api/onboarding/preset', body: { presetId: 'desktop-only', dryRun: false } });
  const appliedText = await dialog.locator('.wh-onboard-status').innerText();
  assert.ok(appliedText.includes('已应用预设「仅桌面个人助理」'), appliedText);
  assert.ok(appliedText.includes('12 项配置已写入'), appliedText);
  assert.equal(await applyBtn.isDisabled(), true, '应用完成后需重新预览才能再次确认');

  // Step 2：数据源安全试检（PKM / 日历 / 邮件）。
  await dialog.getByRole('button', { name: '下一步', exact: true }).click();
  assert.equal(await dialog.locator('.wh-onboard-step').nth(1).getAttribute('aria-current'), 'step');
  assert.equal(await dialog.locator('.wh-onboard-pane[data-step="1"]').isVisible(), false);
  assert.equal(await dialog.locator('.wh-onboard-pane[data-step="2"]').isVisible(), true);

  const pkmBox = dialog.locator('.wh-onboard-probe[data-probe="pkm"]');
  const pkmInput = pkmBox.locator('input');
  assert.equal(await pkmInput.getAttribute('placeholder'), '输入本地绝对目录路径，试检只读不改文件');
  await pkmInput.fill('C:\\Users\\demo\\notes');
  await pkmBox.getByRole('button', { name: '安全试检', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-onboard-probe[data-probe="pkm"] .wh-onboard-probe-result')?.dataset.state === 'ok');
  const pkmText = await pkmBox.locator('.wh-onboard-probe-result').innerText();
  for (const expected of ['通过：目录安全可读（试检未修改任何文件）', '可索引文件 3 个', '已跳过敏感项 2 个', '已跳过软链 1 个', '示例：a.md、sub/b.txt']) {
    assert.ok(pkmText.includes(expected), pkmText);
  }
  let probeCalls = (await calls()).filter(call => call.path === '/api/onboarding/probe');
  assert.deepEqual(probeCalls.at(-1), { method: 'POST', path: '/api/onboarding/probe', body: { kind: 'pkm', dirPath: 'C:\\Users\\demo\\notes' } });

  const calBox = dialog.locator('.wh-onboard-probe[data-probe="calendar"]');
  await calBox.locator('select').selectOption('caldav');
  await calBox.locator('input').fill('https://cal.example.com/feed.ics?secret=abc');
  await calBox.getByRole('button', { name: '校验边界', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-onboard-probe[data-probe="calendar"] .wh-onboard-probe-result')?.dataset.state === 'ok');
  const calText = await calBox.locator('.wh-onboard-probe-result').innerText();
  assert.ok(calText.includes('地址格式与 HTTPS/私网边界校验通过（试检未发起外网连接）'), calText);
  assert.ok(calText.includes('主机 cal.example.com'), calText);
  assert.equal(calText.includes('secret=abc'), false, '界面不得回显 query 凭据');
  probeCalls = (await calls()).filter(call => call.path === '/api/onboarding/probe');
  assert.deepEqual(probeCalls.at(-1), { method: 'POST', path: '/api/onboarding/probe',
    body: { kind: 'calendar', calendarKind: 'caldav', url: 'https://cal.example.com/feed.ics?secret=abc' } });

  await calBox.locator('input').fill('http://cal.example.com/feed.ics');
  await calBox.getByRole('button', { name: '校验边界', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-onboard-probe[data-probe="calendar"] .wh-onboard-probe-result')?.dataset.state === 'blocked');
  assert.match(await calBox.locator('.wh-onboard-probe-result').innerText(), /已拦截：仅支持 https:\/\/ 日历地址/);

  const mailBox = dialog.locator('.wh-onboard-probe[data-probe="mail"]');
  assert.equal(await mailBox.locator('input[type="number"]').inputValue(), '10');
  await mailBox.locator('input[type="text"]').fill('alice@example.com, @example.org');
  await mailBox.getByRole('button', { name: '校验规则', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-onboard-probe[data-probe="mail"] .wh-onboard-probe-result')?.dataset.state === 'ok');
  const mailText = await mailBox.locator('.wh-onboard-probe-result').innerText();
  for (const expected of ['通过：收件白名单规则校验通过', '精确邮箱 1 个、域名通配 1 个', '每日上限 10 封']) {
    assert.ok(mailText.includes(expected), mailText);
  }
  probeCalls = (await calls()).filter(call => call.path === '/api/onboarding/probe');
  assert.deepEqual(probeCalls.at(-1), { method: 'POST', path: '/api/onboarding/probe',
    body: { kind: 'mail', allowedRecipients: 'alice@example.com, @example.org', dailyLimit: 10 } });

  // Step 3：运行自检 6 项卡片。
  await dialog.getByRole('button', { name: '下一步', exact: true }).click();
  assert.equal(await dialog.locator('.wh-onboard-step').nth(2).getAttribute('aria-current'), 'step');
  const pane3 = dialog.locator('.wh-onboard-pane[data-step="3"]');
  assert.equal(await pane3.isVisible(), true);
  await page.waitForFunction(() => document.querySelectorAll('.wh-onboard-check').length === 6);
  const checkCards = pane3.locator('.wh-onboard-check');
  assert.deepEqual(await checkCards.evaluateAll(list => list.map(el => el.dataset.check)), ['dsh', 'storage', 'qq', 'pkm', 'calendar', 'mail']);
  assert.deepEqual(await checkCards.evaluateAll(list => list.map(el => el.dataset.level)), ['ok', 'ok', 'ok', 'info', 'info', 'info']);
  const checksText = await pane3.locator('.wh-onboard-checks').innerText();
  for (const expected of ['DSH 思考引擎', '已就绪', '正常', '本地 SQLite 存储', '已启用（本地 WAL）',
    'QQ 渠道（SnowLuma）', '已连接', '本地知识库（PKM）', '日历写入（CalDAV）', '邮件审批发件', '未启用']) {
    assert.ok(checksText.includes(expected), expected);
  }

  // 上一步 / 步骤指示器均可切换步骤。
  await dialog.getByRole('button', { name: '上一步', exact: true }).click();
  assert.equal(await dialog.locator('.wh-onboard-step').nth(1).getAttribute('aria-current'), 'step');
  assert.equal(await dialog.locator('.wh-onboard-pane[data-step="2"]').isVisible(), true);
  await dialog.locator('.wh-onboard-step').nth(2).click();
  assert.equal(await pane3.isVisible(), true);

  const statusBefore = (await calls()).filter(call => call.path === '/api/onboarding/status').length;
  await pane3.getByRole('button', { name: '重新检测', exact: true }).click();
  await page.waitForFunction(count => window.consoleCalls.filter(call => call.path === '/api/onboarding/status').length > count, statusBefore);
  await page.waitForFunction(() => document.querySelectorAll('.wh-onboard-check').length === 6);

  await pane3.getByRole('button', { name: '完成并关闭', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('dialog.wh-onboard-dialog'));
  assert.equal(await page.locator('.wh-onboard-dialog').count(), 0);
  assert.equal(await trigger.isVisible(), true, '关闭后回到个人空间侧边栏');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});
