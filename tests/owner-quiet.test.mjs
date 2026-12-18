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
import { readPrivateQuiet } from '../runtime/kernel/workspace-quiet.js';

const allDay = { start: '05:20', end: '05:20' };
const hour = { start: '09:10', end: '11:15' };
const privateOwner = 'owner:10001', session = 'private:10001';
const at = (hour, minute = 0, day = 16) => new Date(2026, 11, day, hour, minute).getTime();
const sample = (at, pulls) => ({ at, revision: 'gh-' + at, binding: 'a'.repeat(64),
  repos: [{ name: 'acme/demo', stars: 40, pulls, issues: 3, forks: 0 }] });
const read = { op: 'dialogRead' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-quiet-'));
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
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item) ?? payload.text;
      if (item.kind === 'commitment') f.notices.push({ id: payload.commitment_id, body });
      else f.replies.push(body);
      return { message_id: String(40000 + item.id) };
    } });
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
  f.connect = async () => {
    const request = f.call(1, { op: 'quietConnect' });
    assert.equal(request.state, 'pending');
    assert.equal(await f.send('授权静默 ' + request.code), true);
    assert.equal(f.call(1, { op: 'quietRead' }).state, 'ready');
  };
  f.save = rule => {
    const { revision } = f.call(1, { op: 'quietRead' });
    const result = f.call(1, { op: 'quietSave', revision, turn: next(), rule });
    assert.equal(result.outcome, rule ? 'saved' : 'deleted');
    assert.deepEqual(readPrivateQuiet(db, privateOwner, session), rule);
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
      source_event_id: next(), kind, goal: '合成待办', next_check_at: due,
      authorization: { explicit: true, granted_by: 'user', source: 'user_request',
        scope: 'this_item', allow_optional_care: true } });
    assert.equal(result.created, true);
    return result.commitment;
  };
  f.rows = () => db.all("SELECT id FROM outbox WHERE kind='commitment'").map(({ id }) => f.outbox.get(id));
  f.run = async time => { f.time = time; await f.jobs.runDue(10); };
  return f;
}

test('private quiet hours survive edit revocation and restart, and remain owner-specific', async t => {
  const f = fixture(t);
  assert.equal(notificationQuery.test('私人安静时段'), true);
  await f.send('私人安静时段');
  assert.match(f.replies.at(-1), /私人安静时段 · 未设置/);
  await f.connect();
  f.save(hour);
  await f.send('撤销静默');
  assert.equal(f.call(1, { op: 'quietRead' }).state, 'denied');
  await f.task();
  assert.deepEqual(Object.keys(f.today().notificationPolicy).sort(), ['at', 'commitments', 'life', 'until']);
  f.restart();
  await f.send('通知设置');
  assert.match(f.replies.at(-1), /私人安静时段 · 09:10 至 11:15，当前静默/);
  assert.doesNotMatch(f.all(), /09:10|11:15/);
  assert.equal(readPrivateQuiet(f.db, 'owner:10002', 'private:10002'), null);
  assert.throws(() => readPrivateQuiet(f.db, 'owner:10001', 'private:10002'));
  await f.connect();
  f.cfg.ownerQQ = '10002';
  f.service.summary();
  f.cfg.ownerQQ = '10001';
  assert.equal(f.call(1, { op: 'quietRead' }).state, 'denied');
});

test('quiet setting commands and pasted answers stay off the model, clipboard handoff and history', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(allDay);
  await f.open();
  const reply = f.ask('私人安静时段');
  assert.ok(!reply.inference);
  const body = reply.dialog.messages.at(-1).text;
  assert.match(body, /私人安静时段 · 全天静默，起止均为 05:20/);
  assert.match(body, /手动查询不受上述静默设置限制/);
  await f.send('静默时段');
  assert.equal(f.replies.at(-1), body);
  for (const text of [body, body.split('\n')[3], '授权静默 abcdefabcdef', '请说明撤销静默流程', '授 权\u200b静。默 abcdefabcdef']) {
    assert.equal(shareableDialogText(text), false);
    const result = f.ask(text);
    assert.ok(!result.inference);
    assert.ok(!result.dialog.messages.at(-1).shareId);
    assert.doesNotMatch(JSON.stringify(result), /abcdefabcdef/);
  }
  await f.send('接续对话 私人安静时段 · 05:20 至 05:45');
  await f.send('接续对话 授权静默 abcdefabcdef');
  assert.deepEqual(f.context().history, []);
  const guide = f.ask('清除私人安静时段');
  assert.match(guide.dialog.messages.at(-1).text, /未更改.*系统设置/);
  assert.deepEqual(readPrivateQuiet(f.db, privateOwner, session), allDay);
});

