import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { pendingStepRevision } from '../runtime/kernel/goal-steps.js';
import { bindOwnerCommitments, guardDelegationDelivery, goalStepCommand } from '../runtime/kernel/owner-commitments.js';

const base = '长期目标 复现论文，验收 表格一致，';
const tail = '每周五 18:00 共 6 次';
const proposal = base + '步骤 准备数据；核对表格，' + tail;
const preview = /确认委托 (\d{6})/;
const token = /短回执 ([a-f0-9]{8})/;
function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const toggle = { enabled: true };
  const f = { db, toggle, cfg: { ownerQQ: '10001', simulation: { commitments: toggle } },
    time: new Date(2026, 11, 15, 8, 0, 0, 123).getTime(), replies: [], ready: true, allowed: true, writable: true };
  const now = () => f.time;
  let id = 0;
  f.restart = () => {
    const jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item);
      f.replies.push(body ?? payload.text);
      return { message_id: String(90000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ db, jobs, outbox: f.outbox, cfg: f.cfg, now,
      available: () => f.allowed, workspaceWritable: () => f.writable, quietDelay: () => 0, quietHours: { enabled: false } });
  };
  f.restart();
  f.send = (text, changes = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'incoming-' + ++id,
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...event },
    ...changes,
  });
  f.last = () => f.replies.at(-1);
  f.later = (text, changes = {}, event = {}) => { f.time += 2000; return f.send(text, changes, event); };
  f.task = () => f.service.tasks.list()[0];
  f.view = () => f.service.tasks.goalStepView(f.task());
  f.start = async (text = proposal) => {
    assert.equal(await f.send(text), true);
    assert.match(f.last(), preview);
    await f.later('确认委托 ' + f.last().match(preview)[1]);
    assert.match(f.last(), /已确认长期目标/);
    return f.task().id;
  };
  f.submit = async (step, note, options) => {
    await f.later('提交步骤 ' + f.task().id + ' 第' + step + '步 ' + note, options);
    assert.match(f.last(), token);
    return f.last().match(token)[1];
  };
  return f;
}

test('owner steps: explicit bounded plan, canonical approval, private help and legacy weekly compatibility', async t => {
  const f = fixture(t);
  await f.send('步骤帮助');
  assert.match(f.last(), /2–5 步/);
  assert.match(f.last(), /验收步骤.*退回步骤/);
  for (const steps of ['仅一步', '甲;;乙', 'a；b；c；d；e；f', 'x'.repeat(41) + ';b', '重复；重 复']) {
    await f.send(base + '步骤 ' + steps + '，' + tail);
    assert.doesNotMatch(f.last(), preview);
  }
  assert.equal(f.service.summary().awaiting, 0);
  await f.send(base + '步骤 准备数据；复现实验；核对表格，' + tail);
  assert.match(f.last(), /1\. 准备数据[\s\S]*2\. 复现实验[\s\S]*3\. 核对表格/);
  const code = f.last().match(preview)[1];
  await f.send('待确认委托');
  assert.match(f.last(), /准备数据；复现实验；核对表格/);
  await f.later('确认委托 ' + code);
  assert.match(f.last(), /步骤进度 0\/3/);
  assert.match(f.last(), /下一步请发“提交步骤 c_[a-f0-9]{16} 第1步 证据”/);
  const old = fixture(t);
  const id = await old.start(base + tail);
  assert.equal(old.view(), null);
  await old.later('提交步骤 ' + id + ' 第一 步 资料');
  assert.match(old.last(), /未设置分步验收/);
  await old.send('记录进展 ' + id + ' 已记录');
  assert.match(old.last(), /已记下进展/);
  await old.send('完成委托 ' + id);
  assert.equal(old.task().status, 'done');
});

test('owner steps: ordered review, return, fresh revision, independent final completion and strict timestamps', async t => {
  const f = fixture(t);
  const id = await f.start();
  await f.send('提交步骤 ' + id + ' 第1步 过早');
  assert.match(f.last(), /稍等 1 秒/);
  await f.later('提交步骤 ' + id + ' 第2步 跳步');
  assert.match(f.last(), /按顺序/);
  await f.later('完成委托 ' + id);
  assert.match(f.last(), /未通过验收/);
  const first = await f.submit('一', '首版证据');
  assert.match(f.last(), /首版证据/);
  const accept = '验收步骤 ' + id + ' 第1步 ';
  await f.send(accept + first);
  assert.equal(f.view().accepted, 0);
  await f.later('退回步骤 ' + id + ' 第一步 ' + first + ' 修改表格');
  assert.match(f.last(), /退回意见「修改表格」/);
  assert.doesNotMatch(f.last(), token);
  const next = await f.submit(1, '新版证据');
  assert.notEqual(first, next);
  await f.later(accept + first);
  assert.equal(f.view().accepted, 0);
  await f.send(accept + next, { messageId: 'accepted' });
  assert.equal(f.view().accepted, 1);
  assert.match(f.last(), /下一步请发.*第2步/);
  const count = f.replies.length;
  await f.later(accept + next, { messageId: 'accepted' });
  assert.equal(f.replies.length, count);
  const last = await f.submit(2, '最终证据');
  const old = Math.floor(f.time / 1000);
  await f.later('验收步骤 ' + id + ' 第2步 ' + last);
  assert.match(f.last(), /全部步骤已通过.*尚未完成/);
  const finish = '完成委托 ' + id;
  await f.send(finish);
  assert.notEqual(f.task().status, 'done');
  f.time += 2000;
  for (const time of [undefined, 0, old, Math.floor(f.time / 1000) + 1]) {
    await f.send(finish, {}, { time });
    assert.notEqual(f.task().status, 'done');
  }
  await f.send(finish);
  assert.equal(f.task().status, 'done');
});

