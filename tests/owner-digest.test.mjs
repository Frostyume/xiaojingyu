import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { DIGEST_KIND, DIGEST_PLACEHOLDER, isDigest } from '../runtime/kernel/today-digest.js';

const at = (d, h, m = 0) => new Date(2026, 11, 15 + d, h, m).getTime();
const request = '订阅待办 08:30 共 5 天';
const approval = /确认委托 (\d{6})/;
function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: at(0, 8), online: true, ready: true, writable: true, delay: 0,
    toggle: { enabled: true }, replies: [], notices: [], receipt: '90000' };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.toggle } };
  const now = () => f.time;
  let id = 0;
  f.restart = () => {
    f.jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item) ?? payload.text;
      if (item.kind === 'commitment' && payload.kind === DIGEST_KIND) f.notices.push(body);
      else f.replies.push(body);
      return { message_id: f.receipt };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      available: () => f.ready, workspaceWritable: () => f.writable,
      quietHours: { enabled: false }, quietDelay: () => f.delay });
  };
  f.restart();
  f.send = (text, extra = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: String(++id),
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...event },
    ...extra,
  });
  f.last = () => f.replies.at(-1);
  f.propose = async (text = request, extra) => {
    assert.equal(await f.send(text, extra), true);
    assert.match(f.last(), approval);
    assert.match(f.last(), /每天最多一次.*0 项也发.*静默/);
    const code = f.last().match(approval)[1];
    assert.ok(f.last().includes('拒绝委托 ' + code));
    f.time += 2000;
    return code;
  };
  f.list = () => f.service.tasks.list().filter(isDigest);
  f.subscribe = async text => {
    await f.send('确认委托 ' + await f.propose(text));
    assert.match(f.last(), /已确认待办订阅/);
    return f.service.tasks.activeDigest('owner:10001', 'private:10001');
  };
  f.pending = () => f.outbox.get(db.get("SELECT id FROM outbox WHERE kind='commitment' AND state='pending' ORDER BY id DESC LIMIT 1")?.id);
  return f;
}

test('owner digest: explicit current owner text only, strict wall time, date, quantity and permissions', async t => {
  const f = fixture(t);
  const segment = { type: 'text', data: { text: request } };
  for (const extra of [{ kind: 'group' }, { key: 'private:20002' }, { messageId: null },
    { event: { user_id: '20002', message: [segment] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, segment] } },
    { event: { user_id: '10001', message: [{ type: 'record' }, segment] } }]) {
    assert.equal(await f.send(request, extra), false);
  }
  assert.equal(await f.send('订阅待办的流程是什么'), false);
  for (const text of ['订阅待办', '订阅待办 08:30 共 1 天', '订阅待办 08:30 共 15 天', '订阅待办 今天 07:30 共 3 天',
    '订阅待办 24:00 共 4 天', '订阅待办 08:60 共 5 天', request + ' 发给群聊', request + '\n另一个指令']) {
    assert.equal(await f.send(text), true);
    assert.doesNotMatch(f.last(), approval);
  }
  for (const time of [null, f.time / 1000 - 600, f.time / 1000 + 1]) await f.send(request, {}, { time });
  for (const control of ['ready', 'writable']) {
    f[control] = false;
    await f.send(request);
    f[control] = true;
  }
  f.toggle.enabled = false;
  await f.send(request);
  assert.equal(f.replies.some(text => approval.test(text)), false);
  assert.equal(f.list().length, 0);
  assert.equal(f.db.get("SELECT count(*) AS n FROM meta WHERE key GLOB 'whale-approval:*'").n, 0);
});

test('owner digest: independent approval, rejection, first and last local dates and duplicate events', async t => {
  const f = fixture(t);
  const code = await f.propose(request, { messageId: 'origin' });
  assert.match(f.last(), /2026-12-15 至 2026-12-19，连续 5 天，每天 08:30/);
  await f.send(request, { messageId: 'origin' });
  assert.equal(f.replies.length, 1);
  await f.send('订阅待办 09:00 共 14 天');
  assert.match(f.last(), /已有待确认/);
  await f.send('我的委托');
  assert.ok(f.last().includes('待确认 ' + code));
  await f.send('拒绝委托 ' + code);
  await f.send('确认委托 ' + code);
  assert.equal(f.list().length, 0);
  const next = await f.propose('订阅待办 07:30 共 14 天');
  assert.match(f.last(), /2026-12-16 至 2026-12-29/);
  f.restart();
  await f.send('确认委托 ' + next, { messageId: 'approval' });
  const [task] = f.list();
  assert.equal(task.recurrence.anchor, at(1, 7, 30));
  assert.equal(task.expires_at, at(15, 0));
  assert.match(f.last(), /已确认待办订阅/);
  await f.send('确认委托 ' + next, { messageId: 'approval' });
  await f.send('确认委托 ' + next);
  await f.send(request);
  assert.match(f.last(), /已有待办订阅/);
  assert.equal(f.list().length, 1);
});

