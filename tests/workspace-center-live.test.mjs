import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openCenter } from './center-ui-harness.mjs';
import { makeLiveFixture } from './live-ui-fixture.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const clientCode = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function openCustomLive(t, responder) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  const imagePaths = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.exposeFunction('__liveRespond', async (method, payload) => {
    if (method === 'consoleImage') {
      imagePaths.push(payload?.path || '');
      return { ok: true, value: { status: 200, dataUrl: PNG_DATA_URL } };
    }
    return responder(payload);
  });
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: clientCode });
  await page.evaluate(() => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const rpc = { call: async (_, method, body) => {
      if (method === 'console' || method === 'consoleImage') return window.__liveRespond(method, body);
      if (method === 'desktop') return { ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) } };
      return { ok: true, value: { state: 'snapshot', taskAccess: true, appAccess: true, at: Date.now(), remainingMs: 30000, receive: 'ok', dsh: false, writable: true, storage: true, consolePort: 18080 } };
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
  const target = page.locator('button[aria-label="实时状态"]');
  if (!(await target.isVisible())) await page.locator('.wh-pop summary').first().click();
  await target.click();
  await page.locator('.wh-live .wh-panel').first().waitFor({ state: 'visible' });
  return { page, errors, imagePaths };
}

test('live: fixes data mapping bugs, signal rows, mood clamps, reading guard and inner order', async t => {
  const live = makeLiveFixture();
  // Bug 2 / C.14 / C.15 / C.16 / C.17 / C.18 / C.19 / C.20 / C.22 / C.24 / C.25 variations
  live.persona.mood.valence = 2.4;
  live.persona.mood.arousal = -0.5;
  live.persona.mood.cause = '';
  live.persona.cause = '';
  live.persona.setPoint = 0;
  live.innerLife.pendingLifeShare = { deliveryPending: true, previewPending: true, sceneLabel: '散步', text: '去海边吹风' };
  live.reading[1].excerpt = {};
  live.newFeatures.esports.enabled = false;
  live.newFeatures.esports.unconfirmed = 2;
  live.newFeatures.esports.rejected = 1;
  live.content.voiceStyle.transport.normalize = false;
  live.content.voiceStyle.transport.bitrate = '';
  live.content.esports.source = 'zhibo8';
  live.content.aiTips.dailyTarget = 0;
  live.content.aiTips.nextAt = null;
  live.content.aiTips.last = { categoryLabel: '海洋', title: '', topic: '蓝鲸的歌声' };
  live.content.shareModules.modules = [
    { id: 'm1', label: 'AI与生活', enabled: true, paused: false, pending: false, verification: 'approved', nextAt: Date.now() + 60000, engineFacetCount: 2, facets: [{}, {}] },
    { id: 'm2', label: '夜读', enabled: true, paused: false, pending: false, verification: 'pending', nextAt: null, engineFacetCount: 0, facets: [{ trigger: 'feed-event' }] },
    { id: 'm3', label: '空模块', enabled: false, paused: false, pending: false, verification: 'pending', nextAt: null, engineFacetCount: 0, facets: [] },
  ];
  live.content.ownerFeatures = {
    capabilities: [{ status: 'ready' }, { status: 'missing' }],
    features: [],
    proposals: [{ status: 'proposed' }, { status: 'applied' }],
    orchestrator: { pending: 3 },
  };
  live.content.lifeShare = { minDays: 1, maxDays: 7, pending: { text: '拍到了夕阳', target: 'qzone' } };
  live.content.qzone.commentWatch = {};

  const ui = await openCenter(t, { live });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.open('实时状态');
  await page.locator('.wh-live .wh-panel').first().waitFor({ state: 'visible' });

  // Mood panel: clamped compass dot + no '设定点 0.00' when setPoint=0 and no cause
  const moodPanel = page.locator('.wh-live .wh-panel', { hasText: '心情与精力' });
  const dot = moodPanel.locator('.wh-compass-dot');
  assert.equal(await dot.evaluate(el => el.style.left), '100%');
  assert.equal(await dot.evaluate(el => el.style.top), '100%');
  const moodText = await moodPanel.innerText();
  assert.ok(moodText.includes('还没有明显心情事件'));
  assert.ok(!moodText.includes('设定点 0.00'));

  // Inner life: deliveryPending precedes previewPending
  const innerText = await page.locator('.wh-live .wh-panel', { hasText: '内心生活' }).innerText();
  assert.ok(innerText.includes('生活分享待核对（散步）：去海边吹风'));

  // Reading excerpt guard: empty {} shows fallback instead of blank excerpt box
  const legacyBook = page.locator('.wh-live .wh-reading-item', { hasText: '格兰特船长的儿女' });
  assert.equal(await legacyBook.locator('.wh-excerpt').count(), 0);
  assert.match(await legacyBook.innerText(), /还没有摘录，下次阅读后生成/);

  // Extras: esports shows even when disabled with 拒收不重试
  const extrasText = await page.locator('.wh-live .wh-panel', { hasText: '新能力' }).innerText();
  assert.ok(extrasText.includes('今日 DSH 已接收 · 待核对 2 · 拒收不重试 1'));

  // Signal fold: open and verify all rows
  const signalFold = page.locator('.wh-live details.wh-fold', { hasText: '动向' });
  await signalFold.locator('summary').click();
  const signalText = await signalFold.innerText();
  assert.ok(signalText.includes('分享/说说按真实时间校对'));
  assert.ok(signalText.includes('传输 Opus 32k'));
  assert.ok(!signalText.includes('响度归一'), 'normalize: false must hide 响度归一');
  assert.ok(signalText.includes('主人私聊可说「黑化模式 / 软萌模式 / 自动声线」'));
  assert.ok(signalText.includes('直播吧'));
  assert.ok(!signalText.includes('联网搜索 · 抓取中'));
  assert.ok(signalText.includes('今日已回 0/5 条 · @ 0/5'));
  assert.ok(signalText.includes('尚未检查'));
  assert.ok(signalText.includes('今日 1/2-5 · 深海研究所'));
  assert.ok(signalText.includes('蓝鲸的歌声'));
  assert.ok(signalText.includes('下次 未安排'));
  assert.ok(signalText.includes('2/3 个启用'));
  assert.ok(signalText.includes('AI与生活 开 · 2 个引擎 facet'));
  assert.ok(signalText.includes('夜读 验证 · 1 个旧链路 facet · 事件'));
  assert.ok(signalText.includes('空模块 关 · 未配置 facet'));
  assert.ok(signalText.includes('1 个代码提案待处理 · 3 个任务等主控'));
  assert.ok(signalText.includes('2 个代码提案'));
  assert.ok(signalText.includes('待审：拍到了夕阳（空间）'));
  assert.ok(signalText.includes('收藏表情与配图库'));
  assert.ok(signalText.includes('主人私聊可跨会话读取/发送'));
  assert.ok(signalText.includes('场景 二次元 60 / 像素 60 · 二次元'));

  // Switch esports source to 'search' and empty, check voice normalize: true, pendingReply, unavailable
  live.content.esports.source = 'search';
  live.content.voiceStyle.transport = { mode: 'opus', bitrate: '48k', normalize: true, loudness: 'loud' };
  live.content.qzone.commentWatch = { repliedToday: 2, maxPerDay: 5, mentionRepliedToday: 1, mentionMaxPerDay: 5, pendingReply: { deliveryPending: false } };
  live.pixelSticker.enabled = false;
  live.sceneSticker.enabled = false;
  await page.getByRole('button', { name: '立即刷新' }).click();
  await page.waitForFunction(() => document.querySelector('.wh-live')?.innerText.includes('响度归一 loud'));
  const signalText2 = await signalFold.innerText();
  assert.ok(signalText2.includes('联网搜索'));
  assert.ok(signalText2.includes('传输 Opus 48k'));
  assert.ok(signalText2.includes('主人私聊发送「查看回复」，按草稿当前编号处理。'));
  assert.ok(signalText2.includes('（关）'));
  assert.deepEqual(ui.errors, []);
});

