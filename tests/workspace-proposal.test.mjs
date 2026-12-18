import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createProposalWorkspace } from '../runtime/kernel/workspace-proposal.js';

const instant = new Date(2026, 4, 11, 8, 30, 0, 346).getTime();
const formatTime = ms => {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-') +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
};
const makePlan = n => ({
  id: String(n).padStart(32, '0'), goal: '整理材料' + n, first: formatTime(instant + 3600000),
  count: n + 1, expiresAt: instant + 500000,
  proof: Object.freeze({ toJSON() { throw new Error('proof must not be serialized'); } }),
});
const taskId = 'c_1234567890abcdef';
const denied = { state: 'denied' };

function fixture(start = true) {
  const f = { now: instant, owner: 'owner:12345', session: 'private:12345', enabled: true, lock: true,
    rows: [makePlan(1), makePlan(2)], calls: [], previews: 0, invalidations: 0, commits: 0, rollbacks: 0 };
  const tasks = {}, outbox = {};
  let transaction = false, command = false, issued = [];
  const approvals = {
    desktopPreview(input) {
      f.previews++;
      assert.deepEqual(input, { owner: 'owner:12345', session: 'private:12345', outbox, formatTime });
      issued = f.rows.map(r => r.proof);
      return f.rows;
    },
    desktopCurrent({ owner, session, proof }) {
      return owner === f.owner && session === f.session && issued.includes(proof) &&
        f.rows.some(row => row.proof === proof && row.expiresAt > f.now);
    },
    desktopDecide(options) {
      assert.equal(transaction && command, true);
      assert.equal(options.tasks, tasks);
      assert.equal(approvals.desktopCurrent(options), true);
      assert.match(options.eventId, /^[a-f0-9]{64}$/);
      f.calls.push(options);
      f.during?.();
      return f.result ?? { ok: true, task: options.accept ? { id: taskId, note: 'not for display' } : null };
    },
  };
  const db = {
    transaction(fn) {
      transaction = true;
      try {
        f.wait?.();
        const value = fn();
        f.commits++;
        return value;
      } catch (error) { f.rollbacks++; throw error; }
      finally { transaction = false; }
    },
  };
  f.api = createProposalWorkspace({
    db, owner: () => f.owner, target: () => f.session, allowed: () => f.enabled, now: () => f.now,
    tasks, formatTime, approvalSource: { approvals, outbox },
    runCommand(fn) { command = true; try { return fn(); } finally { command = false; } },
    invalidate() { f.invalidations++; },
  });
  f.exec = (op, body = {}, peer = 'peer-a', end = f.now + 8000) =>
    f.api.execute(peer, { op, ...body }, end, () => f.lock);
  f.start = () => {
    const request = f.exec('proposalConnect');
    assert.equal(request.state, 'pending');
    const consent = f.api.consent('授权单次审批 ' + request.code, f.now, 5);
    assert.match(consent.id, /^[a-f0-9]{64}$/);
    assert.equal(f.api.active(consent.id), false);
    consent.committed();
    f.id = consent.id;
    assert.equal(f.api.active(f.id), true);
    return consent;
  };
  f.decision = { turn: 'a'.repeat(32), id: f.rows[0].id, accept: true };
  if (start) f.start();
  return f;
}

test('an independent private grant freezes the original delivered set, never a code or proof on the page', () => {
  const f = fixture(false);
  assert.deepEqual(f.exec('proposalRead'), denied);
  const p = f.exec('proposalConnect');
  assert.match(p.code, /^[0-9a-f]{12}$/);
  assert.deepEqual(Object.keys(p).sort(), ['code', 'state', 'until']);
  assert.equal(p.until, instant + 120000);
  assert.deepEqual(f.exec('proposalRead'), p);
  assert.equal(f.exec('proposalConnect', {}, 'peer-b').state, 'busy');
  assert.deepEqual(f.exec('proposalRead', {}, 'peer-b'), denied);
  assert.equal(f.api.consent('授权任务台 ' + p.code, instant, 7).committed, undefined);
  f.rows.push(makePlan(3));
  f.now += 10000;
  const receipt = f.start();
  f.now += 1000;
  receipt.committed();
  const ready = f.exec('proposalRead');
  assert.equal(ready.state, 'ready');
  assert.equal(ready.until, instant + 130000);
  assert.equal(f.previews, 1);
  assert.deepEqual(ready.proposal.rows, f.rows.slice(0, 2).map(({ proof, ...fields }) => fields));
  assert.doesNotMatch(JSON.stringify(ready), /proof|code|owner|session|private/);
  ready.proposal.rows[0].goal = 'modified copy';
  assert.equal(f.exec('proposalRead').proposal.rows[0].goal, '整理材料1');
  assert.deepEqual(f.exec('proposalDecide', { ...f.decision, id: f.rows[2].id }), denied);
  assert.equal(f.calls.length, 0);
});

