import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createIdentity } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createWorkspaceDialog, dualGrantText, pageGrantText, recoverGrantText, contextGrantText, syncGranted, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';
import { dialogReminder, dialogReminderCommand } from '../runtime/kernel/workspace-dialog-reminder.js';
import { bindOwnerCommitments, guardDelegationDelivery, dialogCommand, memoryQuestionInput } from '../runtime/kernel/owner-commitments.js';

const query = '查看接续';
const original = '先核对蓝色样品\n再录入测量值';
const next = '另一条讨论记录';

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const toggle = { enabled: true };
  const f = { db, toggle, cfg: { ownerQQ: '10001', simulation: { commitments: toggle } },
    time: new Date(2026, 11, 16, 8).getTime(), ready: true, available: true, writable: true, replies: [] };
  const now = () => f.time;
  let sequence = 0;
  const turn = () => (++sequence).toString(16).padStart(32, '0');
  f.turn = turn;
  const page = createIdentity().publicKey;
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      f.replies.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(50000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox, now,
      available: () => f.available, workspaceWritable: () => f.writable, quietDelay: () => 0 });
    // Exercise the real grant and selection lifecycle without a disk mailbox.
    const bridge = createIdentity();
    const dialog = createWorkspaceDialog({ now, db, bridgeKey: () => bridge.publicKey, owner: () => 'owner:' + f.cfg.ownerQQ, tasks: f.service.tasks,
      mine: task => task.owner === 'owner:' + f.cfg.ownerQQ && task.target_session === 'private:' + f.cfg.ownerQQ,
      target: () => 'private:' + f.cfg.ownerQQ, allowed: () => f.available && f.writable && toggle.enabled });
    Object.assign(f.service.workspace, {
      dialogContextActive: dialog.contextActive,
      dialogRecoverActive: dialog.recoverActive,
      dialogConsent: dialog.consent, dialogActive: dialog.active, dialogShared: dialog.shared,
      dialogObserveOwner: dialog.observeOwner, dialogSyncScope: dialog.syncScope, dialogMobile: dialog.mobile,
    });
    f.exec = (body, peer = page) => dialog.execute(peer, body, now() + 3000, () => true);
  };
  f.restart();
  f.send = (text = query, changes = {}, extra = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'in-' + ++sequence,
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...extra },
    ...changes,
  });
  f.view = () => f.exec({ op: 'dialogRead' }).dialog;
  f.authorize = async () => {
    const { code } = f.exec({ op: 'dialogConnect' });
    await f.send('授权对话 ' + code);
    assert.ok(f.view());
    assert.ok(!f.all().includes(code));
    f.time += 2000;
  };
  f.write = (text = original, assistant = false) => {
    const id = turn();
    f.exec({ op: 'dialogSend', text: assistant ? '如何核对？' : text, model: assistant, turn: id });
    if (assistant) f.exec({ op: 'dialogFinish', text, turn: id });
    return f.view().messages.findLast(m => m.text === text)?.shareId;
  };
  f.share = id => {
    const revision = f.view().revision;
    const count = f.replies.length;
    const result = f.exec({ op: 'dialogShare', id, revision, turn: turn() });
    assert.equal(result.state, 'ready');
    assert.equal(f.replies.length, count);
    return f.service.workspace.dialogShared();
  };
  f.last = () => f.replies.at(-1);
  f.row = () => f.outbox.get(f.db.get('SELECT MAX(id) AS id FROM outbox').id);
  f.all = () => JSON.stringify(f.db.all('SELECT * FROM outbox'));
  f.queue = async () => {
    f.time += 2000;
    f.ready = false;
    await f.send();
    const row = f.row();
    assert.equal(row.state, 'pending');
    assert.ok(row.payload.dialogRef);
    return row;
  };
  return f;
}

const connectDual = f => f.exec({ op: 'dialogConnect', dual: true });
const grantDual = (f, code, messageId = f.turn(), extra = {}) => f.send('授权对话双端 ' + code,
  { messageId }, { message_type: 'private', message_id: messageId, ...extra });

test('owner dialog: full-page basic sync needs its own exact original private command', async t => {
  const f = fixture(t);
  const pending = f.exec({ op: 'dialogConnect', dual: true, duration: 'page-v1' });
  const code = pending.code, command = '授权对话双端整段 ' + code;
  const event = { message_type: 'private' };
  for (const text of ['授权对话双端 ' + code, '授权对话双端重连 ' + code, '授权对话双端续聊 ' + code,
    '授权对话 ' + code, '授权双端对话 ' + code, command + '。', ' ' + command, command + '\n',
    '授权对话双端整段  ' + code, '授权对话双端整段 A' + code.slice(1), '授权对话双端整\u200b段 ' + code,
    '接续对话 ' + command, pageGrantText]) {
    assert.equal(dialogCommand(text), true);
    await f.send(text, {}, event);
    assert.deepEqual(f.exec({ op: 'dialogRead' }), pending);
  }
  for (const extra of [{ sender: { user_id: '12345' } }, { message_type: 'group' }, { message_type: undefined },
    { reply: {} }, { raw_message: '转发 ' + command }, { time: f.time / 1000 - 120 }, { time: f.time / 1000 + 1 },
    { message: ['授权对话双端整段 ', code].map(text => ({ type: 'text', data: { text } })) }]) {
    await f.send(command, {}, { ...event, ...extra });
    assert.deepEqual(f.exec({ op: 'dialogRead' }), pending);
  }
  const id = f.turn();
  await f.send(command, { messageId: id }, { ...event, raw_message: command, message_id: id });
  assert.equal(f.last(), pageGrantText);
  assert.match(f.last(), /最多 15 分钟、共 16 轮/u);
  assert.doesNotMatch(f.last(), /10 分钟|共 8 轮/u);
  assert.equal(shareableDialogText(command), false);
  assert.equal(shareableDialogText(pageGrantText), false);
  assert.equal(f.row().state, 'sent');
  assert.equal(f.row().payload.dialogSync.id, f.service.workspace.dialogSyncScope().id);
  assert.deepEqual(f.view().sync, { state: 'active', until: f.time + 900000, remaining: 16, duration: 'page-v1' });
  const scope = f.service.workspace.dialogSyncScope();
  f.time += 1000;
  await f.send(command, { messageId: id }, { ...event, message_id: id });
  assert.equal(f.service.workspace.dialogSyncScope(), scope);
  assert.equal(f.replies.filter(text => text === pageGrantText).length, 1);
  assert.ok(!f.all().includes(code));
});

test('owner dialog: full-page receipt cannot borrow a basic scope, a tool scope or a longer delivery window', async t => {
  for (const duration of [undefined, 'page-v1']) {
    const f = fixture(t);
    f.ready = false;
    const { code } = f.exec({ op: 'dialogConnect', dual: true, ...(duration && { duration }) });
    await f.send((duration ? '授权对话双端整段 ' : '授权对话双端 ') + code, {}, { message_type: 'private' });
    const row = f.row(), workspace = f.service.workspace, scope = workspace.dialogSyncScope;
    const guard = item => guardDelegationDelivery(f.service, item);
    assert.equal(guard(row), duration ? pageGrantText : dualGrantText);
    for (const text of [duration ? dualGrantText : pageGrantText, contextGrantText, recoverGrantText, syncGranted]) {
      const forged = structuredClone(row);
      forged.payload.text = text;
      assert.throws(() => guard(forged), { permanent: true });
    }
    for (const alteration of [{ duration: duration ? 'other' : 'page-v1' }, { tasks: 'counts-v1' },
      { weather: 'city-v1' }, { web: 'query-v1' }, { until: scope().until + 1 }]) {
      workspace.dialogSyncScope = () => ({ ...scope(), ...alteration });
      assert.throws(() => guard(row), { permanent: true });
    }
    workspace.dialogSyncScope = scope;
    f.time += 120000;
    assert.throws(() => guard(row), { permanent: true });
    assert.equal(workspace.dialogSyncScope().duration, duration);
    await f.send('撤销双端对话', {}, { message_type: 'private' });
    assert.equal(workspace.dialogSyncScope(), null);
    assert.equal(f.view().sync, undefined);
  }
});

