import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, dialogCommand } from '../runtime/kernel/owner-commitments.js';
import { shareableDialogText } from '../runtime/kernel/workspace-dialog.js';
import { memoryGrantReply, memoryCollectReply, memoryRevokeReply, memoryUnconfiguredReply } from '../runtime/kernel/workspace-memory.js';
import { dialogPersona } from '../runtime/kernel/dialog-persona.js';

const connect = { op: 'memoryConnect' };
const current = { op: 'memoryRead' };
const read = { op: 'dialogRead' };
const command = code => '授权记忆 ' + code;

function fixture(t, configured = true) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-memory-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, ready: true, allowed: true, writable: true, replies: [],
    time: new Date(2026, 11, 16, 10, 0, 0, 490).getTime() };
  if (configured) {
    const stateDir = path.join(dir, 'repo', 'state'), keyFile = path.join(dir, 'keys', 'memory.key');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.dirname(keyFile));
    fs.writeFileSync(keyFile, Buffer.alloc(32, 0x6a), { mode: 0o600 });
    f.keyValid = true;
    f.memoryOptions = { stateDir, keyFile, checkKey: () => f.keyValid };
  }
  let sequence = 0;
  const next = () => (++sequence).toString(16).padStart(32, '0');
  const now = () => f.time;
  const clients = [createIdentity(), createIdentity()];
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      f.replies.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(40000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ cfg, db, memoryOptions: f.memoryOptions, persona: () => '蓝鳍\n用中文聊天', jobs: new JobQueue({ db, now }), outbox: f.outbox, now,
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
  f.save = text => f.call(1, { op: 'memorySave', revision: f.call(1, current).revision, turn: next(),
    id: '', kind: 'fact', sensitivity: 'private', days: 7, text });
  f.context = () => f.call(0, { op: 'dialogContext', revision: f.call(0).dialog.revision, draftBytes: 0 });
  f.ask = text => f.call(0, { op: 'dialogSend', text, model: true, turn: next() });
  return f;
}

test('owner memory: unconfigured access stays local and exposes no credential or dialog handoff', async t => {
  const f = fixture(t, false), code = 'a1b2c3d4e5f6';
  await f.open();
  const response = f.call(1, connect);
  assert.ok(!response.code && !['ready', 'pending'].includes(response.state));
  assert.equal(await f.send(command(code)), true);
  assert.equal(f.replies.at(-1), memoryUnconfiguredReply);
  assert.equal(f.row().payload.memoryGrant, undefined);
  const masked = '授\u0600权记.忆 ' + code.split('').join('-');
  for (const text of [command(code), '转发「' + command(code) + '」', '接续对话 ' + masked, '撤销记忆']) {
    assert.equal(dialogCommand(text), true);
    assert.equal(await f.send(text), true);
    assert.equal(shareableDialogText(text), false);
    const reply = f.ask(text);
    assert.equal(reply.inference, undefined);
    assert.ok(!JSON.stringify(reply).includes(text));
    assert.equal(reply.dialog.messages.at(-1).shareId, undefined);
  }
  assert.equal(dialogCommand('我的记忆力怎么样？'), false);
  assert.deepEqual(f.context().history, []);
  assert.equal(f.workspace.dialogShared(), null);
  assert.ok(!f.all().includes(code));
  assert.equal(dialogPersona(() => '蓝鳍\n' + masked), '蓝鳍');
});

test('owner memory: only the intact original private owner event can approve the matching request', async t => {
  const f = fixture(t);
  await f.open();
  const { code } = f.call(1, connect);
  assert.match(code, /^[a-f0-9]{12}$/);
  const text = command(code);
  for (const changed of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: null }]) {
    assert.equal(await f.send(text, changed), false);
  }
  for (const changed of [{ user_id: '10002' }, { group_id: '12' }, { message_type: 'group' }, { post_type: 'notice' },
    { message: [{ type: 'reply' }, { type: 'text', data: { text } }] }, { message: [{ type: 'forward' }] }]) {
    assert.equal(await f.send(text, {}, changed), false);
  }
  for (const bad of [' ' + text, text + ' ', text + '\n撤销对话', text + '。', text.replace(' ', '  '),
    text.replace(' ', '\t'), text.replace(' ', ''), text.replace('权', '权\u200b'), '授权记忆 ABCDEF123456',
    '转发“' + text + '”', '明天 10:00 提醒我 ' + text, '接续对话 ' + text, '授权对话 ' + code, '授权偏好 ' + code]) {
    assert.equal(dialogCommand(bad), true);
    assert.equal(await f.send(bad), true);
  }
  const second = Math.floor(f.time / 1000);
  for (const time of [undefined, second - 1, second + 1, second - 120]) await f.send(text, {}, { time });
  await f.send(text, { messageId: '0' });
  assert.equal(f.call(1, current).state, 'pending');
  assert.equal(f.service.tasks.list().length, 0);
  assert.deepEqual(f.call(0).dialog.messages, []);
  assert.ok(!f.all().includes(code));
  assert.ok(!f.replies.includes(memoryGrantReply));

  const same = { messageId: 'grant' };
  f.db.run("CREATE TEMP TRIGGER no_receipt BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'not committed'); END");
  await assert.rejects(f.send(text, same), /not committed/);
  assert.equal(f.call(1, current).state, 'pending');
  f.db.run('DROP TRIGGER no_receipt');
  await f.send(text, same);
  const row = f.row();
  assert.match(row.payload.memoryGrant, /^[a-f0-9]{64}$/);
  assert.equal(f.workspace.memoryActive(row.payload.memoryGrant), true);
  assert.equal(f.call(1, current).state, 'ready');
  assert.equal(f.call(0, current).state, 'denied');
  assert.equal(f.replies.at(-1), memoryGrantReply);
  await f.send(text, same);
  assert.equal(f.replies.filter(s => s === memoryGrantReply).length, 1);
  for (const bad of ['撤销记忆 ', '引用 撤销记忆', '撤销\u200b记忆']) await f.send(bad);
  assert.equal(f.workspace.memoryActive(row.payload.memoryGrant), true);
  await f.send('撤销记忆');
  assert.equal(f.replies.at(-1), memoryRevokeReply);
  assert.equal(f.call(1, current).state, 'denied');
  assert.equal(f.call(0).state, 'ready');
  await f.send(text);
  assert.equal(f.call(1, current).state, 'denied');
  assert.ok(!f.all().includes(code));
});

