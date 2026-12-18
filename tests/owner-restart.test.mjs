import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createMailVault } from '../runtime/kernel/mail-vault.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';

const turn = () => randomBytes(16).toString('hex');
const owner = 'owner:10001';
const grantCommand = { dialog: '授权对话 ', mail: '授权邮件 ', proposal: '授权单次审批 ' };
const ask = text => ({ op: 'dialogSend', turn: turn(), text, model: false });
const drafts = () => ({ op: 'mailDrafts', alias: 'work', turn: turn() });
const fetchMail = () => ({ op: 'mailFetch', alias: 'work', turn: turn() });
const decide = (id, accept = true) => ({ op: 'proposalDecide', id, accept, turn: turn() });

function fixture(t, { memory = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-restart-'));
  const stateDir = path.join(root, 'bridge', 'state'), keyFile = path.join(root, 'synthetic-key');
  const file = path.join(stateDir, 'test.db'), request = path.join(stateDir, requestFile);
  const answer = path.join(stateDir, answerFile);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const peer = createIdentity(); // Keep the same DSH page across bridge generations.
  const f = { time: new Date(2026, 11, 16, 10).getTime(), sent: [], online: true, reads: 0 };
  const now = () => f.time;
  const connections = new Set();
  let sequence = 0;
  t.after(() => {
    for (const db of connections) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let memoryOptions;
  if (memory) {
    const memoryKey = path.join(root, 'synthetic-memory-key');
    fs.writeFileSync(memoryKey, randomBytes(32), { flag: 'wx', mode: 0o600 });
    memoryOptions = { stateDir, keyFile: memoryKey, mailKeyFile: keyFile, checkKey: file => file === memoryKey };
    f.memoryFile = path.join(stateDir, 'private-memory.v1.sqlite');
  }

  function restart({ handover = false, initialPolicyPending = null } = {}) {
    const old = f.bridge;
    if (old) {
      old.lock = false;
      if (!handover) {
        old.db.close();
        connections.delete(old.db);
      }
    }
    const db = openDatabase({ file });
    connections.add(db);
    const vault = createMailVault({ stateDir, keyFile, now, checkKey: () => true });
    if (!old) vault.link(owner, 'work', { provider: 'qq', address: 'restartfixture@qq.com',
      authorizationCode: randomBytes(16).toString('hex') });
    const bridge = { db, lock: true };
    const outbox = bridge.outbox = new Outbox({ db, now, isReady: () => f.online,
      async deliver(payload, item) {
        const text = guardDelegationDelivery(bridge.service, item) ?? payload.text;
        if (bridge.delivery) return bridge.delivery(item, text);
        f.sent.push(text);
        return { message_id: String(90000 + item.id) };
      },
    });
    const qqReader = { async list(row, check) {
      assert.equal(check(), true);
      f.reads++;
      if (bridge.reader) await bridge.reader(check);
      return { items: [{ subject: '合成邮件主题', from: 'test@example.invalid',
        replyTo: 'reply@example.invalid', at: now() }], more: false };
    } };
    bridge.service = bindOwnerCommitments({
      cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } },
    db, jobs: new JobQueue({ db, now }), outbox, now, available: () => !initialPolicyPending, initialPolicyPending,
      workspaceApps: { available: () => true }, quietHours: { enabled: false }, quietDelay: () => 0,
      memoryOptions,
      mailOptions: { vault, qqAvailable: () => true, qqReader },
      requireAuthorization: true,
    });
    bridge.workspace = bridge.service.workspace;
    bridge.key = bridge.workspace.publicKey();
    assert.ok(bridge.key);
    assert.notEqual(bridge.key, old?.key);
    bridge.recovery = outbox.recover();
    f.bridge = bridge;
  }
  restart();

  f.restart = restart;
  f.send = (text, messageId = String(++sequence)) => f.bridge.service.handle({
    kind: 'private', key: 'private:10001', messageId,
    event: { user_id: '10001', message_type: 'private', time: Math.floor(now() / 1000),
      message: [{ type: 'text', data: { text } }] },
  });
  f.seal = body => {
    const nonce = turn();
    return { nonce, packet: peer.seal(f.bridge.key, { nonce, at: now(), body }) };
  };
  f.exchange = ({ nonce, packet }) => {
    const bridge = f.bridge;
    fs.rmSync(answer, { force: true });
    fs.writeFileSync(request, JSON.stringify(packet));
    bridge.workspace.poll(stateDir, () => bridge.lock);
    assert.equal(fs.existsSync(request), false);
    if (!fs.existsSync(answer)) return null;
    const envelope = JSON.parse(fs.readFileSync(answer, 'utf8'));
    assert.equal(envelope.from, bridge.key);
    const result = peer.open(envelope);
    assert.equal(result.nonce, nonce);
    return result.reply;
  };
  f.call = body => f.exchange(f.seal(body));
  f.grant = async channel => {
    const pending = f.call({ op: channel + 'Connect' });
    assert.equal(pending.state, 'pending');
    const command = grantCommand[channel] + pending.code;
    assert.equal(await f.send(command), true);
    const view = f.call({ op: channel + 'Read' });
    assert.equal(view.state, 'ready');
    return { command, view };
  };
  f.tasks = () => f.bridge.service.tasks.list();
  f.mailCount = kind => f.bridge.db.get('SELECT count(*) AS n FROM meta WHERE key GLOB ?', 'whale-mail:' + kind + '_*').n;
  return f;
}

test('owner restart: active conversation, selected QQ handoff, queued pull and reminder ticket are volatile', async t => {
  const f = fixture(t), { command } = await f.grant('dialog');
  const text = '只在本次对话选择这张蓝色样本';
  const first = f.call(ask(text)).dialog;
  const id = first.messages.find(m => m.text === text).shareId;
  const select = { op: 'dialogShare', turn: turn(), revision: first.revision, id };
  assert.equal(f.call(select).dialog.shared, id);
  f.time += 2000;
  await f.send('查看接续');
  assert.ok(f.sent.at(-1).includes(text));
  const page = f.call(ask('明天 10:00 提醒我整理材料')).dialog;
  const ticket = page.messages.at(-1).cards[0].ticket;
  assert.ok(ticket);
  const confirm = { op: 'dialogDecide', ticket, turn: turn(), accept: true };
  const oldPacket = f.seal(confirm);
  assert.equal(f.bridge.workspace.dialogShared().text, text);
  f.online = false;
  await f.send('查看接续');
  const queued = f.bridge.db.get("SELECT id,payload_json FROM outbox WHERE state='pending'");
  assert.ok(queued);
  assert.ok(!queued.payload_json.includes(text));

  f.restart();
  assert.equal(f.bridge.workspace.dialogShared(), null);
  assert.equal(f.exchange(oldPacket), null);
  assert.equal(f.call({ op: 'dialogRead' }).state, 'denied');
  assert.equal(f.call(confirm).state, 'denied');
  assert.equal(f.call(select).state, 'denied');
  const before = f.sent.length;
  f.online = true;
  await f.bridge.outbox.drain(5);
  assert.equal(f.bridge.outbox.get(queued.id).state, 'dead');
  assert.equal(f.sent.length, before);
  await f.send(command);
  assert.equal(f.call({ op: 'dialogRead' }).state, 'denied');
  const { view } = await f.grant('dialog');
  assert.deepEqual(view.dialog.messages, []);
  assert.equal(f.call(select).dialog.shared, undefined);
  f.call(confirm);
  assert.equal(f.tasks().length, 0);
  const previous = f.sent.length;
  await f.send('查看接续');
  assert.equal(f.sent.length, previous + 1);
  assert.ok(!f.sent.at(-1).includes(text));
  assert.equal(f.bridge.workspace.dialogShared(), null);
});

test('owner restart: never announce an old page grant after reconnecting the same owner', async t => {
  const f = fixture(t);
  await f.send('委托 每天 11:00 核对文件 共 2 次');
  const channels = Object.keys(grantCommand);
  f.online = false;
  for (const channel of channels) await f.grant(channel);
  const queued = f.bridge.db.all("SELECT id FROM outbox WHERE state='pending' ORDER BY id");
  assert.equal(queued.length, channels.length);
  assert.equal(f.sent.length, 1);
  f.restart();
  for (const channel of channels) {
    assert.equal(f.call({ op: channel + 'Read' }).state, 'denied');
    await f.grant(channel);
  }
  f.online = true;
  await f.bridge.outbox.drain(12);
  for (const { id } of queued) assert.equal(f.bridge.outbox.get(id).state, 'dead');
  assert.equal(f.sent.length, 1 + channels.length);
  for (const channel of channels) assert.equal(f.call({ op: channel + 'Read' }).state, 'ready');
  assert.equal(f.tasks().length, 0);
  assert.equal(f.reads, 0);
});

test('owner restart: fresh mailbox grant reads the same sealed draft, never restores the old preview', async t => {
  const f = fixture(t), { command } = await f.grant('mail');
  assert.equal(f.call(fetchMail()).mail.status, 'loading');
  await nextTick();
  const header = f.call({ op: 'mailRead' }).mail.items[0];
  const save = { op: 'mailSave', id: header.id, body: '本地草稿仅留在临时库', turn: turn() };
  const draft = f.call(save).mail.items[0];
  assert.equal(draft.body, save.body);
  assert.equal(draft.replyTo, 'reply@example.invalid');
  const remove = { op: 'mailDelete', id: draft.id, turn: turn() };
  const oldPacket = f.seal(remove);
  const sealed = f.bridge.db.get('SELECT value FROM meta WHERE key=?', 'whale-mail:' + draft.id).value;
  assert.doesNotMatch(sealed, /本地草稿|合成邮件|example\.invalid/);

  f.restart();
  assert.equal(f.exchange(oldPacket), null);
  for (const req of [{ op: 'mailRead' }, drafts(), remove, save]) assert.equal(f.call(req).state, 'denied');
  await f.send(command);
  assert.equal(f.call({ op: 'mailRead' }).state, 'denied');
  const { view } = await f.grant('mail');
  assert.equal(view.mail.status, 'idle');
  assert.deepEqual(view.mail.items, []);
  assert.equal(f.call(save).mail.status, 'error');
  assert.equal(f.call(remove).mail.status, 'error');
  assert.deepEqual(f.call(drafts()).mail.items, [draft]);
  assert.equal(f.mailCount('d'), 1);
  assert.equal(f.reads, 1);
  await f.send('查看草稿 ' + draft.id);
  assert.ok(f.sent.at(-1).includes(save.body));
});

test('owner restart: handover invalidates a late mailbox result before any local header write', async t => {
  const f = fixture(t);
  await f.grant('mail');
  let check;
  const late = Promise.withResolvers();
  f.bridge.reader = valid => { check = valid; return late.promise; };
  assert.equal(f.call(fetchMail()).mail.status, 'loading');
  await nextTick();
  assert.equal(check(), true);
  f.restart({ handover: true });
  assert.throws(() => check(), /授权已变更/);
  assert.equal(f.call({ op: 'mailRead' }).state, 'denied');
  await f.grant('mail');
  late.resolve();
  await nextTick();
  assert.equal(f.mailCount('m'), 0);
  assert.equal(f.call({ op: 'mailRead' }).mail.status, 'idle');
  assert.equal(f.call(fetchMail()).mail.status, 'loading');
  await nextTick();
  assert.equal(f.call({ op: 'mailRead' }).mail.status, 'headers');
  assert.equal(f.mailCount('m'), 1);
});

test('owner restart: reauthorize pending decisions, keep a single accepted job and never replay a refusal', async t => {
  const f = fixture(t);
  const daily = '委托 每天 11:00 核对预算 共 3 次';
  await f.send(daily, 'daily-1');
  const code = f.sent.at(-1).match(/确认委托 (\d{6})/)[1];
  const { command, view } = await f.grant('proposal');
  const old = decide(view.proposal.rows[0].id);
  const packet = f.seal(old);
  f.restart();
  assert.equal(f.exchange(packet), null);
  assert.equal(f.call(old).state, 'denied');
  await f.send(command);
  assert.equal(f.call({ op: 'proposalRead' }).state, 'denied');
  const { view: fresh } = await f.grant('proposal');
  const id = fresh.proposal.rows[0].id;
  assert.notEqual(id, old.id);
  assert.equal(f.call(old).state, 'denied');
  assert.equal(f.tasks().length, 0);
  const approve = decide(id);
  const accepted = f.call(approve);
  assert.equal(accepted.state, 'decided');
  assert.equal(accepted.taskId, f.tasks()[0].id);
  const receipt = f.tasks()[0];
  assert.equal(receipt.authorization.source, 'dsh_daily_confirmed');

  f.restart();
  assert.equal(f.call(approve).state, 'denied');
  assert.equal(f.call({ op: 'proposalConnect' }).state, 'empty');
  f.time += 2000;
  await f.send(daily, 'daily-1');
  await f.send('确认委托 ' + code);
  await f.send('查询委托 ' + receipt.id);
  assert.match(f.sent.at(-1), /核对预算/);
  assert.deepEqual(f.tasks(), [receipt]);
  const { view: dialog } = await f.grant('dialog');
  assert.equal(dialog.dialog.messages.length, 0);
  const cards = f.call(ask('我的委托')).dialog.messages.at(-1).cards;
  assert.equal(cards[0].id, receipt.id);

  await f.send('委托 每天 11:30 核对支出 共 2 次');
  const { view: second } = await f.grant('proposal');
  const reject = decide(second.proposal.rows[0].id, false);
  assert.deepEqual(f.call(reject), { state: 'decided', id: reject.id, accept: false, taskId: null });
  f.restart();
  assert.equal(f.call(reject).state, 'denied');
  assert.equal(f.call({ ...reject, accept: true, turn: turn() }).state, 'denied');
  assert.equal(f.call({ op: 'proposalConnect' }).state, 'empty');
  assert.deepEqual(f.tasks(), [receipt]);
});

test('owner restart: reopening both stores retains one reminder and restricted memory but neither page grant', async t => {
  const f = fixture(t, { memory: true });
  const reminder = '委托 30分钟后 整理明信片';
  const text = 'Amber river project sample';
  const authorize = async (op, prefix) => {
    const request = f.call({ op });
    assert.equal(request.state, 'pending');
    assert.equal(await f.send(prefix + request.code), true);
  };
  const jobs = () => f.bridge.db.all("SELECT id, state, job_key FROM jobs WHERE type='commitment.check'");
  assert.equal(await f.send(reminder, 'original-reminder'), true);
  const [task] = f.tasks();
  const firstJobs = jobs();
  assert.equal(firstJobs.length, 1);
  assert.equal(firstJobs[0].job_key, task.id);
  assert.equal(firstJobs[0].state, 'pending');
  const locate = { op: 'locate', id: task.id };
  const read = { op: 'memoryRead' };

  // Commit both grants, but leave their QQ acknowledgements in the real outbox.
  f.online = false;
  await authorize('connect', '授权任务台 ');
  const [preview] = f.call(locate).items;
  assert.ok(preview.actions.includes('cancel'));
  const cancel = { op: 'cancel', id: task.id, page: 0, revision: preview.revision };
  assert.deepEqual(f.call(read), { state: 'denied' });
  await authorize('memoryConnect', '授权记忆 ');
  const saved = f.call({ op: 'memorySave', id: '', revision: f.call(read).revision,
    turn: turn(), text, days: 7, kind: 'project', sensitivity: 'local' });
  assert.equal(saved.outcome, 'saved');
  assert.equal(saved.items[0].text, text);
  assert.equal(saved.items[0].sensitivity, 'local');
  const forget = { op: 'memoryForget', id: saved.items[0].id, revision: saved.revision, turn: turn() };
  const packets = [f.seal(cancel), f.seal(forget)];
  const queued = f.bridge.db.all("SELECT id FROM outbox WHERE state='pending' ORDER BY id");
  assert.equal(queued.length, 2);
  assert.ok(f.bridge.outbox.get(queued[0].id).payload.workspaceGrant);
  assert.ok(f.bridge.outbox.get(queued[1].id).payload.memoryGrant);
  assert.equal(fs.readFileSync(f.memoryFile).includes(text), false);

  // The peer, external key, paths and clock are unchanged; only the bridge
  // identity and SQLite connection change. Old views would still be in time.
  f.restart();
  for (const packet of packets) assert.equal(f.exchange(packet), null);
  for (const body of [locate, read, cancel, forget]) assert.deepEqual(f.call(body), { state: 'denied' });
  assert.deepEqual(f.tasks(), [task]);
  assert.deepEqual(jobs(), firstJobs);
  await authorize('memoryConnect', '授权记忆 ');
  const restored = f.call(read);
  assert.deepEqual(restored.items, saved.items);
  assert.notEqual(restored.revision, saved.revision);
  assert.deepEqual(f.call(locate), { state: 'denied' });
  assert.equal(f.call(forget).outcome, 'stale');
  const current = f.call(read);
  assert.deepEqual(current.items, saved.items);
  const selected = { id: forget.id, revision: current.revision };
  assert.deepEqual(f.call({ ...selected, op: 'memoryExport', turn: turn() }), { state: 'invalid' });
  assert.deepEqual(f.call({ ...selected, op: 'memoryAsk', turn: turn(), text: '核对此条' }), { state: 'invalid' });
  await authorize('connect', '授权任务台 ');
  const renewed = f.call(locate);
  assert.equal(renewed.items[0].id, task.id);
  assert.notEqual(renewed.items[0].revision, preview.revision);
  assert.equal(JSON.stringify(renewed).includes(text), false);
  assert.equal(f.call(cancel).result, 'changed');
  const before = f.sent.length;
  f.online = true;
  await f.bridge.outbox.drain(10);
  for (const { id } of queued) assert.equal(f.bridge.outbox.get(id).state, 'dead');
  assert.equal(f.sent.length, before + 2);
  await f.send(reminder, 'original-reminder');
  assert.deepEqual(f.tasks(), [task]);
  assert.deepEqual(jobs(), firstJobs);
  assert.deepEqual(f.call(read).items, saved.items);
  assert.equal(f.sent.join('\n').includes(text), false);
  assert.equal(JSON.stringify(f.bridge.db.all('SELECT * FROM outbox')).includes(text), false);
});

test('owner restart: only a real sent gateway receipt can recover a queued original proposal', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send('委托 每天 11:00 核对发票 共 3 次');
  const queued = f.bridge.db.get("SELECT id FROM outbox WHERE state='pending'");
  assert.ok(queued);
  f.restart();
  assert.equal(f.call({ op: 'proposalConnect' }).state, 'empty');
  f.time += 2000;
  f.online = true;
  await f.bridge.outbox.drain(5);
  const item = f.bridge.outbox.get(queued.id);
  assert.equal(item.state, 'sent');
  assert.ok(item.result.message_id);
  const code = f.sent.at(-1).match(/确认委托 (\d{6})/)[1];
  await f.send('确认委托 ' + code); // Same QQ second as delivery.
  assert.equal(f.tasks().length, 0);
  const { view } = await f.grant('proposal');
  const approval = decide(view.proposal.rows[0].id);
  f.bridge.db.run('UPDATE outbox SET result_json=? WHERE id=?', '{"message_id":"0"}', queued.id);
  assert.equal(f.call(approval).state, 'denied');
  f.restart();
  assert.equal(f.call({ op: 'proposalConnect' }).state, 'empty');
  f.time += 2000;
  await f.send('确认委托 ' + code);
  assert.equal(f.tasks().length, 0);
});

