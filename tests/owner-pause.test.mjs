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

import { COMMITMENT_KIND } from '../runtime/kernel/commitments.js';
import { readPrivatePause } from '../runtime/kernel/workspace-pause.js';
import { readPrivateQuiet } from '../runtime/kernel/workspace-quiet.js';
import { readPrivateQuota } from '../runtime/kernel/workspace-quota.js';
import { quotaUsage } from '../runtime/kernel/notification-usage.js';

const privateOwner = 'owner:10001', session = 'private:10001';
const at = (hour, minute = 0, day = 16) => new Date(2026, 11, day, hour, minute).getTime();
const sample = (at, pulls) => ({ at, revision: 'gh-' + at, binding: 'a'.repeat(64),
  repos: [{ name: 'acme/demo', stars: 40, pulls, issues: 3, forks: 0 }] });
const read = { op: 'dialogRead' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-pause-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, notices: [],
    source: { commitments: { enabled: true, start: '01:00', end: '02:00' },
      life: { enabled: true, start: '23:30', end: '08:30' } }, ready: true, allowed: true, writable: true, replies: [],
    time: new Date(2026, 11, 16, 10, 0, 0, 490).getTime() };
  let sequence = 0;
  const next = () => (++sequence).toString(16).padStart(32, '0');
  const now = () => f.time;
  const clients = [createIdentity(), createIdentity()];
  f.worker = () => new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item) ?? payload.text;
      if (item.kind === 'commitment') {
        f.notices.push({ id: payload.commitment_id, body });
      } else f.replies.push(body);
      return { message_id: String(40000 + item.id) };
    } });
  f.restart = () => {
    f.outbox = f.worker();
    f.jobs = new JobQueue({ db, now });
    f.service = bindOwnerCommitments({ cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      notificationSource: () => f.source, github: () => f.github, available: () => f.allowed,
      workspaceWritable: () => f.writable, quietDelay: () => f.delay ?? 0, requireAuthorization: true });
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
  const settings = { pause: ['主动通知', 'paused'], quota: ['打扰预算', 'limit'], quiet: ['静默', 'rule'] };
  f.connect = async (name = 'pause') => {
    const request = f.call(1, { op: name + 'Connect' });
    assert.equal(request.state, 'pending');
    assert.equal(await f.send('授权' + settings[name][0] + ' ' + request.code), true);
    assert.equal(f.call(1, { op: name + 'Read' }).state, 'ready');
  };
  f.save = (value, name = 'pause') => {
    const { revision } = f.call(1, { op: name + 'Read' });
    const result = f.call(1, { op: name + 'Save', revision, turn: next(), [settings[name][1]]: value });
    assert.equal(result.outcome, value === null ? 'deleted' : 'saved');
    if (name === 'pause') assert.equal(readPrivatePause(db, privateOwner, session), value);
  };
  f.schedule = async text => {
    assert.equal(await f.send(text), true);
    const code = /确认委托 (\d{6})/.exec(f.replies.at(-1))?.[1];
    assert.ok(code, f.replies.at(-1));
    f.time += 2000;
    assert.equal(await f.send('确认委托 ' + code), true);
    const [task] = f.service.tasks.list();
    assert.ok(task, f.replies.at(-1));
    return task;
  };
  f.create = (due, kind = COMMITMENT_KIND.OPTIONAL_FOLLOWUP) => {
    const result = f.service.tasks.create({ owner: privateOwner, target_session: session,
      source_event_id: next(), kind, notification_budget: { optionalCarePerDay: 99 }, goal: '合成待办', next_check_at: due,
      authorization: { explicit: true, granted_by: 'user', source: 'user_request',
        scope: 'this_item', allow_optional_care: true } });
    assert.equal(result.created, true);
    return result.commitment;
  };
  f.rows = () => db.all("SELECT id FROM outbox WHERE kind='commitment'").map(({ id }) => f.outbox.get(id));
  f.run = async time => { f.time = time; await f.jobs.runDue(10); };
  f.usage = () => quotaUsage(db, privateOwner, session, f.time);
  f.count = (used, reserved) => {
    const usage = f.usage();
    assert.deepEqual([usage?.used, usage?.reserved], [used, reserved]);
  };
  return f;
}

