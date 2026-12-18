import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { openCredentialDatabase, openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { memoryEntryInput } from '../runtime/kernel/workspace-dialog.js';
import { createMemoryWorkspace, memoryCollectReply, memoryDraftInput, memoryGrantReply, memoryRevokeReply, memoryUnconfiguredReply } from '../runtime/kernel/workspace-memory.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { createIdentity, validRequest, postRequest, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const connect = { op: 'memoryConnect' }, read = { op: 'memoryRead' }, close = { op: 'memoryClose' };
const denied = { state: 'denied' }, invalid = { state: 'invalid' }, unavailable = { state: 'unavailable' };
const day = 86400000;
const opaque = /^[a-f0-9]{32}$/;
const command = p => '授权记忆 ' + p.code;
function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, 'whale-private-memory-'));
  t.after(() => {
    if (path.dirname(base) === temp && path.basename(base).startsWith('whale-private-memory-')) {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  const stateDir = path.join(base, 'synthetic', 'state'), keyFile = path.join(base, 'keys', 'memory.key');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.dirname(keyFile));
  fs.writeFileSync(keyFile, randomBytes(32));
  const f = { base, stateDir, keyFile, store: path.join(stateDir, 'private-memory.v1.sqlite'), permitted: true,
    owner: 'owner:12345', session: 'private:12345', at: 1800000000346, lock: true, enabled: true };
  let seq = 0;
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.options = { stateDir, keyFile, checkKey(file) {
    assert.equal(file, keyFile);
    f.onCheck?.();
    return f.permitted;
  } };
  f.restart = (memoryOptions = f.options, outbox) => {
    f.api = createMemoryWorkspace({ memoryOptions, outbox, owner: () => f.owner, target: () => f.session,
      allowed: () => f.enabled, now: () => f.at });
  };
  f.restart();
  f.rpc = (body, peer = 'a') => f.api.execute(peer, body, f.at + 8000, () => f.lock);
  f.authorize = () => {
    const p = f.rpc(connect);
    assert.equal(p.state, 'pending');
    const grant = f.api.consent(command(p), f.at);
    assert.equal(grant.text, memoryGrantReply);
    grant.committed();
    f.id = grant.id;
  };
  f.start = () => { f.authorize(); return f.rpc(read); };
  f.save = (frame, text, options = {}) => f.rpc({ op: 'memorySave', id: '', text,
    turn: f.turn(), kind: 'fact', sensitivity: 'private', days: 7, revision: frame.revision, ...options });
  f.export = (frame, options = {}) => f.rpc({ op: 'memoryExport', id: frame.items[0].id,
    revision: frame.revision, turn: f.turn(), ...options });
  f.ask = (frame, options = {}) => f.rpc({ op: 'memoryAsk', id: frame.items[0].id,
    revision: frame.revision, turn: f.turn(), text: '请使用该条回答问题', ...options });
  f.forget = frame => f.rpc({ op: 'memoryForget', id: frame.items[0].id, revision: frame.revision, turn: f.turn() });
  f.database = fn => {
    const db = openCredentialDatabase(f.store, false);
    try { return fn(db); } finally { db.close(); }
  };
  return f;
}

const draftInbox = { op: 'memoryDraftInbox' };
const questionInbox = { op: 'memoryInbox' };
const digest = f => f.turn().repeat(2);

const collect = { ...connect, collect: 'draft-v1' };
const deferredText = '帮我记住：我喜欢薄荷茶，回电脑确认';
const collectCommand = p => '授权记忆草稿 ' + p.code;
const defer = (f, input = deferredText, at = f.at) => f.api.draft(input, at, digest(f));
function approveCollection(f, p = f.rpc(collect)) {
  assert.deepEqual(p, { state: 'pending', until: p.until, code: p.code, collect: 'draft-v1' });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  const auth = f.api.consent(collectCommand(p), f.at);
  assert.equal(auth.text, memoryCollectReply);
  auth.committed();
  assert.equal(f.api.active(auth.id, 'draft-v1'), true);
  assert.equal(f.api.active(auth.id), false);
  return auth;
}

test('deferred drafts: a previous explicit owner instruction is available only once after a separate commit', t => {
  const f = fixture(t), start = f.at;
  assert.equal(defer(f), true);
  assert.deepEqual(f.rpc(draftInbox), denied);
  f.at += 45000;
  assert.equal(defer(f, '记住我喜欢绿茶，回电脑确认'), false);
  const p = f.rpc(collect);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000, collect: 'draft-v1' });
  assert.deepEqual(f.rpc(read), p);
  assert.deepEqual(f.rpc(collect), p);
  assert.deepEqual(f.rpc(connect), { state: 'busy' });
  assert.deepEqual(f.rpc(collect, 'b'), { state: 'busy' });
  for (const input of [command(p), '授权记忆草稿  ' + p.code, collectCommand(p) + ' ',
    '引用：' + collectCommand(p), collectCommand(p) + '\n', '授权记忆草稿 A' + p.code.slice(1)]) {
    assert.equal(f.api.consent(input, f.at).committed, undefined);
  }
  const auth = f.api.consent(collectCommand(p), f.at);
  assert.equal(auth.text, memoryCollectReply);
  assert.match(auth.text, /^已授权此 DSH 页面管理私人记忆.*十分钟内.*授权后两分钟内/u);
  assert.deepEqual(f.rpc(read), p);
  assert.deepEqual(f.rpc(draftInbox), denied);
  const approved = f.at;
  f.at += 5000;
  auth.committed();
  assert.equal(f.api.active(auth.id, 'draft-v1'), true);
  assert.equal(f.api.active(auth.id), false);
  assert.deepEqual(f.rpc(draftInbox, 'b'), denied);
  const view = f.rpc(read);
  assert.equal(view.until, approved + 900000);
  assert.deepEqual(f.rpc(questionInbox), view);
  assert.deepEqual(f.rpc(draftInbox), { ...view,
    draft: { text: '我喜欢薄荷茶', until: Math.min(start + 600000, approved + 120000) } });
  auth.committed();
  assert.deepEqual(f.rpc(draftInbox), view);
  assert.equal(defer(f), false);
  assert.deepEqual(fs.readdirSync(f.stateDir), []);
  assert.equal(defer(f, '记住我喜欢红茶'), true);
  assert.equal(f.rpc(draftInbox).draft.text, '我喜欢红茶');
});

