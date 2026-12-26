// 零风控轻量手机推送通道（飞书自定义机器人 Webhook + Telegram Bot API）。
// 三重防误发硬锁：
//   1. enabled 默认 false；
//   2. dryRun 默认 true；
//   3. outboundArmed 默认 false（只有三项同时明确打开才可能发起真实 HTTP 请求）。
// 安全红线：严格 HTTPS host 白名单、redirect:'error'、8s 超时、敏感信息外发拦截与每日限额。
import { createHmac } from 'node:crypto';

export const MOBILE_CHANNEL_DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: true,
  outboundArmed: false,
  provider: 'feishu', // 'feishu' | 'telegram'
  webhookUrl: '',
  feishuSecret: '',
  telegramBotToken: '',
  telegramChatId: '',
  dailyLimit: 20,
});

const FEISHU_ALLOWED_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const TELEGRAM_ALLOWED_HOST = 'api.telegram.org';
const FEISHU_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{8,128}$/;
const TELEGRAM_TOKEN_RE = /^\d{6,16}:[A-Za-z0-9_-]{20,80}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d{4,20}$/;

const SENSITIVE_OUTBOUND_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:验证码|校验码|动态码|授权码|登录密码|支付密码)\s*[:：是为]?\s*\d{4,8}/,
  /\b(?:verification\s*code|passcode|otp)\b[\s\S]{0,20}\b\d{4,8}\b/i,
  /\b(?:api[_-]?key|access[_-]?token|cookie)\s*[:=]\s*\S{12,}/i,
];

function maskTail(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '***';
  return `****${s.slice(-4)}`;
}

export function redactTelegramToken(text) {
  return String(text ?? '').replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot***').replace(/\bbot\d+:[A-Za-z0-9_-]+/g, 'bot***');
}

async function readResponseTextLimited(res, maxBytes = 64 * 1024) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('response-too-large');
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response-too-large');
  return text;
}

export function containsSensitiveOutbound(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return SENSITIVE_OUTBOUND_PATTERNS.some((re) => re.test(s));
}

export function normalizeMobileChannelConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const provider = src.provider === 'telegram' ? 'telegram' : 'feishu';
  const rawLimit = Number(src.dailyLimit);
  const dailyLimit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200
    ? rawLimit
    : MOBILE_CHANNEL_DEFAULTS.dailyLimit;
  return {
    enabled: src.enabled === true,
    dryRun: src.dryRun !== false,
    outboundArmed: src.outboundArmed === true,
    provider,
    webhookUrl: typeof src.webhookUrl === 'string' ? src.webhookUrl.trim() : '',
    feishuSecret: typeof src.feishuSecret === 'string' ? src.feishuSecret.trim() : '',
    telegramBotToken: typeof src.telegramBotToken === 'string' ? src.telegramBotToken.trim() : '',
    telegramChatId: typeof src.telegramChatId === 'string' ? src.telegramChatId.trim() : '',
    dailyLimit,
  };
}

export function validateMobileChannelConfig(raw = {}) {
  const cfg = normalizeMobileChannelConfig(raw);
  if (cfg.provider === 'feishu') {
    if (!cfg.webhookUrl) {
      return { ok: false, code: 'webhook-missing', message: '请填写飞书自定义机器人 Webhook 地址' };
    }
    let parsed;
    try { parsed = new URL(cfg.webhookUrl); } catch {
      return { ok: false, code: 'webhook-invalid', message: 'Webhook 地址格式无效' };
    }
    if (parsed.protocol !== 'https:' || !FEISHU_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
      return { ok: false, code: 'webhook-host-blocked', message: '仅允许 open.feishu.cn 或 open.larksuite.com 的 HTTPS Webhook' };
    }
    if (parsed.port && parsed.port !== '443') {
      return { ok: false, code: 'webhook-port-blocked', message: 'Webhook 仅允许默认 443 端口' };
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { ok: false, code: 'webhook-unsafe-parts', message: 'Webhook 地址不得包含凭据、查询参数或片段' };
    }
    if (!FEISHU_PATH_RE.test(parsed.pathname)) {
      return { ok: false, code: 'webhook-path-invalid', message: 'Webhook 路径必须匹配 /open-apis/bot/v2/hook/<key>' };
    }
    return { ok: true, provider: 'feishu', endpointHost: parsed.hostname.toLowerCase(), config: cfg };
  }
  if (!TELEGRAM_TOKEN_RE.test(cfg.telegramBotToken)) {
    return { ok: false, code: 'telegram-token-invalid', message: 'Telegram Bot Token 格式无效' };
  }
  if (!TELEGRAM_CHAT_ID_RE.test(cfg.telegramChatId)) {
    return { ok: false, code: 'telegram-chat-id-invalid', message: 'Telegram Chat ID 格式无效' };
  }
  return { ok: true, provider: 'telegram', endpointHost: TELEGRAM_ALLOWED_HOST, config: cfg };
}

export function maskMobileChannelConfig(raw = {}) {
  const cfg = normalizeMobileChannelConfig(raw);
  let webhookMasked = '';
  if (cfg.webhookUrl) {
    try {
      const u = new URL(cfg.webhookUrl);
      const tail = u.pathname.split('/').pop() || '';
      webhookMasked = `${u.origin}/open-apis/bot/v2/hook/${maskTail(tail)}`;
    } catch {
      webhookMasked = '（已配置，格式待核验）';
    }
  }
  return {
    enabled: cfg.enabled,
    dryRun: cfg.dryRun,
    outboundArmed: cfg.outboundArmed,
    provider: cfg.provider,
    dailyLimit: cfg.dailyLimit,
    hasWebhookUrl: Boolean(cfg.webhookUrl),
    webhookUrlMasked: webhookMasked,
    hasFeishuSecret: Boolean(cfg.feishuSecret),
    hasTelegramBotToken: Boolean(cfg.telegramBotToken),
    telegramBotTokenMasked: cfg.telegramBotToken ? maskTail(cfg.telegramBotToken) : '',
    telegramChatIdMasked: cfg.telegramChatId ? maskTail(cfg.telegramChatId) : '',
  };
}

