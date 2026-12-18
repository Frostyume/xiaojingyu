import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { createOwnerBuilds } from '../runtime/kernel/owner-builds.js';

const base = new Date(2026, 11, 15, 9, 30).getTime();
const ask = '查看构建 acme/demo';
const code = /确认构建查询 [a-f0-9]{12}/;
const binding = 'b'.repeat(64);
function evidence(at = base) {
  return { state: 'failed', runId: 4321, attempt: 2, createdAt: at - 60000,
    sha: 'a'.repeat(40), jobId: 9876, step: 3, moreRuns: true, moreJobs: false,
    url: 'https://example.invalid', text: 'PRIVATE [CQ:at,qq=all]' };
}

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: base, sent: [], calls: [], transactions: [], reads: 0, online: true, allowed: true, writable: true,
    receipt: '90001', enabled: { enabled: true }, result: evidence() };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.enabled } };
  const now = () => f.time;
  f.access = { binding, repos: ['Acme/Demo'], async query(arg) {
    f.calls.push(arg);
    f.transactions.push(db.raw.isTransaction);
    if (f.error) throw new Error('PRIVATE');
    return f.result;
  } };
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: f.receipt };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox, now,
      available: () => true, workspaceApps: { available: () => f.allowed }, workspaceWritable: () => f.writable,
      buildAccess: () => { f.reads++; return f.access; }, quietDelay: () => 0 });
  };
  f.restart();
  let seq = 0;
  f.send = (text, extra = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: String(++seq),
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...event },
    ...extra,
  });
  f.request = async (text = ask, extra) => {
    assert.equal(await f.send(text, extra), true);
    const body = f.sent.at(-1);
    assert.match(body, code);
    assert.match(body, /Acme\/Demo.*本机时间/);
    assert.match(body, /最多 2 次只读请求/);
    assert.match(body, /2 分钟，\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} 失效.*取消构建查询/);
    f.time += 2000;
    return body.match(code)[0];
  };
  f.saved = () => JSON.stringify(db.all('SELECT payload_json, result_json, last_error FROM outbox'));
  return f;
}

test('owner builds: original owner only, explicit syntax and a unique configured repository', async t => {
  const f = fixture(t);
  const segment = { type: 'text', data: { text: ask } };
  for (const extra of [{ kind: 'group' }, { key: 'private:20002' }, { messageId: null },
    { event: { user_id: '20002', message: [segment] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, segment] } },
    { event: { user_id: '10001', message: [{ type: 'record' }, segment] } }]) {
    assert.equal(await f.send(ask, extra), false);
  }
  for (const text of ['看看构建', '查看构建的流程是什么', '请查看构建 acme/demo', '昨晚构建失败了吗']) {
    assert.equal(await f.send(text), false);
  }
  for (const text of ['查看构建 https://example.invalid/a/b', ask + ' 并部署', ask + '\n另一个指令',
    '确认构建查询 FFFFFFFFFFFF', '取消构建查询 然后继续']) assert.equal(await f.send(text), true);
  assert.equal(f.reads, 0);
  f.access.repos.push('other/repo');
  for (const text of ['查看构建', '昨晚构建', '看看昨晚构建为什么失败', '查看构建 elsewhere/repo']) await f.send(text);
  assert.doesNotMatch(f.sent.join('\n'), /Acme|other|elsewhere|确认构建查询|https?:/i);
  await f.request();
  assert.equal(f.calls.length, 0);
  assert.equal(f.service.tasks.list().length, 0);
});

