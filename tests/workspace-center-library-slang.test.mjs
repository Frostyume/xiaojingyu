import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

function libraryPayload({ stickers = [], stickerMeta = {}, images = [], imageMeta = {}, library = {} } = {}) {
  return {
    stickers: {
      ok: true,
      total: stickerMeta.total ?? stickers.length,
      matched: stickerMeta.matched ?? stickers.length,
      fromCache: stickerMeta.fromCache ?? false,
      writable: stickerMeta.writable ?? true,
      syncedAt: stickerMeta.syncedAt ?? Date.now() - 60000,
      stickers,
      ...stickerMeta.extra,
    },
    images: {
      ok: true,
      total: imageMeta.total ?? images.length,
      entries: images,
      ...imageMeta.extra,
    },
    library: {
      ok: true,
      mood: library.mood ?? { style: 'pixel', count: 1, stickers: [{ file: 'm1.png', mood: 'happy', scene: 'none' }] },
      pixel: library.pixel ?? { style: 'pixel', count: 1, stickers: [{ file: 'm1.png', mood: 'happy', scene: 'none' }] },
      anime: library.anime ?? { style: 'anime', count: 1, stickers: [{ file: 'a1.png', mood: 'shy', scene: 'chat' }] },
      scene: library.scene ?? { style: 'pixel', count: 1, stickers: [{ file: 's1.png', scene: 'reading', label: '看书' }] },
      scenePixel: library.scenePixel ?? { style: 'pixel', count: 1, stickers: [{ file: 's1.png', scene: 'reading', label: '看书' }] },
      sceneAnime: library.sceneAnime ?? { style: 'anime', count: 1, stickers: [{ file: 'sa1.png', scene: 'coffee', label: '喝咖啡' }] },
    },
  };
}

