// V3.0 飞书官方渠道适配器：三重防误发硬锁（默认 disabled → dryRun 预览 → outboundArmed → 真实端点白名单）。
// 零外部依赖（仅 node:crypto + 可注入 fetchImpl）；本阶段仅实现飞书，不引入 Telegram / Discord。
import crypto from 'node:crypto';
import {
  sanitizeChannelText,
  containsSensitiveOutbound,
  normalizeInboundEvent,
  CHANNEL_ERROR_CODES,
} from '../contract.js';
import { probeLarkCliAuth } from '../../runtime/kernel/cli-bridges.js';

export const FEISHU_DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: true,
  outboundArmed: false,
  allowRealEndpoint: false,
  baseUrl: 'https://open.feishu.cn',
  dailyLimit: 30,
  maxTextChars: 3000,
  maxSkewSec: 300,
  timeoutMs: 8000,
});

export const FEISHU_CODES = Object.freeze({
  disabled: 'feishu-disabled',
  outboundDisarmed: 'feishu-outbound-disarmed',
  realEndpointBlocked: 'feishu-real-endpoint-blocked',
  invalidBaseUrl: 'feishu-invalid-base-url',
  targetBlocked: 'feishu-target-blocked',
  sensitiveBlocked: 'feishu-sensitive-blocked',
  dailyLimit: 'feishu-daily-limit',
  uncertainLocked: 'feishu-uncertain-locked',
  signatureInvalid: 'feishu-signature-invalid',
  timestampExpired: 'feishu-timestamp-expired',
  decryptFailed: 'feishu-decrypt-failed',
  challengeInvalid: 'feishu-challenge-invalid',
  invalidCredentials: 'feishu-invalid-credentials',
  httpFailed: 'feishu-http-failed',
  timeout: 'feishu-timeout',
});

function constantTimeEquals(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyFeishuSignature({
  timestamp, nonce, encryptKey, rawBody, signature, nowMs = Date.now(), maxSkewSec = 300,
} = {}) {
  if (timestamp === undefined || timestamp === null || String(timestamp).trim() === '' ||
      nonce === undefined || nonce === null || String(nonce) === '' ||
      encryptKey === undefined || encryptKey === null || String(encryptKey) === '' ||
      rawBody === undefined || rawBody === null ||
      signature === undefined || signature === null || String(signature).trim() === '') {
    return { ok: false, code: FEISHU_CODES.signatureInvalid };
  }
  const ts = typeof timestamp === 'number' ? timestamp : Number(String(timestamp).trim());
  const skew = Number.isFinite(Number(maxSkewSec)) ? Number(maxSkewSec) : FEISHU_DEFAULTS.maxSkewSec;
  if (!Number.isInteger(ts) || Math.abs(Number(nowMs) / 1000 - ts) > skew) {
    return { ok: false, code: FEISHU_CODES.timestampExpired };
  }
  const expected = crypto.createHash('sha256')
    .update(String(timestamp) + String(nonce) + String(encryptKey) + String(rawBody), 'utf8')
    .digest('hex');
  if (!constantTimeEquals(expected, String(signature).toLowerCase())) {
    return { ok: false, code: FEISHU_CODES.signatureInvalid };
  }
  return { ok: true };
}

export function decryptFeishuEvent(encryptBase64, encryptKey) {
  try {
    if (typeof encryptBase64 !== 'string' || !encryptBase64 || typeof encryptKey !== 'string' || !encryptKey) {
      return { ok: false, code: FEISHU_CODES.decryptFailed };
    }
    const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
    const raw = Buffer.from(encryptBase64, 'base64');
    if (raw.length <= 16) return { ok: false, code: FEISHU_CODES.decryptFailed };
    const iv = raw.subarray(0, 16);
    const cipherText = raw.subarray(16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const plain = Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf8');
    return { ok: true, payload: JSON.parse(plain) };
  } catch {
    return { ok: false, code: FEISHU_CODES.decryptFailed };
  }
}

export function handleFeishuChallenge(payload, verificationToken) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.type !== 'url_verification' ||
      typeof payload.challenge !== 'string' || typeof verificationToken !== 'string' || !verificationToken) {
    return { ok: false, code: FEISHU_CODES.challengeInvalid };
  }
  if (!constantTimeEquals(String(payload.token ?? ''), verificationToken)) {
    return { ok: false, code: FEISHU_CODES.challengeInvalid };
  }
  return { ok: true, challenge: payload.challenge };
}

