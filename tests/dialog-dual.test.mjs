import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { createTaskWorkspace } from '../runtime/kernel/workspace-tasks.js';
import { answerFile, postRequest, createIdentity, validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createWorkspaceDialog, contextGrantText, dualGrantText, pageGrantText, recoverGrantText, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';

const page = { op: 'dialogConnect' };
const dual = { ...page, dual: true };
const resume = { ...page, resume: true };
const read = { op: 'dialogRead' };
const close = { op: 'dialogClose' };
const denied = { state: 'denied' };
const busy = { state: 'busy' };
const command = p => '授权对话双端 ' + p.code;

function fixture() {
  const f = { time: 1790000000346, owner: 'owner:12345', target: 'private:12345',
    allowed: true, role: '小鲸鱼', style: 'brief' };
  let serial = 0;
  const chat = f.chat = createWorkspaceDialog({
    owner: () => f.owner, target: () => f.target, allowed: () => f.allowed, now: () => f.time,
    persona: () => f.role, preference: () => f.style,
    tasks: { list: () => [] }, mine: () => false,
    db: { transaction() { assert.fail('unexpected write'); } },
  });
  f.run = (body, peer = 'a') => chat.execute(peer, body, f.time + 8000, () => true);
  f.approve = (p = f.run(dual)) => chat.consent(command(p), Math.floor(f.time / 1000) * 1000);
  f.turn = () => (++serial).toString(16).padStart(32, '0');
  f.send = text => f.run({ op: 'dialogSend', model: true, text, turn: f.turn(), revision: f.run(read).dialog.revision });
  f.finish = reply => f.run({ op: 'dialogFinish', turn: reply.inference.turn, text: '山顶的风很轻。' });
  return f;
}

const fullPage = { ...dual, duration: 'page-v1' };
const pageCommand = ({ code }) => '授权对话双端整段 ' + code;

test('page sync: an exact single-mode request and an independent original challenge are required', () => {
  const f = fixture();
  for (const body of [{ ...page, duration: 'page-v1' }, { ...fullPage, duration: 'page-v2' },
    { ...fullPage, duration: null }, { ...fullPage, duration: true }, { ...fullPage, resume: true },
    { ...fullPage, weather: 'city-v1' }, { ...fullPage, web: 'query-v1' }, { ...fullPage, tasks: 'counts-v1' },
    { ...fullPage, recover: 'once' }, { ...fullPage, recover: 'return' }, { ...fullPage, recover: 'context', historyKey },
    { ...fullPage, recover: 'continue', historyKey }, { ...read, duration: 'page-v1' },
    { op: 'dialogSync', duration: 'page-v1', turn: f.turn(), revision: f.turn() }]) {
    assert.deepEqual(f.run(body), denied);
    assert.equal(validRequest(body, true), false);
  }
  const old = f.run(dual);
  assert.deepEqual(f.run(fullPage), busy);
  assert.equal(f.chat.consent(pageCommand(old), f.time).committed, undefined);
  f.run(close);
  const p = f.run(fullPage);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.time + 120000, dual: true, duration: 'page-v1' });
  assert.deepEqual(f.run(dual), busy);
  assert.deepEqual(f.run(fullPage, 'b'), busy);
  assert.deepEqual(f.run(read, 'b'), denied);
  assert.equal(f.approve(p).committed, undefined);
  for (const text of [reconnectCommand(p), '授权对话双端续聊 ' + p.code, '授权双端对话 ' + p.code]) {
    assert.equal(f.chat.consent(text, f.time).committed, undefined);
  }
  const request = f.chat.consent(pageCommand(p), f.time);
  assert.equal(request.text, pageGrantText);
  assert.deepEqual(f.run(read), p);
  f.time += 120000;
  request.committed();
  assert.equal(f.chat.syncScope(), null);
  assert.deepEqual(f.run(read), denied);
});

test('page sync: sixteen total mobile and desktop turns, no tools, no handover or overtime', () => {
  const f = fixture(), at = f.time;
  const request = f.chat.consent(pageCommand(f.run(fullPage)), at);
  f.time += 1000;
  request.committed();
  const scope = f.chat.syncScope();
  assert.deepEqual(scope, { id: request.id, at, until: at + 900000, duration: 'page-v1' });
  assert.equal(f.chat.active(scope.id), false);
  const view = f.run(read);
  assert.equal(view.until, scope.until);
  assert.deepEqual(view.dialog.sync, { state: 'active', remaining: 16, duration: 'page-v1', until: view.until });
  assert.deepEqual(f.run(resume, 'b'), busy);
  assert.deepEqual(f.run(fullPage, 'b'), busy);
  assert.deepEqual(f.run(read, 'b'), denied);
  const replies = [];
  for (let n = 0; n < 16; n++) {
    f.time = at + 1000 + n * 52000;
    if (n % 2) assert.equal(f.chat.mobile(scope, '再说两句吧。', f.time, text => replies.push(text)), true);
    const job = n % 2 ? f.run(mobilePulse) : f.send('继续谈谈山上的风景。');
    assert.deepEqual(Object.keys(job.inference).sort(), ['history', 'persona', 'text', 'turn', 'until']);
    assert.ok(job.inference.history.length <= 10);
    const answer = f.finish(job);
    assert.deepEqual(answer.dialog.sync, { ...view.dialog.sync, remaining: 15 - n });
    assert.equal(answer.until, view.until);
  }
  assert.equal(replies.length, 8);
  request.committed();
  assert.equal(f.send('再来一轮。').inference, undefined);
  f.chat.mobile(scope, '再聊聊。', f.time, text => replies.push(text));
  assert.match(replies.at(-1), /轮数已用完/u);
  assert.equal(f.run(read).dialog.sync.remaining, 0);
  assert.equal(f.chat.syncScope(), scope);
  f.time = view.until;
  assert.equal(f.chat.syncScope(), null);
  assert.deepEqual(f.run(read), denied);
  assert.equal(f.chat.mobile(scope, '过期消息', f.time, () => assert.fail()), false);
});