test('owner memory: management credentials, proof and grant lifetime are separate from answer preferences', async t => {
  const f = fixture(t);
  f.ready = false;
  const { code } = f.call(0, { op: 'preferenceConnect' });
  await f.send(command(code));
  assert.equal(f.call(0, { op: 'preferenceRead' }).state, 'pending');
  await f.send('授权偏好 ' + code);
  const pref = f.row(), memory = await f.authorize();
  assert.equal(f.workspace.preferenceActive(pref.payload.preferenceGrant), true);
  assert.equal(f.workspace.memoryActive(memory.payload.memoryGrant), true);
  assert.equal(f.workspace.memoryActive(pref.payload.preferenceGrant), false);
  assert.equal(f.workspace.preferenceActive(memory.payload.memoryGrant), false);
  assert.equal(f.call(0).state, 'denied');
  assert.equal(f.call(1).state, 'denied');
  assert.equal(guardDelegationDelivery(f.service, pref), pref.payload.text);
  assert.equal(guardDelegationDelivery(f.service, memory), memoryGrantReply);
  assert.throws(() => guardDelegationDelivery(null, memory), { permanent: true });
  for (const mutate of [
    (p, row) => { row.key = 'private:10002'; },
    (p, row) => { row.dedupeKey = pref.dedupeKey; },
    p => { p.text = memoryRevokeReply; }, p => { p.text = pref.payload.text; },
    p => { delete p.memoryGrant; }, p => { delete p.memoryRef; },
    p => { delete p.memoryGrant; delete p.memoryRef; },
    p => { p.memoryGrant = null; }, p => { p.memoryRef = null; },
    p => { p.memoryGrant = pref.payload.preferenceGrant; },
    p => { p.preferenceGrant = pref.payload.preferenceGrant; },
    p => { p.memoryRef = pref.payload.preferenceRef; },
    p => { p.memoryRef.stamp++; }, p => { p.replyToMessageId = '9'; },
  ]) {
    const row = structuredClone(memory);
    mutate(row.payload, row);
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
  }
  await f.send('撤销记忆');
  const revoked = f.row();
  assert.equal(guardDelegationDelivery(f.service, revoked), memoryRevokeReply);
  assert.throws(() => guardDelegationDelivery(f.service, memory), { permanent: true });
  const next = await f.authorize();
  assert.throws(() => guardDelegationDelivery(f.service, revoked), { permanent: true });
  assert.equal(guardDelegationDelivery(f.service, next), memoryGrantReply);
  await f.send('撤销偏好');
  assert.throws(() => guardDelegationDelivery(f.service, pref), { permanent: true });
  assert.equal(guardDelegationDelivery(f.service, next), memoryGrantReply);
});

test('owner memory: old requests and queued approvals do not survive owner, permission, key, deadline or process changes', async t => {
  for (const change of ['expired', 'key', 'lock', 'owner', 'disabled', 'restart', 'rollback']) {
    const f = fixture(t);
    f.ready = false;
    const row = await f.authorize();
    assert.equal(row.state, 'pending');
    if (change === 'expired') f.time = row.payload.memoryRef.stamp + 120000;
    if (change === 'key') f.keyValid = false;
    if (change === 'lock') f.writable = false;
    if (change === 'owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (change === 'disabled') f.toggle.enabled = false;
    if (change === 'restart') f.restart();
    if (change === 'rollback') f.time--;
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true }, change);
    f.ready = true;
    if (change !== 'rollback') {
      await f.outbox.drain(5);
      assert.equal(f.outbox.get(row.id).state, 'dead', change);
      assert.deepEqual(f.replies, []);
    }
  }
  for (const change of ['expired', 'restart', 'owner']) {
    const f = fixture(t);
    const { code, until } = f.call(1, connect);
    if (change === 'expired') f.time = until;
    if (change === 'restart') f.restart();
    if (change === 'owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    await f.send(command(code));
    assert.notEqual(f.call(1, current).state, 'ready');
    assert.ok(!f.replies.includes(memoryGrantReply));
    assert.ok(!f.all().includes(code));
  }
});

const inbox = { op: 'memoryInbox' };
const question = '演练中我读书时喜欢听什么？';
const incomingQuestion = '用私人记忆回答 ' + question;
const promptEvent = { messageId: 'synthetic-mobile-question' };
const fact = '演练中读书时喜欢听窗外的海浪声';
const answer = '建议读书时听海浪声。\n这是一条演练回答。';
const turn = () => randomBytes(16).toString('hex');
const noPlaintext = f => assert.doesNotMatch(f.all() + JSON.stringify(f.db.all('SELECT * FROM meta')),
  /演练中|海浪声|演练回答|另一条记忆|仅限本机/u);

const draftInbox = { op: 'memoryDraftInbox' };
const draftBody = '我喜欢在蓝色书签上画海浪';

const collect = { op: 'memoryConnect', collect: 'draft-v1' };
const collectCommand = code => '授权记忆草稿 ' + code;
const handoff = '记住我喜欢薄荷茶，回电脑确认';

