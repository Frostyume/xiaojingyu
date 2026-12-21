// V2.5 零独立显卡轻量语音内核：Windows 系统语音（SAPI）与可插拔本地 ONNX CLI 双轨。
// 仅使用 Node 内置模块；绝不拼接 shell 字符串（参数数组 + 环境变量传参），绝不向 QQ 投递语音。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const TTS_LITE_DEFAULTS = Object.freeze({
  engine: 'auto',          // 'off' | 'auto' | 'lite-sapi' | 'lite-onnx'
  maxChars: 200,
  timeoutMs: 8000,
  maxAudioBytes: 2.5 * 1024 * 1024, // 2.5 MiB WAV 上限（16kHz 单声道 16-bit 可容纳 ~80 秒）
  rate: 0,                 // -5..5（SAPI 语速偏移，可按心情微调）
});

export const TTS_LITE_CODES = Object.freeze({
  disabled: 'tts-lite-disabled',
  empty: 'tts-lite-empty',
  tooLong: 'tts-lite-too-long',
  unavailable: 'tts-lite-unavailable',
  timeout: 'tts-lite-timeout',
  tooLarge: 'tts-lite-too-large',
  failed: 'tts-lite-failed',
});

const ENGINES = Object.freeze(['off', 'auto', 'lite-sapi', 'lite-onnx']);
const HARD_INPUT_FACTOR = 50;
const FENCE_RE = /```[\s\S]*?```/g;
const MD_LINK_RE = /\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'）】，。；、！？]+/gi;
const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;
const SPEECH_SECRET_RE = /(?:(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{6,}|\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{8,}|\bbearer\s+[A-Za-z0-9._~+/=-]{6,}|-----BEGIN\s|consoleToken\s*[:=])/i;

// 文本只经环境变量 WHALE_TTS_TEXT 传入；脚本本身是固定常量，绝不把用户文本插值进命令。
const SAPI_SCRIPT = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Speech; " +
  "$text = [Environment]::GetEnvironmentVariable('WHALE_TTS_TEXT'); " +
  "$out = [Environment]::GetEnvironmentVariable('WHALE_TTS_OUT'); " +
  "$rate = 0; $raw = [Environment]::GetEnvironmentVariable('WHALE_TTS_RATE'); " +
  "if ($raw) { $rate = [int]$raw }; " +
  "if ($rate -lt -5) { $rate = -5 }; if ($rate -gt 5) { $rate = 5 }; " +
  "if (-not $text -or -not $out) { exit 2 }; " +
  "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
  "$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); " +
  "try { $s.Rate = $rate; $s.SetOutputToWaveFile($out, $fmt); $s.Speak($text) } finally { $s.Dispose() }";

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

export function sanitizeSpeechText(text, maxChars = TTS_LITE_DEFAULTS.maxChars) {
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? Math.min(maxChars, 2000) : TTS_LITE_DEFAULTS.maxChars;
  let work = typeof text === 'string' ? text.slice(0, 50000) : '';
  work = work.replace(FENCE_RE, ' ').replace(MD_LINK_RE, '$1').replace(INLINE_CODE_RE, ' ').replace(URL_RE, ' ');
  work = work.replace(UNSAFE_CHARS, ' ').replace(/\r\n?/g, ' ');
  work = work.replace(/^\s{0,3}#{1,6}\s+/gm, ' ').replace(/\*\*|__|~~/g, '');
  work = work.replace(/\s+/gu, ' ').trim();
  if (!work) return { text: '', truncated: false, originalChars: 0, blocked: false };
  if (SPEECH_SECRET_RE.test(work)) {
    return { text: '', truncated: false, originalChars: Array.from(work).length, blocked: true };
  }
  const chars = Array.from(work);
  const originalChars = chars.length;
  if (chars.length > limit) {
    return { text: chars.slice(0, limit).join('').trim(), truncated: true, originalChars, blocked: false };
  }
  return { text: work, truncated: false, originalChars, blocked: false };
}

export function moodToRate(moodLabel) {
  const label = String(moodLabel ?? '').trim();
  let rate = 0;
  if (/(?:开心|高兴|兴奋|愉快|happy|excited)/i.test(label)) rate = 1;
  else if (/(?:疲惫|低落|困|难过|累|tired|sad|sleepy)/i.test(label)) rate = -1;
  return Math.max(-5, Math.min(5, rate));
}

function defaultRunProcess({ command, args, env = {}, stdin = '', timeoutMs }) {
  return new Promise(resolve => {
    let child;
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(command, Array.isArray(args) ? args : [], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, ...env },
      });
    } catch {
      resolve({ code: -1, error: 'spawn' });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* 进程已退出 */ }
      finish({ code: -1, timedOut: true });
    }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TTS_LITE_DEFAULTS.timeoutMs);
    timer.unref?.();
    child.on('error', () => finish({ code: -1, error: 'spawn' }));
    child.on('close', code => finish({ code: timedOut ? -1 : (Number.isInteger(code) ? code : -1), timedOut }));
    try {
      if (typeof stdin === 'string' && stdin) child.stdin.end(stdin, 'utf8');
      else child.stdin.end();
    } catch { /* 子进程可能已退出 */ }
  });
}

