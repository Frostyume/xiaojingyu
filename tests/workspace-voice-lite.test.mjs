import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const EPOCH = '7'.repeat(32);

function wavBuffer(pcmBytes = 800, byteRate = 16000) {
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write('RIFF', 0, 4, 'latin1');
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8, 4, 'latin1');
  buf.write('fmt ', 12, 4, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(byteRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'latin1');
  buf.writeUInt32LE(pcmBytes, 40);
  return buf;
}

const WAV = wavBuffer(800);
const WAV_B64 = WAV.toString('base64');
const SPEECH = '今天天气不错，适合出门走走。';
const VOICE_OK = {
  ok: true, code: 'ok', backend: 'lite-sapi', mime: 'audio/wav', bytes: WAV.length,
  durationHintMs: 50, truncated: false, dataUrl: 'data:audio/wav;base64,' + WAV_B64,
};
const VOICE_UNAVAILABLE = {
  ok: false, code: 'tts-lite-unavailable', fallback: 'text-only',
  message: '本机暂无可用轻量语音引擎，已优雅降级为纯文字',
};

async function openDesktop(t, { voiceReply = { ok: true, value: { status: 200, json: VOICE_OK } }, delayMs = 0 } = {}) {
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
  const frame = {
    state: 'ready',
    messages: [
      { role: 'user', text: '今天天气如何？' },
      { role: 'assistant', text: SPEECH },
    ],
    turn: '', epoch: EPOCH,
  };
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(({ snapshot, frame, epoch, voiceReply, delayMs }) => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    const clone = value => JSON.parse(JSON.stringify(value));
    window.consoleCalls = [];
    window.desktopCalls = [];
    window.voiceReply = voiceReply;
    window.voiceDelayMs = delayMs;
    const rpc = { call: async (_, method, payload) => {
      if (method === 'snapshot') return { ok: true, value: clone(snapshot) };
      if (method === 'desktop') {
        window.desktopCalls.push(clone(payload));
        return { ok: true, value: clone(frame) };
      }
      if (method === 'console') {
        window.consoleCalls.push(clone(payload));
        if (payload?.path === '/api/voice/lite/preview') {
          if (window.voiceDelayMs > 0) await new Promise(resolve => setTimeout(resolve, window.voiceDelayMs));
          return clone(window.voiceReply);
        }
        return { ok: true, value: { status: 200, json: {} } };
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
  }, { snapshot, frame, epoch: EPOCH, voiceReply, delayMs });
  await page.waitForFunction(text => document.querySelector('.wh-desk-log')?.textContent.includes(text), '适合出门走走');
  return { page, errors, network };
}

test('desktop 朗读: completed assistant replies get a speak button; click requests preview and mounts a single audio player', async t => {
  const ui = await openDesktop(t, { delayMs: 140 });
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;

  // 仅已完成的助手回复有「朗读」按钮，用户消息没有；默认不自动播音。
  assert.equal(await page.locator('.wh-desk-speak').count(), 1);
  assert.equal(await page.locator('.wh-mine .wh-desk-speak').count(), 0);
  const speak = page.locator('.wh-desk-speak').first();
  assert.equal(await speak.getAttribute('aria-label'), '朗读这条回复');
  assert.equal(await speak.innerText(), '朗读');
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 0);
  assert.equal(await page.evaluate(() => window.consoleCalls.length), 0, '打开页面不得自动请求语音');

  // 点击「朗读」→ 合成中… → POST /api/voice/lite/preview → 挂载单个 audio[controls]。
  await speak.click();
  await page.waitForFunction(() => {
    const button = document.querySelector('.wh-desk-speak');
    return button && button.disabled && button.textContent === '合成中…';
  });
  await page.waitForFunction(() => document.querySelector('audio.wh-desk-audio'));
  await page.waitForFunction(() => {
    const button = document.querySelector('.wh-desk-speak');
    return button && !button.disabled && button.textContent === '朗读';
  });
  const calls = await page.evaluate(() => window.consoleCalls);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { method: 'POST', path: '/api/voice/lite/preview', body: { text: SPEECH } });

  const audio = page.locator('audio.wh-desk-audio');
  assert.equal(await audio.count(), 1);
  assert.equal(await audio.evaluate(el => el.controls), true, 'audio 必须带 controls');
  assert.equal(await audio.evaluate(el => el.hasAttribute('autoplay')), false, '不得强行 autoplay');
  assert.equal(await audio.evaluate(el => el.autoplay), false);
  const src = await audio.getAttribute('src');
  assert.equal(src, 'data:audio/wav;base64,' + WAV_B64);
  const box = page.locator('.wh-desk-audio-box');
  assert.equal(await box.locator('audio.wh-desk-audio').count(), 1, '同一消息下只挂载单个 audio');
  assert.equal(await box.getByRole('button', { name: '收起播放', exact: true }).isVisible(), true);
  assert.match(await page.locator('.wh-desk-notice').innerText(), /仅本机，不会发送到 QQ/);

  // 收起播放：移除音频控件，按钮恢复可再次朗读。
  await box.getByRole('button', { name: '收起播放', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.wh-desk-audio-box'));
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 0);

  // 再次点击：重新合成，仍只有一个 audio。
  await page.locator('.wh-desk-speak').first().click();
  await page.waitForFunction(() => document.querySelectorAll('audio.wh-desk-audio').length === 1);
  assert.equal((await page.evaluate(() => window.consoleCalls)).length, 2);
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('desktop 朗读: unavailable engine, RPC failure and non-WAV payloads degrade to a soft note without touching the dialog', async t => {
  const ui = await openDesktop(t, { voiceReply: { ok: true, value: { status: 503, json: VOICE_UNAVAILABLE } } });
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const speak = page.locator('.wh-desk-speak').first();
  const note = page.locator('.wh-desk-speak-note');

  // 引擎不可用：显示柔和降级提示，不挂音频、不弹报错框。
  await speak.click();
  await note.waitFor({ state: 'visible' });
  assert.equal(await note.innerText(), '本机暂无可用轻量语音引擎，已优雅降级为纯文字');
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 0);
  assert.equal(await page.locator('dialog[open]').count(), 0, '不弹报错框');
  assert.ok((await page.locator('.wh-desk-log').innerText()).includes(SPEECH), '对话内容不受影响');
  await page.waitForFunction(() => {
    const button = document.querySelector('.wh-desk-speak');
    return button && !button.disabled && button.textContent === '朗读';
  });

  // RPC 层失败（如控制台不可用）。
  await page.evaluate(() => {
    window.voiceReply = { ok: false, error: { code: 'unavailable', message: 'unavailable', details: {} } };
  });
  await speak.click();
  await page.waitForFunction(() => document.querySelector('.wh-desk-speak-note')?.textContent.includes('轻量语音暂不可用'));
  assert.equal(await note.innerText(), '轻量语音暂不可用，已保持纯文字展示。');
  assert.equal(await note.count(), 1, '同一消息下只保留一条提示');
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 0);

  // 非 WAV dataUrl：即使响应 ok，也不挂载播放器。
  await page.evaluate(() => {
    window.voiceReply = { ok: true, value: { status: 200, json: { ok: true, code: 'ok', dataUrl: 'data:audio/mpeg;base64,AAAA' } } };
  });
  await speak.click();
  await page.waitForFunction(() => document.querySelector('.wh-desk-speak-note')?.textContent.includes('轻量语音暂不可用'));
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 0);
  await page.waitForFunction(() => {
    const button = document.querySelector('.wh-desk-speak');
    return button && !button.disabled && button.textContent === '朗读';
  });

  // 恢复成功：提示被音频播放器替换，不残留旧提示。
  await page.evaluate(ok => { window.voiceReply = { ok: true, value: { status: 200, json: ok } }; }, VOICE_OK);
  await speak.click();
  await page.waitForFunction(() => document.querySelector('audio.wh-desk-audio'));
  assert.equal(await page.locator('.wh-desk-speak-note').count(), 0);
  assert.equal(await page.locator('audio.wh-desk-audio').count(), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});