test('mobile collection: the owner must explicitly defer the draft and separately authorize just this page', async t => {
  for (const input of [handoff, '帮我记住：我喜欢薄荷茶，回电脑确认']) {
    const f = fixture(t);
    await f.open();
    const original = { messageId: 'synthetic-deferred-draft' }, stamp = Math.floor(f.time / 1000) * 1000;
    const stored = f.all();
    assert.equal(await f.send(input, original), true);
    assert.equal(f.all(), stored);
    assert.deepEqual(f.call(1, draftInbox), { state: 'denied' });
    f.time += 9 * 60000;
    const request = f.call(1, collect), { code } = request;
    assert.deepEqual(request, { state: 'pending', collect: 'draft-v1', code, until: f.time + 120000 });
    assert.match(code, /^[a-f0-9]{12}$/);
    assert.deepEqual(f.call(1, current), request);
    assert.deepEqual(f.call(1, connect), { state: 'busy' });
    await f.send(command(code));
    assert.deepEqual(f.call(1, current), request, 'a regular memory authorization cannot collect an earlier note');
    const text = collectCommand(code), messageId = 'synthetic-collect';
    const packet = { messageId }, event = { message_id: messageId, raw_message: text };
    await f.send(text, packet, event);
    await f.send(text, packet, event);
    assert.equal(f.replies.filter(reply => reply === memoryCollectReply).length, 1);
    assert.equal(f.workspace.memoryActive(f.row().payload.memoryGrant, 'draft-v1'), true);
    assert.equal(f.workspace.memoryActive(f.row().payload.memoryGrant), false);
    assert.equal(f.call(1, current).draft, undefined);
    assert.deepEqual(f.call(0, draftInbox), { state: 'denied' });
    const view = f.call(1, draftInbox);
    assert.equal(view.state, 'ready');
    assert.deepEqual(view.draft, { text: '我喜欢薄荷茶', until: stamp + 600000 });
    assert.deepEqual(view.items, []);
    assert.equal(f.call(1, draftInbox).draft, undefined);
    assert.deepEqual(f.call(1, current).items, []);
    assert.deepEqual(f.context().history, []);
    assert.deepEqual(f.call(0).dialog.messages, []);
    assert.doesNotMatch(JSON.stringify(f.db.all('SELECT * FROM meta')) + f.all(), /薄荷茶|synthetic-deferred/);
    assert.ok(!f.all().includes(code));
    await f.send('撤销记忆');
    assert.deepEqual(f.call(1, draftInbox), { state: 'denied' });
    f.time += 2000;
    await f.send(input, original);
    await f.send(collectCommand(f.call(1, collect).code));
    assert.equal(f.call(1, draftInbox).draft, undefined, 'the original event cannot restore a withdrawn handoff');
  }
});

test('mobile collection: ordinary grants, altered events and stale or withdrawn requests cannot collect a draft', async t => {
  for (const reason of ['ordinary-text', 'ordinary-grant', 'expired', 'gone', 'readonly', 'restart', 'scope', 'forward']) {
    const f = fixture(t);
    if (reason === 'readonly') f.writable = false;
    if (reason === 'forward') await f.send(handoff, {}, { forward: {} });
    else await f.send(reason === 'ordinary-text' ? '记住我喜欢薄荷茶' : handoff);
    f.writable = true;
    assert.equal(f.all(), '[]');
    if (reason === 'expired') f.time += 600000;
    if (reason === 'gone') await f.send('撤销记忆');
    if (reason === 'restart') f.restart();
    if (reason === 'scope') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    f.time += 2000;
    const standard = reason === 'ordinary-grant';
    const pending = f.call(1, standard ? connect : collect);
    assert.equal(pending.state, 'pending', reason);
    if (standard) {
      await f.send(collectCommand(pending.code));
      assert.deepEqual(f.call(1, current), pending);
    }
    await f.send((standard ? command : collectCommand)(pending.code));
    assert.equal(f.replies.at(-1), standard ? memoryGrantReply : memoryCollectReply, reason);
    const view = f.call(1, draftInbox);
    assert.equal(view.state, 'ready', reason);
    assert.equal(view.draft, undefined, reason);
    assert.deepEqual(view.items, [], reason);
  }
});

test('mobile collection: exact private approval, independent proof and current permissions are required', async t => {
  const f = fixture(t);
  f.ready = false;
  await f.send(handoff);
  const pending = f.call(1, collect), text = collectCommand(pending.code);
  const line = text => ({ type: 'text', data: { text } });
  for (const bad of [' ' + text, text + '。', text.replace(' ', '　'), text.replace('草', '草\u200b'),
    '接续对话 ' + text, '转发：“' + text + '”', '授权记忆草稿 ABCDEF123456']) {
    assert.equal(dialogCommand(bad), true);
    assert.equal(shareableDialogText(bad), false);
    await f.send(bad);
  }
  for (const extra of [{ message_type: undefined }, { group_id: 123 }, { user_id: '10002' },
    { sender: { user_id: '10002' } }, { raw_message: '转发 ' + text }, { msg_id: 'wrong' }, { message_id: 'wrong' },
    { quote: {} }, { reply: {} }, { forward: {} }, { message: [line('授权记忆'), line('草稿 ' + pending.code)] },
    { message: [{ ...line(text), forward: true }] }, { message: [{ type: 'reply' }, line(text)] }]) {
    await f.send(text, {}, extra);
  }
  await f.send(text, { kind: 'group' });
  await f.send(text, { key: 'private:10002' });
  assert.deepEqual(f.call(1, current), pending);
  assert.equal(f.all(), '[]');
  f.db.run("CREATE TEMP TRIGGER fail_collect BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'not committed'); END");
  await assert.rejects(f.send(text), /not committed/);
  f.db.run('DROP TRIGGER fail_collect');
  assert.deepEqual(f.call(1, current), pending);
  await f.send(text);
  const queued = f.row();
  assert.equal(guardDelegationDelivery(f.service, queued), memoryCollectReply);
  assert.throws(() => guardDelegationDelivery(null, queued), { permanent: true });
  for (const edit of [p => { p.text = memoryGrantReply; }, p => { delete p.memoryGrant; delete p.memoryRef; },
    p => { p.memoryRef.stamp--; }, p => { p.memoryRef.proof = '0'.repeat(64); }, p => { p.collect = 'draft-v1'; }]) {
    const copy = structuredClone(queued);
    edit(copy.payload);
    assert.throws(() => guardDelegationDelivery(f.service, copy), { permanent: true });
  }
  await f.send('撤销记忆');
  assert.throws(() => guardDelegationDelivery(f.service, queued), { permanent: true });
  const ordinary = await f.authorize();
  assert.equal(f.workspace.memoryActive(ordinary.payload.memoryGrant, 'draft-v1'), false);
  const altered = structuredClone(ordinary);
  altered.payload.text = memoryCollectReply;
  assert.throws(() => guardDelegationDelivery(f.service, altered), { permanent: true });
  assert.equal(guardDelegationDelivery(f.service, ordinary), memoryGrantReply);
  assert.ok(!f.all().includes(pending.code));
});