test('approval and rejection each consume the entire grant and return only the matching result', () => {
  for (const accept of [true, false]) {
    const f = fixture();
    const body = { ...f.decision, accept };
    assert.deepEqual(f.exec('proposalDecide', body), denied);
    assert.equal(f.calls.length, 0);
    const ready = f.exec('proposalRead');
    assert.equal(ready.state, 'ready');
    assert.deepEqual(f.exec('proposalDecide', body, 'peer-b'), denied);
    assert.deepEqual(f.exec('proposalDecide', body), {
      state: 'decided', id: body.id, accept, taskId: accept ? taskId : null,
    });
    assert.equal(f.api.active(f.id), false);
    assert.deepEqual(f.exec('proposalDecide', body), denied);
    assert.deepEqual(f.exec('proposalDecide', { ...body, id: f.rows[1].id }), denied);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].proof, f.rows[0].proof);
    assert.equal(f.calls[0].accept, accept);
    assert.equal(f.commits, 1);
    assert.equal(f.invalidations, 1);
  }
});

test('empty, invalid, masked or ambiguous previews cannot yield a grant', () => {
  const none = fixture(false);
  none.rows = [];
  assert.deepEqual(none.exec('proposalConnect'), { state: 'empty' });
  for (const change of [
    f => { f.rows = Array.from({ length: 9 }, (_, i) => makePlan(i + 1)); },
    f => { f.rows[0].id = f.rows[1].id; },
    f => { f.rows[0].proof = f.rows[1].proof; },
    f => { f.rows[0].count = 32; },
    f => { f.rows[0].expiresAt = instant; },
    f => { f.rows[0].goal = '确认委托 123456'; },
    f => { f.rows[0].goal = '收集\n材料'; },
    f => { f.rows[0].goal = '收集\u200b材料'; },
    f => { f.rows[0].first = '2026-02-30 09:00'; },
  ]) {
    const f = fixture(false);
    change(f);
    assert.deepEqual(f.exec('proposalConnect'), denied);
    assert.deepEqual(f.exec('proposalRead'), denied);
  }
});

test('a short original deadline caps both stages. A late callback, rollback or changed receipt never revives them', () => {
  const short = fixture(false);
  short.rows[1].expiresAt = instant + 20000;
  assert.equal(short.exec('proposalConnect').until, instant + 20000);
  short.start();
  assert.equal(short.exec('proposalRead').until, instant + 20000);
  short.now += 20000;
  assert.deepEqual(short.exec('proposalRead'), denied);
  short.now--;
  assert.deepEqual(short.exec('proposalRead'), denied);
  for (const lose of [
    f => { f.now += 120000; },
    f => { f.now--; },
    f => { f.enabled = false; },
    f => { f.session = 'group:12345'; },
    f => { f.rows.pop(); },
    f => { f.rows[0].proof = Object.freeze({}); },
    f => { f.api.observeOwner('owner:98765'); f.api.observeOwner(f.owner); },
    f => { f.exec('proposalClose'); },
    f => { f.api.consent('撤销单次审批', f.now, 8); },
  ]) {
    const f = fixture(false);
    const p = f.exec('proposalConnect');
    const receipt = f.api.consent('授权单次审批 ' + p.code, f.now, 5);
    lose(f);
    receipt.committed();
    assert.equal(f.api.active(receipt.id), false);
    assert.deepEqual(f.exec('proposalRead'), denied);
  }
});

