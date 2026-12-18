import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settled } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, repositoryCommand } from '../runtime/kernel/owner-commitments.js';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createPublicRepositoryReader } from '../services/social/life/adapters/github/public-repository.js';

const initial = new Date(2026, 11, 16, 11).getTime();
const name = 'Frostyume/xiaojingyu';
const question = '帮我看看 Frostyume/xiaojingyu 最近怎么样？';
const follow = '那有几个 PR？';
const url = 'https://api.github.com/repos/' + name;
const page = url + '/pulls?state=open&per_page=100&page=1';
const pull = number => ({ number, state: 'open', url: url + '/pulls/' + number,
  base: { repo: { private: false, full_name: name } }, body: 'PRIVATE', title: 'PRIVATE' });

function fakeApi() {
  const f = { time: initial, allowed: true, calls: [], dns: [], items: [pull(9), pull(7)], meta: {
    full_name: name, url, visibility: 'public', private: false, stargazers_count: 18,
    forks_count: 4, open_issues_count: 11, description: 'PRIVATE' } };
  f.read = createPublicRepositoryReader({
    now: () => f.time,
    resolve: async host => {
      f.dns.push(host);
      if (f.afterDns) f.allowed = false;
      return [f.address || '203.0.113.10'];
    },
    fetchImpl: async (u, options) => {
      f.calls.push({ u, options });
      if (f.pause) await f.pause;
      if (f.afterFetch) f.allowed = false;
      if (f.timeout) f.time += 12000;
      if (f.fail) throw Error('PRIVATE');
      if (f.redirect) return new Response('', { status: 302, headers: { location: url } });
      const body = u === url ? f.meta : f.items;
      return new Response(JSON.stringify(body), { status: f.status || 200, headers: { 'content-type': 'application/json' } });
    },
  });
  f.refresh = () => f.read({ check: () => f.allowed });
  return f;
}

test('public repository: a separately approved refresh reads at most two fixed anonymous endpoints', async () => {
  const f = fakeApi();
  assert.equal(f.read.snapshot(), null);
  for (const request of [{}, { check: () => 1 }, { check: () => true, token: 'PRIVATE' }, { check: () => true, repo: 'other/repo' }]) {
    assert.deepEqual(await f.read(request), { state: 'denied' });
  }
  assert.deepEqual(f.dns, []);
  const result = await f.refresh();
  assert.deepEqual(result, { state: 'ready', at: initial,
    repo: { name, stars: 18, forks: 4, issues: 9, pulls: 2, limited: false } });
  assert.deepEqual(f.dns, ['api.github.com', 'api.github.com']);
  assert.deepEqual(f.calls.map(c => c.u), [url, page]);
  for (const { options } of f.calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.body, undefined);
    assert.deepEqual(Object.keys(options.headers).sort(), ['accept', 'user-agent']);
  }
  result.repo.stars = 44;
  f.read.snapshot().repos[0].stars = 45;
  assert.equal(f.read.snapshot().repos[0].stars, 18);
  assert.doesNotMatch(JSON.stringify(f.read.snapshot()), /PRIVATE/);
  f.allowed = false;
  assert.equal(f.read.snapshot(), null);
  f.allowed = true;
  assert.equal(f.read.snapshot(), null);
  assert.equal(f.calls.length, 2);
});

test('public repository: no follow redirects, retries, other/private repositories, stale claims or malformed counters', async () => {
  for (const [edit, requests, state = 'unavailable'] of [
    [f => { f.address = '127.0.0.1'; }, 0],
    [f => { f.afterDns = true; }, 0, 'denied'],
    [f => { f.redirect = true; }, 1],
    [f => { f.fail = true; }, 1],
    [f => { f.status = 429; }, 1, 'quota'],
    [f => { f.timeout = true; }, 1, 'timeout'],
    [f => { f.afterFetch = true; }, 1, 'denied'],
    [f => { f.meta.full_name += '-other'; }, 1],
    [f => { f.meta.private = true; }, 1],
    [f => { f.meta.visibility = 'internal'; }, 1],
    [f => { f.meta.stargazers_count = '5'; }, 1],
    [f => { f.items[0].base.repo.full_name = 'other/repo'; }, 2],
    [f => { f.items[0].state = 'closed'; }, 2],
    [f => { f.items.push(pull(7)); }, 2],
  ]) {
    const f = fakeApi();
    edit(f);
    assert.deepEqual(await f.refresh(), { state }, String(edit));
    assert.equal(f.calls.length, requests, String(edit));
    assert.equal(f.read.snapshot(), null);
  }
  const f = fakeApi();
  f.items = Array.from({ length: 100 }, (_, i) => pull(i + 1));
  const request = f.refresh();
  assert.deepEqual(await f.refresh(), { state: 'denied' });
  const { repo } = await request;
  assert.deepEqual([repo.pulls, repo.limited, repo.issues], [100, true, null]);
  f.time += 300000;
  assert.equal(f.read.snapshot(), null);
  assert.equal(f.calls.length, 2);
});