test('live: graph supports guarded fill, warm/cool edges, self halo, owner ring, drag, hover, cursor zoom and star fallback', async t => {
  const live = makeLiveFixture();
  const ui = await openCenter(t, { live });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.open('实时状态');
  const graphPanel = page.locator('.wh-live .wh-panel', { hasText: '关系图谱' });
  const svg = graphPanel.locator('svg.wh-graph');
  await svg.waitFor({ state: 'visible' });

  // Guarded node fill & edge styles & self halo & owner ring & legend hint
  const guardedFill = await svg.locator('.wh-node-guarded').evaluate(el => getComputedStyle(el).fill);
  assert.equal(guardedFill, 'rgb(127, 114, 151)');
  assert.equal(await svg.locator('.wh-node-halo').count(), 1);
  assert.equal(await svg.locator('.wh-node-ring').count(), 1);
  assert.ok(await svg.locator('.wh-edge-self.wh-edge-warm').count() >= 1);
  assert.ok(await svg.locator('.wh-edge-self.wh-edge-cool').count() >= 1);
  assert.ok(await svg.locator('.wh-edge-person').count() >= 1);
  assert.ok((await graphPanel.innerText()).includes('实线是关系，虚线是群缘。拖拽节点 · 滚轮缩放。'));

  // Initial zoom is min(1, 360/420) < 1
  const initScale = await svg.locator('> g').evaluate(el => {
    const m = /scale\(([^)]+)\)/.exec(el.getAttribute('transform') || '');
    return m ? Number(m[1]) : 1;
  });
  assert.ok(initScale < 0.9 && initScale > 0.8, `expected initial zoom ~0.857, got ${initScale}`);

  // Hover highlight dims non-adjacent nodes
  const alan = svg.locator('.wh-graph-node[data-node-id="u-aaaabbbb01"]');
  const laozhou = svg.locator('.wh-graph-node[data-node-id="u-aaaabbbb03"]');
  await alan.dispatchEvent('pointerenter');
  assert.equal(await alan.evaluate(el => el.classList.contains('wh-hover')), true);
  assert.equal(await laozhou.evaluate(el => el.classList.contains('wh-dim')), true);
  await alan.dispatchEvent('pointerleave');
  assert.equal(await laozhou.evaluate(el => el.classList.contains('wh-dim')), false);

  // Node dragging moves the node and its attached edges
  await svg.scrollIntoViewIfNeeded();
  const beforePos = await alan.getAttribute('transform');
  const beforeEdgePos = await svg.locator('.wh-edge-person').first().evaluate(el => el.getAttribute('x1') + ',' + el.getAttribute('y1'));
  const box = await alan.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 45, box.y + box.height / 2 + 30);
  await page.mouse.up();
  const afterPos = await alan.getAttribute('transform');
  const afterEdgePos = await svg.locator('.wh-edge-person').first().evaluate(el => el.getAttribute('x1') + ',' + el.getAttribute('y1'));
  assert.notEqual(afterPos, beforePos);
  assert.notEqual(afterEdgePos, beforeEdgePos);

  // Cursor-anchored wheel zoom changes pan to keep pointer world coordinate fixed
  const svgBox = await svg.boundingBox();
  const wheelX = svgBox.x + svgBox.width * 0.25;
  const wheelY = svgBox.y + svgBox.height * 0.25;
  const beforeTf = await svg.locator('> g').getAttribute('transform');
  await page.mouse.move(wheelX, wheelY);
  await page.mouse.wheel(0, -300);
  await page.mouse.wheel(0, -300);
  const afterTf = await svg.locator('> g').getAttribute('transform');
  assert.notEqual(afterTf, beforeTf);
  assert.equal(await svg.evaluate(el => el.classList.contains('wh-labels')), true);
  const [, panXBefore, panYBefore] = /translate\(([^ ]+) ([^)]+)\)/.exec(beforeTf);
  const [, panXAfter, panYAfter] = /translate\(([^ ]+) ([^)]+)\)/.exec(afterTf);
  assert.notEqual(panXAfter, panXBefore);
  assert.notEqual(panYAfter, panYBefore);

  // Fallback star graph when data.graph is empty
  live.graph = null;
  await page.getByRole('button', { name: '立即刷新' }).click();
  await graphPanel.locator('svg.wh-star-graph').waitFor({ state: 'visible' });
  assert.equal(await graphPanel.locator('.wh-star-node').count(), 3);

  // Empty graph and empty groups shows fallback message
  live.relationships.groups = [];
  await page.getByRole('button', { name: '立即刷新' }).click();
  await graphPanel.getByText('社会记忆尚未就绪，暂时没有图谱。').waitFor();
  assert.deepEqual(ui.errors, []);
});

