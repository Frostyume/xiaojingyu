import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { readingPage, readingReplyLive } from '../runtime/kernel/owner-reading.js';

const owner = 'owner:10001';
const base = new Date(2026, 11, 1, 10).getTime();
const hash = text => createHash('sha256').update(text).digest('hex');
const prefix = 'whale-reading:' + hash(owner) + ':';
const repo = 'https://github.com/Acme/A_b-1.2';
const paper = 'https://arxiv.org/abs/2602.01234';
function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const cfg = { ownerQQ: '10001', simulation: { commitments: { enabled: true } } };
  const f = { db, cfg, time: base, enabled: true, online: true, sent: [] };
  const now = () => f.time;
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: String(f.sent.length) };
    } });
    f.service = bindOwnerCommitments({ cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox,
      available: () => f.enabled, quietDelay: () => 0, now, papers: () => f.feed ?? assert.fail('no feed lookup') });
  };
  f.restart();
  let sequence = 0;
  f.send = (text, extra = {}) => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++sequence),
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }] }, ...extra });
  f.page = (page = 0) => readingPage(db, owner, page);
  return f;
}

test('read later: only explicit owner input is accepted, never normalized browser routes or mixed actions', async t => {
  const f = fixture(t);
  const text = '稍后读 ' + repo, segment = { type: 'text', data: { text } };
  for (const extra of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: null },
    { event: { user_id: '10002', message: [segment] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, segment] } }]) {
    assert.equal(await f.send(text, extra), false);
  }
  assert.equal(await f.send('稍后读一下这份报告'), false);
  assert.equal(await f.send('我的稍后读在哪'), false);
  for (const url of ['http://github.com/a/b', 'https://github.com.example.invalid/a/b', 'https://github.com:443/a/b',
    'https://x@github.com/a/b', 'https://github.com/a/b?', 'https://github.com/a/b#', 'https://github.com/a/%62',
    'https://github.com/search/code', 'https://github.com/loGin/oauth', 'https://github.com/orgs/test',
    'https://github.com/settings/security', 'https://github.com/team/repo', 'https://github.com/a/../b', 'https://github.com/a//b',
    'https://github.com/a/b/', 'https://github.com/a/b.git', 'https://github.com/a/b/issues',
    'https://github.com/a--z/b', 'https://github.com/a-/.b', 'https://github.com/a/b\u200d',
    'https://github.com/a\\b', 'https://github.com/а/b', 'https://github.com/a/b 并发给群里',
    'https://arxiv.org/abs/2600.1234', 'https://arxiv.org/abs/2513.1234', 'https://arxiv.org/pdf/2601.1234',
    paper + 'v0', paper + '?download=1', paper + '/extra', paper + '\u202e', 'https://doi.org/10.1234/x']) {
    assert.equal(await f.send('稍后读 ' + url), true, url);
    assert.equal(f.page().total, 0, url);
    assert.ok(!f.sent.at(-1).includes(url));
  }
  assert.equal(f.service.tasks.list().length, 0);
});

test('read later: canonical aliases, owner boundaries and five-row pages share existing paper and DOI records', async t => {
  const f = fixture(t);
  const link = 'https://doi.org/10.1234/abc', id = 'p_' + hash(link).slice(0, 16);
  f.db.run('INSERT INTO meta(key,value) VALUES(?,?)', prefix + id,
    JSON.stringify({ link, id, at: base - 1, title: 'Legacy', hidden: 'not-for-workspace' }));
  for (const url of [repo, repo.toLowerCase(), paper + 'v2', paper, ...[1, 2, 3].map(i => 'https://github.com/acme-lab/repo' + i)]) {
    f.time += 1000;
    assert.equal(await f.send('稍后读 ' + url), true);
  }
  f.restart();
  assert.equal(f.page().total, 6);
  assert.equal(f.page().rows.length, 5);
  assert.ok(f.page().rows.some(row => row.link === repo.toLowerCase()));
  assert.ok(f.page().rows.some(row => row.link === paper));
  assert.deepEqual(f.page(1), { page: 1, total: 6, rows: [{ id, title: 'Legacy', link, at: base - 1 }] });
  assert.deepEqual(f.page(19), f.page(1));
  assert.deepEqual(readingPage(f.db, owner, 0, id), { ...f.page(1), found: true });
  assert.deepEqual(readingPage(f.db, owner, 0, 'p_0000000000000000'), { ...f.page(0), found: false });
  assert.deepEqual(readingPage(f.db, 'owner:10002', 0, id), { page: 0, total: 0, found: false, rows: [] });
  for (const malformed of [0, {}, [id], id.toUpperCase(), ' ' + id, id + '0']) {
    assert.throws(() => readingPage(f.db, owner, 0, malformed), RangeError);
  }
  assert.equal(readingPage(f.db, 'owner:10002', 0).total, 0);
  for (const row of f.page().rows) assert.deepEqual(Object.keys(row).sort(), ['at', 'id', 'link', 'title']);
  for (const cmd of ['我的稍后读 2', '我的文献库 2']) {
    await f.send(cmd);
    assert.ok(f.sent.at(-1).includes(link));
  }
  await f.send('移除稍后读 ' + id);
  assert.match(f.sent.at(-1), /已移除/);
  assert.deepEqual(readingPage(f.db, owner, 1, id), { ...f.page(0), found: false });
  assert.equal(f.page().total, 5);
  await f.send('移除文献 ' + f.page().rows[0].id);
  assert.equal(f.page().total, 4);
});

