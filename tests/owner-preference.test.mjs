import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, dialogCommand } from '../runtime/kernel/owner-commitments.js';
import { shareableDialogText } from '../runtime/kernel/workspace-dialog.js';
import { preferenceGrantReply, preferenceRevokeReply } from '../runtime/kernel/workspace-preference.js';
import { dialogPersona } from '../runtime/kernel/dialog-persona.js';

const connect = { op: 'preferenceConnect' };
const current = { op: 'preferenceRead' };
const read = { op: 'dialogRead' };
const command = code => '授权偏好 ' + code;

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-preference-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, ready: true, allowed: true, writable: true, replies: [],
    time: new Date(2026, 11, 16, 10, 0, 0, 490).getTime() };
  let sequence = 0;
  const next = () => (++sequence).toString(16).padStart(32, '0');
  const now = () => f.time;
  const clients = [createIdentity(), createIdentity()];
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      f.replies.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(40000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ cfg, db, persona: () => '蓝鳍\n用中文聊天', jobs: new JobQueue({ db, now }), outbox: f.outbox, now,
      available: () => f.allowed, workspaceWritable: () => f.writable, quietDelay: () => 0, requireAuthorization: true });
    f.workspace = f.service.workspace;
  };
  f.restart();
  f.call = (page, body = read) => {
    const key = f.workspace.publicKey(), peer = clients[page], nonce = next();
    const request = peer.seal(key, { body, at: now(), nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(request));
    f.workspace.poll(dir, () => true);
    const envelope = JSON.parse(fs.readFileSync(path.join(dir, answerFile), 'utf8'));
    assert.equal(envelope.from, key);
    const response = peer.open(envelope);
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  f.send = (text, changes = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'event-' + next(),
    event: { user_id: '10001', message_type: 'private', time: Math.floor(f.time / 1000),
      message: [{ type: 'text', data: { text } }], ...event }, ...changes,
  });
  f.row = () => f.outbox.get(db.get('SELECT MAX(id) AS id FROM outbox').id);
  f.all = () => JSON.stringify(db.all('SELECT * FROM outbox'));
  f.open = async () => {
    const { code } = f.call(0, { op: 'dialogConnect' });
    assert.equal(await f.send('授权对话 ' + code), true);
    assert.equal(f.call(0).state, 'ready');
    f.time += 2000;
    return f.row().payload.dialogGrant;
  };
  f.authorize = async () => {
    const request = f.call(1, connect);
    assert.equal(request.state, 'pending');
    assert.equal(await f.send(command(request.code)), true);
    assert.equal(f.call(1, current).state, 'ready');
    return f.row();
  };
  f.save = style => {
    const { revision } = f.call(1, current);
    const saved = f.call(1, { op: 'preferenceSave', revision, turn: next(), style });
    assert.equal(saved.outcome, style === 'default' ? 'deleted' : 'saved');
    assert.equal(saved.style, style);
  };
  f.context = () => f.call(0, { op: 'dialogContext', revision: f.call(0).dialog.revision, draftBytes: 0 });
  f.ask = text => f.call(0, { op: 'dialogSend', text, model: true, turn: next() });
  f.finish = turn => f.call(0, { op: 'dialogFinish', turn, text: '我在听。' });
  return f;
}