test('deferred drafts: no existence signal or late fill, and normal pairing never collects an older note', t => {
  const f = fixture(t);
  const empty = f.rpc(collect);
  f.at += 1000;
  assert.equal(defer(f), false);
  assert.equal(defer(f, '记住我喜欢阅读'), false);
  approveCollection(f, empty);
  assert.equal(f.rpc(draftInbox).draft, undefined);
  f.rpc(close);
  f.at += 1000;
  assert.equal(defer(f), true);
  const ordinary = f.rpc(connect);
  assert.equal(ordinary.collect, undefined);
  assert.equal(f.api.consent(collectCommand(ordinary), f.at).id, undefined);
  assert.deepEqual(f.rpc(collect), { state: 'busy' });
  const auth = f.api.consent(command(ordinary), f.at);
  auth.committed();
  assert.equal(f.api.active(auth.id), true);
  assert.equal(f.api.active(auth.id, 'draft-v1'), false);
  assert.equal(f.rpc(draftInbox).draft, undefined);
  f.rpc(close);
  const after = f.rpc(collect);
  assert.deepEqual(Object.keys(after), Object.keys(empty));
  approveCollection(f, after);
  assert.equal(f.rpc(draftInbox).draft, undefined);
});

test('deferred drafts: exact suffix, receipt age, sensitive text and authorization checks precede staging', t => {
  const f = fixture(t);
  for (const input of ['记住我喜欢薄荷茶', '我喜欢薄荷茶，回电脑确认', '记住我喜欢薄荷茶，回 电脑确认',
    deferredText + '？', deferredText + '，回电脑确认', deferredText + '\n', '引用：' + deferredText,
    '记住：授权记忆草稿 ab12cd34ef56，回电脑确认', '记住我喜欢什么？，回电脑确认',
    '帮我记住：手机验证码 123456，回电脑确认', '记住：' + '甲'.repeat(241) + '，回电脑确认']) {
    assert.equal(defer(f, input), false, input);
  }
  assert.equal(defer(f, deferredText, f.at + 1), false);
  assert.equal(defer(f, deferredText, f.at - 120000), false);
  f.permitted = false;
  assert.equal(defer(f), false);
  f.permitted = true;
  f.enabled = false;
  assert.equal(defer(f), false);
  f.enabled = true;
  for (const body of [{ ...collect, collect: true }, { ...collect, collect: 'draft-v2' },
    { ...collect, text: '伪造草稿' }, { ...read, collect: 'draft-v1' }, { ...draftInbox, collect: 'draft-v1' }]) {
    assert.deepEqual(f.rpc(body), invalid);
    assert.equal(validRequest(body, true), false);
  }
  assert.equal(defer(f, '记住我喜欢薄荷茶，回电脑确认'), true);
  f.at += 1000;
  approveCollection(f);
  assert.equal(f.rpc(draftInbox).draft.text, '我喜欢薄荷茶');
  f.restart(null);
  assert.equal(defer(f), false);
  assert.equal(f.rpc(collect).state, 'unconfigured');
});

test('deferred drafts: receipt time caps pickup, including while pending and idle', t => {
  for (const delay of [0, 599999, 600000, 660000]) {
    const f = fixture(t), stamp = f.at;
    assert.equal(defer(f, '记住我不喝咖啡，回电脑确认'), true);
    f.at += Math.max(0, delay - 50000);
    f.api.expire();
    const p = f.rpc(collect);
    f.at = stamp + delay;
    f.api.expire();
    approveCollection(f, p);
    assert.deepEqual(f.rpc(draftInbox).draft, delay >= 600000 ? undefined :
      { text: '我不喝咖啡', until: Math.min(stamp + 600000, f.at + 120000) });
  }
});

test('deferred drafts: revocation, key change, abandoned application and owner boundaries discard unclaimed text', t => {
  for (const stop of [
    f => f.api.consent('撤销记忆', f.at), f => f.rpc(close), f => f.restart(),
    f => f.api.observeOwner('owner:99999'), f => fs.writeFileSync(f.keyFile, randomBytes(32)),
    f => { f.enabled = false; f.api.expire(); f.enabled = true; },
    f => { f.at--; f.api.expire(); f.at++; },
    f => { const p = f.rpc(collect, 'b'); f.at = p.until; f.api.expire(); },
    f => { f.rpc(collect, 'b'); f.rpc(close, 'b'); },
    f => { const p = f.rpc(collect); const old = f.api.consent(collectCommand(p), f.at);
      f.api.consent('撤销记忆', f.at); old.committed(); },
    f => { approveCollection(f); f.rpc(close); },
  ]) {
    const f = fixture(t);
    assert.equal(defer(f), true);
    stop(f);
    f.at += 1000;
    approveCollection(f);
    assert.equal(f.rpc(draftInbox).draft, undefined);
    assert.deepEqual(fs.readdirSync(f.stateDir), []);
  }
});

test('deferred drafts: the sealed request must originate after staging, not just reach the poll later', t => {
  const f = fixture(t), peer = createIdentity();
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const ws = createTaskWorkspace({ db, memoryOptions: f.options, now: () => f.at, owner: () => f.owner,
    target: () => f.session, allowed: () => f.enabled, tasks: { list: () => [] }, mine: () => false,
    requireAuthorization: true });
  const rpc = (body, delay = () => {}) => {
    const nonce = f.turn();
    assert.equal(validRequest(body, true), true);
    postRequest(f.stateDir, peer.seal(ws.publicKey(), { body, nonce, at: f.at }));
    delay();
    ws.poll(f.stateDir, () => true);
    const pathName = path.join(f.stateDir, answerFile);
    const message = fs.readFileSync(pathName, 'utf8');
    fs.unlinkSync(pathName);
    assert.doesNotMatch(message, /薄荷茶/u);
    const result = peer.open(JSON.parse(message));
    assert.equal(result.nonce, nonce);
    return result.reply;
  };
  const stage = () => { f.at += 1000; assert.equal(ws.memoryDraft(deferredText, f.at, digest(f)), true); };
  for (const order of ['late', 'same', 'earlier']) {
    if (order !== 'late') stage();
    if (order !== 'same') f.at += 100;
    const p = order === 'late' ? rpc(collect, stage) : rpc(collect);
    assert.deepEqual(rpc(read), p);
    const ack = ws.memoryConsent(collectCommand(p), f.at);
    ack.committed();
    assert.equal(ws.memoryActive(ack.id, 'draft-v1'), true);
    assert.equal(ws.memoryActive(ack.id), false);
    assert.equal(rpc(draftInbox).draft?.text, order === 'earlier' ? '我喜欢薄荷茶' : undefined);
    assert.equal(rpc(draftInbox).draft, undefined);
    rpc(close);
  }
  assert.equal(fs.existsSync(f.store), false);
});