test('owner dialog: one exact private command commits the page and only the basic sync grant', async t => {
  const f = fixture(t);
  const pending = connectDual(f);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.dual, true);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  const { code } = pending;
  const exact = '授权对话双端 ' + code;
  const marker = 'original-owner-event';
  await grantDual(f, code, marker, { raw_message: exact });
  assert.equal(f.last(), dualGrantText);
  assert.match(f.last(), /^已连接小鲸鱼对话和基础双端对话。/u);
  const scope = f.service.workspace.dialogSyncScope();
  const page = f.exec({ op: 'dialogRead' });
  assert.equal(page.until, f.time + 900000);
  assert.equal(scope.until, f.time + 600000);
  assert.deepEqual(page.dialog.sync, { state: 'active', until: scope.until, remaining: 8 });
  assert.deepEqual(Object.keys(scope).sort(), ['at', 'id', 'until']);
  assert.equal(f.service.workspace.dialogActive(scope.id), false, 'a scope id is never a page grant');
  const receipt = f.row();
  assert.equal(receipt.state, 'sent');
  assert.equal(receipt.payload.dialogSync.id, scope.id);
  assert.match(receipt.payload.dialogSync.proof, /^[a-f0-9]{64}$/u);
  assert.equal(receipt.payload.dialogGrant, undefined);
  assert.ok(!f.all().includes(code));
  assert.equal(f.service.tasks.list().length, 0);
  f.time += 2000;
  await grantDual(f, code, marker);
  assert.equal(f.replies.length, 1);
  await grantDual(f, code);
  assert.notEqual(f.last(), dualGrantText);
  assert.equal(f.service.workspace.dialogSyncScope(), scope);
  assert.equal(f.exec({ op: 'dialogRead' }).until, page.until);
  const messageId = f.turn();
  f.service.dialogInput({ scope, key: 'private:10001', kind: 'private', messageId,
    event: { user_id: '10001', message_type: 'private', message_id: messageId, time: f.time / 1000,
      message: [{ type: 'text', data: { text: '继续上面的解释。' } }] } });
  const { inference } = f.exec({ op: 'dialogPulse', model: true });
  assert.equal(inference.text, '继续上面的解释。');
  assert.deepEqual(inference.history, []);
  for (const key of ['tasks', 'taskStats', 'web', 'weather']) assert.equal(Object.hasOwn(inference, key), false);
  f.exec({ op: 'dialogFinish', turn: inference.turn, text: '合成回答' });
  await f.outbox.chain;
  assert.equal(f.last(), '合成回答');
  assert.equal(f.view().sync.remaining, 7);
  await f.send('撤销双端对话', {}, { message_type: 'private' });
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.equal(f.exec({ op: 'dialogRead' }).until, page.until);
  assert.deepEqual(f.view().messages, []);
  assert.throws(() => guardDelegationDelivery(f.service, receipt), { permanent: true });
  await grantDual(f, code);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  await f.send('撤销对话', {}, { message_type: 'private' });
  assert.equal(f.exec({ op: 'dialogRead' }).state, 'denied');
});

test('owner dialog: a dual challenge cannot be pasted, relayed, split, downgraded or upgraded', async t => {
  const f = fixture(t);
  const { code } = connectDual(f);
  const exact = '授权对话双端 ' + code;
  const privateEvent = { message_type: 'private' };
  for (const text of ['授权对话 ' + code, '授权对话接回 ' + code, '授权双端对话 ' + code,
    '授权双端对话任务 ' + code, '授权双端对话天气联网 ' + code, '授权对话双端天气 ' + code,
    '授权对话双端  ' + code, '授权对话双端 ABCDEF012345', '授权对话双\u200b端 ' + code, ' ' + exact,
    exact + '\n', exact + '。', '接续对话 ' + exact, '复制：“' + exact + '”', exact + '\n委托 5分钟后 核对',
    '用这个 授权 对 话 双 端 ' + code, dualGrantText]) {
    assert.equal(dialogCommand(text), true, text);
    await f.send(text, {}, privateEvent);
    assert.equal(f.service.workspace.dialogSyncScope(), null);
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  }
  for (const event of [{ sender: { user_id: 20002 } }, { user_id: '10002' }, { message_type: 'group' }, { message_type: undefined },
    { group_id: 1 }, { sub_type: 'group' }, { post_type: 'notice' }, { time: f.time / 1000 - 120 },
    { time: f.time / 1000 + 1 }, { reply: {} }, { quote: 'copy' }, { forward: true }, { raw_message: '引用原文' },
    { msg_id: 'wrong-event' }, { message_id: 'wrong-event' }, { message: [{ type: 'text', data: { text: exact, extra: 1 } }] },
    { message: ['授权对话双端 ', code].map(text => ({ type: 'text', data: { text } })) }]) {
    await grantDual(f, code, f.turn(), event);
    assert.equal(f.service.workspace.dialogSyncScope(), null);
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  }
  assert.equal(f.service.tasks.list().length, 0);
  assert.ok(!f.all().includes(code));
  f.time += 120000;
  await grantDual(f, code);
  assert.equal(f.exec({ op: 'dialogRead' }).state, 'denied');

  const ordinary = f.exec({ op: 'dialogConnect' });
  await grantDual(f, ordinary.code);
  assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  await f.send('授权对话 ' + ordinary.code, {}, privateEvent);
  assert.equal(f.view().sync, undefined);
  for (const options of [{}, { tasks: 'counts-v1' }, { weather: 'city-v1' }, { web: 'query-v1' }]) {
    const sync = f.exec({ op: 'dialogSync', revision: f.view().revision, turn: f.turn(), ...options }).dialog.sync;
    await grantDual(f, sync.code);
    assert.deepEqual(f.view().sync, sync);
    f.exec({ op: 'dialogSyncOff', revision: f.view().revision, turn: f.turn() });
  }
});

test('owner dialog: the combined receipt dies with its exact scope, lifetime and issuing connector', async t => {
  for (const change of ['revoke', 'clear', 'close', 'owner', 'disabled', 'expired', 'restart']) {
    const f = fixture(t);
    f.ready = false;
    const { code } = connectDual(f);
    await grantDual(f, code);
    const row = f.row();
    assert.equal(row.state, 'pending');
    const check = item => guardDelegationDelivery(f.service, item);
    assert.equal(check(row), dualGrantText);
    for (const alter of [i => { delete i.payload.dialogSync; }, i => { i.payload.dialogSync.id = 'f'.repeat(32); },
      i => { i.payload.dialogSync.stamp--; }, i => { i.payload.dialogSync.proof = '0'.repeat(64); },
      i => { i.payload.dialogSync.extra = true; }, i => { i.payload.text = syncGranted; },
      i => { i.payload.text += '扩权'; }, i => { i.payload.owner = 'owner:20002'; },
      i => { i.dedupeKey = 'commitment-reply:' + 'f'.repeat(64); }, i => { i.key = 'private:20002'; }]) {
      const forged = structuredClone(row);
      alter(forged);
      assert.throws(() => check(forged), { permanent: true });
    }
    const workspace = f.service.workspace;
    const getScope = workspace.dialogSyncScope;
    for (const extra of [{ tasks: 'counts-v1' }, { weather: 'city-v1' }, { web: 'query-v1' }]) {
      workspace.dialogSyncScope = () => ({ ...getScope(), ...extra });
      assert.throws(() => check(row), { permanent: true });
    }
    workspace.dialogSyncScope = getScope;
    f.time += 2000;
    if (change === 'revoke') await f.send('撤销双端对话', {}, { message_type: 'private' });
    if (change === 'clear') f.exec({ op: 'dialogClear', revision: f.view().revision, turn: f.turn() });
    if (change === 'close') f.exec({ op: 'dialogClose' });
    if (change === 'owner') { f.cfg.ownerQQ = '20002'; f.service.summary(); f.cfg.ownerQQ = '10001'; }
    if (change === 'disabled') f.writable = false;
    if (change === 'expired') f.time += 118000;
    if (change === 'restart') f.restart();
    assert.throws(() => check(row), { permanent: true }, change);
    f.ready = true;
    await f.outbox.drain(5);
    assert.ok(!f.replies.includes(dualGrantText), change);
  }
});

const recovery = (f, recover = 'once') => f.exec({ op: 'dialogConnect', dual: true, recover });
const grantRecovery = (f, code, messageId = f.turn(), extra = {}) => f.send('授权对话双端重连 ' + code,
  { messageId }, { message_type: 'private', message_id: messageId, ...extra });