test('fresh QQ consent, strict request shape and matching page required', () => {
  const f = fixture(false);
  const p = f.exec('proposalConnect');
  for (const [stamp, id] of [[instant - 347, 9], [instant + 1, 9], [null, 1], [instant, '0'], [instant, ' ']]) {
    assert.equal(f.api.consent('授权单次审批 ' + p.code, stamp, id).committed, undefined);
  }
  f.start();
  f.api.consent('撤销单次审批', instant - 347, 8);
  f.exec('proposalClose', {}, 'peer-b');
  assert.equal(f.exec('proposalRead').state, 'ready');
  for (const change of [{ accept: 1 }, { accept: 'false' }, { turn: 'bad' }, { id: 'bad' }, { code: 123456 }]) {
    assert.deepEqual(f.exec('proposalDecide', { ...f.decision, ...change }), denied);
  }
  assert.equal(f.calls.length, 0);
  f.api.consent('撤销单次审批', instant - 346, 9);
  assert.equal(f.api.active(f.id), false);
  assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
});

test('a stale 30-second screen cannot decide. Re-reading rotates handles but retains the frozen plans and proofs', () => {
  for (const waited of [false, true]) {
    const f = fixture();
    const initial = f.exec('proposalRead');
    f.now += 1000;
    assert.deepEqual(f.exec('proposalRead'), initial);
    f.now += waited ? 29999 : 30000;
    if (waited) f.wait = () => { f.now++; };
    assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
    assert.equal(f.calls.length, 0);
    assert.equal(f.api.active(f.id), true);
    const refreshed = f.exec('proposalRead');
    assert.equal(refreshed.until, initial.until);
    for (const [index, row] of refreshed.proposal.rows.entries()) {
      const old = initial.proposal.rows[index];
      assert.notEqual(old.id, row.id);
      assert.deepEqual({ ...row, id: old.id }, old);
    }
    assert.equal(f.previews, 1);
    assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
    const id = refreshed.proposal.rows[0].id;
    assert.equal(f.exec('proposalDecide', { ...f.decision, id, turn: 'b'.repeat(32) }).state, 'decided');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].proof, f.rows[0].proof);
  }
});

test('a view expiring during the mutation rolls back and closes the consumed grant', () => {
  const f = fixture();
  f.exec('proposalRead');
  f.now += 29999;
  f.during = () => { f.now++; };
  assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
  assert.equal(f.calls.length, 1);
  assert.equal(f.rollbacks, 1);
  assert.equal(f.api.active(f.id), false);
});

test('the transaction rechecks authority, frozen proofs, deadline and lock after waiting', () => {
  for (const lose of [
    f => { f.now += 8000; },
    f => { f.lock = false; },
    f => { f.rows.pop(); },
    f => { f.enabled = false; },
    f => { f.api.observeOwner('owner:98765'); },
    f => { f.api.consent('撤销单次审批', f.now, 8); },
  ]) {
    const f = fixture();
    f.exec('proposalRead');
    f.wait = () => lose(f);
    assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
    assert.equal(f.calls.length, 0);
    assert.equal(f.api.active(f.id), false);
  }
});

test('authority loss during a write and malformed outcomes roll back. No failed decision is retried', () => {
  for (const change of [
    f => { f.during = () => { f.now += 8000; }; },
    f => { f.during = () => { f.lock = false; }; },
    f => { f.during = () => { f.enabled = false; }; },
    f => { f.during = () => { throw new Error('private detail'); }; },
    f => { f.result = { ok: true, task: null }; },
  ]) {
    const f = fixture();
    f.exec('proposalRead');
    change(f);
    assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
    assert.equal(f.rollbacks, 1);
    assert.equal(f.invalidations, 0);
    assert.equal(f.api.active(f.id), false);
    assert.deepEqual(f.exec('proposalDecide', f.decision), denied);
    assert.equal(f.calls.length, 1);
  }
});