export function normalizeFeishuInbound(payload, { allowChats = [], allowUsers = [] } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
  }
  const type = payload.header?.event_type;
  const event = payload.event;
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
  }
  const chats = new Set((Array.isArray(allowChats) ? allowChats : []).map(v => String(v).trim()).filter(Boolean));
  const users = new Set((Array.isArray(allowUsers) ? allowUsers : []).map(v => String(v).trim()).filter(Boolean));
  let raw = null;
  if (type === 'im.message.receive_v1') {
    const message = event.message;
    if (!message || typeof message !== 'object') return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
    const chatId = typeof message.chat_id === 'string' ? message.chat_id : '';
    const senderId = typeof event.sender?.sender_id?.open_id === 'string' ? event.sender.sender_id.open_id : '';
    if (!chatId || !senderId) return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
    let text = '';
    if (typeof message.content === 'string') {
      try {
        const parsed = JSON.parse(message.content);
        if (parsed && typeof parsed.text === 'string') text = parsed.text;
      } catch { /* 非 JSON 内容按空文本处理 */ }
    }
    raw = {
      channel: 'feishu',
      kind: 'message',
      chatType: message.chat_type === 'p2p' ? 'private' : 'group',
      chatId,
      senderId,
      messageId: typeof message.message_id === 'string' ? message.message_id : '',
      text,
      action: null,
    };
  } else if (type === 'card.action.trigger') {
    const value = event.action?.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
    }
    const action = value.action;
    if (action !== 'approve' && action !== 'reject') {
      return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
    }
    const senderId = typeof event.operator?.open_id === 'string' ? event.operator.open_id : '';
    const chatId = typeof event.context?.open_chat_id === 'string' ? event.context.open_chat_id : '';
    if (!chatId || !senderId) return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
    const proposalId = sanitizeChannelText(typeof value.proposalId === 'string' ? value.proposalId : '', { maxChars: 200 }).trim();
    const revision = sanitizeChannelText(typeof value.revision === 'string' ? value.revision : '', { maxChars: 200 }).trim();
    if (!proposalId || !revision) return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
    raw = {
      channel: 'feishu',
      kind: 'card_action',
      chatType: event.context?.chat_type === 'p2p' ? 'private' : 'group',
      chatId,
      senderId,
      messageId: '',
      text: '',
      action: { action, proposalId, revision },
    };
  } else {
    return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
  }
  const allowed = raw.chatType === 'private' ? users.has(raw.senderId) : chats.has(raw.chatId);
  if (!allowed) return { ok: false, code: FEISHU_CODES.targetBlocked };
  const at = Number(payload.header?.create_time);
  const normalized = normalizeInboundEvent(Number.isSafeInteger(at) ? { ...raw, at } : raw);
  if (!normalized) return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
  return { ok: true, event: normalized };
}