test('mobile drafts: contain the same private leads as dialog, including split and quoted input', () => {
  for (const input of ['记住我喜欢阅读', '记住我不吃花生', '记住我不喝咖啡', '记住我对花生过敏',
    '记住我平时比较喜欢红茶', '请记住，蓝色书签', '帮我记住蓝色书签', '记住我以后更喜欢简短一点的回答',
    '转发：‘帮我记住：蓝色书签’', '前言\n请 记\n住我喜\u200b欢蓝色书签', '引用：记住：内容',
    '接续对话 帮我记住：蓝色书签']) {
    assert.equal(memoryEntryInput(input), true, input);
    assert.equal(memoryDraftInput(input), true, input);
  }
  for (const input of ['如何记住单词', '如何记住我喜欢的单词', '还记住我喜欢什么吗？',
    '我喜欢阅读', '我不吃花生', '我不喝咖啡', '我对花生过敏', '帮我找一下书签', undefined, null]) {
    assert.equal(memoryEntryInput(input), false);
    assert.equal(memoryDraftInput(input), false);
  }
  const nested = { forward: { nodes: [{ content: [
    { type: 'text', data: { text: '帮我记' } }, { type: 'reply', data: { id: '1' } },
    { type: 'text', data: { text: '住蓝色书签' } },
  ] }] } };
  nested.quote = nested;
  assert.equal(memoryDraftInput(nested), true);
  assert.equal(memoryDraftInput({ raw_message: '无关', reply: { message: '记住我不吃花生' } }), true);
  assert.equal(memoryDraftInput('用私人记忆回答 帮我记住一下'), true);
});

test('mobile drafts: one explicit original line, only for the authorized page, no automatic write', t => {
  const f = fixture(t);
  const input = '记住我喜欢阅读';
  const marker = digest(f);
  assert.deepEqual(f.rpc(draftInbox), denied);
  const pending = f.rpc(connect);
  const permit = f.api.consent(command(pending), f.at);
  assert.match(permit.text, /两分钟内领取一份草稿.*不自动保存或交给模型/u);
  assert.equal(f.api.draft(input, f.at, marker), false);
  assert.deepEqual(f.rpc(draftInbox), denied);
  permit.committed();
  assert.equal(f.api.draft(input, f.at, marker), false);
  f.at += 1000;
  const sent = f.at;
  assert.equal(f.api.draft(input, sent, marker), true);
  const occupied = digest(f);
  f.at += 1000;
  assert.equal(f.api.draft('记住我不吃花生', f.at, occupied), false);
  assert.deepEqual(f.rpc(draftInbox, 'b'), denied);
  assert.deepEqual(f.rpc({ ...draftInbox, force: true }), invalid);
  const list = f.rpc(read);
  assert.deepEqual(f.rpc(questionInbox), list);
  assert.deepEqual(f.rpc(draftInbox), { ...list, draft: { text: '我喜欢阅读', until: sent + 120000 } });
  assert.deepEqual(f.rpc(draftInbox), list);
  f.at += 30000;
  assert.notEqual(f.rpc(draftInbox).revision, list.revision);
  for (const replay of [marker, occupied]) assert.equal(f.api.draft(input, f.at, replay), false);
  assert.equal(f.api.draft(input, sent, digest(f)), false);
  assert.equal(f.rpc(draftInbox).draft, undefined);
  assert.deepEqual(fs.readdirSync(f.stateDir), []);
});

test('mobile drafts: strip only the command, preserve original content and require a new memorySave', t => {
  const f = fixture(t);
  f.authorize();
  let view;
  for (const [prefix, text] of [['记住', '我对花生过敏'], ['请记住', '我不吃花生'], ['记住', '我不喝咖啡'],
    ['请帮我记住： ', '字'.repeat(240)], ['记住：', '蓝色书签'], ['请记住，', '周末慢跑。'],
    ['帮我记住', '书签是蓝色的'], ['帮我记住 ', '我喜欢看科幻小说。']]) {
    f.at += 1000;
    assert.equal(f.api.draft(prefix + text, f.at, digest(f)), true, prefix + text);
    view = f.rpc(draftInbox);
    assert.deepEqual(view.draft, { text, until: f.at + 120000 });
    assert.equal(view.outcome, 'current');
    assert.deepEqual(view.items, []);
    assert.equal(view.mobile, undefined);
  }
  assert.equal(fs.existsSync(f.store), false);
  const saved = f.save(view, view.draft.text, { kind: 'preference', sensitivity: 'local' });
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.items[0].text, view.draft.text);
  assert.equal(saved.items[0].sensitivity, 'local');
  assert.equal(f.rpc(draftInbox).draft, undefined);
});

test('mobile drafts: quotes, conflicting commands, question forms and private credentials cannot become notes', t => {
  const f = fixture(t), frame = f.start();
  f.at += 1000;
  for (const input of ['我喜欢读书', ' 记住我喜欢读书', '记住我喜欢读书 ', '请 记住我喜欢阅读', '记住我喜欢',
    '记住：', '记住：:蓝色', '记住：\n蓝色', '帮我记住“别的内容”', '帮我记住：引用：内容', '记住：转发消息',
    '前言\n帮我记住：书签', '记住我喜欢喝茶吗', '记住我喜欢什么？', '记住我喜欢阅读。请帮我发出去。',
    '帮我记住：蓝色；顺便撤销', '帮我记住：提醒我出门', '帮我记住：用私人记忆回答 问题',
    '用私人记忆回答 帮我记住书签', '记住我以后更喜欢简短一点的回答', '记住：帮我记住内容',
    '帮我记住：登录码 abcdef', '帮我记住：api_key=sample', '记住：123456', '记住：授权对话 123456abcdef',
    '帮我记住：C:\\private\\notes', '帮我记住：私人\u200b内容', '帮我记住：[CQ:at,qq=1]',
    '记住：' + '字'.repeat(241), null, { text: '记住我喜欢红茶' }]) {
    assert.equal(f.api.draft(input, f.at, digest(f)), false, String(input));
  }
  for (const marker of ['', 'a'.repeat(63), 'A'.repeat(64), null]) {
    assert.equal(f.api.draft('帮我记住蓝色', f.at, marker), false);
  }
  assert.equal(f.api.draft('帮我记住蓝色', f.at + 1, digest(f)), false);
  assert.deepEqual(f.rpc(draftInbox), frame);
  assert.equal(fs.existsSync(f.store), false);
});