export function signFeishuWebhook(timestampSec, secret) {
  const key = `${String(timestampSec)}\n${String(secret)}`;
  return createHmac('sha256', key).update('').digest('base64');
}

function buildPayload(cfg, text, nowMs) {
  const cleanText = String(text ?? '').trim().slice(0, 1800);
  if (cfg.provider === 'feishu') {
    const body = { msg_type: 'text', content: { text: cleanText } };
    if (cfg.feishuSecret) {
      const ts = String(Math.floor(nowMs / 1000));
      body.timestamp = ts;
      body.sign = signFeishuWebhook(ts, cfg.feishuSecret);
    }
    return { url: cfg.webhookUrl, body };
  }
  return {
    url: `https://${TELEGRAM_ALLOWED_HOST}/bot${cfg.telegramBotToken}/sendMessage`,
    body: { chat_id: cfg.telegramChatId, text: cleanText, disable_web_page_preview: true },
  };
}

export async function sendMobileNotification({
  config = {},
  text = '',
  dryRun = undefined,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  sentToday = 0,
  timeoutMs = 8000,
} = {}) {
  const cfg = normalizeMobileChannelConfig(config);
  const message = String(text ?? '').trim();
  if (!message) return { ok: false, sent: false, code: 'empty-text', error: '消息内容不能为空' };
  if (containsSensitiveOutbound(message)) {
    return { ok: false, sent: false, code: 'sensitive-blocked', error: '检测到疑似密钥/验证码等敏感内容，已阻断外发' };
  }

  const check = validateMobileChannelConfig(cfg);
  if (!check.ok) return { ok: false, sent: false, code: check.code, error: check.message };

  const locksClosed = !cfg.enabled || cfg.dryRun !== false || !cfg.outboundArmed;
  const effectiveDryRun = locksClosed || (dryRun !== undefined ? dryRun !== false : false);
  if (sentToday >= cfg.dailyLimit) {
    return { ok: false, sent: false, code: 'daily-limit-reached', error: `已达每日推送上限（${cfg.dailyLimit} 条）` };
  }

  const built = buildPayload(cfg, message, nowMs);
  if (effectiveDryRun) {
    return {
      ok: true,
      sent: false,
      dryRun: true,
      blockedByLocks: locksClosed,
      provider: cfg.provider,
      endpointHost: check.endpointHost,
      locks: { enabled: cfg.enabled, dryRun: cfg.dryRun, outboundArmed: cfg.outboundArmed },
      previewText: message.slice(0, 300),
      note: locksClosed
        ? '三重防误发硬锁未全部开启（须同时 enabled=true、dryRun=false、outboundArmed=true），已强制保持干跑预览，未发起任何外部请求。'
        : '当前处于安全干跑模式（未真实外发）。',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return { ok: false, sent: false, code: 'no-fetch', error: '运行环境不支持 HTTP fetch' };
  }

  // 二次校验目标 URL 严格落在白名单主机及 443 端口上
  const parsed = new URL(built.url);
  if (parsed.protocol !== 'https:' || (parsed.port && parsed.port !== '443') ||
      (cfg.provider === 'feishu' ? !FEISHU_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase()) : parsed.hostname.toLowerCase() !== TELEGRAM_ALLOWED_HOST)) {
    return { ok: false, sent: false, code: 'blocked-host', error: '目标主机或端口不在安全白名单内' };
  }

  try {
    const res = await fetchImpl(parsed.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(built.body),
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1000, Math.min(15000, Number(timeoutMs) || 8000))),
    });
    const rawText = await readResponseTextLimited(res, 64 * 1024);
    if (!res.ok) {
      return { ok: false, sent: false, code: 'http-error', status: res.status, error: `推送失败（HTTP ${res.status}）` };
    }
    let json = null;
    try { json = JSON.parse(rawText); } catch { json = null; }
    if (cfg.provider === 'feishu' && json && json.code !== undefined && Number(json.code) !== 0) {
      return { ok: false, sent: false, code: 'feishu-api-error', error: redactTelegramToken(String(json.msg || `code=${json.code}`)).slice(0, 120) };
    }
    if (cfg.provider === 'telegram' && json && json.ok === false) {
      return { ok: false, sent: false, code: 'telegram-api-error', error: redactTelegramToken(String(json.description || 'telegram-failed')).slice(0, 120) };
    }
    return { ok: true, sent: true, dryRun: false, provider: cfg.provider, endpointHost: check.endpointHost };
  } catch (err) {
    return { ok: false, sent: false, code: 'network-error', error: redactTelegramToken(String(err?.message || err)).slice(0, 160) };
  }
}

export function createMobileChannelNotifier({ getConfig, fetchImpl = globalThis.fetch } = {}) {
  let dayKey = '';
  let sentCount = 0;
  const currentDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  return {
    async send(text, { dryRun, nowMs = Date.now() } = {}) {
      const key = currentDay(nowMs);
      if (key !== dayKey) { dayKey = key; sentCount = 0; }
      const cfg = typeof getConfig === 'function' ? getConfig() : {};
      const res = await sendMobileNotification({ config: cfg, text, dryRun, fetchImpl, nowMs, sentToday: sentCount });
      if (res.sent) sentCount += 1;
      return res;
    },
    stats() {
      return { dayKey: dayKey || currentDay(Date.now()), sentToday: sentCount };
    },
  };
}