test('page sync: sealed first read allows one late pulse, no saved return or takeover after revocation', t => {
  const f = reconnectFixture(t), p = f.rpc(fullPage);
  assert.deepEqual(f.rpc(read), p);
  const pending = f.ws.dialogConsent(pageCommand(p), f.time);
  pending.committed();
  const scope = f.ws.dialogSyncScope();
  assert.equal(f.saved(), undefined);
  assert.equal(f.ws.dialogRecoverActive(scope), false);
  assert.equal(f.ws.dialogContextActive(scope), false);
  const replies = [];
  f.time += 1000;
  f.ws.dialogMobile(scope, '山上的风景怎么样？', f.time, text => replies.push(text));
  f.time += 5400;
  assert.deepEqual(f.rpc(read, createIdentity()), denied);
  const view = f.rpc(read);
  assert.equal(view.dialog.model, 'busy');
  assert.equal(view.dialog.sync.remaining, 16);
  f.time += 2400;
  const job = f.rpc(mobilePulse);
  assert.equal(job.inference.text, '山上的风景怎么样？');
  assert.equal(job.dialog.sync.remaining, 15);
  f.finish(job);
  assert.deepEqual(replies, ['合成黄色气球']);
  f.time += 1000;
  f.ws.dialogMobile(scope, '再说两句。', f.time, text => replies.push(text));
  f.time += 6000;
  f.rpc(read);
  f.time += 1000;
  assert.equal(f.rpc(mobilePulse).inference, undefined);
  assert.match(replies.at(-1), /未及时响应/u);
  f.ws.dialogConsent('撤销双端对话', f.time);
  assert.equal(f.ws.dialogSyncScope(), null);
  const pageOnly = f.rpc(read);
  assert.equal(pageOnly.until, view.until);
  assert.equal(pageOnly.dialog.sync, undefined);
  assert.deepEqual(pageOnly.dialog.messages, []);
  pending.committed();
  assert.equal(f.ws.dialogSyncScope(), null);
  assert.equal(f.saved(), undefined);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
  assert.deepEqual(f.rpc(continuation), denied);
});

test('page sync: close, loss of role, owner change and revocation cannot confer the old scope on another page', () => {
  for (const act of [
    f => f.run(close), f => { f.role = '其他角色'; }, f => { f.allowed = false; },
    f => { f.owner = 'owner:43210'; f.target = 'private:43210'; }, f => f.chat.consent('撤销对话', f.time),
    f => f.run({ op: 'dialogClear', revision: f.run(read).dialog.revision, turn: f.turn() }),
  ]) {
    const f = fixture(), p = f.run(fullPage), auth = f.chat.consent(pageCommand(p), f.time);
    auth.committed();
    const old = f.chat.syncScope();
    f.time += 1000;
    const job = f.send('举个例子。');
    act(f);
    assert.equal(f.chat.syncScope(), null);
    f.owner = 'owner:12345';
    f.target = 'private:12345';
    f.allowed = true;
    f.role = '小鲸鱼';
    f.run(close);
    const next = f.run(dual, 'b');
    assert.equal(next.state, 'pending');
    f.approve(next).committed();
    auth.committed();
    f.finish(job);
    const fresh = f.run(read, 'b');
    assert.deepEqual(fresh.dialog.messages, []);
    assert.deepEqual(fresh.dialog.sync, { state: 'active', until: f.time + 600000, remaining: 8 });
    assert.equal(f.chat.mobile(old, '迟到的消息', f.time, () => assert.fail()), false);
  }
});

test('dual requires an exact request, original page and distinct QQ phrase', () => {
  const f = fixture();
  for (const body of [{ ...dual, resume: true }, { ...dual, model: true }, { ...dual, tasks: 'counts-v1' },
    { ...dual, weather: 'city-v1' }, { ...dual, web: 'query-v1' }, { ...page, dual: 1 }, { ...page, dual: false },
    { ...page, dual: 'true' }, { ...read, dual: true }, { ...close, dual: true }]) {
    assert.deepEqual(f.run(body), denied);
  }
  assert.deepEqual(f.chat.execute('a', dual, f.time, () => true), denied);
  assert.deepEqual(f.chat.execute('a', dual, f.time + 1000, () => false), denied);
  assert.deepEqual(f.run(read), denied);
  const p = f.run(dual);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.time + 120000, dual: true });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  f.time += 1000;
  assert.deepEqual(f.run(dual), p);
  assert.deepEqual(f.run(read), p);
  assert.deepEqual(f.run(page), busy);
  assert.deepEqual(f.run(dual, 'b'), busy);
  assert.deepEqual(f.run(read, 'b'), denied);
  for (const text of ['授权对话 ' + p.code, '授权双端对话 ' + p.code, '授权对话接回 ' + p.code,
    '授权双端对话天气 ' + p.code, '授权对话双端 A' + p.code.slice(1), command(p) + ' ',
    command(p) + '\n', '授权对话双端  ' + p.code, '授权对话双端\t' + p.code]) {
    assert.equal(f.chat.consent(text, f.time)?.committed, undefined);
  }
  for (const stamp of [f.time + 1, f.time - 2000, NaN]) {
    assert.equal(f.chat.consent(command(p), stamp)?.committed, undefined);
  }
  assert.deepEqual(f.run(read), p);
  assert.equal(f.chat.syncScope(), null);
  f.run(close);
  const single = f.run(page);
  assert.deepEqual(f.run(dual), busy);
  assert.equal(f.approve(single).committed, undefined);
  f.chat.consent('授权对话 ' + single.code, f.time).committed();
  assert.deepEqual(f.run(dual), busy);
  assert.deepEqual(f.run(dual, 'b'), busy);
  const handoff = f.run(resume, 'b');
  assert.equal(handoff.state, 'pending');
  assert.equal(f.approve(handoff).committed, undefined);
  assert.deepEqual(f.run(dual, 'b'), busy);
  assert.equal(f.chat.syncScope(), null);
});

test('one commit installs a separate page and receipt-bound basic sync with fixed deadlines', () => {
  const f = fixture(), p = f.run(dual), at = f.time, approval = f.approve(p);
  assert.equal(approval.text, dualGrantText);
  assert.match(approval.id, /^[a-f0-9]{32}$/);
  assert.equal(f.chat.syncScope(), null);
  assert.deepEqual(f.run(read), p);
  f.time += 1500;
  approval.committed();
  const scope = f.chat.syncScope(), view = f.run(read);
  assert.deepEqual(scope, { id: approval.id, at, until: at + 600000 });
  assert.equal(f.chat.active(approval.id), false);
  assert.equal(view.state, 'ready');
  assert.equal(view.until, at + 900000);
  assert.deepEqual(view.dialog.sync, { state: 'active', until: scope.until, remaining: 8 });
  assert.deepEqual(view.dialog.messages, []);
  assert.equal(view.inference, undefined);
  assert.deepEqual(f.run(read, 'b'), denied);
  assert.deepEqual(f.run(dual), busy);
  assert.deepEqual(f.run(resume, 'b'), busy);
  assert.equal(f.approve(p).committed, undefined);
  f.time += 5000;
  approval.committed();
  assert.deepEqual(f.run(read), view);
  assert.equal(f.chat.syncScope(), scope);
  f.time = scope.until;
  assert.equal(f.chat.syncScope(), null);
  assert.equal(f.run(read).until, view.until);
  assert.equal(f.run(read).dialog.sync, undefined);
  approval.committed();
  assert.equal(f.chat.syncScope(), null);
  f.time = view.until;
  assert.deepEqual(f.run(read), denied);
});