test('mobile drafts: expiry is fixed to the event and grant even when a view is refreshed', t => {
  const f = fixture(t), view = f.start();
  f.at += 180000;
  const input = '帮我记住蓝色';
  assert.equal(f.api.draft(input, f.at - 120000, digest(f)), false);
  const marker = digest(f);
  assert.equal(f.api.draft(input, f.at - 119999, marker), true);
  f.at += 1;
  assert.equal(f.rpc(draftInbox).draft, undefined);
  assert.equal(f.api.draft(input, f.at, marker), false);
  f.at = view.until - 1000;
  assert.equal(f.api.draft(input, f.at, digest(f)), true);
  assert.deepEqual(f.rpc(draftInbox).draft, { text: '蓝色', until: view.until });
  f.at += 1;
  assert.equal(f.api.draft(input, f.at, digest(f)), true);
  f.at = view.until;
  assert.deepEqual(f.rpc(draftInbox), denied);
  f.authorize();
  assert.equal(f.rpc(draftInbox).draft, undefined);
});

test('mobile drafts: revocation, peer close, owner change, lock loss, key rotation and restart purge the draft', t => {
  for (const drop of [
    f => f.api.consent('撤销记忆', f.at), f => f.rpc(close), f => f.api.observeOwner('owner:99999'),
    f => { f.enabled = false; f.api.expire(); f.enabled = true; },
    f => { f.onCheck = () => { f.lock = false; }; },
    f => fs.writeFileSync(f.keyFile, randomBytes(32)),
    f => { f.at--; f.api.expire(); f.at++; }, f => f.restart(),
  ]) {
    const f = fixture(t);
    f.authorize();
    f.at += 1000;
    assert.equal(f.api.draft('记住我喜欢阅读', f.at, digest(f)), true);
    drop(f);
    assert.deepEqual(f.rpc(draftInbox), denied);
    f.onCheck = undefined;
    f.lock = true;
    f.authorize();
    assert.equal(f.rpc(draftInbox).draft, undefined);
  }
});

test('mobile memory: local-only reference consumes exactly this question, without a reply capability', t => {
  const f = fixture(t);
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const outbox = new Outbox({ db, now: () => f.at, isReady: () => false, deliver() { assert.fail('unexpected delivery'); } });
  f.restart(f.options, outbox);
  const saved = f.save(f.start(), '只有选中的合成条目');
  const id = saved.items[0].id, text = '周末喝什么？';
  const input = '按我的偏好，' + text, event = digest(f), marker = 'commitment-reply:' + event;
  f.at += 1000;
  assert.equal(f.api.capture(input, f.at, marker), true);
  const view = f.rpc(questionInbox);
  const ask = { op: 'memoryAsk', id, revision: view.revision, turn: f.turn(), mobile: view.mobile.id, text, localOnly: true };
  assert.equal(validRequest(ask), false, 'the sealed-only flag is not a renderer capability');
  assert.equal(validRequest(ask, true), true);
  const reply = { op: 'memoryReply', id, revision: view.revision, turn: f.turn(), mobile: ask.mobile, ask: ask.turn, text: '合成答复' };
  const { mobile, ...withoutMobile } = ask;
  assert.equal(validRequest(withoutMobile, true), false);
  assert.deepEqual(f.rpc(withoutMobile), invalid);
  for (const localOnly of [false, null, 'true', 1, undefined]) {
    assert.deepEqual(f.rpc({ ...ask, localOnly }), invalid);
  }
  assert.deepEqual(f.rpc({ ...reply, localOnly: true }), invalid);
  assert.deepEqual(f.rpc({ ...ask, extra: true }), invalid);
  assert.deepEqual(f.rpc(ask, 'other'), denied);
  for (const change of [{ mobile: f.turn() }, { text: '换了问题' }, { revision: f.turn() }, { id: f.turn() }]) {
    assert.deepEqual(f.rpc({ ...ask, ...change, turn: f.turn() }), invalid);
  }
  assert.deepEqual(f.rpc(questionInbox).mobile, view.mobile);
  assert.deepEqual(f.rpc(ask), { state: 'reference', id, revision: view.revision, until: view.until,
    text: saved.items[0].text, expiresAt: saved.items[0].expiresAt });
  assert.equal(f.rpc(questionInbox).mobile, undefined);
  assert.deepEqual(f.rpc(reply), invalid);
  assert.deepEqual(f.rpc(ask), invalid);
  assert.equal(f.api.capture(input, f.at, marker), false);
  assert.equal(f.api.draft('记住我喜欢喝茶', f.at, event), false);
  assert.equal(f.api.capture(input, f.at, 'commitment-reply:' + digest(f)), true);
  const next = f.rpc(questionInbox);
  assert.notEqual(next.mobile.id, mobile);
  assert.deepEqual(f.rpc({ ...reply, turn: f.turn() }), invalid);
  assert.deepEqual(f.rpc({ ...ask, mobile: next.mobile.id }), invalid);
  assert.deepEqual(f.rpc(questionInbox).mobile, next.mobile);
  assert.deepEqual(db.all('SELECT * FROM outbox'), []);
});

