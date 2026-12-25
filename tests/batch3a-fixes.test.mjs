// Batch 3A 五处数据真实性与安全头小修的针对性断言（qoder_qa_06/07/08）。
// 全部离线：临时 SQLite / 临时账本文件 / 夹具控制台（假网关），不发 QQ、不碰生产 state。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PersonDossier } from '../services/social/person-dossier.js';
import { createTokenLedger } from '../services/social/token-ledger.js';
import { DEFAULT_PRICE_TABLE } from '../services/social/model-prices.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { evaluateConsoleGate, CONSOLE_SECURITY_HEADERS } from '../console/auth.js';
import { handleLiveRequest } from '../console/live.js';
import { LIVE_ASSET_NAMES } from '../console/policy.js';
import { bridgeHarness } from './bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'fixture-token-0123456789';
const PORT = 3100;

// ── 1. person-dossier：数值 scores（0–100）与中文 axes 并存 ─────────────────
test('person-dossier _relationshipView 增发数值 scores，axes 中文词向后兼容', () => {
  const fake = { ownerQQ: '', stageLabel: () => '阶段', _recentRelationChange: () => null, _openItems: () => [] };
  const relation = { rows: [{ user_id: 'u1', stage: 2, affection: 82.4, trust: -5, familiarity: 140, rapport: null, interaction_count: 3, last_interaction_at: 10 }], qqs: [] };
  const view = PersonDossier.prototype._relationshipView.call(fake, relation, 'person:abcd1234', 'group:1', { kind: 'console' }, true);
  assert.deepEqual(view.scores, { affection: 82, trust: 0, familiarity: 100, rapport: 0 }, '四轴数值取整并夹在 0–100');
  assert.equal(typeof view.axes.affection, 'string', '中文 axes 词保留');
  assert.equal(typeof view.axes.trust, 'string');
  const empty = PersonDossier.prototype._relationshipView.call(fake, { rows: [], qqs: [] }, 'person:abcd1234', 'group:1', {}, true);
  assert.equal(empty.scores, null, '无关系行时 scores 与 axes 同为 null');
  assert.equal(empty.axes, null);
});

// ── 2. token-ledger：未归属桶键短哈希 + nowTier 不误报 estimated ────────────
test('token-ledger 未归属会话桶键不撞名且可打开明细；nowTier 用 fallbackModel 不再 estimated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b3a-ledger-'));
  try {
    const file = path.join(dir, 'usage.jsonl');
    const at = Date.parse('2026-03-02T20:00:00+08:00'); // 周一 20:00 空闲档，钉死峰谷
    const ledger = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE, resolveKey: () => undefined, now: () => at });
    const ev = (sid, input) => ({ sessionId: sid, event: { seq: 1, time: at, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: input, outputTokens: 10, cacheReadTokens: 0 } } } });
    // 两个前 8 字符完全相同的未归属会话：旧 sid.slice(0,8) 会撞成一个桶
    ledger.ingestEvent(ev('abcdefgh-1111-0000-0000-000000000001', 1000));
    ledger.ingestEvent(ev('abcdefgh-2222-0000-0000-000000000002', 2000));
    const sum = ledger.summary();
    const unattributed = sum.conversations.filter(c => String(c.key).startsWith('未归属:'));
    assert.equal(unattributed.length, 2, '前缀相同的两个未归属会话不得合并成一个桶');
    for (const c of unattributed) {
      assert.match(c.key, /^未归属:[0-9a-f]{8}$/, '桶键用短哈希而非 sid 前缀');
      const conv = ledger.conversation(c.key);
      assert.ok(conv, '汇总里的未归属桶键必须能打开单会话明细');
      assert.equal(conv.key, c.key);
      assert.equal(conv.turns.length, 1);
    }
    assert.equal(sum.nowTier.estimated, false, 'nowTier 传 fallbackModel 后不再误报「没有该模型价目」');
    assert.equal(sum.nowTier.model, DEFAULT_PRICE_TABLE.fallbackModel);
    assert.equal(sum.nowTier.tier, 'off');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── 3. outbox：终态 sent/dead/cancelled 清 next_attempt_at ─────────────────
