import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceDialog, dialogResumeReply } from '../runtime/kernel/workspace-dialog.js';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const normal = { op: 'dialogConnect' };
const resume = { op: 'dialogConnect', resume: true };
const denied = { state: 'denied' };
const busy = { state: 'busy' };
const read = { op: 'dialogRead' };
const close = { op: 'dialogClose' };
const command = p => '授权对话接回 ' + p.code;

function fixture(start = true) {
  let seq = 0;
  const f = { at: new Date(2026, 4, 4, 10, 30, 0, 346).getTime(),
    owner: 'owner:12345', target: 'private:12345', allowed: true, writes: 0 };
  const chat = f.chat = createWorkspaceDialog({
    owner: () => f.owner, target: () => f.target, now: () => f.at, allowed: () => f.allowed,
    mine: () => true, tasks: { list: () => [], _scheduleNotice: effective => ({ effective }) },
    parseTime: () => f.at + 60000, formatTime: () => '2026-05-04 10:31',
    db: { transaction: () => { f.writes++; throw Error('unexpected write'); } },
  });
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.rpc = (peer, body) => chat.execute(peer, body, f.at + 8000, () => true);
  f.send = (text, model = false, peer = 'a', turn = f.turn()) => f.rpc(peer, { op: 'dialogSend', turn, text, model });
  f.finish = (sent, text) => f.rpc('a', { op: 'dialogFinish', turn: sent.inference.turn, text });
  f.edit = (op, id) => f.rpc('a', { op, turn: f.turn(), revision: f.rpc('a', read).dialog.revision, ...(id && { id }) });
  f.approve = (peer = 'b') => {
    const p = f.rpc(peer, resume);
    assert.equal(p.state, 'pending');
    const approval = chat.consent(command(p), f.at);
    assert.equal(approval.text, dialogResumeReply);
    assert.match(approval.id, /^[a-f0-9]{32}$/);
    return approval;
  };
  if (start) {
    const p = f.rpc('a', normal);
    const approval = chat.consent('授权对话 ' + p.code, f.at);
    approval.committed();
    f.id = approval.id;
    f.until = f.rpc('a', read).until;
  }
  return f;
}

test('transport accepts only an explicit true on dialogConnect, including the internal hop', () => {
  for (const internal of [true, false]) {
    for (const body of [normal, resume, read, close]) assert.equal(validRequest(body, internal), true);
    for (const body of [{ ...resume, id: '1' }, { ...normal, resume: false }, { ...normal, resume: 1 },
      { ...normal, resume: 'true' }, { ...read, resume: true }, { ...close, resume: true }]) {
      assert.equal(validRequest(body, internal), false);
    }
  }
  const f = fixture();
  assert.deepEqual(f.rpc('b', { ...resume, extra: 1 }), denied);
  assert.deepEqual(f.rpc('b', { ...normal, resume: false }), denied);
  assert.deepEqual(f.chat.execute('b', resume, f.at, () => true), denied);
  assert.deepEqual(f.chat.execute('b', resume, f.at + 1, () => false), denied);
  assert.deepEqual(f.rpc('b', read), denied);
});

test('ordinary and resume codes are not interchangeable and no page changes before commit', () => {
  const f = fixture(false);
  assert.deepEqual(f.rpc('b', resume), denied);
  const first = f.rpc('a', normal);
  assert.equal(f.chat.consent(command(first), f.at).committed, undefined);
  const original = f.chat.consent('授权对话 ' + first.code, f.at);
  original.committed();
  assert.deepEqual(f.rpc('a', resume), denied);
  assert.deepEqual(f.rpc('b', normal), busy);
  const p = f.rpc('b', resume);
  assert.deepEqual(p, { state: 'pending', code: p.code, until: f.at + 120000 });
  assert.match(p.code, /^[a-f0-9]{12}$/);
  assert.deepEqual(f.rpc('b', resume), p);
  assert.deepEqual(f.rpc('b', read), p);
  assert.deepEqual(f.rpc('b', normal), busy);
  assert.deepEqual(f.rpc('c', resume), busy);
  assert.deepEqual(f.send('不得提前发送', true, 'b'), denied);
  for (const wrong of ['授权对话 ' + p.code, command(first), command(p) + ' ', '授权对话接回  ' + p.code,
    '授权对话接回 A' + p.code.slice(1), '授权对话接回\t' + p.code]) {
    assert.equal(f.chat.consent(wrong, f.at).committed, undefined);
  }
  for (const stamp of [f.at + 1, f.at - 1000, f.at - 120000, NaN]) {
    assert.equal(f.chat.consent(command(p), stamp).committed, undefined);
  }
  const approval = f.chat.consent(command(p), Math.floor(f.at / 1000) * 1000);
  assert.equal(f.chat.active(approval.id), false);
  assert.equal(f.chat.active(original.id), true);
  assert.equal(f.rpc('a', read).state, 'ready');
  assert.deepEqual(f.rpc('b', read), p);
  approval.committed();
  assert.equal(f.chat.active(original.id), false);
  assert.equal(f.chat.active(approval.id), true);
  assert.deepEqual(f.rpc('a', read), denied);
  assert.deepEqual(f.rpc('a', resume), denied);
  assert.deepEqual(f.send('旧窗口', true), denied);
  assert.equal(f.chat.consent(command(p), f.at).committed, undefined);
  const ready = f.rpc('b', read);
  approval.committed();
  assert.deepEqual(f.rpc('b', read), ready);
});