export function buildFeishuApprovalCard({ proposalId, revision, title, summary, cautions = [], expiresText = '' } = {}) {
  const id = sanitizeChannelText(typeof proposalId === 'string' ? proposalId : '', { maxChars: 200 }).trim();
  const rev = sanitizeChannelText(typeof revision === 'string' ? revision : '', { maxChars: 200 }).trim();
  if (!id || !rev) return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
  const cautionList = Array.isArray(cautions) ? cautions : [];
  const rawTexts = [
    typeof title === 'string' ? title : '',
    typeof summary === 'string' ? summary : '',
    ...cautionList.map(item => (typeof item === 'string' ? item : String(item ?? ''))),
    typeof expiresText === 'string' ? expiresText : '',
    id,
    rev,
  ];
  for (const raw of rawTexts) {
    if (containsSensitiveOutbound(raw)) return { ok: false, code: FEISHU_CODES.sensitiveBlocked };
  }
  const cleanTitle = sanitizeChannelText(typeof title === 'string' ? title : '', { maxChars: 80 }).trim() || '待确认提案';
  const cleanSummary = sanitizeChannelText(typeof summary === 'string' ? summary : '', { maxChars: 1200 }).trim();
  const cleanCautions = cautionList
    .map(item => sanitizeChannelText(typeof item === 'string' ? item : String(item ?? ''), { maxChars: 200 }).trim())
    .filter(Boolean);
  const cleanExpires = sanitizeChannelText(typeof expiresText === 'string' ? expiresText : '', { maxChars: 80 }).trim();
  const lines = ['**' + cleanTitle + '**'];
  if (cleanSummary) lines.push(cleanSummary);
  if (cleanCautions.length) lines.push(cleanCautions.map(item => '- ' + item).join('\n'));
  if (cleanExpires) lines.push('⏰ ' + cleanExpires);
  const button = (label, type, payload) => ({
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type,
    value: { ...payload },
    behaviors: [{ type: 'callback', value: { ...payload } }],
  });
  const card = {
    schema: '2.0',
    header: {
      title: { tag: 'plain_text', content: cleanTitle },
      template: 'blue',
    },
    body: {
      elements: [
        { tag: 'markdown', content: lines.join('\n') },
        { tag: 'note', elements: [{ tag: 'plain_text', content: '请核对后再决定；未确认前不会执行任何写入。' }] },
        button('确认执行', 'primary', { action: 'approve', proposalId: id, revision: rev }),
        button('取消', 'default', { action: 'reject', proposalId: id, revision: rev }),
      ],
    },
  };
  return { ok: true, card };
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

export function createFeishuAdapter(config = {}, deps = {}) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const dep = deps && typeof deps === 'object' ? deps : {};
  const enabled = source.enabled === true;
  const transport = source.transport === 'lark-cli' ? 'lark-cli' : 'http';
  const dryRun = source.dryRun !== false;
  const outboundArmed = source.outboundArmed === true;
  const allowRealEndpoint = source.allowRealEndpoint === true;
  const allowChats = new Set((Array.isArray(source.allowChats) ? source.allowChats : []).map(v => String(v).trim()).filter(Boolean));
  const allowUsers = new Set((Array.isArray(source.allowUsers) ? source.allowUsers : []).map(v => String(v).trim()).filter(Boolean));
  const dailyLimit = clampInt(source.dailyLimit, FEISHU_DEFAULTS.dailyLimit, 1, 500);
  const maxTextChars = clampInt(source.maxTextChars, FEISHU_DEFAULTS.maxTextChars, 1, 4000);
  const maxSkewSec = clampInt(source.maxSkewSec, FEISHU_DEFAULTS.maxSkewSec, 1, 86400);
  const timeoutMs = clampInt(source.timeoutMs, FEISHU_DEFAULTS.timeoutMs, 100, 30000);
  const baseUrl = typeof source.baseUrl === 'string' && source.baseUrl.trim() ? source.baseUrl.trim() : FEISHU_DEFAULTS.baseUrl;
  const appId = typeof source.appId === 'string' ? source.appId.trim() : '';
  const appSecret = typeof source.appSecret === 'string' ? source.appSecret.trim() : '';
  const fetchImpl = typeof dep.fetchImpl === 'function' ? dep.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const now = typeof dep.now === 'function' ? dep.now : () => Date.now();
  const cliProbe = typeof dep.cliProbe === 'function' ? dep.cliProbe : null;

  const tokenCache = { value: '', expiresAt: 0 };
  const dedupeMap = new Map();
  const dailyCounts = new Map();
  const dayKey = (at = now()) => new Date(at).toISOString().slice(0, 10);
  const dailyUsed = () => dailyCounts.get(dayKey()) ?? 0;

  function hostIsLoopback(raw) {
    try {
      const parsed = new URL(String(raw));
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    } catch { return false; }
  }

  function validateBaseUrl(raw, allowReal) {
    let parsed;
    try { parsed = new URL(String(raw)); } catch { return { ok: false, code: FEISHU_CODES.invalidBaseUrl }; }
    if (parsed.username || parsed.password) return { ok: false, code: FEISHU_CODES.invalidBaseUrl };
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, code: FEISHU_CODES.invalidBaseUrl };
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') {
      return { ok: true, origin: parsed.origin, isLoopback: true };
    }
    if (allowReal !== true) return { ok: false, code: FEISHU_CODES.realEndpointBlocked };
    if (parsed.protocol !== 'https:') return { ok: false, code: FEISHU_CODES.invalidBaseUrl };
    if (host !== 'open.feishu.cn' && host !== 'open.larksuite.com') return { ok: false, code: FEISHU_CODES.invalidBaseUrl };
    if (parsed.port && parsed.port !== '443') return { ok: false, code: FEISHU_CODES.invalidBaseUrl };
    return { ok: true, origin: parsed.origin, isLoopback: false };
  }

  function status() {
    if (transport === 'lark-cli') {
      const cli = (cliProbe || probeLarkCliAuth)();
      const cliAvailable = cli?.available === true;
      const botReady = cli?.botReady === true;
      const userReady = cli?.userReady === true;
      const configured = Boolean(cliAvailable && (botReady || userReady));
      const scopeCount = Number.isInteger(cli?.scopeCount) && cli.scopeCount >= 0 ? cli.scopeCount : 0;
      const note = configured
        ? (dryRun || !outboundArmed
          ? '飞书已通过 lark-cli 接入（安全干跑/只读锁开启，不会自动外发）'
          : '飞书已通过 lark-cli 接入')
        : '已配置 lark-cli 通道，但本机 lark-cli 尚未就绪或未登录';
      return {
        ok: true,
        id: 'feishu',
        enabled,
        transport: 'lark-cli',
        dryRun,
        outboundArmed,
        allowRealEndpoint,
        configured,
        cliAvailable,
        botReady,
        userReady,
        brand: cli?.brand === 'lark' ? 'lark' : 'feishu',
        scopeCount,
        allowChatsCount: allowChats.size,
        allowUsersCount: allowUsers.size,
        dailyUsed: dailyUsed(),
        dailyLimit,
        baseUrlKind: 'cli',
        note,
      };
    }
    return {
      ok: true,
      id: 'feishu',
      enabled,
      dryRun,
      outboundArmed,
      allowRealEndpoint,
      configured: Boolean(appId && appSecret),
      allowChatsCount: allowChats.size,
      allowUsersCount: allowUsers.size,
      dailyUsed: dailyUsed(),
      dailyLimit,
      baseUrlKind: hostIsLoopback(baseUrl) ? 'loopback' : 'official',
    };
  }

  async function timedFetch(url, init) {
    if (!fetchImpl) return { response: null, timedOut: false };
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      return { response, timedOut: false };
    } catch {
      return { response: null, timedOut };
    } finally {
      clearTimeout(timer);
    }
  }

  async function tenantToken(origin) {
    const at = now();
    if (tokenCache.value && tokenCache.expiresAt > at) return { ok: true, token: tokenCache.value };
    const { response, timedOut } = await timedFetch(new URL('/open-apis/auth/v3/tenant_access_token/internal', origin).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    if (!response) return { ok: false, code: timedOut ? FEISHU_CODES.timeout : FEISHU_CODES.httpFailed, uncertain: true };
    let json = null;
    try { json = await response.json(); } catch { json = null; }
    if (!response.ok) return { ok: false, code: FEISHU_CODES.httpFailed };
    if (!json || json.code !== 0 || typeof json.tenant_access_token !== 'string' || !json.tenant_access_token) {
      return {
        ok: false,
        code: json && typeof json.code === 'number' && json.code !== 0 ? FEISHU_CODES.invalidCredentials : FEISHU_CODES.httpFailed,
      };
    }
    const expire = Number.isFinite(Number(json.expire)) ? Math.max(0, Math.trunc(Number(json.expire))) : 7200;
    const ttlSec = expire > 120 ? expire - 60 : Math.max(1, Math.floor(expire / 2));
    tokenCache.value = json.tenant_access_token;
    tokenCache.expiresAt = at + ttlSec * 1000;
    return { ok: true, token: json.tenant_access_token };
  }

  async function attemptSend({ type, target, replyToMessageId, msgType, contentText }) {
    if (transport === 'lark-cli') {
      // 严禁自动调用 lark-cli im send；无 HTTP 凭据或未武装时一律 fail-closed。
      return { ok: false, code: appId && appSecret ? FEISHU_CODES.outboundDisarmed : FEISHU_CODES.invalidCredentials };
    }
    const checked = validateBaseUrl(baseUrl, allowRealEndpoint);
    if (!checked.ok) return { ok: false, code: checked.code };
    if (!appId || !appSecret) return { ok: false, code: FEISHU_CODES.invalidCredentials };
    const token = await tenantToken(checked.origin);
    if (!token.ok) return { ok: false, code: token.code, ...(token.uncertain ? { uncertain: true } : {}) };
    const reply = typeof replyToMessageId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(replyToMessageId);
    let endpoint;
    if (reply) endpoint = new URL('/open-apis/im/v1/messages/' + encodeURIComponent(replyToMessageId) + '/reply', checked.origin).toString();
    else {
      const url = new URL('/open-apis/im/v1/messages', checked.origin);
      url.searchParams.set('receive_id_type', type);
      endpoint = url.toString();
    }
    const body = reply ? { msg_type: msgType, content: contentText } : { receive_id: target, msg_type: msgType, content: contentText };
    const { response, timedOut } = await timedFetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token.token, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
    if (!response) return { ok: false, code: timedOut ? FEISHU_CODES.timeout : FEISHU_CODES.httpFailed, uncertain: true };
    let json = null;
    try { json = await response.json(); } catch { json = null; }
    const messageId = typeof json?.data?.message_id === 'string' ? json.data.message_id : '';
    if (!response.ok || !json || json.code !== 0) return { ok: false, code: FEISHU_CODES.httpFailed, uncertain: true };
    return { ok: true, messageId };
  }

  // 发送门禁严格执行顺序：disabled → 白名单 → 敏感拦截(含 prepare) → 去重/uncertain 锁 → 日配额
  // → dryRun 硬锁 → outboundArmed 硬锁 → 真实端点/SSRF 守卫 → 凭据 → 发送（网络异常/超时记 uncertain 绝不重试）。
  async function dispatch({ targetId, receiveIdType, dedupeKey, sensitiveTexts, prepare }) {
    if (!enabled) return { ok: false, code: FEISHU_CODES.disabled };
    const target = typeof targetId === 'string' ? targetId.trim() : '';
    const type = typeof receiveIdType === 'string' && receiveIdType ? receiveIdType : 'open_id';
    const allowed = !!target && (type === 'chat_id' ? allowChats.has(target)
      : (type === 'open_id' || type === 'user_id') ? allowUsers.has(target) : false);
    if (!allowed) return { ok: false, code: FEISHU_CODES.targetBlocked };
    for (const raw of sensitiveTexts) {
      if (containsSensitiveOutbound(typeof raw === 'string' ? raw : String(raw ?? ''))) {
        return { ok: false, code: FEISHU_CODES.sensitiveBlocked };
      }
    }
    const prepared = prepare();
    if (!prepared.ok) return prepared;
    const key = typeof dedupeKey === 'string' ? dedupeKey.trim() : '';
    if (key) {
      const prior = dedupeMap.get(key);
      if (prior?.status === 'sent') {
        return { ok: true, deduplicated: true, channel: 'feishu', messageId: prior.messageId || '', receiveIdType: type, targetId: target };
      }
      if (prior?.status === 'uncertain') return { ok: false, code: FEISHU_CODES.uncertainLocked };
    }
    const used = dailyUsed();
    if (used >= dailyLimit) return { ok: false, code: FEISHU_CODES.dailyLimit };
    if (dryRun) {
      return { ok: true, dryRun: true, channel: 'feishu', receiveIdType: type, targetId: target, payloadPreview: prepared.preview };
    }
    if (!outboundArmed) return { ok: false, code: FEISHU_CODES.outboundDisarmed };
    const outcome = await attemptSend({ type, target, replyToMessageId: prepared.replyToMessageId || '', msgType: prepared.msgType, contentText: prepared.contentText });
    if (!outcome.ok) {
      if (outcome.uncertain && key) dedupeMap.set(key, { status: 'uncertain' });
      return { ok: false, code: outcome.code, ...(outcome.uncertain ? { uncertain: true } : {}) };
    }
    if (key) dedupeMap.set(key, { status: 'sent', messageId: outcome.messageId });
    dailyCounts.set(dayKey(), used + 1);
    return { ok: true, dryRun: false, channel: 'feishu', receiveIdType: type, targetId: target, messageId: outcome.messageId };
  }

  async function sendText({ targetId, receiveIdType = 'open_id', text, replyToMessageId = '', dedupeKey = '' } = {}) {
    const rawText = typeof text === 'string' ? text : '';
    const cleaned = sanitizeChannelText(rawText, { maxChars: maxTextChars });
    return dispatch({
      targetId,
      receiveIdType,
      dedupeKey,
      sensitiveTexts: [rawText, cleaned],
      prepare() {
        if (!cleaned.trim()) return { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent };
        return {
          ok: true,
          preview: { msg_type: 'text', content: { text: cleaned } },
          msgType: 'text',
          contentText: JSON.stringify({ text: cleaned }),
          replyToMessageId,
        };
      },
    });
  }

  async function sendApprovalCard({ targetId, receiveIdType = 'open_id', proposal = {}, dedupeKey = '' } = {}) {
    const sourceProposal = proposal && typeof proposal === 'object' && !Array.isArray(proposal) ? proposal : {};
    const rawTexts = [
      typeof sourceProposal.title === 'string' ? sourceProposal.title : '',
      typeof sourceProposal.summary === 'string' ? sourceProposal.summary : '',
      ...(Array.isArray(sourceProposal.cautions) ? sourceProposal.cautions : []).map(v => (typeof v === 'string' ? v : String(v ?? ''))),
      typeof sourceProposal.expiresText === 'string' ? sourceProposal.expiresText : '',
    ];
    return dispatch({
      targetId,
      receiveIdType,
      dedupeKey,
      sensitiveTexts: rawTexts,
      prepare() {
        const built = buildFeishuApprovalCard(sourceProposal);
        if (!built.ok) return built;
        return {
          ok: true,
          preview: { msg_type: 'interactive', card: built.card },
          msgType: 'interactive',
          contentText: JSON.stringify(built.card),
        };
      },
    });
  }

  return { id: 'feishu', status, health: status, sendText, sendApprovalCard, maxSkewSec };
}