test('outbox 终态清空 next_attempt_at（sent/dead/discard/提醒取消/分享退役）', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const now = Date.now();
  const past = now - 5 * 86400000; // 「下次 5 天前」的脏值
  const future = now + 86400000;

  // sent：历史退避留下过去的 next_attempt_at，重试成功后必须清空
  const okBox = new Outbox({ db, deliver: async () => ({ ok: true }), logger: () => {} });
  const sentRow = okBox.enqueue({ key: 'group:1', kind: 'text', payload: { text: 'a' }, dedupeKey: 'b3a-sent' });
  db.run('UPDATE outbox SET next_attempt_at=? WHERE id=?', past, sentRow.id);
  assert.equal(await okBox.dispatchRetry(sentRow.id), 'sent');
  assert.equal(okBox.get(sentRow.id).nextAttemptAt, null, 'sent 行不得残留「下次重试」时间');

  // dead：永久失败同样清空
  const deadBox = new Outbox({ db, deliver: async () => { throw Object.assign(new Error('永久错误'), { permanent: true }); }, logger: () => {} });
  const deadRow = deadBox.enqueue({ key: 'group:1', kind: 'text', payload: { text: 'b' }, dedupeKey: 'b3a-dead' });
  db.run('UPDATE outbox SET next_attempt_at=? WHERE id=?', past, deadRow.id);
  assert.equal(await deadBox.dispatchRetry(deadRow.id), 'dead');
  assert.equal(deadBox.get(deadRow.id).nextAttemptAt, null, 'dead 行不得残留「下次重试」时间');

  // discard：人工丢弃 pending（含未来退避值）→ cancelled 清空
  const cancelBox = new Outbox({ db, deliver: async () => ({ ok: true }), logger: () => {} });
  const discardRow = cancelBox.enqueue({ key: 'group:1', kind: 'text', payload: { text: 'c' }, dedupeKey: 'b3a-discard' });
  db.run('UPDATE outbox SET next_attempt_at=? WHERE id=?', future, discardRow.id);
  assert.equal(cancelBox.discard(discardRow.id), true);
  const discarded = cancelBox.get(discardRow.id);
  assert.equal(discarded.state, 'cancelled');
  assert.equal(discarded.nextAttemptAt, null, 'cancelled 行不得残留「下次重试」时间');

  // 提醒取消（静态入口）
  const reminderRow = cancelBox.enqueue({ key: 'private:2', kind: 'text', payload: { text: 'd' }, dedupeKey: 'reminder:b3a' });
  db.run('UPDATE outbox SET next_attempt_at=? WHERE id=?', future, reminderRow.id);
  Outbox.cancelReminder(db, 'b3a', null, now);
  const reminder = cancelBox.get(reminderRow.id);
  assert.equal(reminder.state, 'cancelled');
  assert.equal(reminder.nextAttemptAt, null, '提醒取消后不得残留「下次重试」时间');

  // 分享退役（静态入口，UUID 用官方白名单占位）
  const shareId = '11111111-2222-3333-4444-555555555555';
  const shareRow = cancelBox.enqueue({ key: 'group:1', kind: 'share', payload: { text: 'e' }, dedupeKey: 'share-delivery:' + shareId + ':part1' });
  db.run('UPDATE outbox SET next_attempt_at=? WHERE id=?', future, shareRow.id);
  assert.equal(Outbox.retireShare(db, 'group:1', shareId, '', now), true);
  const share = cancelBox.get(shareRow.id);
  assert.equal(share.state, 'cancelled');
  assert.equal(share.nextAttemptAt, null, '分享退役后不得残留「下次重试」时间');
});

