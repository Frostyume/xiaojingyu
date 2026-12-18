import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, scheduleCommand } from '../runtime/kernel/owner-commitments.js';

const start = new Date(2026, 11, 15, 8, 0, 0, 240).getTime();
const plans = [
  '委托 每天 08:03 备份草稿 共 2 次',
  '长期目标 复现实验，验收 核对结果，每周天 15:00 共 3 次',
  '关注 GitHub acme/demo 的 PR 数变化，到明天 18:00，最多提醒 2 次',
  '订阅待办 08:30 共 5 天',
];
const codePattern = /确认委托 (\d{6})/;
function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: start, sent: [], online: true, ready: true, writable: true, toggle: { enabled: true },
    sample: { revision: 'r1', binding: 'a'.repeat(64), at: start, repos: [{ name: 'acme/demo', pulls: 4 }] } };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.toggle } };
  let sequence = 0;
  const now = () => f.time;
  f.restart = () => {
    const jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(90000 + item.id) };
    } });
    f.service = bindOwnerCommitments({ db, jobs, cfg: f.cfg, outbox: f.outbox, now,
      available: () => f.ready, workspaceWritable: () => f.writable, quietDelay: () => 0,
      quietHours: { enabled: false }, github: () => f.sample });
  };
  f.restart();
  f.send = (text, options = {}, changes = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'request-' + ++sequence,
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...changes },
    ...options,
  });
  f.list = () => f.service.tasks.list();
  f.last = () => f.sent.at(-1);
  f.pending = () => db.all("SELECT value FROM meta WHERE key GLOB 'whale-approval:*'")
    .map(row => JSON.parse(row.value)).filter(p => p.status === 'pending');
  f.propose = async (plan = plans[0], changes = {}) => {
    assert.equal(await f.send(plan, changes), true);
    assert.match(f.last(), codePattern);
    return f.last().match(codePattern)[1];
  };
  return f;
}

test('owner approvals: private list covers only four live schedules, in deadline order, never another approval', async t => {
  const f = fixture(t);
  await f.send('委托 明天 10:00 现有任务');
  const codes = [];
  for (const plan of plans) codes.push(await f.propose(plan));
  await f.send('我的待确认委托');
  const body = f.last();
  assert.match(body, /待确认委托 · 4 项/);
  assert.match(body, /最早确认截止 2026-12-15 08:03:00/);
  assert.match(body, /每天.*备份草稿/);
  assert.match(body, /每周日.*复现实验.*核对结果/);
  assert.match(body, /项目关注.*acme\/demo.*基准 4/);
  assert.match(body, /每日待办总数.*连续 5 天/);
  assert.equal(body.match(/原申请回执已核实/g).length, 4);
  assert.doesNotMatch(body, /现有任务/);
  assert.ok(body.indexOf('备份草稿') < body.indexOf('复现实验'));
  for (const code of codes) {
    assert.ok(body.includes('确认委托 ' + code));
    assert.ok(body.includes('拒绝委托 ' + code));
  }
  const queued = f.outbox.get(6).payload;
  assert.doesNotMatch(queued.text, /备份草稿|复现实验|acme|委托 \d{6}/);
  assert.deepEqual(Object.keys(queued.approvalList).sort(), ['proof', 'until', 'view']);
  await f.send('我的委托');
  assert.match(f.last(), /现有任务/);
  assert.ok(f.last().includes('待确认 ' + codes[0]));
  f.time += 3 * 60000;
  await f.send('待确认委托？');
  assert.match(f.last(), /待确认委托 · 3 项/);
  assert.match(f.last(), /最早确认截止 2026-12-15 08:10:00/);
  assert.doesNotMatch(f.last(), /备份草稿/);
  f.sample.revision = 'r2';
  await f.send('待确认委托');
  assert.match(f.last(), /待确认委托 · 2 项/);
  assert.doesNotMatch(f.last(), /acme/);
  f.time += 7 * 60000;
  await f.send('待确认委托');
  assert.match(f.last(), /当前没有待确认的排程/);
  assert.doesNotMatch(f.last(), /委托 \d{6}/);
});

