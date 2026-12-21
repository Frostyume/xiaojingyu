// V3.0 渠道统一契约：能力矩阵、出站文本清洗与敏感拦截、入站事件标准化、适配器注册表。
// 零外部依赖、纯函数模块；本阶段仅定义 qq / feishu，不引入 Telegram / Discord。
export const CHANNEL_KINDS = Object.freeze(['qq', 'feishu']);

export const CHANNEL_CAPABILITIES = Object.freeze({
  qq: Object.freeze({ text: true, reply: true, card: false, approval: true, media: true, health: true }),
  feishu: Object.freeze({ text: true, reply: true, card: true, approval: true, media: false, health: true }),
});

export const CHANNEL_ERROR_CODES = Object.freeze({
  invalidEvent: 'channel-invalid-event',
  disabled: 'channel-disabled',
  targetBlocked: 'channel-target-blocked',
  sensitiveBlocked: 'channel-sensitive-blocked',
  unsupported: 'channel-capability-unsupported',
  duplicateChannel: 'channel-duplicate-id',
});

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const BIDI_CHARS = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;
const KIND_SET = new Set(CHANNEL_KINDS);

// 敏感特征正则：私钥头/高危令牌用运行时拼接构造，不在源码里写完整敏感字面量。
const SENSITIVE_RULES = Object.freeze([
  new RegExp('-----BEGIN ' + '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----', 'i'),
  /sk-[A-Za-z0-9_-]{12,}/,
  /ghp_[A-Za-z0-9]{12,}/,
  /glpat-[A-Za-z0-9_-]{10,}/,
  /xoxb-[A-Za-z0-9-]{10,}/,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/,
  /consoleToken\s*[:=]/,
  /[A-Za-z]:\\(?:Users|Windows|Program Files)\\/,
  /\/home\//,
  /\/Users\//,
  /\\AppData\\/,
  /\bat\s+(?:Object\.|async\s+|Module\.|Function\.)/,
  /\b(?:SnowLuma|DSH)\b.*(?:error|Error|ECONN|timeout|stack|token|401|403|500)/,
  /TypeError:/,
  /ReferenceError:/,
  /SyntaxError:/,
  /ECONNREFUSED/,
]);

export function sanitizeChannelText(text, { maxChars = 3000 } = {}) {
  const numeric = Number(maxChars);
  const limit = Number.isFinite(numeric) ? Math.max(1, Math.min(8000, Math.trunc(numeric))) : 3000;
  let value = typeof text === 'string' ? text : '';
  value = value.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '').replace(BIDI_CHARS, '');
  const chars = Array.from(value);
  return chars.length > limit ? chars.slice(0, limit).join('') : value;
}

export function containsSensitiveOutbound(text) {
  if (typeof text !== 'string' || !text) return false;
  const candidates = [text];
  const stripped = text.replace(ZERO_WIDTH, '');
  if (stripped !== text) candidates.push(stripped);
  for (const candidate of candidates) {
    for (const rule of SENSITIVE_RULES) {
      if (rule.test(candidate)) return true;
    }
  }
  return false;
}

export function normalizeInboundEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { channel, kind, chatType, chatId, senderId } = raw;
  if (!KIND_SET.has(channel)) return null;
  if (kind !== 'message' && kind !== 'card_action') return null;
  if (chatType !== 'private' && chatType !== 'group') return null;
  if (typeof chatId !== 'string' || !chatId.trim() || typeof senderId !== 'string' || !senderId.trim()) return null;
  const action = raw.action && typeof raw.action === 'object' && !Array.isArray(raw.action)
    ? Object.freeze({ ...raw.action }) : null;
  return Object.freeze({
    channel,
    kind,
    chatType,
    chatId,
    senderId,
    messageId: String(raw.messageId ?? ''),
    text: sanitizeChannelText(raw.text ?? '', { maxChars: 4000 }),
    action,
    at: Number.isSafeInteger(raw.at) ? raw.at : Date.now(),
  });
}

export function createChannelRegistry() {
  const adapters = new Map();
  return {
    register(adapter) {
      if (!adapter || typeof adapter !== 'object' || typeof adapter.id !== 'string' || !adapter.id ||
          typeof adapter.health !== 'function') {
        const error = new Error('渠道适配器不合法：需要非空 id 与 health()');
        error.code = 'channel-invalid-adapter';
        throw error;
      }
      if (adapters.has(adapter.id)) {
        const error = new Error('渠道 ID 重复：' + adapter.id);
        error.code = CHANNEL_ERROR_CODES.duplicateChannel;
        throw error;
      }
      adapters.set(adapter.id, adapter);
      return adapter;
    },
    get(id) {
      return adapters.get(id) ?? null;
    },
    list() {
      return [...adapters.values()];
    },
    healthSnapshot() {
      const channels = [];
      for (const [id, adapter] of adapters) {
        try {
          channels.push(adapter.health());
        } catch {
          channels.push({ ok: false, id, error: 'health-check-failed' });
        }
      }
      return { ok: true, channels };
    },
  };
}