test('live: dossier group names, impression chip guard, head click, stage/aff classes and numbered pager', async t => {
  const live = makeLiveFixture();
  // Expand to 18 people so we get 3 pages (and test 60 people = 8 pages for ellipses)
  const extra = Array.from({ length: 60 }, (_, i) => ({
    personId: 'p-extra-' + i,
    name: '群友' + String(i + 1).padStart(2, '0'),
    stage: i % 6,
    stageLabel: ['初识', '眼熟', '熟人', '朋友', '挚友', '亲近'][i % 6],
    sharedGroups: ['group:100001'],
    lastInteraction: Date.now() - (i + 1) * 60000,
    interactions: 10 + i,
    scores: { affection: Math.max(0, 95 - i), trust: 50, familiarity: 40, rapport: 30, bond: 50 },
    impression: i === 0 ? '非常热心' : '',
    impressionSource: 'auto',
    aliases: [],
    memories: { total: 0, recent: [] },
    experiences: [],
  }));
  live.dossiers.people = [...live.dossiers.people, ...extra];

  const ui = await openCenter(t, { live });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.open('实时状态');
  const dossierPanel = page.locator('.wh-live .wh-panel').filter({ has: page.locator('.wh-panel-head h3', { hasText: '人物档案' }) });
  await dossierPanel.waitFor({ state: 'visible' });

  // Mapped group name instead of raw group:100001
  const ownerCard = dossierPanel.locator('.wh-dossier', { hasText: '主人' }).first();
  assert.ok((await ownerCard.innerText()).includes('演示群 · 深海研究所'));
  assert.ok(!(await ownerCard.innerText()).includes('group:100001'));
  assert.equal(await ownerCard.evaluate(el => el.classList.contains('wh-stage-5')), true);
  assert.equal(await ownerCard.locator('.wh-stage.wh-s5').count(), 1);
  assert.equal(await ownerCard.locator('.wh-affection.wh-aff-4').count(), 1);

  // Click head area to expand and verify mapped group in detail + distinct axis classes
  await ownerCard.locator('.wh-dossier-head').click();
  const detail = ownerCard.locator('.wh-dossier-detail');
  await detail.waitFor({ state: 'visible' });
  assert.ok((await detail.innerText()).includes('共同群 演示群 · 深海研究所'));
  assert.ok(!(await detail.innerText()).includes('group:100001'));
  assert.equal(await detail.locator('.wh-axis-trust').count(), 1);
  assert.equal(await detail.locator('.wh-axis-fam').count(), 1);
  assert.equal(await detail.locator('.wh-axis-rap').count(), 1);
  assert.equal(await ownerCard.locator('.wh-dossier-toggle').getAttribute('aria-expanded'), 'true');
  assert.ok((await ownerCard.locator('.wh-dossier-toggle').innerText()).includes('收起完整档案'));

  // Empty impression has NO chip
  const pager = dossierPanel.locator('.wh-pager');
  assert.ok(await pager.locator('.wh-page-gap').count() >= 1, 'expected ellipsis for >7 pages');
  await pager.getByRole('button', { name: '第 8 页' }).click();
  assert.equal(await pager.getByRole('button', { name: '第 8 页' }).getAttribute('aria-current'), 'page');
  const lastCard = dossierPanel.locator('.wh-dossier').last();
  await lastCard.waitFor({ state: 'visible' });
  assert.ok((await lastCard.innerText()).includes('档案还在积累'));
  assert.equal(await lastCard.locator('> p .wh-chip').count(), 0);
  assert.deepEqual(ui.errors, []);
});