test('owner approvals: a fresh event strictly after the original receipt creates each task once, even after restart', async t => {
  for (const plan of plans) {
    const f = fixture(t);
    const code = await f.propose(plan, { messageId: 'origin' });
    const command = '确认委托 ' + code;
    await f.send(command, { messageId: 'same-second' });
    assert.match(f.last(), /稍等 1 秒/);
    f.time += 2000;
    f.restart();
    await f.send(command, { messageId: 'origin' });
    await f.send(command, { messageId: 'same-second' });
    await f.send(command, { messageId: '90001' });
    assert.equal(f.list().length, 0);
    assert.equal(f.pending().length, 1);
    await f.send(command, { messageId: 'new' });
    assert.match(f.last(), /已确认/);
    await f.send(command, { messageId: 'new' });
    await f.send(command);
    assert.equal(f.pending().length, 0);
    assert.equal(f.list().length, 1);
    assert.match(f.last(), /无效/);
  }
});

test('owner approvals: neither a sent list nor a repeated incoming event substitutes for the original private preview', async t => {
  for (const plan of plans) {
    const f = fixture(t);
    f.online = false;
    await f.send(plan);
    const code = f.pending()[0].code;
    f.time += 2000;
    f.online = true;
    await f.send('我的委托');
    assert.ok(f.last().includes('待确认 ' + code));
    await f.send('待确认委托');
    assert.match(f.last(), /原申请回执待核实/);
    assert.doesNotMatch(f.last(), codePattern);
    assert.ok(f.last().includes('拒绝委托 ' + code));
    f.time += 2000;
    await f.send('确认委托 ' + code, { messageId: 'early' });
    assert.equal(f.list().length, 0);
    await f.outbox.drain(5);
    assert.match(f.last(), codePattern);
    f.time += 2000;
    await f.send('确认委托 ' + code, { messageId: 'early' });
    assert.equal(f.list().length, 0);
    await f.send('确认委托 ' + code);
    assert.equal(f.list().length, 1);
  }
});

test('owner approvals: a missing, conflicting, edited or unrelated receipt cannot authorize a plan', async t => {
  for (const change of [
    "state='uncertain'", 'updated_at=updated_at+1', 'sent_at=NULL', 'result_json=NULL',
    "result_json='{\"message_id\":\"0\"}'", "key='private:12345'",
    "payload_json=json_remove(payload_json,'$.approvals')", "payload_json=json_set(payload_json,'$.owner','owner:12345')",
    "payload_json=json_set(payload_json,'$.text','edited')", "payload_json=json_set(payload_json,'$.replyToMessageId','2')",
  ]) {
    const f = fixture(t);
    const code = await f.propose();
    f.db.run('UPDATE outbox SET ' + change + ' WHERE id=1');
    f.time += 2000;
    await f.send('待确认委托');
    assert.match(f.last(), /回执待核实/);
    await f.send('确认委托 ' + code);
    assert.equal(f.list().length, 0, change);
    await f.send('拒绝委托 ' + code);
    assert.match(f.last(), /已拒绝/);
    assert.equal(f.pending().length, 0);
  }
});

test('owner approvals: reject untrusted messages, invalid event times and disabled access without consuming a code', async t => {
  const f = fixture(t);
  for (const msg of [plans[0], plans[1], plans[2], '待确认委托']) {
    for (const time of [undefined, 0, start / 1000, Math.floor(start / 1000) + 1, Math.floor(start / 1000) - 600]) {
      await f.send(msg, {}, { time });
      assert.doesNotMatch(f.last(), codePattern);
    }
    await f.send(msg, { messageId: '0' });
  }
  assert.equal(f.pending().length, 0);
  const code = await f.propose();
  f.time += 2000;
  for (const msg of ['待确认委托', '确认委托 ' + code, '拒绝委托 ' + code]) {
    for (const options of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' }]) {
      assert.equal(await f.send(msg, options), false);
    }
    assert.equal(await f.send(msg, {}, { user_id: '10002' }), false);
    assert.equal(await f.send(msg, {}, { message: [{ type: 'reply' }, { type: 'text', data: { text: msg } }] }), false);
    for (const id of ['0', '-0', '0000', ' ', 'bad id']) await f.send(msg, { messageId: id });
    for (const time of [0, undefined, Math.floor(start / 1000) - 1, Math.floor(f.time / 1000) + 1]) {
      await f.send(msg, {}, { time });
    }
    await f.send(msg + '\n');
  }
  for (const name of ['ready', 'writable']) {
    f[name] = false;
    await f.send('确认委托 ' + code);
    await f.send('待确认委托');
    assert.doesNotMatch(f.last(), /备份草稿/);
    f[name] = true;
  }
  f.toggle.enabled = false;
  await f.send('确认委托 ' + code);
  assert.equal(f.pending().length, 1);
  await f.send('拒绝委托 ' + code);
  assert.equal(f.pending().length, 0);
  assert.equal(f.list().length, 0);
});