// Real command handler, receipt ledger, task queue and encrypted mailbox.
// Only the QQ gateway is substituted. No tick executes scheduled work.
function ownerMailbox(t) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-proposal-'));
  const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
  t.after(() => {
    db.close();
    for (const file of [request, answer]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const settings = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: settings } };
  const f = { db, cfg, settings, at: instant, review: createIdentity(), manager: createIdentity() };
  const now = () => f.at;
  let serial = 0, delivered;
  f.turn = () => (++serial).toString(16).padStart(32, '0');
  const outbox = new Outbox({ db, now, isReady: () => true, async deliver(payload, item) {
    f.rendered = guardDelegationDelivery(service, item) ?? payload.text;
    f.checkDelivery = () => guardDelegationDelivery(service, item);
    delivered = item.dedupeKey;
    return { message_id: ++serial };
  } });
  const service = bindOwnerCommitments({ cfg, db, now, jobs: new JobQueue({ db, now }), outbox,
    available: () => true, workspaceWritable: () => true, quietHours: { enabled: false }, quietDelay: () => 0,
    requireAuthorization: true });
  const { workspace, tasks } = service;
  f.tasks = tasks;
  f.observe = () => service.summary();
  f.jobs = id => db.all("SELECT state FROM jobs WHERE job_key=? AND type='commitment.check'", id).map(r => r.state);
  f.qq = async text => {
    f.at += 2000;
    delivered = null;
    f.rendered = null;
    const messageId = String(++serial);
    const handled = await service.handle({ kind: 'private', key: 'private:' + cfg.ownerQQ, messageId,
      event: { message_type: 'private', message_id: messageId, user_id: cfg.ownerQQ, time: Math.floor(f.at / 1000),
        message: [{ type: 'text', data: { text } }] } });
    assert.equal(handled, true);
    const row = outbox.findByDedupe(delivered);
    assert.equal(row?.state, 'sent');
    assert.ok(row.result.message_id > 0);
    return row.payload.text;
  };
  // Allow one QQ decision to arrive after posting a desktop decision but
  // before the next mailbox poll, without sleeps or simultaneous writers.
  f.post = (peer, body) => {
    const nonce = (++serial).toString(16).padStart(32, '0');
    const packet = peer.seal(workspace.publicKey(), { at: f.at, nonce, body });
    fs.rmSync(answer, { force: true });
    fs.writeFileSync(request, JSON.stringify(packet), { flag: 'wx' });
    return () => {
      workspace.poll(dir, () => true);
      const result = peer.open(JSON.parse(fs.readFileSync(answer, 'utf8')));
      assert.equal(result.nonce, nonce);
      return result.reply;
    };
  };
  f.rpc = (peer, body) => f.post(peer, body)();
  f.taskAccess = async () => {
    const pending = f.rpc(f.manager, { op: 'connect' });
    assert.equal(pending.state, 'pending');
    await f.qq('授权任务台 ' + pending.code);
  };
  return f;
}

async function dailyFlow(t) {
  const f = ownerMailbox(t);
  f.authorize = async () => {
    const pending = f.rpc(f.review, { op: 'proposalConnect' });
    assert.equal(pending.state, 'pending');
    await f.qq('授权单次审批 ' + pending.code);
    const shown = f.rpc(f.review, { op: 'proposalRead' });
    assert.equal(shown.state, 'ready');
    const [plan] = shown.proposal.rows;
    assert.equal(plan.goal, '整理日记');
    assert.equal(plan.first, '2026-05-11 09:30');
    return { op: 'proposalDecide', id: plan.id, turn: f.turn(), accept: true };
  };
  const original = await f.qq('委托 每天 09:30 整理日记 共 3 次');
  f.code = original.match(/确认委托 (\d{6})/)[1];
  f.at += 2000;
  return f;
}