test('owner digest: digest and ordinary daily approvals require an original receipt and a fresh event', async t => {
  for (const mode of ['missing', 'zero', 'pending', 'changed', 'route', 'text', 'same-id', 'same-receipt', 'same-second',
    'old', 'future', 'no-time', 'expired', 'late', 'owner', 'permission', 'disabled', 'writable']) {
    const f = fixture(t);
    if (mode === 'missing') f.receipt = null;
    if (mode === 'zero') f.receipt = 0;
    const code = await f.propose(request, { messageId: 'original' });
    const command = '确认委托 ' + code;
    if (mode === 'pending') f.db.run("UPDATE outbox SET state='pending',sent_at=NULL,result_json=NULL WHERE id=1");
    if (mode === 'changed') f.db.run('UPDATE outbox SET updated_at=updated_at+1 WHERE id=1');
    if (mode === 'route') f.db.run("UPDATE outbox SET key='private:20002' WHERE id=1");
    if (mode === 'text') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','other') WHERE id=1");
    const extra = {}, event = {};
    if (mode === 'same-id') extra.messageId = 'original';
    if (mode === 'same-receipt') extra.messageId = f.receipt;
    if (mode === 'same-second') event.time = at(0, 8) / 1000;
    if (mode === 'old') event.time = at(0, 7, 59) / 1000;
    if (mode === 'future') event.time = f.time / 1000 + 1;
    if (mode === 'no-time') event.time = null;
    if (mode === 'expired') f.time = at(0, 8, 10);
    if (mode === 'late') f.time = at(0, 8, 30);
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'permission') f.ready = false;
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'writable') f.writable = false;
    await f.send(command, extra, event);
    assert.equal(f.list().length, 0, mode);
    if (mode === 'same-second') {
      assert.match(f.last(), /稍等 1 秒/);
      await f.send(command);
      assert.equal(f.list().length, 1);
    }
  }
  const ordinary = fixture(t);
  await ordinary.send('委托 每天 08:30 早餐 共 2 次');
  const confirm = '确认委托 ' + ordinary.last().match(approval)[1];
  await ordinary.send(confirm);
  assert.equal(ordinary.service.tasks.list().length, 0);
  ordinary.time += 2000;
  await ordinary.send(confirm);
  assert.equal(ordinary.service.tasks.list()[0].recurrence.kind, 'daily');
  assert.equal(ordinary.list().length, 0);
});

test('owner digest: the list receipt cannot replace the original proposal, even after a restart', async t => {
  const f = fixture(t);
  f.receipt = null;
  const code = await f.propose();
  f.receipt = '123456789';
  await f.send('我的委托');
  assert.ok(f.last().includes('待确认 ' + code));
  assert.ok(f.outbox.get(2).result.message_id);
  f.restart();
  f.time += 2000;
  await f.send('确认委托 ' + code);
  assert.match(f.last(), /原订阅申请的送达回执/);
  assert.equal(f.list().length, 0);
  f.toggle.enabled = false;
  assert.equal(await f.send('拒绝委托 ' + code), true);
  assert.match(f.last(), /已拒绝/);
});

test('owner digest: disabled reminders cannot be resumed, cancelled subscriptions stay cancelled', async t => {
  const f = fixture(t);
  const { id } = await f.subscribe();
  assert.match(f.last(), /静默时段或断线时可能顺延/);
  await f.send('暂停委托 ' + id);
  f.toggle.enabled = false;
  await f.send('查询委托 ' + id);
  assert.match(f.last(), /当前不可用.*取消委托/);
  assert.doesNotMatch(f.last(), /恢复委托/);
  await f.send('恢复委托 ' + id);
  assert.equal(f.service.tasks.get(id).status, 'paused');
  await f.send('取消委托 ' + id);
  assert.equal(f.service.tasks.get(id).status, 'cancelled');
});