function raceTimeout(runner, request, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value && typeof value === 'object' ? value : { code: -1 });
    };
    const timer = setTimeout(() => done({ timedOut: true, code: -1 }), timeoutMs + 25);
    timer.unref?.();
    try {
      Promise.resolve(runner(request)).then(done, () => done({ code: -1 }));
    } catch {
      done({ code: -1 });
    }
  });
}

export function createLiteTts(config = {}, deps = {}) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const dep = deps && typeof deps === 'object' ? deps : {};
  const platform = typeof dep.platform === 'string' && dep.platform ? dep.platform : process.platform;
  const onnxBin = typeof dep.onnxBin === 'string' ? dep.onnxBin.trim() : '';
  const tmpDir = typeof dep.tmpDir === 'string' && dep.tmpDir ? dep.tmpDir : os.tmpdir();
  const runner = typeof dep.runProcess === 'function' ? dep.runProcess : defaultRunProcess;
  const settings = Object.freeze({
    engine: ENGINES.includes(source.engine) ? source.engine : TTS_LITE_DEFAULTS.engine,
    maxChars: clampInt(source.maxChars, TTS_LITE_DEFAULTS.maxChars, 1, 2000),
    timeoutMs: clampInt(source.timeoutMs, TTS_LITE_DEFAULTS.timeoutMs, 100, 60000),
    maxAudioBytes: clampInt(source.maxAudioBytes, TTS_LITE_DEFAULTS.maxAudioBytes, 44, 8 * 1024 * 1024),
    rate: clampInt(source.rate, TTS_LITE_DEFAULTS.rate, -5, 5),
  });

  function onnxAvailable() {
    try {
      if (!onnxBin || !path.isAbsolute(onnxBin) || /^(?:\\\\|\/\/)/.test(onnxBin)) return false;
      const stat = fs.lstatSync(onnxBin);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      if (platform === 'win32' && !/\.exe$/i.test(onnxBin)) return false;
      if (platform !== 'win32') fs.accessSync(onnxBin, fs.constants.X_OK);
      return true;
    } catch { return false; }
  }

  function selectBackend() {
    if (settings.engine === 'off') return '';
    const onnx = onnxAvailable();
    const sapi = platform === 'win32';
    if (settings.engine === 'lite-onnx') return onnx ? 'lite-onnx' : '';
    if (settings.engine === 'lite-sapi') return sapi ? 'lite-sapi' : '';
    if (onnx) return 'lite-onnx';
    return sapi ? 'lite-sapi' : '';
  }

  function status() {
    const backend = selectBackend();
    const onnx = onnxAvailable();
    const sapi = platform === 'win32';
    const enabled = settings.engine !== 'off' && backend !== '';
    const note = settings.engine === 'off' ? '轻量语音已关闭（保持纯文字展示）'
      : backend === 'lite-sapi' ? 'Windows 系统语音可用（纯 CPU 离线，仅本机试听）'
      : backend === 'lite-onnx' ? '本地 ONNX 轻量语音可用（纯 CPU 离线，仅本机试听）'
      : '本机暂无可用轻量语音引擎，已优雅降级为纯文字';
    return {
      ok: true,
      enabled,
      engine: settings.engine,
      activeBackend: backend || null,
      zeroGpu: true,
      supportsOffline: Boolean(sapi || onnx),
      note,
    };
  }

  async function synthesize({ text, mood = '', rate } = {}) {
    const fail = (code, message) => ({ ok: false, code, fallback: 'text-only', message });
    if (settings.engine === 'off') return fail(TTS_LITE_CODES.disabled, '轻量语音未启用，继续纯文字展示');
    if (typeof text === 'string' && text.length > settings.maxChars * HARD_INPUT_FACTOR) {
      return fail(TTS_LITE_CODES.tooLong, '文本过长，未朗读，请缩短后再试');
    }
    const cleaned = sanitizeSpeechText(text, settings.maxChars);
    if (!cleaned.text) {
      return fail(TTS_LITE_CODES.empty, cleaned.blocked
        ? '检测到疑似凭据或令牌内容，未朗读，继续纯文字展示' : '没有可朗读的文本内容');
    }
    const backend = selectBackend();
    if (!backend) return fail(TTS_LITE_CODES.unavailable, '本机暂无可用轻量语音引擎，已优雅降级为纯文字');
    const explicit = rate !== undefined && rate !== null && rate !== '' && Number.isFinite(Number(rate));
    const effectiveRate = Math.max(-5, Math.min(5, explicit ? Math.trunc(Number(rate)) : settings.rate + moodToRate(mood)));
    const outPath = path.join(tmpDir, 'whale-tts-' + randomBytes(8).toString('hex') + '.wav');
    try {
      const request = backend === 'lite-onnx'
        ? { command: onnxBin, args: ['--output', outPath], env: {}, stdin: cleaned.text, timeoutMs: settings.timeoutMs }
        : {
            command: 'powershell.exe',
            args: ['-NoProfile', '-NonInteractive', '-Command', SAPI_SCRIPT],
            env: { WHALE_TTS_TEXT: cleaned.text, WHALE_TTS_OUT: outPath, WHALE_TTS_RATE: String(effectiveRate) },
            stdin: '',
            timeoutMs: settings.timeoutMs,
          };
      const outcome = await raceTimeout(runner, request, settings.timeoutMs);
      if (outcome?.timedOut) return fail(TTS_LITE_CODES.timeout, '轻量语音合成超时，已优雅降级为纯文字');
      if (!outcome || outcome.code !== 0) return fail(TTS_LITE_CODES.failed, '轻量语音合成失败，已优雅降级为纯文字');
      let stat;
      try { stat = fs.lstatSync(outPath); } catch {
        return fail(TTS_LITE_CODES.failed, '轻量语音未生成音频文件，已优雅降级为纯文字');
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return fail(TTS_LITE_CODES.failed, '轻量语音输出无效，已优雅降级为纯文字');
      }
      if (stat.size > settings.maxAudioBytes) {
        return fail(TTS_LITE_CODES.tooLarge, '轻量语音音频超过大小上限，已优雅降级为纯文字');
      }
      if (stat.size < 44) return fail(TTS_LITE_CODES.failed, '轻量语音输出不是有效的 WAV 音频，已优雅降级为纯文字');
      let buffer;
      try { buffer = fs.readFileSync(outPath); } catch {
        return fail(TTS_LITE_CODES.failed, '轻量语音输出不可读，已优雅降级为纯文字');
      }
      if (buffer.length > settings.maxAudioBytes) {
        return fail(TTS_LITE_CODES.tooLarge, '轻量语音音频超过大小上限，已优雅降级为纯文字');
      }
      if (buffer.length < 44 || buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WAVE') {
        return fail(TTS_LITE_CODES.failed, '轻量语音输出不是有效的 WAV 音频，已优雅降级为纯文字');
      }
      const byteRate = buffer.toString('latin1', 12, 16) === 'fmt ' && buffer.length >= 32 ? buffer.readUInt32LE(28) : 0;
      const durationHintMs = byteRate > 0
        ? Math.max(0, Math.min(600000, Math.round((Math.max(0, buffer.length - 44) / byteRate) * 1000))) : 0;
      return {
        ok: true,
        code: 'ok',
        backend,
        mime: 'audio/wav',
        bytes: buffer.length,
        durationHintMs,
        truncated: cleaned.truncated === true,
        dataUrl: 'data:audio/wav;base64,' + buffer.toString('base64'),
      };
    } finally {
      try { fs.rmSync(outPath, { force: true }); } catch { /* 清理失败不覆盖主结果 */ }
    }
  }

  return { status, synthesize };
}
