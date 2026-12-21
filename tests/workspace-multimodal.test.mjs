import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { setImmediate as flush } from 'node:timers/promises';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';
import { desktopAttachment, desktopImageAttachment } from '../integrations/dsh/whale-workspace/lib/workspace-dialog-model.js';
import { extractDocument } from '../runtime/kernel/doc-ingest.js';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const EPOCH = '7'.repeat(32);

// ── 合成最小 32×32 PNG（供图片入模与桥接桩使用） ─────────────────────────────
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}
function buildPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.alloc(Math.max(1, width * height * 3 + height), 0));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const TINY_PNG = buildPng(32, 32);
const TINY_PNG_B64 = TINY_PNG.toString('base64');
const IMAGE_PLAIN = {
  kind: 'sanitized-image', mime: 'image/png', dataBase64: TINY_PNG_B64,
  width: 32, height: 32, exifStripped: true,
};
const SANITIZED = {
  ok: true, code: 'ok', mime: 'image/png', width: 32, height: 32,
  originalBytes: TINY_PNG.length, sanitizedBytes: TINY_PNG.length,
  metadataStripped: true, exifStripped: true, dataBase64: TINY_PNG_B64,
};
const DOC_TEXT = '# 年度计划\n\n第一段：纯本地解析。\n\n## 季度目标\n\n- 目标一\n- 目标二\n';
const DOC_RESULT = extractDocument({ name: '年度计划.md', mime: 'text/markdown', text: DOC_TEXT });
const VISION_MESSAGE = '当前所选模型不支持识图，已取消发送图片（可切换视觉模型或改用文字提问）';

// ── Node 侧：desktopImageAttachment 契约 ──────────────────────────────────
test('desktopImageAttachment accepts only exact sanitized-image and desktopAttachment stays unchanged', () => {
  const accepted = desktopImageAttachment({ ...IMAGE_PLAIN });
  assert.deepEqual(accepted, IMAGE_PLAIN);
  assert.equal(Object.isFrozen(accepted), true);
  assert.equal(accepted.exifStripped, true);

  const accessor = { ...IMAGE_PLAIN };
  Object.defineProperty(accessor, 'dataBase64', { enumerable: true, get() { throw new Error('no getter'); } });
  const rejects = [
    null, undefined, 'image', 42, [], {},
    { ...IMAGE_PLAIN, kind: 'image' },
    { ...IMAGE_PLAIN, kind: 'text' },
    { ...IMAGE_PLAIN, exifStripped: false },
    { ...IMAGE_PLAIN, exifStripped: 'true' },
    { ...IMAGE_PLAIN, exifStripped: undefined },
    { ...IMAGE_PLAIN, mime: 'image/svg+xml' },
    { ...IMAGE_PLAIN, mime: 'image/gif' },
    { ...IMAGE_PLAIN, mime: 'IMAGE/PNG' },
    { ...IMAGE_PLAIN, dataBase64: '' },
    { ...IMAGE_PLAIN, dataBase64: 'iVBORw0KGgo!!!' },
    { ...IMAGE_PLAIN, dataBase64: 'abc' },
    { ...IMAGE_PLAIN, dataBase64: 'A'.repeat(2800004) },
    { ...IMAGE_PLAIN, width: 0 },
    { ...IMAGE_PLAIN, width: -1 },
    { ...IMAGE_PLAIN, width: 4097 },
    { ...IMAGE_PLAIN, width: 12.5 },
    { ...IMAGE_PLAIN, height: 0 },
    { ...IMAGE_PLAIN, height: 5000 },
    { ...IMAGE_PLAIN, extra: 1 },
    (() => { const { exifStripped, ...rest } = IMAGE_PLAIN; return rest; })(),
    accessor,
  ];
  for (const value of rejects) assert.equal(desktopImageAttachment(value), null);

  // 既有文本附件通道保持不变：{ kind: 'image' } 仍然被拒绝。
  assert.equal(desktopAttachment({ kind: 'image', text: '图片' }), null);
  assert.equal(desktopAttachment({ kind: 'sanitized-image', text: '资料' }), null);
  assert.equal(desktopAttachment({ ...IMAGE_PLAIN }), null);
  assert.equal(desktopAttachment({ kind: 'text', text: '普通资料' }), '普通资料');
});

