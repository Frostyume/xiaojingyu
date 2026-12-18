import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, todayBriefQuery } from '../runtime/kernel/owner-commitments.js';

const ask = '今日简报';
const at = (day, hour, minute = 0) => new Date(2026, 11, 15 + day, hour, minute).getTime();

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const toggle = { enabled: true };
  const f = {
    db, cfg: { ownerQQ: '10001', simulation: { commitments: toggle } }, toggle, time: at(0, 8),
    ready: true, allowed: true, writable: true, replies: [], reads: 0,
    calendar: { revision: 'PRIVATE-SOURCE', at: at(0, 7, 45), coverage: { from: at(0, 0), until: at(2, 0) },
      intervals: [{ start: at(0, 8, 26), end: at(0, 8, 33), title: '机密会议', address: 'private@example.invalid',
        url: 'https://example.invalid/private' }] },
  };
  const now = () => f.time;
  let sequence = 0;
  f.restart = () => {
    f.jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item);
      f.replies.push(body ?? payload.text);
      return { message_id: String(90000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      available: () => f.allowed, workspaceWritable: () => f.writable, quietDelay: () => 0, quietHours: { enabled: false },
      calendar() { f.reads++; if (f.fail) throw new Error('sensitive fixture error'); return f.calendar; },
    });
  };
  f.restart();
  f.send = (text, changes = {}, extra = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'in-' + ++sequence,
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...extra },
    ...changes,
  });
  f.list = () => f.service.tasks.list();
  f.last = () => f.replies.at(-1);
  f.row = () => f.outbox.get(db.get('SELECT MAX(id) AS id FROM outbox').id);
  f.seed = async () => {
    for (const [minute, name] of [[15, '校对资料'], [30, '修改摘要'], [45, '核实收据'], [60, '补交报告']]) {
      await f.send('委托 ' + minute + '分钟后 ' + name);
    }
  };
  return f;
}

const secrets = /机密会议|private@example|https?:|PRIVATE-SOURCE|sensitive fixture error/;
const pick = '第二项是什么？';

test('owner brief: original owner event only, mixed intents and stale or malformed messages never read a calendar', async t => {
  const f = fixture(t);
  for (const text of [ask, '今天的简报', '今天有什么要紧事？', '给我一份今日简报']) {
    assert.equal(todayBriefQuery.test(text), true);
  }
  for (const text of ['今天有空吗？', '简报', '今日待办', '查看第二项', '今日简报发到群里']) {
    assert.equal(todayBriefQuery.test(text), false);
  }
  assert.equal(await f.send('今天有什么要紧事？发给别人'), false);
  assert.equal(await f.send(pick), false);
  for (const changes of [{ key: 'private:10002' }, { kind: 'group' }, { messageId: null }]) {
    assert.equal(await f.send(ask, changes), false);
  }
  for (const event of [{ group_id: '42' }, { message_type: 'group' }, { user_id: '10002' },
    { message: [{ type: 'reply' }, { type: 'text', data: { text: ask } }] }]) {
    assert.equal(await f.send(ask, {}, event), false);
  }
  const second = f.time / 1000;
  for (const time of [undefined, 0, second + 1, second - 300]) {
    assert.equal(await f.send(ask, {}, { time }), true);
    assert.match(f.last(), /重新发送/);
  }
  for (const [object, prop] of [[f, 'allowed'], [f, 'writable'], [f.toggle, 'enabled']]) {
    object[prop] = false;
    assert.equal(await f.send(ask), true);
    assert.match(f.last(), /不可用/);
    object[prop] = true;
  }
  assert.equal(f.reads, 0);
  assert.equal(await f.send('今天有什么要紧事？'), true);
  assert.match(f.last(), /^今日简报 · 2026-12-15\n待办共 0 项/);
});