test('closing, revocation, loss of authorization or changed persona invalidates an uncommitted pair', () => {
  for (const change of [
    f => f.chat.reset(), f => f.run(close), f => f.chat.consent('撤销对话', f.time),
    f => f.chat.observeOwner('owner:54321'), f => { f.allowed = false; },
    f => { f.owner = 'owner:54321'; }, f => { f.target = 'private:54321'; },
    f => { f.role = '另一角色'; }, f => { f.style = 'steps'; },
    f => { f.time += 120000; }, f => { f.time--; },
  ]) {
    const f = fixture(), initial = { ...f }, p = f.run(dual), approval = f.approve(p);
    change(f);
    f.chat.expire();
    Object.assign(f, initial);
    approval.committed();
    assert.equal(f.chat.syncScope(), null);
    assert.deepEqual(f.run(read), denied);
    const next = f.run(dual);
    assert.notEqual(next.code, p.code);
    approval.committed();
    assert.deepEqual(f.run(read), next);
    assert.equal(f.approve(p).committed, undefined);
  }
});

test('revoking sync before the reply commits withdraws the entire pending dual request only', () => {
  const f = fixture(), p = f.run(dual), approval = f.approve(p);
  for (const at of [f.time - 1000, f.time + 1]) {
    f.chat.consent('撤销双端对话', at);
    assert.deepEqual(f.run(read), p);
  }
  assert.deepEqual(f.chat.consent('撤销双端对话', f.time), { text: '已撤销本次对话和双端申请，页面未获授权。' });
  approval.committed();
  assert.equal(f.chat.syncScope(), null);
  assert.deepEqual(f.run(read), denied);
  const next = f.run(page);
  f.chat.consent('撤销双端对话', f.time);
  assert.deepEqual(f.run(read), next);
});

test('mobile and desktop share eight ordinary turns without implicit tools or a second approval', () => {
  const f = fixture(), approval = f.approve();
  approval.committed();
  const scope = f.chat.syncScope(), answers = [];
  f.time += 1000;
  assert.equal(f.chat.mobile(scope, '我想登山。', f.time, text => answers.push(text)), true);
  const job = f.run({ op: 'dialogPulse', model: true });
  assert.deepEqual(Object.keys(job.inference).sort(), ['history', 'persona', 'text', 'turn', 'until']);
  assert.deepEqual(job.inference.history, []);
  assert.match(job.inference.persona, /小鲸鱼.*简短回答/s);
  assert.equal(f.finish(job).dialog.sync.remaining, 7);
  assert.deepEqual(answers, ['山顶的风很轻。']);
  f.style = 'steps';
  for (let n = 1; n <= 7; n++) {
    const next = f.send('然后呢？');
    assert.deepEqual(Object.keys(next.inference).sort(), ['history', 'persona', 'text', 'turn', 'until']);
    if (n === 1) assert.equal(next.inference.history[0].text, '我想登山。');
    assert.match(next.inference.persona, /分步说明/u);
    assert.equal(f.finish(next).dialog.sync.remaining, 7 - n);
  }
  assert.equal(f.send('再来一轮。').inference, undefined);
  assert.equal(f.chat.syncScope(), scope);
  f.chat.consent('撤销双端对话', f.time);
  assert.equal(f.chat.syncScope(), null);
  assert.deepEqual(f.run(read).dialog.messages, []);
  assert.equal(f.run(read).until, scope.until + 300000);
  assert.equal(f.chat.mobile(scope, '过期消息', f.time, () => assert.fail()), false);
  f.chat.consent('撤销对话', f.time);
  assert.deepEqual(f.run(read), denied);
});

test('the mobile authorization and its receipt never enter prompt history or sharing', () => {
  const f = fixture(), p = f.run(dual);
  f.approve(p).committed();
  for (const text of [command(p), dualGrantText, '引用：授权对话双端 ' + p.code]) {
    assert.equal(shareableDialogText(text), false);
    assert.equal(f.send(text).inference, undefined);
  }
  assert.deepEqual(f.send('继续刚才的话题。').inference.history, []);
  f.role = '不同的角色';
  assert.equal(f.chat.syncScope(), null);
  assert.deepEqual(f.run(read).dialog.messages, []);
});

const once = { ...dual, recover: 'once' };
const reconnect = { ...dual, recover: 'return' };
const reconnectCommand = p => '授权对话双端重连 ' + p.code;
const permit = 'whale-dialog-reconnect:v1';

function reconnectFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dialog-'));
  const file = path.join(dir, 'synthetic.sqlite');
  const f = { time: 1790000000346, role: '合成蓝色飞艇', owner: '12345', allowed: true, peer: createIdentity() };
  f.liveFile = path.join(dir, 'workspace-dialog-live.json');
  f.live = () => JSON.parse(fs.readFileSync(f.liveFile, 'utf8'));
  f.pulse = () => f.ws.poll(dir, () => f.locked !== false);
  let serial = 0;
  f.turn = () => (++serial).toString(16).padStart(32, '0');
  t.after(() => {
    f.db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  f.boot = () => {
    f.db?.close();
    f.db = openDatabase({ file });
    f.ws = createTaskWorkspace({ db: f.db, tasks: { list: () => f.rows || [] }, mine: row => f.rows?.includes(row) === true,
      now: () => f.time, persona: () => f.role, owner: () => 'owner:' + f.owner,
      target: () => 'private:' + f.owner, allowed: () => f.allowed, invalidate() {}, requireAuthorization: true });
    return f.ws.publicKey();
  };
  f.rpc = (body, peer = f.peer) => {
    const nonce = f.turn(), remote = f.ws.publicKey();
    f.nonce = nonce;
    assert.equal(validRequest(body, true), true);
    postRequest(dir, peer.seal(remote, { nonce, at: f.time, body }));
    f.pulse();
    const answer = JSON.parse(fs.readFileSync(path.join(dir, answerFile), 'utf8'));
    fs.unlinkSync(path.join(dir, answerFile));
    assert.equal(answer.from, remote);
    const result = peer.open(answer);
    assert.equal(result.nonce, nonce);
    return result.reply;
  };
  f.grant = (p = f.rpc(once)) => {
    assert.deepEqual(p, { state: 'pending', code: p.code, dual: true, recover: 'once', until: f.time + 120000 });
    const request = f.ws.dialogConsent(reconnectCommand(p), f.time);
    assert.equal(request.text, recoverGrantText);
    request.committed();
    assert.equal(f.ws.dialogSyncScope().id, request.id);
    assert.equal(f.ws.dialogRecoverActive(f.ws.dialogSyncScope()), true);
    return f.rpc(read);
  };
  f.saved = () => f.db.get('SELECT value FROM meta WHERE key=?', permit)?.value;
  f.send = () => f.rpc({ op: 'dialogSend', turn: f.turn(), model: true, text: '合成紫色飞船',
    revision: f.rpc(read).dialog.revision });
  f.finish = job => f.rpc({ op: 'dialogFinish', turn: job.inference.turn, text: '合成黄色气球' });
  f.boot();
  return f;
}

test('reconnect needs its own exact approval and original sealed peer, never a caller-supplied identity', t => {
  const f = reconnectFixture(t);
  for (const malformed of [
    { ...page, recover: 'once' }, { ...resume, recover: 'return' }, { ...once, peer: f.peer.publicKey },
    { ...once, recover: true }, { ...reconnect, weather: 'city-v1' }, { ...reconnect, tasks: 'counts-v1' },
  ]) assert.equal(validRequest(malformed, true), false);
  assert.deepEqual(f.rpc(reconnect), denied);
  const basic = f.rpc(dual);
  assert.equal(f.ws.dialogConsent(reconnectCommand(basic), f.time).committed, undefined);
  assert.deepEqual(f.rpc(once), busy);
  f.rpc(close);
  const p = f.rpc(once);
  assert.deepEqual(f.rpc(read), p);
  assert.deepEqual(f.rpc(dual), busy);
  assert.deepEqual(f.rpc(reconnect), busy);
  for (const wrong of [command(p), '授权对话 ' + p.code, '授权双端对话 ' + p.code,
    reconnectCommand(p) + ' ', '授权对话双端重连  ' + p.code]) {
    assert.equal(f.ws.dialogConsent(wrong, f.time).committed, undefined);
  }
  assert.equal(f.saved(), undefined);
  const view = f.grant(p);
  assert.deepEqual(f.rpc(reconnect), busy);
  assert.deepEqual(f.rpc(read), view);
  for (const text of [reconnectCommand(p), recoverGrantText]) assert.equal(shareableDialogText(text), false);
});

test('an actual reopened SQLite grants one blank return, keeping both deadlines and charging in-flight work', t => {
  const f = reconnectFixture(t), original = f.grant(), scope = f.ws.dialogSyncScope(), key = f.ws.publicKey();
  f.time += 3000;
  f.finish(f.send());
  f.time += 2000;
  const unfinished = f.send();
  assert.equal(unfinished.dialog.sync.remaining, 6);
  const raw = f.saved();
  for (const item of ['合成', f.peer.publicKey, scope.id, key, 'private:12345', 'owner:12345', unfinished.inference.turn]) {
    assert.ok(!raw.includes(item));
  }
  f.allowed = false;
  f.boot();
  assert.equal(f.ws.publicKey(), undefined);
  assert.equal(f.saved(), raw, 'waiting for the startup policy must not discard the permit');
  f.time += 2000;
  f.allowed = true;
  assert.notEqual(f.ws.publicKey(), key);
  assert.deepEqual(f.rpc(read), denied);
  assert.deepEqual(f.rpc(reconnect, createIdentity()), denied);
  assert.equal(f.saved(), raw);
  const recovered = f.rpc(reconnect);
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.until, original.until);
  assert.deepEqual(recovered.dialog.sync, { ...original.dialog.sync, remaining: 6 });
  assert.notEqual(f.ws.dialogSyncScope().id, scope.id);
  assert.equal(f.ws.dialogSyncScope().at, f.time);
  assert.equal(f.ws.dialogRecoverActive(f.ws.dialogSyncScope()), false);
  assert.equal(f.saved(), undefined);
  assert.deepEqual(recovered.dialog.messages, []);
  assert.equal(recovered.inference, undefined);
  assert.deepEqual(f.finish(unfinished).dialog.messages, []);
  const next = f.send();
  assert.deepEqual(next.inference.history, []);
  assert.equal(next.dialog.sync.remaining, 5);
  f.finish(next);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
});

test('reconnect fails after close, clear, revocation, new authorization, permission, role or owner change', t => {
  const f = reconnectFixture(t);
  for (const revoke of [
    () => f.rpc(close),
    () => f.rpc({ op: 'dialogClear', revision: f.rpc(read).dialog.revision, turn: f.turn() }),
    () => f.ws.dialogConsent('撤销双端对话', f.time),
    () => { f.allowed = false; f.ws.publicKey(); f.allowed = true; },
    () => { f.ws.dialogObserveOwner('owner:67890'); },
    () => { f.boot(); f.owner = '67890'; f.ws.publicKey(); f.owner = '12345'; },
    () => { f.role += '变化'; f.ws.publicKey(); },
    () => { f.boot(); f.ws.dialogConsent('撤销对话', f.time); },
    () => { f.boot(); f.ws.dialogConsent('撤销双端对话', f.time); },
    () => { f.boot(); f.ws.dialogConsent('清空对话', f.time); },
    () => { f.boot(); f.rpc(close); },
    () => {
      f.boot();
      const other = f.rpc(page, createIdentity());
      f.ws.dialogConsent('授权对话 ' + other.code, f.time).committed();
    },
    () => { f.time += 600000; f.ws.publicKey(); },
    () => { f.time--; f.ws.publicKey(); f.time++; },
  ]) {
    f.grant();
    revoke();
    f.boot();
    assert.equal(f.saved(), undefined, String(revoke));
    assert.deepEqual(f.rpc(reconnect), denied);
    f.time += 1000;
  }
});