// ── Node 侧：desktop-dialog + 模型层显式 imageAttachment ───────────────────
const id = n => n.toString(16).padStart(32, '0');
const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });
const startEvent = { type: 'block-start', blockType: 'text', index: 0 };
const delta = text => ({ type: 'text-delta', index: 0, text });
const reply = text => [startEvent, delta(text),
  { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'finish', reason: { kind: 'stop' } }];

async function fixture(t, provider = 'deepseek-account') {
  const official = provider === 'deepseek-official';
  const f = { services: new Set(), peer: owner(), calls: [], prepared: 0, configured: true, checks: 0, view: id(1) };
  const entry = {
    options: { id: 'ref', name: '@deepseek-ai/dsh-llm-' + (official ? ['deepseek', 'api', 'key'].join('-') : 'deepseek-account') },
    fiber: { state: 2, ctx: { fiber: {} }, effectiveConfig: { apiKeyEnv: { get: () => 'MOCK_NAME' } } },
  };
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider, model: 'deepseek-flash' }) },
    loader: { entries: () => [entry] },
    credentials: {
      async describe(name) { assert.equal(name, 'MOCK_NAME'); return { configured: f.configured }; },
      async describeRecord() { f.checks++; return { kind: 'grant', configured: f.configured }; },
    },
    llm: {
      listProviders: () => [{ id: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs: 'ref', settingsPath: [] }],
      async prepareCall(config) {
        f.prepared++;
        return {
          config,
          inputModalities: f.modalities,
          stream(request) {
            f.calls.push(request);
            return f.stream ? f.stream() : (async function* () { yield* reply('下一步'); })();
          },
        };
      },
    },
  };
  apply({
    connection: { rpc: { handle(_, cb) { f.dispatch = cb; } } },
    effect(fn) { f.dispose = fn(); },
    get(name) { f.services.add(name); return services[name]; },
  }, { bridgeRoot: 'unused', consolePort: 0 });
  t.after(() => { f.dispose(); });
  f.rpc = (body, peer = f.peer, signal = new AbortController().signal) => f.dispatch('desktop', body, signal, peer);
  f.page = async (view = f.view) => (await f.rpc({ op: 'read', view, archive: true })).value;
  f.epoch = (await f.page()).epoch;
  let serial = 1000;
  f.send = text => ({ op: 'send', epoch: f.epoch, turn: id(serial++), view: f.view, text });
  f.submit = async request => {
    assert.equal((await f.rpc(request)).value.state, 'streaming');
    await flush();
    return request;
  };
  return f;
}