test('queued settings answers cannot cross a private rule change or its next boundary', async t => {
  const f = fixture(t);
  await f.connect();
  f.save({ start: '10:01', end: '15:00' });
  f.ready = false;
  f.time = at(10, 1) - 1500;
  await f.send('静默时段');
  const row = f.row();
  assert.equal(row.payload.notificationRef.until, at(10, 1));
  assert.match(guardDelegationDelivery(f.service, row), /私人安静时段 · 10:01 至 15:00，当前不在/);
  f.time += 1500;
  assert.throws(() => guardDelegationDelivery(f.service, row));
  await f.send('通知设置');
  const second = f.row();
  f.save(hour);
  assert.throws(() => guardDelegationDelivery(f.service, second));
});

test('all-day private quiet holds only optional follow-ups, leaves explicit reminders and the schedule intact', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(allDay);
  const optional = f.create(at(10, 1));
  const explicit = f.create(at(10, 1), COMMITMENT_KIND.EXPLICIT_REMINDER);
  await f.run(at(10, 1));
  assert.deepEqual(f.notices.map(n => n.id), [explicit.id]);
  assert.equal(f.rows().length, 1);
  assert.deepEqual(f.service.tasks.get(optional.id), optional);
  f.save(null);
  f.delay = 60000;
  await f.run(at(10, 2));
  assert.equal(f.notices.length, 1);
  f.delay = 0;
  f.time = at(10, 3);
  await f.outbox.drain(10);
  await f.jobs.runDue(10);
  assert.deepEqual(f.notices.map(n => n.id), [explicit.id, optional.id]);
  assert.equal(f.service.tasks.get(optional.id).status, 'waiting_user');
});

test('a newly set private rule delays queued digest before its daily lock and never catches up yesterday', async t => {
  const f = fixture(t);
  await f.connect();
  const digest = await f.schedule('订阅待办 10:01 共 3 天');
  f.ready = false;
  await f.run(at(10, 1));
  assert.equal(f.rows()[0].state, 'pending');
  f.save(allDay);
  f.ready = true;
  f.time = at(10, 2);
  await f.outbox.drain(10);
  assert.equal(f.rows()[0].state, 'pending');
  assert.equal(f.notices.length, 0);
  f.restart();
  f.time = at(9, 58, 17);
  await f.connect();
  f.save(null);
  await f.outbox.drain(10);
  assert.equal(f.notices.length, 0);
  f.time = at(10, 1, 17);
  await f.outbox.drain(10);
  await f.jobs.runDue(10);
  assert.equal(f.notices.length, 1);
  const current = f.service.tasks.get(digest.id);
  assert.equal(current.notification_budget.explicitRemindersSent, 1);
  assert.equal(current.next_check_at, at(10, 1, 18));
  await f.run(at(12, 0, 17));
  assert.equal(f.notices.length, 1);
});

test('a blocked digest can send once on the same day after clearing the quiet rule', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(hour);
  const digest = await f.schedule('订阅待办 10:01 共 3 天');
  await f.run(at(10, 1));
  assert.equal(f.rows().length, 0);
  assert.deepEqual(f.service.tasks.get(digest.id), digest);
  f.save(null);
  f.ready = false;
  await f.run(at(10, 2));
  assert.equal(f.rows()[0].state, 'pending');
  f.save(allDay);
  f.ready = true;
  f.time = at(10, 3);
  await f.outbox.drain(10);
  assert.equal(f.rows()[0].state, 'pending');
  f.save(null);
  f.time = at(10, 4);
  await f.outbox.drain(10);
  await f.jobs.runDue(10);
  assert.equal(f.notices.length, 1);
  assert.equal(f.service.tasks.get(digest.id).notification_budget.explicitRemindersSent, 1);
});