test('approved daily follow-up uses an independent task grant and exact id, and QQ cancellation retires its job and open tickets', async t => {
  const f = await dailyFlow(t);
  const decision = await f.authorize();
  const approved = f.rpc(f.review, decision);
  assert.equal(approved.state, 'decided');
  const id = approved.taskId;
  const lookup = { op: 'locate', id };
  assert.deepEqual(f.jobs(id), ['pending']);
  assert.deepEqual(f.rpc(f.review, lookup), denied);
  assert.deepEqual(f.rpc(f.manager, lookup), denied);
  await f.qq('撤销单次审批');
  assert.equal(f.tasks.get(id).status, 'active');
  await f.qq('委托 30分钟后 另一事项');
  await f.taskAccess();
  assert.deepEqual(f.rpc(f.review, lookup), denied);
  const page = f.rpc(f.manager, lookup);
  assert.equal(page.state, 'ready');
  assert.equal(page.readOnly, false);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].goal, '另一事项');
  const other = page.items[0];
  const row = page.items.find(item => item.id === id);
  assert.equal(row.goal, '整理日记');
  assert.equal(row.cadence, 'daily');
  assert.equal(row.limit, 3);
  assert.equal(row.next, '2026-05-11 09:30');
  assert.ok(row.actions.includes('cancel'));
  const missingId = ['c_0000000000000000', 'c_1111111111111111', 'c_2222222222222222']
    .find(value => page.items.every(item => item.id !== value));
  const missing = f.rpc(f.manager, { op: 'locate', id: missingId });
  assert.equal(missing.result, 'missing');
  assert.ok(missing.items.length && missing.items.every(item => item.id !== missingId));
  const close = { op: 'cancel', id, page: page.page, revision: row.revision };
  assert.equal(f.rpc(f.manager, { ...close, revision: other.revision }).result, 'changed');
  assert.equal(f.tasks.get(id).status, 'active');
  assert.equal(f.tasks.get(other.id).status, 'active');
  const mobile = await f.qq('查询委托 ' + id);
  assert.equal(mobile, [id, '进行中', row.next, row.goal].join(' · '));
  await f.qq('撤销委托 ' + id);
  assert.equal(await f.qq('查询委托 ' + id), id + ' · 已取消 · 整理日记');
  assert.equal(f.rpc(f.manager, close).result, 'changed');
  assert.deepEqual(f.rpc(f.review, decision), denied);
  assert.match(await f.qq('确认委托 ' + f.code), /已使用/);
  assert.deepEqual(f.jobs(id), ['cancelled']);
  assert.deepEqual(f.jobs(other.id), ['pending']);
  assert.equal(f.tasks.list().length, 2);
  const stopped = f.rpc(f.manager, lookup).items.find(item => item.id === id);
  assert.equal(stopped.status, 'cancelled');
  assert.deepEqual(stopped.actions, []);
});

test('the QQ approval winning against an already posted desktop decision leaves exactly one task and one schedule', async t => {
  const f = await dailyFlow(t);
  await f.taskAccess();
  const decision = await f.authorize();
  assert.equal(f.rpc(f.manager, { op: 'approvals' }).approvals.rows[0].receipt, 'sent');
  assert.deepEqual(f.rpc(f.manager, decision), denied);
  const poll = f.post(f.review, decision);
  await f.qq('确认委托 ' + f.code);
  assert.deepEqual(poll(), denied);
  assert.deepEqual(f.rpc(f.review, { ...decision, turn: 'f'.repeat(32) }), denied);
  const [only] = f.tasks.list();
  assert.equal(f.tasks.list().length, 1);
  assert.equal(only.authorization.source, 'qq_daily_confirmed');
  assert.deepEqual(f.jobs(only.id), ['pending']);
  const page = f.rpc(f.manager, { op: 'locate', id: only.id });
  assert.equal(page.items.find(item => item.id === only.id).goal, '整理日记');
  assert.deepEqual(f.rpc(f.manager, { op: 'approvals' }).approvals.rows, []);
});

test('observing another owner revokes both grants; new owners cannot locate prior tasks and history grants stay read-only', async t => {
  const f = await dailyFlow(t);
  await f.taskAccess();
  const decision = await f.authorize();
  f.cfg.ownerQQ = '20002';
  f.observe();
  f.cfg.ownerQQ = '10001';
  assert.deepEqual(f.rpc(f.review, decision), denied);
  assert.deepEqual(f.rpc(f.manager, { op: 'list', page: 0 }), denied);
  assert.equal(f.tasks.list().length, 0);
  const next = await f.authorize();
  assert.deepEqual(f.rpc(f.review, decision), denied);
  const { taskId: id } = f.rpc(f.review, next);
  const lookup = { op: 'locate', id };
  await f.taskAccess();
  const [row] = f.rpc(f.manager, lookup).items;
  const cancel = { op: 'cancel', id, revision: row.revision, page: 0 };
  f.cfg.ownerQQ = '20002';
  await f.taskAccess();
  const other = f.rpc(f.manager, lookup);
  assert.equal(other.result, 'missing');
  assert.deepEqual(other.items, []);
  assert.doesNotMatch(JSON.stringify(other), /整理日记/);
  assert.equal(await f.qq('查询委托 ' + id), '找不到这项委托。');
  f.cfg.ownerQQ = '10001';
  f.settings.enabled = false;
  await f.taskAccess();
  const history = f.rpc(f.manager, lookup);
  assert.equal(history.readOnly, true);
  assert.equal(history.items[0].id, id);
  assert.deepEqual(history.items[0].actions, []);
  assert.deepEqual(f.rpc(f.manager, cancel), denied);
  assert.deepEqual(f.rpc(f.manager, { ...cancel, revision: history.items[0].revision }), denied);
  assert.deepEqual(f.rpc(f.review, { op: 'proposalConnect' }), denied);
  assert.deepEqual(f.jobs(id), ['pending']);
});