test('live: sprite state transitions, consoleImage loading and connection indicator states', async t => {
  const live = makeLiveFixture();
  let mode = 'ok';
  const ctx = await openCustomLive(t, payload => {
    if (!String(payload?.path || '').startsWith('/api/live/snapshot')) return { ok: true, value: { status: 200, json: { ok: true } } };
    if (mode === 'timeout') return { ok: false, error: { code: 'timeout' } };
    if (mode === 'unauth') return { ok: true, value: { status: 401, json: { ok: false } } };
    return { ok: true, value: { status: 200, json: live } };
  });
  if (!ctx) return t.skip(SKIP);
  const { page, errors, imagePaths } = ctx;

  // Initial excited sprite loaded via consoleImage
  const sprite = page.locator('.wh-live img.wh-sprite');
  await page.waitForFunction(() => document.querySelector('.wh-live img.wh-sprite')?.getAttribute('src')?.startsWith('data:image/png'));
  assert.equal(await sprite.getAttribute('data-state'), 'excited');
  assert.equal(await sprite.getAttribute('data-asset'), '/live-assets/whale-pixel-excited.png');
  assert.ok(imagePaths.includes('/live-assets/whale-pixel-excited.png'));
  assert.equal(await page.locator('.wh-live .wh-conn').innerText(), '● LIVE');

  // Transition to pout (valence < -0.20)
  live.persona.mood.valence = -0.4;
  await page.getByRole('button', { name: '立即刷新' }).click();
  await page.waitForFunction(() => document.querySelector('.wh-live img.wh-sprite')?.getAttribute('data-state') === 'pout');

  // Transition to tired (nightQuiet.active && !busy)
  live.persona.mood.valence = 0.5;
  live.nightQuiet.active = true;
  await page.getByRole('button', { name: '立即刷新' }).click();
  await page.waitForFunction(() => document.querySelector('.wh-live img.wh-sprite')?.getAttribute('data-state') === 'tired');

  // Busy overrides nightQuiet back to excited
  live.sessions[0].busy = true;
  await page.getByRole('button', { name: '立即刷新' }).click();
  await page.waitForFunction(() => document.querySelector('.wh-live img.wh-sprite')?.getAttribute('data-state') === 'excited');

  // Connection timeout keeps last-success timestamp and shows 重连中…
  mode = 'timeout';
  await page.getByRole('button', { name: '立即刷新' }).click();
  await page.waitForFunction(() => document.querySelector('.wh-live .wh-conn')?.textContent === '重连中…');
  assert.match(await page.locator('.wh-live .wh-live-status').innerText(), /上次成功 \d{2}:\d{2}:\d{2}/);
  assert.ok(await page.locator('.wh-live .wh-panel').count() >= 10, 'stale panels stay visible');

  // 401 shows 离线 and keeps last-success timestamp
  mode = 'unauth';
  await page.getByRole('button', { name: '立即刷新' }).click();
  await page.waitForFunction(() => document.querySelector('.wh-live .wh-conn')?.textContent === '离线');
  assert.match(await page.locator('.wh-live .wh-live-status').innerText(), /上次成功 \d{2}:\d{2}:\d{2}/);
  assert.deepEqual(errors, []);
});
