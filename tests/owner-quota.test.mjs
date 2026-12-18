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
import { readPrivateQuota } from '../runtime/kernel/workspace-quota.js';
import { quotaUsage } from '../runtime/kernel/notification-usage.js';

const privateOwner = 'owner:10001', session = 'private:10001';
const at = (hour, minute = 0, day = 16) => new Date(2026, 11, day, hour, minute).getTime();
const sample = (at, pulls) => ({ at, revision: 'gh-' + at, binding: 'a'.repeat(64),
  repos: [{ name: 'acme/demo', stars: 40, pulls, issues: 3, forks: 0 }] });
const read = { op: 'dialogRead' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-owner-quota-'));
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
        await f.onDelivery?.(item);
        f.notices.push({ id: payload.commitment_id, body });
        if (f.noReceipt) return {};
      }
      else f.replies.push(body);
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
  f.connect = async () => {
    const request = f.call(1, { op: 'quotaConnect' });
    assert.equal(request.state, 'pending');
    assert.equal(await f.send('授权打扰预算 ' + request.code), true);
    assert.equal(f.call(1, { op: 'quotaRead' }).state, 'ready');
  };
  f.save = limit => {
    const { revision } = f.call(1, { op: 'quotaRead' });
    const result = f.call(1, { op: 'quotaSave', revision, turn: next(), limit });
    assert.equal(result.outcome, limit === null ? 'deleted' : 'saved');
    assert.deepEqual(readPrivateQuota(db, privateOwner, session), limit);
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

test('quota queries and editing guidance remain local and do not disclose owner data in the queue or history', async t => {
  const f = fixture(t);
  assert.equal(await f.send('打扰预算', { kind: 'group' }), false);
  assert.equal(await f.send('每日打扰预算', {}, { user_id: '10002' }), false);
  await f.connect();
  f.save(2);
  await f.open();
  for (const command of ['打扰预算', '查询打扰预算', '今天的打扰预算还剩多少？', '每日打扰预算']) {
    assert.equal(notificationQuery.test(command), true);
    const result = f.ask(command);
    assert.ok(!result.inference);
    assert.match(result.dialog.messages.at(-1).text, /每日打扰预算 · 2026-12-16，限额 2 条，已送达 0 条，待核对 0 条/);
  }
  await f.send('通知设置');
  const answer = f.replies.at(-1);
  assert.match(answer, /每日打扰预算 · .*限额 2 条/);
  assert.doesNotMatch(f.all(), /限额 2 条|已送达 0 条/);
  const status = answer.split('\n').find(line => line.startsWith('每日打扰预算'));
  for (const text of [status, '授权打扰预算 abcdefabcdef', '请核对撤销打扰预算', '授 权\u200b打扰。预算 abcdefabcdef']) {
    assert.equal(shareableDialogText(text), false);
    const result = f.ask(text);
    assert.ok(!result.inference);
    assert.ok(!result.dialog.messages.at(-1).shareId);
    assert.doesNotMatch(JSON.stringify(result), /abcdefabcdef/);
  }
  await f.send('接续对话 ' + status);
  assert.match(f.ask('把打扰预算改为0').dialog.messages.at(-1).text, /未更改.*系统设置/);
  assert.equal(readPrivateQuota(f.db, privateOwner, session), 2);
  assert.deepEqual(f.context().history, []);
  f.ready = false;
  await f.send('打扰预算');
  const stale = f.row();
  f.save(1);
  assert.throws(() => guardDelegationDelivery(f.service, stale));
});

test('zero pauses new proactive sends, with explicit reminders and manual queries exempt', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(0);
  const blocked = f.create(at(10, 1));
  const explicit = f.create(at(10, 1), COMMITMENT_KIND.EXPLICIT_REMINDER);
  await f.run(at(10, 1));
  assert.deepEqual(f.notices.map(n => n.id), [explicit.id]);
  assert.deepEqual(f.service.tasks.get(blocked.id), blocked);
  f.count(0, 0);
  await f.send('打扰预算');
  assert.match(f.replies.at(-1), /限额 0 条，已暂停/);
  f.save(1);
  await f.run(at(10, 2));
  assert.equal(f.notices.at(-1).id, blocked.id);
  f.count(1, 0);
  assert.deepEqual(f.call(1, { op: 'quotaRead' }).usage, f.usage());
  f.save(null);
  f.count(1, 0);
  f.save(1);
  await f.send('撤销打扰预算');
  f.restart();
  assert.equal(f.call(1, { op: 'quotaRead' }).state, 'denied');
  const later = f.create(at(11));
  await f.run(at(11));
  assert.equal(f.rows().length, 2);
  assert.deepEqual(f.service.tasks.get(later.id), later);
  assert.equal(quotaUsage(f.db, 'owner:10002', 'private:10002', f.time).used, 0);
  assert.equal(quotaUsage(f.db, 'owner:10002', session, f.time), null);
  assert.equal(f.usage().until, at(0, 0, 17));
  await f.run(at(0, 0, 17));
  assert.equal(f.notices.at(-1).id, later.id);
  assert.equal(f.usage().day, '2026-12-17');
  f.count(1, 0);
});