// ── 4. /api/status：consoleAuthEnabled 反映实效鉴权 ────────────────────────
test('/api/status consoleAuthEnabled=authRequired：lanAccess 强制令牌时为 true 且与 401 一致', async () => {
  const h = await bridgeHarness({ config: { consoleToken: TOKEN, consoleLanAccess: true, consoleAuth: { enabled: false } } });
  const server = h.startConsoleServer();
  try {
    await new Promise((resolve, reject) => {
      if (server.listening) { resolve(); return; }
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { 'x-console-token': TOKEN } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.consoleAuthEnabled, true, 'consoleAuth.enabled=false 但 lanAccess 强制鉴权时，状态必须报 true');
    assert.equal(body.consoleAuthConfigured, false, '配置面与动面分开报告');
    assert.equal(body.consoleLanAccess, true);
    const anon = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(anon.status, 401, '无令牌仍被强制 401，与 consoleAuthEnabled=true 不再矛盾');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

// ── 5a. auth.js：CSP 增补 + Permissions-Policy + token 优先级 ──────────────
test('CONSOLE_SECURITY_HEADERS 增补 base-uri/form-action/frame-ancestors/object-src 与 Permissions-Policy', () => {
  const csp = CONSOLE_SECURITY_HEADERS['Content-Security-Policy'];
  assert.match(csp, /base-uri 'self'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /default-src 'self'/, '原有指令保留');
  assert.equal(CONSOLE_SECURITY_HEADERS['Permissions-Policy'], 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()');
});

test('evaluateConsoleGate：空 ?token= 不遮蔽合法 header；API 优先 header、query 仅兼容回退；壳入口保留 query', () => {
  const base = (over = {}) => ({
    method: 'GET',
    headers: { host: `127.0.0.1:${PORT}` },
    pathname: '/api/status',
    searchParams: new URLSearchParams(),
    boundPort: PORT,
    consoleToken: TOKEN,
    authRequired: true,
    isLiveAgentToken: () => false,
    ...over
  });
  const withHeader = { host: `127.0.0.1:${PORT}`, 'x-console-token': TOKEN };
  // 空 ?token= + 合法 header：旧 ?? 逻辑会被空串遮蔽成 401
  assert.equal(evaluateConsoleGate(base({ headers: withHeader, searchParams: new URLSearchParams('token=') })).action, 'continue');
  // API：错误 query + 合法 header → header 优先放行
  assert.equal(evaluateConsoleGate(base({ headers: withHeader, searchParams: new URLSearchParams('token=wrong-token') })).action, 'continue');
  // API：仅合法 query（无 header）→ 兼容回退仍放行（现有测试与旧链接依赖）
  assert.equal(evaluateConsoleGate(base({ searchParams: new URLSearchParams('token=' + TOKEN) })).action, 'continue');
  // API：两边都错 → 401
  assert.equal(evaluateConsoleGate(base({ headers: { host: `127.0.0.1:${PORT}`, 'x-console-token': 'wrong' }, searchParams: new URLSearchParams('token=wrong') })).status, 401);
  // 无任何令牌 → 401
  assert.equal(evaluateConsoleGate(base()).status, 401);
  // 壳入口（/、/live、/mobile、/app）保留 query token 引导
  for (const pathname of ['/', '/live', '/mobile', '/app']) {
    assert.equal(evaluateConsoleGate(base({ pathname, searchParams: new URLSearchParams('token=' + TOKEN) })).action, 'continue', pathname);
  }
});

// ── 5b. live.js：/live-assets 与 SSE 只留一个 Cache-Control ────────────────
test('handleLiveRequest：live-assets 与 SSE 响应头不再出现双 Cache-Control', () => {
  const capture = () => {
    const calls = [];
    return { calls, writeHead(status, headers) { calls.push({ status, headers }); }, end() {}, write() {}, on() {} };
  };
  const assetName = [...LIVE_ASSET_NAMES][0];
  const assetRes = capture();
  const handled = handleLiveRequest({
    req: { method: 'GET', on() {} }, res: assetRes,
    url: { pathname: '/live-assets/' + assetName }, root: ROOT,
    headers: CONSOLE_SECURITY_HEADERS, snapshot: () => ({}), sendJson: () => {}
  });
  assert.equal(handled, true);
  const ah = assetRes.calls[0].headers;
  const assetCc = Object.keys(ah).filter(k => k.toLowerCase() === 'cache-control');
  assert.equal(assetCc.length, 1, 'live-assets 只允许一个 Cache-Control 头');
  assert.equal(ah[assetCc[0]], 'public, max-age=86400');
  assert.equal(ah['Content-Security-Policy'], CONSOLE_SECURITY_HEADERS['Content-Security-Policy'], '其余安全头保留');
  assert.equal(ah['Permissions-Policy'], CONSOLE_SECURITY_HEADERS['Permissions-Policy']);

  const events = {};
  const streamRes = capture();
  handleLiveRequest({
    req: { method: 'GET', on(ev, fn) { events[ev] = fn; } }, res: streamRes,
    url: { pathname: '/api/live/stream' }, root: ROOT,
    headers: CONSOLE_SECURITY_HEADERS, snapshot: () => ({ ok: true }), sendJson: () => {}
  });
  const sh = streamRes.calls[0].headers;
  const streamCc = Object.keys(sh).filter(k => k.toLowerCase() === 'cache-control');
  assert.equal(streamCc.length, 1, 'SSE 只允许一个 Cache-Control 头');
  assert.equal(sh[streamCc[0]], 'no-cache, no-transform');
  assert.equal(sh['Content-Security-Policy'], CONSOLE_SECURITY_HEADERS['Content-Security-Policy']);
  events.close?.(); // 清理 SSE 定时器，避免测试进程挂住
});