test('manual status and guidance stay local in private QQ and DSH, including copied commands and answers', async t => {
  const f = fixture(t);
  assert.equal(await f.send('主动通知', { kind: 'group' }), false);
  assert.equal(await f.send('主动通知状态', {}, { user_id: '10002' }), false);
  await f.send('主动通知');
  assert.match(f.replies.at(-1), /主动通知状态 · 未暂停/);
  await f.connect();
  f.save(true);
  await f.open();
  for (const text of ['主动通知状态', '查询主动通知', '主动通知暂停了吗？']) {
    assert.equal(notificationQuery.test(text), true);
    const result = f.ask(text);
    assert.ok(!result.inference);
    const message = result.dialog.messages.at(-1);
    assert.ok(message.text.length <= 500);
    assert.match(message.text, /主动通知状态 · 已暂停/);
    assert.match(message.text, /每日待办订阅.*项目关注委托.*可选关怀/);
    assert.match(message.text, /生活管家.*七类/);
    assert.match(message.text, /不影响显式提醒和手动查询/);
    await f.send(text);
    assert.equal(f.replies.at(-1), message.text);
  }
  const answer = f.replies.at(-1);
  assert.doesNotMatch(f.all(), /主动通知状态 · 已暂停/);
  for (const text of ['暂停主动通知', '请帮我恢复主动通知', '把主动通知关掉', '恢复主动服务']) {
    const result = f.ask(text);
    assert.ok(!result.inference);
    assert.match(result.dialog.messages.at(-1).text, /未更改.*系统设置.*连接主动通知/);
    await f.send(text);
    assert.match(f.replies.at(-1), /未更改.*系统设置.*连接主动通知/);
  }
  const line = answer.split('\n').find(value => value.startsWith('主动通知状态 · '));
  for (const text of [line, '授权主动通知 abcdefabcdef', '请说说撤销主动通知', '授 权\u200b主动。通知 abcdefabcdef']) {
    assert.equal(shareableDialogText(text), false);
    const result = f.ask(text);
    assert.ok(!result.inference);
    assert.doesNotMatch(JSON.stringify(result), /abcdefabcdef/);
  }
  await f.send('接续对话 ' + line);
  assert.deepEqual(f.context().history, []);
  assert.equal(readPrivatePause(f.db, privateOwner, session), true);
  f.ready = false;
  await f.send('主动通知状态');
  const queued = f.row();
  f.save(null);
  assert.throws(() => guardDelegationDelivery(f.service, queued));
});

test('pausing is independent of quiet hours, quota and management authorizations', async t => {
  const f = fixture(t);
  for (const key of ['pause', 'quota', 'quiet']) await f.connect(key);
  const quiet = { start: '10:00', end: '11:00' };
  f.save(1, 'quota');
  f.save(quiet, 'quiet');
  f.save(true);
  const optional = f.create(at(10, 1));
  const explicit = f.create(at(10, 1), COMMITMENT_KIND.EXPLICIT_REMINDER);
  await f.run(at(10, 1));
  assert.deepEqual(f.notices.map(item => item.id), [explicit.id]);
  assert.deepEqual(f.service.tasks.get(optional.id), optional);
  f.count(0, 0);
  f.save(null);
  assert.equal(readPrivateQuota(f.db, privateOwner, session), 1);
  assert.deepEqual(readPrivateQuiet(f.db, privateOwner, session), quiet);
  await f.run(at(10, 2));
  assert.equal(f.notices.length, 1);
  f.save(null, 'quiet');
  await f.run(at(10, 3));
  assert.equal(f.notices.at(-1).id, optional.id);
  f.count(1, 0);
  f.save(true);
  f.save(null);
  f.create(at(10, 4));
  await f.run(at(10, 4));
  assert.equal(f.notices.length, 2);
  f.count(1, 0);
  f.save(2, 'quota');
  await f.run(at(10, 5));
  assert.equal(f.notices.length, 3);
  f.count(2, 0);
});

test('queued digest does not consume this day until resumed, even after restart and management revocation', async t => {
  const f = fixture(t);
  await f.connect();
  const digest = await f.schedule('订阅待办 10:01 共 3 天');
  f.ready = false;
  await f.run(at(10, 1));
  const original = f.rows()[0];
  assert.equal(original.state, 'pending');
  f.save(true);
  f.ready = true;
  await f.send('撤销主动通知');
  assert.equal(f.call(1, { op: 'pauseRead' }).state, 'denied');
  f.restart();
  assert.equal(readPrivatePause(f.db, privateOwner, session), true);
  assert.equal(readPrivatePause(f.db, 'owner:10002', 'private:10002'), null);
  f.time = at(10, 2);
  await f.outbox.drain(10);
  assert.equal(f.rows()[0].attempts, 0);
  assert.equal(f.notices.length, 0);
  f.count(0, 0);
  await f.connect();
  f.save(null);
  f.time = at(10, 3);
  await f.outbox.drain(10);
  await f.jobs.runDue(10);
  assert.equal(f.rows()[0].id, original.id);
  assert.equal(f.notices.length, 1);
  assert.equal(f.service.tasks.get(digest.id).notification_budget.explicitRemindersSent, 1);
  f.count(1, 0);
});

