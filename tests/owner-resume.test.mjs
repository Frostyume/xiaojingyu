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
import { dialogResumeReply } from '../runtime/kernel/workspace-dialog.js';

const resume = { op: 'dialogConnect', resume: true };
const read = { op: 'dialogRead' };
const command = code => '授权对话接回 ' + code;

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dialog-resume-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, ready: true, allowed: true, writable: true, replies: [],
    time: new Date(2026, 11, 16, 10, 0, 0, 490).getTime() };
  let sequence = 0;
  const next = () => (++sequence).toString(16).padStart(32, '0');
  const now = () => f.time;
  const clients = [createIdentity(), createIdentity(), createIdentity()];
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      f.replies.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(40000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox, now,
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
  f.write = (page, text) => f.call(page, { op: 'dialogSend', text, model: false, turn: next() }).dialog;
  f.share = () => {
    const view = f.write(0, '只在原页面选中这句话');
    const id = view.messages.find(m => m.shareId).shareId;
    const reply = f.call(0, { op: 'dialogShare', id, revision: view.revision, turn: next() });
    assert.equal(reply.dialog.shared, id);
    return id;
  };
  f.transfer = async (page = 1) => {
    const entry = f.call(page, resume);
    assert.equal(entry.state, 'pending');
    assert.equal(await f.send(command(entry.code)), true);
    assert.equal(f.call(page).state, 'ready');
    return f.row();
  };
  return f;
}

test('owner resume: only the exact original private message can switch pages, no credential enters chat', async t => {
  const f = fixture(t);
  assert.equal(f.call(1, resume).state, 'denied');
  const regular = f.call(0, { op: 'dialogConnect' });
  await f.send(command(regular.code));
  assert.equal(f.call(0).state, 'pending');
  await f.open();
  const { code } = f.call(1, resume);
  assert.match(code, /^[0-9a-f]{12}$/);
  const text = command(code);
  assert.equal(dialogCommand(text), true);
  assert.equal(dialogCommand('接回对话有哪些条件？'), false);
  const before = f.replies.length;
  for (const extra of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: null }]) {
    assert.equal(await f.send(text, extra), false);
  }
  for (const extra of [{ user_id: '10002' }, { group_id: '123' }, { message_type: 'group' }, { post_type: 'message_sent' },
    { message: [{ type: 'reply' }, { type: 'text', data: { text } }] }]) {
    assert.equal(await f.send(text, {}, extra), false);
  }
  assert.equal(f.replies.length, before);
  for (const bad of ['授权对话 ' + code, ' ' + text, text + ' ', text + '。', text.replace(' ', '  '),
    text.replace(' ', ''), text.replace('接', '\u200b接'), text.replace('接', ' 接'), text + '\n查看接续',
    text.replace(' ', '\t'), '接续对话 ' + text, '转发「' + text + '」', '授权对话接回 ABCDEF123456',
    '委托 明天 10:00 ' + text, '说明 授权 对话接回：' + code]) {
    assert.equal(dialogCommand(bad), true, bad);
    assert.equal(await f.send(bad), true, bad);
    assert.equal(f.call(1).state, 'pending');
    assert.notEqual(f.replies.at(-1), dialogResumeReply);
  }
  const second = Math.floor(f.time / 1000);
  for (const time of [undefined, second - 1, second + 1, second - 120]) await f.send(text, {}, { time });
  await f.send(text, { messageId: '0' });
  assert.deepEqual(f.call(0).dialog.messages, []);
  assert.equal(f.call(1).state, 'pending');
  assert.equal(f.service.tasks.list().length, 0);
  await f.send(text, { messageId: 'same-command' });
  assert.equal(f.replies.at(-1), dialogResumeReply);
  const count = f.replies.length;
  await f.send(text, { messageId: 'same-command' });
  assert.equal(f.replies.length, count);
  assert.equal(f.call(0).state, 'denied');
  assert.equal(f.call(1).state, 'ready');
  assert.ok(!f.all().includes(code) && !f.all().includes(regular.code));
});