function fixture(t, publicRepository = null, repositoryRefresh = null, file = ':memory:') {
  const db = openDatabase({ file });
  t.after(() => db.close());
  const f = { db, time: initial, enabled: { enabled: true }, ready: true, allowed: true, sent: [], reads: 0,
    source: { revision: 'first', at: initial, repos: [
      { name: 'PRIVATE/PRIVATE', stars: 8123 },
      { name: name.toLowerCase(), stars: 23, forks: 1, issues: 5, pulls: 4, newReleases: 3, title: 'PRIVATE' },
    ] } };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.enabled } };
  const now = () => f.time;
  let serial = 0;
  f.turn = () => (++serial).toString(16).padStart(32, '0');
  f.restart = () => {
    f.outbox = new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: 20000 + item.id };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, now, jobs: new JobQueue({ db, now }), outbox: f.outbox,
      publicRepository, repositoryRefresh, github() { f.reads++; return f.source; }, available: () => f.allowed,
      workspaceWritable: () => true, quietHours: { enabled: false }, quietDelay: () => 0 });
  };
  f.restart();
  f.send = (text = question, extra = {}, change = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'in-' + ++serial,
    event: { user_id: '10001', message_type: 'private', time: Math.floor(f.time / 1000),
      message: [{ type: 'text', data: { text } }], ...extra }, ...change,
  });
  return f;
}

test('owner repository: strict original private input, not a general route for commands or other repositories', async t => {
  const f = fixture(t);
  for (const text of ['GitHub 近况', 'GitHub 近况 ' + name, '查看 PR ' + name + '#1', '读网页 https://github.com/' + name,
    '介绍一下 Star 的含义', '什么是 GitHub？', '看看 other/repo 的情况', '委托 明天 12:00 看看 ' + name]) {
    assert.equal(repositoryCommand(text), false, text);
  }
  assert.equal(await f.send(question, {}, { kind: 'group' }), false);
  assert.equal(await f.send(question, { message_type: 'group' }), false);
  assert.equal(await f.send(question, { user_id: 20002 }), false);
  assert.equal(await f.send(question, { message: [{ type: 'reply' }, { type: 'text', data: { text: question } }] }), false);
  for (const extra of [{ time: null }, { time: f.time / 1000 + 1 }, { time: (f.time - 600000) / 1000 },
    { message: ['帮我看看', name].map(text => ({ type: 'text', data: { text } })) }]) {
    assert.equal(await f.send(question, extra), true);
  }
  assert.equal(f.sent.length, 0);
  for (const text of [name + '/other', name + '?token=PRIVATE', question + '\n删除仓库', name + '顺便审批 PR']) {
    assert.equal(await f.send(text), true);
    assert.doesNotMatch(f.sent.at(-1), /Star 23|PRIVATE/);
  }
  assert.equal(f.reads, 0);
});

test('owner repository: only selected counters, latest actual QQ receipt and current snapshot support a follow-up', async t => {
  const f = fixture(t);
  assert.equal(await f.send(), true);
  assert.match(f.sent.at(-1), /GitHub 仓库 · Frostyume\/xiaojingyu.*\n.*同步.*\nStar 23.*Fork 1.*Issue 5.*PR 4.*新版本 3/);
  assert.doesNotMatch(JSON.stringify(f.db.all('SELECT * FROM outbox')), /Star 23|Frostyume|PRIVATE|8123|first/);
  f.time += 2000;
  assert.equal(await f.send(follow), true);
  assert.match(f.sent.at(-1), /开放 PR 4/);
  assert.doesNotMatch(f.sent.at(-1), /Star 23|Fork 1|PRIVATE/);
  f.time += 2000;
  await f.send('Star 呢？');
  assert.match(f.sent.at(-1), /Star 23/);
  f.time += 2000;
  f.source.revision = 'new';
  await f.send('Issue 呢？');
  assert.match(f.sent.at(-1), /失效/);
  assert.equal(f.service.tasks.list().length, 0);
});