test('reconnect ignores a stale revocation and cannot reissue exhausted or expired turns', t => {
  const f = reconnectFixture(t);
  f.grant();
  f.boot();
  for (const text of ['撤销对话', '撤销双端对话', '清空对话']) f.ws.dialogConsent(text, f.time - 1000);
  assert.equal(f.rpc(reconnect).state, 'ready');
  f.rpc(close);
  f.grant();
  for (let i = 7; i >= 0; i--) assert.equal(f.finish(f.send()).dialog.sync.remaining, i);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
  f.grant();
  f.time += 600000;
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
});

test('style changes retire the receipt and permit without erasing the active conversation', t => {
  const f = reconnectFixture(t);
  f.grant();
  f.finish(f.send());
  const scope = f.ws.dialogSyncScope();
  const p = f.rpc({ op: 'preferenceConnect' });
  f.ws.preferenceConsent('授权偏好 ' + p.code, f.time).committed();
  const prefs = f.rpc({ op: 'preferenceRead' });
  const saved = f.rpc({ op: 'preferenceSave', style: 'steps', revision: prefs.revision, turn: f.turn() });
  assert.equal(saved.outcome, 'saved');
  assert.equal(f.ws.dialogRecoverActive(scope), false);
  assert.equal(f.ws.dialogSyncScope(), scope);
  const job = f.send();
  assert.equal(job.inference.history.length, 2);
  assert.match(job.inference.persona, /分步说明/u);
  f.finish(job);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
});

test('consume requires a different bridge, retains its CAS on lock loss, and cannot be replayed by a second reader', t => {
  const f = reconnectFixture(t);
  f.grant();
  const original = f.saved();
  const instance = key => createWorkspaceDialog({ db: f.db, bridgeKey: () => key, allowed: () => f.allowed,
    owner: () => 'owner:' + f.owner, target: () => 'private:' + f.owner, persona: () => f.role, now: () => f.time });
  const claim = (dialog, lock = () => true) => dialog.execute(f.peer.publicKey, reconnect, f.time + 8000, lock);
  assert.deepEqual(claim(instance(f.ws.publicKey())), denied);
  assert.equal(f.saved(), original);
  const first = instance(createIdentity().publicKey), second = instance(createIdentity().publicKey);
  first.expire();
  second.expire();
  assert.deepEqual(claim(first, () => !!f.saved()), denied);
  assert.equal(f.saved(), original, 'loss of supervisor lock inside the transaction must roll back the deletion');
  assert.equal(claim(first).state, 'ready');
  assert.deepEqual(claim(second), denied);
  assert.equal(f.saved(), undefined);
  assert.equal(f.ws.dialogRecoverActive(f.ws.dialogSyncScope()), false);
});

test('failed durable debit cannot invoke inference, and a clock rollback cannot undo a committed debit', t => {
  const f = reconnectFixture(t);
  f.grant();
  f.db.exec("CREATE TRIGGER refuse_debit BEFORE UPDATE ON meta WHEN OLD.key='whale-dialog-reconnect:v1' BEGIN SELECT RAISE(IGNORE); END");
  assert.deepEqual(f.send(), denied);
  assert.equal(f.ws.dialogSyncScope(), null);
  f.db.exec('DROP TRIGGER refuse_debit');
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
  f.grant();
  f.time += 10000;
  assert.equal(f.finish(f.send()).dialog.sync.remaining, 7);
  f.time -= 1000;
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
  f.time += 1000;
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
});

test('a rolled-back reply cannot restore a revoked permit or delete its replacement', async t => {
  const f = reconnectFixture(t);
  const rollback = () => {
    const before = f.saved();
    assert.throws(() => f.db.transaction(() => {
      f.ws.dialogConsent('撤销对话', f.time);
      assert.equal(f.saved(), undefined);
      throw Error('synthetic enqueue rollback');
    }), /synthetic enqueue rollback/);
    assert.equal(f.saved(), before);
  };
  f.grant();
  rollback();
  await Promise.resolve();
  assert.equal(f.saved(), undefined);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
  f.grant();
  rollback();
  // Simulate another writer replacing the row before the delayed check.
  f.db.run('UPDATE meta SET value=? WHERE key=?', 'synthetic replacement', permit);
  await Promise.resolve();
  assert.equal(f.saved(), 'synthetic replacement');
});

test('a blocked revocation reports uncertainty and retries on the next heartbeat', t => {
  const f = reconnectFixture(t);
  f.grant();
  f.db.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON meta WHEN OLD.key='whale-dialog-reconnect:v1' BEGIN SELECT RAISE(IGNORE); END");
  assert.match(f.ws.dialogConsent('撤销对话', f.time).text, /未能核实重连许可/u);
  assert.ok(f.saved());
  f.db.exec('DROP TRIGGER refuse_delete');
  assert.ok(f.ws.publicKey());
  assert.equal(f.saved(), undefined);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
});

const historyKey = 'b7'.repeat(32);
const context = { ...dual, recover: 'context', historyKey };
const continuation = { ...dual, recover: 'continue', historyKey };
const witness = 'whale-dialog-context-head:v1';

function grantContext(f, p = f.rpc(context)) {
  assert.deepEqual(p, { state: 'pending', dual: true, recover: 'context', until: f.time + 120000, code: p.code });
  const approval = f.ws.dialogConsent('授权对话双端续聊 ' + p.code, f.time);
  assert.equal(approval.text, contextGrantText);
  approval.committed();
  const scope = f.ws.dialogSyncScope();
  assert.equal(scope.id, approval.id);
  assert.equal(f.ws.dialogContextActive(scope), true);
  assert.equal(f.ws.dialogRecoverActive(scope), false);
  return f.rpc(read);
}
function contextTurn(f, text, answer) {
  const reply = f.rpc({ op: 'dialogSend', turn: f.turn(), model: true, text, revision: f.rpc(read).dialog.revision });
  assert.equal(reply.inference?.text, text);
  return f.rpc({ op: 'dialogFinish', turn: reply.inference.turn, text: answer });
}

