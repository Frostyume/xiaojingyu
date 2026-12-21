import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { bridgeHarness } from './bridge-harness.mjs';
import * as ttsLite from '../runtime/kernel/tts-lite.js';
import {
  TTS_LITE_DEFAULTS,
  TTS_LITE_CODES,
  sanitizeSpeechText,
  moodToRate,
  createLiteTts,
} from '../runtime/kernel/tts-lite.js';

function tempDir(t, prefix = 'tts-lite-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function wavBuffer({ pcmBytes = 800, byteRate = 16000 } = {}) {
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

// 桩 runner：把合成结果写进 env.WHALE_TTS_OUT（或复制给定 buffer），记录收到的请求。
function stubRunner(t, { buffer = wavBuffer(), code = 0, write = true, hang = false, onRequest } = {}) {
  const calls = [];
  const run = request => {
    calls.push(request);
    if (onRequest) onRequest(request);
    if (hang) {
      if (write && request.env?.WHALE_TTS_OUT) fs.writeFileSync(request.env.WHALE_TTS_OUT, buffer);
      return new Promise(() => {});
    }
    if (write) {
      const target = request.env?.WHALE_TTS_OUT || (Array.isArray(request.args) ? request.args[request.args.indexOf('--output') + 1] : '');
      if (target) fs.writeFileSync(target, buffer);
    }
    return Promise.resolve({ code });
  };
  run.calls = calls;
  return run;
}

test('tts-lite constants expose the frozen contract values', () => {
  assert.equal(Object.isFrozen(TTS_LITE_DEFAULTS), true);
  assert.deepEqual({ ...TTS_LITE_DEFAULTS }, {
    engine: 'auto', maxChars: 200, timeoutMs: 8000, maxAudioBytes: 2.5 * 1024 * 1024, rate: 0,
  });
  assert.equal(Object.isFrozen(TTS_LITE_CODES), true);
  assert.deepEqual({ ...TTS_LITE_CODES }, {
    disabled: 'tts-lite-disabled', empty: 'tts-lite-empty', tooLong: 'tts-lite-too-long',
    unavailable: 'tts-lite-unavailable', timeout: 'tts-lite-timeout', tooLarge: 'tts-lite-too-large', failed: 'tts-lite-failed',
  });
});

test('sanitizeSpeechText strips markdown fences, URLs, inline code, control/bidi chars and merges whitespace', () => {
  const input = '看这里 **重点**：\n```js\nconst secretCode = 1;\n```\n详情见 [文档](https://example.com/a?b=1) 或 https://foo.bar/x 以及 www.test.org，运行 `npm install` 即可\u202e正常\u0000阅读。';
  const result = sanitizeSpeechText(input);
  assert.equal(result.truncated, false);
  assert.equal(result.blocked, false);
  assert.equal(result.text, '看这里 重点： 详情见 文档 或 以及 ，运行 即可 正常 阅读。');
  for (const needle of ['const secretCode', 'example.com', 'foo.bar', 'test.org', 'npm install', '```', 'http', '\u202e', '\u0000', '**']) {
    assert.equal(result.text.includes(needle), false, needle);
  }
  assert.ok(result.text.includes('重点'));
  assert.ok(result.text.includes('文档'));
  assert.ok(result.text.includes('正常'));
  assert.ok(!/\s{2,}/.test(result.text), '空白应合并');
});

test('sanitizeSpeechText rejects credential-like text, returns empty for blank input and truncates by code points', () => {
  for (const dirty of [
    '请把 sk-1234567890abcdef 发给朋友',
    'Authorization: Bearer abcdef1234567890',
    '-----BEGIN ' + 'RSA PRIVATE KEY-----MIIEow',
    '令牌 ghp_abcdefghijklmnopqrstuvwxyz 已过期',
    'consoleToken=abcdef1234567890',
  ]) {
    const result = sanitizeSpeechText(dirty);
    assert.equal(result.text, '', dirty);
    assert.equal(result.blocked, true, dirty);
    assert.equal(JSON.stringify(result).includes('sk-1234567890abcdef'), false);
  }
  for (const blank of ['', '   ', null, undefined, '```\ncode only\n```', 'https://example.com/only-url']) {
    const result = sanitizeSpeechText(blank);
    assert.equal(result.text, '');
    assert.equal(result.blocked, false);
    assert.equal(result.truncated, false);
  }
  // 正常词里的 sk- 片段不应误伤（task-... 前面是字母）。
  assert.equal(sanitizeSpeechText('task-12345678 已完成').text, 'task-12345678 已完成');

  const long = '字'.repeat(260);
  const cut = sanitizeSpeechText(long);
  assert.equal(cut.truncated, true);
  assert.equal(cut.originalChars, 260);
  assert.equal(Array.from(cut.text).length, TTS_LITE_DEFAULTS.maxChars);
  const emoji = '😀'.repeat(210);
  const emojiCut = sanitizeSpeechText(emoji);
  assert.equal(emojiCut.truncated, true);
  assert.equal(emojiCut.text, '😀'.repeat(200), '按码点截断不应产生半个代理对');
  assert.equal(sanitizeSpeechText('一二三四五六', 3).text, '一二三');
  assert.equal(sanitizeSpeechText('一二三', 10).truncated, false);
});

test('moodToRate maps mood labels to bounded rate offsets', () => {
  for (const [label, expected] of [
    ['开心', 1], ['兴奋', 1], ['今天很开心', 1], ['happy', 1], ['excited', 1],
    ['疲惫', -1], ['低落', -1], ['困', -1], ['困倦', -1], ['tired', -1], ['sad', -1],
    ['平静', 0], ['闹别扭', 0], ['', 0], [null, 0], [undefined, 0], ['neutral', 0],
  ]) {
    const rate = moodToRate(label);
    assert.equal(rate, expected, String(label));
    assert.ok(rate >= -5 && rate <= 5);
  }
});

test('createLiteTts: off engine is disabled; status reflects engine/backend capabilities', () => {
  const off = createLiteTts({ engine: 'off' }, { platform: 'win32', runProcess: () => Promise.resolve({ code: 0 }) });
  const status = off.status();
  assert.deepEqual(status, {
    ok: true, enabled: false, engine: 'off', activeBackend: null, zeroGpu: true, supportsOffline: true,
    note: '轻量语音已关闭（保持纯文字展示）',
  });
  // 无效 engine 回退 auto；未知引擎值不抛错。
  const auto = createLiteTts({ engine: 'bogus' }, { platform: 'win32', runProcess: () => Promise.resolve({ code: 0 }) });
  assert.deepEqual(auto.status(), {
    ok: true, enabled: true, engine: 'auto', activeBackend: 'lite-sapi', zeroGpu: true, supportsOffline: true,
    note: 'Windows 系统语音可用（纯 CPU 离线，仅本机试听）',
  });
  const linux = createLiteTts({ engine: 'auto' }, { platform: 'linux', runProcess: () => Promise.resolve({ code: 0 }) });
  assert.deepEqual(linux.status(), {
    ok: true, enabled: false, engine: 'auto', activeBackend: null, zeroGpu: true, supportsOffline: false,
    note: '本机暂无可用轻量语音引擎，已优雅降级为纯文字',
  });
  const sapiOnLinux = createLiteTts({ engine: 'lite-sapi' }, { platform: 'linux', runProcess: () => Promise.resolve({ code: 0 }) });
  assert.equal(sapiOnLinux.status().enabled, false);
  assert.equal(sapiOnLinux.status().activeBackend, null);
});

test('createLiteTts: off engine returns tts-lite-disabled with text-only fallback', async t => {
  const dir = tempDir(t);
  const runner = stubRunner(t);
  const lite = createLiteTts({ engine: 'off' }, { platform: 'win32', runProcess: runner, tmpDir: dir });
  const result = await lite.synthesize({ text: '你好' });
  assert.deepEqual(result, {
    ok: false, code: 'tts-lite-disabled', fallback: 'text-only', message: '轻量语音未启用，继续纯文字展示',
  });
  assert.equal(runner.calls.length, 0);
});

test('createLiteTts lite-sapi: passes text via env vars only, returns WAV dataUrl and always cleans the temp file', async t => {
  const dir = tempDir(t);
  const wav = wavBuffer({ pcmBytes: 800, byteRate: 16000 });
  const runner = stubRunner(t, { buffer: wav });
  const lite = createLiteTts({ engine: 'lite-sapi', maxChars: 200, timeoutMs: 2000 }, {
    platform: 'win32', runProcess: runner, tmpDir: dir,
  });

  const result = await lite.synthesize({ text: '**你好**，今天天气不错。详见 https://example.com/x', mood: '开心' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'ok');
  assert.equal(result.backend, 'lite-sapi');
  assert.equal(result.mime, 'audio/wav');
  assert.equal(result.bytes, wav.length);
  assert.equal(result.durationHintMs, 50);
  assert.equal(result.truncated, false);
  assert.match(result.dataUrl, /^data:audio\/wav;base64,/);
  assert.deepEqual(Buffer.from(result.dataUrl.slice('data:audio/wav;base64,'.length), 'base64'), wav);
  // finally 必须彻底清理临时 WAV 文件。
  assert.deepEqual(fs.readdirSync(dir), [], '临时 WAV 文件必须在 finally 中删除');

  assert.equal(runner.calls.length, 1);
  const request = runner.calls[0];
  assert.equal(request.command, 'powershell.exe');
  assert.deepEqual(request.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(request.args.length, 4);
  assert.match(request.args[3], /System\.Speech\.Synthesis\.SpeechSynthesizer/);
  assert.match(request.args[3], /WHALE_TTS_TEXT/);
  assert.match(request.args[3], /WHALE_TTS_OUT/);
  // 用户文本绝不进入命令行参数，只经环境变量传递；且传入的是清洗后的文本。
  assert.equal(request.args.join(' ').includes('你好'), false, '用户文本不得拼进命令参数');
  assert.equal(request.args.join(' ').includes('example.com'), false);
  assert.equal(request.env.WHALE_TTS_TEXT, '你好，今天天气不错。详见');
  assert.match(path.basename(request.env.WHALE_TTS_OUT), /^whale-tts-[0-9a-f]{16}\.wav$/);
  assert.equal(path.dirname(request.env.WHALE_TTS_OUT), dir);
  assert.equal(request.env.WHALE_TTS_RATE, '1', '开心 → 语速 +1');
  assert.equal(typeof request.stdin, 'string');

  // 另一个文本：命令行脚本保持不变（常量脚本，不随文本变化）。
  const second = await lite.synthesize({ text: '第二句话', mood: '疲惫' });
  assert.equal(second.ok, true);
  assert.equal(runner.calls[1].args[3], request.args[3], 'PowerShell 脚本必须是固定常量');
  assert.equal(runner.calls[1].env.WHALE_TTS_TEXT, '第二句话');
  assert.equal(runner.calls[1].env.WHALE_TTS_RATE, '-1', '疲惫 → 语速 -1');
  assert.deepEqual(fs.readdirSync(dir), []);

  // 显式 rate 优先，并被钳位在 -5..5。
  await lite.synthesize({ text: '第三句', rate: 99 });
  assert.equal(runner.calls[2].env.WHALE_TTS_RATE, '5');
  await lite.synthesize({ text: '第四句', rate: -99 });
  assert.equal(runner.calls[3].env.WHALE_TTS_RATE, '-5');
  // 长文本被截断到 maxChars 再送入环境变量。
  const truncated = await lite.synthesize({ text: '字'.repeat(260) });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.truncated, true);
  assert.equal(Array.from(runner.calls[4].env.WHALE_TTS_TEXT).length, 200);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('createLiteTts: empty/token/too-long inputs are rejected before any process is spawned', async t => {
  const dir = tempDir(t);
  const runner = stubRunner(t);
  const lite = createLiteTts({ engine: 'lite-sapi', maxChars: 200 }, { platform: 'win32', runProcess: runner, tmpDir: dir });
  const empty = await lite.synthesize({ text: '   \n  ' });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'tts-lite-empty');
  assert.equal(empty.fallback, 'text-only');
  assert.equal((await lite.synthesize({})).code, 'tts-lite-empty');
  const blocked = await lite.synthesize({ text: '请朗读 sk-1234567890abcdef' });
  assert.equal(blocked.code, 'tts-lite-empty');
  assert.equal(blocked.fallback, 'text-only');
  assert.match(blocked.message, /疑似凭据/);
  assert.equal(JSON.stringify(blocked).includes('sk-1234567890'), false);
  const tooLong = await lite.synthesize({ text: 'a'.repeat(200 * 50 + 1) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'tts-lite-too-long');
  assert.equal(tooLong.fallback, 'text-only');
  assert.equal(runner.calls.length, 0, '被拒绝的文本不应拉起任何进程');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('createLiteTts: timeout, oversize output, non-WAV headers, short files and runner errors all degrade with text-only and cleanup', async t => {
  // 超时：桩 runner 先写出半成品再挂起，等超时后 finally 必须清理。
  const dirTimeout = tempDir(t);
  const hanging = stubRunner(t, { hang: true });
  const timeoutLite = createLiteTts({ engine: 'lite-sapi', timeoutMs: 100 }, {
    platform: 'win32', runProcess: hanging, tmpDir: dirTimeout,
  });
  const timedOut = await timeoutLite.synthesize({ text: '会超时的一句话' });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'tts-lite-timeout');
  assert.equal(timedOut.fallback, 'text-only');
  assert.match(timedOut.message, /超时/);
  assert.equal(hanging.calls.length, 1);
  assert.deepEqual(fs.readdirSync(dirTimeout), [], '超时后必须清理临时 WAV');

  // runner 主动报告 timedOut。
  const flagged = createLiteTts({ engine: 'lite-sapi' }, {
    platform: 'win32', runProcess: () => Promise.resolve({ code: -1, timedOut: true }), tmpDir: dirTimeout,
  });
  assert.equal((await flagged.synthesize({ text: '超时标记' })).code, 'tts-lite-timeout');

  // 超 2.5MiB 输出。
  const dirLarge = tempDir(t);
  const big = Buffer.concat([wavBuffer({ pcmBytes: 16 }), Buffer.alloc(Math.floor(2.5 * 1024 * 1024), 0)]);
  const largeLite = createLiteTts({ engine: 'lite-sapi' }, {
    platform: 'win32', runProcess: stubRunner(t, { buffer: big }), tmpDir: dirLarge,
  });
  const tooLarge = await largeLite.synthesize({ text: '超大音频' });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, 'tts-lite-too-large');
  assert.equal(tooLarge.fallback, 'text-only');
  assert.deepEqual(fs.readdirSync(dirLarge), [], '超限输出也必须清理');

  // 非 WAV 头。
  const dirBad = tempDir(t);
  const notWav = Buffer.alloc(128, 0x41);
  const badHeader = createLiteTts({ engine: 'lite-sapi' }, {
    platform: 'win32', runProcess: stubRunner(t, { buffer: notWav }), tmpDir: dirBad,
  });
  const bad = await badHeader.synthesize({ text: '不是音频' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'tts-lite-failed');
  assert.equal(bad.fallback, 'text-only');
  assert.match(bad.message, /不是有效的 WAV/);
  assert.deepEqual(fs.readdirSync(dirBad), []);

  // 过短文件（< 44 字节）。
  const short = createLiteTts({ engine: 'lite-sapi' }, {
    platform: 'win32', runProcess: stubRunner(t, { buffer: Buffer.from('RIFF') }), tmpDir: dirBad,
  });
  assert.equal((await short.synthesize({ text: '太短' })).code, 'tts-lite-failed');
  assert.deepEqual(fs.readdirSync(dirBad), []);

  // runner 非零退出码。
  const failing = createLiteTts({ engine: 'lite-sapi' }, {
    platform: 'win32', runProcess: stubRunner(t, { code: 3, write: false }), tmpDir: dirBad,
  });
  const failed = await failing.synthesize({ text: '失败退出' });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'tts-lite-failed');
  assert.equal(failed.fallback, 'text-only');

  // runner 返回 0 但没写文件。
  const silent = createLiteTts({ engine: 'lite-sapi' }, {
    platform: 'win32', runProcess: stubRunner(t, { write: false }), tmpDir: dirBad,
  });
  const missing = await silent.synthesize({ text: '没有产物' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'tts-lite-failed');
  assert.match(missing.message, /未生成音频/);
  assert.deepEqual(fs.readdirSync(dirBad), []);

  // 无可用后端（linux + 未配置 ONNX）。
  const unavailable = createLiteTts({ engine: 'auto' }, {
    platform: 'linux', runProcess: stubRunner(t), tmpDir: dirBad,
  });
  const none = await unavailable.synthesize({ text: '没有引擎' });
  assert.deepEqual(none, {
    ok: false, code: 'tts-lite-unavailable', fallback: 'text-only', message: '本机暂无可用轻量语音引擎，已优雅降级为纯文字',
  });
});

test('createLiteTts lite-onnx: only uses a real absolute executable, feeds text via stdin and cleans temp files', async t => {
  const dir = tempDir(t);
  const wav = wavBuffer({ pcmBytes: 400, byteRate: 16000 });
  // 不存在的路径 / 相对路径 / 非 .exe 都不可用。
  for (const onnxBin of ['', 'relative/onnx.exe', path.join(dir, 'missing.exe'), path.join(dir, 'not-exe.txt')]) {
    if (onnxBin === path.join(dir, 'not-exe.txt')) fs.writeFileSync(onnxBin, 'x');
    const lite = createLiteTts({ engine: 'lite-onnx' }, { platform: 'win32', onnxBin, runProcess: stubRunner(t), tmpDir: dir });
    assert.equal(lite.status().enabled, false, onnxBin);
    assert.equal((await lite.synthesize({ text: '测试' })).code, 'tts-lite-unavailable');
  }
  const exe = path.join(dir, 'fake-onnx.exe');
  fs.writeFileSync(exe, 'fixture');
  const runner = stubRunner(t, { buffer: wav });
  const lite = createLiteTts({ engine: 'lite-onnx' }, { platform: 'win32', onnxBin: exe, runProcess: runner, tmpDir: dir });
  const status = lite.status();
  assert.equal(status.enabled, true);
  assert.equal(status.activeBackend, 'lite-onnx');
  assert.equal(status.zeroGpu, true);
  assert.equal(status.supportsOffline, true);
  const result = await lite.synthesize({ text: '你好 ONNX 世界' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.backend, 'lite-onnx');
  assert.equal(result.bytes, wav.length);
  assert.match(result.dataUrl, /^data:audio\/wav;base64,/);
  assert.equal(runner.calls.length, 1);
  const request = runner.calls[0];
  assert.equal(request.command, exe);
  assert.deepEqual(request.args.slice(0, 1), ['--output']);
  assert.match(path.basename(request.args[1]), /^whale-tts-[0-9a-f]{16}\.wav$/);
  assert.equal(request.stdin, '你好 ONNX 世界');
  assert.deepEqual(request.env, {}, 'ONNX 轨文本走 stdin，不依赖环境变量');
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('whale-tts-')), [], '临时 WAV 必须清理');

  // auto 在有可用 ONNX 时优先 ONNX，否则回落到 SAPI。
  const autoOnnx = createLiteTts({ engine: 'auto' }, { platform: 'win32', onnxBin: exe, runProcess: runner, tmpDir: dir });
  assert.equal(autoOnnx.status().activeBackend, 'lite-onnx');
  const autoSapi = createLiteTts({ engine: 'auto' }, { platform: 'win32', onnxBin: '', runProcess: runner, tmpDir: dir });
  assert.equal(autoSapi.status().activeBackend, 'lite-sapi');
});

function request(port, pathname, { method = 'GET', token = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { host: `127.0.0.1:${port}` };
    if (token) headers['x-console-token'] = token;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers.origin = `http://127.0.0.1:${port}`;
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function startHarness(t, globals) {
  const h = await bridgeHarness({ globals });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await h.close();
  });
  server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const token = String(h.cfg.consoleToken);
  return { h, port, call: (pathname, opts = {}) => request(port, pathname, { token, ...opts }) };
}

test('bridge routes /api/voice/lite/status and /api/voice/lite/preview work behind auth and never touch QQ delivery', async t => {
  const tmp = tempDir(t, 'tts-lite-bridge-');
  const wav = wavBuffer({ pcmBytes: 800, byteRate: 16000 });
  const runnerCalls = [];
  const runner = req => {
    runnerCalls.push(req);
    if (req.env?.WHALE_TTS_OUT) fs.writeFileSync(req.env.WHALE_TTS_OUT, wav);
    return Promise.resolve({ code: 0 });
  };
  const { h, port, call } = await startHarness(t, {
    ...ttsLite,
    createLiteTts: (config, deps) => ttsLite.createLiteTts(config, {
      ...deps, platform: 'win32', runProcess: runner, tmpDir: tmp,
    }),
  });

  // 鉴权：无令牌一律 401。
  assert.equal((await request(port, '/api/voice/lite/status')).status, 401);
  assert.equal((await request(port, '/api/voice/lite/preview', { method: 'POST', body: { text: '你好' } })).status, 401);

  const status = await call('/api/voice/lite/status');
  assert.equal(status.status, 200, status.text);
  assert.deepEqual(status.json, {
    ok: true, enabled: true, engine: 'auto', activeBackend: 'lite-sapi', zeroGpu: true, supportsOffline: true,
    note: 'Windows 系统语音可用（纯 CPU 离线，仅本机试听）',
  });
  assert.equal(status.text.includes(String(h.cfg.consoleToken)), false, '响应不得包含控制台令牌');

  const preview = await call('/api/voice/lite/preview', { method: 'POST', body: { text: '你好，欢迎回来。', mood: '开心' } });
  assert.equal(preview.status, 200, preview.text.slice(0, 300));
  assert.equal(preview.json.ok, true);
  assert.equal(preview.json.code, 'ok');
  assert.equal(preview.json.backend, 'lite-sapi');
  assert.equal(preview.json.mime, 'audio/wav');
  assert.equal(preview.json.bytes, wav.length);
  assert.match(preview.json.dataUrl, /^data:audio\/wav;base64,/);
  assert.equal(runnerCalls.length, 1);
  assert.equal(runnerCalls[0].env.WHALE_TTS_TEXT, '你好，欢迎回来。');
  assert.equal(runnerCalls[0].env.WHALE_TTS_RATE, '1');
  assert.equal(runnerCalls[0].args.join(' ').includes('欢迎回来'), false, '文本不得出现在命令行参数');
  assert.deepEqual(fs.readdirSync(tmp), [], '预览后临时 WAV 必须已清理');

  const empty = await call('/api/voice/lite/preview', { method: 'POST', body: { text: '   ' } });
  assert.equal(empty.status, 400, empty.text);
  assert.equal(empty.json.ok, false);
  assert.equal(empty.json.code, 'tts-lite-empty');
  assert.equal(empty.json.fallback, 'text-only');

  const blocked = await call('/api/voice/lite/preview', { method: 'POST', body: { text: '朗读 sk-1234567890abcdef' } });
  assert.equal(blocked.status, 400, blocked.text);
  assert.equal(blocked.json.code, 'tts-lite-empty');
  assert.equal(blocked.text.includes('sk-1234567890'), false);

  const tooLong = await call('/api/voice/lite/preview', { method: 'POST', body: { text: 'a'.repeat(200 * 50 + 1) } });
  assert.equal(tooLong.status, 400, tooLong.text);
  assert.equal(tooLong.json.code, 'tts-lite-too-long');

  // 绝不向 QQ 投递任何内容或触发外部请求。
  assert.deepEqual(h.calls.sent, []);
  assert.deepEqual(h.calls.http, []);
  assert.equal(runnerCalls.length, 1, '被拒绝的文本不拉起合成进程');
});

test('bridge routes: unavailable engine degrades to text-only over HTTP without 500', async t => {
  const { call } = await startHarness(t, {
    ...ttsLite,
    createLiteTts: (config, deps) => ttsLite.createLiteTts(config, {
      ...deps, platform: 'linux', onnxBin: '', runProcess: () => Promise.resolve({ code: 0 }),
    }),
  });
  const status = await call('/api/voice/lite/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.enabled, false);
  assert.equal(status.json.activeBackend, null);
  assert.equal(status.json.zeroGpu, true);
  assert.equal(status.json.supportsOffline, false);
  const preview = await call('/api/voice/lite/preview', { method: 'POST', body: { text: '你好' } });
  assert.equal(preview.status, 503, preview.text);
  assert.equal(preview.json.ok, false);
  assert.equal(preview.json.code, 'tts-lite-unavailable');
  assert.equal(preview.json.fallback, 'text-only');
  assert.match(preview.json.message, /优雅降级为纯文字/);
});
