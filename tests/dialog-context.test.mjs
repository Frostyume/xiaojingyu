import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { answerFile, createIdentity, requestFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createWorkspaceDialog, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';

const hex = /^[a-f0-9]{32}$/;
function fixture(connect = true) {
  let turn = 0;
  const f = { time: new Date(2026, 4, 4, 10, 30, 0, 346).getTime(), owner: 'owner:12345', enabled: true, writes: 0 };
  const chat = f.chat = createWorkspaceDialog({
    owner: () => f.owner, target: () => 'private:' + f.owner.slice(6), allowed: () => f.enabled,
    now: () => f.time, persona: () => '小鲸鱼', mine: () => true,
    tasks: { list: () => [], _scheduleNotice: effective => ({ effective }) },
    parseTime: () => f.time + 60000, formatTime: () => '2026-05-04 10:31',
    db: { transaction: () => { f.writes++; throw new Error('unexpected write'); } },
  });
  f.next = () => (++turn).toString(16).padStart(32, '0');
  f.rpc = (body, peer = 'peer-a') => chat.execute(peer, body, f.time + 8000, () => true);
  f.read = () => f.rpc({ op: 'dialogRead' }).dialog;
  f.send = (text, model = false, turn = f.next()) => f.rpc({ op: 'dialogSend', turn, text, model });
  f.edit = (op, id, revision = f.read().revision, turn = f.next()) =>
    f.rpc({ op, revision, turn, ...(id && { id }) }).dialog;
  f.start = () => {
    const p = f.rpc({ op: 'dialogConnect' });
    const result = chat.consent('授权对话 ' + p.code, f.time);
    result.committed();
    assert.equal(chat.active(result.id), true);
    f.id = result.id;
  };
  if (connect) f.start();
  return f;
}

test('offline ordinary input has an opt-in share, local replies and controls are never selectable', () => {
  const f = fixture();
  const text = '把这份计划带到手机上';
  const { dialog, until } = f.send(text);
  const [user, reply] = dialog.messages;
  assert.match(dialog.revision, hex);
  assert.match(user.shareId, hex);
  assert.equal(reply.shareId, undefined);
  assert.equal(f.chat.shared(), null);
  assert.equal(f.read().revision, dialog.revision);
  user.text = 'modified client copy';
  const selected = f.edit('dialogShare', user.shareId);
  assert.equal(selected.shared, user.shareId);
  const choice = f.chat.shared();
  assert.match(choice.id, hex);
  assert.notEqual(choice.id, user.shareId);
  assert.deepEqual(choice, { text, id: choice.id, role: 'user', at: f.time, until });
  choice.text = 'modified delivered copy';
  assert.equal(f.chat.shared().text, text);
  for (const command of ['我的委托', '明天 10:00 提醒我整理材料', '确认提醒']) {
    const messages = f.send(command).dialog.messages.slice(-2);
    assert.equal(messages.length, 2);
    for (const row of messages) assert.equal(row.shareId, undefined);
  }
  assert.equal(f.chat.shared().text, text);
});

test('paired memory entry: commands cannot enter model history, handoff, reminder cards or sharing', () => {
  const f = fixture();
  for (const text of ['帮我记住：蓝色书签', '请记住，蓝色书签', '请帮我记住蓝色书签',
    '记住我喜欢蓝色书签', '请记住我平时不喜欢蓝色书签', '记住我偏好蓝色书签', '记住我对花生过敏',
    '“记住我习惯使用蓝色书签”', '前言\n请 记\n住我喜\u200b欢蓝色书签', '接续对话 记住我喜欢蓝色书签',
    '帮 \u200b我\n记\u0600住 ：蓝色书签', '记住,蓝色书签', '转发：“帮我记住：蓝色书签”',
    '第一行\n请 帮我记\n住：蓝色书签', '接续对话 记住:蓝色书签']) {
    const result = f.send(text, true);
    assert.equal(result.inference, undefined);
    const reply = result.dialog.messages.at(-1);
    assert.match(reply.text, /尚未保存.*私人记忆/);
    assert.equal(reply.shareId, undefined);
    assert.deepEqual(reply.cards, []);
    assert.equal(shareableDialogText(text), false);
    assert.equal(f.chat.consent('接续对话 ' + text, f.time).committed, undefined);
    assert.doesNotMatch(JSON.stringify(result), /蓝色书签/);
  }
  const style = f.send('记住我以后更喜欢简短一点的回答', true);
  assert.equal(style.inference, undefined);
  assert.match(style.dialog.messages.at(-1).text, /回答偏好尚未更改/);
  assert.doesNotMatch(JSON.stringify(style), /简短一点|尚未保存.*简短/);
  for (const ordinary of ['我喜欢蓝色书签', '如何记住我喜欢的单词', '还记住我喜欢什么吗？']) {
    assert.equal(fixture().send(ordinary, true).inference.text, ordinary);
  }
  const local = f.send('帮我记住：明天 10:00 提醒我整理蓝色书签');
  assert.deepEqual(local.dialog.messages.at(-1).cards, []);
  assert.equal(f.writes, 0);
  const context = f.rpc({ op: 'dialogContext', revision: f.read().revision, draftBytes: 0 });
  assert.deepEqual(context.history, []);
  const ordinary = f.send('如何记住单词', true);
  assert.equal(ordinary.inference.text, '如何记住单词');
  assert.deepEqual(ordinary.inference.history, []);
});

test('model reply can replace a share. Replays, wrong peer, invalid IDs and stale views cannot change it', () => {
  const f = fixture();
  const request = f.send('把这句话说得更短', true);
  const first = request.dialog.messages[0].shareId;
  assert.match(first, hex);
  const selected = f.edit('dialogShare', first);
  const ready = f.rpc({ op: 'dialogFinish', turn: request.inference.turn, text: '第一行\n第二行' }).dialog;
  const second = ready.messages[1].shareId;
  assert.match(second, hex);
  assert.notEqual(ready.revision, selected.revision);
  assert.equal(f.edit('dialogShare', second, selected.revision).shared, first);
  assert.equal(f.edit('dialogShare', f.next()).shared, first);
  const turn = f.next();
  const switched = f.edit('dialogShare', second, ready.revision, turn);
  assert.equal(switched.shared, second);
  const old = f.chat.shared();
  assert.equal(old.role, 'assistant');
  assert.equal(old.text, '第一行\n第二行');
  const clear = { op: 'dialogClear', turn: f.next(), revision: switched.revision };
  assert.equal(f.rpc(clear, 'peer-b').state, 'denied');
  assert.equal(f.rpc({ ...clear, id: first }).state, 'denied');
  assert.equal(f.rpc({ ...clear, revision: 'bad' }).state, 'denied');
  assert.equal(f.edit('dialogClear', null, ready.revision).shared, second);
  assert.equal(f.edit('dialogUnshare', null, switched.revision, turn).shared, second);
  assert.deepEqual(f.chat.shared(), old);
  assert.equal(f.edit('dialogUnshare').shared, undefined);
  assert.equal(f.chat.shared(), null);
  f.edit('dialogShare', second);
  assert.notEqual(f.chat.shared().id, old.id);
  assert.equal(f.chat.shared().text, old.text);
});

test('desktop clear cancels inference and history, retaining the grant and consumed turn IDs', () => {
  const f = fixture();
  const turn = f.next();
  const first = f.send('尚未收到答复', true, turn);
  f.edit('dialogShare', first.dialog.messages[0].shareId);
  const cleaned = f.edit('dialogClear');
  assert.equal(cleaned.model, 'idle');
  assert.deepEqual(cleaned.messages, []);
  assert.equal(f.chat.shared(), null);
  assert.equal(f.chat.active(f.id), true);
  assert.deepEqual(f.send('尚未收到答复', true, turn).dialog, cleaned);
  const next = f.send('新的话题', true);
  assert.deepEqual(next.inference.history, []);
  assert.deepEqual(f.rpc({ op: 'dialogFinish', turn, text: '迟到的答复' }).dialog, next.dialog);
  assert.equal(f.read().model, 'busy');
  f.time += 60000;
  assert.equal(f.read().model, 'uncertain');
  assert.equal(f.edit('dialogClear').model, 'idle');
});

test('clear invalidates the reminder preview. A stale confirmation cannot write', () => {
  const f = fixture();
  const pending = f.send('明天 10:00 提醒我整理材料').dialog;
  const ticket = pending.messages[1].cards[0].ticket;
  assert.match(ticket, hex);
  f.edit('dialogClear');
  const result = f.rpc({ op: 'dialogDecide', turn: f.next(), ticket, accept: true });
  assert.match(result.dialog.messages.at(-1).text, /失效/);
  assert.equal(f.writes, 0);
  assert.ok(result.dialog.messages.every(line => !line.shareId));
});

test('QQ handoff is never selectable. Clear prevents a late handoff, a delayed command and a late model reply', () => {
  const f = fixture();
  f.chat.consent('接续对话 手机发来的段落', f.time).committed();
  const first = f.read().messages[0];
  assert.equal(first.shareId, undefined);
  assert.match(first.text, /手机发来的段落/);
  const msg = f.send('另一个话题').dialog.messages[1];
  f.edit('dialogShare', msg.shareId);
  const previous = f.time;
  const late = f.chat.consent('接续对话 不得复活', previous);
  f.time += 1000;
  for (const stamp of [null, previous, previous - 119000, f.time + 1]) {
    assert.equal(f.chat.consent('撤回共享', stamp).id, undefined);
    assert.equal(f.chat.consent('清空对话', stamp).id, undefined);
    assert.equal(f.chat.shared().text, msg.text);
  }
  assert.equal(f.chat.consent('撤回共享', f.time).id, f.id);
  assert.equal(f.chat.shared(), null);
  f.edit('dialogShare', msg.shareId);
  assert.equal(f.chat.consent('撤回共享', f.time).id, undefined);
  const request = f.send('待清除', true);
  f.time += 1000;
  assert.equal(f.chat.consent('清空对话', f.time).id, f.id);
  late.committed();
  assert.equal(f.chat.consent('接续对话 不得复活', previous).committed, undefined);
  f.rpc({ op: 'dialogFinish', turn: request.inference.turn, text: '迟到的答复' });
  assert.equal(f.chat.shared(), null);
  assert.deepEqual(f.read().messages, []);
  assert.deepEqual(f.send('重新开始', true).inference.history, []);
});

test('a command from a prior second cannot revoke a new grant. Same-second emergency revoke works', () => {
  const f = fixture(false);
  const pending = f.rpc({ op: 'dialogConnect' });
  const second = Math.floor(f.time / 1000) * 1000;
  f.chat.consent('撤销对话', second - 1000);
  assert.equal(f.rpc({ op: 'dialogRead' }).code, pending.code);
  f.start();
  for (const stamp of [null, second - 1000, second - 1, f.time + 1]) {
    f.chat.consent('撤销对话', stamp);
    assert.equal(f.chat.active(f.id), true);
  }
  f.chat.consent('撤销对话', second);
  assert.equal(f.chat.active(f.id), false);
  f.time += 1000;
  f.start();
  f.chat.consent('撤销对话', second);
  assert.equal(f.chat.active(f.id), true);
});

test('permission loss, owner changes, expiration and clock rollback permanently drop active or pending access', () => {
  const pending = fixture(false);
  const challenge = pending.rpc({ op: 'dialogConnect' });
  pending.chat.observeOwner('owner:23456');
  assert.equal(pending.chat.consent('授权对话 ' + challenge.code, pending.time).committed, undefined);
  for (const cause of [
    f => { f.enabled = false; },
    f => { f.owner = 'owner:23456'; },
    f => { f.chat.observeOwner('owner:23456'); f.chat.observeOwner(f.owner); },
    f => { f.time += 900000; },
    f => { f.time--; },
    f => { f.rpc({ op: 'dialogClose' }); },
  ]) {
    const f = fixture();
    const at = f.time;
    f.edit('dialogShare', f.send('不能复活').dialog.messages[0].shareId);
    assert.ok(f.chat.shared());
    cause(f);
    assert.equal(f.chat.shared(), null);
    Object.assign(f, { time: at, enabled: true, owner: 'owner:12345' });
    assert.equal(f.chat.active(f.id), false);
    assert.equal(f.chat.shared(), null);
  }
});

test('a selection expires when the source line leaves the bounded conversation', () => {
  const f = fixture();
  f.edit('dialogShare', f.send('最早的一条').dialog.messages[0].shareId);
  for (let i = 0; i < 5; i++) f.send('后续讨论');
  assert.equal(f.chat.shared().text, '最早的一条');
  const view = f.send('最后一条').dialog;
  assert.equal(view.messages.length, 12);
  assert.equal(view.shared, undefined);
  assert.equal(f.chat.shared(), null);
});

test('sharing accepts intact plain text only. Credentials cannot reach model input or QQ handoff', () => {
  assert.equal(shareableDialogText('好'.repeat(480)), true);
  assert.equal(shareableDialogText('第一行\n第二行'), true);
  for (const s of [' ', '😀'.repeat(241), '含\t制表符', '\u202e方向', '\u200d连接', 'ＣＱ：测试',
    '[CQ:at,qq=12345]', '查看接续', '桌面接续 · 小鲸鱼的消息', '授权对话', '审批', '来自 QQ · 转入',
    '123456', 'C:\\Users\\someone\\foo', '接续对话 示例']) assert.equal(shareableDialogText(s), false);
  const f = fixture();
  for (const s of ['api_key = demo', 'ａｐｉ＿ＫＥＹ＝ｄｅｍｏ', 'a p i _ k e y = demo',
    'access_token=demo', 'Cookie: demo', 'Authorization: Bearer demo', 'password = demo',
    'sk-synthetic', 'github_pat_synthetic', '密钥：示例', '确认委托 123456']) {
    assert.equal(shareableDialogText(s), false);
    assert.equal(f.chat.consent('接续对话 ' + s, f.time).committed, undefined);
    const reply = f.send(s, true);
    assert.equal(reply.inference, undefined);
    assert.ok(reply.dialog.messages.every(line => !line.shareId && !line.text.includes(s)));
  }
  assert.equal(shareableDialogText('请解释 task-context'), true);
  const ordinary = f.send('API key rotation 是什么？请解释 token classification 和 task-context。', true);
  assert.deepEqual(ordinary.inference.history, []);
});

// Exercise the two independent grants through encrypted workspace messages.
// The gateway is synthetic, and no worker consumes a scheduled job.
async function pairedCards(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-paired-cards-'));
  const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
  t.after(() => {
    db.close();
    for (const file of [request, answer, path.join(dir, 'workspace-dialog-live.json')]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const f = { time: new Date(2026, 11, 16, 8).getTime(), dialog: createIdentity(), manager: createIdentity(),
    cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } } };
  let serial = 0;
  const now = () => f.time;
  const token = () => (++serial).toString(16).padStart(32, '0');
  const jobs = new JobQueue({ db, now });
  const outbox = new Outbox({ db, now, isReady: () => true, async deliver(payload, item) {
    f.reply = guardDelegationDelivery(f.service, item) ?? payload.text;
    return { message_id: ++serial };
  } });
  f.service = bindOwnerCommitments({ db, jobs, outbox, now, cfg: f.cfg, available: () => true,
    quietHours: { enabled: false }, quietDelay: () => 0, requireAuthorization: true });
  const { workspace, tasks } = f.service;
  f.tasks = tasks;
  f.qq = text => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++serial),
    event: { message_type: 'private', user_id: '10001', time: Math.floor(f.time / 1000),
      message: [{ type: 'text', data: { text } }] } });
  f.rpc = (body, peer = f.dialog) => {
    const nonce = token();
    const envelope = peer.seal(workspace.publicKey(), { at: now(), nonce, body });
    fs.writeFileSync(request, JSON.stringify(envelope), { flag: 'wx' });
    fs.rmSync(answer, { force: true });
    workspace.poll(dir, () => true);
    const response = peer.open(JSON.parse(fs.readFileSync(answer, 'utf8')));
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  for (const [peer, op, command] of [[f.dialog, 'dialogConnect', '授权对话'], [f.manager, 'connect', '授权任务台']]) {
    const request = f.rpc({ op }, peer);
    assert.equal(request.state, 'pending');
    await f.qq(command + ' ' + request.code);
    assert.match(f.reply, /已授权/);
  }
  f.read = () => f.rpc({ op: 'dialogRead' }).dialog;
  f.send = text => {
    const view = f.rpc({ op: 'dialogSend', turn: token(), model: true, revision: f.read().revision, text });
    assert.equal(view.inference, undefined);
    return view.dialog.messages.at(-1);
  };
  const preview = f.send('明天下午三点提醒我交报告').cards[0];
  assert.equal(preview.kind, 'reminder');
  const view = f.rpc({ op: 'dialogDecide', turn: token(), ticket: preview.ticket, accept: true });
  f.id = view.dialog.messages.at(-1).cards[0].id;
  assert.match(f.id, /^c_[a-f0-9]{16}$/);
  f.change = (op, time) => {
    f.time += 1000;
    const { items, page } = f.rpc({ op: 'locate', id: f.id }, f.manager);
    const row = items.find(item => item.id === f.id);
    assert.ok(row.actions.includes(op));
    const body = { op, id: row.id, page, revision: row.revision, ...(time && { time }) };
    assert.deepEqual(f.rpc(body), { state: 'denied' });
    assert.equal(f.rpc(body, f.manager).result, 'saved');
  };
  return f;
}