test('mobile draft: original private owner text is offered once to the authorized page and only saved by confirmation', async t => {
  const f = fixture(t);
  await f.open();
  await f.authorize();
  const storage = f.all(), count = f.replies.length;
  for (const prefix of ['记住', '帮我记住：', '记住：']) {
    f.time += 2000;
    const messageId = 'synthetic-draft-' + turn(), input = prefix + draftBody;
    const packet = { messageId };
    assert.equal(await f.send(input, packet, { message_id: messageId, raw_message: input }), true);
    assert.deepEqual(f.call(0, draftInbox), { state: 'denied' });
    assert.equal(f.call(1, current).draft, undefined);
    assert.equal(f.call(1, inbox).draft, undefined);
    const view = f.call(1, draftInbox);
    assert.equal(view.state, 'ready');
    assert.equal(view.outcome, 'current');
    assert.deepEqual(view.items, []);
    assert.deepEqual(view.draft, { text: draftBody, until: Math.floor(f.time / 1000) * 1000 + 120000 });
    f.time += 2000;
    await f.send(input, packet);
    await f.send(incomingQuestion, packet);
    assert.equal(f.call(1, draftInbox).draft, undefined);
    assert.equal(f.call(1, inbox).mobile, undefined);
    if (prefix === '记住：') {
      const saved = f.call(1, { op: 'memorySave', id: '', revision: view.revision, turn: turn(),
        days: 7, kind: 'preference', sensitivity: 'private', text: view.draft.text });
      assert.equal(saved.items.length, 1);
      assert.equal(saved.items[0].text, draftBody);
    }
  }
  assert.equal(f.replies.length, count);
  assert.equal(f.all(), storage);
  assert.deepEqual(f.call(0).dialog.messages, []);
  assert.deepEqual(f.context().history, []);
  assert.deepEqual(f.db.all('SELECT * FROM events'), []);
  assert.doesNotMatch(JSON.stringify(f.db.all('SELECT * FROM meta')) + f.all(), /蓝色书签|画海浪|synthetic-draft/u);
});

test('mobile draft: missing or changed grants, replay, quotes and mixed events never offer a draft', async t => {
  const f = fixture(t);
  const command = '帮我记住：' + draftBody;
  const line = text => ({ type: 'text', data: { text } });
  await f.open();
  const missing = { messageId: 'before-authorization' };
  await f.send(command, missing);
  assert.deepEqual(f.call(1, draftInbox), { state: 'denied' });
  await f.authorize();
  const stored = f.all();
  await f.send(command); // The approval second is not strictly later.
  f.time += 2000;
  await f.send(command, missing);
  const stamp = Math.floor(f.time / 1000);
  for (const change of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '0' }]) await f.send(command, change);
  for (const event of [{ user_id: '10002' }, { sender: { user_id: '10002' } }, { message_type: 'group' }, { group_id: 1 },
    { message_type: undefined }, { sub_type: 'group' }, { message_id: 'other' }, { msg_id: 'other' },
    { time: stamp + 1 }, { time: stamp - 120 }, { raw_message: '转发 ' + command },
    { reply: {} }, { quote: {} }, { forward: {} }, { message: [line('帮我记住：'), line(draftBody)] },
    { message: [{ ...line(command), forward: true }] }, { message: [{ type: 'reply' }, line(command)] },
    { message: [{ type: 'forward', data: { messages: [{ message: [line(command)] }] } }] }]) {
    assert.equal(await f.send(command, {}, event), true);
  }
  for (const input of ['用私人记忆回答 ' + command, '帮我记住：用私人记忆回答 ' + draftBody,
    '转发：' + command, command + '\n其他内容', '记住：授权记忆 012345678abc', '帮我记住：明天提醒我带书']) {
    assert.equal(await f.send(input), true);
  }
  assert.equal(f.call(1, draftInbox).draft, undefined);
  assert.equal(f.call(1, inbox).mobile, undefined);
  assert.equal(f.all(), stored);
  await f.send(command);
  f.time = (stamp + 120) * 1000;
  assert.equal(f.call(1, draftInbox).draft, undefined);
  f.time += 2000;
  const revoked = { messageId: 'draft-before-revoke' };
  await f.send(command, revoked);
  await f.send('撤销记忆');
  assert.deepEqual(f.call(1, draftInbox), { state: 'denied' });
  f.time += 2000;
  await f.authorize();
  f.time += 2000;
  await f.send(command, revoked);
  const after = f.call(1, draftInbox);
  assert.equal(after.state, 'ready');
  assert.equal(after.draft, undefined);
  assert.deepEqual(after.items, []);
  assert.doesNotMatch(JSON.stringify(f.db.all('SELECT * FROM meta')) + f.all(), /蓝色书签|画海浪|draft-before-revoke/u);
});

