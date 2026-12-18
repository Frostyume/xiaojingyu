import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { createIdentity, requestFile, answerFile, validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';

const connect = { op: 'connect' };
const denied = { state: 'denied' };
const locate = id => ({ op: 'locate', id });
const action = (item, op = 'complete', page = 0) => ({ op, page, id: item.id, revision: item.revision });
const turn = n => n.toString(16).padStart(32, '0');

async function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-task-card-'));
  const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
  t.after(() => {
    db.close();
    for (const file of [request, answer]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const f = { db, at: new Date(2026, 11, 10, 8).getTime(), writable: true, lock: true, peer: createIdentity(),
    cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } } };
  const now = () => f.at;
  let serial = 0;
  const jobs = new JobQueue({ db, now });
  const outbox = new Outbox({ db, now, isReady: () => true, async deliver(payload, item) {
    f.reply = guardDelegationDelivery(f.service, item) ?? payload.text;
    return { message_id: ++serial };
  } });
  f.service = bindOwnerCommitments({ db, jobs, outbox, cfg: f.cfg, now, available: () => true,
    workspaceWritable: () => f.writable, quietHours: { enabled: false }, quietDelay: () => 0, requireAuthorization: true });
  const { workspace, tasks } = f.service;
  f.tasks = tasks;
  f.send = text => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++serial),
    event: { message_type: 'private', user_id: '10001', time: Math.floor(f.at / 1000),
      message: [{ type: 'text', data: { text } }] } });
  f.call = (body, peer = f.peer, nonce = turn(++serial)) => {
    const key = workspace.publicKey();
    const packet = peer.seal(key, { at: f.at, nonce, body });
    fs.writeFileSync(request, JSON.stringify(packet), { flag: 'wx' });
    fs.rmSync(answer, { force: true });
    workspace.poll(dir, () => f.lock);
    if (!fs.existsSync(answer)) return null;
    const sealed = fs.readFileSync(answer, 'utf8');
    assert.doesNotMatch(sealed, /synthetic|owner:|workspace_owner|user_confirmation/);
    const response = peer.open(JSON.parse(sealed));
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  f.authorize = async () => {
    const p = f.call(connect);
    assert.equal(p.state, 'pending');
    assert.equal(p.until, f.at + 120000);
    await f.send('授权任务台 ' + p.code);
    assert.match(f.reply, /已授权/);
  };
  await f.send('委托 30分钟后 synthetic');
  f.id = tasks.list()[0].id;
  f.item = () => tasks.get(f.id);
  f.preview = () => f.call(locate(f.id)).items.find(row => row.id === f.id);
  return f;
}

test('task card: a paired dialog can show a reference, only a separate task grant can preview or complete it', async t => {
  const f = await fixture(t);
  const dialog = createIdentity();
  const pending = f.call({ op: 'dialogConnect' }, dialog);
  await f.send('授权对话 ' + pending.code);
  const frame = f.call({ op: 'dialogSend', text: '我的委托', turn: turn(501), model: false }, dialog);
  const card = frame.dialog.messages.at(-1).cards.find(row => row.id === f.id);
  assert.equal(card.kind, 'task');
  assert.equal(card.revision, undefined);
  assert.deepEqual(f.call(locate(card.id), dialog), denied);
  await f.authorize();
  const list = f.call(locate(card.id));
  assert.equal(list.until, f.at + 900000);
  assert.equal(list.readOnly, false);
  const item = list.items.find(row => row.id === f.id);
  assert.ok(item.actions.includes('complete'));
  assert.match(item.revision, /^[a-f0-9]{64}$/);
  const complete = action(item);
  assert.deepEqual(f.call(complete, dialog), denied);
  assert.equal(f.item().status, 'active');
  assert.equal(f.call(complete, f.peer, turn(850)).result, 'saved');
  assert.equal(f.call(complete, f.peer, turn(850)), null);
  assert.equal(f.call(complete).result, 'changed');
  assert.equal(f.item().status, 'done');
  assert.equal(f.item().evidence.length, 1);
  assert.equal(f.item().evidence[0].message_id, 'workspace:' + turn(850));
  assert.equal(f.item().evidence[0].confirmed_by, 'owner:10001');
  await f.send('查询委托 ' + f.id);
  assert.match(f.reply, /已完成/);
});

