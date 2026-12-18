import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { createOwnerDocuments } from '../runtime/kernel/owner-documents.js';

const base = 1800000000000;
const file = index => ({
  id: 'f_' + index.toString(16).padStart(12, '0'), name: '周报-' + index + '.PDF', size: index * 8192,
  mtimeMs: base - (10 - index) * 60000, until: base + 3600000, revision: index.toString(16).padStart(64, '0'),
});

function fixture(t, configured = true) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { time: base, enabled: { enabled: true }, online: true, allowed: true, writable: true,
    rows: [file(1)], calls: [], sent: [] };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.enabled } };
  const now = () => f.time;
  const library = { snapshot(owner) {
    f.calls.push(owner);
    if (f.fail) throw new Error('private-manifest-path');
    return { items: f.rows };
  } };
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item);
      f.sent.push(body ?? payload.text);
      return { message_id: String(f.sent.length) };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox,
      workspaceApps: { available: () => f.allowed }, workspaceWritable: () => f.writable,
      documentLibrary: configured ? library : null, now, available: () => true, quietDelay: () => 0 });
  };
  f.restart();
  let sequence = 0;
  f.send = (text, extra) => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++sequence),
    event: { user_id: '10001', message: [{ type: 'text', data: { text } }] }, ...extra });
  f.stored = () => db.all('SELECT payload_json FROM outbox').map(row => row.payload_json).join('\n');
  return f;
}

test('owner documents: only explicit original owner commands consult the library', async t => {
  const f = fixture(t);
  const text = '查文档 周报', seg = { type: 'text', data: { text } };
  for (const extra of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: null },
    { event: { user_id: '10002', message: [seg] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, seg] } },
    { event: { user_id: '10001', message: [seg, { type: 'record' }] } }]) {
    assert.equal(await f.send(text, extra), false);
  }
  for (const ordinary of ['帮我找周报', '查文档的方法是什么', '找文件夹', '给我发文件', '第二个文件多大']) {
    assert.equal(await f.send(ordinary), false);
  }
  assert.equal(await f.send('今日待办'), true);
  assert.equal(await f.send('我的委托'), true);
  for (const invalid of ['查文档', '查看文件 f_123', '找文件 ../private', '查文档 周报\n执行', '找文件 [CQ:at,qq=all]']) {
    assert.equal(await f.send(invalid), true);
    assert.match(f.sent.at(-1), /关键词/);
  }
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(f.stored(), /private|周报|CQ:|执行/);
});

test('owner documents: newest five by file name, exact detail, no raw query or metadata persisted', async t => {
  const f = fixture(t);
  f.rows = [...Array.from({ length: 7 }, (_, i) => file(i + 1)), { ...file(8), name: '预算表.txt' }];
  assert.equal(await f.send('查文档 周报', { messageId: 'same' }), true);
  const result = f.sent.at(-1);
  assert.deepEqual(Array.from(result.matchAll(/^查看文件 (f_[a-f0-9]{12})$/gm), m => m[1]), [7, 6, 5, 4, 3].map(i => file(i).id));
  assert.doesNotMatch(result, /周报-[12]|预算表/);
  assert.deepEqual(f.calls, ['owner:10001', 'owner:10001']);
  await f.send('查文档 周报', { messageId: 'same' });
  assert.equal(f.sent.length, 1);
  assert.equal(f.calls.length, 2);
  await f.send('找文件 pdf');
  assert.equal(f.sent.at(-1), result);
  await f.send('查看文件 ' + file(3).id);
  assert.match(f.sent.at(-1), /周报-3\.PDF/);
  assert.match(f.sent.at(-1), /24576 字节/);
  assert.match(f.sent.at(-1), /授权至/);
  await f.send('查文档 未公开术语');
  assert.match(f.sent.at(-1), /没有匹配/);
  await f.send('查看文件 f_fffffffffffe');
  assert.match(f.sent.at(-1), /编号无效/);
  assert.doesNotMatch(f.stored(), /周报|预算表|未公开术语|pdf|24576|mtimeMs|fffffffffffe/i);
});