test('owner dialog: recovery needs its own literal, fresh, private event and cannot borrow another grant', async t => {
  const f = fixture(t);
  const { code } = recovery(f);
  assert.match(code, /^[a-f0-9]{12}$/u);
  const command = '授权对话双端重连 ' + code;
  const privateEvent = { message_type: 'private' };
  for (const text of ['授权对话 ' + code, '授权对话双端 ' + code, '授权双端对话 ' + code, '授权双端对话天气联网 ' + code,
    '授权双端对话任务 ' + code, '授权对话接回 ' + code, '接续对话 ' + command, '授权对话双端重连 ABCDEF987654',
    '授权对话双端重连  ' + code, '授权对话双端重\u200b连 ' + code, '请发' + command, command + '。',
    command + '\n撤销对话', ' ' + command, '确认更改 ' + code + command, recoverGrantText]) {
    assert.equal(dialogCommand(text), true, text);
    await f.send(text, {}, privateEvent);
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  }
  let submitted = false;
  f.service.workspace.memoryQuestion = () => { submitted = true; };
  await f.send('用私人记忆回答 ' + command, {}, privateEvent);
  assert.equal(submitted, false);
  assert.equal(shareableDialogText(command), false);
  assert.equal(shareableDialogText(recoverGrantText), false);
  for (const extra of [{ forward: true }, { reply: {} }, { quote: 'x' }, { sender: { user_id: '20002' } },
    { user_id: '20002' }, { message_type: 'group', group_id: '10002' }, { message_type: undefined },
    { message_id: 'unknown' }, { time: f.time / 1000 - 120 }, { time: f.time / 1000 + 1 },
    { raw_message: '转发 ' + command }, { message: ['授权对话双端重连 ', code].map(text => ({ type: 'text', data: { text } })) }]) {
    await grantRecovery(f, code, f.turn(), extra);
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  }
  assert.ok(!f.all().includes(code));
  f.time += 120000;
  await grantRecovery(f, code);
  assert.equal(f.exec({ op: 'dialogRead' }).state, 'denied');
  const basic = connectDual(f);
  await grantRecovery(f, basic.code);
  assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  await grantDual(f, basic.code);
  assert.equal(f.last(), dualGrantText);
  const forged = f.row();
  forged.payload.text = recoverGrantText;
  assert.throws(() => guardDelegationDelivery(f.service, forged), { permanent: true });
  f.restart();
  assert.equal(recovery(f, 'return').state, 'denied');
});

test('owner dialog: only the original scope can deliver a recovery approval, reconnect never replays it', async t => {
  const f = fixture(t);
  const { code } = recovery(f);
  const originalId = f.turn();
  f.ready = false;
  await grantRecovery(f, code, originalId);
  const scope = f.service.workspace.dialogSyncScope();
  const receipt = f.row();
  const guard = row => guardDelegationDelivery(f.service, row);
  assert.equal(receipt.state, 'pending');
  assert.equal(guard(receipt), recoverGrantText);
  assert.match(receipt.payload.text, /允许原页面重连一次/u);
  assert.equal(receipt.payload.dialogSync.id, scope.id);
  const verify = f.service.workspace.dialogRecoverActive;
  f.service.workspace.dialogRecoverActive = () => false;
  assert.throws(() => guard(receipt), { permanent: true });
  f.service.workspace.dialogRecoverActive = verify;
  assert.equal(f.view().sync.remaining, 8);
  assert.ok(!f.all().includes(code));
  for (const mutate of [r => { r.payload.text = dualGrantText; }, r => { r.payload.text = syncGranted; },
    r => { r.payload.dialogSync.id = 'f'.repeat(32); }, r => { delete r.payload.dialogSync; },
    r => { r.payload.dialogSync.proof = 'a'.repeat(64); }, r => { r.payload.dialogSync.recover = true; }]) {
    const bad = structuredClone(receipt);
    mutate(bad);
    assert.throws(() => guard(bad), { permanent: true });
  }
  await grantRecovery(f, code, originalId);
  assert.equal(f.row().id, receipt.id);
  f.time += 2000;
  f.restart();
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  const returned = recovery(f, 'return');
  assert.equal(returned.state, 'ready');
  assert.equal(returned.dialog.sync.until, scope.until);
  assert.notEqual(f.service.workspace.dialogSyncScope().id, scope.id);
  assert.throws(() => guard(receipt), { permanent: true });
  f.ready = true;
  await f.outbox.drain(5);
  assert.ok(!f.replies.includes(recoverGrantText));
  await grantRecovery(f, code);
  assert.notEqual(f.last(), recoverGrantText);
  f.restart();
  assert.equal(recovery(f, 'return').state, 'denied');
});

test('owner dialog: a relayed or misattributed withdrawal cannot cancel another owner’s reconnect', async t => {
  const f = fixture(t);
  const { code } = recovery(f);
  await grantRecovery(f, code);
  f.time += 2000;
  f.restart();
  for (const command of ['撤销对话', '撤销双端对话', '清空对话']) {
    for (const extra of [{ forward: true }, { reply: {} }, { sender: { user_id: '20002' } },
      { raw_message: '转发 ' + command }, { message_id: 'stale-event' }, { time: f.time / 1000 - 120 },
      { message: [command.slice(0, 2), command.slice(2)].map(text => ({ type: 'text', data: { text } })) }]) {
      await f.send(command, {}, { message_type: 'private', ...extra });
    }
  }
  assert.equal(recovery(f, 'return').state, 'ready');
});

test('owner dialog: either QQ revoke command invalidates recovery before any restarted page reconnects', async t => {
  for (const command of ['撤销对话', '撤销双端对话']) {
    const f = fixture(t);
    const { code } = recovery(f);
    await grantRecovery(f, code);
    assert.equal(f.last(), recoverGrantText);
    f.time += 2000;
    f.restart();
    assert.equal(f.service.workspace.dialogSyncScope(), null);
    await f.send(command, {}, { message_type: 'private' });
    assert.match(f.last(), /已断开|已撤销/u);
    f.restart();
    assert.equal(recovery(f, 'return').state, 'denied');
    assert.equal(f.service.workspace.dialogSyncScope(), null);
  }
});

test('owner dialog: rollback of the owner reply cannot confer a live or recoverable grant', async t => {
  const f = fixture(t);
  const { code } = recovery(f);
  f.db.exec("CREATE TRIGGER refuse_owner_reply BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'test refusal'); END");
  await assert.rejects(grantRecovery(f, code), /test refusal/u);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.equal(f.all(), '[]');
  f.restart();
  assert.equal(recovery(f, 'return').state, 'denied');
});

const historyKey = createHash('sha256').update('isolated test page').digest('hex');
const resumeHistory = (f, recover = 'context', key = historyKey) =>
  f.exec({ op: 'dialogConnect', dual: true, recover, historyKey: key });
const permitHistory = (f, code, messageId = f.turn(), extra = {}) => f.send('授权对话双端续聊 ' + code,
  { messageId }, { message_type: 'private', message_id: messageId, ...extra });

test('owner dialog: context permission requires a fresh literal owner command and has no fallback mode', async t => {
  const f = fixture(t);
  const pending = resumeHistory(f);
  const { code } = pending;
  assert.match(code, /^[a-f0-9]{12}$/u);
  assert.deepEqual(pending, { state: 'pending', code, until: f.time + 120000, dual: true, recover: 'context' });
  const command = '授权对话双端续聊 ' + code;
  for (const text of ['授权对话双端重连 ' + code, '授权对话双端 ' + code, '授权双端对话任务 ' + code,
    '授权对话接回 ' + code, '授权对话 ' + code, '授权对话双端续聊  ' + code, command + '。',
    '授权对话双端续聊 FFFFFFFFFFFF', '授权对话双端续\u200b聊 ' + code, '接续对话 ' + command,
    '委托 5分钟后 ' + command, '请解释“' + command + '”', command + '\n撤销对话', contextGrantText,
    historyKey, '委托 5分钟后 ' + historyKey, JSON.stringify({ historyKey })]) {
    assert.equal(dialogCommand(text), true, text);
    await f.send(text, {}, { message_type: 'private' });
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  }
  for (const extra of [{ forward: true }, { quote: 'x' }, { message_type: 'group', group_id: 10002 },
    { sender: { user_id: '20002' } }, { message_id: 'other' }, { raw_message: '转发 ' + command },
    { time: f.time / 1000 - 120 }, { time: f.time / 1000 + 1 },
    { message: ['授权对话双端续聊 ', code].map(text => ({ type: 'text', data: { text } })) }]) {
    await permitHistory(f, code, f.turn(), extra);
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
  }
  assert.equal(shareableDialogText(command), false);
  assert.equal(shareableDialogText(contextGrantText), false);
  assert.equal(f.service.tasks.list().length, 0);
  assert.ok(!f.all().includes(code) && !f.all().includes(historyKey));
  f.time += 120000;
  await permitHistory(f, code);
  assert.equal(f.exec({ op: 'dialogRead' }).state, 'denied');
  assert.equal(f.service.workspace.dialogSyncScope(), null);
});