test('a quiet boundary crossed while counting a digest holds the same unclaimed delivery', async t => {
  const f = fixture(t);
  await f.connect();
  f.save({ start: '10:02', end: '10:03' });
  await f.schedule('订阅待办 10:01 共 2 天');
  const tasks = f.service.tasks, list = tasks.list.bind(tasks);
  tasks.list = () => {
    const rows = list();
    f.time = at(10, 2);
    return rows;
  };
  await f.run(at(10, 2) - 1);
  tasks.list = list;
  assert.equal(f.notices.length, 0);
  assert.equal(f.rows()[0].state, 'pending');
  f.time = at(10, 3);
  await f.outbox.drain(10);
  assert.equal(f.notices.length, 1);
  assert.equal(f.rows().length, 1);
});

test('an uninterrupted all-day rule reaches expiry without consuming attempts or polling an expired digest', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(allDay);
  const digest = await f.schedule('订阅待办 10:01 共 2 天');
  for (const time of [at(10, 1), at(10, 2), at(0, 1, 17), at(10, 1, 17), digest.expires_at - 2000]) {
    await f.run(time);
    const row = f.jobs.latestByDedupePrefix('commitment:' + digest.id + ':');
    assert.equal(row.attempts, 0);
    assert.equal(row.state, 'pending');
    assert.ok(row.runAfter > time && row.runAfter <= digest.expires_at);
    assert.equal(await f.jobs.runDueOnce(), 'idle');
  }
  await f.run(digest.expires_at);
  assert.equal(f.service.tasks.get(digest.id).status, 'expired');
  assert.equal(f.rows().length, 0);
  assert.equal(await f.jobs.runDueOnce(), 'idle');
});

test('project watch defers a changed sample and rechecks the latest value without spending its budget', async t => {
  const f = fixture(t);
  f.github = sample(f.time, 4);
  await f.connect();
  f.save(hour);
  const watch = await f.schedule('帮我盯着 GitHub acme/demo 的 PR 数变化，到明天 18:00，最多提醒 2 次');
  f.github = sample(at(10, 6), 6);
  await f.run(at(10, 6));
  assert.equal(f.rows().length, 0);
  assert.deepEqual(f.service.tasks.get(watch.id), watch);
  f.github = sample(at(10, 7), 7);
  f.save(null);
  await f.run(at(10, 7));
  assert.match(f.notices[0].body, /4 → 7/);
  assert.equal(f.service.tasks.get(watch.id).notification_budget.explicitRemindersSent, 1);
});

test('damaged saved rule holds new and queued optional notifications, without blocking explicit delivery', async t => {
  const f = fixture(t);
  await f.connect();
  f.save({ start: '23:00', end: '04:30' });
  f.create(at(10, 1));
  f.ready = false;
  await f.run(at(10, 1));
  const row = f.rows()[0];
  assert.equal(row.state, 'pending');
  assert.equal(f.db.run("UPDATE meta SET value='broken' WHERE key GLOB 'whale-quiet:*'").changes, 1);
  assert.throws(() => guardDelegationDelivery(f.service, row), error => error.holdMs === 60000);
  f.ready = true;
  await f.send('静默时段');
  assert.match(f.replies.at(-1), /私人安静时段 · 暂时无法核对/);
  const optional = f.create(at(10, 2));
  const explicit = f.create(at(10, 2), COMMITMENT_KIND.EXPLICIT_REMINDER);
  await f.run(at(10, 2));
  assert.deepEqual(f.service.tasks.get(optional.id), optional);
  assert.deepEqual(f.notices.map(n => n.id), [explicit.id]);
});

test('an already sent optional notification settles despite a newly active quiet rule after restart', async t => {
  const f = fixture(t);
  await f.connect();
  const task = f.create(at(10, 1));
  const send = f.service.tasks.notify;
  f.service.tasks.notify = async payload => {
    await send(payload);
    throw new Error('synthetic interruption after receipt');
  };
  await f.run(at(10, 1));
  assert.equal(f.rows()[0].state, 'sent');
  f.save(allDay);
  f.restart();
  await f.run(at(10, 11));
  const settled = f.service.tasks.get(task.id);
  assert.equal(settled.status, 'waiting_user');
  assert.equal(settled.last_notified_at, at(10, 1));
  assert.equal(f.notices.length, 1);
});
