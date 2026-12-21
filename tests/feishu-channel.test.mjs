// PKG-V30-C1：渠道统一契约 + 飞书官方渠道适配器（三重防误发硬锁）离线单测。
// 100% 离线：所有 HTTP 只连本机 127.0.0.1:0 mock server，绝不请求任何真实公网域名。
// 所有合成凭据/敏感样例均运行时拼接，避免触发 privacy-scan。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  CHANNEL_KINDS,
  CHANNEL_CAPABILITIES,
  CHANNEL_ERROR_CODES,
  sanitizeChannelText,
  containsSensitiveOutbound,
  normalizeInboundEvent,
  createChannelRegistry,
} from '../channels/contract.js';
import {
  FEISHU_DEFAULTS,
  FEISHU_CODES,
  verifyFeishuSignature,
  decryptFeishuEvent,
  handleFeishuChallenge,
  normalizeFeishuInbound,
  buildFeishuApprovalCard,
  createFeishuAdapter,
} from '../channels/feishu/index.js';

// ---------- 运行时拼接夹具（避免源码出现完整敏感字面量） ----------
const APP_ID = 'cli_' + 'fixture01';
const APP_SECRET = 'sec_' + 'fixture01';
const TOKEN = 't-' + 'fixture-tenant-token-01';
const VERIFY_TOKEN = 'tok_' + 'verify01';
const ENCRYPT_KEY = 'enc_' + 'key01';
const ALLOW_USER = 'ou_' + 'allowed01';
const OTHER_USER = 'ou_' + 'other01';
const ALLOW_CHAT = 'oc_' + 'allowed01';
const OTHER_CHAT = 'oc_' + 'other01';
const P2P_CHAT = 'oc_' + 'p2pchat01';
const NOW_SEC = 1_782_000_000;
const NOW_MS = NOW_SEC * 1000;
const PEM_HEADER = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const SK_TOKEN = 'sk-' + 'fixtureabcdefgh1234';
const GHP_TOKEN = 'ghp_' + 'abcdefghijkl1234';
const WIN_USER_PATH = ['C:', 'Users', 'demo', 'notes.txt'].join('\\');

// ---------- 本机 mock 飞书服务 ----------
function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  } catch { /* 连接已被客户端中断 */ }
}

function createFeishuMock(options = {}) {
  const state = { tokenCalls: 0, messageCalls: 0, requests: [], tokenBody: null, timers: new Set() };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      let json = null;
      try { json = JSON.parse(raw); } catch { json = null; }
      state.requests.push({ method: req.method, path: parsedUrl.pathname, search: parsedUrl.search, headers: req.headers, body: raw });
      if (parsedUrl.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        state.tokenCalls += 1;
        state.tokenBody = json;
        if (options.hangTokenMs) {
          const timer = setTimeout(() => sendJson(res, 200, { code: 0, msg: 'ok', tenant_access_token: TOKEN, expire: 7200 }), options.hangTokenMs);
          state.timers.add(timer);
          return;
        }
        if (options.tokenErrorCode) {
          sendJson(res, 200, { code: options.tokenErrorCode, msg: 'token-rejected' });
          return;
        }
        sendJson(res, 200, { code: 0, msg: 'ok', tenant_access_token: TOKEN, expire: 7200 });
        return;
      }
      if (parsedUrl.pathname === '/open-apis/im/v1/messages' || parsedUrl.pathname.endsWith('/reply')) {
        state.messageCalls += 1;
        if (options.hangSendMs) {
          const timer = setTimeout(() => sendJson(res, 200, { code: 0, msg: 'success', data: { message_id: 'om_' + state.messageCalls } }), options.hangSendMs);
          state.timers.add(timer);
          return;
        }
        sendJson(res, 200, { code: 0, msg: 'success', data: { message_id: 'om_' + state.messageCalls } });
        return;
      }
      sendJson(res, 404, { code: 404, msg: 'not-found' });
    });
  });
  return { server, state };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeMock(mock) {
  for (const timer of mock.state.timers) clearTimeout(timer);
  mock.state.timers.clear();
  return new Promise(resolve => {
    mock.server.close(() => resolve());
    if (typeof mock.server.closeAllConnections === 'function') mock.server.closeAllConnections();
  });
}

function encryptFeishuRaw(plainText, keyText) {
  const key = crypto.createHash('sha256').update(keyText, 'utf8').digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const body = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, body]).toString('base64');
}