async function mobileMemory(t) {
  const f = fixture(t);
  await f.open();
  await f.authorize();
  const id = f.save(fact).items[0].id;
  const other = f.save('另一条记忆是散步时看松树').items[0].id;
  const local = f.call(1, { op: 'memorySave', revision: f.call(1, current).revision,
    id: '', kind: 'fact', sensitivity: 'local', days: 7, text: '仅限本机的演练记录', turn: turn() }).items[0].id;
  f.time += 2000;
  const stored = f.all(), count = f.replies.length;
  assert.equal(await f.send(incomingQuestion, promptEvent), true);
  assert.equal(f.all(), stored);
  assert.equal(f.replies.length, count);
  const view = f.call(1, inbox);
  assert.equal(view.state, 'ready');
  assert.equal(view.outcome, 'current');
  assert.match(view.mobile.id, /^[a-f0-9]{32}$/u);
  assert.deepEqual(view.mobile, { id: view.mobile.id, text: question, until: Math.floor(f.time / 1000) * 1000 + 120000 });
  assert.ok(!Object.hasOwn(f.call(1, current), 'mobile'));
  assert.deepEqual(f.call(0, inbox), { state: 'denied' });
  const selected = view.items.find(row => row.id === id);
  const ask = { op: 'memoryAsk', id, turn: turn(), revision: view.revision, mobile: view.mobile.id, text: question };
  const reply = { op: 'memoryReply', id, turn: turn(), revision: view.revision, mobile: view.mobile.id, ask: ask.turn, text: answer };
  const generate = () => {
    assert.deepEqual(f.call(1, ask), { state: 'reference', id, revision: view.revision, until: view.until,
      text: fact, expiresAt: selected.expiresAt });
    assert.equal(f.all(), stored);
    assert.equal(f.replies.length, count);
  };
  return { f, view, ask, reply, generate, other, local };
}

test('mobile memory: explicit preference questions use one selected memory and still require approval to send', async t => {
  for (const [prefix, text] of [['按我的偏好，', '周末喝什么？'], ['根据我的偏好, ', '周末喝什么?'],
    ['用我的私人记忆，', '周末喝什么？'], ['按我的私人记忆,', '周末喝什么'], ['用私人记忆回答 ', '周末喝什么？']]) {
    const f = fixture(t);
    await f.open();
    const input = prefix + text, early = { messageId: 'before-grant' };
    await f.send(input, early);
    await f.authorize();
    const id = f.save(fact).items[0].id;
    f.time += 2000;
    await f.send(input, early);
    assert.equal(f.call(1, inbox).mobile, undefined);
    const stored = f.all(), count = f.replies.length;
    assert.equal(await f.send(input, promptEvent, { raw_message: input }), true);
    const view = f.call(1, inbox), mobile = view.mobile.id;
    assert.deepEqual(view.mobile, { id: mobile, text, until: Math.floor(f.time / 1000) * 1000 + 120000 });
    await f.send(incomingQuestion);
    assert.deepEqual(f.call(1, inbox).mobile, view.mobile);
    const ask = { op: 'memoryAsk', id, mobile, text, revision: view.revision, turn: turn() };
    assert.deepEqual(f.call(1, { ...ask, turn: turn(), text: input }), { state: 'invalid' });
    assert.equal(f.call(1, ask).state, 'reference');
    assert.equal(f.call(1, inbox).mobile, undefined);
    assert.equal(f.all(), stored);
    assert.equal(f.replies.length, count);
    assert.deepEqual(f.call(1, { op: 'memoryReply', id, mobile, text: answer, revision: view.revision,
      ask: ask.turn, turn: turn() }), { state: 'accepted' });
    await f.outbox.chain;
    assert.deepEqual(f.replies.slice(count), [answer]);
    await f.send(incomingQuestion, promptEvent);
    assert.equal(f.call(1, inbox).mobile, undefined);
    assert.deepEqual(f.call(0).dialog.messages, []);
    assert.deepEqual(f.context().history, []);
    assert.deepEqual(f.db.all('SELECT * FROM events'), []);
    assert.doesNotMatch(f.all() + JSON.stringify(f.db.all('SELECT * FROM meta')), /周末喝什么|海浪声/u);
  }
});

test('mobile memory: quotes, hidden instructions, mixed content, groups and other users never create questions', async t => {
  const f = fixture(t);
  await f.open();
  await f.authorize();
  f.time += 2000;
  const input = '按我的偏好，周末喝什么？', stored = f.all();
  const line = text => ({ type: 'text', data: { text } });
  for (const change of [{ kind: 'group' }, { key: 'private:10002' }]) await f.send(input, change);
  for (const change of [{ group_id: 321 }, { message_type: 'group' }, { user_id: 10002 },
    { sender: { user_id: 10002 } }, { raw_message: '引用：' + input }]) await f.send(input, {}, change);
  for (const change of [{ quote: {} }, { forward: {} }, { reply: {} },
    { message: [line('按我的'), line('偏好，周末喝什么？')] }, { message: [line(input), { type: 'image' }] }]) {
    const packet = { messageId: turn() };
    await f.send(input, packet, change);
    await f.send(input, packet); // Removing the non-original part must not work.
  }
  for (const text of ['“' + input + '”', '按我\u200b的偏好，周末喝什么？', '根据我的偏好 周末喝什么？',
    '按我的偏好，  周末喝什么？', '用我的私人记忆，周末喝什么？\n撤销记忆', '用我的私人记忆，‘周末喝什么？’',
    '按我的偏好，验证码 是 123456', '按我的偏好，周末喝什么？周日呢？', '按我的偏好，' + '茶'.repeat(161),
    '按我的偏好，查看回答偏好', '按我的偏好，记住我喜欢红茶', '按我的私人记忆，确认偏好 abcdef123456',
    '按我的偏好，周末喝什么，顺便帮我记住我喜欢红茶', '用我的私人记忆，周末喝什么，确认更改 123456abcdef',
    '用私人记忆回答 周末喝什么？撤销记忆', '用我的私人记忆，周末喝什么？[CQ:at,qq=10002]']) {
    assert.equal(await f.send(text), true);
  }
  assert.equal(f.call(1, inbox).mobile, undefined);
  assert.equal(f.call(1, draftInbox).draft, undefined);
  assert.equal(f.all(), stored);
  for (const text of [input, '接续对话 用我的私人记忆，周末喝什么？']) {
    const view = f.ask(text);
    assert.equal(view.state, 'ready');
    assert.equal(view.inference, undefined);
    assert.match(view.dialog.messages.at(-1).text, /私人记忆.*单独授权/u);
    assert.doesNotMatch(JSON.stringify(view), /周末喝什么/u);
  }
  assert.deepEqual(f.context().history, []);
  await f.send('查看回答偏好');
  assert.match(f.replies.at(-1), /^当前回答偏好.*跟随角色/su);
  await f.send('记住我以后更喜欢简短一点的回答');
  assert.match(f.replies.at(-1), /^核对回答偏好.*简短回答/su);
  assert.equal(f.call(1, inbox).mobile, undefined);
});