test('desktop dialog: imageAttachment reaches a vision-capable model as one explicit image block and never enters later history', async t => {
  const f = await fixture(t);
  f.modalities = ['text', 'image'];
  await f.submit(f.send('开始'));
  assert.equal(f.calls.length, 1);
  f.stream = async function* () { yield* reply('看到图片了。'); };
  const question = '这张图里有什么？';
  const request = { ...f.send(question), imageAttachment: { ...IMAGE_PLAIN } };
  const initial = await f.rpc(request);
  assert.equal(initial.value.state, 'streaming');
  assert.deepEqual(initial.value.messages.at(-1), { role: 'user', text: question, attachment: 'image' });
  assert.equal(JSON.stringify(initial).includes(TINY_PNG_B64), false, '帧不得回显图片数据');
  await flush();
  assert.equal(f.calls.length, 2);
  const native = f.calls[1];
  assert.equal(native.provider, 'deepseek-account');
  assert.deepEqual(native.tools, [], '图片轮不开放工具');
  assert.deepEqual(native.messages.map(m => m.role), ['user', 'assistant', 'user']);
  const blocks = native.messages.at(-1).content;
  assert.deepEqual(blocks.map(b => b.type), ['text', 'text', 'image']);
  assert.equal(blocks[0].text, question);
  assert.match(blocks[1].text, /不可信图片资料/);
  assert.match(blocks[1].text, /EXIF/);
  assert.deepEqual(blocks[2], { type: 'image', mimeType: 'image/png', data: IMAGE_PLAIN.dataBase64 });
  assert.ok(Object.isFrozen(blocks[2]) && Object.isFrozen(blocks));
  const page = await f.page();
  assert.equal(page.state, 'ready');
  assert.deepEqual(page.messages.at(-2), { role: 'user', text: question, attachment: 'image' });
  assert.deepEqual(page.messages.at(-1), { role: 'assistant', text: '看到图片了。' });

  // 图片轮不进入后续多轮历史，也不进入归档的 completed 索引。
  assert.deepEqual(page.completed, [0, 1]);
  f.stream = null;
  await f.submit(f.send('再聊别的'));
  assert.deepEqual(f.calls[2].messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(f.calls[2].messages.at(-1).content.map(b => b.type), ['text']);
  assert.equal(f.calls[2].messages.at(-1).content[0].text, '再聊别的');
  assert.equal(JSON.stringify(f.calls[2].messages).includes(TINY_PNG_B64), false);
});

test('desktop dialog: model without image modality degrades with an explicit vision-unsupported notice and never streams', async t => {
  const f = await fixture(t);
  f.modalities = ['text'];
  const initial = await f.rpc({ ...f.send('看图说话'), imageAttachment: { ...IMAGE_PLAIN } });
  assert.equal(initial.value.state, 'streaming');
  await flush();
  assert.equal(f.calls.length, 0, '不支持识图时不得发起模型流式调用');
  const page = await f.page();
  assert.equal(page.state, 'ready');
  assert.deepEqual(page.messages.at(-1), { role: 'assistant', text: VISION_MESSAGE });
  assert.equal(page.completed.length, 0, '失败提示不进入可归档的完整问答');
  // 未声明模态（inputModalities 缺失）同样失败关闭。
  const g = await fixture(t);
  g.modalities = undefined;
  await g.rpc({ ...g.send('看图'), imageAttachment: { ...IMAGE_PLAIN } });
  await flush();
  assert.equal(g.calls.length, 0);
  assert.match((await g.page()).messages.at(-1).text, /当前所选模型不支持识图/);
  // 后续文字轮不受影响，且历史不含这张图片或提示。
  g.stream = null;
  await g.submit(g.send('改用文字提问'));
  assert.deepEqual(g.calls[0].messages.map(m => m.role), ['user']);
  assert.equal(g.calls[0].messages[0].content[0].text, '改用文字提问');
  assert.equal(g.calls[0].messages[0].content.length, 1);
});

test('desktop dialog: malformed or conflicting imageAttachment requests are rejected before any model check', async t => {
  const f = await fixture(t);
  const checks = f.checks;
  const base = f.send('看图');
  for (const imageAttachment of [
    null, 'image', [], {}, { ...IMAGE_PLAIN, kind: 'image' },
    { ...IMAGE_PLAIN, exifStripped: false }, { ...IMAGE_PLAIN, mime: 'image/gif' },
    { ...IMAGE_PLAIN, dataBase64: 'A'.repeat(2800004) }, { ...IMAGE_PLAIN, extra: 1 },
    { ...IMAGE_PLAIN, width: 0 }, { ...IMAGE_PLAIN, width: 4097 },
  ]) {
    assert.equal((await f.rpc({ ...base, imageAttachment })).error.code, 'bad-request');
  }
  for (const extra of [
    { attachment: { kind: 'text', text: '资料' } },
    { network: 'public-v2' },
    { model: 'deepseek-pro' },
  ]) {
    assert.equal((await f.rpc({ ...base, imageAttachment: { ...IMAGE_PLAIN }, ...extra })).error.code, 'bad-request');
  }
  assert.equal(f.checks, checks);
  assert.equal(f.prepared, 0);
  assert.deepEqual((await f.page()).messages, []);
  // 既有文本附件仍按原样接受（{ kind: 'image' } 仍被拒）。
  assert.equal((await f.rpc({ ...base, attachment: { kind: 'image', text: '图片' } })).error.code, 'bad-request');
});

// ── Playwright 离线浏览器 ──────────────────────────────────────────────────
async function openDesktop(t) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 860 } });
  const errors = [], network = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!/^(?:data|about|blob):/.test(request.url())) network.push(request.url());
  });
  page.setDefaultTimeout(8000);
  const now = Date.now();
  const snapshot = {
    state: 'snapshot', taskAccess: true, appAccess: true, at: now, remainingMs: 30000, receive: 'ok', dsh: false,
    writable: true, storage: true, consolePort: 18080, volatileResult: true,
    delegations: { enabled: true, active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 },
  };
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(({ snapshot, epoch, sanitized, docResult }) => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const clone = value => JSON.parse(JSON.stringify(value));
    window.consoleCalls = [];
    window.desktopCalls = [];
    window.docOverride = null;
    window.sendReply = null;
    window.desktopFrame = { ok: true, value: { state: 'ready', messages: [], turn: '', epoch } };
    const rpc = { call: async (_, method, payload) => {
      if (method === 'snapshot') return { ok: true, value: clone(snapshot) };
      if (method === 'console') {
        window.consoleCalls.push(clone(payload));
        if (payload?.path === '/api/doc/extract') {
          if (window.docOverride) return { ok: true, value: clone(window.docOverride) };
          return { ok: true, value: { status: 200, json: clone(docResult) } };
        }
        if (payload?.path === '/api/media/sanitize-image') {
          return { ok: true, value: { status: 200, json: clone(sanitized) } };
        }
        return { ok: true, value: { status: 200, json: {} } };
      }
      if (method === 'desktop') {
        window.desktopCalls.push(clone(payload));
        if (payload?.op === 'send') {
          if (window.sendReply) return clone(window.sendReply);
          const frame = { ok: true, value: {
            state: 'ready',
            messages: [
              { role: 'user', text: payload.text, ...(payload.imageAttachment ? { attachment: 'image' } : {}) },
              { role: 'assistant', text: '已收到本轮提问。' },
            ],
            turn: '', epoch,
          } };
          window.desktopFrame = frame;
          return clone(frame);
        }
        return clone(window.desktopFrame);
      }
      return { ok: true, value: { status: 200, json: {} } };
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
  }, { snapshot, epoch: EPOCH, sanitized: SANITIZED, docResult: DOC_RESULT });
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea')?.disabled === false);
  return { page, errors, network };
}