// ---------- 1. contract.js ----------
test('1. contract.js：能力矩阵、清洗、敏感拦截、入站标准化与注册表', () => {
  assert.deepEqual([...CHANNEL_KINDS], ['qq', 'feishu']);
  assert.ok(Object.isFrozen(CHANNEL_CAPABILITIES));
  assert.ok(Object.isFrozen(CHANNEL_CAPABILITIES.qq) && Object.isFrozen(CHANNEL_CAPABILITIES.feishu));
  assert.equal(CHANNEL_CAPABILITIES.qq.card, false);
  assert.equal(CHANNEL_CAPABILITIES.qq.media, true);
  assert.equal(CHANNEL_CAPABILITIES.qq.health, true);
  assert.equal(CHANNEL_CAPABILITIES.feishu.card, true);
  assert.equal(CHANNEL_CAPABILITIES.feishu.media, false);
  assert.equal(CHANNEL_CAPABILITIES.feishu.approval, true);
  assert.equal(CHANNEL_ERROR_CODES.duplicateChannel, 'channel-duplicate-id');
  assert.equal(CHANNEL_ERROR_CODES.sensitiveBlocked, 'channel-sensitive-blocked');

  // 控制符 / bidi / 换行规范化 / 码点截断
  const cleaned = sanitizeChannelText('a\u0000b\u0007c\u202ed\r\ne\u0008f\re\tf\u2066g', { maxChars: 100 });
  assert.equal(cleaned, 'abcd\nef\ne\tfg');
  assert.equal(sanitizeChannelText('😀😀😀😀', { maxChars: 2 }), '😀😀');
  assert.equal(Array.from(sanitizeChannelText('😀😀😀😀', { maxChars: 3 })).length, 3);
  assert.equal(sanitizeChannelText('abcdef', { maxChars: 0 }), 'a');
  assert.equal(sanitizeChannelText(null), '');
  assert.ok(Array.from(sanitizeChannelText('字'.repeat(3500))).length === 3000);

  // 敏感出站拦截
  assert.equal(containsSensitiveOutbound('普通的中文消息，没有敏感内容。'), false);
  assert.equal(containsSensitiveOutbound(''), false);
  assert.equal(containsSensitiveOutbound(null), false);
  assert.equal(containsSensitiveOutbound(PEM_HEADER), true);
  assert.equal(containsSensitiveOutbound('-----BEGIN ' + '\u200b' + 'PRIVATE KEY-----'), true);
  assert.equal(containsSensitiveOutbound('令牌 ' + SK_TOKEN + ' 出现'), true);
  assert.equal(containsSensitiveOutbound(GHP_TOKEN), true);
  assert.equal(containsSensitiveOutbound('consoleToken=' + 'abc123'), true);
  assert.equal(containsSensitiveOutbound('文件在 ' + WIN_USER_PATH), true);
  assert.equal(containsSensitiveOutbound('路径 /home/' + 'demo/app.js'), true);
  assert.equal(containsSensitiveOutbound('SnowLuma ' + 'error: socket closed'), true);
  assert.equal(containsSensitiveOutbound('TypeError: ' + 'cannot read property'), true);
  assert.equal(containsSensitiveOutbound('    at ' + 'Object.run (index.js:1:1)'), true);
  assert.equal(containsSensitiveOutbound('普通 error 与 socket 断连不应被误杀'), false);

  // 入站事件标准化
  const ev = normalizeInboundEvent({ channel: 'feishu', kind: 'message', chatType: 'group', chatId: 'oc_g1', senderId: 'ou_u1', messageId: 'm1', text: '你好\u0007 世界', at: NOW_MS });
  assert.ok(ev && Object.isFrozen(ev));
  assert.deepEqual({ ...ev }, { channel: 'feishu', kind: 'message', chatType: 'group', chatId: 'oc_g1', senderId: 'ou_u1', messageId: 'm1', text: '你好 世界', action: null, at: NOW_MS });
  const evAction = normalizeInboundEvent({ channel: 'qq', kind: 'card_action', chatType: 'private', chatId: 'c1', senderId: 'u1', action: { action: 'approve', proposalId: 'p1', revision: 'r1' } });
  assert.ok(evAction && Object.isFrozen(evAction.action));
  assert.equal(evAction.action.action, 'approve');
  assert.equal(evAction.messageId, '');
  assert.equal(evAction.text, '');
  assert.ok(Number.isSafeInteger(evAction.at));
  assert.equal(normalizeInboundEvent(null), null);
  assert.equal(normalizeInboundEvent([]), null);
  assert.equal(normalizeInboundEvent({ channel: 'telegram', kind: 'message', chatType: 'private', chatId: 'c', senderId: 'u' }), null);
  assert.equal(normalizeInboundEvent({ channel: 'qq', kind: 'typing', chatType: 'private', chatId: 'c', senderId: 'u' }), null);
  assert.equal(normalizeInboundEvent({ channel: 'qq', kind: 'message', chatType: 'channel', chatId: 'c', senderId: 'u' }), null);
  assert.equal(normalizeInboundEvent({ channel: 'qq', kind: 'message', chatType: 'private', chatId: '   ', senderId: 'u' }), null);
  assert.equal(normalizeInboundEvent({ channel: 'qq', kind: 'message', chatType: 'private', chatId: 'c', senderId: '' }), null);

  // 注册表
  const registry = createChannelRegistry();
  const healthy = { id: 'feishu', health: () => ({ ok: true, id: 'feishu' }) };
  registry.register(healthy);
  assert.equal(registry.get('feishu'), healthy);
  assert.equal(registry.get('missing'), null);
  assert.deepEqual(registry.list(), [healthy]);
  assert.throws(() => registry.register({ id: 'feishu', health: () => ({ ok: true }) }), err => err.code === CHANNEL_ERROR_CODES.duplicateChannel);
  assert.throws(() => registry.register({ id: 'bad' }), err => err.code === 'channel-invalid-adapter');
  assert.throws(() => registry.register({ id: '', health: () => ({ ok: true }) }), err => err.code === 'channel-invalid-adapter');
  registry.register({ id: 'broken', health: () => { throw new Error('boom'); } });
  const snapshot = registry.healthSnapshot();
  assert.equal(snapshot.ok, true);
  assert.deepEqual(snapshot.channels, [{ ok: true, id: 'feishu' }, { ok: false, id: 'broken', error: 'health-check-failed' }]);
});