const project = {
  goal: '复现论文结果', acceptance: '汇总表逐项一致', steps: ['准备数据', '核对表格'],
  weekday: 5, time: '18:00', count: 6,
};
const connectProject = { op: 'trackConnect', plan: project };
const readProject = { op: 'trackRead' };

function projectFlow(t) {
  const f = ownerMailbox(t);
  f.send = async text => {
    await f.qq(text);
    // The outgoing payload can be a placeholder. Only the actual owner sees the short receipt.
    return f.rendered;
  };
  f.noPlan = () => {
    assert.deepEqual(f.tasks.list(), []);
    assert.deepEqual(f.db.all("SELECT job_key FROM jobs WHERE type='commitment.check'"), []);
    assert.deepEqual(f.db.all("SELECT key FROM meta WHERE key GLOB 'whale-goal-*'"), []);
  };
  f.prepare = async (accept = true) => {
    const pending = f.rpc(f.review, connectProject);
    assert.deepEqual(Object.keys(pending).sort(), ['code', 'state', 'until']);
    assert.equal(pending.state, 'pending');
    assert.match(pending.code, /^[0-9a-f]{12}$/);
    assert.ok(pending.until > f.at && pending.until <= f.at + 120000);
    f.noPlan();
    const receipt = await f.send('授权项目跟进 ' + pending.code);
    assert.match(receipt, /^已授权此 DSH 页面确认一次项目跟进/);
    assert.doesNotMatch(receipt, /复现论文结果|汇总表逐项一致|准备数据|核对表格/);
    f.checkGrant = f.checkDelivery;
    assert.doesNotThrow(f.checkGrant);
    f.noPlan();
    const ready = f.rpc(f.review, readProject);
    assert.equal(ready.state, 'ready');
    assert.match(ready.id, /^[a-f0-9]{32}$/);
    assert.ok(ready.until > f.at && ready.until <= f.at + 120000);
    assert.deepEqual(ready, { state: 'ready', id: ready.id, plan: project, first: '2026-05-15 18:00', until: ready.until });
    f.noPlan();
    f.until = ready.until;
    return { op: 'trackDecide', id: ready.id, accept, turn: f.turn() };
  };
  return f;
}

test('project tracking: one desktop decision creates one weekly goal; QQ receipts advance the same task shown by locate', async t => {
  const f = projectFlow(t);
  const decision = await f.prepare();
  assert.deepEqual(f.rpc(f.manager, readProject), denied);
  assert.deepEqual(f.rpc(f.manager, decision), denied);
  f.noPlan();
  const result = f.rpc(f.review, decision);
  const id = result.taskId;
  assert.match(id, /^c_[a-f0-9]{16}$/);
  assert.deepEqual(result, { state: 'decided', id: decision.id, accept: true, taskId: id });
  assert.throws(f.checkGrant, { permanent: true });
  assert.deepEqual(f.rpc(f.review, decision), denied);
  assert.deepEqual(f.rpc(f.review, { ...decision, turn: f.turn() }), denied);
  assert.deepEqual(f.rpc(f.review, connectProject), { state: 'duplicate' });
  const [task] = f.tasks.list();
  assert.equal(f.tasks.list().length, 1);
  assert.equal(task.id, id);
  assert.equal(task.owner, 'owner:10001');
  assert.equal(task.target_session, 'private:10001');
  assert.equal(task.authorization.source, 'dsh_weekly_confirmed');
  assert.equal(task.recurrence.kind, 'weekly');
  assert.equal(task.recurrence.count, project.count);
  assert.equal(task.recurrence.stepCount, project.steps.length);
  assert.equal(formatTime(task.next_check_at), '2026-05-15 18:00');
  assert.deepEqual(f.jobs(id), ['pending']);
  const mobile = await f.send('查询委托 ' + id);
  assert.ok(mobile.includes(id) && mobile.includes(project.goal) && mobile.includes(project.acceptance));
  assert.match(mobile, /步骤进度 0\/2/);
  const locate = { op: 'locate', id };
  assert.deepEqual(f.rpc(f.review, locate), denied);
  await f.taskAccess();
  const row = () => f.rpc(f.manager, locate).items.find(item => item.id === id);
  const initial = row();
  assert.equal(initial.cadence, 'weekly');
  assert.equal(initial.goal, project.goal);
  assert.equal(initial.acceptance, project.acceptance);
  assert.equal(initial.limit, project.count);
  assert.equal(initial.next, '2026-05-15 18:00');
  assert.deepEqual(initial.steps, { accepted: 0, items: project.steps.map(title => ({ title, state: 'pending' })) });
  for (const [index, title] of project.steps.entries()) {
    const ref = id + ' 第' + (index + 1) + '步 ';
    const evidence = '仅私聊核对的记录' + (index + 1);
    const submitted = await f.send('提交步骤 ' + ref + evidence);
    const token = submitted.match(/短回执 ([0-9a-f]{8})/)?.[1];
    assert.ok(token && submitted.includes(evidence));
    const review = row();
    assert.deepEqual(review.steps.items[index], { title, state: 'review' });
    assert.doesNotMatch(JSON.stringify(review), /仅私聊核对的记录|短回执/);
    assert.ok(!JSON.stringify(review.steps).includes(token));
    const accepted = await f.send('验收步骤 ' + ref + token);
    assert.match(accepted, /步骤已通过验收/);
    const checked = row();
    assert.equal(checked.steps.accepted, index + 1);
    assert.deepEqual(checked.steps.items[index], { title, state: 'accepted' });
  }
  assert.equal(row().status, 'active');
  assert.match(await f.send('查询委托 ' + id), /全部步骤已通过.*尚未完成/);
  assert.deepEqual(f.jobs(id), ['pending']);
  await f.send('完成委托 ' + id);
  assert.equal(row().status, 'done');
  assert.deepEqual(f.jobs(id), ['cancelled']);
});