test('owner restart: an expired send lease cannot be certified by a previous bridge finishing late', async t => {
  const f = fixture(t);
  const late = Promise.withResolvers();
  let entered;
  f.bridge.delivery = (item, text) => {
    entered = { item, text };
    return late.promise;
  };
  const sending = f.send('委托 每天 11:00 汇总账本 共 2 次');
  await nextTick();
  assert.ok(entered);
  const { item, text } = entered;
  const claim = f.bridge.outbox.get(item.id);
  assert.equal(claim.state, 'sending');
  assert.ok(claim.lockedUntil > f.time);
  f.time = claim.lockedUntil + 1;
  f.restart({ handover: true });
  assert.equal(f.bridge.recovery.uncertain, 1);
  assert.equal(f.call({ op: 'proposalConnect' }).state, 'empty');
  late.resolve({ message_id: '71317' });
  await sending;
  const current = f.bridge.outbox.get(item.id);
  assert.equal(current.state, 'uncertain');
  assert.equal(current.sentAt, null);
  assert.equal(current.result, null);
  await f.bridge.outbox.drain(5);
  assert.deepEqual(f.sent, []);
  assert.equal(f.call({ op: 'proposalConnect' }).state, 'empty');
  f.time += 2000;
  await f.send('确认委托 ' + text.match(/确认委托 (\d{6})/)[1]);
  assert.equal(f.tasks().length, 0);
});