test('context recovery: distinct exact command, same sealed peer and key even with zero history', t => {
  const f = reconnectFixture(t);
  for (const body of [context, continuation]) {
    const { historyKey: secret, ...external } = body;
    assert.equal(validRequest(body, false), false);
    assert.equal(validRequest(external, false), true);
    assert.equal(validRequest(external, true), false);
    assert.equal(validRequest({ ...body, historyKey: secret.toUpperCase() }, true), false);
  }
  for (const body of [once, reconnect, dual]) assert.equal(validRequest({ ...body, historyKey }, true), false);
  const otherKey = 'ac'.repeat(32);
  const pending = f.rpc(context);
  assert.deepEqual(f.rpc({ ...context, historyKey: otherKey }), busy);
  assert.deepEqual(f.rpc(once), busy);
  assert.deepEqual(f.rpc(read), pending);
  for (const wrong of [command(pending), reconnectCommand(pending), '授权对话双端续聊  ' + pending.code]) {
    assert.equal(f.ws.dialogConsent(wrong, f.time).committed, undefined);
  }
  const first = grantContext(f, pending), original = f.saved();
  assert.equal(shareableDialogText(contextGrantText), false);
  assert.equal(shareableDialogText(JSON.stringify({ historyKey })), false);
  f.boot();
  assert.deepEqual(f.rpc(reconnect), denied);
  assert.deepEqual(f.rpc(continuation, createIdentity()), denied);
  assert.deepEqual(f.rpc({ ...continuation, historyKey: otherKey }), denied);
  assert.equal(f.saved(), original);
  const restored = f.rpc(continuation);
  assert.equal(restored.until, first.until);
  assert.deepEqual(restored.dialog.messages, []);
  assert.deepEqual(restored.dialog.sync, first.dialog.sync);
  assert.equal(f.ws.dialogContextActive(f.ws.dialogSyncScope()), false);
  f.rpc(close);
  const blank = f.rpc(once);
  assert.equal(f.ws.dialogConsent('授权对话双端续聊 ' + blank.code, f.time).committed, undefined);
  f.grant(blank);
  f.boot();
  assert.deepEqual(f.rpc(continuation), denied);
  assert.deepEqual(f.rpc(reconnect).dialog.messages, []);
});

test('context recovery: a fresh bridge restores exactly three complete pairs, never the pending turn or handles', t => {
  const f = reconnectFixture(t), first = grantContext(f);
  const scope = f.ws.dialogSyncScope(), messages = [], ivs = new Set();
  for (const suffix of ['甲', '乙', '丙', '丁']) {
    const text = '请为紫色飞艇起名' + suffix, answer = '合成夜航\n星辰' + suffix;
    contextTurn(f, text, answer);
    messages.push({ role: 'user', text }, { role: 'assistant', text: answer });
    ivs.add(JSON.parse(f.saved()).sealed.slice(0, 16));
  }
  assert.equal(ivs.size, 4);
  const unfinished = f.send();
  assert.equal(unfinished.dialog.sync.remaining, 3);
  const persisted = JSON.stringify(f.db.all('SELECT * FROM meta'));
  for (const no of [historyKey, scope.id, f.peer.publicKey, f.role, '飞艇', '夜航', '星辰', '飞船', unfinished.inference.turn]) {
    assert.equal(persisted.includes(no), false);
  }
  f.time += 5000;
  f.boot();
  const restored = f.rpc(continuation), expected = messages.slice(-6);
  assert.equal(restored.state, 'ready');
  assert.equal(restored.until, first.until);
  assert.equal(restored.inference, undefined);
  assert.notEqual(f.ws.dialogSyncScope().id, scope.id);
  assert.deepEqual(restored.dialog.sync, { ...first.dialog.sync, remaining: 3 });
  assert.deepEqual(restored.dialog.messages, expected.map(line => ({ ...line, cards: [] })));
  assert.deepEqual(f.finish(unfinished).dialog.messages, restored.dialog.messages);
  assert.equal(f.saved(), undefined);
  assert.equal(f.db.get('SELECT value FROM meta WHERE key=?', witness), undefined);
  assert.deepEqual(f.send().inference.history, expected);
  f.boot();
  assert.deepEqual(f.rpc(continuation), denied);
});

test('context recovery: skip unsuccessful or sensitive pairs as a unit and do not return their allowance', t => {
  const f = reconnectFixture(t);
  grantContext(f);
  contextTurn(f, '请推荐一种颜色', '天蓝色');
  for (const answer of ['', '参考 https://example.org/', '委托编号 c_1234567890abcdef',
    '验证码 654321', '私人记忆含以下内容', JSON.stringify({ historyKey })]) {
    contextTurn(f, '问题原文不应单独出现', answer);
  }
  f.boot();
  const restored = f.rpc(continuation);
  assert.equal(restored.dialog.sync.remaining, 1);
  assert.deepEqual(restored.dialog.messages, [
    { role: 'user', text: '请推荐一种颜色', cards: [] }, { role: 'assistant', text: '天蓝色', cards: [] },
  ]);
});

test('context recovery: revocation, expiry, clear, profile change and exhaustion remove both durable entries', t => {
  const f = reconnectFixture(t);
  for (const invalidate of [
    () => f.ws.dialogConsent('撤销对话', f.time),
    () => { f.boot(); f.ws.dialogConsent('撤销双端对话', f.time); },
    () => f.rpc({ op: 'dialogClear', revision: f.rpc(read).dialog.revision, turn: f.turn() }),
    () => { f.role += '更新'; f.ws.publicKey(); },
    () => { f.time += 600000; },
    () => { for (let i = 0; i < 7; i++) f.finish(f.send()); },
  ]) {
    grantContext(f);
    f.finish(f.send());
    invalidate();
    f.boot();
    assert.equal(f.saved(), undefined, String(invalidate));
    assert.equal(f.db.get('SELECT value FROM meta WHERE key=?', witness), undefined);
    assert.deepEqual(f.rpc(continuation), denied);
    f.time += 1000;
  }
});

test('context recovery: reject a stale row or transplanted ciphertext even when its unkeyed checks are rebuilt', t => {
  const f = reconnectFixture(t);
  const hash = value => createHash('sha256').update(JSON.stringify([permit, value])).digest('hex');
  grantContext(f);
  f.finish(f.send());
  const old = f.saved();
  f.finish(f.send());
  const current = f.saved();
  f.db.run('UPDATE meta SET value=? WHERE key=?', old, permit);
  f.boot();
  assert.deepEqual(f.rpc(continuation), denied);
  const { check, ...fields } = JSON.parse(current);
  assert.equal(check, hash(fields));
  fields.sealed = JSON.parse(old).sealed;
  const moved = JSON.stringify({ ...fields, check: hash(fields) });
  f.db.run('UPDATE meta SET value=? WHERE key=?', moved, permit);
  f.db.run('UPDATE meta SET value=? WHERE key=?', hash(moved), witness);
  f.boot();
  assert.deepEqual(f.rpc(continuation), denied);
  assert.equal(f.saved(), moved);
  const ordinary = f.rpc(dual);
  f.ws.dialogConsent(command(ordinary), f.time).committed();
  assert.equal(f.rpc(read).state, 'ready');
});