test('owner digest: pause and resume preserve the term, cancellation stops pending or future sends', async t => {
  const f = fixture(t);
  const { id, expires_at } = await f.subscribe();
  await f.send('查询委托 ' + id);
  assert.match(f.last(), /已发送 0 次.*只发总数/);
  await f.send('暂停委托 ' + id);
  assert.match(f.last(), /恢复委托/);
  f.time = at(0, 10);
  f.restart();
  for (const command of ['完成委托 ' + id, '改期 ' + id + ' 明天 09:00', '恢复委托 ' + id + ' 明天 09:00']) {
    await f.send(command);
    assert.equal(f.service.tasks.get(id).status, 'paused');
  }
  await f.send('恢复委托 ' + id);
  assert.equal(f.service.tasks.get(id).next_check_at, at(1, 8, 30));
  assert.equal(f.service.tasks.get(id).expires_at, expires_at);
  f.time = at(1, 8, 30);
  f.online = false;
  await f.jobs.runDue();
  assert.equal(f.pending().payload.text, DIGEST_PLACEHOLDER);
  await f.send('取消委托 ' + id);
  f.online = true;
  await f.outbox.drain(10);
  assert.equal(f.notices.length, 0);
  assert.equal(f.service.tasks.get(id).status, 'cancelled');
});

test('owner digest: delivery recalculates the full owner count, including zero, without disclosing a title', async t => {
  const f = fixture(t);
  const task = await f.subscribe();
  f.time = task.next_check_at;
  await f.jobs.runDue();
  await f.jobs.runDue();
  assert.deepEqual(f.notices, ['2026-12-15 · 今日待办共 0 项。\n发送“今日待办”查看详情。']);
  f.time = at(1, 8, 30);
  f.online = false;
  await f.jobs.runDue();
  const row = f.pending();
  assert.equal(row.payload.text, DIGEST_PLACEHOLDER);
  for (let i = 1; i <= 11; i++) await f.send('委托 今天 20:00 PRIVATE' + i);
  await f.send('委托 明天 10:00 其他日');
  const cancel = f.service.tasks.list().find(c => c.goal === 'PRIVATE1');
  await f.send('取消委托 ' + cancel.id);
  f.restart();
  f.online = true;
  await f.outbox.drain(30);
  assert.equal(f.notices.length, 2);
  assert.equal(f.notices[1], '2026-12-16 · 今日待办共 10 项。\n发送“今日待办”查看详情。');
  assert.doesNotMatch(f.outbox.get(row.id).payload.text, /PRIVATE|10 项|其他日|c_[a-f0-9]/);
});

test('owner digest: the midnight expiry is not another reminder or a chance to resume', async t => {
  for (const paused of [false, true]) {
    const f = fixture(t);
    const task = await f.subscribe('订阅待办 08:30 共 2 天');
    if (paused) await f.send('暂停委托 ' + task.id);
    for (const d of [0, 1]) {
      f.time = at(d, 8, 31);
      await f.jobs.runDue();
    }
    assert.equal(f.notices.length, paused ? 0 : 2);
    await f.send('查询委托 ' + task.id);
    assert.match(f.last(), /已没有后续提醒/);
    assert.doesNotMatch(f.last(), /暂停委托|恢复委托|00:00/);
    await f.send('我的委托');
    assert.doesNotMatch(f.last(), /00:00/);
    if (!paused) assert.match(f.last(), /等待到期/);
    f.time = at(2, 0);
    await f.jobs.runDue();
    assert.equal(f.notices.length, paused ? 0 : 2);
  }
});

test('owner digest: a queued reply cannot bypass owner, grant, expiry, quiet hours or the daily send limit', async t => {
  for (const mode of ['owner', 'grant', 'expired', 'quiet', 'disabled', 'cross-day', 'writable']) {
    const f = fixture(t);
    const task = await f.subscribe('订阅待办 08:30 共 2 天');
    f.time = task.next_check_at;
    f.online = false;
    await f.jobs.runDue();
    const item = f.pending();
    for (const edit of [row => { row.payload.text = 'PRIVATE'; }, row => { row.payload.kind = 'daily'; },
      row => { row.key = 'private:20002'; }, row => { row.payload.atUserId = '20002'; }]) {
      const copy = structuredClone(item);
      edit(copy);
      assert.throws(() => f.service.guard(copy), err => err.permanent);
    }
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'grant') f.db.run('DELETE FROM meta WHERE key=?', task.recurrence.ledger);
    if (mode === 'expired') f.time = task.expires_at;
    if (mode === 'quiet') f.delay = 60000;
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'cross-day') f.time = at(1, 8, 0);
    if (mode === 'writable') f.writable = false;
    f.online = true;
    await f.outbox.drain(10);
    assert.equal(f.notices.length, 0, mode);
    if (mode === 'quiet' || mode === 'cross-day') {
      f.delay = 0;
      f.time = mode === 'quiet' ? at(0, 8, 31) : at(1, 8, 30);
      await f.outbox.drain(10);
      assert.equal(f.notices.length, 1, mode);
      await f.jobs.runDue();
      await f.outbox.drain(10);
      assert.equal(f.notices.length, 1, mode);
    }
  }
});