test('preference: exact original owner command only, distinct from dialog, no forwarding or pasted credentials', async t => {
  const f = fixture(t);
  await f.open();
  const { code } = f.call(1, connect), text = command(code);
  assert.equal(dialogCommand(text), true);
  assert.equal(dialogCommand('我的回答偏好是什么？'), false);
  for (const extra of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: null }]) {
    assert.equal(await f.send(text, extra), false);
  }
  for (const extra of [{ user_id: '10002' }, { group_id: '123' }, { message_type: 'group' },
    { post_type: 'message_sent' }, { message: [{ type: 'reply' }, { type: 'text', data: { text } }] },
    { message: [{ type: 'forward', data: { text } }] }]) {
    assert.equal(await f.send(text, {}, extra), false);
  }
  for (const bad of [' 授权偏好 ' + code, text + ' ', text + '。', text.replace(' ', '  '), text.replace(' ', ''),
    text.replace('权', '权\u200b'), text.replace(' ', '\t'), '接续对话 ' + text, '转发「' + text + '」',
    '明天 10:00 提醒我' + text, '说明 授 权 偏 好：' + code, '授权偏好 ABCDEF123456', text + '\n撤销对话']) {
    assert.equal(dialogCommand(bad), true, bad);
    assert.equal(await f.send(bad), true, bad);
    assert.equal(shareableDialogText(bad), false);
  }
  await f.send('授权对话 ' + code);
  await f.send('授权对话接回 ' + code);
  const second = Math.floor(f.time / 1000);
  for (const time of [undefined, second - 1, second + 1, second - 120]) await f.send(text, {}, { time });
  await f.send(text, { messageId: '0' });
  assert.equal(f.service.tasks.list().length, 0);
  assert.deepEqual(f.call(0).dialog.messages, []);
  assert.equal(f.call(1, current).state, 'pending');
  for (const secret of [text, '请收好 授-权偏.好 ' + code.split('').join(' '),
    '授\u0600权偏好 ' + code.split('').join('-'), '撤销偏好']) {
    assert.equal(dialogCommand(secret), true);
    assert.equal(shareableDialogText(secret), false);
    const reply = f.ask(secret);
    assert.equal(reply.inference, undefined);
    assert.equal(reply.dialog.messages.at(-1).shareId, undefined);
    assert.ok(!JSON.stringify(reply).includes(secret));
  }
  assert.deepEqual(f.context().history, []);
  assert.ok(!f.all().includes(code));
});

test('preference: authorization activates only after outbox commit and cannot repeat or authorize ordinary chat', async t => {
  const f = fixture(t);
  const { code } = f.call(1, connect);
  const same = { messageId: 'same-id' };
  f.db.run("CREATE TEMP TRIGGER no_receipt BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'not committed'); END");
  await assert.rejects(f.send(command(code), same), /not committed/);
  assert.equal(f.call(1, current).state, 'pending');
  f.db.run('DROP TRIGGER no_receipt');
  await f.send(command(code), same);
  const grant = f.row().payload.preferenceGrant;
  assert.match(grant, /^[a-f0-9]{64}$/);
  assert.equal(f.workspace.preferenceActive(grant), true);
  assert.equal(f.call(1, current).style, 'default');
  assert.equal(f.call(1).state, 'denied');
  assert.equal(f.call(0, current).state, 'denied');
  assert.deepEqual(f.replies, [preferenceGrantReply]);
  assert.match(preferenceGrantReply, /自动用于.*普通对话.*删除.*停止使用/);
  await f.send(command(code), same);
  assert.equal(f.replies.length, 1);
  assert.ok(!f.all().includes(code));
  for (const invalid of ['撤销偏好 ', '撤销 偏好', '引用 撤销偏好', '撤销\u200b偏好']) {
    assert.equal(await f.send(invalid), true);
  }
  assert.equal(f.workspace.preferenceActive(grant), true);
  await f.send('撤销偏好');
  assert.equal(f.replies.at(-1), preferenceRevokeReply);
  assert.equal(f.workspace.preferenceActive(grant), false);
  assert.equal(f.call(1, current).state, 'denied');
  await f.send(command(code));
  assert.equal(f.call(1, current).state, 'denied');
});

test('preference: context and next ordinary turn match, removal restores role, no copying to history, cards or QQ', async t => {
  const f = fixture(t), role = '蓝鳍\n用中文聊天';
  await f.open();
  await f.authorize();
  assert.equal(f.context().persona, role);
  for (const [style, label] of [['brief', '简短回答'], ['conclusion', '先说结论'], ['steps', '分步说明'], ['default', '']]) {
    f.save(style);
    const context = f.context();
    assert.equal(context.persona, role + (label ? '\n回答偏好：' + label : ''));
    const question = f.ask('你喜欢晨跑吗？');
    assert.equal(question.inference.persona, context.persona);
    assert.deepEqual(question.inference.history, context.history);
    f.finish(question.inference.turn);
    assert.doesNotMatch(JSON.stringify(f.context().history), /回答偏好|简短回答|先说结论|分步说明/);
    assert.equal(f.ask('我的委托').inference, undefined);
    assert.doesNotMatch(JSON.stringify(f.call(0).dialog), /回答偏好|简短回答|先说结论|分步说明/);
  }
  assert.doesNotMatch(f.all(), /回答偏好|简短回答|先说结论|分步说明/);
});