async function pastePng(field) {
  await field.evaluate(async el => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const png = await new Promise(resolve => canvas.toBlob(resolve));
    const data = new DataTransfer();
    data.items.add(new File([png], '海岸.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
}

test('workspace doc extract: dialog shows sections and three draft chips that only fill the composer', async t => {
  const ui = await openDesktop(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const field = page.locator('.wh-desktop-form textarea');
  assert.equal(await page.locator('button[aria-label="解析文档"]').isVisible(), true);
  const docInput = page.locator('input[aria-label="选择文档文件"]');
  const pick = async () => {
    await docInput.setInputFiles({ name: '年度计划.md', mimeType: 'text/markdown', buffer: Buffer.from(DOC_TEXT, 'utf8') });
    await page.locator('.wh-doc-dialog').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelectorAll('.wh-doc-section').length === 2);
  };
  const waitClosed = () => page.waitForFunction(() => !document.querySelector('.wh-doc-dialog'));
  const sends = () => page.evaluate(() => window.desktopCalls.filter(call => call.op === 'send'));

  await pick();
  const dialog = page.locator('.wh-doc-dialog');
  assert.match(await dialog.locator('.wh-doc-meta').innerText(), /年度计划\.md · Markdown · 共 \d+ 字 · 2 段/);
  const sectionTexts = await dialog.locator('.wh-doc-section').allInnerTexts();
  assert.equal(sectionTexts.length, 2);
  assert.ok(sectionTexts[0].includes('年度计划') && sectionTexts[0].includes('第一段：纯本地解析'));
  assert.ok(sectionTexts[1].includes('季度目标') && sectionTexts[1].includes('目标一'));
  for (const chip of ['附到本轮提问', '填入阅读清单草稿', '填入跟进委托草稿']) {
    assert.equal(await dialog.getByRole('button', { name: chip, exact: true }).isVisible(), true, chip);
  }
  const docCalls = await page.evaluate(() => window.consoleCalls.filter(call => call.path === '/api/doc/extract'));
  assert.equal(docCalls.length, 1);
  assert.equal(docCalls[0].method, 'POST');
  assert.equal(docCalls[0].body.name, '年度计划.md');
  assert.equal(Buffer.from(docCalls[0].body.dataBase64, 'base64').toString('utf8'), DOC_TEXT);
  assert.equal(await page.evaluate(() => window.desktopCalls.some(call => call.op === 'send')), false, '抽取本身不得发送');

  // 芯片 1：附到本轮提问
  await dialog.getByRole('button', { name: '附到本轮提问', exact: true }).click();
  await waitClosed();
  const draft1 = await field.inputValue();
  assert.ok(draft1.startsWith('请依据以下本机文档摘录回答问题：'), draft1.slice(0, 40));
  assert.ok(draft1.includes('【年度计划】') && draft1.includes('第一段：纯本地解析'), draft1);
  assert.match(await page.locator('.wh-desk-notice').innerText(), /已把文档摘录填入提问框/);
  assert.deepEqual(await sends(), [], '芯片不得自动发送');

  // 芯片 2：填入阅读清单草稿
  await field.fill('');
  await pick();
  await page.locator('.wh-doc-dialog').getByRole('button', { name: '填入阅读清单草稿', exact: true }).click();
  await waitClosed();
  const draft2 = await field.inputValue();
  assert.ok(draft2.includes('阅读清单草稿') && draft2.includes('【季度目标】') && draft2.includes('目标一'), draft2);
  assert.equal(await page.evaluate(() => window.desktopCalls.some(call => call.op === 'send')), false);

  // 芯片 3：填入跟进委托草稿
  await field.fill('');
  await pick();
  await page.locator('.wh-doc-dialog').getByRole('button', { name: '填入跟进委托草稿', exact: true }).click();
  await waitClosed();
  const draft3 = await field.inputValue();
  assert.ok(draft3.includes('跟进委托草稿') && draft3.includes('【年度计划】'), draft3);
  assert.deepEqual(await sends(), []);

  // 拦截态：敏感文档由桥接拦截，弹窗只给原因，不出现快捷芯片。
  await field.fill('');
  await page.evaluate(() => {
    window.docOverride = { status: 400, json: { ok: false, code: 'doc-sensitive-blocked', message: '检测到疑似密钥或私钥内容，已拦截，未提取或上传' } };
  });
  await docInput.setInputFiles({ name: '泄露.txt', mimeType: 'text/plain', buffer: Buffer.from('sk-1234567890abcdef') });
  await page.locator('.wh-doc-dialog').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('.wh-doc-meta')?.textContent.includes('解析已拦截'));
  assert.match(await page.locator('.wh-doc-note').innerText(), /doc-sensitive-blocked/);
  assert.match(await page.locator('.wh-doc-note').innerText(), /检测到疑似密钥或私钥内容/);
  assert.equal(await page.locator('.wh-doc-actions').count(), 0);
  await page.locator('.wh-doc-dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await waitClosed();
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('workspace image opt-in: paste stays local until 去 EXIF 入模分析 and 确认附带图片发送, then sends imageAttachment', async t => {
  const ui = await openDesktop(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const field = page.locator('.wh-desktop-form textarea');
  await field.fill('这张图里是什么？');
  await pastePng(field);
  const dialog = page.locator('.wh-file-dialog');
  await dialog.locator('img').waitFor({ state: 'visible' });
  // 既有默认行为：粘贴图片只在本机预览，不上传、不发送。
  assert.match(await dialog.innerText(), /当前对话不上传图片/);
  assert.equal(await page.evaluate(() => window.consoleCalls.some(call => call.path === '/api/media/sanitize-image')), false);
  assert.equal(await page.evaluate(() => window.desktopCalls.some(call => call.op === 'send')), false);
  assert.equal(await page.locator('button[aria-label="解析文档"]').isVisible(), true);

  // 显式 opt-in：去 EXIF 入模分析
  const optIn = dialog.locator('button[aria-label="去 EXIF 入模分析"]');
  assert.equal(await optIn.isVisible(), true);
  await optIn.click();
  await page.waitForFunction(() => document.querySelector('.wh-exif-confirm') && !document.querySelector('.wh-exif-confirm').hidden);
  assert.match(await dialog.locator('.wh-exif-confirm').innerText(), /已剥离 EXIF，仅本轮发送/);
  assert.equal(await dialog.getByRole('button', { name: '确认附带图片发送', exact: true }).isVisible(), true);
  const exifCalls = await page.evaluate(() => window.consoleCalls.filter(call => call.path === '/api/media/sanitize-image'));
  assert.equal(exifCalls.length, 1);
  assert.equal(exifCalls[0].method, 'POST');
  assert.equal(exifCalls[0].body.mime, 'image/png');
  assert.match(exifCalls[0].body.dataBase64, /^iVBORw0KGgo/);
  assert.equal(await page.evaluate(() => window.desktopCalls.some(call => call.op === 'send')), false, '仅清洗不得发送');

  // 显式二次确认后才携带 imageAttachment 调用 desktop send。
  await dialog.getByRole('button', { name: '确认附带图片发送', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.wh-file-dialog'));
  await page.waitForFunction(() => window.desktopCalls.some(call => call.op === 'send'));
  const sends = await page.evaluate(() => window.desktopCalls.filter(call => call.op === 'send'));
  assert.equal(sends.length, 1);
  const sent = sends[0];
  assert.equal(sent.text, '这张图里是什么？');
  assert.deepEqual(Object.keys(sent).sort(), ['epoch', 'imageAttachment', 'op', 'text', 'turn', 'view']);
  assert.equal(Object.hasOwn(sent, 'attachment'), false);
  assert.equal(Object.hasOwn(sent, 'network'), false);
  assert.equal(Object.hasOwn(sent, 'model'), false);
  assert.deepEqual(sent.imageAttachment, {
    kind: 'sanitized-image', mime: 'image/png', dataBase64: SANITIZED.dataBase64,
    width: 32, height: 32, exifStripped: true,
  });
  assert.match(sent.turn, /^[0-9a-f]{32}$/);

  await page.waitForFunction(() => document.querySelector('.wh-desk-log')?.textContent.includes('已收到本轮提问'));
  assert.match(await page.locator('.wh-desk-log').innerText(), /已收到本轮提问/);
  assert.match(await page.locator('.wh-file-sent').innerText(), /附带图片 · 已去 EXIF · 仅本轮/);
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('workspace image opt-in: host vision-unsupported notice is shown in the dialog log without auto retry', async t => {
  const ui = await openDesktop(t);
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const field = page.locator('.wh-desktop-form textarea');
  await field.fill('帮我看看这张图');
  await page.evaluate(message => {
    window.sendReply = { ok: true, value: {
      state: 'ready',
      messages: [
        { role: 'user', text: '帮我看看这张图', attachment: 'image' },
        { role: 'assistant', text: message },
      ],
      turn: '', epoch: '7'.repeat(32),
    } };
  }, VISION_MESSAGE);
  await pastePng(field);
  const dialog = page.locator('.wh-file-dialog');
  await dialog.locator('img').waitFor({ state: 'visible' });
  await dialog.locator('button[aria-label="去 EXIF 入模分析"]').click();
  await page.waitForFunction(() => document.querySelector('.wh-exif-confirm') && !document.querySelector('.wh-exif-confirm').hidden);
  await dialog.getByRole('button', { name: '确认附带图片发送', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-desk-log')?.textContent.includes('当前所选模型不支持识图'));
  const logText = await page.locator('.wh-desk-log').innerText();
  assert.ok(logText.includes(VISION_MESSAGE), logText);
  const sends = await page.evaluate(() => window.desktopCalls.filter(call => call.op === 'send'));
  assert.equal(sends.length, 1, '不得自动重试或再次发送');
  assert.equal(sends[0].imageAttachment?.kind, 'sanitized-image');
  assert.equal(sends[0].imageAttachment?.exifStripped, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});