const weeklyCommand = (goal = project.goal) => '长期目标 ' + goal + '，验收 ' + project.acceptance +
  '，步骤 ' + project.steps.join('；') + '，每周五 ' + project.time + ' 共 ' + project.count + ' 次';
const duplicateWeekly = /^已有相同的项目跟进，未重复创建/;
async function proposeWeekly(f, goal) {
  const preview = await f.send(weeklyCommand(goal));
  assert.match(preview, /确认委托 [0-9]{6}/);
  return preview.match(/确认委托 [0-9]{6}/)[0];
}

test('project tracking: a QQ proposal confirmed after the desktop created the same plan cannot revive after cancellation', async t => {
  const f = projectFlow(t);
  const confirm = await proposeWeekly(f);
  const result = f.rpc(f.review, await f.prepare());
  assert.equal(result.state, 'decided');
  const id = result.taskId;
  assert.match(await f.send(confirm), duplicateWeekly);
  assert.deepEqual(f.tasks.list().map(task => task.id), [id]);
  assert.deepEqual(f.jobs(id), ['pending']);
  assert.match(await f.send('待确认委托'), /待确认委托 · 0 项/);
  await f.send('撤销委托 ' + id);
  assert.match(await f.send(confirm), /已使用/);
  assert.deepEqual(f.tasks.list().map(task => task.id), [id]);
  assert.deepEqual(f.jobs(id), ['cancelled']);
});

test('project tracking: a desktop goal blocks the matching QQ proposal, not another goal on the same schedule', async t => {
  const f = projectFlow(t);
  const result = f.rpc(f.review, await f.prepare());
  assert.equal(result.state, 'decided');
  const refused = await f.send(weeklyCommand());
  assert.match(refused, duplicateWeekly);
  assert.doesNotMatch(refused, /确认委托 [0-9]{6}/);
  assert.match(await f.send('待确认委托'), /待确认委托 · 0 项/);
  const distinct = '复现另一篇论文';
  const confirm = await proposeWeekly(f, distinct);
  assert.match(await f.send(confirm), /已确认长期目标/);
  const rows = f.tasks.list();
  assert.equal(rows.length, 2);
  const desktop = rows.find(r => r.id === result.taskId);
  const mobile = rows.find(r => r.goal === distinct);
  assert.equal(desktop.authorization.source, 'dsh_weekly_confirmed');
  assert.equal(mobile.authorization.source, 'qq_weekly_confirmed');
  assert.equal(mobile.next_check_at, desktop.next_check_at);
  assert.deepEqual(f.jobs(desktop.id), ['pending']);
  assert.deepEqual(f.jobs(mobile.id), ['pending']);
  assert.deepEqual(f.rpc(f.review, { op: 'trackConnect', plan: { ...project, goal: distinct } }), { state: 'duplicate' });
});