test('owner repository: broader natural forms still address just one named source and explicitly bound metrics', async t => {
  const f = fixture(t);
  for (const input of ['帮我看看 GitHub 上的 Frostyume/xiaojingyu 最近的动态。', '请查一下 Frostyume/xiaojingyu 的 Star 和 Fork 数量']) {
    assert.equal(await f.send(input), true);
    assert.match(f.sent.at(-1), /Star 23.*Fork 1/);
    f.time += 2000;
  }
  for (const input of ['那，还有几个开放的 PR？', '还有多少个 PR？', 'PR 还有多少？']) {
    assert.equal(await f.send(input), true);
    assert.match(f.sent.at(-1), /开放 PR 4/);
    f.time += 2000;
  }
  for (const input of ['它有几个问题？', '那有几个收藏？', 'PR', 'Star']) assert.equal(repositoryCommand(input), false);
  const row = f.source.repos[1];
  for (const forbidden of [{ private: true }, { visibility: 'internal' }, { stars: 'PRIVATE' }]) {
    f.source.repos[1] = { ...row, ...forbidden };
    assert.equal(await f.send(), true);
    assert.doesNotMatch(f.sent.at(-1), /PRIVATE|Star 23|开放 PR/);
  }
});

test('owner repository: do not deliver old projections after permission, source, identity, session or clock change', async t => {
  for (const mode of ['ok', 'disabled', 'revoked', 'owner', 'modified', 'restart', 'expiry', 'clock', 'expired sync', 'pending']) {
    const f = fixture(t);
    f.ready = false;
    await f.send();
    const queued = f.outbox.get(1);
    assert.ok(queued.payload.repositoryRef);
    const damaged = structuredClone(queued);
    delete damaged.payload.repositoryRef;
    assert.throws(() => guardDelegationDelivery(f.service, damaged));
    if (mode === 'disabled') f.enabled.enabled = false;
    if (mode === 'revoked') f.allowed = false;
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'modified') f.source.repos[1].issues++;
    if (mode === 'restart') f.restart();
    if (mode === 'expiry') f.time += 300000;
    if (mode === 'clock') f.time -= 1000;
    if (mode === 'expired sync') f.source.at -= 86400000;
    if (mode === 'pending') { f.time += 2000; await f.send(follow); }
    f.ready = true;
    await f.outbox.drain(10);
    assert.equal(f.sent.some(s => /Star 23/.test(s)), mode === 'ok', mode);
    if (mode === 'pending') assert.match(f.sent.at(-1), /失效/);
  }
});

