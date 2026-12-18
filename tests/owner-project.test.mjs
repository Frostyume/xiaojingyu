import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { readingPage } from '../runtime/kernel/owner-reading.js';

const base = Date.UTC(2026, 11, 15, 0, 30);
const kind = 'life-push-paper';
const key = 'private:10001';
const grant = 'a'.repeat(32);
const guardId = 'd'.repeat(64);
const link = i => 'https://arxiv.org/abs/2612.0100' + i;
const id = i => 'p_' + createHash('sha256').update(link(i)).digest('hex').slice(0, 16);
const pick = '第二篇放进文献库';
const batch = Outbox.lifeNoticeBatch(kind, 'life:push:paper:' + base);

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: base, online: true, writable: true, allowed: true, sent: [], pushes: [],
    receipt: '90000', route: { mode: 'project', grant, since: base - 60000 }, zone: 'Asia/Shanghai' };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: { enabled: true } } };
  f.feed = { at: base, revision: 'rev-A', projectConfigured: true,
    items: [0, 1, 2, 3, 4, 5, 6].map(i => ({ title: 'Paper ' + i,
      arxivId: '2612.0100' + i, projectMatch: i !== 0, githubMention: i === 4 })) };
  f.request = { revision: f.feed.revision, grant, slot: '2026-12-15', scheduledAt: base, batch };
  f.policy = {
    route: () => f.route,
    status: () => ({ state: 'active', timezone: f.zone }),
    accepts: args => Object.keys(f.request).every(k => f.request[k] === args[k]) && f.allowed,
  };
  const now = () => f.time;
  let seq = 0;
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      const guarded = guardDelegationDelivery(f.service, item);
      if (item.kind === 'notice') {
        const text = f.service.projectPapers.resolve(item);
        if (!text || guarded !== undefined) throw Object.assign(new Error('invalid synthetic notice'), { permanent: true });
        f.pushes.push(text);
      } else f.sent.push(guarded ?? payload.text);
      return { message_id: f.receipt };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox,
      now, quietDelay: () => 0, quietHours: { enabled: false }, available: () => true,
      workspaceWritable: () => f.writable, papers: () => f.feed, projectPaperPolicy: f.policy });
  };
  f.restart();
  f.page = () => readingPage(db, 'owner:10001');
  f.send = (text, extra = {}) => f.service.handle({ kind: 'private', key, messageId: String(++seq),
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }] }, ...extra });
  f.prepare = (extra = {}) => f.service.projectPapers.prepare({ ...f.request, ...extra });
  f.submit = async (plan = f.prepare(), overrides = {}, multi = false) => {
    const part = { text: plan.text, transport: 'ws', lifeNotice: kind, guardId, ...overrides };
    const prepared = f.outbox.prepareBatch({ key, kind: 'notice', dedupeKey: batch, parts: multi ? [part, part] : [part] });
    try { return await prepared.send(0); } finally { prepared.close(); }
  };
  f.raw = () => f.outbox.findByDedupe(batch + '#0');
  return f;
}

test('owner project: one authorized push excludes history and saved IDs before selecting, with stable ordinals after a save', async t => {
  const f = fixture(t);
  await f.send('稍后读 ' + link(1));
  const excluded = [id(2)];
  const plan = f.prepare({ exclude: excluded });
  assert.deepEqual(plan.ids, [id(4), id(3), id(5)]);
  assert.match(plan.text, /^待核对项目论文 [a-f0-9]{32}$/);
  assert.equal(f.prepare(), null);
  excluded.push(id(4));
  plan.ids.reverse();
  assert.equal((await f.submit(plan)).state, 'sent');
  assert.equal(f.pushes.length, 1);
  const [body] = f.pushes;
  assert.match(body, /1\. Paper 4[\s\S]*摘要提及 GitHub[\s\S]*2\. Paper 3[\s\S]*3\. Paper 5/);
  assert.doesNotMatch(body, /Paper [0126]/);
  assert.doesNotMatch(JSON.stringify(f.raw().payload), /Paper |rev-A|arxiv.org|p_[a-f0-9]{16}/);
  assert.equal(f.outbox.validLifeNotice(f.raw()), true);
  assert.equal(f.service.projectPapers.resolve(f.raw()), null);
  f.time += 2000;
  await f.send('第一篇放进文献库');
  assert.ok(f.page().rows.some(r => r.id === id(4)));
  await f.send(pick + '，周末提醒我复现');
  const prompt = f.sent.at(-1);
  assert.ok(prompt.includes(id(3)));
  f.time += 2000;
  await f.send(prompt.match(/确认复现 [a-f0-9]{12}/)[0]);
  assert.ok(f.page().rows.some(r => r.id === id(3)));
  assert.equal(f.service.tasks.list()[0].goal, '复现文献 ' + id(3));
});

test('owner project: fail closed without a current source, approved slot and novel candidates', t => {
  const f = fixture(t);
  for (const patch of [{ grant: 'A'.repeat(32) }, { scheduledAt: base + 1 }, { batch: 'bad' },
    { revision: 'other' }, { slot: '2026-12-16' }, { exclude: ['bad'] }, { exclude: 'bad' },
    { exclude: [1, 2, 3, 4, 5, 6].map(id) }]) assert.equal(f.prepare(patch), null);
  for (const route of [{ mode: 'standard' }, { mode: 'blocked' }, { mode: 'project', grant: 'f'.repeat(32) },
    { mode: 'project', grant, since: base + 1 }]) {
    f.route = route;
    assert.equal(f.prepare(), null);
  }
  f.route = { mode: 'project', grant };
  f.allowed = 1;
  assert.equal(f.prepare(), null);
  f.allowed = true;
  f.zone = 'America/Los_Angeles';
  assert.equal(f.prepare(), null);
  f.zone = 'Asia/Shanghai';
  f.feed.projectConfigured = false;
  assert.equal(f.prepare(), null);
  f.feed = null;
  assert.equal(f.prepare(), null);
  f.policy = null;
  f.restart();
  assert.equal(f.prepare(), null);
});