test('owner dialog: context and blank reconnect receipts cannot substitute for each other', async t => {
  for (const context of [true, false]) {
    const f = fixture(t);
    const request = context ? resumeHistory(f) : recovery(f);
    const expected = context ? contextGrantText : recoverGrantText;
    const other = context ? recoverGrantText : contextGrantText;
    await (context ? grantRecovery : permitHistory)(f, request.code);
    assert.equal(f.exec({ op: 'dialogRead' }).state, 'pending');
    const marker = f.turn();
    f.ready = false;
    await (context ? permitHistory : grantRecovery)(f, request.code, marker);
    const row = f.row();
    const scope = f.service.workspace.dialogSyncScope();
    const workspace = f.service.workspace;
    assert.equal(row.payload.dialogSync.id, scope.id);
    assert.equal(workspace.dialogContextActive(scope), context);
    assert.equal(workspace.dialogRecoverActive(scope), !context);
    assert.equal(guardDelegationDelivery(f.service, row), expected);
    assert.ok(!f.all().includes(historyKey) && !f.all().includes(request.code));
    await (context ? permitHistory : grantRecovery)(f, request.code, marker);
    assert.equal(f.row().id, row.id);
    for (const mutate of [r => { r.payload.text = other; }, r => { r.payload.text = dualGrantText; },
      r => { delete r.payload.dialogSync; }, r => { r.payload.dialogSync.historyKey = historyKey; }]) {
      const forged = structuredClone(row);
      mutate(forged);
      assert.throws(() => guardDelegationDelivery(f.service, forged), { permanent: true });
    }
    const method = context ? 'dialogContextActive' : 'dialogRecoverActive';
    const verify = workspace[method];
    workspace[method] = () => false;
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
    workspace[method] = verify;
    f.time += 2000;
    f.restart();
    const wrong = context ? recovery(f, 'return') : resumeHistory(f, 'continue');
    assert.equal(wrong.state, 'denied');
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
    f.ready = true;
    await f.outbox.drain(5);
    assert.ok(!f.replies.includes(expected));
  }
});

async function mobilePair(f, text, answer) {
  f.time += 2000;
  const messageId = f.turn();
  const input = { kind: 'private', key: 'private:10001', scope: f.service.workspace.dialogSyncScope(), messageId,
    event: { message_type: 'private', user_id: '10001', message_id: messageId, time: f.time / 1000,
      message: [{ type: 'text', data: { text } }] } };
  assert.equal(await f.service.handle(input), false);
  await f.service.dialogInput(input);
  const { inference } = f.exec({ op: 'dialogPulse', model: true });
  assert.equal(inference.text, text);
  assert.ok(!JSON.stringify(inference).includes(historyKey));
  for (const key of ['tasks', 'taskStats', 'weather', 'web', 'historyKey']) assert.equal(Object.hasOwn(inference, key), false);
  f.exec({ op: 'dialogFinish', turn: inference.turn, text: answer });
  await f.outbox.chain;
  assert.equal(f.last(), answer);
  return inference.history;
}

test('owner dialog: only the most recent three completed QQ pairs continue once without private receipts or extra tools', async t => {
  const f = fixture(t);
  const { code } = resumeHistory(f);
  await permitHistory(f, code);
  assert.equal(f.last(), contextGrantText);
  assert.match(f.last(), /允许原页面续聊一次/u);
  assert.match(f.last(), /3 对.*本机.*加密/u);
  const receipt = f.row();
  const scope = f.service.workspace.dialogSyncScope();
  const pairs = [
    ['春天会开什么花？', '迎春花和桃花。'],
    ['哪种花是黄色的？', '迎春花是黄色的。'],
    ['它有几片花瓣？', '常见的有六片。'],
    ['它的枝条是什么颜色？', '嫩枝一般是绿色的。'],
  ];
  for (const [question, answer] of pairs) await mobilePair(f, question, answer);
  const stored = f.all() + JSON.stringify(f.db.all('SELECT * FROM meta'));
  for (const secret of [historyKey, code, ...pairs.flat()]) assert.equal(stored.includes(secret), false);
  f.time += 2000;
  f.restart();
  const otherPage = createIdentity();
  assert.deepEqual(f.exec({ op: 'dialogConnect', dual: true, recover: 'continue', historyKey }, otherPage.publicKey),
    { state: 'denied' });
  const returned = resumeHistory(f, 'continue');
  assert.equal(returned.state, 'ready');
  assert.equal(returned.until, scope.until + 300000);
  assert.deepEqual(returned.dialog.sync, { state: 'active', until: scope.until, remaining: 4 });
  assert.notEqual(f.service.workspace.dialogSyncScope().id, scope.id);
  assert.throws(() => guardDelegationDelivery(f.service, receipt), { permanent: true });
  const history = pairs.slice(1).flatMap(([question, answer]) => [
    { role: 'user', text: question }, { role: 'assistant', text: answer },
  ]);
  assert.deepEqual(returned.dialog.messages, history.map(line => ({ ...line, cards: [] })));
  assert.ok(!JSON.stringify(returned).includes(historyKey));
  assert.deepEqual(await mobilePair(f, '它开花时有叶子吗？', '通常先花后叶。'), history);
  f.restart();
  assert.equal(resumeHistory(f, 'continue').state, 'denied');
});

test('owner dialog: private material is never reattached as a fragment of a completed pair', async t => {
  const f = fixture(t);
  const { code } = resumeHistory(f);
  await permitHistory(f, code);
  const question = '花园里有什么？', answer = '一座红色的凉亭。';
  await mobilePair(f, question, answer);
  await mobilePair(f, '画稿完成后会怎么样？', '还需要先走审批流程。');
  f.time += 2000;
  f.restart();
  const returned = resumeHistory(f, 'continue');
  assert.equal(returned.state, 'ready');
  assert.equal(returned.dialog.sync.remaining, 6, 'redaction never refunds a model turn');
  assert.deepEqual(returned.dialog.messages, [
    { role: 'user', text: question, cards: [] }, { role: 'assistant', text: answer, cards: [] },
  ]);
  assert.deepEqual(await mobilePair(f, '它在哪里？', '在花园里。'),
    [{ role: 'user', text: question }, { role: 'assistant', text: answer }]);
});

test('owner dialog: invalid key, QQ withdrawal or expired scope cannot restore private pairs', async t => {
  for (const cause of ['wrong-key', '撤销双端对话', '撤销对话', '清空对话', 'expiry']) {
    const f = fixture(t);
    const { code } = resumeHistory(f);
    await permitHistory(f, code);
    const scope = f.service.workspace.dialogSyncScope();
    await mobilePair(f, '秋天会开什么花？', '桂花和菊花。');
    f.restart();
    if (cause === 'expiry') f.time = scope.until;
    else if (cause !== 'wrong-key') await f.send(cause, {}, { message_type: 'private' });
    const result = resumeHistory(f, 'continue', cause === 'wrong-key' ? 'f'.repeat(64) : historyKey);
    assert.deepEqual(result, { state: 'denied' });
    assert.equal(f.service.workspace.dialogSyncScope(), null);
  }
});

const analysis = '根据我的任务概况，给我一些安排建议。';
async function taskSync(t, options = { tasks: 'counts-v1' }) {
  const f = fixture(t);
  await f.authorize();
  f.request = extra => f.exec({ op: 'dialogSync', turn: f.turn(), revision: f.view().revision, ...extra });
  f.consent = command => f.send(command, {}, { message_type: 'private' });
  f.syncTurn = f.turn();
  f.pending = f.request({ ...options, turn: f.syncTurn }).dialog.sync;
  f.activate = async () => {
    await f.consent('授权双端对话任务 ' + f.pending.code);
    assert.equal(f.view().sync.state, 'active');
    f.time += 2000;
  };
  f.askPhone = async () => {
    const messageId = 'query-' + f.turn();
    await f.service.dialogInput({ scope: f.service.workspace.dialogSyncScope(), key: 'private:10001', kind: 'private', messageId,
      event: { message_id: messageId, user_id: '10001', message_type: 'private', time: Math.floor(f.time / 1000),
        message: [{ type: 'text', data: { text: analysis } }] } });
    return f.exec({ op: 'dialogPulse', model: true });
  };
  return f;
}