test('owner steps: missing and delayed receipts recover through a private query without accepting stale approvals', async t => {
  const f = fixture(t);
  const id = await f.start();
  f.ready = false;
  await f.later('提交步骤 ' + id + ' 第1步 合成机密材料');
  const revision = pendingStepRevision(f.task());
  assert.match(revision, /^[0-9a-f]{8}$/);
  const cmd = '验收步骤 ' + id + ' 第1步 ' + revision;
  f.ready = true;
  await f.later(cmd, { messageId: 'premature' });
  assert.match(f.last(), /无法核实提交回执/);
  f.restart();
  await f.later('查询委托 ' + id);
  assert.ok(f.last().includes('短回执 ' + revision));
  assert.match(f.last(), /合成机密材料/);
  await f.send(cmd);
  assert.equal(f.view().accepted, 0);
  await f.later(cmd, { messageId: 'premature' });
  assert.equal(f.view().accepted, 0);
  await f.send('查询委托 ' + id);
  await f.send(cmd);
  assert.equal(f.view().accepted, 1);
  const count = f.replies.length;
  await f.outbox.drain(3);
  assert.equal(f.replies.length, count);
  const stored = JSON.stringify(f.db.all("SELECT payload_json FROM outbox WHERE id>2"));
  assert.doesNotMatch(stored, /合成机密材料|短回执 [a-f0-9]{8}/);
  assert.ok(!stored.includes('第1步 ' + revision));
});

test('owner steps: tampered, missing, nonpositive, duplicate or foreign message receipts cannot authorize acceptance', async t => {
  for (const change of ["state='uncertain'", 'result_json=NULL', "result_json='{\"message_id\":\"0\"}'",
    'updated_at=updated_at+1', "key='private:10002'", "payload_json=json_set(payload_json,'$.goalStep.proof','edited')"]) {
    const f = fixture(t);
    const id = await f.start();
    const rev = await f.submit(1, '请核验');
    const cmd = '验收步骤 ' + id + ' 第1步 ' + rev;
    await f.later(cmd, { messageId: '90003' });
    assert.equal(f.view().accepted, 0);
    f.db.run('UPDATE outbox SET ' + change + ' WHERE id=3');
    await f.send(cmd);
    assert.equal(f.view().accepted, 0, change);
    await f.send('查询委托 ' + id);
    await f.later(cmd);
    assert.equal(f.view().accepted, 1);
  }
});

test('owner steps: owner-only routing, disabled controls, old clocks, aliases, mixed text and normalized secret candidates', async t => {
  const f = fixture(t);
  const id = await f.start();
  const text = '提交步骤 ' + id + ' 第1步 证据';
  assert.equal(goalStepCommand('步骤帮助'), true);
  assert.equal(goalStepCommand('为什么要设置验收步骤？'), false);
  assert.equal(goalStepCommand('怎么提交步骤呢？'), false);
  assert.equal(goalStepCommand('引用\n短回执 a1b2c3d4'), true);
  assert.equal(goalStepCommand('验\u200b收步骤' + id + ' 第1步 a1b2c3d4'), true);
  for (const options of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' }]) {
    assert.equal(await f.later(text, options), false);
  }
  assert.equal(await f.send(text, {}, { user_id: '10002' }), false);
  assert.equal(await f.send(text, {}, { message: [{ type: 'reply' }, { type: 'text', data: { text } }] }), false);
  for (const time of [undefined, 0, Math.floor(f.time / 1000) + 1]) {
    await f.send(text, {}, { time });
  }
  f.time += 301000;
  await f.send(text, {}, { time: Math.floor(f.time / 1000) - 300 });
  await f.send(text, { messageId: '00' });
  for (const field of ['allowed', 'writable']) {
    f[field] = false;
    await f.send(text);
    assert.match(f.last(), /不能处理步骤/);
    f[field] = true;
  }
  f.toggle.enabled = false;
  await f.send(text);
  f.toggle.enabled = true;
  for (const raw of [text + '\n', text + 'x'.repeat(200), text.replace('提交', '提\u200b交')]) {
    assert.equal(await f.send(raw), true);
  }
  assert.equal(f.view().items[0].state, 'pending');
  await f.send('暂停委托 ' + id);
  await f.later(text);
  assert.equal(f.view().items[0].state, 'pending');
  await f.later('恢复委托 ' + id);
  await f.send(text);
  assert.equal(f.view().items[0].state, 'pending');
  await f.later(text);
  assert.match(f.last(), token);
});