test('task card: QQ rescheduling and completion invalidate earlier previews, including same-clock edits', async t => {
  const f = await fixture(t);
  await f.authorize();
  const first = f.preview();
  await f.send('改期 ' + f.id + ' 45分钟后');
  assert.equal(f.item().next_check_at, f.at + 45 * 60000);
  assert.equal(f.call(action(first)).result, 'changed');
  const second = f.preview();
  assert.notEqual(second.revision, first.revision);
  await f.send('改期 ' + f.id + ' 30分钟后');
  assert.equal(f.call(action(first)).result, 'changed');
  assert.equal(f.call(action(second, 'cancel')).result, 'changed');
  const latest = f.preview();
  await f.send('完成委托 ' + f.id);
  assert.equal(f.call(action(latest)).result, 'changed');
  assert.equal(f.item().status, 'done');
  assert.equal(f.item().evidence.length, 1);
  assert.doesNotMatch(f.item().evidence[0].message_id, /^workspace:/);
});

test('task card: the same view can locate a later page, pause, resume, reschedule and cancel', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 6; i++) {
    f.at += 1000;
    await f.send('委托 20分钟后 synthetic-' + i);
  }
  await f.authorize();
  const list = f.call(locate(f.id));
  assert.equal(list.page, 1);
  const first = list.items.find(row => row.id === f.id);
  const item = f.preview();
  assert.notEqual(item.revision, first.revision);
  assert.equal(f.call(action(item, 'pause', list.page)).result, 'saved');
  assert.equal(f.item().status, 'paused');
  assert.equal(f.call(action(first, 'cancel', list.page)).result, 'changed');
  assert.equal(f.call(action(f.preview(), 'resume')).result, 'saved');
  const reschedule = action(f.preview(), 'reschedule');
  assert.equal(f.call({ ...reschedule, time: '2026-02-30 12:30' }).result, 'time');
  assert.equal(f.call({ ...reschedule, time: '2026-12-12 12:30' }).result, 'saved');
  assert.equal(f.preview().next, '2026-12-12 12:30');
  assert.equal(f.call(action(f.preview(), 'cancel')).result, 'saved');
  assert.equal(f.item().status, 'cancelled');
});

test('task card: repeated list and locate cannot extend the first preview, even through a sibling card', async t => {
  const f = await fixture(t);
  await f.send('委托 20分钟后 synthetic-sibling');
  await f.authorize();
  const first = f.preview();
  const sibling = f.tasks.list().find(row => row.id !== first.id);
  const start = f.at;
  const revisions = new Set([first.revision]);
  let latest;
  for (const [offset, request] of [[10000, { op: 'list', page: 0 }], [20000, locate(first.id)], [29999, locate(sibling.id)]]) {
    f.at = start + offset;
    latest = f.call(request).items.find(item => item.id === first.id);
    assert.ok(!revisions.has(latest.revision));
    revisions.add(latest.revision);
  }
  assert.equal(f.call({ ...action(first), id: sibling.id }).result, 'changed');
  f.at = start + 30000;
  const stale = f.call(action(first));
  assert.equal(stale.result, 'changed');
  assert.equal(f.item().status, 'active');
  const fresh = stale.items.find(item => item.id === first.id);
  assert.notEqual(fresh.revision, first.revision);
  assert.equal(f.call(action(first)).result, 'changed');
  f.at = start + 59998;
  assert.equal(f.call(action(latest)).result, 'saved');
  assert.equal(f.call(action(fresh)).result, 'changed');
  assert.equal(f.item().evidence.length, 1);
});