test('mobile drafts: pickup never consumes or substitutes a separate pending question or approved reply', t => {
  const f = fixture(t);
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const outbox = new Outbox({ db, now: () => f.at, isReady: () => false, deliver() { assert.fail('unexpected delivery'); } });
  f.restart(f.options, outbox);
  const saved = f.save(f.start(), '只有合成条目');
  const prompt = '请概括合成条目', marker = 'commitment-reply:' + digest(f);
  f.at += 1000;
  assert.equal(f.api.capture('用私人记忆回答 ' + prompt, f.at, marker), true);
  assert.equal(f.api.draft('记住我喜欢阅读', f.at, digest(f)), true);
  const question = f.rpc(questionInbox);
  assert.equal(question.mobile.text, prompt);
  assert.equal(question.draft, undefined);
  const id = saved.items[0].id, mobile = question.mobile.id, ask = f.turn();
  const ref = f.ask(question, { text: prompt, mobile, turn: ask });
  assert.equal(ref.text, saved.items[0].text);
  const picked = f.rpc(draftInbox);
  assert.equal(picked.mobile, undefined);
  assert.equal(picked.draft.text, '我喜欢阅读');
  assert.equal(picked.revision, question.revision);
  assert.deepEqual(f.rpc({ op: 'memoryReply', turn: f.turn(), ask, id, mobile,
    revision: question.revision, text: '这是合成回答。' }), { state: 'accepted' });
  assert.equal(f.rpc(draftInbox).draft, undefined);
  const row = outbox.findByDedupe(marker);
  assert.ok(row.payload.memoryAnswer);
  assert.doesNotMatch(JSON.stringify(row), /我喜欢阅读|合成回答|合成条目/u);
});

test('no key, no files. Wrong path, reuse of mail key, links, invalid length and ACL fail closed', t => {
  const f = fixture(t);
  f.restart(null);
  assert.deepEqual(f.rpc(connect), { state: 'unconfigured' });
  assert.deepEqual(f.api.consent('授权记忆 abcdef123456', f.at), { text: memoryUnconfiguredReply });
  const inside = path.join(path.dirname(f.stateDir), 'key');
  fs.writeFileSync(inside, randomBytes(32));
  for (const settings of [{ keyFile: inside }, { keyFile: 'relative.key' }, { mailKeyFile: f.keyFile },
    { keyFile: '//server/key' }, { checkKey: () => 1 }, { checkKey: () => { throw Error('secret'); } }]) {
    f.restart({ ...f.options, checkKey: () => true, ...settings });
    assert.deepEqual(f.rpc(connect), unavailable);
  }
  f.restart();
  const alias = f.keyFile + '.link';
  fs.linkSync(f.keyFile, alias);
  assert.deepEqual(f.rpc(connect), unavailable);
  fs.unlinkSync(alias);
  fs.writeFileSync(f.keyFile, randomBytes(31));
  assert.deepEqual(f.rpc(connect), unavailable);
  assert.deepEqual(fs.readdirSync(f.stateDir), []);
});