test('owner brief: three displayed entries, conflict counts only, duplicate event and missing calendar', async t => {
  const f = fixture(t);
  await f.seed();
  const before = f.list();
  const same = { messageId: 'brief-id' };
  await f.send(ask, same);
  const first = f.row();
  assert.equal(first.state, 'sent');
  assert.equal((f.last().match(/^查询 c_[a-f0-9]{16}$/gm) || []).length, 3);
  assert.match(f.last(), /待办共 4 项/);
  assert.match(f.last(), /提醒冲突 1 项/);
  assert.match(f.last(), /校对资料[\s\S]*修改摘要[\s\S]*核实收据/);
  assert.doesNotMatch(f.last(), /补交报告/);
  assert.doesNotMatch(JSON.stringify(first.payload), secrets);
  assert.deepEqual(f.list(), before);
  await f.send(ask, same);
  assert.equal(f.row().id, first.id);
  f.restart();
  f.time += 2000;
  await f.send(pick);
  assert.match(f.last(), /^第 2 项\n/);
  assert.match(f.last(), /修改摘要/);
  await f.send('查看第四项');
  assert.match(f.last(), /重新.*今日简报/);
  f.fail = true;
  await f.send(ask);
  assert.match(f.last(), /缺少有效.*日历快照/);
  assert.match(f.last(), /待办共 4 项/);
  assert.doesNotMatch(f.last(), secrets);
});

test('owner brief: latest actual list controls follow-ups across same-second, reordered and missing receipts', async t => {
  const f = fixture(t);
  await f.seed();
  await f.send('今日待办');
  f.time += 2000;
  await f.send(ask);
  const brief = f.row();
  await f.send(pick);
  assert.match(f.last(), /重新.*今日简报/);
  f.time += 2000;
  await f.send(pick);
  assert.match(f.last(), /修改摘要/);
  await f.send('今日待办');
  const regular = f.row();
  f.time += 2000;
  await f.send('查看第四项');
  assert.match(f.last(), /补交报告/);
  f.db.run('UPDATE outbox SET sent_at=?, updated_at=? WHERE id=?', regular.sentAt + 1, regular.sentAt + 1, brief.id);
  await f.send(pick);
  assert.match(f.last(), /重新.*今日待办/);
  f.ready = false;
  await f.send(ask);
  const newer = f.row();
  f.time += 2000;
  f.ready = true;
  await f.send(pick);
  assert.match(f.last(), /重新.*今日简报/);
  await f.send('今日待办');
  await f.outbox.drain(5);
  assert.equal(f.outbox.get(newer.id).state, 'dead');
  f.time += 2000;
  await f.send('查看第四项');
  assert.match(f.last(), /补交报告/);
});

test('owner brief: new source, window, owner, authorization or schedule block queued lists and details', async t => {
  for (const mode of ['list', 'detail']) for (const change of ['fresh', 'source', 'interval', 'remove', 'late',
    'midnight', 'task', 'owner', 'disabled', 'access', 'read-only', 'clock']) {
    const f = fixture(t);
    await f.seed();
    if (change === 'midnight') f.time = at(0, 23, 58);
    if (mode === 'list') f.ready = false;
    await f.send(ask);
    const original = f.row();
    f.time += 2000;
    if (mode === 'detail') {
      f.ready = false;
      await f.send(pick);
      assert.ok(f.row().payload.todayPick, change);
    }
    const row = f.row();
    assert.equal(row.state, 'pending');
    if (change === 'source') f.calendar.revision = 'changed';
    if (change === 'interval') f.calendar.intervals[0].start++;
    if (change === 'remove') f.calendar = null;
    if (change === 'late') f.time = original.payload.validUntil;
    if (change === 'midnight') f.time = at(1, 0);
    if (change === 'task') await f.send('取消委托 ' + f.list()[0].id);
    if (change === 'owner') f.cfg.ownerQQ = '10002';
    if (change === 'disabled') f.toggle.enabled = false;
    if (change === 'access') f.allowed = false;
    if (change === 'read-only') f.writable = false;
    if (change === 'clock') f.time = row.createdAt - 1;
    if (change === 'fresh') {
      f.restart();
      f.ready = true;
      await f.outbox.drain(4);
      assert.equal(f.outbox.get(row.id).state, 'sent');
      assert.match(f.last(), mode === 'list' ? /今日简报 · / : /修改摘要/);
    } else {
      assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true }, mode + ' ' + change);
    }
  }
});