// ---------- 2. 安全默认态 ----------
test('2. FEISHU_DEFAULTS 与默认适配器全部处于安全默认态', () => {
  assert.ok(Object.isFrozen(FEISHU_DEFAULTS));
  assert.deepEqual({ ...FEISHU_DEFAULTS }, {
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
  assert.ok(Object.isFrozen(FEISHU_CODES));
  assert.equal(FEISHU_CODES.realEndpointBlocked, 'feishu-real-endpoint-blocked');
  assert.equal(FEISHU_CODES.uncertainLocked, 'feishu-uncertain-locked');

  const adapter = createFeishuAdapter({}, { fetchImpl: async () => { throw new Error('no-network'); } });
  assert.equal(adapter.id, 'feishu');
  const st = adapter.status();
  assert.equal(st.ok, true);
  assert.equal(st.id, 'feishu');
  assert.equal(st.enabled, false);
  assert.equal(st.dryRun, true);
  assert.equal(st.outboundArmed, false);
  assert.equal(st.allowRealEndpoint, false);
  assert.equal(st.configured, false);
  assert.equal(st.allowChatsCount, 0);
  assert.equal(st.allowUsersCount, 0);
  assert.equal(st.dailyUsed, 0);
  assert.equal(st.dailyLimit, 30);
  assert.equal(st.baseUrlKind, 'official');
  assert.deepEqual(adapter.health(), st);

  // 非布尔真值不得误开启任何硬锁开关（严格 === true）
  const strict = createFeishuAdapter({ enabled: 'true', dryRun: 'false', outboundArmed: 1, allowRealEndpoint: 'yes' }).status();
  assert.equal(strict.enabled, false);
  assert.equal(strict.dryRun, true);
  assert.equal(strict.outboundArmed, false);
  assert.equal(strict.allowRealEndpoint, false);
});

// ---------- 3. 三重防误发硬锁 ----------
test('3. 三重防误发硬锁逐层拦截（sendText 与 sendApprovalCard 共用门禁，0 次 fetch）', async () => {
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('必须零网络调用'); };
  const proposal = { proposalId: 'p-1', revision: 'r-1', title: '确认写入日程', summary: '将新增 1 条日程', cautions: ['仅写入本地日历'] };

  // 第 0 层：默认 disabled
  const disabled = createFeishuAdapter({}, { fetchImpl: spyFetch });
  assert.deepEqual(await disabled.sendText({ targetId: ALLOW_USER, text: '你好' }), { ok: false, code: FEISHU_CODES.disabled });
  assert.deepEqual(await disabled.sendApprovalCard({ targetId: ALLOW_USER, proposal }), { ok: false, code: FEISHU_CODES.disabled });

  // 第 1 层：dryRun 默认 true → 仅返回预览，不触网
  const dry = createFeishuAdapter({ enabled: true, allowUsers: [ALLOW_USER] }, { fetchImpl: spyFetch });
  const previewRes = await dry.sendText({ targetId: ALLOW_USER, text: '你好 飞书' });
  assert.equal(previewRes.ok, true);
  assert.equal(previewRes.dryRun, true);
  assert.equal(previewRes.channel, 'feishu');
  assert.equal(previewRes.receiveIdType, 'open_id');
  assert.equal(previewRes.targetId, ALLOW_USER);
  assert.equal(previewRes.payloadPreview.msg_type, 'text');
  assert.equal(previewRes.payloadPreview.content.text, '你好 飞书');
  const cardPreview = await dry.sendApprovalCard({ targetId: ALLOW_USER, proposal });
  assert.equal(cardPreview.ok, true);
  assert.equal(cardPreview.dryRun, true);
  assert.equal(cardPreview.payloadPreview.msg_type, 'interactive');
  assert.equal(cardPreview.payloadPreview.card.schema, '2.0');
  assert.equal(dry.status().dailyUsed, 0);

  // 第 2 层：dryRun:false 但 outboundArmed 默认 false
  const disarmed = createFeishuAdapter({ enabled: true, dryRun: false, allowUsers: [ALLOW_USER] }, { fetchImpl: spyFetch });
  assert.deepEqual(await disarmed.sendText({ targetId: ALLOW_USER, text: '你好' }), { ok: false, code: FEISHU_CODES.outboundDisarmed });
  assert.deepEqual(await disarmed.sendApprovalCard({ targetId: ALLOW_USER, proposal }), { ok: false, code: FEISHU_CODES.outboundDisarmed });

  // 第 3 层：武装后默认 allowRealEndpoint:false → 官方端点直接拦截
  const armed = createFeishuAdapter({
    enabled: true, dryRun: false, outboundArmed: true, allowUsers: [ALLOW_USER], appId: APP_ID, appSecret: APP_SECRET,
  }, { fetchImpl: spyFetch });
  assert.equal(armed.status().allowRealEndpoint, false);
  assert.equal(armed.status().baseUrlKind, 'official');
  assert.deepEqual(await armed.sendText({ targetId: ALLOW_USER, text: '你好' }), { ok: false, code: FEISHU_CODES.realEndpointBlocked });
  assert.deepEqual(await armed.sendApprovalCard({ targetId: ALLOW_USER, proposal }), { ok: false, code: FEISHU_CODES.realEndpointBlocked });

  assert.equal(fetchCalls, 0, '三层硬锁全部拦截时 fetch 调用次数必须为 0');
});

// ---------- 4. SSRF 守卫 ----------
test('4. SSRF 与端点守卫：拒绝非白名单主机、私网、明文 http 与内嵌凭据', async () => {
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('必须零网络调用'); };
  const baseConfig = {
    enabled: true, dryRun: false, outboundArmed: true, allowRealEndpoint: true,
    allowUsers: [ALLOW_USER], appId: APP_ID, appSecret: APP_SECRET,
  };
  const credentialUrl = ['https://', 'user', ':', 'pw123', '@', 'open.feishu.cn'].join('');
  const badBaseUrls = [
    'https://evil.example',
    'http://10.0.0.8',
    'http://open.feishu.cn',
    'http://open.feishu.cn:8443',
    'https://open.feishu.cn.evil.example',
    'https://169.254.169.254',
    'http://169.254.169.254',
    'ftp://127.0.0.1',
    credentialUrl,
  ];
  for (const baseUrl of badBaseUrls) {
    const adapter = createFeishuAdapter({ ...baseConfig, baseUrl }, { fetchImpl: spyFetch });
    const res = await adapter.sendText({ targetId: ALLOW_USER, text: '测试 SSRF' });
    assert.deepEqual(res, { ok: false, code: FEISHU_CODES.invalidBaseUrl }, '应拒绝: ' + baseUrl.replace('pw123', '***'));
  }

  // allowRealEndpoint:false 时官方端点被 realEndpointBlocked 拦截
  const blocked = createFeishuAdapter({ ...baseConfig, allowRealEndpoint: false, baseUrl: 'https://open.feishu.cn' }, { fetchImpl: spyFetch });
  assert.deepEqual(await blocked.sendText({ targetId: ALLOW_USER, text: 'x' }), { ok: false, code: FEISHU_CODES.realEndpointBlocked });

  // allowRealEndpoint:true 时官方域名通过 URL 守卫；缺凭据 → invalidCredentials（0 fetch，不触网）
  const noCredsOfficial = createFeishuAdapter({ ...baseConfig, appId: '', appSecret: '', baseUrl: 'https://open.feishu.cn' }, { fetchImpl: spyFetch });
  assert.equal(noCredsOfficial.status().baseUrlKind, 'official');
  assert.deepEqual(await noCredsOfficial.sendText({ targetId: ALLOW_USER, text: 'x' }), { ok: false, code: FEISHU_CODES.invalidCredentials });
  const noCredsLark = createFeishuAdapter({ ...baseConfig, appId: '', appSecret: '', baseUrl: 'https://open.larksuite.com' }, { fetchImpl: spyFetch });
  assert.deepEqual(await noCredsLark.sendText({ targetId: ALLOW_USER, text: 'x' }), { ok: false, code: FEISHU_CODES.invalidCredentials });
  assert.deepEqual(
    await noCredsOfficial.sendApprovalCard({ targetId: ALLOW_USER, proposal: { proposalId: 'p-1', revision: 'r-1', title: '标题', summary: '摘要' } }),
    { ok: false, code: FEISHU_CODES.invalidCredentials },
  );
  assert.equal(fetchCalls, 0, 'SSRF 守卫与缺凭据路径都不得触网');

  // 回环主机基址一律标记 loopback（http/https 任意端口）
  for (const baseUrl of ['http://127.0.0.1:9', 'http://localhost:9', 'http://[::1]:9', 'https://localhost']) {
    const adapter = createFeishuAdapter({ baseUrl }, { fetchImpl: spyFetch });
    assert.equal(adapter.status().baseUrlKind, 'loopback', '应为回环: ' + baseUrl);
  }
});

