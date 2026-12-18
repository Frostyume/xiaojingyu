import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { createOwnerPulls } from '../runtime/kernel/owner-pulls.js';

const base = new Date(2026, 11, 15, 9, 30).getTime();
const command = '查看 PR acme/demo#12';
const snapshot = () => ({
  at: base, revision: 'private-snapshot', repos: [{ name: 'Acme/Demo', baseline: true, pulls: 100, limited: true }],
  pull: { repo: 'Acme/Demo', number: 12, state: 'open', draft: true, updatedAt: base - 60000,
    title: 'PRIVATE', author: 'PRIVATE', url: 'https://example.invalid', branch: '[CQ:at,qq=all]' },
  pullCoverage: { configured: 1, covered: 1, secret: 'PRIVATE' },
});

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { time: base, source: snapshot(), sent: [], calls: [], online: true, allowed: true, writable: true,
    enabled: { enabled: true } };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.enabled } };
  const now = () => f.time;
  function github(challenge, selection) {
    f.calls.push({ challenge, selection });
    if (f.broken) throw new Error('PRIVATE');
    if (!f.source) return null;
    const { pull, pullCoverage, ...view } = f.source;
    if (selection?.coverage) return { ...view, pullCoverage };
    if (!selection || !Object.hasOwn(f.source, 'pull')) return view;
    return { ...view, pull };
  }
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(f.sent.length) };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox, github, now,
      available: () => true, workspaceApps: { available: () => f.allowed }, workspaceWritable: () => f.writable,
      quietDelay: () => 0 });
  };
  f.restart();
  let seq = 0;
  f.send = (text = command, extra = {}) => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++seq),
    event: { user_id: '10001', message: [{ type: 'text', data: { text } }] }, ...extra });
  f.stored = () => JSON.stringify(db.all('SELECT payload_json,last_error FROM outbox'));
  return f;
}

test('owner pulls: original owner text only, no default repository or implicit action', async t => {
  const f = fixture(t);
  const segment = { type: 'text', data: { text: command } };
  for (const extra of [{ kind: 'group' }, { key: 'private:20002' }, { messageId: null },
    { event: { user_id: '20002', message: [segment] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, segment] } },
    { event: { user_id: '10001', message: [{ type: 'record' }, segment] } }]) {
    assert.equal(await f.send(command, extra), false);
  }
  for (const ordinary of ['查看 PR 的流程是什么', '查看 PR 怎么操作', '查看 project/a#12', '查看 PR 时如何理解 # 号',
    '合并 PR acme/demo#12', '请查看 PR acme/demo#12']) assert.equal(await f.send(ordinary), false);
  for (const invalid of ['查看 PR', '查看 PR #12', '查看 PR 12', '查看 PR acme/demo', '查看 PR acme/demo#0',
    '查看 PR#12', '查看 PR acme /demo#12',
    command + ' 然后合并', command + '\n另一个指令', command + 'a'.repeat(512), '查看 PR https://example.invalid/acme/demo#12',
    '查看 PR acme/demo#01', '查看 PR acme/demo#9007199254740992', '查看 PR acme/../other#12']) {
    assert.equal(await f.send(invalid), true);
    assert.match(f.sent.at(-1), /正整数编号/);
  }
  assert.equal(await f.send(command, { event: { user_id: '10001', message: [segment,
    { type: 'text', data: { text: ' 然后关闭' } }] } }), true);
  assert.match(f.sent.at(-1), /正整数编号/);
  assert.doesNotMatch(f.stored(), /acme|demo|https?:/i);
  assert.equal(f.calls.length, 0);
  assert.equal(f.service.tasks.list().length, 0);
});

test('owner pulls: explicit baseline match, capped miss and an empty sample never disclose other fields', async t => {
  const f = fixture(t);
  await f.send(command, { messageId: 'same' });
  await f.send(command, { messageId: 'same' });
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.calls[0], { challenge: null, selection: { repo: 'acme/demo', number: 12 } });
  assert.match(f.sent[0], /PR #12.*2026-12-15 09:30/);
  assert.match(f.sent[0], /同步时.*开放.*草稿.*09:29/);
  assert.doesNotMatch(f.sent[0], /关闭|合并/);
  f.source.pull.draft = null;
  await f.send('查看pr ACME/DEMO#12');
  assert.doesNotMatch(f.sent.at(-1), /草稿/);
  f.source.pull = null;
  for (const pulls of [100, 0]) {
    Object.assign(f.source.repos[0], { pulls, limited: pulls === 100 });
    await f.send();
    assert.match(f.sent.at(-1), /样本中未找到/);
    assert.match(f.sent.at(-1), /无法判断是否已关闭或合并/);
    assert.match(f.sent.at(-1), /最多 100/);
  }
  assert.doesNotMatch(f.sent.join('\n'), /PRIVATE|https?:|CQ:|构建|实时|不存在/i);
  assert.doesNotMatch(f.stored(), /acme|demo|private|draft|updatedAt|09:29|草稿|未找到|https?:|CQ:/i);
  assert.equal(f.service.tasks.list().length, 0);
});