test('owner builds: consent is bound to local windows and the result is a minimal failure sample', async t => {
  for (const [text, hour, night] of [[ask, 9, false], ['查看构建', 9, false], ['昨晚构建 acme/demo', 9, true],
    ['看看昨晚构建为什么失败？', 3, true], ['昨晚构建', 6, true]]) {
    const f = fixture(t);
    const at = f.time = new Date(2026, 11, 15, hour, 11, 22, 333).getTime();
    const since = night ? new Date(2026, 11, 14, 18).getTime() : at - 86400000;
    const before = night ? Math.min(at, new Date(2026, 11, 15, 6).getTime()) : at;
    f.result = evidence(before);
    const confirm = await f.request(text);
    assert.equal(f.calls.length, 0);
    await f.send(confirm);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.transactions, [false]);
    const { check, ...args } = f.calls[0];
    assert.deepEqual(args, { repo: 'Acme/Demo', since, before });
    assert.equal(check(), false);
    assert.match(f.sent[1], /失败运行 #4321.*第 2 次/);
    assert.match(f.sent[1], /提交 a{10}\n失败作业 #9876，失败步骤 #3/);
    assert.match(f.sent[1], /无法确定失败根因/);
    assert.match(f.sent[1], /仅核对首页/);
    assert.doesNotMatch(f.sent[1], /PRIVATE|https?:|CQ:|a{11}/);
    assert.doesNotMatch(f.saved(), /acme|demo|PRIVATE|确认构建|runId|jobId|失败作业|提交|a{40}|b{64}/i);
    assert.ok(!f.saved().includes(confirm.slice(-12)));
  }
});

test('owner builds: reject missing, damaged, premature, stale and replayed receipts', async t => {
  for (const mode of ['missing', 'zero', 'changed', 'delayed', 'pending', 'expired', 'rollback', 'same-time',
    'future', 'old', 'no-time', 'same-request', 'same-receipt', 'wrong-code', 'new-request', 'cancel', 'restart']) {
    const f = fixture(t);
    if (mode === 'missing') f.receipt = null;
    if (mode === 'zero') f.receipt = '0';
    let confirm = await f.request(ask, { messageId: 'origin' });
    if (mode === 'changed') f.db.run("UPDATE outbox SET result_json=? WHERE id=1", JSON.stringify({ message_id: '9988' }));
    if (mode === 'delayed') f.db.run('UPDATE outbox SET sent_at=?,updated_at=? WHERE id=1', f.time + 1, f.time + 1);
    if (mode === 'pending') f.db.run("UPDATE outbox SET state='pending',sent_at=NULL,result_json=NULL WHERE id=1");
    if (mode === 'expired') f.time = base + 120000;
    if (mode === 'rollback') f.time = base - 1000;
    const event = {}, extra = {};
    if (mode === 'same-time') event.time = base / 1000;
    if (mode === 'future') event.time = f.time / 1000 + 1;
    if (mode === 'old') event.time = base / 1000 - 1;
    if (mode === 'no-time') event.time = null;
    if (mode === 'same-request') extra.messageId = 'origin';
    if (mode === 'same-receipt') extra.messageId = f.receipt;
    if (mode === 'wrong-code') confirm = confirm.slice(0, -1) + (confirm.endsWith('f') ? '0' : 'f');
    if (mode === 'new-request') await f.request();
    if (mode === 'cancel') await f.send('取消构建查询');
    if (mode === 'restart') f.restart();
    await f.send(confirm, extra, event);
    assert.equal(f.calls.length, 0, mode);
  }
});

test('owner builds: pending approvals and results never survive changes, cancellation, expiry or restart', async t => {
  for (const phase of ['offer', 'confirm', 'result']) {
    for (const change of ['fresh', 'owner', 'denied', 'writable', 'disabled', 'binding', 'repo', 'restart', 'expiry', 'cancel', 'receipt']) {
      if (phase === 'offer' && change === 'receipt') continue;
      const f = fixture(t);
      let confirm;
      if (phase !== 'offer') confirm = await f.request();
      f.online = false;
      if (phase === 'offer') await f.send(ask);
      if (phase === 'result') await f.send(confirm);
      const before = f.sent.length;
      if (change === 'owner') f.cfg.ownerQQ = '20002';
      if (change === 'denied') f.allowed = false;
      if (change === 'writable') f.writable = false;
      if (change === 'disabled') f.enabled.enabled = false;
      if (change === 'binding') f.access.binding = 'c'.repeat(64);
      if (change === 'repo') f.access.repos = ['Other/Demo'];
      if (change === 'restart') f.restart();
      if (change === 'expiry') f.time += phase === 'result' ? 300000 : 120000;
      if (change === 'cancel') await f.send('取消构建查询');
      if (change === 'receipt') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=1');
      if (phase === 'confirm') await f.send(confirm);
      f.online = true;
      await f.outbox.drain(10);
      if (phase === 'confirm') assert.equal(f.calls.length, Number(change === 'fresh'), phase + '/' + change);
      else {
        const data = f.sent.slice(before).filter(body => /Acme|确认构建查询|失败运行/.test(body));
        assert.equal(data.length, Number(change === 'fresh'), phase + '/' + change);
        if (phase === 'offer' && change === 'fresh') {
          f.time += 2000;
          await f.send(data[0].match(code)[0]);
          assert.equal(f.calls.length, 1);
        }
      }
      assert.doesNotMatch(f.saved(), /acme|demo|PRIVATE|确认构建查询|失败作业/i);
    }
  }
});

test('owner builds: single use, concurrent duplicates, cooldown and no retry on failure', async t => {
  const f = fixture(t);
  const confirm = await f.request(ask, { messageId: 'ask' });
  await f.send(ask, { messageId: 'ask' });
  assert.equal(f.sent.length, 1);
  let resolve;
  f.result = new Promise(done => { resolve = done; });
  const first = f.send(confirm, { messageId: 'answer' });
  const check = f.calls[0].check;
  assert.equal(check(), true);
  await f.send(confirm, { messageId: 'answer' });
  await f.send(confirm);
  await f.send(ask);
  assert.equal(f.calls.length, 1);
  resolve(evidence());
  await first;
  assert.equal(check(), false);
  await f.send(ask);
  assert.match(f.sent.at(-1), /30 秒/);
  f.time += 30000;
  await f.send(confirm);
  assert.equal(f.calls.length, 1);
  f.error = true;
  const next = await f.request();
  await f.send(next);
  await f.send(next);
  assert.equal(f.calls.length, 2);
  assert.match(f.sent.at(-2), /不会自动重试/);
  assert.doesNotMatch(f.saved() + f.sent.join('\n'), /PRIVATE/);
});

test('owner builds: stop in-flight queries and discard late completion after revocation', async t => {
  for (const mode of ['binding', 'cancel', 'denied', 'expired', 'clock', 'receipt']) {
    const f = fixture(t);
    const confirm = await f.request();
    let resolve;
    f.result = new Promise(done => { resolve = done; });
    const started = f.send(confirm);
    const check = f.calls[0].check;
    assert.equal(check(), true);
    if (mode === 'binding') f.access.binding = 'd'.repeat(64);
    if (mode === 'cancel') await f.send('取消构建查询');
    if (mode === 'denied') f.allowed = false;
    if (mode === 'expired') f.time = base + 120000;
    if (mode === 'clock') f.time--;
    if (mode === 'receipt') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=1');
    assert.equal(check(), false);
    if (mode === 'receipt') f.db.run('UPDATE outbox SET result_json=? WHERE id=1', JSON.stringify({ message_id: f.receipt }));
    f.access.binding = binding;
    f.allowed = true;
    f.time = base + 3000;
    assert.equal(check(), false);
    resolve(evidence());
    await started;
    assert.equal(f.calls.length, 1);
    assert.doesNotMatch(f.sent.join('\n'), /4321|9876/);
  }
});

test('owner builds: damaged queue markers cannot be sent through alternate routes', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send(ask);
  const row = f.outbox.get(1);
  assert.ok(row.payload.buildRef);
  for (const edit of [
    i => { delete i.payload.buildRef; }, i => { i.payload.buildRef = null; },
    i => { i.payload.buildRef += 'a'; }, i => { i.payload.atUserId = '20002'; },
    i => { i.payload.text = 'PRIVATE'; }, i => { i.key = 'private:20002'; },
    i => { i.dedupeKey = 'commitment-reply:' + 'd'.repeat(64); },
    i => { i.kind = 'text'; }, i => { i.payload.type = 'notice'; },
  ]) {
    const item = structuredClone(row);
    edit(item);
    assert.throws(() => f.service.guard(item), err => err.permanent);
  }
  assert.throws(() => guardDelegationDelivery(null, row), err => !!err.holdMs);
});