test('library: separate searches with Enter & 刷新, full card metadata, alias deduplication, 200+ show-more, and sync failure', async t => {
  const stickers205 = Array.from({ length: 205 }, (_, i) => ({
    id: `st-${i + 1}`,
    desc: i === 0 ? '开心鲸鱼' : '',
    localNote: i === 0 ? '打招呼专用' : '',
    tags: i === 0 ? ['开心', 'Q版'] : [],
    usage: i === 0 ? '早安问候' : '',
    useCount: i === 0 ? 7 : 0,
    md5: i === 0 ? 'abcdef1234567890' : '',
  }));
  const images = [
    { id: 'img-1', name: '海边风景', note: '周末拍的', tags: ['大海', '夏天'], width: 800, height: 600, bytes: 20480, useCount: 3, url: '/api/library/images/img-1' },
    { id: 'img-2', name: '未备注图', note: '', tags: [], width: 0, height: 0, bytes: 0, useCount: 0 },
  ];
  const data = libraryPayload({
    stickers: stickers205,
    stickerMeta: { total: 205, matched: 205, fromCache: true, writable: false },
    images,
    imageMeta: { total: 2 },
  });

  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path.startsWith('/api/stickers?')) {
        const u = new URL('http://local' + path);
        const q = u.searchParams.get('query') || '';
        const list = q ? data.stickers.stickers.filter(s => (s.desc + s.localNote).includes(q)) : data.stickers.stickers;
        return { status: 200, json: { ...data.stickers, matched: list.length, stickers: list } };
      }
      if (path.startsWith('/api/library/images?')) {
        const u = new URL('http://local' + path);
        const q = u.searchParams.get('query') || '';
        const list = q ? data.images.entries.filter(s => (s.name + s.note).includes(q)) : data.images.entries;
        return { status: 200, json: { ...data.images, entries: list } };
      }
      if (path === '/api/sticker-library') return { status: 200, json: data.library };
      if (method === 'POST' && path === '/api/stickers/sync') {
        return { status: 503, json: { ok: false, error: '未获取到最新 QQ 表情，请检查连接后重试' } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('资源库');

  const stickerPanel = page.locator('.wh-panel', { hasText: '表情库' }).first();
  const imagePanel = page.locator('.wh-panel', { hasText: '图片库' }).first();
  const libraryPanel = page.locator('.wh-panel', { hasText: '贴纸库（心情 / 场景）' }).first();

  // Full sticker metadata + flags + 200 limit with show-more button
  const stickerText = await stickerPanel.innerText();
  assert.match(stickerText, /205\/205 条 · 本地缓存 · 本地库只读或保存失败/);
  assert.match(stickerText, /描述：开心鲸鱼/);
  assert.match(stickerText, /本地备注：打招呼专用/);
  assert.match(stickerText, /标签：开心 \/ Q版/);
  assert.match(stickerText, /用法：早安问候/);
  assert.match(stickerText, /使用 7 次 · md5 abcdef123456…/);
  assert.match(stickerText, /描述：（未填写）/);
  assert.equal(await stickerPanel.locator('.wh-lib-cell').count(), 200);
  await stickerPanel.getByRole('button', { name: /显示更多（剩余 5 张）/ }).click();
  assert.equal(await stickerPanel.locator('.wh-lib-cell').count(), 205);

  // Full image metadata
  const imageText = await imagePanel.innerText();
  assert.match(imageText, /2\/2 张/);
  assert.match(imageText, /备注：周末拍的/);
  assert.match(imageText, /标签：大海 \/ 夏天/);
  assert.match(imageText, /800×600 · 20 KB · 使用 3 次/);
  assert.match(imageText, /备注：（未填写）/);

  // Deduplicated mood/pixel and scene/scenePixel aliases (no duplicate pixel grids)
  const libText = await libraryPanel.innerText();
  assert.match(libText, /回复：二次元 1 \/ 像素 1 张 · 场景：二次元 1 \/ 像素 1 张/);
  assert.equal(await libraryPanel.getByText(/心情（像素 · 1 张）/).count(), 1);
  assert.equal(await libraryPanel.getByText(/场景（像素 · 1 张）/).count(), 1);
  assert.equal(await libraryPanel.locator('details').count(), 2);
  assert.equal(await libraryPanel.locator('details[open]').count(), 0);
  assert.match(libText, /style: pixel/);
  assert.match(libText, /m1\.png/);
  assert.match(libText, /看书/);
  assert.match(libText, /场景：reading/);

  // Separate sticker search via Enter
  const stickerInput = stickerPanel.getByLabel('搜索表情');
  assert.equal(await stickerInput.getAttribute('placeholder'), '搜索描述/备注/标签…');
  await stickerInput.fill('不存在的表情');
  await stickerInput.press('Enter');
  await ui.waitForCall(c => c.path.includes('/api/stickers?') && c.path.includes(encodeURIComponent('不存在的表情')));
  await stickerPanel.getByText('这个筛选下没有表情').waitFor();
  assert.match(await stickerPanel.innerText(), /0\/205 条（已筛选）/);

  // Separate image search via own 刷新 button (without altering sticker query)
  const imageInput = imagePanel.getByLabel('搜索图片');
  assert.equal(await imageInput.getAttribute('placeholder'), '搜索名称/备注/标签…');
  await imageInput.fill('没有这种图');
  await imagePanel.getByRole('button', { name: '刷新' }).click();
  await ui.waitForCall(c => c.path.includes('/api/library/images?') && c.path.includes(encodeURIComponent('没有这种图')));
  await imagePanel.getByText('这个筛选下没有图片').waitFor();
  assert.match(await imagePanel.innerText(), /0\/2 张（已筛选）/);

  // Sync failure shows old message
  await stickerPanel.getByRole('button', { name: '从 QQ 同步' }).click();
  await ui.waitForCall(c => c.method === 'POST' && c.path === '/api/stickers/sync');
  await page.waitForFunction(() => /同步失败：未获取到最新 QQ 表情/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.match(await stickerPanel.innerText(), /同步失败：未获取到最新 QQ 表情/);
  assert.deepEqual(ui.errors, []);
});

test('library: cxImage loads when IntersectionObserver is undefined and shows empty sticker-library states', async t => {
  const emptyLib = libraryPayload({
    library: {
      pixel: { style: 'pixel', count: 0, stickers: [] },
      mood: { style: 'pixel', count: 0, stickers: [] },
      anime: { style: 'anime', count: 0, stickers: [] },
      scenePixel: { style: 'pixel', count: 0, stickers: [] },
      scene: { style: 'pixel', count: 0, stickers: [] },
      sceneAnime: { style: 'anime', count: 0, stickers: [] },
    },
  });
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path.startsWith('/api/stickers?')) return { status: 200, json: emptyLib.stickers };
      if (path.startsWith('/api/library/images?')) return {
        status: 200,
        json: { ok: true, total: 1, entries: [{ id: 'lazy-1', name: '懒加载图', url: '/api/library/images/lazy-1' }] },
      };
      if (path === '/api/sticker-library') return { status: 200, json: emptyLib.library };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  // Remove IntersectionObserver and wrap consoleImage RPC counter
  await page.evaluate(() => {
    window.IntersectionObserver = undefined;
  });
  await ui.view('资源库');
  // In center-ui-harness consoleImage returns dataUrl:'', so cxImage replaces <img> with <span class="wh-chip"> once load() runs
  await page.locator('.wh-panel', { hasText: '图片库' }).locator('.wh-lib-cell .wh-chip').waitFor();
  const libraryPanel = page.locator('.wh-panel', { hasText: '贴纸库（心情 / 场景）' }).first();
  assert.match(await libraryPanel.innerText(), /该风格暂无心情贴纸/);
  assert.match(await libraryPanel.innerText(), /该风格暂无场景贴纸/);
  assert.deepEqual(ui.errors, []);
});

test('slang: read-only notice, config defaults, live search, columns, inline confirm/edit & research all', async t => {
  let entries = [
    {
      id: 'c1', content: '绝绝子', count: 5, status: 'candidate', source: 'auto',
      meaning: '', usage: '感叹', example: '今天风景绝绝子', risk: '略过时',
      sources: ['https://s1.test', 'https://s2.test', 'https://s3.test', 'https://s4.test', 'https://s5.test', 'https://s6.test'],
      evidence: [
        { sender: '路人甲', text: '路人测试发言内容' },
        { sender: 'AI提交', text: '22222222223333333333444444444455555' },
        { sender: '小王', text: '最新语境：真的绝绝子呀超过三十个字截断测试测试测试' },
      ],
      research: { confirmed: true, confidence: 0.85 },
    },
    { id: 'f1', content: 'yyds', count: 10, status: 'confirmed', source: 'manual', meaning: '永远的神', sources: [], evidence: [] },
    { id: 'r1', content: '旧梗', count: 1, status: 'rejected', source: 'auto', meaning: '', risk: '过期黑话', sources: [], evidence: [] },
  ];
  let writable = false;

  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (method === 'GET' && path === '/api/slang') return { status: 200, json: { ok: true, entries, config: {}, writable } };
      if (method === 'POST' && path === '/api/slang/research') {
        return { status: 200, json: { ok: true, count: body?.ids ? body.ids.length : 1, remaining: 0 } };
      }
      if (method === 'POST' && path === '/api/slang/c1/confirm') {
        entries = entries.map(e => e.id === 'c1' ? { ...e, ...body, status: 'confirmed' } : e);
        return { status: 200, json: { ok: true } };
      }
      if (method === 'PATCH' && path === '/api/slang/c1') {
        entries = entries.map(e => e.id === 'c1' ? { ...e, ...body } : e);
        return { status: 200, json: { ok: true } };
      }
      if (method === 'POST' && path === '/api/slang/config') return { status: 200, json: { ok: true } };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('黑话词库');

  // 1) Read-only notice & disabled buttons
  const alert = page.locator('[role="alert"]');
  assert.match(await alert.innerText(), /词库加载失败，当前仅供核对。可读条目可能不完整，已暂停写入和聊天引用。请先保留并修复 state\/slang\.json，再重启桥接。/);
  assert.equal(await page.getByRole('button', { name: '研究全部候选' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '添加入库（确认）' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '保存黑话参数' }).isDisabled(), false);

  // 2) Config defaults match old console when config is {}
  const configPanel = page.locator('.wh-panel', { hasText: '黑话参数' });
  assert.equal(await configPanel.getByLabel('启用黑话学习').isChecked(), true);
  assert.equal(await configPanel.getByLabel('触发提取最少消息数').inputValue(), '10');
  assert.equal(await configPanel.getByLabel('提取冷却（毫秒）').inputValue(), '300000');
  assert.equal(await configPanel.getByLabel('研究触发阈值（逗号分隔）').inputValue(), '2, 4, 8');
  assert.equal(await configPanel.getByLabel('注入最大条数').inputValue(), '8');
  assert.equal(await configPanel.getByLabel('学习会话 preset').inputValue(), 'qq-chat');
  assert.equal(await configPanel.getByLabel('学习工作区名').inputValue(), 'QQ 黑话学习');
  assert.equal(await configPanel.getByLabel('自动联网研究').isChecked(), true);
  await configPanel.getByRole('button', { name: '保存黑话参数' }).click();
  const cfgCall = await ui.waitForCall(c => c.path === '/api/slang/config');
  assert.deepEqual(cfgCall.body, {
    enabled: true, extractMinMessages: 10, extractCooldownMs: 300000, inferenceThresholds: [2, 4, 8],
    injectMax: 8, learnerPreset: 'qq-chat', workspaceTitle: 'QQ 黑话学习', autoResearch: true,
  });

  // Switch to writable=true and reload
  writable = true;
  await page.getByRole('button', { name: '刷新本页' }).click();
  await page.getByRole('button', { name: '研究全部候选' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '研究全部候选' }).isDisabled(), false);

  const slangPanel = page.locator('.wh-panel', { hasText: '黑话词库' }).first();

  // 3) Columns: status pill, AI提交 source, meaning placeholder, research tag, <=5 sources, last 2 evidence
  const rowText = await slangPanel.locator('tbody tr').first().innerText();
  assert.match(rowText, /候选/);
  assert.match(rowText, /AI提交/);
  assert.match(rowText, /待研究/);
  assert.match(rowText, /研究已确认（置信 85%）/);
  assert.match(rowText, /🔗 https:\/\/s5\.test/);
  assert.doesNotMatch(rowText, /https:\/\/s6\.test/);
  assert.doesNotMatch(rowText, /路人甲/);
  assert.match(rowText, /小王：最新语境：真的绝绝子呀超过三十个字截断测试测试/);
  assert.match(await slangPanel.innerText(), /共 1 条，显示 1 条（可滚动查找）/);

  // 4) Live search across evidence & risk + per-tab placeholders + empty messages
  const searchInput = slangPanel.getByLabel('搜索词条');
  assert.equal(await searchInput.getAttribute('placeholder'), '搜索词条 / 草稿含义 / 语境证据');
  await searchInput.fill('略过时');
  assert.equal(await slangPanel.locator('tbody tr').count(), 1);
  await searchInput.fill('不存在的词');
  await slangPanel.getByText('没有符合条件的词条').waitFor();
  await searchInput.fill('');

  // 5) 研究全部候选 sends {} without ids
  await slangPanel.getByRole('button', { name: '研究全部候选' }).click();
  const researchAll = await ui.waitForCall(c => c.path === '/api/slang/research');
  assert.deepEqual(researchAll.body, {});
  await slangPanel.getByText('已排队研究 1 条，结果以词库为准').waitFor();

  // 6) Row 确认 inline panel: meaning required guard, 送 DSH 研究, and 直接确认（转正）
  await slangPanel.locator('tbody tr').first().getByRole('button', { name: '确认' }).click();
  const editor = slangPanel.locator('.wh-sl-editor');
  assert.match(await editor.innerText(), /确认黑话：绝绝子/);
  assert.match(await editor.innerText(), /你可以直接填写含义\/用法并转正/);
  // Meaning empty guard
  await editor.getByRole('button', { name: '直接确认（转正）' }).click();
  await slangPanel.getByText('请先填写含义，确认后才会注入 AI 上下文').waitFor();
  // 送 DSH 研究
  await editor.getByRole('button', { name: '送 DSH 研究' }).click();
  const sendResCall = await ui.waitForCall(c => c.path === '/api/slang/research' && Array.isArray(c.body?.ids));
  assert.deepEqual(sendResCall.body, { ids: ['c1'] });
  await slangPanel.getByText('已送「绝绝子」到 DSH 深度联网研究，稍后刷新查看结果').waitFor();

  // Re-open 确认 and submit 直接确认（转正）
  await slangPanel.locator('tbody tr').first().getByRole('button', { name: '确认' }).click();
  await editor.getByLabel('含义').fill('好到极致');
  await editor.getByRole('button', { name: '直接确认（转正）' }).click();
  const confirmCall = await ui.waitForCall(c => c.path === '/api/slang/c1/confirm');
  assert.deepEqual(confirmCall.body, {
    meaning: '好到极致', usage: '感叹', example: '今天风景绝绝子', risk: '略过时',
    sources: ['https://s1.test', 'https://s2.test', 'https://s3.test', 'https://s4.test', 'https://s5.test', 'https://s6.test'],
  });
  await slangPanel.getByText('✅ 已确认转正').waitFor();

  // 7) Candidate empty state + Confirmed tab shows 手动 source & placeholder + 编辑 inline panel
  await slangPanel.getByText('暂无候选黑话，等 DSH 自动提取、AI 提交或手动添加').waitFor();
  await slangPanel.getByRole('button', { name: /已确认/ }).click();
  assert.equal(await slangPanel.getByLabel('搜索词条').getAttribute('placeholder'), '搜索词条 / 含义 / 用法 / 示例 / 来源');
  assert.match(await slangPanel.locator('tbody').innerText(), /手动/);
  await slangPanel.locator('tbody tr', { hasText: '绝绝子' }).getByRole('button', { name: '编辑' }).click();
  const editFold = slangPanel.locator('.wh-sl-editor');
  assert.match(await editFold.innerText(), /编辑黑话：绝绝子/);
  assert.match(await editFold.innerText(), /修改后保存；候选不会转正，已确认仍保持已确认。/);
  await editFold.getByLabel('含义').fill('');
  await editFold.getByRole('button', { name: '保存修改' }).click();
  await slangPanel.getByText('请先填写含义，确认后才会注入 AI 上下文').waitFor();
  await editFold.getByLabel('含义').fill('非常赞');
  await editFold.getByRole('button', { name: '保存修改' }).click();
  const patchCall = await ui.waitForCall(c => c.method === 'PATCH' && c.path === '/api/slang/c1');
  assert.equal(patchCall.body.meaning, '非常赞');
  await slangPanel.getByText('✅ 已保存').waitFor();
  await slangPanel.getByRole('button', { name: /已拒绝/ }).click();
  assert.equal(await slangPanel.getByLabel('搜索词条').getAttribute('placeholder'), '搜索词条 / 拒绝原因');
  assert.deepEqual(ui.errors, []);
});