test('a corrupted reconnect row cannot break the heartbeat, ordinary pairing or another dialog read', t => {
  const f = reconnectFixture(t);
  f.grant();
  const original = f.saved();
  for (const broken of ['{', 'null', JSON.stringify({ ...JSON.parse(original), remaining: 42 })]) {
    f.db.run('UPDATE meta SET value=? WHERE key=?', broken, permit);
    assert.ok(f.boot());
    assert.ok(f.ws.publicKey());
    assert.deepEqual(f.rpc(reconnect), denied);
    assert.deepEqual(f.rpc(once), denied);
    const p = f.rpc(dual);
    f.ws.dialogConsent(command(p), f.time).committed();
    assert.equal(f.rpc(read).state, 'ready');
    assert.equal(f.saved(), broken);
  }
});

const mobilePulse = { op: 'dialogPulse', model: true };
function firstQuestion(t, before = () => {}) {
  const f = reconnectFixture(t);
  const approval = f.ws.dialogConsent(command(f.rpc(dual)), f.time);
  approval.committed();
  f.scope = f.ws.dialogSyncScope();
  f.answers = [];
  f.ask = () => f.ws.dialogMobile(f.scope, '山上的风景怎么样？', f.time, text => f.answers.push(text));
  before(f);
  f.time = Math.ceil(f.time / 1000) * 1000;
  f.started = f.time;
  f.ask();
  assert.equal(f.ws.dialogBusy(), true);
  return f;
}

test('first read: same-page activation gives one pulse time to claim the turn without extending either grant', t => {
  const f = firstQuestion(t);
  f.time += 5000;
  assert.deepEqual(f.rpc(read, createIdentity()), denied);
  const initial = f.rpc(read);
  assert.equal(initial.dialog.model, 'busy');
  assert.equal(initial.dialog.sync.remaining, 8);
  assert.equal(initial.inference, undefined);
  assert.deepEqual(f.rpc(read), initial, 'same-second reads neither consume nor issue a turn');
  f.time = f.started + 8000;
  assert.equal(f.ws.dialogBusy(), true);
  assert.deepEqual(f.rpc(read), initial);
  const job = f.rpc(mobilePulse);
  assert.equal(job.inference.text, '山上的风景怎么样？');
  assert.equal(job.until, f.scope.at + 900000);
  assert.deepEqual(job.dialog.sync, { state: 'active', until: f.scope.until, remaining: 7 });
  assert.equal(f.rpc(mobilePulse).inference, undefined);
  f.finish(job);
  f.finish(job);
  assert.deepEqual(f.answers, ['合成黄色气球']);
  assert.equal(f.ws.dialogBusy(), false);
  f.time += 1000;
  f.ask();
  f.time += 6000;
  assert.equal(f.rpc(read).dialog.model, 'busy');
  f.time += 1000;
  assert.equal(f.rpc(mobilePulse).inference, undefined);
  assert.equal(f.rpc(read).dialog.sync.remaining, 7);
  assert.match(f.answers.at(-1), /未及时响应/);
});

test('first read: no page, different peer, previous activation and late read preserve the seven-second cutoff', t => {
  for (const mode of ['absent', 'other', 'activated', 'late', 'boundary']) {
    const f = firstQuestion(t, item => {
      if (mode === 'activated') assert.equal(item.rpc(read).dialog.model, 'idle');
      if (mode === 'boundary') {
        item.time = item.scope.until - 43000;
        // Keep the synthetic gateway and bridge on the same millisecond.
        item.time = Math.floor(item.time / 1000) * 1000;
      }
    });
    f.time = f.started + 6000;
    if (mode === 'other') assert.deepEqual(f.rpc(read, createIdentity()), denied);
    if (mode === 'activated' || mode === 'boundary') assert.equal(f.rpc(read).dialog.model, 'busy');
    f.time = mode === 'boundary' ? f.scope.until - 36000 : f.started + 7000;
    if (mode === 'late') assert.equal(f.rpc(read).dialog.model, 'idle');
    assert.equal(f.ws.dialogBusy(), false, mode);
    const result = f.rpc(mobilePulse);
    assert.equal(result.inference, undefined);
    assert.equal(result.dialog.sync.remaining, 8);
    assert.equal(f.answers.length, 1);
    assert.match(f.answers[0], /未及时响应/);
    assert.equal(f.rpc(read).dialog.model, 'idle');
  }
});

test('first read: reauthorizing the same page or timing out before any read cannot grant a second grace', t => {
  for (const mode of ['reauthorized', 'expired']) {
    const f = firstQuestion(t);
    if (mode === 'reauthorized') {
      f.ws.dialogConsent('撤销双端对话', f.time);
      const { revision } = f.rpc(read).dialog;
      const pending = f.rpc({ op: 'dialogSync', turn: f.turn(), revision });
      f.ws.dialogConsent('授权双端对话 ' + pending.dialog.sync.code, f.time).committed();
      f.scope = f.ws.dialogSyncScope();
    } else {
      f.time += 7000;
      f.ws.publicKey();
      assert.match(f.answers[0], /未及时响应/);
    }
    f.time += 1000;
    f.ask();
    f.time += 6500;
    assert.equal(f.rpc(read).dialog.model, 'busy');
    f.time += 500;
    assert.equal(f.ws.dialogBusy(), false, mode);
    assert.equal(f.rpc(mobilePulse).inference, undefined);
    assert.match(f.answers.at(-1), /未及时响应/);
  }
});

test('first read: repeated refreshes never move the absolute cap or restore a revoked question', t => {
  for (const [first, cutoff] of [[4500, 8000], [6999, 10000]]) {
    const f = firstQuestion(t);
    f.time = f.started + first;
    const waiting = f.rpc(read);
    f.time = f.started + cutoff - 1;
    assert.equal(f.ws.dialogBusy(), true);
    assert.deepEqual(f.rpc(read), waiting);
    f.time++;
    assert.equal(f.ws.dialogBusy(), false);
    assert.equal(f.rpc(mobilePulse).inference, undefined);
    assert.match(f.answers[0], /未及时响应/);
  }
  const f = firstQuestion(t);
  f.time += 6000;
  f.rpc(read);
  f.time += 1200;
  assert.equal(f.ws.dialogBusy(), true);
  f.ws.dialogConsent('撤销双端对话', f.time);
  assert.equal(f.ws.dialogBusy(), false);
  assert.equal(f.rpc(mobilePulse).inference, undefined);
  assert.deepEqual(f.answers, []);
});