test('project tracking: a QQ confirmation beating the posted desktop decision wins exactly once', async t => {
  const f = projectFlow(t);
  const confirm = await proposeWeekly(f);
  const decision = await f.prepare();
  const poll = f.post(f.review, decision);
  assert.match(await f.send(confirm), /已确认长期目标/);
  assert.deepEqual(poll(), { state: 'duplicate' });
  assert.deepEqual(f.rpc(f.review, decision), denied);
  assert.deepEqual(f.rpc(f.review, connectProject), { state: 'duplicate' });
  const [only] = f.tasks.list();
  assert.equal(f.tasks.list().length, 1);
  assert.equal(only.authorization.source, 'qq_weekly_confirmed');
  assert.deepEqual(f.jobs(only.id), ['pending']);
});

test('project tracking: a pending code cannot authorize another route or survive close or its original deadline', async t => {
  for (const close of [true, false]) {
    const f = projectFlow(t);
    const pending = f.rpc(f.review, connectProject);
    assert.equal(pending.state, 'pending');
    assert.deepEqual(f.rpc(f.manager, connectProject), { state: 'busy' });
    await f.send('授权单次审批 ' + pending.code);
    assert.deepEqual(f.rpc(f.review, readProject), pending);
    if (close) assert.deepEqual(f.rpc(f.review, { op: 'trackClose' }), { state: 'closed' });
    else f.at = pending.until;
    assert.deepEqual(f.rpc(f.review, readProject), denied);
    assert.doesNotMatch(await f.send('授权项目跟进 ' + pending.code), /^已授权/);
    assert.deepEqual(f.rpc(f.review, readProject), denied);
    f.noPlan();
  }
});

test('project tracking: rejection, grant expiry, owner changes and revocation before a queued decision prevent creation', async t => {
  for (const mode of ['reject', 'timeout', 'switch', 'revoke']) {
    const f = projectFlow(t);
    const decision = await f.prepare(mode !== 'reject');
    if (mode === 'timeout') f.at = f.until;
    if (mode === 'switch') {
      f.cfg.ownerQQ = '20002';
      f.observe();
      f.cfg.ownerQQ = '10001';
    }
    const poll = f.post(f.review, decision);
    if (mode === 'revoke') assert.match(await f.send('撤销项目跟进'), /^已撤销项目跟进授权/);
    assert.deepEqual(poll(), mode === 'reject'
      ? { state: 'decided', id: decision.id, accept: false, taskId: '' } : denied, mode);
    assert.throws(f.checkGrant, { permanent: true });
    assert.deepEqual(f.rpc(f.review, { ...decision, accept: true, turn: f.turn() }), denied);
    f.noPlan();
  }
});

test('project tracking: job or audit failure rolls back the schedule and step seals and consumes the decision', async t => {
  for (const trigger of [
    "jobs WHEN NEW.type='commitment.check'",
    "meta WHEN NEW.key GLOB 'whale-track:*' AND EXISTS(SELECT 1 FROM jobs WHERE type='commitment.check')",
  ]) {
    const f = projectFlow(t);
    const decision = await f.prepare();
    let attempts = 0;
    f.db.raw.function('count_project_write', () => ++attempts);
    f.db.exec("CREATE TEMP TRIGGER fail_project AFTER INSERT ON " + trigger +
      " BEGIN SELECT count_project_write(); SELECT RAISE(ABORT, 'synthetic write failure'); END;");
    assert.deepEqual(f.rpc(f.review, decision), denied);
    assert.equal(attempts, 1);
    assert.deepEqual(f.db.all("SELECT key FROM meta WHERE key GLOB 'whale-track:*'"), []);
    f.noPlan();
    f.db.exec('DROP TRIGGER fail_project');
    assert.deepEqual(f.rpc(f.review, decision), denied);
    f.noPlan();
    const fresh = await f.prepare();
    assert.notEqual(fresh.id, decision.id);
    assert.deepEqual(f.rpc(f.review, decision), { state: 'stale' });
    const { taskId: id } = f.rpc(f.review, fresh);
    assert.deepEqual(f.jobs(id), ['pending']);
    assert.equal(f.tasks.list().length, 1);
  }
});