test('transfer only ordinary model history and marked mobile context, with fresh share handles', () => {
  const f = fixture();
  const first = f.send('这份计划下一步怎么写', true);
  const reply = f.finish(first, '先列出重点');
  const oldShare = reply.dialog.messages[1].shareId;
  f.edit('dialogShare', oldShare);
  f.chat.consent('接续对话 记下手机的这段话', f.at).committed();
  f.send('只在原页面离线输入');
  const card = f.send('明天 10:00 提醒我整理材料');
  const ticket = card.dialog.messages.at(-1).cards[0].ticket;
  assert.ok(ticket && f.chat.shared());
  f.at += 60000;
  const approval = f.approve();
  assert.equal(f.chat.shared().text, '先列出重点');
  approval.committed();
  const { dialog, until, inference } = f.rpc('b', read);
  assert.equal(until, f.until);
  assert.equal(inference, undefined);
  assert.equal(dialog.shared, undefined);
  assert.equal(f.chat.shared(), null);
  assert.notEqual(dialog.revision, card.dialog.revision);
  const expected = [
    { role: 'user', text: '这份计划下一步怎么写' },
    { role: 'assistant', text: '先列出重点' },
    { role: 'user', text: '来自 QQ · 记下手机的这段话' },
  ];
  assert.deepEqual(dialog.messages.map(({ role, text }) => ({ role, text })), expected);
  assert.ok(dialog.messages.every(line => !line.cards.length));
  assert.notEqual(dialog.messages[0].shareId, first.dialog.messages[0].shareId);
  assert.match(dialog.messages[1].shareId, /^[a-f0-9]{32}$/);
  assert.notEqual(dialog.messages[1].shareId, oldShare);
  assert.equal(dialog.messages[2].shareId, undefined);
  assert.equal(JSON.stringify(dialog).includes(ticket), false);
  f.rpc('b', { op: 'dialogShare', id: oldShare, revision: dialog.revision, turn: f.turn() });
  assert.equal(f.chat.shared(), null);
  const decision = f.rpc('b', { op: 'dialogDecide', turn: f.turn(), ticket, accept: true });
  assert.match(decision.dialog.messages.at(-1).text, /失效/);
  assert.equal(f.writes, 0);
  assert.deepEqual(f.send('继续', true, 'b').inference.history, expected);
});

test('after recovery a resume transfers successful turns and deliberate handoffs, never failed prompts', () => {
  const f = fixture();
  const failed = f.send('这轮回复未知', true);
  f.finish(failed, '');
  assert.deepEqual(f.rpc('b', resume), busy);
  f.chat.consent('接续对话 来自手机的补充', f.at).committed();
  const next = f.send('下一轮正常问题', true);
  f.finish(next, '这轮有回答。');
  f.finish(failed, '过期答案');
  f.approve().committed();
  const expected = [
    { role: 'user', text: '来自 QQ · 来自手机的补充' },
    { role: 'user', text: next.inference.text },
    { role: 'assistant', text: '这轮有回答。' }
  ];
  const moved = f.rpc('b', read);
  assert.deepEqual(moved.dialog.messages.map(({ role, text }) => ({ role, text })), expected);
  assert.deepEqual(f.send('继续', true, 'b').inference.history, expected);
  assert.deepEqual(f.rpc('a', read), denied);
});

test('changing or clearing the original page invalidates a pending or already checked code', () => {
  for (const mutate of [
    f => f.send('已变更'), f => f.edit('dialogClear'), f => f.send('开始模型调用', true),
    f => f.chat.consent('清空对话', f.at).text,
    f => f.chat.consent('接续对话 新内容', f.at).committed(),
    f => f.edit('dialogShare', f.rpc('a', read).dialog.messages[0].shareId),
    f => f.rpc('a', close), f => f.chat.consent('撤销对话', f.at),
  ]) {
    const f = fixture();
    f.send('保密文字');
    const p = f.rpc('b', resume);
    const approval = f.approve();
    f.at += 2000;
    mutate(f);
    assert.deepEqual(f.rpc('b', read), denied);
    assert.equal(f.chat.consent(command(p), f.at).committed, undefined);
    approval.committed();
    assert.equal(f.chat.active(approval.id), false);
    assert.deepEqual(f.rpc('b', read), denied);
  }
});