test('owner approvals: changed permissions, contents or receipt status invalidate the queued list', async t => {
  for (const change of ['expiry', 'owner', 'disabled', 'permission', 'write', 'reject', 'new', 'receipt', 'github', 'missing', 'tamper']) {
    const f = fixture(t);
    const code = await f.propose(change === 'github' ? plans[2] : plans[0]);
    f.online = false;
    await f.send('待确认委托');
    const p = f.outbox.get(2);
    assert.equal(p.state, 'pending');
    assert.equal(p.payload.approvalList.view, 'pending');
    f.online = true;
    if (change === 'expiry') f.time += 3 * 60000;
    if (change === 'owner') f.cfg.ownerQQ = '10002';
    if (change === 'disabled') f.toggle.enabled = false;
    if (change === 'permission') f.ready = false;
    if (change === 'write') f.writable = false;
    if (change === 'reject') await f.send('拒绝委托 ' + code);
    if (change === 'new') await f.send(plans[1]);
    if (change === 'receipt') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=1');
    if (change === 'github') f.sample.binding = 'b'.repeat(64);
    if (change === 'missing') f.db.run("UPDATE outbox SET payload_json=json_remove(payload_json,'$.approvalList') WHERE id=2");
    if (change === 'tamper') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.approvalList.view','all') WHERE id=2");
    const n = f.sent.length;
    await f.outbox.drain(3);
    assert.equal(f.sent.length, n, change);
    assert.equal(f.outbox.get(2).state, 'dead', change);
  }
});

test('owner approvals: normalized command candidates stay local but only exact original syntax can act', async t => {
  const f = fixture(t);
  const code = await f.propose();
  f.time += 2000;
  for (const text of ['待确认委托', '我的待确认委托？', '确认委托 ' + code, '拒绝委托 ' + code]) {
    assert.equal(scheduleCommand(text), true);
  }
  for (const text of ['确认委托' + code, '拒绝委托：' + code, '拒\u200b绝委托 ' + code,
    '确认委托 \u2060' + code, '确认委托 ' + code + '\n', '确 认 委托 ' + code, '确认委托\ufeff' + code,
    '确认委托 １２３４５６', '我的待确认\u200b委托', '拒绝委托 ' + code + ' 其他操作']) {
    assert.equal(scheduleCommand(text), true);
    assert.equal(await f.send(text), true);
    assert.match(f.last(), /单独发送/);
    assert.ok(!f.last().includes(code));
  }
  assert.equal(f.list().length, 0);
  assert.equal(f.pending().length, 1);
  for (const text of ['待确认委托有什么用？', '确认委托 怎么用', '拒绝委托后发生什么？', '我的待确认委托在哪', '123456']) {
    assert.equal(scheduleCommand(text), false);
    assert.equal(await f.send(text), false);
  }
  assert.equal(scheduleCommand(null), false);
});

test('owner approvals: queued empty lists, edit attempts and rejected original applications stay closed', async t => {
  for (const scenario of ['empty', 'edited', 'stripped', 'rejected']) {
    const f = fixture(t);
    f.online = false;
    await f.send(scenario === 'empty' ? '我的待确认委托' : plans[0]);
    f.online = true;
    if (scenario === 'empty') await f.send(plans[1]);
    if (scenario === 'edited') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','new') WHERE id=1");
    if (scenario === 'stripped') f.db.run("UPDATE outbox SET payload_json=json_remove(payload_json,'$.approvals') WHERE id=1");
    if (scenario === 'rejected') await f.send('拒绝委托 ' + f.pending()[0].code);
    const n = f.sent.length;
    await f.outbox.drain(3);
    assert.equal(f.sent.length, n, scenario);
    assert.equal(f.outbox.get(1).state, 'dead', scenario);
  }
});
