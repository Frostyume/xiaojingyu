import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, companionQuery } from '../runtime/kernel/owner-commitments.js';
import { shareableDialogText } from '../runtime/kernel/workspace-dialog.js';

import { readPrivateCompanion } from '../runtime/kernel/workspace-companion.js';

const read = { op: 'dialogRead' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-companion-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, ready: true, allowed: true, replies: [],
    time: new Date(2026, 11, 16, 10, 0, 0, 490).getTime() };
  let sequence = 0;
  const next = () => (++sequence).toString(16).padStart(32, '0');
  const now = () => f.time;
  const clients = [createIdentity(), createIdentity()];
  f.worker = () => new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item) ?? payload.text;
      f.replies.push(body);
      return { message_id: String(40000 + item.id) };
    } });
  f.restart = () => {
    f.outbox = f.worker();
    f.jobs = new JobQueue({ db, now });
    f.service = bindOwnerCommitments({ cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      available: () => f.allowed, workspaceWritable: () => true, requireAuthorization: true });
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
  };
  f.context = () => f.call(0, { op: 'dialogContext', revision: f.call(0).dialog.revision, draftBytes: 0 });
  f.ask = text => f.call(0, { op: 'dialogSend', text, model: true, turn: next() });
  f.connect = async () => {
    const request = f.call(1, { op: 'companionConnect' });
    assert.equal(request.state, 'pending');
    assert.equal(await f.send('授权陪伴 ' + request.code), true);
    assert.equal(f.call(1, { op: 'companionRead' }).state, 'ready');
    f.time += 2000;
  };
  f.save = blocked => {
    const { revision } = f.call(1, { op: 'companionRead' });
    const result = f.call(1, { op: 'companionSave', revision, turn: next(), blocked });
    assert.equal(result.outcome, blocked === null ? 'deleted' : 'saved');
    assert.equal(readPrivateCompanion(db, 'owner:10001', 'private:10001'), blocked);
  };
  return f;
}

test('owner companion: local QQ and paired desktop answers distinguish four preferences without model or share', async t => {
  const f = fixture(t);
  await f.open();
  await f.connect();
  for (const [choice, topic, followup] of [['topic', '已暂停', '按原规则'], ['followup', '按原规则', '已暂停'],
    ['both', '已暂停', '已暂停'], [null, '按原规则', '按原规则']]) {
    f.save(choice);
    for (const text of ['主动陪伴', '私聊陪伴', '陪伴设置', '看看我的主动搭话状态']) {
      assert.ok(companionQuery.test(text));
      assert.equal(await f.send(text), true);
      const result = f.ask(text);
      assert.ok(!result.inference);
      const reply = result.dialog.messages.at(-1);
      assert.equal(reply.text, f.replies.at(-1));
      assert.ok(reply.text.includes('主动搭话 · ' + topic));
      assert.ok(reply.text.includes('自动追问 · ' + followup));
      assert.match(reply.text, /不会自动开启.*\n.*群聊.*日程提醒/);
      assert.equal(reply.shareId, undefined);
      assert.equal(shareableDialogText(reply.text), false);
    }
  }
  assert.deepEqual(f.context().history, []);
  assert.doesNotMatch(f.all(), /主动搭话 · |自动追问 · /);
});

test('owner companion: management and copied controls stay local and never change a saved choice', async t => {
  const f = fixture(t);
  await f.open();
  await f.connect();
  f.save('both');
  for (const text of ['暂停主动搭话', '恢复自动追问', '请帮我开启主人私聊陪伴', '把自动追问关掉']) {
    assert.equal(await f.send(text), true);
    assert.match(f.replies.at(-1), /未更改.*社交陪伴.*连接私聊陪伴/);
    const result = f.ask(text);
    assert.ok(!result.inference);
    assert.equal(result.dialog.messages.at(-1).text, f.replies.at(-1));
    assert.equal(shareableDialogText(text), false);
  }
  for (const text of ['主动搭话 · 已暂停', '自动追问 · 按原规则', '授权陪伴 abcdefabcdef',
    '撤销陪伴', '授权\u200b。陪伴 abcdefabcdef']) {
    assert.equal(shareableDialogText(text), false);
    const result = f.ask(text);
    assert.ok(!result.inference);
    assert.doesNotMatch(JSON.stringify(result), /abcdefabcdef/);
  }
  await f.send('接续对话 主动搭话 · 已暂停');
  assert.deepEqual(f.context().history, []);
  assert.equal(readPrivateCompanion(f.db, 'owner:10001', 'private:10001'), 'both');
  assert.equal(companionQuery.test('谢谢你的陪伴'), false);
});

test('owner companion: queued answers bind time, current rule, principal, permission, process and exact envelope', async t => {
  const f = fixture(t);
  await f.connect();
  f.save('topic');
  f.ready = false;
  await f.send('陪伴设置');
  const item = f.row(), show = (source = item) => guardDelegationDelivery(f.service, source);
  assert.match(show(), /主动搭话 · 已暂停/);
  assert.doesNotMatch(f.all(), /主动搭话 · 已暂停/);
  for (const payload of [{ ...item.payload, companionView: null }, { ...item.payload, extra: 'injected' },
    { ...item.payload, text: '主人私聊主动陪伴\n伪造' }, { ...item.payload, companionView: { ...item.payload.companionView, until: f.time + 60000 } }]) {
    assert.throws(() => show({ ...item, payload }));
  }
  const stripped = { ...item.payload };
  delete stripped.companionView;
  assert.throws(() => show({ ...item, payload: stripped }));
  assert.throws(() => show({ ...item, dedupeKey: item.dedupeKey + '0' }));
  f.allowed = false;
  assert.throws(() => show());
  f.allowed = true;
  f.toggle.enabled = false;
  assert.throws(() => show());
  f.toggle.enabled = true;
  f.time += 30000;
  assert.throws(() => show());
  await f.send('陪伴设置');
  const fresh = f.row();
  f.save('followup');
  assert.throws(() => show(fresh));
  await f.send('主动陪伴');
  const beforeRestart = f.row();
  assert.match(show(beforeRestart), /自动追问 · 已暂停/);
  f.restart();
  assert.throws(() => show(beforeRestart));
  await f.send('主动陪伴');
  const beforeSwitch = f.row();
  f.cfg.ownerQQ = '20002';
  assert.throws(() => show(beforeSwitch));
});

test('owner companion: group, unrelated account, mixed message and stale or future events cannot obtain a status', async t => {
  const f = fixture(t);
  await f.send('主动陪伴', { kind: 'group', key: 'group:55555' }, { message_type: 'group', group_id: '55555' });
  await f.send('主动陪伴', { key: 'private:20002' }, { user_id: '20002' });
  await f.send('主动陪伴', {}, { message_type: 'group' });
  await f.send('主动陪伴', {}, { message: [{ type: 'reply', data: { id: '1' } }, { type: 'text', data: { text: '主动陪伴' } }] });
  for (const offset of [1, -31]) await f.send('主动陪伴', {}, { time: Math.floor(f.time / 1000) + offset });
  assert.doesNotMatch(f.replies.join('\n'), /主动搭话 · |自动追问 · /);
});