test('owner brief: damaged marker, transplanted proof and missing data cannot release a private body', async t => {
  const f = fixture(t);
  await f.seed();
  await f.send(ask);
  const item = f.row();
  for (const edit of [
    p => { delete p.brief; }, p => { delete p.today; }, p => { delete p.today; delete p.brief; },
    p => { p.brief = null; }, p => { p.brief.reference--; }, p => { p.brief.at--; }, p => { p.validUntil--; },
    p => { p.today = 'a'.repeat(64); }, p => { p.text += ' '; }, p => { p.replyToMessageId = '44'; },
  ]) {
    const row = structuredClone(item);
    edit(row.payload);
    assert.throws(() => guardDelegationDelivery(f.service, row), { permanent: true });
  }
  assert.throws(() => guardDelegationDelivery(null, item));
  const copy = { ...item, dedupeKey: 'commitment-reply:' + 'b'.repeat(64) };
  assert.throws(() => guardDelegationDelivery(f.service, copy), { permanent: true });
  f.time += 2000;
  f.db.run('UPDATE outbox SET payload_json=? WHERE id=?', JSON.stringify({ ...item.payload, brief: undefined }), item.id);
  await f.send(pick);
  assert.match(f.last(), /重新.*今日简报/);
});

test('owner brief: summary rechecks access on cached reads, respects source expiry and omits all private text', async t => {
  const f = fixture(t);
  await f.seed();
  f.calendar.at = f.time - 86400000 + 3000;
  const first = f.service.summary();
  assert.equal(first.brief.total, 4);
  assert.equal(first.brief.overlaps, 1);
  assert.equal(first.brief.until, f.time + 3000);
  f.calendar.coverage.from++;
  assert.equal(f.service.summary().brief.overlaps, null);
  f.calendar.coverage.from--;
  f.calendar.intervals[0].start = at(0, 8, 31);
  assert.equal(f.service.summary().brief.overlaps, 0);
  f.calendar.intervals[0].start = at(0, 8, 26);
  assert.equal(f.service.summary().brief.overlaps, 1);
  assert.doesNotMatch(JSON.stringify(first), /校对资料|修改摘要|核实收据|补交报告|c_[a-f0-9]{16}/);
  assert.doesNotMatch(JSON.stringify(first), secrets);
  for (const [object, prop] of [[f, 'allowed'], [f, 'writable'], [f.toggle, 'enabled']]) {
    object[prop] = false;
    assert.equal(f.service.summary().brief, undefined);
    object[prop] = true;
    assert.equal(f.service.summary().brief.total, 4);
  }
  f.time += 3000;
  assert.equal(f.service.summary().brief.events, null);
  assert.equal(f.service.summary().brief.overlaps, null);
  f.fail = true;
  assert.equal(f.service.summary().active, 4);
  assert.equal(f.service.summary().brief.total, 4);
  f.cfg.ownerQQ = '10002';
  assert.equal(f.service.summary().brief.total, 0);
});

test('owner brief: pausing the optional digest leaves on-demand access and ordinary reminders intact', async t => {
  const f = fixture(t);
  await f.send('委托 30分钟后 核对原件');
  await f.send('订阅待办 08:30 共 5 天');
  const code = /确认委托 (\d{6})/.exec(f.last())[1];
  f.time += 2000;
  await f.send('确认委托 ' + code);
  const subscription = f.list().find(task => task.notification_kind === 'today_digest');
  assert.ok(subscription);
  await f.send(ask);
  assert.match(f.last(), /待办共 1 项/);
  assert.match(f.last(), /今日计划提醒 2 项/);
  assert.doesNotMatch(f.last(), /每日待办总数/);
  await f.send('暂停委托 ' + subscription.id);
  assert.equal(f.service.tasks.get(subscription.id).status, 'paused');
  await f.send(ask);
  assert.match(f.last(), /今日计划提醒 1 项/);
  assert.match(f.last(), /核对原件/);
  assert.equal(f.service.summary().brief.reminders, 1);
});