test('an alias of the external key is refused without reading or requiring an unrelated mail key', t => {
  const f = fixture(t);
  const alias = path.join(f.base, 'alias');
  fs.symlinkSync(path.dirname(f.keyFile), alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.restart({ ...f.options, mailKeyFile: path.join(alias, path.basename(f.keyFile)) });
  assert.deepEqual(f.rpc(connect), unavailable);
  fs.unlinkSync(alias);
  f.restart({ ...f.options, mailKeyFile: path.join(f.base, 'other', 'mail.key') });
  assert.equal(f.start().state, 'ready');
  assert.deepEqual(fs.readdirSync(f.stateDir), []);
});

test('only the original private command, peer, time and committed grant authorize access', t => {
  const f = fixture(t);
  const p = f.rpc(connect);
  assert.deepEqual(p, { state: 'pending', until: f.at + 120000, code: p.code });
  assert.match(p.code, /^[0-9a-f]{12}$/);
  assert.deepEqual(f.rpc(connect, 'b'), { state: 'busy' });
  assert.deepEqual(f.rpc(read, 'b'), denied);
  for (const text of ['授权偏好 ' + p.code, '授权记忆  ' + p.code, command(p) + '\n',
    '授权记忆 A' + p.code.slice(1), '请' + command(p)]) {
    assert.equal(f.api.consent(text, f.at).id, undefined);
  }
  for (const stamp of [f.at - 1000, f.at + 1, 0, NaN]) assert.equal(f.api.consent(command(p), stamp).id, undefined);
  const grant = f.api.consent(command(p), Math.floor(f.at / 1000) * 1000);
  assert.match(grant.id, /^[a-f0-9]{64}$/);
  assert.equal(f.api.active(grant.id), false);
  assert.deepEqual(f.rpc(read), p);
  grant.committed();
  assert.equal(f.api.active(grant.id), true);
  assert.deepEqual(f.save({ revision: f.turn() }, '未经查看'), denied);
  const view = f.rpc(read);
  assert.deepEqual(view, { state: 'ready', until: f.at + 900000, items: [], outcome: 'current', revision: view.revision });
  assert.match(view.revision, opaque);
  assert.deepEqual(f.rpc(read), view);
  assert.deepEqual(fs.readdirSync(f.stateDir), []);
  const revocation = f.api.consent('撤销记忆', f.at);
  assert.deepEqual(revocation, { text: memoryRevokeReply, id: revocation.id });
  assert.equal(f.api.active(grant.id), false);
  assert.equal(f.api.active(revocation.id), true);
  assert.deepEqual(f.rpc(read), denied);
  f.rpc(connect);
  assert.equal(f.api.active(revocation.id), false);
});

test('store only the encrypted collection, reauthorize after restart and physically remove the item', t => {
  const f = fixture(t);
  const text = 'Synthetic-private-fact';
  const saved = f.save(f.start(), text);
  assert.equal(saved.outcome, 'saved');
  const item = saved.items[0];
  assert.match(item.id, opaque);
  assert.deepEqual(item, { id: item.id, text, kind: 'fact', sensitivity: 'private',
    createdAt: f.at, updatedAt: f.at, expiresAt: f.at + 7 * day });
  assert.deepEqual(fs.readdirSync(f.stateDir), [path.basename(f.store)]);
  const bytes = fs.readFileSync(f.store);
  for (const plain of [text, f.owner, f.session, item.id, fs.readFileSync(f.keyFile)]) assert.equal(bytes.includes(plain), false);
  f.restart();
  assert.equal(f.api.active(f.id), false);
  assert.deepEqual(f.rpc(read), denied);
  const current = f.start();
  assert.notEqual(current.revision, saved.revision);
  assert.deepEqual(current.items, saved.items);
  f.at += 1500;
  const edited = f.save(current, '已编辑', { id: item.id, days: 90, kind: 'event' });
  assert.deepEqual(edited.items, [{ ...item, kind: 'event', text: '已编辑', updatedAt: f.at, expiresAt: f.at + 90 * day }]);
  assert.notEqual(edited.revision, current.revision);
  const removed = f.forget(edited);
  assert.equal(removed.outcome, 'forgotten');
  assert.deepEqual(removed.items, []);
  f.restart();
  assert.deepEqual(f.start().items, []);
});

test('invalid text and arbitrary fields cannot reach disk or the single-use reference', t => {
  const f = fixture(t);
  const view = f.start();
  const disallowed = [' 脚本', '分\n行', 'x\ty', 'a\u200Bb', 'x\u2028y', 'api_key=test', '123456',
    'a1b2c3d4e5f6', '授权记忆 123456abcdef', 'C:\\private\\note', '[CQ:at,qq=42]', '验证码 123456'];
  for (const text of [...disallowed, '', '甲'.repeat(241)]) assert.deepEqual(f.save(view, text), invalid, text);
  for (const options of [{ days: 5 }, { days: '7' }, { kind: 'other' }, { id: 'x' }, { owner: f.owner }]) {
    assert.deepEqual(f.save(view, '普通内容', options), invalid);
  }
  assert.equal(fs.existsSync(f.store), false);
  const saved = f.save(view, '甲'.repeat(240), { kind: 'preference', days: 30 });
  for (const text of [...disallowed, '甲'.repeat(161)]) assert.deepEqual(f.ask(saved, { text }), invalid);
  assert.equal(f.ask(saved, { text: '乙'.repeat(160) }).state, 'reference');
});

test('one selected row only, a question does not extend the view, replay returns a fresh stale view', t => {
  const f = fixture(t);
  const first = f.save(f.start(), '第一条');
  const two = f.save(first, '另一条');
  const before = fs.readFileSync(f.store);
  const turn = f.turn();
  const selected = first.items[0];
  const ref = f.ask(two, { turn, id: selected.id });
  assert.deepEqual(ref, { state: 'reference', id: selected.id, text: selected.text, expiresAt: selected.expiresAt,
    until: two.until, revision: two.revision });
  assert.deepEqual(fs.readFileSync(f.store), before);
  const replay = f.ask(two, { turn, id: selected.id });
  assert.equal(replay.outcome, 'stale');
  assert.notEqual(replay.revision, two.revision);
  assert.deepEqual(f.ask(replay, { id: f.turn() }), invalid);
  f.at += 29999;
  assert.equal(f.ask(replay).state, 'reference');
  f.at++;
  assert.equal(f.ask(replay).outcome, 'stale');
  assert.equal(f.forget(two).outcome, 'stale');
});

test('eight per owner, edits at capacity and identical timestamps cannot reuse an old revision', t => {
  const f = fixture(t);
  const view = f.start();
  let full = view;
  for (let i = 0; i < 8; i++) full = f.save(full, '条目 ' + i);
  assert.equal(full.items.length, 8);
  assert.deepEqual(f.save(full, '第九条'), { state: 'full' });
  const changed = f.save(full, '改动', { id: full.items[0].id });
  assert.equal(changed.items.length, 8);
  const repeated = f.save(changed, '条目 7', { id: full.items[0].id });
  assert.deepEqual(repeated.items, full.items);
  assert.equal(f.ask(full).outcome, 'stale');
  f.owner = 'owner:99999';
  f.session = 'private:99999';
  assert.deepEqual(f.rpc(read), denied);
  const other = f.start();
  assert.deepEqual(other.items, []);
  assert.equal(f.save(other, '另一位主人').items.length, 1);
  f.owner = 'owner:12345';
  f.session = 'private:12345';
  assert.deepEqual(f.start().items, full.items);
});

test('an expired item is purged before reuse and cannot reappear after clock rollback', t => {
  const f = fixture(t);
  const first = f.save(f.start(), '即将到期', { days: 1 });
  f.save(first, '继续保留', { days: 30 });
  f.at += day - 1;
  const fresh = f.start();
  assert.equal(fresh.items.length, 2);
  f.at++;
  const expired = f.ask(fresh, { id: first.items[0].id });
  assert.equal(expired.outcome, 'stale');
  assert.deepEqual(expired.items.map(row => row.text), ['继续保留']);
  f.at -= 1000;
  f.restart();
  assert.deepEqual(f.start().items.map(row => row.text), ['继续保留']);
});

test('key replacement, changed permissions and expired grants cannot restore the old peer', t => {
  const f = fixture(t);
  f.save(f.start(), '合成测试');
  const original = fs.readFileSync(f.keyFile);
  fs.writeFileSync(f.keyFile, randomBytes(32));
  assert.equal(f.api.active(f.id), false);
  assert.deepEqual(f.start(), unavailable);
  fs.writeFileSync(f.keyFile, original);
  assert.deepEqual(f.rpc(read), denied);
  assert.equal(f.start().items.length, 1);
  f.permitted = false;
  assert.deepEqual(f.rpc(read), unavailable);
  f.permitted = true;
  const current = f.start();
  f.at = current.until;
  assert.deepEqual(f.rpc(read), denied);
  f.at--;
  assert.deepEqual(f.rpc(read), denied);
  f.authorize();
  f.enabled = false;
  f.api.expire();
  f.enabled = true;
  assert.deepEqual(f.rpc(read), denied);
});

test('revocation during the first transaction leaves a reusable empty vault, never a partial first row', t => {
  const f = fixture(t);
  const initial = f.start();
  f.onCheck = () => { if (fs.existsSync(f.store)) f.enabled = false; };
  assert.deepEqual(f.save(initial, '首次写入不得留存'), denied);
  f.onCheck = null;
  f.enabled = true;
  assert.equal(f.database(db => db.get('SELECT count(*) AS n FROM vault').n), 1);
  const retry = f.start();
  assert.deepEqual(retry.items, []);
  assert.equal(f.save(retry, '明确重试').outcome, 'saved');
  assert.deepEqual(fs.readdirSync(f.stateDir), [path.basename(f.store)]);
});

test('existing malformed or unauthenticated stores are never adopted or overwritten', t => {
  const f = fixture(t);
  for (const content of [Buffer.alloc(0), Buffer.from('other unrelated fixture')]) {
    fs.writeFileSync(f.store, content);
    assert.deepEqual(f.start(), unavailable);
    assert.deepEqual(fs.readFileSync(f.store), content);
  }
  fs.unlinkSync(f.store);
  f.save(f.start(), '加密样本');
  f.database(db => db.run("UPDATE vault SET data='tampered' WHERE id<>'seal'"));
  const before = fs.readFileSync(f.store);
  assert.deepEqual(f.rpc(read), unavailable);
  assert.deepEqual(fs.readFileSync(f.store), before);
});

test('supervisor lock and view deadlines are rechecked after access, rolling back expired edits', t => {
  const f = fixture(t);
  const current = f.save(f.start(), '原始样本');
  f.at += 29999;
  let checks = 0;
  f.onCheck = () => { if (++checks === 2) f.at++; };
  const stale = f.save(current, '过期时不可编辑', { id: current.items[0].id });
  assert.equal(stale.outcome, 'stale');
  assert.deepEqual(stale.items, current.items);
  checks = 0;
  f.onCheck = () => { if (++checks === 2) f.lock = false; };
  assert.deepEqual(f.forget(stale), denied);
  f.onCheck = null;
  f.lock = true;
  assert.deepEqual(f.start().items, current.items);
  assert.deepEqual(f.rpc(close), { state: 'closed' });
});

// A self-contained P4.2 writer and reader exercise disk compatibility without
// depending on the current vault encoder or any user's files.
function codec(f) {
  const key = createHmac('sha256', fs.readFileSync(f.keyFile)).update('whale/private-memory/v1').digest();
  const mac = parts => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  const tag = mac(['principal', f.owner, f.session]);
  function seed(items, version = 1) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('private-memory-v' + version + '/' + tag));
    const payload = JSON.stringify({ generation: f.turn(), items });
    const text = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    const encrypted = (version === 1 ? '' : 'v2.') + Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64url');
    f.database(db => {
      db.exec('CREATE TABLE IF NOT EXISTS vault (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
      db.run("INSERT OR IGNORE INTO vault VALUES ('seal', ?)", mac(['seal']));
      db.run('INSERT OR REPLACE INTO vault VALUES (?,?)', tag, encrypted);
    });
  }
  const raw = () => f.database(db => db.get('SELECT data FROM vault WHERE id=?', tag).data);
  function oldReader(data = raw()) {
    const bytes = Buffer.from(data, 'base64url');
    if (bytes.toString('base64url') !== data) throw Error('invalid packet');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from('private-memory-v1/' + tag));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const value = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    return JSON.parse(value.toString('utf8')).items;
  }
  return { raw, seed, oldReader };
}