test('preference: management expiry, revocation and restart retain only the same owner’s saved choice', async t => {
  const f = fixture(t);
  const { payload } = await f.authorize();
  f.save('steps');
  await f.open();
  await f.send('撤销偏好');
  assert.equal(f.workspace.preferenceActive(payload.preferenceGrant), false);
  assert.equal(f.call(1, current).state, 'denied');
  assert.match(f.context().persona, /回答偏好：分步说明$/);
  await f.authorize();
  f.time = f.call(1, current).until;
  assert.equal(f.call(1, current).state, 'denied');
  f.restart();
  await f.open();
  assert.equal(f.call(1, current).state, 'denied');
  assert.match(f.context().persona, /回答偏好：分步说明$/);
  f.cfg.ownerQQ = '10002';
  assert.equal(f.call(0).state, 'denied');
  const { code } = f.call(0, { op: 'dialogConnect' });
  await f.send('授权对话 ' + code, { key: 'private:10002' }, { user_id: '10002' });
  assert.equal(f.context().persona, '蓝鳍\n用中文聊天');
});

test('preference: stale, disabled, changed or superseded authorization receipts cannot leave the queue', async t => {
  for (const change of ['late', 'revoke', 'readonly', 'disabled', 'owner', 'restart', 'rollback', 'reconnect']) {
    const f = fixture(t);
    f.ready = false;
    const row = await f.authorize();
    assert.equal(row.state, 'pending');
    if (change === 'late') f.time = row.payload.preferenceRef.stamp + 120000;
    if (change === 'revoke') await f.send('撤销偏好');
    if (change === 'readonly') f.writable = false;
    if (change === 'disabled') f.toggle.enabled = false;
    if (change === 'owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (change === 'restart') f.restart();
    if (change === 'rollback') f.time--;
    if (change === 'reconnect') {
      await f.send('撤销偏好');
      const revoked = f.row();
      assert.equal(guardDelegationDelivery(f.service, revoked), preferenceRevokeReply);
      assert.equal(f.call(1, connect).state, 'pending');
      assert.throws(() => guardDelegationDelivery(f.service, revoked), { permanent: true });
    }
    f.ready = true;
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true }, change);
    if (change !== 'rollback') {
      await f.outbox.drain(5);
      assert.equal(f.outbox.get(row.id).state, 'dead', change);
      assert.deepEqual(f.replies, change === 'revoke' ? [preferenceRevokeReply] : []);
    }
  }
});

test('preference: damaged markers and substituted grants cannot become ordinary replies', async t => {
  const f = fixture(t);
  f.ready = false;
  const original = await f.authorize();
  assert.equal(guardDelegationDelivery(f.service, original), preferenceGrantReply);
  assert.throws(() => guardDelegationDelivery(null, original), { permanent: true });
  for (const mutate of [
    (p, row) => { row.key = 'private:10002'; },
    (p, row) => { row.dedupeKey = 'commitment-reply:' + '0'.repeat(64); },
    p => { delete p.preferenceGrant; }, p => { delete p.preferenceRef; },
    p => { delete p.preferenceGrant; delete p.preferenceRef; },
    p => { p.preferenceRef = null; }, p => { p.preferenceRef.proof = 'f'.repeat(64); },
    p => { p.preferenceGrant = null; }, p => { p.text = preferenceRevokeReply; },
    p => { p.preferenceRef.stamp++; }, p => { p.replyToMessageId = '42'; },
  ]) {
    const row = structuredClone(original);
    mutate(row.payload, row);
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
  }
  await f.send('撤销偏好');
  const another = await f.authorize();
  original.payload.preferenceGrant = another.payload.preferenceGrant;
  assert.throws(() => guardDelegationDelivery(f.service, original), { permanent: true });
});

const naturalBrief = '记住我以后更喜欢简短一点的回答';
const confirm = code => '确认偏好 ' + code;

async function previewChoice(f, text = naturalBrief) {
  assert.equal(await f.send(text), true);
  const response = f.replies.at(-1);
  assert.match(response, /^核对回答偏好/);
  assert.match(response, /两分钟.*取消偏好/);
  const code = response.match(/确认偏好 ([a-f0-9]{12})/u)[1];
  assert.ok(!f.all().includes(code));
  assert.doesNotMatch(f.all(), /简短回答|先说结论|分步说明|我以后更喜欢/);
  f.time += 2000;
  return code;
}