// ---------- 5. 白名单 ----------
test('5. 白名单：空白名单默认全拒，私聊查 allowUsers，群聊查 allowChats', async () => {
  const spyFetch = async () => { throw new Error('必须零网络调用'); };
  const proposal = { proposalId: 'p-1', revision: 'r-1', title: '待确认', summary: '摘要' };

  const empty = createFeishuAdapter({ enabled: true }, { fetchImpl: spyFetch });
  assert.equal((await empty.sendText({ targetId: ALLOW_USER, text: '你好' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await empty.sendText({ targetId: ALLOW_CHAT, receiveIdType: 'chat_id', text: '你好' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await empty.sendApprovalCard({ targetId: ALLOW_USER, proposal })).code, FEISHU_CODES.targetBlocked);

  const scoped = createFeishuAdapter({ enabled: true, allowUsers: [ALLOW_USER], allowChats: [ALLOW_CHAT] }, { fetchImpl: spyFetch });
  assert.equal((await scoped.sendText({ targetId: ALLOW_USER, text: '私聊可用' })).dryRun, true);
  assert.equal((await scoped.sendText({ targetId: ALLOW_USER, replyToMessageId: 'om_parent01', text: '回复也可用' })).dryRun, true);
  assert.equal((await scoped.sendText({ targetId: ALLOW_CHAT, receiveIdType: 'chat_id', text: '群聊可用' })).dryRun, true);
  assert.equal((await scoped.sendText({ targetId: OTHER_USER, text: '陌生人' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await scoped.sendText({ targetId: OTHER_CHAT, receiveIdType: 'chat_id', text: '陌生群' })).code, FEISHU_CODES.targetBlocked);
  // 交叉隔离：allowUsers 中的 id 不能当 chat_id 发；allowChats 中的 id 不能当 open_id 发
  assert.equal((await scoped.sendText({ targetId: ALLOW_USER, receiveIdType: 'chat_id', text: '越权' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await scoped.sendText({ targetId: ALLOW_CHAT, receiveIdType: 'open_id', text: '越权' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await scoped.sendText({ targetId: ALLOW_USER, receiveIdType: 'email', text: '越权' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await scoped.sendText({ targetId: '   ', text: '空目标' })).code, FEISHU_CODES.targetBlocked);
  assert.equal((await scoped.sendText({ targetId: ALLOW_USER, receiveIdType: 'user_id', text: 'user_id 可用' })).dryRun, true);
  assert.equal((await scoped.sendApprovalCard({ targetId: ALLOW_CHAT, receiveIdType: 'chat_id', proposal })).dryRun, true);
  assert.equal((await scoped.sendApprovalCard({ targetId: OTHER_USER, proposal })).code, FEISHU_CODES.targetBlocked);
});

// ---------- 6. 敏感与内部堆栈拦截 + 审批卡结构 ----------
test('6. 敏感内容与内部堆栈拦截：sendText 与审批卡构建均拒发', async () => {
  const spyFetch = async () => { throw new Error('必须零网络调用'); };
  const adapter = createFeishuAdapter({ enabled: true, allowUsers: [ALLOW_USER] }, { fetchImpl: spyFetch });
  const badTexts = [
    PEM_HEADER + '\nMIIB',
    '令牌 ' + SK_TOKEN,
    GHP_TOKEN,
    'DSH ' + 'error: 同步失败',
    'SnowLuma ' + 'timeout on sync',
    'TypeError: ' + 'boom',
    '    at ' + 'Object.run (bridge.js:1:1)',
    WIN_USER_PATH,
    '/home/' + 'demo/.ssh/id_rsa',
    'consoleToken=' + 'abc123',
    'sk-' + 'fixtureabc' + '\u200b' + 'defgh1234',
  ];
  for (const text of badTexts) {
    const res = await adapter.sendText({ targetId: ALLOW_USER, text });
    assert.deepEqual(res, { ok: false, code: FEISHU_CODES.sensitiveBlocked }, '应拦截文本: ' + text.replace(/\s+/g, ' '));
  }

  const base = { proposalId: 'p-1', revision: 'r-1', title: '确认写入日程', summary: '正常摘要', cautions: ['注意：不会自动执行'], expiresText: '10 分钟内有效' };
  const okCard = buildFeishuApprovalCard(base);
  assert.equal(okCard.ok, true);
  assert.equal(okCard.card.schema, '2.0');
  assert.equal(okCard.card.header.title.tag, 'plain_text');
  assert.equal(okCard.card.header.title.content, '确认写入日程');
  assert.equal(okCard.card.header.template, 'blue');
  const elements = okCard.card.body.elements;
  assert.ok(Array.isArray(elements) && elements.length === 4);
  const markdown = elements.find(el => el.tag === 'markdown');
  assert.ok(markdown.content.includes('确认写入日程'));
  assert.ok(markdown.content.includes('正常摘要'));
  assert.ok(markdown.content.includes('注意：不会自动执行'));
  assert.ok(markdown.content.includes('10 分钟内有效'));
  assert.ok(elements.some(el => el.tag === 'note'));
  const buttons = elements.filter(el => el.tag === 'button');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].text.content, '确认执行');
  assert.equal(buttons[0].type, 'primary');
  assert.deepEqual(buttons[0].value, { action: 'approve', proposalId: 'p-1', revision: 'r-1' });
  assert.deepEqual(buttons[0].behaviors, [{ type: 'callback', value: { action: 'approve', proposalId: 'p-1', revision: 'r-1' } }]);
  assert.deepEqual(Object.keys(buttons[0].value).sort(), ['action', 'proposalId', 'revision']);
  assert.equal(buttons[1].text.content, '取消');
  assert.equal(buttons[1].type, 'default');
  assert.deepEqual(buttons[1].value, { action: 'reject', proposalId: 'p-1', revision: 'r-1' });
  const cardJson = JSON.stringify(okCard.card);
  assert.ok(!cardJson.includes(APP_SECRET) && !cardJson.includes(TOKEN) && !cardJson.includes('sk-'));

  const badCards = [
    { ...base, summary: '含令牌 ' + SK_TOKEN },
    { ...base, title: 'DSH ' + 'error 堆栈' },
    { ...base, cautions: [PEM_HEADER] },
    { ...base, expiresText: '路径 ' + WIN_USER_PATH },
    { ...base, proposalId: SK_TOKEN },
  ];
  for (const proposal of badCards) {
    assert.deepEqual(buildFeishuApprovalCard(proposal), { ok: false, code: FEISHU_CODES.sensitiveBlocked });
    assert.deepEqual(await adapter.sendApprovalCard({ targetId: ALLOW_USER, proposal }), { ok: false, code: FEISHU_CODES.sensitiveBlocked });
  }

  // 展示文本清洗：控制符与 bidi 被剥离
  const dirty = buildFeishuApprovalCard({ ...base, title: '标\u0007题\u202e', summary: '摘\u0000要', cautions: ['提示\u2066一'], expiresText: '今日\u200f有效' });
  assert.equal(dirty.ok, true);
  const dirtyJson = JSON.stringify(dirty.card);
  assert.ok(!dirtyJson.includes('\u0007') && !dirtyJson.includes('\u202e') && !dirtyJson.includes('\u0000') && !dirtyJson.includes('\u2066') && !dirtyJson.includes('\u200f'));
  assert.equal(dirty.card.header.title.content, '标题');

  // 缺 proposalId / revision 拒绝
  assert.deepEqual(buildFeishuApprovalCard({ title: 'x', summary: 'y' }), { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent });
});

// ---------- 7. 验签 / 解密 / 握手 ----------
test('7. verifyFeishuSignature / decryptFeishuEvent / handleFeishuChallenge', () => {
  const nonce = 'nonce-' + '01';
  const rawBody = JSON.stringify({ schema: '2.0', header: { event_type: 'im.message.receive_v1' } });
  const sign = (timestamp, n, key, body) => crypto.createHash('sha256').update(String(timestamp) + String(n) + String(key) + String(body), 'utf8').digest('hex');
  const ts = String(NOW_SEC);
  const signature = sign(ts, nonce, ENCRYPT_KEY, rawBody);

  // 正常验签（字符串/数字时间戳、大小写签名）
  assert.deepEqual(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey: ENCRYPT_KEY, rawBody, signature, nowMs: NOW_MS }), { ok: true });
  assert.deepEqual(verifyFeishuSignature({ timestamp: NOW_SEC, nonce, encryptKey: ENCRYPT_KEY, rawBody, signature: signature.toUpperCase(), nowMs: NOW_MS }), { ok: true });
  // 边界：正好 ±300s 仍有效
  const edgeTs = String(NOW_SEC - 300);
  assert.deepEqual(verifyFeishuSignature({ timestamp: edgeTs, nonce, encryptKey: ENCRYPT_KEY, rawBody, signature: sign(edgeTs, nonce, ENCRYPT_KEY, rawBody), nowMs: NOW_MS, maxSkewSec: 300 }), { ok: true });
  // 时间戳过期（301s 外）与非法时间戳
  const oldTs = String(NOW_SEC - 301);
  assert.deepEqual(verifyFeishuSignature({ timestamp: oldTs, nonce, encryptKey: ENCRYPT_KEY, rawBody, signature: sign(oldTs, nonce, ENCRYPT_KEY, rawBody), nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.timestampExpired });
  assert.deepEqual(verifyFeishuSignature({ timestamp: String(NOW_SEC + 301), nonce, encryptKey: ENCRYPT_KEY, rawBody, signature: sign(String(NOW_SEC + 301), nonce, ENCRYPT_KEY, rawBody), nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.timestampExpired });
  assert.deepEqual(verifyFeishuSignature({ timestamp: '12.5', nonce, encryptKey: ENCRYPT_KEY, rawBody, signature, nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.timestampExpired });
  assert.deepEqual(verifyFeishuSignature({ timestamp: 'not-a-number', nonce, encryptKey: ENCRYPT_KEY, rawBody, signature, nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.timestampExpired });
  // 篡改拒绝
  assert.deepEqual(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey: ENCRYPT_KEY, rawBody: rawBody + ' ', signature, nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.signatureInvalid });
  assert.deepEqual(verifyFeishuSignature({ timestamp: ts, nonce: nonce + 'x', encryptKey: ENCRYPT_KEY, rawBody, signature, nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.signatureInvalid });
  assert.deepEqual(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey: 'enc_' + 'other01', rawBody, signature, nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.signatureInvalid });
  assert.deepEqual(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey: ENCRYPT_KEY, rawBody, signature: 'deadbeef', nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.signatureInvalid });
  assert.deepEqual(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey: ENCRYPT_KEY, rawBody, nowMs: NOW_MS }), { ok: false, code: FEISHU_CODES.signatureInvalid });
  assert.deepEqual(verifyFeishuSignature(), { ok: false, code: FEISHU_CODES.signatureInvalid });

  // AES-256-CBC 加解密闭环
  const eventPayload = { schema: '2.0', header: { event_type: 'im.message.receive_v1' }, event: { probeText: 'NEVER_ECHO_ME', message: { chat_type: 'p2p' } } };
  const encrypted = encryptFeishuRaw(JSON.stringify(eventPayload), ENCRYPT_KEY);
  const decrypted = decryptFeishuEvent(encrypted, ENCRYPT_KEY);
  assert.equal(decrypted.ok, true);
  assert.deepEqual(decrypted.payload, eventPayload);
  // 错误密钥 / 非 JSON / 非法输入统一降级，不回显密钥或部分明文
  const wrongKeyRes = decryptFeishuEvent(encrypted, 'enc_' + 'wrongkey02');
  assert.deepEqual(wrongKeyRes, { ok: false, code: FEISHU_CODES.decryptFailed });
  assert.ok(!JSON.stringify(wrongKeyRes).includes('NEVER_ECHO_ME') && !JSON.stringify(wrongKeyRes).includes(ENCRYPT_KEY));
  assert.deepEqual(decryptFeishuEvent(encryptFeishuRaw('这不是 JSON 明文', ENCRYPT_KEY), ENCRYPT_KEY), { ok: false, code: FEISHU_CODES.decryptFailed });
  assert.deepEqual(decryptFeishuEvent('', ENCRYPT_KEY), { ok: false, code: FEISHU_CODES.decryptFailed });
  assert.deepEqual(decryptFeishuEvent(encrypted, ''), { ok: false, code: FEISHU_CODES.decryptFailed });
  assert.deepEqual(decryptFeishuEvent(null, ENCRYPT_KEY), { ok: false, code: FEISHU_CODES.decryptFailed });
  assert.deepEqual(decryptFeishuEvent(Buffer.from('tiny-bytes').toString('base64'), ENCRYPT_KEY), { ok: false, code: FEISHU_CODES.decryptFailed });

  // URL 握手
  const challenge = 'chal-' + 'abc123';
  assert.deepEqual(handleFeishuChallenge({ type: 'url_verification', challenge, token: VERIFY_TOKEN }, VERIFY_TOKEN), { ok: true, challenge });
  assert.deepEqual(handleFeishuChallenge({ type: 'url_verification', challenge, token: 'tok_' + 'wrong01' }, VERIFY_TOKEN), { ok: false, code: FEISHU_CODES.challengeInvalid });
  assert.deepEqual(handleFeishuChallenge({ type: 'url_verification', challenge, token: '' }, VERIFY_TOKEN), { ok: false, code: FEISHU_CODES.challengeInvalid });
  assert.deepEqual(handleFeishuChallenge({ type: 'url_verification', challenge, token: VERIFY_TOKEN }, ''), { ok: false, code: FEISHU_CODES.challengeInvalid });
  assert.deepEqual(handleFeishuChallenge({ type: 'event', challenge, token: VERIFY_TOKEN }, VERIFY_TOKEN), { ok: false, code: FEISHU_CODES.challengeInvalid });
  assert.deepEqual(handleFeishuChallenge({ type: 'url_verification', challenge: 123, token: VERIFY_TOKEN }, VERIFY_TOKEN), { ok: false, code: FEISHU_CODES.challengeInvalid });
  assert.deepEqual(handleFeishuChallenge(null, VERIFY_TOKEN), { ok: false, code: FEISHU_CODES.challengeInvalid });
});

// ---------- 8. 入站事件标准化 + 白名单 ----------
test('8. normalizeFeishuInbound：两种官方事件解析 + 严格白名单', () => {
  const msgEvent = (overrides = {}) => ({
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1', create_time: String(NOW_MS) },
    event: {
      sender: { sender_id: { open_id: ALLOW_USER } },
      message: {
        message_id: 'om_' + 'msg0001',
        chat_id: P2P_CHAT,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '你好\u0007 飞书' }),
        ...(overrides.message || {}),
      },
      ...(overrides.event || {}),
    },
  });

  const p2p = normalizeFeishuInbound(msgEvent(), { allowUsers: [ALLOW_USER] });
  assert.equal(p2p.ok, true);
  assert.deepEqual({ ...p2p.event }, {
    channel: 'feishu', kind: 'message', chatType: 'private', chatId: P2P_CHAT, senderId: ALLOW_USER,
    messageId: 'om_' + 'msg0001', text: '你好 飞书', action: null, at: NOW_MS,
  });
  assert.ok(Object.isFrozen(p2p.event));

  // 空白名单默认全拒；私聊只认 allowUsers
  assert.deepEqual(normalizeFeishuInbound(msgEvent()), { ok: false, code: FEISHU_CODES.targetBlocked });
  assert.deepEqual(normalizeFeishuInbound(msgEvent(), { allowChats: [P2P_CHAT] }), { ok: false, code: FEISHU_CODES.targetBlocked });
  assert.deepEqual(normalizeFeishuInbound(msgEvent(), { allowUsers: [OTHER_USER] }), { ok: false, code: FEISHU_CODES.targetBlocked });

  // 群聊：只认 allowChats（发送者可不在 allowUsers）
  const group = normalizeFeishuInbound(
    msgEvent({ message: { chat_id: ALLOW_CHAT, chat_type: 'group' }, event: { sender: { sender_id: { open_id: OTHER_USER } } } }),
    { allowChats: [ALLOW_CHAT] },
  );
  assert.equal(group.ok, true);
  assert.equal(group.event.chatType, 'group');
  assert.equal(group.event.chatId, ALLOW_CHAT);
  assert.equal(group.event.senderId, OTHER_USER);
  assert.deepEqual(normalizeFeishuInbound(msgEvent({ message: { chat_id: ALLOW_CHAT, chat_type: 'group' } }), { allowUsers: [ALLOW_USER] }), { ok: false, code: FEISHU_CODES.targetBlocked });
  assert.deepEqual(normalizeFeishuInbound(msgEvent({ message: { chat_id: ALLOW_CHAT, chat_type: 'group' } }), { allowChats: [OTHER_CHAT] }), { ok: false, code: FEISHU_CODES.targetBlocked });

  // 审批卡片回调：approve / reject
  const cardEvent = (value = { action: 'approve', proposalId: 'p-' + '0001', revision: 'r1' }, ctx = { open_chat_id: P2P_CHAT, chat_type: 'p2p' }) => ({
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: ALLOW_USER },
      action: { value },
      context: ctx,
    },
  });
  const approved = normalizeFeishuInbound(cardEvent(), { allowUsers: [ALLOW_USER] });
  assert.equal(approved.ok, true);
  assert.equal(approved.event.kind, 'card_action');
  assert.equal(approved.event.chatType, 'private');
  assert.equal(approved.event.chatId, P2P_CHAT);
  assert.equal(approved.event.senderId, ALLOW_USER);
  assert.deepEqual({ ...approved.event.action }, { action: 'approve', proposalId: 'p-' + '0001', revision: 'r1' });
  assert.ok(Object.isFrozen(approved.event.action));

  const rejected = normalizeFeishuInbound(cardEvent({ action: 'reject', proposalId: 'p-' + '0002', revision: 'r2' }), { allowUsers: [ALLOW_USER] });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.event.action.action, 'reject');

  // 群卡片回调：chat_type 缺省视为 group，查 allowChats
  const groupCard = normalizeFeishuInbound(cardEvent({ action: 'approve', proposalId: 'p-' + '0003', revision: 'r3' }, { open_chat_id: ALLOW_CHAT }), { allowChats: [ALLOW_CHAT] });
  assert.equal(groupCard.ok, true);
  assert.equal(groupCard.event.chatType, 'group');
  assert.equal(groupCard.event.chatId, ALLOW_CHAT);

  // 白名单拒绝
  assert.deepEqual(normalizeFeishuInbound(cardEvent()), { ok: false, code: FEISHU_CODES.targetBlocked });
  assert.deepEqual(normalizeFeishuInbound(cardEvent(), { allowUsers: [OTHER_USER] }), { ok: false, code: FEISHU_CODES.targetBlocked });

  // 非法动作 / 缺字段 / 未知事件 / 非对象
  assert.deepEqual(normalizeFeishuInbound(cardEvent({ action: 'delete', proposalId: 'p-1', revision: 'r-1' }), { allowUsers: [ALLOW_USER] }), { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent });
  assert.deepEqual(normalizeFeishuInbound(cardEvent({ action: 'approve', proposalId: '', revision: 'r-1' }), { allowUsers: [ALLOW_USER] }), { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent });
  assert.deepEqual(normalizeFeishuInbound({ header: { event_type: 'im.chat.updated' }, event: {} }), { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent });
  assert.deepEqual(normalizeFeishuInbound(null), { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent });
  assert.deepEqual(normalizeFeishuInbound({ header: { event_type: 'im.message.receive_v1' }, event: {} }), { ok: false, code: CHANNEL_ERROR_CODES.invalidEvent });
});

// ---------- 9a. mock 全链路：token 缓存 / 发送 / 幂等 / 审批卡 / 零凭据 ----------
test('9a. 本机 mock 飞书全链路：token 缓存复用、文本/回复/审批卡发送、dedupe 幂等与 status 零凭据', async () => {
  const mock = createFeishuMock();
  const port = await listen(mock.server);
  try {
    const adapter = createFeishuAdapter({
      enabled: true, dryRun: false, outboundArmed: true,
      baseUrl: 'http://127.0.0.1:' + port,
      allowUsers: [ALLOW_USER], allowChats: [ALLOW_CHAT],
      appId: APP_ID, appSecret: APP_SECRET, dailyLimit: 10,
    });
    assert.equal(adapter.status().baseUrlKind, 'loopback');
    assert.equal(adapter.status().configured, true);

    const first = await adapter.sendText({ targetId: ALLOW_USER, text: '第一条消息' });
    assert.equal(first.ok, true);
    assert.equal(first.dryRun, false);
    assert.equal(first.channel, 'feishu');
    assert.equal(first.messageId, 'om_1');
    assert.equal(mock.state.tokenCalls, 1);
    assert.equal(mock.state.messageCalls, 1);
    assert.deepEqual(mock.state.tokenBody, { app_id: APP_ID, app_secret: APP_SECRET });
    const firstReq = mock.state.requests.find(r => r.path === '/open-apis/im/v1/messages');
    assert.equal(firstReq.search, '?receive_id_type=open_id');
    assert.equal(firstReq.headers.authorization, 'Bearer ' + TOKEN);
    assert.deepEqual(JSON.parse(firstReq.body), { receive_id: ALLOW_USER, msg_type: 'text', content: JSON.stringify({ text: '第一条消息' }) });

    const second = await adapter.sendText({ targetId: ALLOW_USER, text: '第二条消息' });
    assert.equal(second.ok, true);
    assert.equal(second.messageId, 'om_2');
    assert.equal(mock.state.tokenCalls, 1, 'tenant_access_token 必须缓存复用');
    assert.equal(mock.state.messageCalls, 2);

    const dedupeKey = 'dedupe-' + 'k1';
    const third = await adapter.sendText({ targetId: ALLOW_USER, text: '第三条消息', dedupeKey });
    assert.equal(third.ok, true);
    assert.equal(third.messageId, 'om_3');
    const dup = await adapter.sendText({ targetId: ALLOW_USER, text: '第三条消息', dedupeKey });
    assert.deepEqual(dup, { ok: true, deduplicated: true, channel: 'feishu', messageId: 'om_3', receiveIdType: 'open_id', targetId: ALLOW_USER });
    assert.equal(mock.state.messageCalls, 3, 'dedupeKey 命中不得重发');

    const parentId = 'om_' + 'parent01';
    const reply = await adapter.sendText({ targetId: ALLOW_USER, text: '回复消息', replyToMessageId: parentId });
    assert.equal(reply.ok, true);
    assert.equal(reply.messageId, 'om_4');
    const replyReq = mock.state.requests.find(r => r.path === '/open-apis/im/v1/messages/' + parentId + '/reply');
    assert.ok(replyReq, '带 replyToMessageId 应走 reply 端点');
    assert.deepEqual(JSON.parse(replyReq.body), { msg_type: 'text', content: JSON.stringify({ text: '回复消息' }) });

    const cardRes = await adapter.sendApprovalCard({
      targetId: ALLOW_CHAT, receiveIdType: 'chat_id', dedupeKey: 'dedupe-' + 'card01',
      proposal: { proposalId: 'p-' + '0001', revision: 'r1', title: '同步 2 条日程', summary: '确认后写入本地日历', cautions: ['仅影响所选日历'], expiresText: '10 分钟内有效' },
    });
    assert.equal(cardRes.ok, true);
    assert.equal(cardRes.messageId, 'om_5');
    assert.equal(mock.state.messageCalls, 5);
    const cardReq = mock.state.requests.filter(r => r.path === '/open-apis/im/v1/messages').pop();
    assert.equal(cardReq.search, '?receive_id_type=chat_id');
    const cardBody = JSON.parse(cardReq.body);
    assert.equal(cardBody.receive_id, ALLOW_CHAT);
    assert.equal(cardBody.msg_type, 'interactive');
    const sentCard = JSON.parse(cardBody.content);
    assert.equal(sentCard.schema, '2.0');
    assert.equal(sentCard.body.elements.filter(el => el.tag === 'button').length, 2);
    assert.ok(!cardBody.content.includes(APP_SECRET) && !cardBody.content.includes(TOKEN) && !cardBody.content.includes(APP_ID));

    const st = adapter.status();
    assert.deepEqual(Object.keys(st).sort(), ['allowChatsCount', 'allowRealEndpoint', 'allowUsersCount', 'baseUrlKind', 'configured', 'dailyLimit', 'dailyUsed', 'dryRun', 'enabled', 'id', 'ok', 'outboundArmed'].sort());
    assert.equal(st.dailyUsed, 5);
    assert.equal(st.dailyLimit, 10);
    assert.equal(st.allowChatsCount, 1);
    assert.equal(st.allowUsersCount, 1);
    assert.equal(st.baseUrlKind, 'loopback');
    const stJson = JSON.stringify(st) + JSON.stringify(adapter.health());
    assert.ok(!stJson.includes(APP_SECRET) && !stJson.includes(APP_ID) && !stJson.includes(TOKEN), 'status/health 零凭据回显');
  } finally {
    await closeMock(mock);
  }
});

// ---------- 9b. 超时 → uncertain 锁 ----------
test('9b. 发送超时转 uncertain 硬锁：绝不自动重试', async () => {
  const mock = createFeishuMock({ hangSendMs: 3000 });
  const port = await listen(mock.server);
  try {
    const adapter = createFeishuAdapter({
      enabled: true, dryRun: false, outboundArmed: true,
      baseUrl: 'http://127.0.0.1:' + port,
      allowUsers: [ALLOW_USER], appId: APP_ID, appSecret: APP_SECRET, timeoutMs: 150,
    });
    const key = 'dedupe-' + 'timeout01';
    const started = Date.now();
    const first = await adapter.sendText({ targetId: ALLOW_USER, text: '会超时的消息', dedupeKey: key });
    const elapsed = Date.now() - started;
    assert.equal(first.ok, false);
    assert.equal(first.code, FEISHU_CODES.timeout);
    assert.equal(first.uncertain, true);
    assert.ok(elapsed < 2000, '应受 timeoutMs 控制快速返回，实际 ' + elapsed + 'ms');
    assert.equal(mock.state.tokenCalls, 1);
    assert.equal(mock.state.messageCalls, 1);
    assert.equal(adapter.status().dailyUsed, 0);

    const retry = await adapter.sendText({ targetId: ALLOW_USER, text: '会超时的消息', dedupeKey: key });
    assert.deepEqual(retry, { ok: false, code: FEISHU_CODES.uncertainLocked });
    assert.equal(mock.state.messageCalls, 1, 'uncertain 锁后绝不重发');
    assert.equal(adapter.status().dailyUsed, 0);
  } finally {
    await closeMock(mock);
  }
});

// ---------- 9c. 日配额 ----------
test('9c. 日配额：达到 dailyLimit 后拦截且不再触网', async () => {
  const mock = createFeishuMock();
  const port = await listen(mock.server);
  try {
    const adapter = createFeishuAdapter({
      enabled: true, dryRun: false, outboundArmed: true,
      baseUrl: 'http://127.0.0.1:' + port,
      allowUsers: [ALLOW_USER], appId: APP_ID, appSecret: APP_SECRET, dailyLimit: 2,
    });
    assert.equal((await adapter.sendText({ targetId: ALLOW_USER, text: '第 1 条' })).ok, true);
    assert.equal((await adapter.sendText({ targetId: ALLOW_USER, text: '第 2 条' })).ok, true);
    assert.equal(adapter.status().dailyUsed, 2);
    assert.equal(mock.state.messageCalls, 2);
    const over = await adapter.sendText({ targetId: ALLOW_USER, text: '第 3 条' });
    assert.deepEqual(over, { ok: false, code: FEISHU_CODES.dailyLimit });
    assert.equal(mock.state.messageCalls, 2, '配额拦截后不得再触网');
    // 配置夹取
    assert.equal(createFeishuAdapter({ dailyLimit: 9999 }).status().dailyLimit, 500);
    assert.equal(createFeishuAdapter({ dailyLimit: 0 }).status().dailyLimit, 1);
    assert.equal(createFeishuAdapter({}).status().dailyLimit, 30);
    assert.equal(createFeishuAdapter({ timeoutMs: 1 }).status().ok, true);
  } finally {
    await closeMock(mock);
  }
});

// ---------- 9d. 网络不可达 → httpFailed + uncertain 锁 ----------
test('9d. 网络不可达（连接被拒）转 uncertain 锁：绝不自动重试', async () => {
  const probe = http.createServer();
  const closedPort = await listen(probe);
  await new Promise(resolve => probe.close(() => resolve()));
  const adapter = createFeishuAdapter({
    enabled: true, dryRun: false, outboundArmed: true,
    baseUrl: 'http://127.0.0.1:' + closedPort,
    allowUsers: [ALLOW_USER], appId: APP_ID, appSecret: APP_SECRET, timeoutMs: 2000,
  });
  const key = 'dedupe-' + 'netfail01';
  const first = await adapter.sendText({ targetId: ALLOW_USER, text: '断网消息', dedupeKey: key });
  assert.equal(first.ok, false);
  assert.equal(first.code, FEISHU_CODES.httpFailed);
  assert.equal(first.uncertain, true);
  const second = await adapter.sendText({ targetId: ALLOW_USER, text: '断网消息', dedupeKey: key });
  assert.deepEqual(second, { ok: false, code: FEISHU_CODES.uncertainLocked });
  assert.equal(adapter.status().dailyUsed, 0);
});

// ---------- 9e. 凭据被拒且不回显任何密钥 ----------
test('9e. 凭据被拒（token 接口返回错误码）不回显任何密钥', async () => {
  const mock = createFeishuMock({ tokenErrorCode: 10003 });
  const port = await listen(mock.server);
  try {
    const adapter = createFeishuAdapter({
      enabled: true, dryRun: false, outboundArmed: true,
      baseUrl: 'http://127.0.0.1:' + port,
      allowUsers: [ALLOW_USER], appId: APP_ID, appSecret: APP_SECRET,
    });
    const res = await adapter.sendText({ targetId: ALLOW_USER, text: '凭据错误测试', dedupeKey: 'dedupe-' + 'badcred01' });
    assert.deepEqual(res, { ok: false, code: FEISHU_CODES.invalidCredentials });
    assert.equal(mock.state.tokenCalls, 1);
    assert.equal(mock.state.messageCalls, 0);
    assert.ok(!JSON.stringify(res).includes(APP_SECRET) && !JSON.stringify(res).includes(APP_ID));
    assert.ok(!JSON.stringify(adapter.status()).includes(APP_SECRET));
  } finally {
    await closeMock(mock);
  }
});