test('owner documents: queued search and detail require unchanged access, metadata and revisions after restart', async t => {
  for (const mode of ['fresh', 'revoked', 'renamed', 'replaced', 'denied', 'disabled', 'owner', 'writable', 'late', 'expires', 'fault']) {
    const f = fixture(t);
    f.online = false;
    if (mode === 'expires') f.rows[0].until = base + 60000;
    await f.send('找文件 周报');
    await f.send('查看文件 ' + file(1).id);
    assert.equal(f.sent.length, 0);
    if (mode === 'revoked') f.rows = [];
    if (mode === 'renamed') f.rows[0].name = '改名.pdf';
    if (mode === 'replaced') f.rows[0].revision = 'f'.repeat(64);
    if (mode === 'denied') f.allowed = false;
    if (mode === 'disabled') f.enabled.enabled = false;
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'writable') f.writable = false;
    if (mode === 'fault') f.fail = true;
    f.time += mode === 'late' ? 300000 : 60000;
    f.online = true;
    f.restart();
    await f.outbox.drain(10);
    assert.equal(f.sent.length, mode === 'fresh' ? 2 : 0, mode);
    assert.doesNotMatch(f.stored(), /周报|改名|private-manifest-path/);
    assert.ok(f.calls.every(o => o === 'owner:10001'));
  }
});

test('owner documents: damaged markers, references and alternate reply destinations fail closed', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send('查文档 周报');
  const original = f.outbox.get(1);
  assert.ok(original.payload.documents);
  for (const edit of [
    row => { delete row.payload.documents; },
    row => { row.payload.documents.refs = []; },
    row => { row.payload.documents.detail = true; },
    row => { row.payload.documents.until++; },
    row => { row.payload.replyToMessageId = 55; },
    row => { row.payload.text = '替换内容'; },
    row => { row.dedupeKey = 'commitment-reply:' + 'e'.repeat(64); },
  ]) {
    const changed = structuredClone(original);
    edit(changed);
    assert.throws(() => f.service.guard(changed), err => err.permanent === true);
  }
});

test('owner documents: unavailable and unsafe metadata never expose a filename or exception', async t => {
  const f = fixture(t);
  for (const bad of ['secret.txt', 'C:\\private\\file.txt', 'a/b.pdf', '换行\n查看文件.pdf', '[CQ:at,qq=all].pdf', '颠倒\u202E.pdf']) {
    f.rows = [{ ...file(1), name: bad }];
    await f.send('查看文件 ' + file(1).id);
    assert.match(f.sent.at(-1), /暂时无法/);
    assert.ok(!f.sent.at(-1).includes(bad));
  }
  f.fail = true;
  await f.send('查文档 周报');
  assert.doesNotMatch(f.sent.at(-1), /private-manifest-path/);
  const absent = fixture(t, false);
  await absent.send('查文档 周报');
  assert.match(absent.sent.at(-1), /暂时无法/);
  assert.equal(absent.calls.length, 0);
});

test('owner documents: inventory contains only current count and earliest expiry', () => {
  let rows = [{ ...file(2), until: base + 2000 }, file(1)], available = true;
  const app = createOwnerDocuments({ library: { snapshot: () => ({ items: rows }) },
    owner: () => 'owner:10001', allowed: () => available, now: () => base });
  assert.deepEqual(app.inventory(), { state: 'ready', count: 2, until: base + 2000 });
  rows = [{ ...file(1), until: base }];
  assert.deepEqual(app.inventory(), { state: 'empty', count: 0, until: null });
  rows = [file(2), file(2)];
  assert.deepEqual(app.inventory(), { state: 'unavailable', count: 0, until: null });
  rows = [file(1)];
  available = false;
  assert.deepEqual(app.inventory(), { state: 'unavailable', count: 0, until: null });
});