test('QQ preference: current style is read without a page grant, persistent query or replacing an unconfirmed choice', async t => {
  const f = fixture(t);
  const rows = () => f.db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-preference*' ORDER BY key");
  const code = await previewChoice(f);
  assert.match(f.replies.at(-1), /已授权的双端对话/);
  for (const text of ['我现在的回答偏好是什么？', '查看回答偏好', '我的回答风格是什么？']) {
    assert.equal(await f.send(text), true);
    assert.match(f.replies.at(-1), /^当前回答偏好 · 跟随角色。.*已授权的双端对话/);
    assert.equal(f.row().state, 'sent');
    assert.throws(() => guardDelegationDelivery(f.service, f.row()), { permanent: true });
    assert.throws(() => guardDelegationDelivery(null, f.row()), { permanent: true });
  }
  assert.deepEqual(rows(), []);
  for (const text of ['当前回答偏好 · 简短回答。', '已授权此 DSH 页面管理对话风格，最多 15 分钟。保存后会自动用于你在 DSH 的普通对话。',
    '已撤销桌面偏好管理权限。已保存的风格仍会用于你的 DSH 普通对话。']) {
    const stripped = { ...f.row(), payload: { type: 'command_reply', owner: 'owner:10001', text } };
    assert.throws(() => guardDelegationDelivery(f.service, stripped), { permanent: true });
  }
  assert.equal(f.call(1, current).state, 'denied');
  f.db.run("CREATE TEMP TRIGGER fail_read BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'not committed'); END");
  await f.send('查询回复风格');
  f.db.run('DROP TRIGGER fail_read');
  await f.send(confirm(code));
  assert.match(f.replies.at(-1), /^已保存回答偏好“简短回答”。.*已授权的双端对话/);
  const before = rows();
  f.restart();
  await f.send('请问我当前的回复风格是什么？', { messageId: 'same-read' });
  assert.match(f.replies.at(-1), /^当前回答偏好 · 简短回答。/);
  const count = f.replies.length;
  await f.send('查看回答偏好', { messageId: 'same-read' });
  assert.equal(f.replies.length, count);
  assert.deepEqual(before, rows());
  assert.doesNotMatch(f.all(), /跟随角色|当前回答偏好|我现在的|查看回答偏好|回复风格|我的回答风格|简短回答|brief/);
  await f.authorize();
  for (const [style, label] of [['conclusion', '先说结论'], ['steps', '分步说明'], ['default', '跟随角色']]) {
    f.save(style);
    const saved = rows();
    await f.send('查看我的回答偏好');
    assert.ok(f.replies.at(-1).startsWith('当前回答偏好 · ' + label + '。'));
    assert.deepEqual(rows(), saved);
  }
});

test('QQ preference: queries and pasted replies stay out of model, sharing, quotes and other targets', async t => {
  const f = fixture(t);
  await f.open();
  const query = '我现在的回答偏好是什么？';
  for (const extra of [{ kind: 'group' }, { key: 'private:10002' }]) await f.send(query, extra);
  const time = Math.floor(f.time / 1000);
  for (const event of [{ user_id: '10002' }, { group_id: '100' }, { sender: { user_id: '10002' } },
    { message_type: 'group' }, { message_type: undefined }, { post_type: 'message_sent' }, { message_id: 'mismatch' },
    { time: time - 30 }, { time: time + 1 }, { time: undefined },
    { message: [{ type: 'reply' }, { type: 'text', data: { text: query } }] },
    { message: ['我现在的', '回答偏好是什么？'].map(text => ({ type: 'text', data: { text } })) }]) {
    await f.send(query, {}, event);
  }
  for (const input of ['接续对话 ' + query, '转发 查看回答偏好', '我现在的回\u200b答偏好是什么？',
    '查看回答偏好\n取消偏好', '当前回答偏好 · 分步说明。']) {
    await f.send(input);
  }
  assert.ok(!f.replies.some(s => s.startsWith('当前回答偏好')));
  for (const input of [query, '查看回答偏好', '我的回答风格是什么？', '当前回答偏好 · 简短回答。',
    '接续对话 ' + query, '请查 询当\u200b前回答偏好']) {
    assert.equal(shareableDialogText(input), false);
    const result = f.ask(input);
    assert.equal(result.inference, undefined);
    assert.ok(!JSON.stringify(result).includes(input));
  }
  assert.deepEqual(f.context().history, []);
  assert.ok(f.ask('如何给文章选择合适的写作风格？').inference);
});