test('owner resume: transactional handoff keeps the original deadline and excludes selections, tickets and local results', async t => {
  const f = fixture(t), oldGrant = await f.open();
  await f.send('接续对话 明早一起梳理计划');
  f.share();
  const dialog = f.write(0, '明天 10:00 提醒我整理材料');
  const ticket = dialog.messages.at(-1).cards[0].ticket;
  assert.ok(ticket);
  const old = f.call(0);
  const pending = f.call(1, resume);
  const text = command(pending.code);
  f.db.run("CREATE TEMP TRIGGER no_receipt BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'not committed'); END");
  await assert.rejects(f.send(text, { messageId: 'transfer' }), /not committed/);
  assert.equal(f.workspace.dialogActive(oldGrant), true);
  assert.equal(f.call(0).dialog.shared, old.dialog.shared);
  assert.equal(f.call(1).state, 'pending');
  f.db.run('DROP TRIGGER no_receipt');
  await f.send(text, { messageId: 'transfer' });
  const row = f.row();
  assert.equal(f.workspace.dialogActive(oldGrant), false);
  assert.equal(f.workspace.dialogActive(row.payload.dialogGrant), true);
  assert.equal(f.call(0).state, 'denied');
  assert.equal(f.call(0, resume).state, 'denied');
  assert.equal(f.workspace.dialogShared(), null);
  const fresh = f.call(1);
  assert.equal(fresh.until, old.until);
  assert.notEqual(fresh.dialog.revision, old.dialog.revision);
  assert.match(JSON.stringify(fresh.dialog), /明早一起梳理计划/);
  assert.doesNotMatch(JSON.stringify(fresh.dialog), /整理材料|ticket|shared/);
  f.call(1, { op: 'dialogDecide', accept: true, ticket, turn: 'a'.repeat(32) });
  assert.equal(f.service.tasks.list().length, 0);
  assert.doesNotMatch(f.all(), /明早一起梳理计划|整理材料|只在原页面/);
});

test('owner resume: queued original grant and share fail after switching, only the active page gets a receipt', async t => {
  const f = fixture(t);
  f.ready = false;
  await f.open();
  const original = f.row();
  f.share();
  f.time += 2000;
  await f.send('查看接续');
  const selected = f.row();
  assert.ok(selected.payload.dialogRef);
  const first = await f.transfer();
  const second = await f.transfer(2);
  assert.equal(f.replies.length, 0);
  f.ready = true;
  await f.outbox.drain(10);
  assert.deepEqual(f.replies, [dialogResumeReply]);
  for (const row of [original, selected, first]) assert.equal(f.outbox.get(row.id).state, 'dead');
  assert.equal(f.outbox.get(second.id).state, 'sent');
});

test('owner resume: do not reuse a challenge after a changed conversation, a revoke, an expiry or a restart', async t => {
  for (const change of ['edit', 'revoke', 'expired', 'owner', 'restart']) {
    const f = fixture(t);
    await f.open();
    const { code } = f.call(1, resume);
    if (change === 'edit') f.write(0, '原窗口又发了一条');
    if (change === 'revoke') await f.send('撤销对话');
    if (change === 'expired') f.time += 120000;
    if (change === 'owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (change === 'restart') f.restart();
    await f.send(command(code));
    assert.notEqual(f.replies.at(-1), dialogResumeReply, change);
    assert.notEqual(f.call(1).state, 'ready', change);
    assert.ok(!f.all().includes(code));
  }
});

test('owner resume: stale, revoked, disabled and restarted successes cannot leave the queue', async t => {
  for (const change of ['late', 'revoke', 'readonly', 'disabled', 'owner', 'restart', 'rollback']) {
    const f = fixture(t);
    await f.open();
    f.ready = false;
    const row = await f.transfer();
    assert.equal(row.state, 'pending');
    if (change === 'late') f.time = row.payload.dialogResume.stamp + 120000;
    if (change === 'revoke') await f.send('撤销对话');
    if (change === 'readonly') f.writable = false;
    if (change === 'disabled') f.toggle.enabled = false;
    if (change === 'owner') f.cfg.ownerQQ = '10002';
    if (change === 'restart') f.restart();
    if (change === 'rollback') f.time--;
    f.ready = true;
    if (change === 'rollback') {
      assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
    } else {
      await f.outbox.drain(5);
      assert.equal(f.outbox.get(row.id).state, 'dead', change);
    }
    assert.ok(!f.replies.includes(dialogResumeReply), change);
  }
});

test('owner resume: an altered receipt cannot become a plain message or use another active grant', async t => {
  const f = fixture(t);
  await f.open();
  f.ready = false;
  const original = await f.transfer();
  assert.equal(guardDelegationDelivery(f.service, original), dialogResumeReply);
  assert.throws(() => guardDelegationDelivery(null, original), { permanent: true });
  for (const mutate of [
    (p, row) => { row.key = 'private:10002'; },
    (p, row) => { row.dedupeKey = 'commitment-reply:' + '0'.repeat(64); },
    p => { delete p.dialogGrant; }, p => { delete p.dialogResume; },
    p => { p.dialogResume = null; }, p => { p.dialogResume.proof = 'f'.repeat(64); },
    p => { p.dialogResume.stamp--; }, p => { p.text = '普通回复'; }, p => { p.replyToMessageId = '1'; },
  ]) {
    const row = structuredClone(original);
    mutate(row.payload, row);
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
  }
  const replacement = await f.transfer(2);
  original.payload.dialogGrant = replacement.payload.dialogGrant;
  assert.throws(() => guardDelegationDelivery(f.service, original), { permanent: true });
});