test('owner pulls: indeterminate sync, missing authorization and invalid evidence stay indeterminate', async t => {
  const f = fixture(t);
  for (const edit of [
    s => { delete s.pull; }, s => { delete s.repos[0].pulls; }, s => { s.repos[0].unavailable = true; },
    s => { s.repos[0].name = 'other/demo'; }, s => { s.repos.push({ ...s.repos[0] }); },
    s => { s.at++; }, s => { s.at -= 86400000; }, s => { s.revoked = true; },
    s => { s.pull.repo = 'other/demo'; }, s => { s.pull.number = 13; }, s => { s.pull.updatedAt = base + 1; },
    s => { s.pull.state = 'closed'; }, s => { s.pull.draft = 'false'; }, s => { s.repos[0].pulls = 0; },
  ]) {
    f.source = snapshot();
    edit(f.source);
    await f.send();
    assert.match(f.sent.at(-1), /没有可核对的开放 PR 样本/);
  }
  f.broken = true;
  await f.send();
  assert.doesNotMatch(f.sent.at(-1), /PRIVATE|未找到/);
  assert.doesNotMatch(f.stored(), /PRIVATE|other\/demo/i);
});

test('owner pulls: recheck the original sample at delivery including misses, rebinds, clock and principal', async t => {
  for (const mode of ['fresh', 'restart', 'rebind', 'removed', 'disabled', 'denied', 'owner', 'write', 'reorder',
    'changed', 'new-hit', 'expiry', 'sample-age', 'rollback', 'exception']) {
    const f = fixture(t);
    if (mode === 'new-hit') f.source.pull = null;
    if (mode === 'sample-age') f.source.at = f.source.pull.updatedAt = base - 86400000 + 1000;
    f.online = false;
    await f.send();
    assert.equal(f.sent.length, 0);
    f.time += 1000;
    if (mode === 'restart') f.source = null;
    if (mode === 'rebind') f.source.revision = 'new-revision';
    if (mode === 'removed') delete f.source.pull;
    if (mode === 'disabled') f.enabled.enabled = false;
    if (mode === 'denied') f.allowed = false;
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'write') f.writable = false;
    if (mode === 'reorder') f.source.repos.unshift({ name: 'other/thing', pulls: 0 });
    if (mode === 'changed') f.source.pull.updatedAt--;
    if (mode === 'new-hit') f.source.pull = snapshot().pull;
    if (mode === 'expiry') f.time = base + 300000;
    if (mode === 'rollback') f.time = base - 1;
    if (mode === 'exception') f.broken = true;
    f.restart();
    f.online = true;
    await f.outbox.drain(10);
    assert.equal(f.sent.length, Number(mode === 'fresh'), mode);
    assert.doesNotMatch(f.stored(), /acme|private|demo|草稿/i);
  }
});

test('owner pulls: damaged placeholders, altered number and alternate routes fail closed', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send();
  const original = f.outbox.get(1);
  assert.ok(original.payload.pullRef);
  for (const edit of [
    row => { delete row.payload.pullRef; }, row => { row.payload.pullRef = null; },
    row => { row.payload.pullRef.number = 13; }, row => { row.payload.pullRef.until++; },
    row => { row.payload.pullRef.index = -1; }, row => { row.payload.pullRef.proof = ''; },
    row => { row.payload.pullRef.extra = 'ignored'; },
    row => { row.payload.text = 'PRIVATE'; }, row => { row.payload.atUserId = '20002'; },
    row => { row.dedupeKey = 'commitment-reply:' + 'e'.repeat(64); },
  ]) {
    const item = structuredClone(original);
    edit(item);
    assert.throws(() => f.service.guard(item), err => err.permanent === true);
  }
  f.time = base - 1;
  assert.throws(() => f.service.guard(original), err => err.permanent === true);
});

test('owner pulls: authorized workspace inventory is counts and sync time only, issue-only data never count as coverage', () => {
  let view = snapshot(), permitted = false, reads = 0;
  const app = createOwnerPulls({ owner: () => 'owner:10001', allowed: () => permitted, now: () => base,
    github(challenge, query) { reads++; assert.equal(challenge, null); assert.deepEqual(query, { coverage: true }); return view; } });
  const missing = { state: 'unavailable' };
  assert.deepEqual(app.inventory(), missing);
  assert.equal(reads, 0);
  permitted = true;
  assert.deepEqual(app.inventory(), { state: 'ready', configured: 1, covered: 1, at: base });
  view.pullCoverage.covered = 0;
  assert.deepEqual(app.inventory(), { state: 'ready', configured: 1, covered: 0, at: base });
  delete view.repos[0].pulls;
  assert.deepEqual(app.inventory(), missing);
  for (const override of [{ configured: 0 }, { configured: 2 }, { covered: 2 }, { covered: -1 }, { covered: true }]) {
    view = snapshot();
    Object.assign(view.pullCoverage, override);
    assert.deepEqual(app.inventory(), missing);
  }
  view = snapshot();
  view.at -= 86400000;
  assert.deepEqual(app.inventory(), missing);
});