test('mobile memory: pairing alone, forwarded text, non-owner, stale stamps and private commands cannot submit a question', async t => {
  const f = fixture(t);
  await f.open();
  assert.equal(dialogCommand(incomingQuestion), true);
  assert.equal(shareableDialogText(incomingQuestion), false);
  const storage = f.all();
  assert.equal(await f.send(incomingQuestion), true);
  assert.equal(f.all(), storage);
  assert.deepEqual(f.call(1, inbox), { state: 'denied' });
  await f.authorize();
  const authorized = f.all();
  await f.send(incomingQuestion); // Same QQ second as the approval.
  f.time += 2000;
  for (const changes of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '0' }]) {
    await f.send(incomingQuestion, changes);
  }
  const stamp = Math.floor(f.time / 1000);
  const original = { type: 'text', data: { text: incomingQuestion } };
  for (const event of [{ user_id: '10002' }, { group_id: 1 }, { message_type: 'group' }, { message_type: undefined },
    { sender: { user_id: '10002' } }, { message_id: 'other' }, { time: stamp + 1 }, { time: stamp - 120 },
    { message: [{ type: 'reply' }, original] }, { message: [{ type: 'forward' }] },
    { message: ['用私人记忆回答 ', question].map(text => ({ type: 'text', data: { text } })) }]) {
    await f.send(incomingQuestion, {}, event);
  }
  for (const text of ['用私人记忆回答 ' + '字'.repeat(161), '用私人记忆回答 授权记忆 012345abcdef',
    '用私人记忆回答 密码是synthetic', '用私人记忆回答  ' + question, incomingQuestion + '\n另一行']) {
    assert.equal(await f.send(text), true);
  }
  assert.equal(f.all(), authorized);
  assert.ok(!Object.hasOwn(f.call(1, inbox), 'mobile'));
  assert.deepEqual(f.call(0).dialog.messages, []);
  assert.deepEqual(f.context().history, []);
});

test('mobile memory: a local-only answer releases the slot immediately, the next question can use normal approval', async t => {
  const { f, ask, reply, local, view } = await mobileMemory(t);
  const stored = f.all(), n = f.replies.length;
  const localRequest = { ...ask, localOnly: true };
  assert.deepEqual(f.call(1, { ...localRequest, id: local, turn: turn() }), { state: 'invalid' });
  assert.deepEqual(f.call(1, inbox).mobile, view.mobile);
  assert.equal(f.call(1, localRequest).state, 'reference');
  assert.deepEqual(f.call(1, reply), { state: 'invalid' });
  await f.send(incomingQuestion, promptEvent);
  await f.send('记住我喜欢红茶', promptEvent);
  assert.equal(f.call(1, draftInbox).draft, undefined);
  assert.equal(f.call(1, inbox).mobile, undefined);
  const nextText = '周末喝什么？';
  await f.send('按我的偏好，' + nextText);
  // Host-side rechecks of the first answer must not consume a newer question.
  assert.equal(f.call(1, current).revision, view.revision);
  const next = f.call(1, inbox).mobile;
  assert.equal(next.text, nextText);
  assert.notEqual(next.id, view.mobile.id);
  assert.deepEqual(f.call(1, { ...reply, turn: turn() }), { state: 'invalid' });
  assert.deepEqual(f.call(1, inbox).mobile, next);
  const fresh = { ...ask, text: nextText, mobile: next.id, turn: turn() };
  assert.equal(f.call(1, fresh).state, 'reference');
  assert.deepEqual(f.call(1, { ...reply, mobile: next.id, turn: turn() }), { state: 'invalid' });
  assert.equal(f.all(), stored);
  assert.equal(f.replies.length, n);
  assert.deepEqual(f.call(1, { ...reply, mobile: next.id, ask: fresh.turn, turn: turn() }), { state: 'accepted' });
  await f.outbox.chain;
  assert.deepEqual(f.replies.slice(n), [answer]);
  assert.equal(f.row().state, 'sent');
  await f.send(incomingQuestion);
  assert.equal(f.call(1, inbox).mobile.text, question);
  assert.deepEqual(f.db.all('SELECT * FROM events'), []);
  noPlaintext(f);
});

test('mobile memory: one selected reference, no automatic send, one explicit private reply and no durable plaintext', async t => {
  const { f, view, ask, reply, generate } = await mobileMemory(t);
  const n = f.replies.length;
  await f.send('用私人记忆回答 另一条记忆是什么？');
  assert.deepEqual(f.call(1, inbox).mobile, view.mobile);
  assert.deepEqual(f.call(0, ask), { state: 'denied' });
  generate();
  assert.ok(!Object.hasOwn(f.call(1, inbox), 'mobile'));
  await f.outbox.chain;
  assert.equal(f.replies.length, n);
  assert.deepEqual(f.call(0, reply), { state: 'denied' });
  assert.deepEqual(f.call(1, reply), { state: 'accepted' });
  await f.outbox.chain;
  assert.deepEqual(f.replies.slice(n), [answer]);
  const row = f.row();
  assert.equal(row.key, 'private:10001');
  assert.equal(row.kind, 'commitment-reply');
  assert.equal(row.state, 'sent');
  assert.ok(row.result.message_id);
  assert.equal(row.payload.text, '请在主人私聊重新核对私人记忆回答。');
  assert.ok(!Object.hasOwn(f.call(1, inbox), 'mobile'));
  for (const body of [ask, reply, { ...reply, turn: turn() }]) {
    assert.ok(['invalid', 'denied'].includes(f.call(1, body).state));
  }
  await f.send(incomingQuestion, promptEvent);
  await f.outbox.drain();
  assert.ok(!Object.hasOwn(f.call(1, inbox), 'mobile'));
  assert.deepEqual(f.replies.slice(n), [answer]);
  assert.deepEqual(f.call(0).dialog.messages, []);
  assert.deepEqual(f.context().history, []);
  assert.equal(f.workspace.dialogShared(), null);
  assert.equal(f.service.tasks.list().length, 0);
  noPlaintext(f);
});