test('paired task cards follow the exact stored id across management actions, even with a same-title sibling', async t => {
  const f = await pairedCards(t);
  f.time += 2000;
  await f.qq('委托 明天 16:30 交报告');
  const sibling = f.tasks.list().find(item => item.id !== f.id);
  assert.equal(sibling.goal, '交报告');
  assert.equal(f.send('我的委托').cards.length, 2);
  const initial = f.read();
  const check = (status, detail) => {
    const current = f.read();
    assert.equal(current.revision, initial.revision);
    assert.deepEqual(current.messages.map(row => row.text), initial.messages.map(row => row.text));
    const cards = current.messages.flatMap(row => row.cards.filter(card => card.kind === 'task'));
    const same = cards.filter(card => card.id === f.id);
    assert.equal(same.length, 2);
    assert.equal(f.tasks.get(f.id).status, status);
    for (const card of same) {
      assert.deepEqual(Object.keys(card).sort(), ['detail', 'id', 'kind', 'title']);
      assert.equal(card.title, '交报告');
      assert.match(card.detail, detail);
      if (status !== 'active') assert.doesNotMatch(card.detail, /计划提醒|提醒时间/);
      if (f.tasks.get(f.id).schedule_version > 1) assert.doesNotMatch(card.detail, /15:00/);
    }
    assert.match(cards.find(c => c.id === sibling.id).detail, /^当前状态 · 进行中.*16:30/);
    assert.ok(current.messages.every(row => !row.shareId));
  };
  check('active', /^当前状态 · 进行中.*15:00/);
  f.change('reschedule', '2026-12-17 17:20');
  check('active', /^当前状态 · 进行中.*17:20/);
  f.change('pause');
  check('paused', /^当前状态 · 已暂停/);
  f.change('resume');
  check('active', /^当前状态 · 进行中.*17:20/);
  f.change('cancel');
  check('cancelled', /^当前状态 · 已取消/);
  assert.equal(f.tasks.get(f.id).next_check_at, null);
  assert.equal(f.tasks.get(sibling.id).status, 'active');
  assert.deepEqual(f.rpc({ op: 'dialogContext', revision: initial.revision, draftBytes: 0 }).history, []);
});