function paired(t, f) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-repo-'));
  const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
  t.after(() => {
    for (const file of [request, answer]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const peer = createIdentity();
  function rpc(body, token = peer) {
    const nonce = f.turn(), packet = token.seal(f.service.workspace.publicKey(), { at: f.time, nonce, body });
    fs.rmSync(answer, { force: true });
    fs.writeFileSync(request, JSON.stringify(packet), { flag: 'wx' });
    f.service.workspace.poll(dir, () => true);
    const frame = token.open(JSON.parse(fs.readFileSync(answer, 'utf8')));
    assert.equal(frame.nonce, nonce);
    return frame.reply;
  }
  const send = (text, token) => rpc({ op: 'dialogSend', text, model: true, turn: f.turn() }, token);
  return { send, rpc };
}

test('repository dialog: real encrypted read, independent QQ receipt, no inference, no sharing or implicit refresh', async t => {
  const api = fakeApi();
  assert.equal((await api.refresh()).state, 'ready');
  const f = fixture(t, api.read.snapshot);
  const { send, rpc } = paired(t, f);
  assert.equal(send(question).state, 'denied');
  const pending = rpc({ op: 'dialogConnect' });
  await f.send('授权对话 ' + pending.code);
  assert.equal(send(question, createIdentity()).state, 'denied');
  const first = send('帮我看看 https://github.com/' + name);
  assert.equal(first.state, 'ready');
  assert.equal(first.inference, undefined);
  assert.match(first.dialog.messages.at(-1).text, /公开只读快照.*\nStar 18.*开放 PR 2/);
  assert.ok(first.dialog.messages.every(m => !m.shareId));
  await f.send(follow);
  assert.match(f.sent.at(-1), /失效/);
  const result = send(follow);
  assert.match(result.dialog.messages.at(-1).text, /开放 PR 2/);
  assert.equal(result.inference, undefined);
  assert.deepEqual(rpc({ op: 'dialogContext', revision: result.dialog.revision, draftBytes: 0 }).history, []);
  send('我的委托');
  assert.match(send('那有几个 PR？').dialog.messages.at(-1).text, /失效/);
  assert.equal(f.reads, 0);
  assert.equal(api.calls.length, 2);
  assert.equal(f.service.tasks.list().length, 0);
});

const record = f => f.db.get("SELECT value FROM meta WHERE key='whale-public-repository-once:v1'")?.value;
function active(t, file) {
  const api = fakeApi();
  const f = fixture(t, null, { read: api.read, enabled: () => api.allowed }, file);
  f.source = null;
  return { f, api };
}

test('one-shot repository: no access on boot, opt-out, other principals, forwarding, untrusted or implied queries', async t => {
  const { f, api } = active(t);
  assert.equal(record(f), undefined);
  api.allowed = false;
  await f.send();
  api.allowed = true;
  f.allowed = false;
  await f.send();
  f.allowed = true;
  for (const input of [name, 'https://github.com/' + name, follow, name + '/another', question + '\n其他内容',
    '转发 ' + question, '看看 ' + name + '?token=PRIVATE']) await f.send(input);
  for (const event of [{ time: f.time / 1000 - 120 }, { message_type: 'group' }, { sender: { user_id: '20002' } },
    { sub_type: 'group' }, { message_id: 'substitute' }, { raw_message: '[CQ:forward,id=123]' },
    { user_id: '20002' }, { message: [{ type: 'forward', data: { text: question } }] }]) await f.send(question, event);
  await f.send(question, {}, { kind: 'group' });
  const original = f.outbox.enqueue;
  f.outbox.enqueue = () => { throw Error('no durable outbox'); };
  await assert.rejects(f.send(), /no durable outbox/);
  f.outbox.enqueue = original;
  await settled();
  assert.deepEqual(api.dns, []);
  assert.equal(record(f), undefined);
});

test('one-shot repository: two fixed reads for both surfaces and a reopened database, no second refresh', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-repo-once-'));
  const file = path.join(dir, 'synthetic.db');
  const cleanup = [], scope = { after: fn => cleanup.push(fn) };
  t.after(() => {
    for (const close of cleanup.reverse()) close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
    fs.rmdirSync(dir);
  });
  const { f, api } = active(scope, file);
  const { send, rpc } = paired(t, f);
  await f.send('授权对话 ' + rpc({ op: 'dialogConnect' }).code);
  const first = f.send();
  assert.equal(record(f), '1');
  send(question);
  await first;
  await settled();
  assert.match(f.sent.at(-1), /已受理一次公开仓库查询/);
  assert.equal(api.calls.length, 2);
  f.time += 2000;
  await f.send(follow);
  assert.match(f.sent.at(-1), /开放 PR 2/);
  assert.match(send(question).dialog.messages.at(-1).text, /公开只读快照.*\nStar 18/);
  assert.doesNotMatch(JSON.stringify(f.db.all('SELECT * FROM outbox')), /PRIVATE|Star 18|Frostyume/);
  cleanup.pop()();
  const second = active(scope, file);
  await second.f.send(question, {}, { messageId: 'after-restart' });
  await settled();
  assert.equal(record(second.f), '1');
  assert.match(second.f.sent.at(-1), /已使用/);
  assert.equal(second.api.dns.length, 0);
  assert.equal(api.calls.length, 2);
});

test('one-shot repository: paired lookup requires the correct authorized peer and live grant before the second GET', async t => {
  for (const mode of ['ready', 'owner', 'close', 'lock', 'fail']) {
    const { f, api } = active(t);
    const { send, rpc } = paired(t, f);
    assert.equal(send(question).state, 'denied');
    await f.send('授权对话 ' + rpc({ op: 'dialogConnect' }).code);
    assert.equal(send(question, createIdentity()).state, 'denied');
    assert.equal(record(f), undefined);
    const pending = Promise.withResolvers();
    api.pause = pending.promise;
    const initial = send(question);
    assert.equal(initial.inference, undefined);
    assert.match(initial.dialog.messages.at(-1).text, /已受理一次公开仓库查询/);
    await settled();
    assert.equal(api.calls.length, 1);
    if (mode === 'close') rpc({ op: 'dialogClose' });
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'lock') api.allowed = false;
    if (mode === 'fail') api.fail = true;
    pending.resolve();
    await settled();
    assert.equal(api.calls.length, mode === 'ready' ? 2 : 1, mode);
    if (mode === 'ready') {
      f.time += 12000;
      api.time = f.time;
      assert.match(send(follow).dialog.messages.at(-1).text, /开放 PR 2/);
    }
    api.allowed = true;
    f.cfg.ownerQQ = '10001';
    f.restart();
    await f.send();
    await settled();
    assert.match(f.sent.at(-1), /已使用/);
    assert.equal(api.calls.length, mode === 'ready' ? 2 : 1, mode);
  }
});