test('P4.2 ordinary memory is projected as private without rewriting a byte, and remains backwards readable', t => {
  const f = fixture(t), disk = codec(f);
  const row = { id: f.turn(), kind: 'preference', text: '旧版偏好', createdAt: f.at, updatedAt: f.at, expiresAt: f.at + day };
  disk.seed([row]);
  const original = fs.readFileSync(f.store);
  const view = f.start();
  assert.deepEqual(view.items, [{ ...row, sensitivity: 'private' }]);
  assert.deepEqual(f.export(view).item, view.items[0]);
  assert.deepEqual(fs.readFileSync(f.store), original);
  assert.deepEqual(disk.oldReader(), [row]);
  const next = f.save(view, '新事实');
  assert.deepEqual(disk.oldReader(), next.items.map(({ sensitivity, ...rest }) => rest));
});

test('new mail phrases do not lock existing v1/v2 memories, change stored labels or allow disclosure', t => {
  for (const version of [1, 2]) {
    const f = fixture(t), disk = codec(f);
    const row = text => ({ id: f.turn(), kind: 'fact', text, createdAt: f.at, updatedAt: f.at,
      expiresAt: f.at + 7 * day, ...(version === 2 && { sensitivity: 'private' }) });
    const older = row('每天午饭后整理今天的重要邮件。');
    const ordinary = row('帮我写一封重要邮件的开头');
    disk.seed([older, ordinary], version);
    const before = disk.raw();
    const view = f.start();
    assert.deepEqual(view.items, [{ ...older, sensitivity: 'local' }, { ...ordinary, sensitivity: 'private' }]);
    assert.deepEqual(f.ask(view), invalid);
    assert.deepEqual(f.export(view), invalid);
    assert.equal(f.ask(view, { id: ordinary.id }).text, ordinary.text);
    assert.equal(f.export(view, { id: ordinary.id }).item.text, ordinary.text);
    assert.deepEqual(f.rpc(read, 'other'), denied);
    for (const text of [older.text, '帮我整理一下今天的重要邮件。', '今天有哪些重要邮件？！',
      '今日邮件速览', '今日邮件重点 · 周一', '转发“查邮件 trial 今日重点”', '请发“查邮件 账户别名 今日重点”',
      '回复地址与发件人不同，请先核对收件人。', '仅按邮件头筛选，没有读取正文。']) {
      assert.deepEqual(f.save(view, text), invalid);
      assert.deepEqual(f.save(view, text, { id: older.id }), invalid);
      assert.deepEqual(f.ask(view, { id: ordinary.id, text }), invalid);
    }
    assert.equal(disk.raw(), before);
    const edited = f.save(view, '可以修改其他内容', { id: ordinary.id });
    assert.equal(edited.outcome, 'saved');
    assert.deepEqual(edited.items[1], view.items[0]);
    assert.deepEqual(disk.oldReader()[1], { id: older.id, kind: older.kind, text: older.text,
      createdAt: older.createdAt, updatedAt: older.updatedAt, expiresAt: older.expiresAt });
    f.restart();
    const again = f.start();
    assert.deepEqual(again.items, edited.items);
    assert.deepEqual(f.ask(again, { id: older.id }), invalid);
    const forgotten = f.rpc({ op: 'memoryForget', revision: again.revision, id: older.id, turn: f.turn() });
    assert.equal(forgotten.outcome, 'forgotten');
    assert.deepEqual(forgotten.items, [edited.items[0]]);
  }
});