test('owner dialog: task overview requires its own exact original command, page proof and receipt', async t => {
  const f = await taskSync(t);
  const pending = f.pending;
  assert.equal(pending.state, 'pending');
  assert.equal(pending.tasks, 'counts-v1');
  assert.equal(pending.tasksGrant, f.syncTurn);
  const code = pending.code;
  for (const variant of ['', '天气', '联网', '天气联网', '任务天气', '联网任务', '任务 ', ' 任务']) {
    await f.consent('授权双端对话' + variant + ' ' + code);
    assert.deepEqual(f.view().sync, pending);
  }
  const exact = '授权双端对话任务 ' + code;
  for (const event of [{ sender: { user_id: '10002' } }, { message_type: 'group' }, { time: f.time / 1000 - 121 },
    { message: ['授权双端对话任务 ', code].map(text => ({ type: 'text', data: { text } })) }]) {
    await f.send(exact, {}, { message_type: 'private', ...event });
    assert.deepEqual(f.view().sync, pending);
  }
  await f.activate();
  const receipt = f.row();
  assert.match(f.last(), /^已开启双端对话.*模型可读取未结束委托数、排程中的一次性提醒数及采样时间.*不传任务标题或对话历史.*共用 8 轮/u);
  assert.ok(!f.all().includes(code));
  const active = f.view().sync;
  assert.equal(active.tasksGrant, f.syncTurn);
  assert.equal(active.tasks, 'counts-v1');
  assert.equal(active.remaining, 8);
  assert.equal(active.weather, undefined);
  assert.equal(active.web, undefined);
  await f.consent(exact);
  assert.deepEqual(f.view().sync, active);
  const damaged = structuredClone(receipt);
  delete damaged.payload.dialogSync;
  assert.throws(() => guardDelegationDelivery(f.service, damaged), { permanent: true });
  await f.consent('撤销双端对话');
  assert.throws(() => guardDelegationDelivery(f.service, receipt), { permanent: true });
  for (const extra of [{ tasks: true }, { tasks: 'unknown' }, { tasks: 'counts-v1', weather: 'city-v1' },
    { tasks: 'counts-v1', web: 'query-v1' }, { tasks: 'counts-v1', tasksGrant: f.syncTurn }]) {
    assert.equal(f.request(extra).state, 'denied');
  }
  const ordinary = f.request({}).dialog.sync;
  await f.consent('授权双端对话任务 ' + ordinary.code);
  assert.deepEqual(f.view().sync, ordinary);
  await f.consent('授权双端对话 ' + ordinary.code);
  assert.equal(f.view().sync.tasks, undefined);
});

test('owner dialog: delayed QQ task analysis rechecks scope, owner, counts and original sampling deadline', async t => {
  for (const reason of ['live', 'changed', 'expired', 'revoke', 'owner', 'readonly', 'restart']) {
    const f = await taskSync(t);
    await f.activate();
    const { inference } = await f.askPhone();
    assert.deepEqual(inference.taskStats, { openTasks: 0, scheduledReminders: 0, sampledAt: f.time });
    const answer = '先留出半小时整理思路。';
    f.ready = false;
    f.exec({ op: 'dialogFinish', turn: inference.turn, text: answer });
    const row = f.row();
    assert.equal(row.state, 'pending');
    assert.match(row.payload.text, /重新核对双端对话/);
    assert.doesNotMatch(f.all(), /先留出半小时|根据我的任务概况|未结束委托 0 项|sampledAt|openTasks/u);
    if (reason === 'changed') {
      const result = f.service.tasks.create({ owner: 'owner:10001', target_session: 'private:10001',
        goal: '不应进入摘要的私人内容', next_check_at: f.time + 3600000,
        authorization: { explicit: true, granted_by: 'user', source: 'qq', scope: 'this_item' } });
      assert.equal(result.created, true);
    }
    if (reason === 'expired') f.time = inference.until;
    if (reason === 'revoke') await f.consent('撤销双端对话');
    if (reason === 'owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (reason === 'readonly') f.writable = false;
    if (reason === 'restart') f.restart();
    f.ready = true;
    await f.outbox.drain(10);
    if (reason === 'live') {
      assert.match(f.last(), /^先留出半小时整理思路。\n任务概况 · \d\d:\d\d\n未结束委托 0 项，其中排程中的一次性提醒 0 项$/u);
      assert.equal(f.outbox.get(row.id).state, 'sent');
      assert.equal(f.view().sync.remaining, 7);
      const stripped = { ...row, payload: { owner: 'owner:10001', type: 'command_reply', text: f.last() } };
      assert.throws(() => guardDelegationDelivery(f.service, stripped), { permanent: true });
      assert.throws(() => guardDelegationDelivery(null, stripped), { permanent: true });
    } else {
      assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true }, reason);
      assert.equal(f.replies.some(reply => reply.includes(answer)), false, reason);
    }
  }
});

test('owner dialog: unavailable counts never fall back to a history-bearing model turn on either device', async t => {
  const f = await taskSync(t);
  await f.activate();
  f.service.tasks.list = () => { throw Error('synthetic store error'); };
  const desktop = f.exec({ op: 'dialogSend', revision: f.view().revision, turn: f.turn(), model: true, text: analysis });
  assert.equal(desktop.inference, undefined);
  assert.match(desktop.dialog.messages.at(-1).text, /任务统计已变化或过期/);
  const mobile = await f.askPhone();
  assert.equal(mobile.inference, undefined);
  await f.outbox.chain;
  assert.match(f.last(), /任务统计已变化或过期/);
  assert.equal(f.view().sync.remaining, 8);
  assert.deepEqual(f.exec({ op: 'dialogContext', revision: f.view().revision, draftBytes: 0 }).history, []);
});

// Stub only the workspace's business decision. The gate, dedupe key, queue,
// sending guard and the gateway receipt below use the real owner paths.
test('only an unambiguous statement about the referenced reminder can request completion', () => {
  for (const text of ['刚才那个提醒我已经办完了', '刚才那个提醒标记为完成', '这个提醒已完成',
    '刚刚的那条提醒，我做完了。', '请帮我把这个提醒标记为已完成！']) {
    assert.deepEqual(dialogReminder(text), { op: 'complete' }, text);
    assert.equal(dialogReminderCommand(text), true, text);
    assert.equal(shareableDialogText(text), false, text);
  }
  for (const text of ['已完成', '刚才那个我已经办完了', '完成提醒', '这个提醒完成', '确认完成提醒',
    '我问的是这个提醒已完成', '刚才那个提醒我没有办完', '这个提醒还没完成', '不要把这个提醒标记为完成',
    '这个提醒已完成？', '刚才那个提醒我已经办完了?', '这个提醒完成了吗', '请问这个提醒做完了没',
    '能不能把这个提醒标记为完成', '可以帮我把这个提醒标记为完成', '能否把这个提醒标记为完成',
    '这个提醒已完\u200b成', '这个提醒\n已完成', '刚才那个提醒我已经办完了，但不要取消提醒',
    '把这个提醒标记为完成，然后取消其他提醒', '“这个提醒已完成”', '明天下午三点提醒我检查这个提醒已完成']) {
    assert.notEqual(dialogReminder(text, '明天', true)?.op, 'complete', text);
  }
  assert.equal(shareableDialogText('确认完成提醒'), false);
});

test('paired grants disclose completion and never deliver an obsolete unbound sync receipt', async t => {
  const f = await taskSync(t, {});
  assert.match(f.last(), /刚建且尚未发送的提醒.*标记完成/u);
  await f.consent('授权双端对话 ' + f.pending.code);
  assert.match(f.last(), /^已开启双端对话。.*可标记完成.*当次口令或桌面按钮确认/u);
  const obsolete = f.row();
  delete obsolete.payload.dialogSync;
  obsolete.payload.text = obsolete.payload.text.replace('，也可标记完成', '');
  assert.throws(() => guardDelegationDelivery(f.service, obsolete), { permanent: true });
  assert.throws(() => guardDelegationDelivery(null, obsolete), { permanent: true });
});