test('read later: a reminder and a bookmark commit once with the outbox, or neither commits', async t => {
  const f = fixture(t);
  const request = '稍后读 ' + repo + '，明天 18:00 提醒我阅读';
  await f.send('稍后读 ' + repo + '，今天 08:00 提醒我阅读');
  assert.equal(f.page().total, 0);
  f.enabled = false;
  await f.send(request);
  assert.equal(f.page().total, 0);
  f.enabled = true;
  const enqueue = f.outbox.enqueue.bind(f.outbox);
  f.outbox.enqueue = () => { throw new Error('synthetic transaction interruption'); };
  await assert.rejects(f.send(request, { messageId: 'same' }), /synthetic transaction/);
  assert.equal(f.page().total, 0);
  assert.equal(f.service.tasks.list().length, 0);
  f.outbox.enqueue = enqueue;
  await f.send(request, { messageId: 'same' });
  f.restart();
  await f.send(request, { messageId: 'same' });
  const [row] = f.page().rows;
  assert.equal(f.page().total, 1);
  assert.equal(f.service.tasks.list().length, 1);
  const [task] = f.service.tasks.list();
  assert.equal(task.next_check_at, new Date(2026, 11, 2, 18).getTime());
  assert.ok(task.goal.includes(row.id));
  assert.doesNotMatch(task.goal, /https:|github/);
  await f.send('移除稍后读 ' + row.id);
  assert.equal(f.service.tasks.get(task.id).status, 'active');
});

test('read later: queued pages and saves expire and cannot survive replacement, removal, owner change or text edits', async t => {
  for (const mode of ['fresh', 'expired', 'remove', 'readd', 'owner', 'changed', 'text']) {
    const f = fixture(t);
    f.online = false;
    await f.send('稍后读 ' + paper);
    const [row] = f.page().rows;
    await f.send('我的稍后读');
    if (mode === 'expired') f.time += 300000;
    if (mode === 'remove' || mode === 'readd') await f.send('移除文献 ' + row.id);
    if (mode === 'readd') await f.send('稍后读 ' + paper);
    if (mode === 'owner') f.cfg.ownerQQ = '10002';
    if (mode === 'changed') f.db.run('UPDATE meta SET value=? WHERE key=?', JSON.stringify({ ...row, title: 'Changed' }), prefix + row.id);
    if (mode === 'text') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','changed')");
    f.restart();
    f.online = true;
    await f.outbox.drain(10);
    assert.equal(f.sent.filter(text => text.includes(row.id)).length, mode === 'fresh' ? 2 : mode === 'readd' ? 1 : 0, mode);
    assert.ok(!f.sent.includes('changed'));
  }
});

test('read later: a delivered list must carry exactly one complete set of revision markers', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send('稍后读 ' + paper);
  f.feed = { revision: 'fixture-v1', at: base, items: [{ title: 'Fixture', arxivId: '2602.01234' }] };
  await f.send('今日论文');
  const saved = f.outbox.get(1).payload, feed = f.outbox.get(2).payload;
  const live = payload => readingReplyLive({ db: f.db, owner, now: f.time, payload, snapshot: () => f.feed });
  for (const valid of [saved, feed]) {
    assert.equal(live(valid), true);
    assert.doesNotThrow(() => f.service.guard(f.outbox.get(valid === feed ? 2 : 1)));
    if (valid === feed) assert.throws(() => f.service.guard({ ...f.outbox.get(1), payload: valid }));
    for (const key of ['readingIds', 'readingRevision', 'paperRevision']) {
      if (Object.hasOwn(valid, key)) {
        const broken = { ...valid };
        delete broken[key];
        assert.equal(live(broken), false);
      }
      for (const marker of [null, '', [], false]) assert.equal(live({ ...valid, [key]: marker }), false);
    }
    assert.equal(live({ ...valid, validUntil: null }), false);
  }
  assert.equal(live({ ...saved, paperRevision: feed.paperRevision }), false);
  assert.equal(live({ ...feed, readingIds: saved.readingIds, readingRevision: saved.readingRevision }), false);
});

test('read later: the shared collection limit allows duplicates and rejects a new item before scheduling', async t => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) {
    const link = 'https://arxiv.org/abs/2601.' + String(i + 1).padStart(5, '0'), id = 'p_' + hash(link).slice(0, 16);
    f.db.run('INSERT INTO meta(key,value) VALUES(?,?)', prefix + id, JSON.stringify({ link, id, at: base, title: 'A' + i }));
  }
  await f.send('稍后读 https://arxiv.org/abs/2601.00001v2');
  assert.match(f.sent.at(-1), /已在/);
  await f.send('稍后读 ' + repo + '，明天 18:00 提醒我阅读');
  assert.match(f.sent.at(-1), /100/);
  assert.equal(f.page().total, 100);
  assert.equal(f.service.tasks.list().length, 0);
});