test('owner restart: the bridge only checks sooner while its first policy is loading', async t => {
  const { bridgeHarness } = await import('./bridge-harness.mjs');
  const h = await bridgeHarness({ config: { simulation: { commitments: { enabled: true } } } });
  t.after(() => h.close());
  const jobs = h.getJobQueue(), tasks = h.getTestOwnerService().tasks;
  h.setReady(false);
  h.setModePending();
  async function check(label, wait, account = '123') {
    const due = Date.now() - 1000;
    const { commitment } = tasks.create({
      owner: 'owner:' + account, target_session: 'private:' + account,
      authorization: { explicit: true, granted_by: 'user', source: 'qq_owner_private', scope: 'this_item' },
      goal: label, next_check_at: due
    });
    const key = 'commitment:' + commitment.id + ':';
    await jobs.runDue(5);
    const job = jobs.findByDedupe(key + 'v1');
    assert.equal(job.state, 'pending', label);
    assert.equal(job.runAfter - job.updatedAt, wait, label);
    assert.equal(job.attempts, 0);
    assert.equal(job.payload.commitment.next_check_at, due);
    assert.equal(h.getOutbox().findByDedupe(key + 'notify:v1'), null);
    assert.equal(h.calls.sent.length, 0);
  }
  await check('首次策略尚未返回', 5000);
  await check('另一位主人', 300000, '999');
  h.cfg.simulation.commitments.enabled = false;
  await check('委托已停用', 300000);
  h.cfg.simulation.commitments.enabled = true;
  h.cfg.simulation.reminders = { enabled: false };
  await check('提醒已停用', 300000);
  h.cfg.simulation.reminders.enabled = true;
  h.setMode('chat');
  await check('已确认普通模式', 300000);
  h.setTestHealthyUpstreams();
  h.setReady(false);
  h.setModePending();
  await check('已经加载过策略后失去授权', 300000);
});