test('owner project: the 30 minute follow-up starts at the original delivery, never before it', async t => {
  for (const delta of [0, 2000, 1799000, 1800000]) {
    const f = fixture(t);
    f.online = false;
    await f.submit();
    assert.equal(f.service.projectPapers.resolve(f.raw()), null);
    assert.equal(f.pushes.length, 0);
    f.time += 3600000;
    f.online = true;
    await f.outbox.drain(10);
    assert.equal(f.pushes.length, 1);
    f.time += delta;
    await f.send(pick);
    assert.equal(f.page().total, Number(delta > 0 && delta < 1800000));
  }
});

test('owner project: pending push rechecks dispatch identity, source, competition, selection and authorization', async t => {
  for (const mode of ['owner', 'writable', 'revoked', 'replacement', 'source', 'reorder', 'saved', 'manual', 'later',
    'restart', 'tomorrow', 'text', 'guard', 'parts', 'other-kind', 'opaque', 'exception']) {
    const f = fixture(t);
    f.online = false;
    const plan = f.prepare();
    const patch = mode === 'other-kind' ? { lifeNotice: 'life-push-github' }
      : mode === 'opaque' ? { text: '待核对项目论文 ' + '0'.repeat(32) } : {};
    await f.submit(plan, patch, mode === 'parts');
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'writable') f.writable = false;
    if (mode === 'revoked') f.allowed = false;
    if (mode === 'replacement') f.route.grant = 'c'.repeat(32);
    if (mode === 'source') f.feed.revision = 'rev-B';
    if (mode === 'reorder') f.feed.items[1].githubMention = true;
    if (mode === 'saved') await f.send('稍后读 ' + link(4));
    if (mode === 'manual') await f.send('今日论文');
    if (mode === 'later') f.outbox.enqueue({ key, kind: 'notice', dedupeKey: 'later', payload: { lifeNotice: kind } });
    if (mode === 'restart') f.restart();
    if (mode === 'tomorrow') f.time = Date.UTC(2026, 11, 15, 16);
    if (mode === 'text') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','bad')");
    if (mode === 'guard') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.guardId',?)", 'e'.repeat(64));
    if (mode === 'exception') f.policy.accepts = () => { throw new Error('PRIVATE'); };
    f.online = true;
    await f.outbox.drain(10);
    assert.equal(f.pushes.length, 0, mode);
  }
});

test('owner project: ordinal requires the same sent receipt, approved day and current policy, without fallback', async t => {
  for (const mode of ['restart', 'superseded', 'late', 'approval', 'new-day', 'missing', 'wrong', 'stamp', 'tamper',
    'pending', 'changed', 'owner', 'competing', 'manual']) {
    const f = fixture(t);
    if (mode === 'new-day') f.time = Date.UTC(2026, 11, 15, 15, 59, 59);
    if (mode === 'pending') { await f.send('今日论文'); f.time += 2000; f.online = false; }
    if (mode === 'missing') f.receipt = '0';
    await f.submit();
    f.time += 2000;
    if (mode === 'manual') { await f.send('今日论文'); f.time += 2000; }
    if (mode === 'restart') f.restart();
    if (mode === 'superseded') f.feed.revision = 'next';
    if (mode === 'late') f.time += 1800000;
    if (mode === 'approval') f.route.grant = 'c'.repeat(32);
    if (mode === 'owner') { f.cfg.ownerQQ = '20002'; f.service.summary(); f.cfg.ownerQQ = '10001'; }
    if (mode === 'wrong') f.db.run("UPDATE outbox SET result_json=NULL");
    if (mode === 'stamp') f.db.run("UPDATE outbox SET updated_at=updated_at+1");
    if (mode === 'tamper') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','bad')");
    if (mode === 'changed') f.feed.items[1].title = 'changed';
    if (mode === 'competing') f.outbox.enqueue({ key, kind: 'notice', dedupeKey: 'later', payload: { lifeNotice: kind } });
    await f.send(mode === 'manual' ? '第一篇放进文献库' : pick);
    if (mode === 'manual') assert.equal(f.page().rows[0].id, id(0));
    else assert.equal(f.page().total, 0, mode);
  }
});

test('owner project: private grant command and placeholder are routed only to the policy', async t => {
  const f = fixture(t);
  const input = '开启项目论文推送';
  const calls = [];
  f.policy.request = text => text.startsWith(input);
  f.policy.handle = (...args) => { calls.push(args); return true; };
  assert.equal(await f.send(input, { kind: 'group' }), false);
  assert.equal(await f.send(input), true);
  assert.equal(await f.send(input + '\n另一个操作'), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], input);
  assert.equal(calls[0][1], key);
  assert.match(calls[0][2], /^commitment-reply:[0-9a-f]{64}$/);
  assert.equal(calls[0][3], base);
  assert.equal(calls[1][0], '');
  const item = { kind: 'commitment-reply', key, dedupeKey: calls[0][2], payload: {
    owner: 'owner:10001', type: 'command_reply', paperGrantRef: 'opaque', text: '请在主人私聊重新申请每日项目论文。' } };
  assert.throws(() => guardDelegationDelivery(null, item), err => !!err.holdMs);
  assert.throws(() => f.service.guard(item), err => err.permanent);
  f.policy.isReply = p => p.paperGrantRef === 'opaque';
  f.policy.delivery = () => '已核对';
  assert.equal(f.service.guard(item), '已核对');
});