test('owner builds: untrusted provider responses never claim a root cause or expose arbitrary fields', async t => {
  const f = fixture(t);
  for (const patch of [
    { runId: 0 }, { attempt: -1 }, { createdAt: base }, { sha: 'PRIVATE' }, { jobId: null },
    { step: '3' }, { moreJobs: 'false' }, { state: 'unknown' }, { state: 'empty' },
    { state: 'denied' }, { state: 'quota' }, { state: 'timeout' }, { state: 'unavailable' },
  ]) {
    f.result = { ...evidence(), ...patch };
    if (patch.createdAt) f.result.createdAt = f.time;
    await f.send(await f.request());
    assert.doesNotMatch(f.sent.at(-1), /PRIVATE|https?:|CQ:|4321|9876|失败原因/);
    f.time += 30000;
  }
});

test('owner builds: workspace status never makes a request or reveals the source', () => {
  let permitted = false;
  const api = { binding, repos: ['Acme/Demo'], query() { assert.fail('must not run'); } };
  const app = createOwnerBuilds({ owner: () => 'owner:10001', allowed: () => permitted, buildAccess: () => api });
  assert.deepEqual(app.inventory(), { state: 'unavailable' });
  permitted = true;
  assert.deepEqual(app.inventory(), { state: 'ready' });
  api.binding = 'bad';
  assert.deepEqual(app.inventory(), { state: 'unavailable' });
});