function mobileFixture(t) {
  const f = fixture(t);
  f.scope = Object.freeze({ id: 'a'.repeat(32), at: f.time - 3000, until: f.time + 600000 });
  f.code = 'ab12cd34ef56';
  f.decisions = [];
  Object.assign(f.service.workspace, {
    dialogSyncScope: () => f.scope,
    dialogMobile(scope, text, stamp, reply, received, eventId) {
      assert.equal(scope, f.scope);
      if (text === '改成下午四点') {
        assert.equal(eventId, undefined);
        reply('预览\n确认更改 ' + f.code + '\n放弃更改 ' + f.code, () => true, f.code);
      } else {
        f.decisionEvent = eventId;
        const ok = received(f.code);
        f.decisions.push({ text, ok });
        reply(ok ? '已处理' : '无法确认');
      }
    },
  });
  f.preview = async (messageId = 'preview-1') => {
    await f.service.dialogInput({ scope: f.scope, key: 'private:10001', kind: 'private', messageId,
      event: { user_id: '10001', message_type: 'private', time: Math.floor(f.time / 1000),
        message: [{ type: 'text', data: { text: '改成下午四点' } }] } });
    f.time += 2000;
    return f.row();
  };
  f.decision = (text, changes = {}, extra = {}) =>
    f.send(text, { scope: f.scope, ...changes }, { message_type: 'private', ...extra });
  return f;
}

test('mobile reminder decisions require one original private event and the already captured page', async t => {
  const f = mobileFixture(t);
  const command = '确认更改 ' + f.code;
  assert.equal(dialogCommand('编辑器里的放弃更改是什么意思？'), false);
  for (const text of [command, '放弃更改 ' + f.code, '确认更改', '确认更改 ' + f.code.toUpperCase(),
    command + ' ', ' 确认更改 ' + f.code, '放弃\u200b更改 ' + f.code, '确认 更-改：' + f.code,
    '接续对话 ' + command, '取消修改 ' + f.code, '请看“' + command + '”', command + '\n明天 10:00 提醒我出门']) {
    assert.equal(dialogCommand(text), true, text);
    if (text !== command && !text.startsWith('放弃更改 ')) assert.equal(await f.decision(text), true, text);
  }
  for (const changes of [{ scope: null }, { scope: undefined }, { scope: { ...f.scope } }, { kind: 'group' },
    { key: 'private:10002' }, { messageId: '0' }]) await f.decision(command, changes);
  for (const event of [{ user_id: '10002' }, { message_type: 'group' }, { message_type: undefined }, { group_id: 1 },
    { post_type: 'message_sent' }, { time: undefined }, { time: f.time / 1000 + 1 }, { time: f.scope.at / 1000 },
    { message_id: 'mismatch' }, { message: [{ type: 'reply' }, { type: 'text', data: { text: command } }] },
    { message: ['确认更改 ', f.code].map(text => ({ type: 'text', data: { text } })) }]) {
    await f.decision(command, {}, event);
  }
  f.writable = false;
  await f.decision(command);
  assert.deepEqual(f.decisions, []);
  assert.deepEqual(f.replies, []);
  assert.equal(f.service.tasks.list().length, 0);
  assert.equal(f.all(), '[]');
});

test('mobile reminder decisions bind the current preview, receipt and distinct private message, never the stored plaintext', async t => {
  for (const verb of ['确认更改', '放弃更改']) {
    const f = mobileFixture(t);
    const row = await f.preview(), command = verb + ' ' + f.code;
    assert.equal(row.state, 'sent');
    assert.ok(f.last().includes(command));
    assert.ok(!f.all().includes(f.code));
    await f.decision(command, { messageId: 'preview-1' });
    assert.deepEqual(f.decisions, []);
    await f.decision(command, { messageId: 'decision-1' });
    await f.decision(command, { messageId: 'decision-1' });
    assert.deepEqual(f.decisions, [{ text: command, ok: true }]);
    assert.equal(f.decisionEvent, createHash('sha256').update('private:10001/decision-1').digest('hex'));
    assert.equal(f.last(), '已处理');
    assert.ok(!f.all().includes(f.code));
  }
});

test('mobile reminder decisions reject missing, unsent, conflicting, replaced, late or altered receipts', async t => {
  for (const mode of ['missing', 'pending', 'fake sent', 'uncertain', 'conflict', 'wrong id', 'zero', 'gateway replay',
    'wrong scope', 'wrong preview', 'wrong code', 'wrong account', 'wrong marker', 'wrong proof', 'extra', 'sent later',
    'same second', 'updated', 'created']) {
    const f = mobileFixture(t);
    f.ready = mode !== 'pending' && mode !== 'fake sent';
    const row = await f.preview(), original = f.code;
    f.ready = true;
    if (mode === 'wrong scope') f.scope = { ...f.scope };
    if (mode === 'wrong preview') { f.code = 'b'.repeat(12); await f.preview('preview-2'); }
    const find = f.outbox.findByDedupe.bind(f.outbox);
    f.outbox.findByDedupe = key => {
      const item = find(key);
      if (key !== row.dedupeKey) return item;
      if (mode === 'missing') return null;
      if (mode === 'fake sent') Object.assign(item, { state: 'sent', sentAt: item.createdAt, result: { message_id: 25 } });
      if (mode === 'uncertain') item.state = 'uncertain';
      if (mode === 'conflict') item.receiptConflict = true;
      if (mode === 'wrong id') item.id++;
      if (mode === 'zero') item.result.message_id = '0';
      if (mode === 'wrong account') item.payload.owner = 'owner:10002';
      if (mode === 'wrong marker') item.dedupeKey += 'a';
      if (mode === 'wrong proof') item.payload.dialogSync.proof = '0'.repeat(64);
      if (mode === 'extra') item.payload.forwarded = true;
      if (mode === 'sent later') item.updatedAt = item.sentAt = f.time + 1;
      if (mode === 'updated') item.updatedAt++;
      if (mode === 'created') item.createdAt--;
      return item;
    };
    if (mode === 'same second') f.time = row.sentAt;
    const command = '确认更改 ' + (mode === 'wrong code' ? 'f'.repeat(12) : original);
    await f.decision(command, mode === 'gateway replay' ? { messageId: row.result.message_id } : {});
    assert.deepEqual(f.decisions, [{ text: command, ok: false }], mode);
    assert.ok(!f.all().includes(original), mode);
  }
});

test('owner dialog: only original private commands are consumed, malformed variants never run nested commands', async t => {
  const f = fixture(t);
  for (const text of [query, '授权对话 X', '撤销对话', '清空对话', '撤回共享', '接续对话 内容', '桌面接续 · 我的消息',
    '授权 对话', '/清空对话', '查\u200b看接续', '撤回\uFE0F共享', '查看接续\n委托 明天 10:00 测试']) {
    assert.equal(dialogCommand(text), true, text);
  }
  for (const text of [null, '我们讨论一下接续对话', '明天安排', '今日待办', '查看委托']) assert.equal(dialogCommand(text), false);
  for (const changes of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' }]) {
    assert.equal(await f.send(query, changes), false);
  }
  assert.equal(await f.send(query, {}, { user_id: '10002' }), false);
  assert.equal(await f.send(query, {}, { message: [{ type: 'reply' }, { type: 'text', data: { text: query } }] }), false);
  await f.send(query, {}, { group_id: '555' });
  assert.deepEqual(f.replies, []);
  await f.authorize();
  const selected = f.share(f.write());
  f.time += 2000;
  for (const text of ['查看 接续', '查\u200b看接续', '撤回共享。', '清空对话\n委托 明天 10:00 测试',
    '接续对话\n查看 PR acme/demo#1', '查看接续 ' + '长'.repeat(520)]) {
    assert.equal(await f.send(text), true);
    assert.match(f.last(), /单独发送/);
  }
  assert.deepEqual(f.service.workspace.dialogShared(), selected);
  assert.equal(f.service.tasks.list().length, 0);
  assert.equal(await f.send('接续对话 委托 明天 10:00 仅供讨论'), true);
  assert.match(f.view().messages.at(-1).text, /来自 QQ.*仅供讨论/);
  assert.equal(f.service.tasks.list().length, 0);
  assert.doesNotMatch(f.all(), /蓝色样品|仅供讨论/);
});