test('owner steps: queued proofs withheld on permission, time, task or revision changes', async t => {
  for (const mode of ['disabled', 'permission', 'write', 'owner', 'expire', 'cancel', 'pause', 'tamper', 'replaced', 'ledger']) {
    const f = fixture(t);
    const id = await f.start();
    await f.submit(1, '机密');
    f.ready = false;
    await f.later('查询委托 ' + id);
    assert.equal(f.outbox.get(4).state, 'pending');
    f.ready = true;
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'permission') f.allowed = false;
    if (mode === 'write') f.writable = false;
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'expire') f.time += 300000;
    if (mode === 'cancel') await f.send('取消委托 ' + id);
    if (mode === 'pause') await f.send('暂停委托 ' + id);
    if (mode === 'ledger') f.db.run("UPDATE meta SET value='other' WHERE key=?", 'whale-goal-steps:' + id);
    if (mode === 'tamper') f.db.run("UPDATE outbox SET payload_json=json_remove(payload_json,'$.goalStep') WHERE id=4");
    if (mode === 'replaced') {
      await f.later('退回步骤 ' + id + ' 第1步 ' + pendingStepRevision(f.task()) + ' 需修改');
      await f.submit(1, '另一版');
    }
    const n = f.replies.length;
    await f.outbox.drain(4);
    assert.equal(f.replies.length, n, mode);
    assert.equal(f.outbox.get(4).state, 'dead', mode);
  }
});

test('owner steps: a fresh query can recover after a long series of invalid deliveries without reusing a gateway id', async t => {
  const f = fixture(t);
  const id = await f.start();
  const rev = await f.submit(1, '恢复所需证据');
  const verify = '验收步骤 ' + id + ' 第1步 ' + rev;
  for (let i = 0; i < 34; i++) await f.send('查询委托 ' + id);
  f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.goalStep.proof','invalid') WHERE id>=3");
  await f.later(verify);
  assert.equal(f.view().accepted, 0);
  await f.later('查询委托 ' + id);
  assert.ok(f.last().includes('短回执 ' + rev));
  await f.later(verify, { messageId: '90003' });
  assert.equal(f.view().accepted, 0);
  await f.send('查询委托 ' + id);
  await f.send(verify, { messageId: '90041' });
  assert.equal(f.view().accepted, 0);
  await f.send(verify);
  assert.equal(f.view().accepted, 1);
});

test('owner steps: recovery supersedes a queued token, pause prevents review and resume requires a newer event', async t => {
  const f = fixture(t);
  const id = await f.start();
  f.ready = false;
  await f.later('提交步骤 ' + id + ' 第1步 暂停测试');
  f.ready = true;
  await f.later('查询委托 ' + id);
  const verify = '验收步骤 ' + id + ' 第1步 ' + f.last().match(token)[1];
  const count = f.replies.length;
  await f.outbox.drain(3);
  assert.equal(f.replies.length, count);
  assert.equal(f.outbox.get(3).state, 'dead');
  await f.later('暂停委托 ' + id);
  await f.later('查询委托 ' + id);
  assert.doesNotMatch(f.last(), token);
  await f.later(verify);
  assert.equal(f.view().accepted, 0);
  await f.later('恢复委托 ' + id);
  await f.send(verify);
  assert.equal(f.view().accepted, 0);
  await f.later(verify);
  assert.equal(f.view().accepted, 1);
});

test('owner steps: a failed response enqueue rolls back submission with the event, allowing a clean retry', async t => {
  const f = fixture(t);
  const id = await f.start();
  const original = f.outbox.enqueue, text = '提交步骤 ' + id + ' 第1步 首次证据';
  f.outbox.enqueue = () => { throw new Error('test rollback'); };
  await assert.rejects(f.later(text, { messageId: 'retry' }), /test rollback/);
  f.outbox.enqueue = original;
  assert.equal(f.view().items[0].state, 'pending');
  await f.later(text, { messageId: 'retry' });
  assert.equal(f.view().items[0].state, 'review');
  assert.match(f.last(), token);
});