test('paired questions use the same live reminder after QQ edits and never reuse its old time in inference', async t => {
  const f = await pairedCards(t);
  const qq = async (verb, status) => {
    f.time += 2000;
    await f.qq(verb + '委托 ' + f.id + (verb === '改期' ? ' 明天 16:45' : ''));
    assert.equal(f.tasks.get(f.id).status, status);
  };
  function check(text, expected) {
    const before = f.tasks.get(f.id);
    const line = f.send(text);
    assert.match(line.text, expected, text);
    assert.doesNotMatch(line.text, /15:00|交报告|c_[a-f0-9]{16}/u);
    assert.deepEqual(line.cards, []);
    assert.deepEqual(f.tasks.get(f.id), before);
  }
  assert.match(f.send('刚才那个提醒还会提醒我吗？').text, /15:00/u);
  await qq('改期', 'active');
  for (const text of ['那现在几点提醒我？', '那现在提醒时间是几点？', '刚才那条提醒改期成功了吗？',
    '刚才的提醒改到四点了吗？', '那条任务现在的状态是什么？', '刚才在 QQ 上改的那条提醒，现在几点提醒我？']) {
    check(text, /进行中.*16:45/u);
  }
  await qq('暂停', 'paused');
  check('现在还会再提醒我吗？', /已暂停/u);
  await qq('恢复', 'active');
  check('刚才那条提醒恢复成功了吗？', /进行中.*16:45/u);
  await qq('取消', 'cancelled');
  check('刚刚那个提醒取消成功了吗？', /已取消.*已停止/u);
  check('这个提醒的状态是什么？', /已取消/u);
  check('现在还有多少未结束的委托？', /未结束的委托 0 条/u);

  const ask = text => ({ op: 'dialogSend', revision: f.read().revision, model: true,
    turn: (++f.time).toString(16).padStart(32, '0'), text });
  const stats = ask('根据我的任务概况，给我一些安排建议。');
  const { inference } = f.rpc({ ...stats, taskAccess: true });
  assert.deepEqual(inference.taskStats, { openTasks: 0, scheduledReminders: 0, sampledAt: f.time });
  assert.deepEqual(inference.history, []);
  assert.doesNotMatch(JSON.stringify(inference), /交报告|15:00|16:45|已取消|c_[a-f0-9]{16}/u);
  f.rpc({ op: 'dialogFinish', turn: stats.turn, text: '目前没有未结束的委托。' });
  const ordinary = f.rpc(ask('那现在几点了？')).inference;
  assert.deepEqual(ordinary.history, []);
  assert.equal(ordinary.taskStats, undefined);
  assert.doesNotMatch(JSON.stringify(ordinary), /委托|交报告|15:00|16:45|已取消|c_[a-f0-9]{16}/u);
});