test('digest and optional follow-up share the budget without claiming a held digest day', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  const digest = await f.schedule('订阅待办 10:01 共 3 天');
  f.create(at(10, 2));
  f.ready = false;
  await f.run(at(10, 2));
  assert.equal(f.rows().length, 2);
  f.count(0, 0);
  f.save(0);
  f.ready = true;
  f.time = at(10, 3);
  await f.outbox.drain(10);
  assert.equal(f.notices.length, 0);
  assert.ok(f.rows().every(row => row.state === 'pending' && row.attempts === 0));
  f.save(1);
  f.time = at(10, 4);
  await f.outbox.drain(10);
  await f.jobs.runDue(10);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].id, digest.id);
  assert.equal(f.service.tasks.get(digest.id).notification_budget.explicitRemindersSent, 1);
  f.count(1, 0);
  f.save(2);
  f.time = at(10, 5);
  await f.outbox.drain(10);
  await f.jobs.runDue(10);
  f.count(2, 0);
  assert.equal(f.rows().length, 2);
});

test('project watch leaves an over-budget observation untouched, then reports the freshest change', async t => {
  const f = fixture(t);
  f.github = sample(f.time, 4);
  await f.connect();
  f.save(1);
  const watch = await f.schedule('帮我盯着 GitHub acme/demo 的 PR 数变化，到明天 18:00，最多提醒 2 次');
  f.create(at(10, 1));
  await f.run(at(10, 1));
  const baseline = f.service.tasks.get(watch.id);
  f.github = sample(at(10, 6), 6);
  await f.run(at(10, 6));
  assert.deepEqual(f.service.tasks.get(watch.id), baseline);
  f.count(1, 0);
  f.save(null);
  f.github = sample(at(10, 7), 7);
  await f.run(at(10, 7));
  assert.match(f.notices.at(-1).body, /4 → 7/);
  f.count(2, 0);
});

test('a concurrent outbox worker cannot take the last slot while transport is unresolved', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  f.create(at(10, 1));
  f.create(at(10, 2));
  f.ready = false;
  await f.run(at(10, 2));
  f.ready = true;
  let calls = 0;
  f.onDelivery = async () => {
    if (++calls !== 1) throw Error('second transport unexpectedly reached');
    f.count(0, 1);
    await f.worker().drain(1);
    assert.deepEqual(f.rows().map(row => row.state), ['sending', 'pending']);
    const gap = f.rows()[1].nextAttemptAt - f.time;
    assert.ok(gap >= 1000 && gap < 5000);
    f.count(0, 1);
  };
  await f.outbox.drain(1);
  assert.equal(calls, 1);
  assert.equal(f.notices.length, 1);
  f.count(1, 0);
  f.restart();
  f.time += 70000;
  await f.outbox.drain(10);
  f.count(1, 0);
  assert.equal(f.notices.length, 1);
});

test('positive rejection and retry do not consume extra notification slots', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  f.onDelivery = () => { throw new Error('synthetic rejection'); };
  f.create(at(10, 1));
  await f.run(at(10, 1));
  f.count(0, 0);
  assert.equal(f.rows()[0].state, 'pending');
  f.onDelivery = null;
  f.time += 60000;
  await f.outbox.drain(10);
  f.count(1, 0);
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].attempts, 2);
});