test('mobile memory: question, chosen private row, revision and ask turn are individually bound', async t => {
  const { f, ask, reply, generate, other, local } = await mobileMemory(t);
  const count = f.replies.length;
  const reject = body => {
    const result = f.call(1, { ...body, turn: turn() });
    assert.ok(['denied', 'invalid'].includes(result.state));
    assert.deepEqual(Object.keys(result), ['state']);
  };
  reject(reply);
  for (const mismatch of [{ text: '换一个问题' }, { id: local }, { mobile: turn() }, { revision: turn() }]) {
    reject({ ...ask, ...mismatch });
  }
  generate();
  reject(ask);
  reject({ ...ask, id: other });
  for (const mismatch of [{ id: other }, { id: local }, { ask: turn() }, { mobile: turn() }, { revision: turn() }]) {
    reject({ ...reply, ...mismatch });
  }
  await f.outbox.chain;
  assert.equal(f.replies.length, count);
  noPlaintext(f);
});

for (const end of ['sent', 'expired', 'revoked', 'outbox read fault']) {
  test('mobile memory restart guard protects only an approved, live reply until ' + end, async t => {
    const { f, generate, reply } = await mobileMemory(t);
    const busy = () => f.workspace.memoryBusy();
    assert.equal(busy(), false);
    generate();
    assert.equal(busy(), false);
    f.ready = false;
    assert.deepEqual(f.call(1, reply), { state: 'accepted' });
    assert.equal(busy(), true);
    await f.outbox.chain;
    const pending = f.row();
    assert.equal(pending.state, 'pending');
    assert.equal(f.outbox.sending, false);
    assert.equal(busy(), true);
    if (end === 'outbox read fault') {
      const read = f.outbox.findByDedupe, get = f.outbox.get;
      try {
        f.outbox.findByDedupe = f.outbox.get = () => { throw new Error('fixture read unavailable'); };
        assert.equal(busy(), true);
      } finally {
        f.outbox.findByDedupe = read;
        f.outbox.get = get;
      }
      assert.equal(busy(), true);
    }
    if (end === 'expired') {
      f.time += 29999;
      assert.equal(busy(), true);
      f.time++;
      assert.equal(busy(), false);
    }
    if (end === 'revoked') {
      await f.send('撤销记忆');
      assert.equal(busy(), false);
    }
    f.ready = true;
    await f.outbox.drain();
    const deliver = end === 'sent' || end === 'outbox read fault';
    assert.equal(f.outbox.get(pending.id).state, deliver ? 'sent' : 'dead');
    assert.equal(busy(), false);
    assert.equal(f.replies.filter(text => text === answer).length, deliver ? 1 : 0);
    noPlaintext(f);
  });
}

test('mobile memory: a forged sending lease cannot reveal or consume the queued reply', async t => {
  const { f, generate, reply } = await mobileMemory(t);
  generate();
  f.ready = false;
  assert.deepEqual(f.call(1, reply), { state: 'accepted' });
  await f.outbox.chain;
  const pending = f.row();
  assert.equal(pending.state, 'pending');
  const forged = { ...pending, state: 'sending', attempts: 1, lockedUntil: f.time + 30000 };
  assert.throws(() => guardDelegationDelivery(f.service, forged), { permanent: true });
  assert.deepEqual(f.row(), pending);
  assert.ok(!f.replies.includes(answer));
  f.ready = true;
  await f.outbox.drain();
  assert.equal(f.row().state, 'sent');
  assert.equal(f.replies.filter(text => text === answer).length, 1);
  noPlaintext(f);
});

test('mobile memory: an expired selection cannot be offered again by replaying the original QQ event', async t => {
  const { f, generate, view, reply } = await mobileMemory(t);
  const time = Math.floor(f.time / 1000);
  generate();
  f.time += 30000;
  assert.ok(f.time < view.mobile.until);
  assert.ok(['invalid', 'denied'].includes(f.call(1, reply).state));
  await f.send(incomingQuestion, promptEvent, { time });
  assert.ok(!Object.hasOwn(f.call(1, inbox), 'mobile'));
  await f.send(incomingQuestion);
  const next = f.call(1, inbox).mobile;
  assert.equal(next.text, question);
  assert.notEqual(next.id, view.mobile.id);
  noPlaintext(f);
});

for (const reason of ['expired', 'revoked', 'replaced', 'deleted', 'restarted', 'owner changed']) {
  test('mobile memory: reject explicit send and suppress any pending delivery if ' + reason, async t => {
    for (const queued of [false, true]) {
      const { f, view, ask, reply, generate } = await mobileMemory(t);
      generate();
      f.ready = false;
      let pending;
      if (queued) {
        assert.deepEqual(f.call(1, reply), { state: 'accepted' });
        await f.outbox.chain;
        pending = f.row();
        assert.equal(pending.state, 'pending');
        assert.equal(pending.key, 'private:10001');
        noPlaintext(f);
      }
      if (reason === 'expired') f.time = view.mobile.until;
      if (reason === 'revoked') await f.send('撤销记忆');
      if (reason === 'replaced' || reason === 'deleted') {
        const mutate = { id: ask.id, revision: view.revision, turn: turn() };
        const result = f.call(1, reason === 'deleted' ? { op: 'memoryForget', ...mutate } :
          { op: 'memorySave', ...mutate, kind: 'fact', sensitivity: 'private', days: 7, text: '已换成其他演练内容' });
        assert.equal(result.outcome, reason === 'deleted' ? 'forgotten' : 'saved');
      }
      if (reason === 'restarted') f.restart();
      if (reason === 'owner changed') {
        f.cfg.ownerQQ = '10002';
        f.service.summary();
        f.cfg.ownerQQ = '10001';
      }
      if (!queued) assert.ok(['denied', 'invalid'].includes(f.call(1, reply).state));
      f.ready = true;
      await f.outbox.drain();
      if (pending) assert.equal(f.outbox.get(pending.id).state, 'dead');
      assert.ok(!f.replies.includes(answer));
      noPlaintext(f);
    }
  });
}