test('close of candidate page releases only its request and delayed approvals cannot preempt a new one', () => {
  const f = fixture();
  const first = f.approve();
  assert.deepEqual(f.rpc('b', close), { state: 'closed' });
  const second = f.approve('c');
  first.committed();
  assert.equal(f.chat.active(f.id), true);
  second.committed();
  assert.equal(f.chat.active(second.id), true);
  f.rpc('a', close);
  assert.equal(f.chat.active(second.id), true);
  f.rpc('c', close);
  assert.equal(f.chat.active(second.id), false);
});

test('a same-second handoff blocked by clear stays blocked after resume', () => {
  const f = fixture();
  const stamp = Math.floor(f.at / 1000) * 1000;
  const text = '接续对话 过时信息';
  const ongoing = fixture();
  ongoing.approve().committed();
  ongoing.chat.consent('接续对话 同秒消息', stamp).committed();
  assert.equal(ongoing.rpc('b', read).dialog.messages.at(-1).text, '来自 QQ · 同秒消息');
  f.edit('dialogClear');
  assert.equal(f.chat.consent(text, stamp).committed, undefined);
  f.approve().committed();
  assert.equal(f.chat.consent(text, stamp).committed, undefined);
  assert.deepEqual(f.rpc('b', read).dialog.messages, []);
  f.at += 1000;
  f.chat.consent('接续对话 新内容', stamp + 1000).committed();
  assert.equal(f.rpc('b', read).dialog.messages.at(-1).text, '来自 QQ · 新内容');
});

test('in-flight and unknown model results block resume without dispatching or exposing messages', () => {
  for (const timeout of [true, false]) {
    const f = fixture();
    const job = f.send('进行中', true);
    assert.deepEqual(f.rpc('b', resume), busy);
    if (timeout) f.at += 60000;
    else f.finish(job, '');
    assert.equal(f.rpc('a', read).dialog.model, 'uncertain');
    assert.deepEqual(f.rpc('b', resume), busy);
    assert.deepEqual(f.rpc('b', read), denied);
    f.edit('dialogClear');
    f.approve().committed();
    assert.deepEqual(f.rpc('b', read).dialog.messages, []);
    assert.deepEqual(f.finish(job, '迟到结果'), denied);
  }
});

test('pending and grant expiry, reset, rollback and observed permission or identity changes fail closed', () => {
  for (const breakGrant of [
    f => f.chat.reset(), f => f.chat.observeOwner('owner:88888'),
    f => { f.allowed = false; }, f => { f.owner = 'owner:88888'; },
    f => { f.target = 'private:88888'; }, f => { f.at -= 1000; },
    f => { f.at += 120000; }, f => { f.at = f.until; },
  ]) {
    const f = fixture();
    f.at += 2000;
    const at = f.at, approval = f.approve();
    breakGrant(f);
    f.chat.expire();
    Object.assign(f, { at, target: 'private:12345', owner: 'owner:12345', allowed: true });
    approval.committed();
    assert.equal(f.chat.active(approval.id), false);
    assert.deepEqual(f.rpc('b', read), denied);
  }
  const f = fixture();
  f.at = f.until - 100;
  assert.equal(f.rpc('b', resume).until, f.until);
  const approval = f.approve();
  f.at = f.until;
  approval.committed();
  assert.deepEqual(f.rpc('b', read), denied);
});

test('repeated transfers preserve turn consumption, original 100 dispatch cap and absolute grant expiry', () => {
  const f = fixture();
  const used = f.turn();
  f.send('消费一次', false, 'a', used);
  for (let i = 0; i < 98; i++) assert.equal(f.send('本地输入').state, 'ready');
  f.at += 300000;
  f.approve().committed();
  assert.deepEqual(f.send('旧 turn', true, 'b', used).dialog.messages, []);
  assert.equal(f.send('最后一次', false, 'b').state, 'ready');
  f.at += 300000;
  f.approve('c').committed();
  assert.deepEqual(f.send('不可越限', true, 'c'), denied);
  assert.equal(f.rpc('c', read).until, f.until);
  f.at = f.until;
  assert.deepEqual(f.rpc('c', read), denied);
});

test('bounded model history omits protected output and queued handoffs of the previous page', () => {
  const f = fixture();
  for (let i = 0; i < 6; i++) f.finish(f.send('讨论 ' + i, true), i === 5 ? 'api_key=synthetic' : '例子 ' + i);
  const late = f.chat.consent('接续对话 接回前的未提交数据', f.at);
  f.approve().committed();
  late.committed();
  const { dialog } = f.rpc('b', read);
  assert.equal(dialog.messages.length, 9);
  assert.equal(dialog.messages[0].text, '讨论 1');
  assert.doesNotMatch(JSON.stringify(dialog), /synthetic|未提交数据/);
});