test('uncertain transport reserves a slot across restart and operator discard, without changing its day', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  f.onDelivery = () => { throw Object.assign(new Error('uncertain'), { code: 'OUTBOX_TIMEOUT' }); };
  f.create(at(10, 1));
  await f.run(at(10, 1));
  const row = f.rows()[0];
  assert.equal(row.state, 'uncertain');
  f.count(0, 1);
  f.restart();
  assert.equal(f.outbox.retry(row.id), false);
  f.time = at(13);
  assert.equal(f.outbox.discard(row.id), true);
  assert.equal(f.rows()[0].updatedAt, row.updatedAt);
  f.count(0, 1);
  f.onDelivery = null;
  const waiting = f.create(at(14));
  await f.run(at(14));
  assert.equal(f.notices.length, 0);
  assert.equal(f.jobs.latestByDedupePrefix('commitment:' + waiting.id + ':').runAfter, f.time + 60000);
  f.time = at(0, 0, 17);
  f.count(0, 0);
});

test('a queued send facing a long-lived unresolved receipt waits a full minute before and after discard', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  f.ready = false;
  f.create(at(10, 1));
  f.create(at(10, 2));
  await f.run(at(10, 2));
  f.onDelivery = () => { throw Object.assign(new Error('uncertain'), { code: 'OUTBOX_TIMEOUT' }); };
  f.ready = true;
  await f.outbox.drain(10);
  const [uncertain, waiting] = f.rows();
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(waiting.state, 'pending');
  assert.equal(waiting.nextAttemptAt, f.time + 60000);
  assert.equal(f.outbox.discard(uncertain.id), true);
  f.time += 60000;
  await f.outbox.drain(10);
  assert.equal(f.rows()[1].nextAttemptAt, f.time + 60000);
  assert.deepEqual(Object.keys(f.usage()).sort(), ['at', 'day', 'reserved', 'until', 'used']);
});

test('missing gateway id stays reserved and malformed quota fails closed only for proactive sends', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(2);
  f.noReceipt = true;
  f.create(at(10, 1));
  await f.run(at(10, 1));
  f.count(0, 1);
  f.noReceipt = false;
  assert.equal(f.db.run("UPDATE meta SET value='broken' WHERE key GLOB 'whale-quota:*'").changes, 1);
  const blocked = f.create(at(10, 2));
  const explicit = f.create(at(10, 2), COMMITMENT_KIND.EXPLICIT_REMINDER);
  await f.run(at(10, 2));
  assert.equal(f.notices.at(-1).id, explicit.id);
  assert.deepEqual(f.service.tasks.get(blocked.id), blocked);
  await f.send('打扰预算');
  assert.match(f.replies.at(-1), /每日打扰预算 · 暂时无法核对/);
  f.count(0, 1);
});

test('digest calculation crossing midnight keeps the original item pending until the new day’s scheduled time', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  await f.schedule('订阅待办 10:01 共 3 天');
  const tasks = f.service.tasks, list = tasks.list.bind(tasks);
  tasks.list = () => {
    const rows = list();
    f.time = at(0, 0, 17);
    return rows;
  };
  await f.run(at(0, 0, 17) - 1);
  tasks.list = list;
  assert.equal(f.rows()[0].state, 'pending');
  assert.equal(f.rows()[0].attempts, 0);
  f.count(0, 0);
  f.time = at(0, 1, 17);
  await f.outbox.drain(10);
  assert.equal(f.notices.length, 0);
  f.time = at(10, 1, 17);
  await f.outbox.drain(10);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].body, /2026-12-17/);
  f.count(1, 0);
});

test('a request in flight over midnight protects the day of actual delivery', async t => {
  const f = fixture(t);
  await f.connect();
  f.save(1);
  f.create(at(23, 59));
  f.onDelivery = () => {
    f.count(0, 1);
    f.time = at(0, 0, 17);
    f.count(0, 1);
  };
  await f.run(at(23, 59));
  f.count(1, 0);
  assert.equal(f.usage().day, '2026-12-17');
});