test('live inference: a mobile job is sealed to its exact pulse, refreshed without extending and revoked immediately', t => {
  const f = reconnectFixture(t);
  f.grant();
  const answers = [];
  f.time += 1000;
  const scope = f.ws.dialogSyncScope();
  f.ws.dialogMobile(scope, '帮我描述一下蓝天', f.time, answer => answers.push(answer));
  f.pulse();
  assert.equal(fs.existsSync(f.liveFile), false);
  const job = f.rpc({ op: 'dialogPulse', model: true });
  const { turn, until } = job.inference, nonce = f.nonce;
  const packet = f.live();
  assert.equal(packet.from, f.ws.publicKey());
  assert.deepEqual(Object.keys(packet).sort(), ['from', 'packet']);
  assert.deepEqual(f.peer.open(packet), { nonce, turn, until, at: f.time });
  assert.throws(() => createIdentity().open(packet));
  f.time += 1999;
  f.pulse();
  assert.deepEqual(f.live(), packet);
  f.time++;
  f.pulse();
  assert.deepEqual(f.peer.open(f.live()), { nonce, turn, until, at: f.time });
  f.ws.dialogConsent('撤销双端对话', f.time);
  assert.deepEqual(f.live(), {}, 'no further IPC or heartbeat is needed to revoke');
  assert.equal(f.finish(job).dialog.messages.length, 0);
  assert.deepEqual(answers, []);
  f.time += 2000;
  f.pulse();
  assert.deepEqual(f.live(), {});
});

test('live inference: completion, clearing, expiry, loss of role, identity and permission all retire the original proof', t => {
  for (const change of [
    (f, job) => f.finish(job), f => f.ws.dialogEndSync(), f => f.rpc(close),
    f => f.ws.dialogConsent('撤销对话', f.time),
    f => f.ws.dialogConsent('清空对话', ++f.time),
    f => f.ws.dialogObserveOwner('owner:98765'),
    f => { f.role = '新角色'; f.ws.publicKey(); },
    f => { f.allowed = false; f.ws.publicKey(); },
    (f, job) => { f.time = job.inference.until; f.ws.publicKey(); },
    f => { f.time--; f.pulse(); },
  ]) {
    const f = reconnectFixture(t);
    f.grant();
    const job = f.send();
    assert.equal(f.peer.open(f.live()).turn, job.inference.turn);
    change(f, job);
    assert.deepEqual(f.live(), {}, String(change));
  }
});

test('live inference: a stale heartbeat cannot be renewed or a delayed answer attached to a newer job', t => {
  const f = reconnectFixture(t);
  f.grant();
  const job = f.send();
  f.time += 6000;
  f.pulse();
  assert.deepEqual(f.live(), {});
  f.time += 2000;
  f.pulse();
  assert.deepEqual(f.live(), {});
  assert.doesNotMatch(JSON.stringify(f.finish(job)), /合成黄色气球/);
  const fresh = f.send(), second = f.live();
  assert.equal(f.peer.open(second).turn, fresh.inference.turn);
  f.finish(job);
  assert.deepEqual(f.live(), second);
  f.finish(fresh);
  assert.deepEqual(f.live(), {});
});

test('live inference: a changed task sample cannot revive after the original counts reappear', t => {
  const f = reconnectFixture(t);
  const p = f.rpc(page);
  f.ws.dialogConsent('授权对话 ' + p.code, f.time).committed();
  const job = f.rpc({ op: 'dialogSend', model: true, taskAccess: true, turn: f.turn(),
    revision: f.rpc(read).dialog.revision, text: '根据我的任务概况，给我一些安排建议。' });
  assert.equal(job.inference.taskStats.openTasks, 0);
  assert.equal(f.peer.open(f.live()).turn, job.inference.turn);
  f.rows = [{ id: 'c_1234567812345678', owner: 'owner:12345', target_session: 'private:12345',
    authorization: { explicit: true }, status: 'active' }];
  f.time += 2000;
  f.pulse();
  assert.deepEqual(f.live(), {});
  f.rows = [];
  f.time += 2000;
  f.pulse();
  assert.deepEqual(f.live(), {});
  assert.doesNotMatch(JSON.stringify(f.finish(job)), /合成黄色气球/);
});

test('live inference: lost lock, replaced file or a new bridge prevents late cleanup or refresh', t => {
  const f = reconnectFixture(t);
  f.grant();
  f.send();
  const original = f.live();
  // The callback captured on dispatch may be stale when a new poll loses the lock.
  f.ws.poll(path.dirname(f.liveFile), () => false);
  f.ws.dialogEndSync();
  assert.deepEqual(f.live(), original);
  f.ws.dialogConsent('撤销对话', f.time);
  f.grant();
  f.send();
  const old = f.ws;
  f.boot();
  assert.equal(f.rpc(reconnect).state, 'ready');
  f.send();
  const replacement = f.live();
  assert.notEqual(replacement.from, original.from);
  old.dialogEndSync();
  assert.deepEqual(f.live(), replacement);
  fs.writeFileSync(f.liveFile, '{}');
  f.time += 2000;
  f.pulse();
  assert.deepEqual(f.live(), {});
});

test('live inference: malformed files and linked slots prevent dispatch and are never overwritten', t => {
  for (const mode of ['corrupt', 'wrong envelope', 'hardlink', 'directory']) {
    const f = reconnectFixture(t);
    f.grant();
    const original = mode === 'corrupt' ? '{' : mode === 'wrong envelope' ? '{"from":"x","packet":"x"}' : '{}';
    if (mode === 'directory') fs.mkdirSync(f.liveFile);
    else fs.writeFileSync(f.liveFile, original);
    if (mode === 'hardlink') fs.linkSync(f.liveFile, f.liveFile + '.alias');
    assert.deepEqual(f.send(), denied);
    if (mode === 'directory') assert.ok(fs.lstatSync(f.liveFile).isDirectory());
    else assert.equal(fs.readFileSync(f.liveFile, 'utf8'), original);
  }
});
