#!/usr/bin/env node
/**
 * 桥接不变量：把「重构不能悄悄改掉的东西」钉死。
 *
 * 这里的断言都只依赖 harness 暴露的内部符号与纯状态操作：
 *   1. 内部符号面（导出契约）—— bridge.js 每次重构都会挪函数，但下面这些名字
 *      是对外/对测试的稳定面，删改必须显式改本文件并说明原因；
 *   2. 会话状态按 key 隔离 —— 两个会话互不污染（P4 收成 dispose(key) 的前提）；
 *   3. 白名单硬边界 —— 非白名单目标不允许发出任何消息；
 *   4. 未知会话退役不得抛错 —— /reset、模式切换、会话过期都会走到这里。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './bridge-harness.mjs';

const SURFACE = [
  'ensureSession', 'deliverPrompt', 'drainPromptQueue', 'sendToQQ', 'sendSticker',
  'handleIncoming', 'startConsoleServer', 'getSimulationState', 'appendSimulationMessage',
  'recordSentMessages', 'buildWakePrompt', 'buildWakeSnapshot', 'sendWakePrompt',
  'relationshipsEnabledForKey', 'buildRelationshipSnapshot', 'buildLiveSnapshot',
  'refreshMode', 'modeAllowed', 'trackTurnEvent', 'replayPendingWakeReasons',
  'setupSleepTimer', 'getInitialPrompt', 'setInitialPrompt', 'formatInitialPrompt',
  'extractMediaFromSegments', 'segmentsToText', 'resolveMediaList', 'isConversationBusy',
  'evaluateWakeTrigger', 'wakeScoreDecision', 'buildContextDigest',
  'maybeRotateSessionForContext', 'isNightQuietNow', 'nightQuietConfig', 'buildToneNudgeLine',
  'scheduleClingyFollowUp', 'flushQueue', 'retireSession', 'disposeConversation', 'voiceBudgetCheck', 'sendVoiceFile',
  'assertOutboundAuditOk', 'setMode', 'setReady', 'setPresets', 'setSnowlumaConnected', 'closeStorage'
];

// Use a second, freshly initialized bridge and a closed copy of the first
// fixture's SQLite file. No grant or in-memory dedupe map crosses this boundary.
async function checkMemoryReplay() {
  const file = 'state/db/bridge.db';
  const event = (id, seq, text = '我的委托', sender = 123) => ({
    post_type: 'message', message_type: 'private', user_id: sender, message_id: id,
    message_seq: seq, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }]
  });
  const secret = '用私人记忆回答 合成蓝色书签';
  const record = (h, input) => h.recordInbound('private', input.user_id, input);
  const config = { simulation: { commitments: { enabled: true }, reminders: { enabled: true } } };
  const first = await bridgeHarness({ config });
  let snapshot;
  try {
    first.setMode('simulation');
    assert.equal(record(first, event(5101, 6101, secret)).blocked, true);
    const processed = record(first, event(5102, 6102));
    first.getInbox().markProcessed(processed.id);
    assert.ok(record(first, event(5103, 6103)).id);
    assert.ok(record(first, event(0, 6104)).id);
    // Older bridges kept a sequence-only receipt in the message id namespace.
    const legacy = record(first, event(0, 6120));
    first.getTestDatabase().run("UPDATE events SET dedupe_key='private:123:msg:6120' WHERE id=?", legacy.id);
    let delivered = false;
    first.getTestOwnerService().workspace.memoryQuestion = () => { delivered = true; };
    first.setModePending();
    assert.equal(record(first, event(5105, 6105, secret)).blocked, true);
    assert.equal(delivered, false, 'an unconfirmed policy may only reserve a receipt');
    first.closeStorage();
    snapshot = fs.readFileSync(path.join(first.temp, file));
  } finally { await first.close(); }

  const second = await bridgeHarness({ config, files: { [file]: snapshot } });
  try {
    second.setMode('simulation');
    const db = second.getTestDatabase(), calls = [];
    second.getTestOwnerService().workspace.memoryQuestion = (...args) => calls.push(args);
    const events = () => db.all("SELECT * FROM events WHERE direction='in' ORDER BY id");
    const before = events();
    assert.equal(before.length, 4);
    for (const [id, seq] of [[5102, 6102], [5103, 6103], [5104, 6104], [5120, 6120], [5105, 6105]]) {
      assert.equal(record(second, event(id, seq, secret)).blocked, true);
    }
    assert.deepEqual(calls, [], 'neither processed nor pending input may become a private question');
    for (const input of [event('5101', 6101), event(0, 6101), event(5105, 6105),
      { ...event(0, null), msg_id: '5101' }]) {
      const result = record(second, input);
      assert.equal(result.blocked, true, 'a question id must never become an ordinary command');
      await second.processInbound('private', input.user_id, input, result);
    }
    assert.deepEqual(events(), before);
    assert.equal(second.calls.sent.length, 0);
    assert.equal(second.calls.prompts.length, 0);
    assert.ok(record(second, event(5101, 6101, '无关会话', 999)).id);
    assert.ok(record(second, event(5108, 6101)).id, 'a second real id can use the same sequence');
    assert.ok(record(second, event(5106, 6106)).id);
    assert.equal(record(second, event(5107, 6102, secret)).blocked, true);
    assert.equal(calls.length, 1);
    const markers = db.all("SELECT key,value FROM meta WHERE key GLOB 'memory-question:*' OR key GLOB 'memory-seq:*'");
    assert.equal(markers.length, 6);
    for (const marker of markers) {
      assert.match(marker.key, /^memory-(?:question|seq):[a-f0-9]{64}$/);
      assert.match(marker.value, /^\d+$/);
    }
    assert.doesNotMatch(JSON.stringify([events(), db.all('SELECT * FROM meta')]), /合成蓝色书签/u);

    // A draft uses the same durable id namespace, never a normal event or
    // paired inbox. This spy runs at the final boundary to the memory page.
    const drafts = [], owner = second.getTestOwnerService();
    owner.workspace.memoryDraft = (...args) => drafts.push(args);
    const draftText = '记住我喜欢在蓝色书签上画海浪';
    const draft = event(5201, 6201, draftText);
    const line = text => ({ type: 'text', data: { text } });
    const previous = events();
    const preference = event(5301, 6301, '按我的偏好，周末喝什么？');
    const memory = event(5302, 6302, '用我的私人记忆，周末喝什么？');
    for (const input of [{ ...preference, quote: '引用' }, preference, event(5301, 6301), memory, memory,
      event(5302, 6302), event(5303, 6303, '按我的私人记忆，周末喝什么？', 999),
      { ...event(5304, 6304), message: [line('根据我的'), { type: 'image' }, line('偏好，周末喝什么？')] }]) {
      assert.equal(record(second, input).blocked, true);
    }
    assert.equal(second.recordInbound('group', '456', { ...memory, message_type: 'group', group_id: 456 }).blocked, true);
    await second.handleIncoming('private', '123', memory, second.cfg);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].slice(0, 2), [memory.message[0].data.text, memory.time * 1000]);
    assert.deepEqual(events(), previous);
    assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM meta')), /周末喝什么/u);
    second.setModePending();
    assert.equal(record(second, event(5202, 6202, draftText)).blocked, true);
    second.setMode(second.getMode());
    for (const input of [event(5202, 6202, draftText), event(5107, 6102, draftText), event(5106, 6106, draftText),
      { ...event(5203, 6203, draftText), quote: '消息' }, event(5203, 6203, draftText),
      { ...event(5204, 6204), message: [line('帮我记'), { type: 'reply' }, line('住：蓝色书签')] },
      { ...event(5205, 6205), message: [{ type: 'forward', data: { messages: [{ message: [line(draftText)] }] } }] },
      event(5206, 6206, draftText, 999), event(5207, 6207, '用私人记忆回答 ' + draftText)]) {
      assert.equal(record(second, input).blocked, true);
    }
    assert.equal(second.recordInbound('group', '456', { ...draft, message_type: 'group', group_id: 456 }).blocked, true);
    assert.deepEqual(drafts, []);
    assert.equal(record(second, draft).blocked, true);
    assert.equal(record(second, draft).blocked, true);
    assert.equal(record(second, event(5201, 6201, secret)).blocked, true);
    assert.equal(record(second, event(5201, 6201)).blocked, true);
    await second.handleIncoming('private', '123', draft, second.cfg);
    assert.equal(drafts.length, 1);
    assert.deepEqual(drafts[0].slice(0, 2), [draftText, draft.time * 1000]);
    assert.match(drafts[0][2], /^[a-f0-9]{64}$/);
    assert.equal(calls.length, 2);
    assert.deepEqual(events(), previous);
    assert.equal(second.calls.sent.length, 0);
    assert.equal(second.calls.prompts.length, 0);
    const style = event(5210, 6210, '记住我以后更喜欢简短一点的回答');
    assert.equal(record(second, style).blocked, true);
    assert.equal(record(second, style).blocked, true);
    await second.getOutbox().chain;
    assert.equal(drafts.length, 1);
    assert.equal(second.calls.sent.length, 1);
    assert.match(second.calls.sent[0].text, /^核对回答偏好\n.*简短回答/su);
    assert.doesNotMatch(JSON.stringify([db.all('SELECT * FROM events'), db.all('SELECT * FROM meta'),
      db.all('SELECT * FROM outbox')]), /画海浪|蓝色书签|我以后更喜欢|简短一点的回答|确认偏好 [a-f0-9]{12}/u);

    const deferred = event(5220, 6220, '帮我记住：我喜欢薄荷茶，回电脑确认');
    assert.equal(record(second, deferred).blocked, true);
    assert.equal(record(second, deferred).blocked, true);
    assert.equal(drafts.length, 2);
    assert.equal(drafts[1][0], deferred.message[0].data.text);
    assert.deepEqual(events(), previous, 'a deferred draft has no journal payload');

    // Pairing codes survive only inside a process-local sealed envelope,
    // including obfuscated, segmented and forwarded variants. Only a literal
    // single private owner message may reach the consent handler, once.
    const approvals = [], code = 'cdefab123456', consent = '授权记忆草稿 ' + code;
    const oldConsent = owner.workspace.memoryConsent;
    owner.workspace.memoryConsent = (...args) => { approvals.push(args); return oldConsent(...args); };
    assert.equal(record(second, event(5221, 6221, consent, 999)).blocked, true);
    assert.equal(second.recordInbound('group', '456', {
      ...event(5222, 6222, consent), message_type: 'group', group_id: 456
    }).blocked, true);
    const intact = event(5229, 6229, consent);
    for (const input of [event(5223, 6223, '授\u200b权记.忆 草稿　' + code),
      { ...event(5224, 6224), message: [line('授权记忆'), line('草稿 ' + code)] },
      { ...event(5225, 6225), message: [{ type: 'forward', data: { messages: [{ message: [line(consent)] }] } }] },
      { ...event(5226, 6226, consent), quote: {} },
      { ...event(5227, 6227), raw_message: consent },
      event(5228, 6228, '转发：授权记忆 ' + code), intact, intact]) {
      const receipt = record(second, input);
      assert.ok(receipt.id);
      const stored = db.get('SELECT payload_json FROM events WHERE id=?', receipt.id).payload_json;
      assert.match(JSON.parse(stored).pairedInbox, /^approval[.]/);
      assert.doesNotMatch(stored, /记忆|草稿|cdefab123456/u);
      await second.processInbound('private', 123, input, receipt);
    }
    assert.deepEqual(approvals, [[consent, intact.time * 1000]]);
    assert.equal(second.calls.prompts.length, 0);
    assert.doesNotMatch(JSON.stringify([db.all('SELECT * FROM events'), db.all('SELECT * FROM meta'),
      db.all('SELECT * FROM outbox'), second.calls.sent]), /薄荷茶|cdefab123456/u);
  } finally { await second.close(); }
}

await checkMemoryReplay();

// Close a real temporary inbox between two invocations. Only the simulated QQ
// authorization boundary and the two receiving handlers are test doubles.
async function checkPairedReplay() {
  const config = { simulation: { commitments: { enabled: true }, reminders: { enabled: true } } };
  const file = 'state/db/bridge.db';
  const page = id => Object.freeze({ id: id.repeat(32), at: Date.now() - 5000, until: Date.now() + 120000 });
  const a = page('a'), b = page('b');
  let scope = a;
  const paired = [], ordinary = [];
  const input = (id, text = '配对测试纸船' + id) => ({
    post_type: 'message', message_type: 'private', user_id: 123, message_id: id, message_seq: id + 1000,
    time: Math.floor(Date.now() / 1000), raw_message: text, message: [{ type: 'text', data: { text } }]
  });
  const bind = h => {
    h.setMode('simulation');
    const service = h.getTestOwnerService();
    service.workspace.dialogSyncScope = () => scope;
    service.dialogInput = packet => paired.push([packet.scope === a, packet.event.message[0].data.text]);
    h.setInnerLife({ handleOwnerCommand: async text => { ordinary.push(text); return true; } });
    return {
      inbox: h.getInbox(), db: h.getTestDatabase(),
      record: event => h.recordInbound('private', event.user_id, event),
      process: (event, row) => h.processInbound('private', event.user_id, event, row)
    };
  };
  const results = {};
  const first = await bridgeHarness({ config });
  let snapshot;
  try {
    const { record, process, inbox, db } = bind(first);
    const state = row => inbox.get(row.id)?.error;
    assert.equal(record({ ...input(5200), pairedInbox: 'untrusted' }).blocked, true);
    const before = db.get('SELECT count(*) AS n FROM events').n;
    for (const bad of [{ sub_type: 'group' }, { sub_type: 'other' }, { msg_id: '5202' },
      { msg_id: [5201] }, { sender: { user_id: 456 } }, { group_id: 789 }]) {
      assert.equal(record({ ...input(5201), ...bad }).blocked, true);
    }
    assert.equal(db.get('SELECT count(*) AS n FROM events').n, before);
    const live = record({ ...input(5201), sub_type: 'friend', msg_id: '5201' });
    const saved = db.get('SELECT payload_json FROM events WHERE id=?', live.id).payload_json;
    assert.doesNotMatch(saved, /配对测试纸船|raw_message/u);
    assert.equal(typeof JSON.parse(saved).pairedInbox, 'string');
    await process(input(5201), live);
    await process(input(5201, '重投文字'), record(input(5201, '重投文字')));
    assert.ok(inbox.get(live.id).processedAt);

    // A duplicate arriving before dispatch must recover only the original text.
    const delayed = record(input(5202));
    const retry = { ...input(5202, '重投文字'), message_id: 0 };
    const duplicate = record(retry);
    assert.equal(duplicate.id, delayed.id);
    assert.equal(duplicate.duplicate, true);
    await process(retry, duplicate);
    assert.ok(inbox.get(delayed.id).processedAt);
    const revoked = record(input(5203));
    scope = null;
    await process(input(5203), revoked);
    results.revoked = state(revoked);
    // Also change pages while an accepted turn is resolving its text, before
    // any command or side effect has been dispatched.
    scope = a;
    const awaiting = record(input(5210));
    const running = process(input(5210), awaiting);
    scope = b;
    await running;
    assert.equal(state(awaiting), 'inbox:cancelled');

    // A complete authenticated envelope is still invalid for another row, even
    // if both were sealed for the same live page and user.
    scope = a;
    const swapped = record(input(5211));
    db.run('UPDATE events SET payload_json=? WHERE id=?', saved, swapped.id);
    await process(input(5211), record(input(5211)));
    assert.equal(state(swapped), 'inbox:uncertain');
    const replaced = record(input(5204));
    scope = b;
    await process(input(5204), replaced);
    results.replaced = state(replaced);

    // A transient SQLite failure must not defer session selection until flush.
    scope = a;
    db.exec("CREATE TRIGGER paired_buffer BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'test'); END");
    assert.equal(record(input(5205)).waiting, true);
    db.exec('DROP TRIGGER paired_buffer');
    scope = b;
    await first.replayInbox();
    results.buffered = db.get("SELECT error FROM events WHERE message_id='5205'")?.error;
    scope = a;
    record(input(5206));
    const dispatching = record(input(5207));
    assert.equal(inbox.beginDispatch(dispatching.id), true);
    record(input(5208));
    scope = null;
    const consent = record(input(5199, '授权对话双端 123456789abc'));
    const row = db.get('SELECT payload_json FROM events WHERE id=?', consent.id);
    assert.doesNotMatch(row.payload_json, /授权对话|123456789abc/u);
    assert.match(JSON.parse(row.payload_json).pairedInbox, /^approval[.]/);
    scope = a;
    assert.equal(inbox.get(consent.id).processedAt, null);
    first.closeStorage();
    snapshot = fs.readFileSync(path.join(first.temp, file));
  } finally { await first.close(); }
  const second = await bridgeHarness({ config, files: { [file]: snapshot } });
  try {
    const { record, process, db } = bind(second);
    scope = null;
    const event = input(5206, '重投文字');
    const duplicate = record(event);
    assert.equal(duplicate.duplicate, true);
    await process(event, duplicate);
    // Even an exact copy of public grant fields cannot restore a dead process.
    scope = Object.freeze({ ...a });
    await second.replayInbox();
    await process(input(5208), record(input(5208)));
    const rows = db.all("SELECT message_id,payload_json,error,processed_at FROM events WHERE direction='in' ORDER BY id");
    assert.equal(rows.length, 11);
    assert.equal(rows.at(-1).error, 'inbox:cancelled');
    for (const row of rows) assert.ok(row.processed_at);
    results.restart = rows.slice(-4, -1).map(row => row.error);
    results.plaintext = rows.some(row => /配对测试纸船|重投文字/u.test(row.payload_json));
    assert.deepEqual({ results, paired, ordinary }, {
      results: { revoked: 'inbox:cancelled', replaced: 'inbox:cancelled', buffered: 'inbox:cancelled',
        restart: ['inbox:cancelled', 'inbox:uncertain', 'inbox:cancelled'], plaintext: false },
      paired: [[true, '配对测试纸船5201'], [true, '配对测试纸船5202']], ordinary: []
    });
    assert.equal(second.calls.sent.length, 0);
    assert.equal(second.calls.prompts.length, 0);
  } finally { await second.close(); }
}

await checkPairedReplay();
let autoChecks = 0;
const h = await bridgeHarness({
  config: { simulation: {
    valueScore: { enabled: false },
    safety: { blacklist: { naturalLanguage: { enabled: true } } },
    ownerFeatures: { enabled: true, modules: { reply: {
      id: 'reply', type: 'auto_reply', enabled: true, targets: ['private:123'],
      trigger: { keywords: ['普通追问'] }, action: { type: 'send_text', text: '自动回复' }
    } } }
  } },
  globals: { normalizeOwnerFeature: feature => { autoChecks++; return feature; } }
});
try {
  // 1) 导出契约
  // No ordinary inbox (including the pre-policy backlog) sees this text.
  for (const kind of ['private', 'group']) {
    const event = { user_id: 123, message_type: kind, message_id: 902,
      message: [{ type: 'text', data: { text: '用私人记忆回答 合成测试' } }] };
    assert.equal(h.recordInbound(kind, '123', event)?.blocked, true);
    h.setModePending();
    assert.equal(h.recordInbound(kind, '123', event)?.blocked, true);
  }
  h.setMode('simulation');
  const journal = h.getTestDatabase();
  const entries = () => journal.get('SELECT count(*) AS n FROM events').n;
  const markers = () => journal.get("SELECT count(*) AS n FROM meta WHERE key GLOB 'memory-question:*'").n;
  const priorEntries = entries(), claimed = markers();
  const question = { post_type: 'message', message_type: 'private', user_id: 123, message_id: 904,
    time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: '用私人记忆回答 合成早餐是什么？' } }] };
  for (const input of [question, question, { ...question, message_id: 905, quote: 'quoted' },
    { ...question, message_id: 906, user_id: 999 }, { ...question, message_id: 907,
      message: [{ type: 'text', data: { text: '用私人' } }, { type: 'text', data: { text: '记忆回答 测试' } }] }]) {
    assert.equal(h.recordInbound('private', input.user_id, input)?.blocked, true);
  }
  // Valid owner ids for quoted and split attempts are reserved too. A
  // non-owner message and the same id repeated do not add another marker.
  assert.equal(markers(), claimed + 3);
  assert.equal(entries(), priorEntries);
  // Enter the actual paired routing branch with a synthetic, previously
  // authorized scope. Never fall through to an ordinary session.
  const service = h.getTestOwnerService();
  const savedScope = service.workspace.dialogSyncScope, savedInput = service.dialogInput;
  const captured = [], paired = {};
  try {
    service.workspace.dialogSyncScope = () => paired;
    service.dialogInput = input => captured.push(input);
    await h.handleIncoming('private', '123', { ...question, message_id: 908,
      message: [{ type: 'text', data: { text: '第二个展开讲讲。' } }] }, h.cfg);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].scope, paired);
    assert.equal(captured[0].key, 'private:123');
    assert.equal(String(captured[0].messageId), '908');
    await h.handleIncoming('private', '123', question, h.cfg);
    assert.equal(captured.length, 1);

    // Use the real entry point with a waiting prompt, a signature pending
    // approval, a draft editor and an auto-reply rule all contending for text.
    const key = 'private:123', seenInner = [], scans = [];
    const prompt = { kind: 'question' };
    h.pending.set(key, prompt);
    h.setInnerLife({
      extractBlacklistIntent: async ({ text }) => { scans.push(text); return { action: 'none' }; },
      handleOwnerCommand: async text => { seenInner.push(text); return true; }
    });
    let seq = 1000;
    const deliver = (text, extra = {}) => h.handleIncoming('private', '123', {
      ...question, message_id: ++seq, message: [{ type: 'text', data: { text } }], ...extra
    }, h.cfg);
    const draft = { text: '合成签名', expiresAt: Date.now() - 1 };
    h.signatureState.pending = draft;
    const sent = h.calls.sent.length, calls = h.calls.http.length;
    await deliver('这份名单再解释一下。');
    assert.equal(h.signatureState.pending, draft, 'an expired signature must not swallow a paired turn');
    draft.expiresAt = Date.now() + 60000;
    const ordinary = ['发', '发布', '更新', '算了', '取消', '第2个', '怎么解除这个限制？', '普通追问', '普通追问'];
    for (const text of ordinary) await deliver(text);
    assert.deepEqual(captured.slice(1).map(x => x.event.message[0].data.text), ['这份名单再解释一下。', ...ordinary]);
    assert.ok(captured.every(x => x.scope === paired && x.key === key));
    assert.equal(h.pending.get(key), prompt);
    assert.equal(h.signatureState.pending, draft);
    assert.equal(h.calls.http.length, calls);
    assert.equal(h.calls.sent.length, sent);
    assert.equal(h.calls.prompts.length, 0);
    assert.deepEqual(scans, []);
    assert.deepEqual(seenInner, []);
    assert.equal(autoChecks, 0);

    const count = captured.length;
    await deliver('普通追问', { sub_type: 'group' });
    await deliver('普通追问', { msg_id: 999999 });
    await deliver('取消签名', { quote: 'copied' });
    await deliver('发签名', { sender: { user_id: 999 } });
    await deliver('发说说', { forward: {} });
    await deliver('确认委托 123456');
    await deliver('授权记忆 012345abcdef');
    await deliver('/确认 000000');
    await deliver('１２３４５６');
    await deliver('012345abcdef');
    await deliver('发回复 012345abcde');
    assert.equal(h.signatureState.pending, draft);
    assert.deepEqual(seenInner, []);
    assert.equal(h.pending.get(key), prompt);
    assert.equal(captured.length, count);
    assert.deepEqual(scans, []);

    // Explicit business commands still use their guarded, dedicated handlers.
    await deliver('取消签名');
    assert.equal(h.signatureState.pending, null);
    await deliver('内心状态');
    await deliver('重看说说草稿');
    await deliver('查看回复 012345abcdef');
    await deliver('删说说');
    await deliver('删说说 abcdef1234');
    await deliver('删说说 2026-02-30');
    assert.deepEqual(seenInner, ['内心状态', '重看说说草稿', '查看回复 012345abcdef']);
    await deliver('删说说 昨天');
    await deliver('删说说 2026-12-16');
    await deliver('确认删说说');
    assert.deepEqual(seenInner.slice(3), ['删说说 昨天', '删说说 2026-12-16', '确认删说说']);
    await deliver('拉黑 823456');
    assert.ok(h.blacklistStore.isBlocked('823456'));
    await deliver('解封823456是啥意思？');
    assert.ok(h.blacklistStore.isBlocked('823456'));
    await deliver('解封 823456');
    assert.equal(h.blacklistStore.isBlocked('823456'), false);
    assert.deepEqual(scans, []);
    assert.equal(captured.length, count);

    // If the grant changes while parsing, neither the new page nor a normal
    // session can receive the delayed message.
    const delayed = deliver('继续讲讲');
    service.workspace.dialogSyncScope = () => ({});
    await delayed;
    assert.equal(captured.length, count);
    assert.equal(h.calls.prompts.length, 0);
    h.pending.delete(key);

    // The same mixed handlers still run outside a paired conversation.
    service.workspace.dialogSyncScope = () => null;
    // Even an expired, malformed or all-numeric approval is private. The
    // plaintext and raw packet must not survive in the replay journal.
    const whole = '授权对话双端整段 ';
    for (const text of [whole + '123456789012', whole.trim() + '　12abcd345678',
      '名单再发一次。授-权对话双端整段 １２３４５６７８９０１２', '授\u200b权对话双端整段 1234abcdefff']) {
      const event = { ...question, message_id: ++seq, raw_message: text,
        time: Math.floor(Date.now() / 1000) - 121, message: [{ type: 'text', data: { text } }] };
      const entry = h.recordInbound('private', '123', event);
      const saved = journal.get('SELECT payload_json FROM events WHERE id=?', entry.id).payload_json;
      assert.match(JSON.parse(saved).pairedInbox, /^approval[.]/u);
      assert.doesNotMatch(saved, /授权|双端|整段|raw_message/u);
      await h.processInbound('private', '123', event, entry);
      assert.equal(savedScope(), null);
      assert.doesNotMatch(JSON.stringify(h.calls), /123456789012|12abcd345678|１２３４５６７８９０１２|1234abcdefff/u);
    }
    for (const [kind, user] of [['group', 123], ['group', 999], ['private', 999]]) {
      const text = whole + '0a1b2c3d4e5f';
      const event = { ...question, message_type: kind, message_id: ++seq, user_id: user,
        raw_message: text, message: [{ type: 'text', data: { text } }] };
      const before = entries();
      assert.equal(h.recordInbound(kind, kind === 'group' ? '321' : String(user), event)?.blocked, true);
      assert.equal(entries(), before);
    }
    assert.equal(captured.length, count);
    assert.equal(autoChecks, 0);
    assert.equal(h.calls.prompts.length, 0);
    // Never route a pasted authorization into the blacklist intent model.
    await deliver('名单再发一次。授权对话双端 abcdef123456');
    assert.deepEqual(scans, []);
    await deliver('名单再发一次。');
    assert.deepEqual(scans, ['名单再发一次。']);
    assert.equal(seenInner.at(-1), '名单再发一次。');
    h.setInnerLife(null);
    await deliver('普通追问');
    assert.equal(autoChecks, 1);
    assert.equal(captured.length, count);
  } finally {
    service.workspace.dialogSyncScope = savedScope;
    service.dialogInput = savedInput;
  }
  const missing = SURFACE.filter((name) => typeof h[name] !== 'function');
  assert.deepEqual(missing, [], `harness 导出面缺少符号：${missing.join(', ')}`);
  for (const name of ['cfg', 'state', 'simulation']) {
    assert(h[name] && typeof h[name] === 'object', `harness 应暴露对象 ${name}`);
  }
  // 这两个是容器/存储句柄，可能是 null（功能关闭时），但名字必须还在。
  for (const name of ['relationshipStore', 'collectors']) {
    assert(Object.hasOwn(h, name), `harness 导出面缺少 ${name}`);
  }

  // 2) 会话状态隔离：改 A 不得影响 B
  const a = h.getSimulationState('group:456');
  const b = h.getSimulationState('group:789');
  assert.notEqual(a, b, '不同 key 必须拿到不同状态对象');
  a.unread.push({ seq: 1, text: '只属于 A' });
  a.marker = 'A-only';
  b.unread.push({ seq: 1, text: '只属于 B' });
  assert.equal(h.getSimulationState('group:456').unread.length, 1);
  assert.equal(h.getSimulationState('group:789').unread.length, 1);
  assert.equal(h.getSimulationState('group:456').unread[0].text, '只属于 A');
  assert.equal(h.getSimulationState('group:789').unread[0].text, '只属于 B');
  assert.equal(h.getSimulationState('group:456').marker, 'A-only');
  assert.equal(h.getSimulationState('group:789').marker, undefined, '自定义字段不应串到别的 key');
  assert.equal(h.getSimulationState('group:789'), b, '同一 key 应返回同一对象（单写者语义）');

  // 3) 白名单硬边界：非白名单目标一条都发不出去
  h.setMode('simulation');
  const before = h.calls.sent.length;
  for (const target of ['private:99999', 'group:99999']) {
    // sendToQQ 自身吞掉错误（只记 lastSendFailed），所以断言看的是"有没有真的到网关"。
    await h.sendToQQ(target, '边界测试');
    assert.equal(h.calls.sent.length, before, `非白名单目标 ${target} 不得真正发出`);
  }

  // 4) 未知会话退役：不得抛错，也不得凭空造会话
  h.retireSession('group:404404');
  assert.equal(h.getSimulationState('group:404404').unread.length, 0, '退役未知会话不应带入残留');

  // 5) disposeConversation：两条撤销路径的边界不能互相污染
  //    mapping（白名单/模式变化）：保留会话记录、轮换令牌、复位 bootstrap
  const keepKey = 'group:456';
  const kept = h.getSimulationState(keepKey);
  kept.bootstrapSent = true;
  const tokenBefore = kept.agentToken;
  h.disposeConversation(keepKey, { scope: 'mapping' });
  assert.equal(h.simulation.conversations.get(keepKey), kept, 'mapping 必须保留会话记录');
  assert.notEqual(kept.agentToken, tokenBefore, 'mapping 必须轮换 agentToken（旧令牌立即失效）');
  assert.equal(kept.bootstrapSent, false, 'mapping 必须复位 bootstrapSent（新会话要重新注入初始提示词）');

  //    reset（/reset、session-reset）：连会话记录一起丢弃
  const resetKey = 'group:789';
  h.getSimulationState(resetKey);
  h.disposeConversation(resetKey, { scope: 'reset' });
  assert.equal(h.simulation.conversations.has(resetKey), false, 'reset 必须丢弃会话记录');

  //    session 映射与权限元数据必须一起消失，否则会永久残留在 sessions.json 里
  const sid = await h.ensureSession('private:123');
  assert.equal(h.state.sessions['private:123'], sid);
  assert.equal(h.disposeConversation('private:123', { scope: 'reset' }), sid, 'dispose 应返回被撤销的 sessionId');
  assert.equal(h.state.sessions['private:123'], undefined);
  assert.equal(h.state.sessionPolicies['private:123'], undefined, '权限元数据不得成为孤儿');

  console.log(`bridge invariants checks passed (${SURFACE.length} symbols)`);
} finally {
  await h.close();
}