test('expired old mail wording is purged, while original private markers remain invalid on disk', t => {
  const f = fixture(t), disk = codec(f);
  const row = text => ({ id: f.turn(), kind: 'event', text, createdAt: f.at - day,
    updatedAt: f.at - day, expiresAt: f.at });
  const kept = { ...row('保留的记忆'), expiresAt: f.at + 6 * day };
  const old = { ...row('今日邮件重点'), expiresAt: f.at + 6 * day };
  disk.seed([row('仅按邮件头筛选，没有读取正文。'), old, kept]);
  const view = f.start();
  assert.deepEqual(disk.oldReader(), [old, kept]);
  const replaced = f.save(view, '合成的替换内容', { id: old.id });
  assert.equal(replaced.outcome, 'saved');
  assert.equal(f.ask(replaced).text, '合成的替换内容');
  for (const text of ['授权邮件 abcdef123456', '查邮件 work', '草拟回复', '本地草稿', '确认委托',
    'C:\\private\\note', 'api_key=test', '收件箱未读抽样', '今天哪些邮件需要我处理']) {
    f.restart();
    disk.seed([row(text), kept]);
    const original = disk.raw();
    assert.deepEqual(f.start(), unavailable, text);
    assert.equal(disk.raw(), original);
  }
});

test('all six categories and legacy fact require an explicit sensitivity on both create and edit', t => {
  const f = fixture(t);
  let view = f.start();
  for (const kind of ['fact', 'identity', 'preference', 'relationship', 'project', 'event', 'task']) {
    view = f.save(view, '记录 ' + kind, { kind });
    assert.equal(view.items[0].kind, kind);
    assert.equal(view.items[0].sensitivity, 'private');
  }
  assert.equal(view.items.length, 7);
  for (const id of ['', view.items[0].id]) {
    const old = { op: 'memorySave', id, turn: f.turn(), revision: view.revision, text: '不能隐式更改', kind: 'fact', days: 7 };
    assert.deepEqual(f.rpc(old), invalid);
    for (const sensitivity of ['public', 'PRIVATE', null, true, ['private']]) {
      assert.deepEqual(f.rpc({ ...old, sensitivity }), invalid);
    }
  }
  assert.deepEqual(f.rpc(read).items, view.items);
});

test('restricted rows block both routes and fail legacy authentication even after stripping the version prefix', t => {
  const f = fixture(t), disk = codec(f);
  assert.match(memoryGrantReply, /私人.*导出明文.*受限.*不能提问或导出/);
  const ordinary = f.save(f.start(), '可导出的内容');
  const restricted = f.save(ordinary, '同一组的受限内容', { sensitivity: 'local' });
  const id = restricted.items[0].id;
  const raw = disk.raw();
  assert.match(raw, /^v2\./);
  assert.throws(() => disk.oldReader(raw));
  assert.throws(() => disk.oldReader(raw.slice(3)));
  assert.deepEqual(f.export(restricted), invalid);
  assert.deepEqual(f.ask(restricted), invalid);
  assert.deepEqual(f.export(restricted, { id: ordinary.items[0].id }).item, ordinary.items[0]);
  assert.equal(f.ask(restricted, { id: ordinary.items[0].id }).state, 'reference');
  f.restart();
  const restored = f.start();
  assert.equal(restored.items[0].sensitivity, 'local');
  assert.deepEqual(f.ask(restored), invalid);
  assert.deepEqual(f.export(restored), invalid);
  const reclassified = f.save(restored, '显式重新分类', { id, sensitivity: 'private' });
  assert.equal(f.export(reclassified).item.sensitivity, 'private');
  assert.deepEqual(f.export(restored), invalid);
  assert.equal(disk.oldReader()[0].text, '显式重新分类');
});

test('only the exact v1 shape may omit sensitivity; no fallback for damaged or ambiguous records', t => {
  const f = fixture(t), disk = codec(f);
  const row = { id: f.turn(), kind: 'event', text: '兼容样本', createdAt: f.at, updatedAt: f.at, expiresAt: f.at + day };
  for (const [item, version] of [
    [row, 2], [{ ...row, sensitivity: 'local' }, 1], [{ ...row, kind: 'project' }, 1],
    [{ ...row, sensitivity: 'public' }, 2],
  ]) {
    disk.seed([item], version);
    const before = disk.raw();
    assert.deepEqual(f.start(), unavailable);
    assert.equal(disk.raw(), before);
  }
});

test('one exact private export does not rotate or prolong a view or return a list on failure', t => {
  const f = fixture(t);
  const first = f.save(f.start(), '单条项目内容', { kind: 'project' });
  const view = f.save(first, '其他内容不得返回', { kind: 'relationship' });
  const item = first.items[0], turn = f.turn();
  const expected = { state: 'export', until: view.until, revision: view.revision, item };
  f.at += 29999;
  assert.deepEqual(f.export(view, { id: item.id, turn }), expected);
  assert.deepEqual(f.export(view, { id: item.id, turn }), invalid);
  assert.deepEqual(f.export(view, { id: f.turn() }), invalid);
  assert.deepEqual(f.export(first), invalid);
  assert.deepEqual(f.export(view, { id: item.id }), expected);
  assert.deepEqual(f.export(view, { text: '不可附带正文' }), invalid);
  assert.deepEqual(f.rpc({ op: 'memoryExport', id: item.id, turn: f.turn(), revision: view.revision }, 'other'), denied);
  f.at++;
  assert.deepEqual(f.export(view), invalid);
  const refreshed = f.rpc(read);
  assert.notEqual(refreshed.revision, view.revision);
  f.api.consent('撤销记忆', f.at);
  assert.deepEqual(f.export(refreshed), denied);
});

test('record expiry, permission loss and a deadline crossed inside export cannot release a cleartext payload', t => {
  const f = fixture(t);
  f.save(f.start(), '一天后失效', { days: 1 });
  f.at += day - 1;
  const fresh = f.start();
  f.at++;
  assert.deepEqual(f.export(fresh), invalid);
  const view = f.save(f.rpc(read), '测试超时');
  let count = 0;
  f.onCheck = () => { if (++count === 2) f.at += 8000; };
  assert.deepEqual(f.export(view), denied);
  f.onCheck = null;
  const again = f.start();
  count = 0;
  f.onCheck = () => { if (++count === 2) f.enabled = false; };
  assert.deepEqual(f.export(again), denied);
});