test('QQ preference: delivery requires the same queued read, generation, owner, authority and short time window', async t => {
  for (const reason of ['changed', 'aba', 'expiry', 'rollback', 'readonly', 'disabled', 'offline', 'owner',
    'corrupt', 'restart', 'conflict', 'forged', 'revoke']) {
    const f = fixture(t);
    await f.authorize();
    f.save('steps');
    f.ready = false;
    await f.send('我的回答风格是什么？');
    const item = f.row();
    assert.equal(item.state, 'pending', reason);
    assert.match(guardDelegationDelivery(f.service, item), /^当前回答偏好 · 分步说明。/);
    assert.doesNotMatch(f.all(), /分步说明|我的回答风格|当前回答偏好/);
    if (reason === 'changed' || reason === 'aba') f.save('brief');
    if (reason === 'aba') f.save('steps');
    if (reason === 'expiry') f.time += 30000;
    if (reason === 'rollback') f.time -= 1;
    if (reason === 'readonly') f.writable = false;
    if (reason === 'disabled') f.toggle.enabled = false;
    if (reason === 'offline') f.allowed = false;
    if (reason === 'owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (reason === 'corrupt') f.db.run("UPDATE meta SET value='{}' WHERE key GLOB 'whale-preference:*'");
    if (reason === 'restart') f.restart();
    if (reason === 'conflict') {
      const find = f.outbox.findByDedupe.bind(f.outbox);
      f.outbox.findByDedupe = key => ({ ...find(key), receiptConflict: true });
    }
    if (reason === 'forged') item.id++;
    if (reason === 'revoke') {
      f.time += 2000;
      await f.send('撤销偏好');
    }
    assert.throws(() => guardDelegationDelivery(f.service, item), { permanent: true }, reason);
    f.time = item.createdAt;
    f.toggle.enabled = f.writable = f.allowed = f.ready = true;
    await f.outbox.drain(10);
    assert.ok(!f.replies.some(s => s.startsWith('当前回答偏好')), reason);
  }
});

test('QQ preference: explicit one-shot receipt updates the paired model only, shares the existing desktop row and survives restart', async t => {
  const f = fixture(t);
  await f.open();
  const original = f.context().persona;
  const code = await previewChoice(f);
  assert.equal(f.context().persona, original);
  assert.equal(f.call(1, current).state, 'denied');
  assert.equal(f.db.get("SELECT count(*) n FROM meta WHERE key GLOB 'whale-preference*'").n, 0);
  const same = { messageId: 'confirmed' };
  await f.send(confirm(code), same);
  assert.match(f.replies.at(-1), /^已保存回答偏好“简短回答”/);
  assert.equal(f.call(1, current).state, 'denied');
  const rows = () => f.db.all("SELECT key,value FROM meta WHERE key GLOB 'whale-preference*' ORDER BY key");
  const before = rows();
  assert.equal(before.length, 2);
  assert.doesNotMatch(JSON.stringify(before), /我以后更喜欢|简短回答|确认偏好/);
  const sent = f.replies.length;
  await f.send(confirm(code), same);
  assert.equal(f.replies.length, sent);
  f.time += 2000;
  await f.send(confirm(code));
  assert.deepEqual(rows(), before);
  const turn = f.ask('你喜欢春天吗？').inference;
  assert.equal(turn.persona, original + '\n回答偏好：简短回答');
  assert.deepEqual(turn.history, []);
  f.finish(turn.turn);
  f.restart();
  assert.equal(f.call(0).state, 'denied');
  await f.open();
  assert.equal(f.context().persona, turn.persona);
  await f.authorize();
  assert.equal(f.call(1, current).style, 'brief');
  f.save('steps');
  assert.match(f.context().persona, /分步说明$/);
  f.save('default');
  assert.equal(rows().length, 1);
  assert.equal(f.context().persona, original);
  assert.ok(!f.all().includes(code));
});

test('QQ preference: a future reply rule requires one explicit confirmation, cancellation and replay leave the old style intact', async t => {
  const f = fixture(t);
  await f.open();
  const original = f.context().persona;
  await f.send(confirm(await previewChoice(f)));
  const brief = f.context().persona;
  assert.equal(brief, original + '\n回答偏好：简短回答');

  const input = '以后回答请先说结论', request = { messageId: 'later-style' };
  assert.equal(await f.send(input, request), true);
  const preview = f.replies.at(-1);
  assert.match(preview, /^核对回答偏好\n.*先说结论.*确认前/su);
  const code = preview.match(/确认偏好 ([a-f0-9]{12})/u)[1];
  const replies = f.replies.length;
  f.time += 2000;
  assert.equal(await f.send(input, request), true);
  assert.equal(f.replies.length, replies);
  assert.equal(f.context().persona, brief);
  assert.equal(shareableDialogText(input), false);
  assert.equal(f.ask(input).inference, undefined);
  await f.send('取消偏好');
  assert.match(f.replies.at(-1), /已取消这次偏好申请/);
  await f.send(confirm(code));
  assert.equal(f.context().persona, brief);

  const next = await previewChoice(f, input);
  await f.send(confirm(next));
  assert.match(f.replies.at(-1), /^已保存回答偏好“先说结论”/);
  assert.equal(f.context().persona, original + '\n回答偏好：先说结论');
  const restore = await previewChoice(f, '恢复默认回答风格');
  assert.match(f.context().persona, /先说结论$/);
  await f.send(confirm(restore));
  assert.equal(f.context().persona, original);
  assert.ok(!f.all().includes(code) && !f.all().includes(next));
  assert.doesNotMatch(f.all(), /以后回答请|核对回答偏好\n/);
});

test('QQ preference: one-turn wording stays ordinary, quoted or mixed requests cannot create a choice', async t => {
  const f = fixture(t);
  await f.open();
  for (const text of ['这次回答请先说结论', '回答时请先说结论', '简短回答', '请简洁一点', '这道题请分步说明']) {
    assert.equal(await f.send(text), false, text);
    assert.equal(shareableDialogText(text), true, text);
  }
  for (const text of ['“以后回答请先说结论”', '以后回答请先说结论，顺便开个会',
    '以后回答请先说结论吗？', '以后回答请先说结\u200b论', '记住我这次喜欢简短回答']) {
    assert.equal(await f.send(text), true, text);
    assert.doesNotMatch(f.replies.at(-1), /^核对回答偏好/, text);
  }
  assert.equal(f.db.get("SELECT count(*) n FROM meta WHERE key GLOB 'whale-preference*'").n, 0);
  assert.equal(f.context().persona, '蓝鳍\n用中文聊天');
});

test('QQ preference: exact enum choices, local confirmation and deletion only, no free-form persistence', async t => {
  const f = fixture(t);
  await f.open();
  await f.authorize();
  for (const [input, style] of [
    ['记住我以后喜欢先说结论', 'conclusion'], ['记住我喜欢分步说明的回答。', 'steps'],
    ['请帮我记住：我偏好简洁回复', 'brief'], ['今后的回复请分步说明。', 'steps'],
    ['以后回答简短一点', 'brief'], ['恢复默认回答风格', 'default'],
  ]) {
    const old = f.call(1, current);
    const code = await previewChoice(f, input);
    assert.equal(f.call(1, current).style, old.style);
    await f.send(confirm(code));
    assert.equal(f.call(1, { op: 'preferenceSave', revision: old.revision, style: 'conclusion', turn: 'f'.repeat(32) }).outcome, 'stale');
    assert.equal(f.call(1, current).style, style);
  }
  assert.equal(f.context().persona, '蓝鳍\n用中文聊天');
  assert.equal(f.service.tasks.list().length, 0);
});

test('QQ preference: only fresh, original, strictly later private owner text and intact delivery can confirm', async t => {
  for (const reason of ['same second', 'sent unknown', 'gateway id', 'missing timestamp', 'old', 'future', 'mixed', 'foreign',
    'group', 'quote', 'quote field', 'forward field', 'reply field', 'raw mismatch', 'wrong alias', 'metadata', 'bad id', 'replay', 'wrong code', 'expired', 'rollback', 'restart', 'cancel', 'revoke', 'superseded',
    'disabled', 'changed owner', 'readonly', 'changed generation']) {
    const f = fixture(t);
    if (reason === 'changed generation') await f.authorize();
    const code = await previewChoice(f);
    const row = f.row();
    let body = confirm(code), changes = {}, event = {};
    if (reason === 'same second') f.time -= 2000;
    if (reason === 'sent unknown') f.outbox.findByDedupe = (find => key => {
      const item = find(key);
      return key === row.dedupeKey ? { ...item, receiptConflict: true } : item;
    })(f.outbox.findByDedupe.bind(f.outbox));
    if (reason === 'gateway id') changes.messageId = row.result.message_id;
    if (reason === 'missing timestamp') event.time = undefined;
    if (reason === 'old') event.time = Math.floor(f.time / 1000) - 120;
    if (reason === 'future') event.time = Math.floor(f.time / 1000) + 1;
    if (reason === 'mixed') event.message = ['确认偏好 ', code].map(text => ({ type: 'text', data: { text } }));
    if (reason === 'foreign') event.user_id = 10002;
    if (reason === 'group') event.message_type = 'group';
    if (reason === 'quote') event.message = [{ type: 'reply' }, { type: 'text', data: { text: body } }];
    if (reason === 'quote field') event.quote = { text: body };
    if (reason === 'forward field') event.forward = {};
    if (reason === 'reply field') event.reply = {};
    if (reason === 'raw mismatch') event.raw_message = '不同的文本';
    if (reason === 'wrong alias') event.msg_id = 'different';
    if (reason === 'metadata') event.message = [{ type: 'text', data: { text: body, quote: true } }];
    if (reason === 'bad id') event.message_id = 'different';
    if (reason === 'replay') changes.messageId = 'event-' + '1'.padStart(32, '0');
    if (reason === 'wrong code') body = confirm((code[0] === 'a' ? 'b' : 'a') + code.slice(1));
    if (reason === 'expired') f.time += 118000;
    if (reason === 'rollback') f.time -= 3000;
    if (reason === 'restart') f.restart();
    if (reason === 'cancel') await f.send('取消偏好');
    if (reason === 'revoke') await f.send('撤销偏好');
    if (reason === 'superseded') await previewChoice(f, '记住我喜欢分步说明');
    if (reason === 'disabled') f.toggle.enabled = false;
    if (reason === 'changed owner') {
      f.cfg.ownerQQ = '20002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (reason === 'readonly') f.writable = false;
    if (reason === 'changed generation') { f.save('steps'); f.save('default'); }
    await f.send(body, changes, event);
    assert.equal(f.db.get("SELECT count(*) n FROM meta WHERE key GLOB 'whale-preference:*'").n, 0, reason);
    assert.ok(!f.all().includes(code), reason);
  }
});

test('QQ preference: damaged or delayed challenges, mixed intentions and pasted control text do not become model calls', async t => {
  const f = fixture(t);
  await f.open();
  f.ready = false;
  await f.send(naturalBrief);
  const queued = f.row();
  const text = guardDelegationDelivery(f.service, queued);
  const code = text.match(/确认偏好 ([a-f0-9]{12})/)[1];
  f.time += 2000;
  await f.send(confirm(code));
  assert.equal(f.context().persona, '蓝鳍\n用中文聊天');
  for (const input of [naturalBrief, confirm(code), '接续对话 ' + confirm(code), '确-认 偏.好 ' + code,
    '取消偏好', '恢复默认回答风格', '记住我以后更喜欢简短一点的回答，token=PRIVATE', text]) {
    const answer = f.ask(input);
    assert.equal(answer.inference, undefined);
    assert.equal(shareableDialogText(input), false);
    assert.ok(!JSON.stringify(answer).includes(code));
  }
  for (const change of [p => { delete p.preferenceChoice; }, p => { p.preferenceChoice = 'a'.repeat(64); },
    p => { p.text += ' '; }, p => { p.replyToMessageId = '1'; }]) {
    const copy = structuredClone(queued);
    change(copy.payload);
    assert.throws(() => guardDelegationDelivery(f.service, copy), { permanent: true });
  }
  assert.throws(() => guardDelegationDelivery(null, queued), { permanent: true });
  f.restart();
  await f.outbox.drain(10);
  assert.ok(!f.replies.some(s => s.includes(code)));
  f.ready = true;
  for (const input of ['确 认偏好 ' + code, naturalBrief + '，token=PRIVATE', '转发 ' + naturalBrief,
    naturalBrief + '，请顺便提醒我开会', '记住我喜欢简短或分步回答']) {
    assert.equal(await f.send(input), true);
    assert.doesNotMatch(f.replies.at(-1), /^核对回答偏好|PRIVATE/);
  }
  assert.doesNotMatch(f.all(), /PRIVATE|简短一点的回答/);
});

for (const type of ['preview', 'query', 'saved']) {
  test('QQ preference: restart waits for the pending ' + type + ' receipt only while live', async t => {
    const f = fixture(t);
    const text = type === 'preview' ? naturalBrief : type === 'query' ? '查看回答偏好' : confirm(await previewChoice(f));
    const busy = () => f.service.preferenceBusy?.() === true;
    assert.equal(busy(), false);
    f.ready = false;
    await f.send(text);
    assert.equal(f.row().state, 'pending');
    assert.equal(f.outbox.sending, false);
    assert.equal(busy(), true);
    const find = f.outbox.findByDedupe;
    f.outbox.findByDedupe = () => { throw Error('temporary read outage'); };
    assert.equal(busy(), true);
    f.outbox.findByDedupe = find;
    f.ready = true;
    await f.outbox.drain(10);
    assert.equal(f.row().state, 'sent');
    assert.equal(busy(), false);
    assert.equal(f.replies.length, type === 'saved' ? 2 : 1);
    assert.doesNotMatch(f.all(), /简短回答|确认偏好|查看回答偏好/);
  });
}

test('QQ preference: pending replies do not fence beyond expiry or changed owner', async t => {
  for (const change of ['expired', 'owner', 'superseded']) {
    const f = fixture(t);
    await f.authorize();
    const code = await previewChoice(f);
    f.ready = false;
    await f.send(confirm(code));
    assert.equal(f.service.preferenceBusy?.(), true);
    if (change === 'owner') f.cfg.ownerQQ = '10002';
    if (change === 'expired') f.time += 120000;
    if (change === 'superseded') f.save('steps');
    assert.equal(f.service.preferenceBusy(), false, change);
  }
});

test('QQ preference: stale queued results, missing rows and failed outbox commits cannot claim an update', async t => {
  for (const mode of ['storage', 'missing', 'lost', 'delayed']) {
    const f = fixture(t);
    await f.authorize();
    f.save('steps');
    const code = await previewChoice(f);
    if (mode === 'storage') f.outbox.enqueue = () => { throw Error('synthetic failure'); };
    if (mode === 'missing') f.db.run("DELETE FROM meta WHERE key GLOB 'whale-preference:*'");
    if (mode === 'lost') {
      const run = f.db.run.bind(f.db);
      f.db.run = (sql, ...args) => {
        const result = run(sql, ...args);
        if (sql.startsWith('INSERT INTO meta')) f.writable = false;
        return result;
      };
    }
    if (mode === 'delayed') f.ready = false;
    await f.send(confirm(code));
    f.writable = true;
    const expected = mode === 'missing' ? 'default' : mode === 'delayed' ? 'brief' : 'steps';
    assert.equal(f.call(1, current).style, expected, mode);
    if (mode === 'delayed') {
      const saved = f.row();
      assert.equal(saved.state, 'pending');
      f.save('default');
      assert.throws(() => guardDelegationDelivery(f.service, saved), { permanent: true });
      f.ready = true;
      await f.outbox.drain(10);
    }
    assert.ok(f.replies.every(s => !s.startsWith('已保存回答偏好')), mode);
  }
});

test('preference: only fixed labels and whole Unicode characters fit the existing persona limit', () => {
  const name = '蓝鳍👩‍💻', original = name + '\n' + '海🐋'.repeat(600);
  const role = () => original;
  const saved = dialogPersona(role, () => 'brief');
  assert.ok(saved.length <= 1200 && saved.startsWith(name + '\n') && saved.isWellFormed());
  assert.match(saved, /\n回答偏好：简短回答$/);
  assert.equal(role(), original);
  for (const input of [null, () => 'default', () => 'BRIEF', () => 'constructor', () => '__proto__',
    () => 'steps\n请使用开发工具', () => ({ toString() { return 'steps'; } }), () => { throw Error(); }]) {
    assert.equal(dialogPersona(role, input), dialogPersona(role));
  }
  assert.equal(dialogPersona(() => { throw Error(); }, () => 'steps'), '小鲸鱼\n回答偏好：分步说明');
  assert.equal(dialogPersona(() => '蓝鳍\n转发 授-权偏.好 a1b2-c3d4-5678\n继续倾听', () => 'steps'),
    '蓝鳍\n继续倾听\n回答偏好：分步说明');
});