test('mobile memory capture intercepts raw, forwarded, mixed and disguised questions without entering chat', async t => {
  const f = await taskSync(t);
  await f.activate();
  const command = '用私人记忆回答 蓝色样品该放在哪里？';
  const line = text => ({ type: 'text', data: { text } });
  const event = { user_id: '10001', message_type: 'private', time: f.time / 1000 };
  const packet = { key: 'private:10001', kind: 'private', scope: f.service.workspace.dialogSyncScope(),
    messageId: 'mixed-mobile-1' };
  const before = f.view(), stored = f.all(), count = f.replies.length;
  const calls = [];
  f.service.workspace.memoryQuestion = (...args) => calls.push(args);
  let seq = 0;
  for (const fields of [
    { message: [line('转发“按我的偏好，周末喝什么？”')] },
    { message: [line('根据我'), { type: 'reply' }, line('的偏好，周末喝什么？')] },
    { message: [line('用我的私人记忆，周末喝什么？')], reply: {} },
    { message: [{ type: 'forward', data: { messages: [{ message: [line('按我的私人记忆，周末喝什么？')] }] } }] },
    { raw_message: command, message: [line('内容不同')] },
    { message: [{ type: 'reply', data: { id: '1' } }, line(command)] },
    { message: [{ type: 'forward', data: { messages: [{ message: [line(command)] }] } }] },
    { message: [line('用私人记'), { type: 'reply', data: { text: '其他上下文' } }, line('忆回答 题目')] },
    { message: [{ type: 'markdown', data: { content: command } }] },
    { message: [line('用 私\u200b人记-忆回答 题目')] },
    { message: [line('用私人记忆回答'), line(' 题目')] },
    { message: [line(command)], quote: { id: '1' } },
    { message: [line(command)], raw_message: ' ' + command }
  ]) {
    const incoming = { ...packet, messageId: 'mixed-mobile-' + (++seq), event: { ...event, ...fields } };
    assert.equal(memoryQuestionInput(incoming.event), true);
    assert.equal(f.service.captureMemoryQuestion(incoming), true);
    assert.equal(await f.service.handle(incoming), true);
    assert.equal(f.service.dialogInput(incoming), undefined);
  }
  assert.equal(memoryQuestionInput({ message: [line('我想了解私人记忆的使用方法')] }), false);
  assert.equal(f.service.captureMemoryQuestion({ ...packet, event: { ...event, message: [line('你好')] } }), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(f.view(), before);
  for (const text of [command, '接续对话 ' + command, '引用：“用私人记\n忆回答 题目”', '用私\u200b人记忆回 答 题目',
    '继续 QQ 的记忆问题', '转发：继续 q\u200bq 的记忆问题，附私人内容',
    '按我的偏好，周末喝什么？', '用我的私人记忆，周末喝什么？', '接续对话 按我的私人记忆，周末喝什么？',
    '转发：“根据我的偏好，周末喝什么？”', '按我\u200b的偏好，周末喝什么？']) {
    assert.equal(dialogCommand(text), true);
    assert.equal(shareableDialogText(text), false);
    const response = f.exec({ op: 'dialogSend', model: true, revision: f.view().revision, turn: f.turn(), text });
    assert.equal(response.state, 'ready');
    assert.equal(response.inference, undefined);
    assert.doesNotMatch(JSON.stringify(response), /蓝色样品|题目|周末喝什么/u);
  }
  assert.equal(f.all(), stored);
  assert.equal(f.replies.length, count);
  assert.equal(f.view().sync.remaining, 8);
});

test('mobile memory consumes a single gateway id across owner service restarts, persisting only an opaque marker', async t => {
  const f = fixture(t), calls = [];
  const text = '用私人记忆回答 蓝色样品该放在哪里？', messageId = 'synthetic-mobile-inbound';
  const packet = { key: 'private:10001', kind: 'private', messageId,
    event: { message_id: messageId, user_id: '10001', message_type: 'private', time: f.time / 1000,
      message: [{ type: 'text', data: { text } }] } };
  for (let i = 0; i < 2; i++) {
    f.service.workspace.memoryQuestion = (...args) => calls.push(args);
    assert.equal(f.service.captureMemoryQuestion(packet), true);
    assert.equal(await f.service.handle(packet), true);
    f.restart();
    f.time += 2000;
    packet.event.time = f.time / 1000;
  }
  const hash = createHash('sha256').update(packet.key + '/' + messageId).digest('hex');
  assert.deepEqual(calls, [[text, f.time - 4000, 'commitment-reply:' + hash]]);
  const entries = f.db.all("SELECT key,value FROM meta WHERE key GLOB 'memory-question:*'");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].key, 'memory-question:' + hash);
  assert.match(entries[0].value, /^\d+$/);
  assert.doesNotMatch(JSON.stringify(f.db.all('SELECT * FROM meta')), /蓝色样品|synthetic-mobile-inbound/u);
  assert.deepEqual(f.db.all('SELECT * FROM events'), []);
  assert.equal(f.all(), '[]');
});

test('owner dialog: a memory draft cannot use the dialog grant, echo, create a task or alter a handoff', async t => {
  const f = fixture(t);
  await f.authorize();
  const selected = f.share(f.write());
  const before = f.view(), storage = f.all(), replies = f.replies.length;
  for (const text of ['帮我记住：蓝色书签', '请记住，蓝色书签', '请帮我记住蓝色书签',
    '记住我喜欢蓝色书签', '请记住我平时不喜欢蓝色书签', '记住我偏好蓝色书签', '记住我对花生过敏',
    '“记住我习惯使用蓝色书签”', '前言\n请 记\n住我喜\u200b欢蓝色书签', '接续对话 记住我喜欢蓝色书签',
    '帮 \u200b我\n记\u0600住 ：蓝色书签', '记住,蓝色书签', '转发：“帮我记住：蓝色书签”',
    '第一行\n请 帮我记\n住：蓝色书签', '接续对话 记住:蓝色书签']) {
    assert.equal(dialogCommand(text), true);
    assert.equal(await f.send(text, {}, { message_type: 'private' }), true);
    assert.equal(f.all(), storage);
    assert.equal(f.replies.length, replies);
  }
  assert.equal(await f.send('', {}, { message: ['请帮', '我记', '住：蓝色书签'].map(text => ({ type: 'text', data: { text } })) }), true);
  const command = '帮我记住：蓝色书签';
  // Treat even a malformed or unauthorized attempt as consumed, without a reply.
  assert.equal(await f.send(command, {}, { message: [{ type: 'reply' }, { type: 'text', data: { text: command } }] }), true);
  assert.equal(await f.send(command, {}, { user_id: '10002' }), true);
  assert.equal(await f.send(command, { kind: 'group' }), true);
  assert.equal(await f.send('帮我记住：明天 10:00 提醒我整理蓝色书签'), true);
  assert.equal(await f.send('帮我记住：授权记忆 123456abcdef'), true);
  assert.equal(f.all(), storage);
  assert.equal(f.replies.length, replies);
  assert.deepEqual(f.service.tasks.list(), []);
  assert.deepEqual(f.service.workspace.dialogShared(), selected);
  assert.deepEqual(f.view(), before);
  assert.doesNotMatch(f.all(), /蓝色书签|123456abcdef/);
  assert.equal(dialogCommand('如何记住单词'), false);
  assert.equal(await f.send('如何记住单词'), false);
  for (const ordinary of ['我喜欢蓝色书签', '如何记住我喜欢的单词', '还记住我喜欢什么吗？']) {
    assert.equal(dialogCommand(ordinary), false);
    assert.equal(await f.send(ordinary), false);
  }
  // The explicit style choice must still reach its own one-shot QQ confirmation.
  assert.equal(await f.send('记住我以后更喜欢简短一点的回答', {}, { message_type: 'private' }), true);
  assert.match(f.last(), /^核对回答偏好\n.*简短回答/su);
  assert.doesNotMatch(f.all(), /记住我以后更喜欢/);
});