test('slang: batch guards, confirms, status filtering, 批量恢复为候选, manual add & page-size select', async t => {
  let entries = [
    { id: 'c1', content: '词1', count: 2, status: 'candidate', meaning: '意1' },
    { id: 'c2', content: '词2', count: 2, status: 'candidate', meaning: '' },
    { id: 'r1', content: '拒1', count: 1, status: 'rejected', meaning: '' },
    { id: 'r2', content: '拒2', count: 1, status: 'rejected', meaning: '' },
  ];

  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (method === 'GET' && path === '/api/slang') return { status: 200, json: { ok: true, entries, config: {}, writable: true } };
      if (method === 'POST' && path === '/api/slang/batch-confirm') {
        entries = entries.map(e => e.id === 'c1' ? { ...e, status: 'confirmed' } : e);
        return { status: 200, json: { ok: true, confirmedCount: 1, skippedCount: 1 } };
      }
      if (method === 'PATCH' && path.startsWith('/api/slang/')) {
        const id = path.split('/').pop();
        entries = entries.map(e => e.id === id ? { ...e, ...body } : e);
        return { status: 200, json: { ok: true } };
      }
      if (method === 'POST' && path === '/api/slang') {
        entries = [...entries, { id: 'm1', ...body, status: 'confirmed', source: 'manual', count: 1 }];
        return { status: 200, json: { ok: true } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('黑话词库');
  const panel = page.locator('.wh-panel', { hasText: '黑话词库' }).first();

  // Empty selection guard on 批量确认
  await panel.getByRole('button', { name: '批量确认（有含义）' }).click();
  await panel.getByText('请先勾选要确认的候选词').waitFor();

  // Tri-state select-all: select 1 of 2 => indeterminate = true
  await panel.getByLabel('选择 词1').check();
  assert.equal(await panel.getByLabel('全选').evaluate(el => el.indeterminate), true);
  await panel.getByLabel('全选').check();
  assert.equal(await panel.getByLabel('全选').evaluate(el => el.indeterminate), false);
  assert.equal(await panel.getByLabel('全选').evaluate(el => el.checked), true);
  await panel.getByText('已选 2 条').waitFor();

  // Confirm with count & result message
  await panel.getByRole('button', { name: '批量确认（有含义）' }).click();
  await panel.getByText('确定批量确认 2 条候选？缺少含义的会被跳过。').waitFor();
  await panel.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/slang/batch-confirm');
  await panel.getByText('✅ 已确认 1 条，跳过 1 条').waitFor();

  // Switch to rejected tab, verify selected count is 0, select r1 & r2, 批量恢复为候选 loops PATCH
  await panel.getByRole('button', { name: /已拒绝/ }).click();
  await panel.getByText('已选 0 条').waitFor();
  await panel.getByLabel('全选').check();
  await panel.getByRole('button', { name: '批量恢复为候选' }).click();
  await ui.waitForCall(c => c.method === 'PATCH' && c.path === '/api/slang/r1' && c.body.status === 'candidate');
  await ui.waitForCall(c => c.method === 'PATCH' && c.path === '/api/slang/r2' && c.body.status === 'candidate');
  await panel.getByText('✅ 已恢复 2/2 条为候选').waitFor();

  // Page size options present
  const limitSelect = panel.getByLabel('每页条数');
  assert.deepEqual(await limitSelect.locator('option').allInnerTexts(), ['每页 50', '每页 100', '每页 200', '每页 500']);

  // Manual add empty guard & clears inputs on success
  await panel.getByRole('button', { name: '添加入库（确认）' }).click();
  await panel.getByText('词条不能为空').waitFor();
  await panel.getByLabel('词条', { exact: true }).fill('新黑话');
  await panel.getByLabel('含义', { exact: true }).fill('新含义');
  await panel.getByLabel('用法', { exact: true }).fill('新用法');
  await panel.getByLabel('示例', { exact: true }).fill('新示例');
  await panel.getByRole('button', { name: '添加入库（确认）' }).click();
  const addCall = await ui.waitForCall(c => c.method === 'POST' && c.path === '/api/slang');
  assert.deepEqual(addCall.body, { content: '新黑话', meaning: '新含义', usage: '新用法', example: '新示例' });
  await panel.getByText('✅ 已添加').waitFor();
  assert.equal(await panel.getByLabel('词条', { exact: true }).inputValue(), '');
  assert.equal(await panel.getByLabel('含义', { exact: true }).inputValue(), '');
  assert.equal(await panel.getByLabel('用法', { exact: true }).inputValue(), '');
  assert.equal(await panel.getByLabel('示例', { exact: true }).inputValue(), '');
  assert.deepEqual(ui.errors, []);
});