test('a paused subscription holds its original schedule, skips missed days and stops at expiry', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(true);
  const digest = await f.schedule('订阅待办 10:01 共 3 天');
  await f.run(at(10, 1));
  assert.equal(f.rows().length, 0);
  assert.deepEqual(f.service.tasks.get(digest.id), digest);
  assert.equal(await f.jobs.runDueOnce(), 'idle');
  f.time = at(9, 0, 17);
  await f.connect();
  f.save(null);
  await f.run(f.time);
  assert.equal(f.notices.length, 0);
  await f.run(at(10, 1, 17));
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].body, /2026-12-17/);
  await f.connect();
  f.save(true);
  await f.run(at(10, 1, 18));
  await f.run(digest.expires_at);
  assert.equal(f.service.tasks.get(digest.id).status, 'expired');
  await f.connect();
  f.save(null);
  await f.run(digest.expires_at + 60000);
  assert.equal(f.notices.length, 1);
  assert.equal(await f.jobs.runDueOnce(), 'idle');
});

test('paused project observations resume with the freshest authorized value, never with a revoked source', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(true);
  f.github = sample(f.time, 4);
  const watch = await f.schedule('帮我盯着 GitHub acme/demo 的 PR 数变化，到明天 18:00，最多提醒 2 次');
  f.github = sample(at(10, 6), 5);
  await f.run(at(10, 6));
  assert.deepEqual(f.service.tasks.get(watch.id), watch);
  assert.equal(f.rows().length, 0);
  f.save(null);
  f.github = sample(at(10, 7), 7);
  await f.run(at(10, 7));
  assert.match(f.notices[0].body, /4 → 7/);
  f.save(true);
  f.github = { revoked: true };
  await f.run(at(10, 13));
  assert.equal(f.service.tasks.get(watch.id).status, 'blocked');
  f.save(null);
  await f.run(at(10, 14));
  assert.equal(f.notices.length, 1);
});

test('damaged pause data defers only proactive notices, including one already queued', async t => {
  const f = fixture(t);
  await f.connect();
  f.ready = false;
  f.create(at(10, 1));
  await f.run(at(10, 1));
  f.save(true);
  assert.equal(f.db.run("UPDATE meta SET value='broken' WHERE key GLOB 'whale-pause:*'").changes, 1);
  assert.equal(readPrivatePause(f.db, privateOwner, session), undefined);
  f.ready = true;
  f.time = at(10, 2);
  await f.outbox.drain(10);
  assert.equal(f.rows()[0].state, 'pending');
  assert.equal(f.rows()[0].nextAttemptAt, f.time + 60000);
  const explicit = f.create(at(10, 3), COMMITMENT_KIND.EXPLICIT_REMINDER);
  const optional = f.create(at(10, 3));
  await f.run(at(10, 3));
  assert.deepEqual(f.notices.map(item => item.id), [explicit.id]);
  assert.deepEqual(f.service.tasks.get(optional.id), optional);
  await f.send('主动通知状态');
  assert.match(f.replies.at(-1), /主动通知状态 · 暂时无法核对/);
  f.count(0, 0);
});

test('sent receipts settle after a pause, while a revoked pending item cannot be revived', async t => {
  const f = fixture(t);
  await f.connect();
  const done = f.create(at(10, 1));
  const send = f.service.tasks.notify;
  f.service.tasks.notify = async payload => {
    await send(payload);
    throw new Error('synthetic interruption after delivery');
  };
  await f.run(at(10, 1));
  assert.equal(f.rows()[0].state, 'sent');
  f.save(true);
  f.restart();
  const pending = f.create(at(10, 10));
  await f.run(at(10, 11));
  assert.equal(f.service.tasks.get(done.id).status, 'waiting_user');
  assert.equal(f.service.tasks.cancel(pending.id).ok, true);
  await f.connect();
  f.save(null);
  await f.run(at(10, 12));
  assert.equal(f.notices.length, 1);
  f.count(1, 0);
});