test('owner dialog: only the selected message reaches an explicit pull, never a push, duplicate or history export', async t => {
  for (const assistant of [true, false]) {
    const f = fixture(t);
    await f.send();
    assert.match(f.last(), /没有可查看/);
    await f.authorize();
    const id = f.write(original, assistant);
    await f.send();
    assert.match(f.last(), /没有可查看/);
    const selected = f.share(id);
    assert.equal(selected.role, assistant ? 'assistant' : 'user');
    await f.send();
    assert.match(f.last(), /等 1 秒/);
    f.time += 2000;
    f.write(next);
    const before = f.replies.length;
    await f.send(query, { messageId: 'pull' });
    assert.match(f.last(), /^桌面接续 · /);
    assert.ok(f.last().includes(assistant ? '小鲸鱼的消息' : '你的消息'));
    assert.match(f.last(), /蓝色样品\n┃ 再录入测量值.*\n.*接续对话 内容/);
    assert.doesNotMatch(f.last(), /另一条讨论记录|如何核对/);
    await f.send(query, { messageId: 'pull' });
    assert.equal(f.replies.length, before + 1);
    assert.deepEqual(Object.keys(f.row().payload).sort(), ['dialogRef', 'owner', 'text', 'type']);
    assert.doesNotMatch(f.all(), /蓝色样品|另一条讨论记录|测量值/);
    assert.ok(!f.all().includes(id) && !f.all().includes(selected.id));
  }
});

test('owner dialog: an original event must be recent and newer than the chosen line, including the QQ second boundary', async t => {
  const f = fixture(t);
  await f.authorize();
  f.time += 800;
  const choice = f.share(f.write());
  const before = Math.floor(choice.at / 1000);
  f.time += 3000;
  for (const time of [0, null, before - 1, before, before + 5, before - 120]) {
    await f.send(query, {}, { time });
    assert.doesNotMatch(f.last(), /蓝色样品/);
    assert.equal(f.row().payload.dialogRef, undefined);
  }
  await f.send(query, { messageId: '0' });
  assert.match(f.last(), /消息时间或编号/);
  await f.send();
  assert.match(f.last(), /蓝色样品/);
  await f.send('撤回共享');
  assert.equal(f.service.workspace.dialogShared(), null);
  await f.send();
  assert.match(f.last(), /没有可查看/);
});

test('owner dialog: queued pulls expire on revoke, clear, re-share, selection changes, role changes and restart', async t => {
  for (const mode of ['unchanged', 'withdraw', 'clear', 'close', 'shareAgain', 'sameText', 'newLine', 'evicted',
    'owner', 'owner-back', 'blocked', 'disabled', 'readonly', 'role', 'text', 'until', 'expiry', 'grantExpiry', 'restart']) {
    const f = fixture(t);
    await f.authorize();
    const id = f.write();
    const choice = f.share(id);
    if (mode === 'grantExpiry') f.time = choice.until - 3000;
    const row = await f.queue();
    assert.ok(!f.all().includes(choice.id));
    f.time += 1000;
    if (mode === 'withdraw' || mode === 'shareAgain') await f.send('撤回共享');
    if (mode === 'shareAgain') assert.notEqual(f.share(id).id, choice.id);
    if (mode === 'sameText') f.share(f.write());
    if (mode === 'newLine') f.share(f.write(next));
    if (mode === 'evicted') for (let i = 0; i < 7; i++) f.write('别的内容');
    if (mode === 'clear') { await f.send('清空对话'); assert.deepEqual(f.view().messages, []); }
    if (mode === 'close') await f.send('撤销对话');
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'owner-back') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
      assert.equal(f.service.workspace.dialogShared(), null);
    }
    if (mode === 'blocked') f.available = false;
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'readonly') f.writable = false;
    if (mode === 'role') f.service.workspace.dialogShared = () => ({ ...choice, role: 'assistant' });
    if (mode === 'text') f.service.workspace.dialogShared = () => ({ ...choice, text: next });
    if (mode === 'until') f.service.workspace.dialogShared = () => ({ ...choice, until: choice.until - 1 });
    if (mode === 'expiry') f.time = row.payload.dialogRef.until;
    if (mode === 'grantExpiry') f.time = choice.until;
    if (mode === 'restart') { f.restart(); f.service.workspace.dialogShared = () => choice; }
    f.ready = true;
    await f.outbox.drain(8);
    const delivered = f.replies.filter(body => body.includes('蓝色样品'));
    assert.equal(delivered.length, mode === 'unchanged' ? 1 : 0, mode);
    assert.equal(f.outbox.get(row.id).state, mode === 'unchanged' ? 'sent' : 'dead', mode);
    assert.doesNotMatch(f.all(), /样品|测量值|另一条讨论记录/);
  }
});

test('owner dialog: damaged, extended or transplanted queue envelopes cannot yield private text', async t => {
  const f = fixture(t);
  await f.authorize();
  f.share(f.write());
  const original = await f.queue();
  for (const mutate of [
    p => { delete p.dialogRef; }, p => { p.dialogRef = null; }, p => { p.dialogRef.proof = '0'.repeat(64); },
    p => { p.dialogRef.stamp--; }, p => { p.dialogRef.until--; }, p => { p.dialogRef.until++; },
    p => { p.dialogRef.more = 1; }, p => { p.owner = 'owner:10002'; }, p => { p.text = 'other'; },
    p => { p.atUserId = '10002'; }, p => { p.replyToMessageId = '42'; }, p => { p.dialogGrant = null; },
    p => { delete p.dialogRef; p.text = '桌面接续 · 伪造内容'; },
    (_, item) => { item.kind = 'notice'; }, (_, item) => { item.key = 'group:55'; },
    (_, item) => { item.dedupeKey = 'commitment-reply:' + '0'.repeat(64); },
    (_, item) => { item.createdAt++; },
  ]) {
    const item = structuredClone(original);
    mutate(item.payload, item);
    assert.throws(() => guardDelegationDelivery(f.service, item), { permanent: true });
  }
  assert.throws(() => guardDelegationDelivery(null, original), { permanent: true });
  f.time--;
  assert.throws(() => guardDelegationDelivery(f.service, original), { permanent: true });
});

test('owner dialog: untrusted choices, missing service and unsafe text never produce a share envelope', async t => {
  const f = fixture(t);
  await f.authorize();
  const choice = f.share(f.write());
  f.time += 2000;
  for (const changes of [{ id: '' }, { role: 'system' }, { text: '[CQ:at,qq=all]' }, { text: '确认委托 123456' },
    { text: '甲'.repeat(481) }, { text: 'password:private' }, { text: '改写\u202e内容' }, { at: 0 },
    { until: f.time }, { until: f.time + 900000 }]) {
    f.service.workspace.dialogShared = () => ({ ...choice, ...changes });
    await f.send();
    assert.match(f.last(), /没有可查看/);
    assert.equal(f.row().payload.dialogRef, undefined);
  }
  f.service.workspace.dialogShared = () => { throw new Error('不应透出故障详情'); };
  await f.send();
  assert.match(f.last(), /没有可查看/);
  assert.doesNotMatch(f.all(), /故障详情|蓝色样品|password:/);
});

test('weekly follow-up entry only matches standalone requests and keeps existing task commands', async t => {
  const f = fixture(t);
  for (const line of ['帮我持续跟进这个项目。', '开始项目跟进', '请帮我每周跟进项目', '粘贴：撤销项目跟进']) {
    assert.equal(dialogCommand(line), true);
  }
  assert.equal(dialogCommand('委托 明天 10:00 开始项目跟进'), false);
  assert.equal(dialogCommand('提交步骤 c_1234567890abcdef 第1步 已开始项目跟进'), false);
  assert.equal(dialogCommand('如何开始项目跟进？'), false);
  await f.send('帮我持续跟进这个项目。');
  assert.equal(f.service.tasks.list().length, 0);
  await f.send('委托 明天 10:00 开始项目跟进');
  assert.deepEqual(f.service.tasks.list().map(item => item.goal), ['开始项目跟进']);
});

test('paper recall only matches a direct question and cannot write or share a reading list', async t => {
  const f = fixture(t);
  for (const line of ['帮我找一下上次看的那篇论文。', '请帮我打开最近收藏的那篇论文', '找回上次读过的一篇论文？']) {
    assert.equal(dialogCommand(line), true);
  }
  assert.equal(dialogCommand('委托 明天 10:00 查一下上次看的那篇论文'), false);
  assert.equal(dialogCommand('上次看的那篇论文提出什么假设？'), false);
  assert.equal(await f.send('帮我找一下上次看的那篇论文。'), true);
  assert.match(f.last(), /阅读记录.*单独授权/);
  assert.doesNotMatch(f.last(), /p_[a-f0-9]{16}|https?:/);
  assert.equal(f.service.tasks.list().length, 0);
});