test('task card: editing one item leaves other open confirmations usable within their original deadline', async t => {
  const f = await fixture(t);
  await f.send('委托 20分钟后 synthetic-sibling');
  await f.authorize();
  const { items } = f.call(locate(f.id));
  const first = items.find(row => row.id === f.id);
  const sibling = items.find(row => row.id !== first.id);
  f.at += 10000;
  const second = f.preview();
  assert.notEqual(first.revision, second.revision);
  assert.equal(f.call(action(sibling, 'pause')).result, 'saved');
  f.at += 19999;
  assert.equal(f.call(action(first)).result, 'saved');
  assert.equal(f.call(action(second)).result, 'changed');
  assert.equal(f.call(action(sibling, 'pause')).result, 'changed');
  assert.equal(f.item().evidence.length, 1);
  assert.equal(f.tasks.get(sibling.id).status, 'paused');
});

test('task card: grant expiry, stale 30 second views and clock rollback cannot revive a revision', async t => {
  const f = await fixture(t);
  await f.authorize();
  const old = action(f.preview());
  const start = f.at;
  f.at += 30000;
  f.service.workspace.publicKey();
  f.at = start + 500;
  const stale = f.call(old);
  assert.equal(stale.result, 'changed');
  assert.notEqual(stale.items[0].revision, old.revision);
  const late = action(f.preview());
  f.at += 30000;
  assert.equal(f.call(late).result, 'changed');
  const fresh = action(f.preview());
  f.at = start + 900000;
  assert.deepEqual(f.call(fresh), denied);
  f.at -= 60000;
  assert.deepEqual(f.call(locate(f.id)), denied);
  assert.equal(f.item().status, 'active');
});

test('task card: grant revocation, owner changes outside the heartbeat, fresh grant and history mode', async t => {
  const f = await fixture(t);
  await f.authorize();
  const first = action(f.preview());
  await f.send('撤销任务台');
  assert.deepEqual(f.call(first), denied);
  await f.authorize();
  assert.equal(f.call(first).result, 'changed');
  const second = action(f.preview());
  f.cfg.ownerQQ = '20002';
  f.service.summary();
  f.cfg.ownerQQ = '10001';
  assert.deepEqual(f.call(second), denied);
  await f.authorize();
  const current = action(f.preview());
  f.cfg.simulation.commitments.enabled = false;
  f.service.workspace.publicKey();
  await f.authorize();
  const listing = f.call(locate(f.id));
  assert.equal(listing.readOnly, true);
  assert.deepEqual(listing.items[0].actions, []);
  assert.deepEqual(f.call(current), denied);
  assert.equal(f.item().status, 'active');
});

test('task card: losing owner, writability or the preview deadline after SQL writes rolls everything back', async t => {
  for (const interrupt of [
    f => { f.cfg.ownerQQ = '20002'; }, f => { f.writable = false; },
    f => { f.at += 8000; }, f => { f.at += 1; },
    f => f.service.workspace.consent('撤销任务台', f.at, '999'),
  ]) {
    const f = await fixture(t);
    await f.authorize();
    const request = action(f.preview());
    f.at += 29999;
    const original = f.item();
    const complete = f.tasks.complete.bind(f.tasks);
    f.tasks.complete = (...args) => {
      const result = complete(...args);
      assert.equal(result.ok, true);
      interrupt(f);
      return result;
    };
    assert.deepEqual(f.call(request), denied);
    assert.deepEqual(f.item(), original);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM jobs WHERE type='commitment.check' AND state='pending'").n, 1);
  }
});

test('task card: strict envelopes reject added evidence, forged locators, malformed revisions and mismatched rows', async t => {
  const f = await fixture(t);
  await f.authorize();
  const item = f.preview();
  const complete = action(item);
  for (const request of [{ ...locate(item.id), revision: item.revision }, { ...complete, time: '2026-12-12 11:11' },
    { ...complete, owner: 'owner:10001' }, { ...complete, evidence: 'synthetic' },
    { ...complete, revision: 'a'.repeat(32) }, { ...complete, page: -1 }]) {
    assert.equal(validRequest(request), false);
    assert.equal(f.call(request), null);
  }
  assert.equal(f.call({ ...complete, revision: 'f'.repeat(64) }).result, 'changed');
  assert.equal(f.call({ ...complete, id: 'c_0000000000000000' }).result, 'changed');
  assert.equal(f.item().status, 'active');
});