test('paired task cards refresh after completion without extending the follow-up window or sharing a task', async t => {
  const f = await pairedCards(t);
  f.change('complete');
  const task = f.tasks.get(f.id);
  assert.equal(task.status, 'done');
  assert.equal(task.evidence.at(-1).confirmed_by, 'owner:10001');
  f.time += 118000;
  for (const delay of [0, 2000]) {
    f.time += delay;
    const card = f.read().messages.at(-1).cards[0];
    assert.equal(card.id, f.id);
    assert.match(card.detail, /^当前状态 · 已完成/);
    assert.doesNotMatch(card.detail, /15:00|计划提醒|提醒时间/);
  }
  assert.match(f.send('刚才那条提醒还在吗？').text, /无法确定/);
  assert.deepEqual(f.rpc({ op: 'dialogRead' }, f.manager), { state: 'denied' });
  f.cfg.ownerQQ = '20002';
  f.service.summary();
  f.cfg.ownerQQ = '10001';
  assert.deepEqual(f.rpc({ op: 'dialogRead' }), { state: 'denied' });
});

test('paired task cards drop the owner-scoped reference on missing, replaced or no longer authorized rows', async t => {
  for (const change of [
    () => null,
    row => ({ ...row, owner: 'owner:20002' }),
    row => ({ ...row, target_session: 'private:20002' }),
    row => ({ ...row, authorization: { ...row.authorization, revoked: true } }),
    row => ({ ...row, source_event_id: '0'.repeat(64), goal: '其他人的标题' })
  ]) {
    const f = await pairedCards(t);
    const revision = f.read().revision;
    const get = f.tasks.get.bind(f.tasks);
    let reads = 0;
    f.tasks.get = id => { reads++; return change(get(id)); };
    const watch = f.rpc({ op: 'dialogWatch', revision });
    assert.equal(watch.changed, false);
    assert.equal(reads, 0);
    const scoped = { op: 'dialogWatch', revision, tasks: 'displayed-v1' };
    assert.deepEqual(f.rpc(scoped), { ...watch, changed: true });
    assert.equal(reads, 1);
    const message = f.read().messages.at(-1);
    const before = reads;
    assert.deepEqual(f.rpc(scoped), watch);
    assert.equal(reads, before);
    assert.equal(message.shareId, undefined);
    assert.deepEqual(message.cards, [{ kind: 'task', title: '委托不可用', detail: '当前状态 · 无法核对，请重新查询委托' }]);
  }
});