test('owner restart: an unverified policy can never release the reminder or poll rapidly forever', async t => {
  const f = fixture(t);
  await f.send('委托 5分钟后 整理资料');
  const [task] = f.tasks();
  f.time = task.next_check_at;
  const loading = () => true;
  f.restart({ initialPolicyPending: loading });
  const { jobs } = f.bridge.service.tasks;
  const key = 'commitment:' + task.id + ':';
  for (const elapsed of [0, 55000, 60000]) {
    f.time = task.next_check_at + elapsed;
    assert.equal(await jobs.runDue(1), 1);
    const row = jobs.findByDedupe(key + 'v1');
    assert.equal(row.runAfter - f.time, elapsed < 60000 ? 5000 : 300000);
    assert.equal(row.attempts, 0);
    assert.equal(f.bridge.outbox.findByDedupe(key + 'notify:v1'), null);
  }
  // A further restart must not shorten the existing hold.
  f.restart({ initialPolicyPending: loading });
  assert.equal(await f.bridge.service.tasks.jobs.runDue(1), 0);
  assert.equal(f.tasks()[0].last_notified_at, null);
  assert.equal(f.tasks()[0].next_check_at, task.next_check_at);
});

// Each phase opens its own SQLite connection in a fresh Node process. A
// separate synthetic gateway receipt survives process exit independently.
async function reminderPhase(core, phase) {
  const { default: assert } = await import('node:assert/strict');
  const fs = await import('node:fs');
  const { openDatabase } = await import(core + 'db.js');
  const { Outbox } = await import(core + 'outbox.js');
  const { JobQueue } = await import(core + 'jobs.js');
  const { bindOwnerCommitments, guardDelegationDelivery } = await import(core + 'owner-commitments.js');
  const clock = new Date(2026, 11, 16, 10).getTime();
  let at = clock + { create: 0, fresh: 5000, offline: 301000, reconnect: 310000, settle: 390000, reopen: 480000 }[phase];
  const now = () => at;
  const db = openDatabase({ file: 'bridge.db' });
  const jobs = new JobQueue({ db, now });
  const replies = [];
  const outbox = new Outbox({ db, now, isReady: () => phase !== 'offline',
    async deliver(payload, item) {
      assert.equal(item.key, 'private:10001');
      const body = guardDelegationDelivery(service, item) ?? payload.text;
      if (item.kind === 'commitment') {
        assert.equal(phase, 'reconnect');
        assert.match(body, /整理书架/);
        fs.appendFileSync('receipts.log', String(item.id) + '\n');
      } else replies.push(body);
      return { message_id: String(90000 + item.id) };
    } });
  let loading = phase === 'offline';
  const service = bindOwnerCommitments({
    cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } },
    db, jobs, outbox, now, available: () => !loading, initialPolicyPending: () => loading, workspaceWritable: () => true,
    quietHours: { enabled: false }, quietDelay: () => 0, requireAuthorization: true
  });
  async function send(text, messageId) {
    assert.equal(await service.handle({
      kind: 'private', key: 'private:10001', messageId,
      event: { user_id: '10001', message_type: 'private', time: Math.floor(now() / 1000),
        message_id: messageId, message: [{ type: 'text', data: { text } }] },
    }), true);
  }
  const reminder = () => send('委托 5分钟后 整理书架', '301');
  const notices = () => db.all("SELECT id, state FROM outbox WHERE kind='commitment'");
  try {
    outbox.recover();
    jobs.recover();
    if (phase === 'create') {
      await reminder();
      await send('记住我喜欢分步说明', '302');
      const confirmation = replies.at(-1).match(/确认偏好 [a-f0-9]{12}/u)?.[0];
      assert.ok(confirmation);
      at += 2000;
      await send(confirmation, '303');
      assert.match(replies.at(-1), /已保存回答偏好/);
      await send('记住我喜欢简短回答', '304');
      const pending = replies.at(-1).match(/确认偏好 [a-f0-9]{12}/u)?.[0];
      assert.ok(pending);
      fs.writeFileSync('synthetic-request', pending, { flag: 'wx', mode: 0o600 });
    } else if (phase === 'fresh') {
      await send(fs.readFileSync('synthetic-request', 'utf8'), '307');
      assert.match(replies.at(-1), /没有可确认的回答偏好/);
      await send('查看回答偏好', '308');
      assert.match(replies.at(-1), /当前回答偏好 · 分步说明/);
      assert.equal(await jobs.runDue(), 0);
    } else if (phase === 'offline') {
      // The first startup tick precedes the policy probe. It may not enqueue
      // a message until the actual owner permissions are ready.
      assert.equal(await jobs.runDue(), 1);
      assert.deepEqual(notices(), []);
      loading = false;
      at += 4999;
      assert.equal(await jobs.runDue(), 0);
      at++;
      assert.equal(await jobs.runDue(), 1);
      assert.deepEqual(notices().map(x => x.state), ['pending']);
      assert.equal(fs.existsSync('receipts.log'), false);
    } else if (phase === 'reconnect') {
      assert.equal(service.tasks.list()[0].last_notified_at, null);
      await outbox.drain(10);
      assert.deepEqual(notices().map(x => x.state), ['sent']);
      // Exit after the receipt commits, before the delayed job settles.
      assert.equal(service.tasks.list()[0].last_notified_at, null);
    } else {
      await reminder(); // Re-delivery of the original inbound message.
      await outbox.drain(10);
      await jobs.runDue();
      await outbox.drain(10);
      const [task] = service.tasks.list();
      assert.equal(task.status, 'waiting_user');
      assert.equal(task.notification_budget.explicitRemindersSent, 1);
      assert.equal(task.evidence.filter(e => e.type === 'notification' && e.delivered).length, 1);
      assert.deepEqual(notices().map(x => x.state), ['sent']);
      assert.equal(fs.readFileSync('receipts.log', 'utf8'), String(notices()[0].id) + '\n');
      assert.equal(db.all("SELECT id FROM jobs WHERE state IN ('pending','running')").length, 0);
      await send('查看回答偏好', phase === 'settle' ? '305' : '306');
      assert.match(replies.at(-1), /当前回答偏好 · 分步说明/);
    }
    assert.equal(service.tasks.list().length, 1);
    assert.equal(db.get('PRAGMA integrity_check').integrity_check, 'ok');
  } finally { db.close(); }
}

test('owner restart: claim, offline delivery, receipt and settlement survive separate Node processes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const core = new URL('../runtime/kernel/', import.meta.url).href;
  for (const phase of ['create', 'fresh', 'offline', 'reconnect', 'settle', 'reopen']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-'], {
      cwd: root, windowsHide: true, encoding: 'utf8', timeout: 30000,
      input: 'await (' + reminderPhase.toString() + ')(' + JSON.stringify(core) + ', ' + JSON.stringify(phase) + ');',
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, phase + ': ' + child.stderr);
  }
});
