import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, notificationQuery } from '../runtime/kernel/owner-commitments.js';
import { shareableDialogText } from '../runtime/kernel/workspace-dialog.js';

const read = { op: 'dialogRead' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-notifications-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, reads: 0,
    source: { commitments: { enabled: true, start: '9:00', end: '12:00' },
      life: { enabled: true, start: '23:30', end: '08:30' } }, ready: true, allowed: true, writable: true, replies: [],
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
    f.service = bindOwnerCommitments({ cfg, db, notificationSource: () => {
      f.reads++;
      if (f.fail) throw Error('secret');
      f.onRead?.();
      return f.source;
    }, persona: () => '蓝鳍\n用中文聊天', jobs: new JobQueue({ db, now }), outbox: f.outbox, now,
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
  f.task = async () => {
    const request = f.call(1, { op: 'connect' });
    assert.equal(request.state, 'pending');
    assert.equal(await f.send('授权任务台 ' + request.code), true);
    return f.replies.at(-1);
  };
  f.today = () => f.call(1, { op: 'today' });
  f.context = () => f.call(0, { op: 'dialogContext', revision: f.call(0).dialog.revision, draftBytes: 0 });
  f.ask = text => f.call(0, { op: 'dialogSend', text, model: true, turn: next() });
  return f;
}

test('notifications route exact private queries and no-change guidance, without stealing reminders', async t => {
  const f = fixture(t);
  for (const command of ['通知设置', '静默时段', '查看通知设置', '请帮我看看我的静默时段？',
    '暂停主动服务', '恢复通知', '请帮我把主动服务暂停一下', '暂停所有主动服务一小时', '主动推送先关掉吧']) {
    assert.equal(notificationQuery.test(command), true, command);
  }
  for (const ordinary of ['解释静默时段的含义', '暂停委托 c_' + 'a'.repeat(16), '明天 10:00 提醒我查看通知设置']) {
    assert.equal(notificationQuery.test(ordinary), false, ordinary);
  }
  assert.equal(await f.send('通知设置', { kind: 'group' }), false);
  assert.equal(await f.send('通知设置', {}, { message_type: 'group' }), false);
  assert.equal(await f.send('通知设置', {}, { user_id: '30002' }), false);
  assert.equal(await f.send('静默时段', {}, { message: [{ type: 'reply' }, { type: 'text', data: { text: '静默时段' } }] }), false);
  assert.equal(await f.send('通知设置', {}, { time: Math.floor(f.time / 1000) - 30 }), true);
  assert.equal(await f.send('静默\u200b时段'), true);
  assert.equal(await f.send('暂停主动服务'), true);
  assert.match(f.replies.at(-1), /未更改.*DSH/);
  assert.equal(f.reads, 0);
  assert.equal(await f.send('静默时段', { messageId: 'same' }), true);
  assert.match(f.replies.at(-1), /^通知与静默（本机时间）\n.*09:00 至 12:00，当前静默。\n.*23:30 至 次日 08:30，当前不在静默时段。/);
  const count = f.replies.length;
  await f.send('通知设置', { messageId: 'same' });
  assert.equal(f.replies.length, count);
  assert.doesNotMatch(f.all(), /09:00|23:30|08:30|当前静默/);
  await f.send('委托 20分钟后 查看通知设置');
  assert.match(f.replies.at(-1), /c_[0-9a-f]{16}/);
});

test('queued policy replies require the same source, owner, permission, envelope and live instance', async t => {
  const f = fixture(t);
  f.ready = false;
  await f.send('通知设置');
  const row = f.row();
  const check = item => guardDelegationDelivery(f.service, item);
  assert.match(check(row), /^通知与静默/);
  assert.throws(() => guardDelegationDelivery(null, row));
  for (const mutate of [
    item => { item.key = 'private:10002'; },
    item => { item.payload.owner = 'owner:10002'; },
    item => { item.payload.notificationRef.until--; },
    item => { item.payload.notificationRef.extra = true; },
    item => { delete item.payload.notificationRef; },
    item => { item.payload.text = '已暂停'; },
    item => { item.payload.replyToMessageId = 'reply'; },
    item => { item.dedupeKey = 'commitment-reply:' + '3'.repeat(64); },
  ]) {
    const damaged = structuredClone(row);
    mutate(damaged);
    assert.throws(() => check(damaged));
  }
  f.source.life.start = '22:30';
  assert.throws(() => check(row));
  f.source.life.start = '23:30';
  for (const key of ['allowed', 'writable']) {
    f[key] = false;
    assert.throws(() => check(row));
    f[key] = true;
  }
  f.toggle.enabled = false;
  assert.throws(() => check(row));
  f.toggle.enabled = true;
  f.cfg.ownerQQ = '10002';
  assert.throws(() => check(row));
  f.cfg.ownerQQ = '10001';
  f.restart();
  assert.throws(() => check(row));
});

test('a cached answer cannot cross quiet hours, expire or outlive permission during lookup', async t => {
  const f = fixture(t);
  f.ready = false;
  f.time = new Date(2026, 11, 16, 11, 59, 58).getTime();
  await f.send('静默时段');
  const row = f.row();
  const until = row.payload.notificationRef.until;
  assert.equal(until, f.time + 2000);
  f.time = until - 1;
  assert.match(guardDelegationDelivery(f.service, row), /当前静默/);
  f.time++;
  assert.throws(() => guardDelegationDelivery(f.service, row));
  await f.send('静默时段');
  const next = f.row();
  assert.equal(next.payload.notificationRef.until, f.time + 30000);
  f.onRead = () => { f.writable = false; };
  assert.throws(() => guardDelegationDelivery(f.service, next));
});

test('writable task today and QQ honor optional policy channels without disclosing errors', async t => {
  const f = fixture(t);
  assert.match(await f.task(), /可查看通知静默时段/);
  const page = f.today();
  assert.equal(page.state, 'ready');
  assert.equal(page.readOnly, false);
  assert.deepEqual(page.notificationPolicy, {
    at: f.time, until: f.time + 30000,
    commitments: { enabled: true, start: '09:00', end: '12:00', active: true, allDay: false },
    life: { enabled: true, start: '23:30', end: '08:30', active: false, allDay: false },
  });
  f.source = { commitments: { enabled: false }, life: null, extra: 'secret' };
  assert.equal(f.today().notificationPolicy.life, null);
  await f.send('通知设置');
  assert.match(f.replies.at(-1), /静默时段已关闭。\n.*暂时无法核对/);
  f.fail = true;
  const missing = f.today();
  assert.equal(missing.state, 'ready');
  assert.ok(!('notificationPolicy' in missing));
  await f.send('静默时段');
  assert.match(f.replies.at(-1), /暂时无法核对/);
  assert.doesNotMatch(JSON.stringify(f.replies), /secret/);
  await f.send('撤销任务台');
  assert.equal(f.today().state, 'denied');
});

test('history-only owner receives no notification settings, even with a live source', async t => {
  const f = fixture(t);
  await f.send('委托 20分钟后 核对文件');
  f.toggle.enabled = false;
  const grant = await f.task();
  assert.match(grant, /只读/);
  assert.doesNotMatch(grant, /通知静默时段/);
  const page = f.today();
  assert.equal(page.state, 'ready');
  assert.equal(page.readOnly, true);
  assert.ok(!('notificationPolicy' in page));
  await f.send('静默时段');
  assert.doesNotMatch(f.replies.at(-1), /09:00|23:30/);
  assert.equal(f.reads, 0);
});

test('DSH local notification answers, paste and pause guidance stay outside model context and QQ handoff', async t => {
  const f = fixture(t);
  await f.open();
  const local = text => {
    const result = f.ask(text);
    assert.equal(result.state, 'ready');
    assert.ok(!result.inference);
    const message = result.dialog.messages.at(-1);
    assert.ok(!message.shareId);
    return message.text;
  };
  const reply = local('查看通知设置');
  assert.equal(local('通知设置'), reply);
  assert.match(reply, /^通知与静默.*\n.*09:00/);
  assert.equal(shareableDialogText(reply), false);
  assert.equal(shareableDialogText('静默时段'), false);
  assert.match(local('暂停主动服务'), /未更改.*DSH/);
  assert.match(local('请帮我把主动服务暂停一下'), /未更改.*DSH/);
  assert.match(local('核对一下 ' + reply), /不会转交/);
  assert.match(local(reply.split('\n')[2]), /不会转交/);
  await f.send('接续对话 通知设置');
  assert.match(f.replies.at(-1), /请在对话授权有效/);
  assert.deepEqual(f.context().history, []);
  const ordinary = f.ask('如何设计一份通知？');
  assert.equal(ordinary.inference.text, '如何设计一份通知？');
  assert.deepEqual(ordinary.inference.history, []);
});