test('owner memory: stored material remains separate from ordinary context, cards, unselected turns and QQ', async t => {
  const f = fixture(t), fact = '创作时最喜欢听海浪声';
  await f.authorize();
  const saved = f.save(fact);
  assert.equal(saved.state, 'ready');
  assert.ok(JSON.stringify(f.call(1, current)).includes(fact));
  await f.open();
  assert.ok(!JSON.stringify(f.context()).includes(fact));
  const local = f.ask('我的委托');
  assert.equal(local.inference, undefined);
  assert.ok(!JSON.stringify(local.dialog).includes(fact));
  const ordinary = f.ask('你喜欢什么声音？');
  assert.equal(ordinary.inference.text, '你喜欢什么声音？');
  assert.ok(!JSON.stringify(ordinary).includes(fact));
  assert.equal(f.workspace.dialogShared(), null);
  await f.send('撤销记忆');
  assert.ok(!f.all().includes(fact));
  f.restart();
  assert.equal(f.call(1, current).state, 'denied');
  await f.authorize();
  assert.ok(JSON.stringify(f.call(1, current)).includes(fact));
  assert.ok(!f.replies.join('').includes(fact));
});

// Each invocation runs after the preceding Node process has exited. Keep
// the same peer and clock window so denial cannot be explained by expiry.
async function memoryProcess(createMemoryWorkspace) {
  const { default: assert } = await import('node:assert/strict');
  const { readFileSync } = await import('node:fs');
  const { stateDir, keyFile, peer, at, previous, op, text } = JSON.parse(readFileSync(0, 'utf8'));
  const memory = createMemoryWorkspace({
    memoryOptions: { stateDir, keyFile, checkKey: file => file === keyFile },
    owner: () => 'owner:10001', target: () => 'private:10001', allowed: () => true, now: () => at,
  });
  const call = body => memory.execute(peer, body, at + 5000, () => true);
  const read = () => call({ op: 'memoryRead' });
  const stale = previous?.item && { op: 'memoryForget', id: previous.item.id,
    revision: previous.revision, turn: 'f'.repeat(32) };
  assert.deepEqual(read(), { state: 'denied' });
  if (previous) {
    assert.ok(at < previous.until);
    assert.equal(memory.active(previous.grant), false);
    if (stale) assert.deepEqual(call(stale), { state: 'denied' });
  }
  const pending = call({ op: 'memoryConnect' });
  assert.equal(pending.state, 'pending');
  if (previous) {
    assert.equal(memory.consent('授权记忆 ' + previous.code, at).committed, undefined);
    assert.deepEqual(read(), pending);
  }
  const grant = memory.consent('授权记忆 ' + pending.code, at);
  grant.committed();
  assert.equal(memory.active(grant.id), true);
  const before = read();
  assert.equal(before.state, 'ready');
  assert.deepEqual(before.items, previous?.item ? [previous.item] : []);
  if (stale) {
    assert.notEqual(before.revision, previous.revision);
    assert.equal(call(stale).outcome, 'stale');
    assert.deepEqual(read().items, before.items);
  }
  if (op) {
    // A stale response rotates the visible revision, so edit only the refreshed view.
    const write = { op, id: previous?.item?.id ?? '', revision: read().revision, turn: 'a'.repeat(32) };
    if (op === 'memorySave') Object.assign(write, { text, kind: 'fact', sensitivity: 'private', days: 7 });
    const result = call(write);
    assert.equal(result.outcome, op === 'memorySave' ? 'saved' : 'forgotten');
  }
  const after = read();
  assert.equal(after.state, 'ready');
  assert.deepEqual(after.items.map(row => row.text), text ? [text] : []);
  const [item] = after.items;
  if (item && previous) {
    assert.equal(item.id, previous.item.id);
    assert.equal(item.createdAt, previous.item.createdAt);
    assert.equal(item.updatedAt, at);
  }
  process.stdout.write(JSON.stringify({ code: pending.code, grant: grant.id, until: after.until,
    revision: after.revision, item }));
}

test('owner memory: fresh Node processes keep encrypted edits and deletion but never inherit approval', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memory-restart-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'repo', 'state'), keyFile = path.join(dir, 'memory.key');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' });
  const peer = createIdentity().publicKey;
  const moduleURL = new URL('../runtime/kernel/workspace-memory.js', import.meta.url).href;
  const source = 'import { createMemoryWorkspace } from ' + JSON.stringify(moduleURL) +
    '; await (' + memoryProcess.toString() + ')(createMemoryWorkspace);';
  const first = '演练中习惯早晨阅读海洋故事', edited = '演练中改为傍晚阅读海洋故事';
  let previous, at = Date.UTC(2026, 11, 16, 2);
  for (const [op, text] of [['memorySave', first], ['memorySave', edited], ['memoryForget'], []]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
      windowsHide: true, cwd: dir, env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8',
      input: JSON.stringify({ stateDir, keyFile, peer, at, previous, op, text }),
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    previous = JSON.parse(child.stdout);
    at += 2000;
    const encrypted = fs.readFileSync(path.join(stateDir, 'private-memory.v1.sqlite'));
    assert.ok(encrypted.length && !encrypted.includes(first) && !encrypted.includes(edited));
  }
});
