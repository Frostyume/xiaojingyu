import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMailApi } from '../runtime/kernel/mail-api.js';
import { createMailVault } from '../runtime/kernel/mail-vault.js';
import { beginMailLogin } from '../runtime/kernel/mail-oauth.js';

const owner = 'owner:10001';
const now = 1800000000000;
const resolve = async () => ['93.184.216.34'];
const google = 'https://www.googleapis.com/auth/gmail.metadata';
const account = (provider = 'gmail') => ({
  provider, clientId: 'app-id', clientSecret: provider === 'gmail' ? 'test-client' : '',
  address: 'me@example.invalid', access: 'read-fixture', refresh: 'renew-fixture', expires: now + 600000,
});
const json = obj => new Response(JSON.stringify(obj), { headers: { 'content-type': 'application/json' } });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-test-mail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'repo', 'state'), keyFile = path.join(dir, 'mail-key');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
  let time = now;
  const options = { stateDir, keyFile, checkKey: () => true, now: () => time };
  const vault = createMailVault(options);
  return { options, vault, stateDir, keyFile, advance(ms) { time += ms; } };
}

test('mail metadata: authorization code is bound to the initiating loopback redirect, scope, state, verifier and TTL', async () => {
  let time = now, exchanges = 0;
  const app = { clientId: 'desk-id', clientSecret: 'app-private', provider: 'gmail' };
  const redirect = 'http://127.0.0.1:53120/';
  const api = createMailApi({ resolve, now: () => time, fetchImpl: async (url, opts) => {
    exchanges++;
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'error');
    const data = new URLSearchParams(opts.body);
    assert.equal(data.get('code'), 'fixture');
    assert.equal(data.get('redirect_uri'), redirect);
    assert.equal(crypto.createHash('sha256').update(data.get('code_verifier')).digest('base64url'), query.get('code_challenge'));
    return json({ token_type: 'Bearer', scope: google, expires_in: 1800, access_token: 'access', refresh_token: 'refresh' });
  } });
  const start = () => beginMailLogin({ app, api, redirect, now: () => time });
  const session = start(), query = new URL(session.url).searchParams;
  assert.equal(query.get('scope'), google);
  assert.equal(query.get('code_challenge_method'), 'S256');
  assert.ok(!session.url.includes(app.clientSecret));
  const answer = (state, suffix = '') => redirect + '?state=' + state + '&code=fixture' + suffix;
  const valid = answer(query.get('state'));
  for (const bad of [answer('wrong'), valid + '&code=duplicate', valid.replace('53120','53121'), valid.replace('/?', '/wrong?'), valid + '&error=denied']) {
    await assert.rejects(session.finish(bad));
  }
  assert.equal(exchanges, 0);
  const [a,b] = await Promise.allSettled([session.finish(valid), session.finish(valid)]);
  assert.equal(a.value?.refresh, 'refresh');
  assert.equal(b.status, 'rejected');
  assert.equal(exchanges, 1);
  const expired = start();
  time += 5 * 60000;
  await assert.rejects(expired.finish(answer(new URL(expired.url).searchParams.get('state'))));
  assert.equal(exchanges, 1);
  assert.throws(() => beginMailLogin({ app, api, redirect: 'https://example.invalid/hook' }));
  const outlook = beginMailLogin({ app: { provider: 'outlook', clientId: 'outlook-app' }, api, redirect: redirect + 'whale/oauth' });
  assert.equal(new URL(outlook.url).origin, 'https://login.microsoftonline.com');
  assert.match(new URL(outlook.url).searchParams.get('scope'), /Mail.ReadBasic/);
  assert.doesNotMatch(outlook.url, /Mail.Send|ReadWrite/);
});

test('mail metadata: Gmail limits to unread inbox headers and prevents a quoted subject from becoming a QQ segment', async () => {
  const calls = [];
  const api = createMailApi({ resolve, fetchImpl: async (raw, opts) => {
    const url = new URL(raw);
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    assert.equal(opts.headers.authorization, 'Bearer read-fixture');
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'manual');
    calls.push(url.pathname);
    if (url.pathname.endsWith('/profile')) return json({ emailAddress: 'me@example.invalid' });
    if (url.pathname.endsWith('/messages')) {
      assert.deepEqual(url.searchParams.getAll('labelIds'), ['INBOX','UNREAD']);
      assert.equal(url.searchParams.has('q'), false);
      return json({ messages: [{ id: 'abc' }], nextPageToken: 'more' });
    }
    assert.equal(url.searchParams.get('format'), 'metadata');
    assert.ok(!url.searchParams.getAll('metadataHeaders').includes('Received'));
    return json({ id: 'abc', labelIds: ['INBOX','UNREAD'], internalDate: String(now), snippet: 'RAW-PREVIEW',
      payload: { body: { data: 'RAW-CONTENT' }, headers: [
        { name: 'From', value: 'Research <sender@example.invalid>' }, { name: 'Reply-To', value: 'reply@example.invalid' },
        { name: 'Subject', value: '交付\n[CQ:at,qq=all]\u202e' }] } });
  } });
  const data = await api.list(account());
  assert.equal(data.items[0].from, 'sender@example.invalid');
  assert.equal(data.items[0].replyTo, 'reply@example.invalid');
  assert.equal(data.more, true);
  assert.doesNotMatch(JSON.stringify(data), /RAW-|\\n|\[CQ:|\u202e|read-fixture/);
  assert.equal(calls.length, 3);
});

test('mail metadata: Graph checks signed-in identity, requests selected properties, rejects changed or conflicting reply targets', async () => {
  let count = 0;
  const api = createMailApi({ resolve, fetchImpl: async (raw, opts) => {
    count++;
    const u = new URL(raw);
    assert.equal(u.host, 'graph.microsoft.com');
    assert.equal(opts.method, 'GET');
    if (u.pathname.endsWith('/me')) return json({ mail: 'me@example.invalid' });
    assert.match(u.pathname, /mailFolders\/inbox\/messages$/);
    assert.doesNotMatch(u.search, /body|attachments|preview/i);
    return json({ value: [{ id: 'raw/=', isRead: false, subject: 'hello', bodyPreview: 'RAW',
      receivedDateTime: new Date(now).toISOString(), from: { emailAddress: { address: 'sender@example.invalid' } },
      replyTo: ['x','y'].map(n => ({ emailAddress: { address: n + '@example.invalid' } })) }] });
  } });
  await assert.rejects(api.list({ ...account('outlook'), address: 'different@example.invalid' }));
  assert.equal(count, 1);
  const data = await api.list(account('outlook'));
  assert.equal(count, 3);
  assert.equal(data.items[0].replyTo, null);
  assert.doesNotMatch(JSON.stringify(data), /RAW/);
});

test('mail metadata: reject redirects, private resolution, malformed success, oversize, provider outage and unexpected write scopes', async () => {
  for (const bad of [
    () => new Response('', { status: 302, headers: { location: 'https://example.invalid/' } }),
    () => json({}), () => json({ name: 'x'.repeat(300000) }),
    () => new Response('SENSITIVE', { status: 403 }), () => { throw new Error('SENSITIVE'); },
  ]) {
    let calls = 0;
    const api = createMailApi({ resolve, fetchImpl: async () => { calls++; return bad(); } });
    await assert.rejects(api.list(account()), e => !String(e).includes('SENSITIVE'));
    assert.equal(calls, 1);
  }
  let network = 0;
  const isolated = createMailApi({ resolve: async () => ['127.0.0.1'], fetchImpl: async () => { network++; } });
  await assert.rejects(isolated.list(account()));
  await assert.rejects(isolated.refresh(account()));
  assert.equal(network, 0);
  const unsafe = createMailApi({ resolve, fetchImpl: async () => json({ access_token: 'wrong', token_type: 'Bearer', expires_in: 600,
    scope: google + ' https://www.googleapis.com/auth/gmail.send' }) });
  await assert.rejects(unsafe.refresh(account()));
});

test('mail metadata: encrypted vault binds owner and account, refuses stale rotation, replaced keys and expired grants', t => {
  const { vault, keyFile, stateDir, options, advance } = fixture(t);
  const first = vault.link(owner, 'work', account());
  const row = vault.get(owner, 'work');
  assert.equal(row.grant, first.grant);
  assert.equal(vault.get('owner:10002', 'work'), null);
  assert.equal(vault.list(owner).length, 1);
  const box = vault.box(row, 'event:a', { text: 'private-draft' });
  assert.doesNotMatch(JSON.stringify(box), /private-draft|read-fixture|example.invalid/);
  assert.deepEqual(vault.unbox(row, 'event:a', box), { text: 'private-draft' });
  assert.throws(() => vault.unbox(row, 'event:b', box));
  const rotated = vault.rotate(row, { access: 'renewed', expires: now + 7200000, refresh: 'replacement' });
  assert.equal(rotated.access, 'renewed');
  assert.throws(() => vault.rotate(row, { access: 'stale', expires: now + 80000 }));
  assert.equal(vault.get(owner, 'work').access, 'renewed');
  const next = vault.link(owner, 'work', account('outlook'));
  assert.notEqual(next.grant, first.grant);
  assert.throws(() => vault.unbox(next, 'event:a', box));
  for (const f of fs.readdirSync(stateDir)) assert.doesNotMatch(fs.readFileSync(path.join(stateDir,f)).toString('latin1'), /read-fixture|renew-fixture|example.invalid/);
  assert.equal(vault.unlink(owner, 'work'), true);
  assert.equal(vault.get(owner, 'work'), null);
  assert.throws(() => vault.rotate(next, { access: 'late', expires: now + 80000 }));
  vault.link(owner, 'work', account());
  advance(31 * 86400000);
  assert.equal(vault.get(owner, 'work'), null);
  advance(-31 * 86400000);
  assert.throws(() => createMailVault({ ...options, checkKey: () => false }).get(owner, 'work'));
  fs.writeFileSync(keyFile, crypto.randomBytes(32));
  assert.throws(() => vault.get(owner, 'work'));
});

import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { openDatabase, pruneDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';

const sampleMail = {
  subject: '项目会 今天 14:00-15:00', from: 'alice@example.invalid', replyTo: 'reply@example.invalid', at: now,
};

function flow(t, api, expiry = now + 600000) {
  t.after(() => db?.close());
  const { vault, advance, stateDir, options } = fixture(t);
  const accountRow = vault.link(owner, 'work', { ...account(), expires: expiry });
  const clock = options.now;
  const cfg = { ownerQQ: '10001', simulation: { commitments: { enabled: true } } };
  const sent = [];
  let service, db, outbox, available = true, ready = true, sequence = 0;
  const noon = new Date(now);
  noon.setHours(14, 10, 0, 0);
  const agenda = { revision: 'v1', at: now, intervals: [{ start: noon.getTime(), end: noon.getTime() + 60000 }] };
  function restart() {
    db?.close();
    db = openDatabase({ file: path.join(stateDir, 'bridge.db') });
    const jobs = new JobQueue({ db, now: clock });
    outbox = new Outbox({
      db, now: clock, isReady: () => ready,
      deliver: async (payload, item) => {
        const body = guardDelegationDelivery(service, item);
        sent.push(body ?? payload.text);
        return { message_id: String(sent.length) };
      },
    });
    service = bindOwnerCommitments({ cfg, db, jobs, outbox, now: clock,
      mailOptions: { vault, api: api || { list: async () => ({ items: [sampleMail] }) } },
      available: () => available, quietHours: { enabled: false }, quietDelay: () => 0, calendar: () => agenda,
    });
  }
  restart();
  const send = (text, messageId = String(++sequence), changes = {}) => service.handle({
    kind: 'private', key: 'private:10001', messageId,
    event: { user_id: '10001', time: Math.floor(clock() / 1000), message: [{ type: 'text', data: { text } }] }, ...changes,
  });
  return { send, sent, restart, advance, vault, accountRow, agenda, cfg, last: () => sent.at(-1),
    available(value) { available = value; }, ready(value) { ready = value; },
    get outbox() { return outbox; }, get db() { return db; },
  };
}

test('owner mail: only original private QQ text, exact account selection, no model or external write and deterministic drafts', async t => {
  let calls = 0;
  const f = flow(t, { list: async () => { calls++; return { items: [sampleMail] }; } });
  const query = '查邮件 work';
  for (const changes of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' },
    { event: { user_id: '10002', message: [{ type: 'text', data: { text: query } }] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, { type: 'text', data: { text: query } }] } }]) {
    assert.equal(await f.send(query, 'bad', changes), false);
  }
  await f.send('我的邮箱');
  assert.match(f.last(), /work · gmail/);
  await f.send('查邮件 other');
  assert.equal(calls, 0);
  await Promise.all([f.send(query, 'original'), f.send(query, 'original')]);
  await f.send(query, 'original');
  assert.equal(calls, 1);
  assert.match(f.last(), /项目会/);
  assert.match(f.last(), /回复地址不同/);
  const mid = f.last().match(/m_[a-f0-9]{12}/)[0];
  await f.send('草拟回复 ' + mid + ' [CQ:at,qq=all]');
  assert.match(f.last(), /未保存/);
  const draft = '草拟回复 ' + mid + ' 感谢邀请，我会参加。';
  await f.send(draft, 'draft');
  assert.match(f.last(), /尚未发送/);
  assert.match(f.last(), /reply@example.invalid（与发件人不同/);
  const did = f.last().match(/d_[a-f0-9]{12}/)[0];
  f.restart();
  await f.send(draft, 'draft');
  await f.send('我的草稿 work');
  assert.deepEqual(f.last().match(/d_[a-f0-9]{12}/g), [did]);
  await f.send('查看草稿 ' + did);
  assert.match(f.last(), /我会参加/);
  const records = JSON.stringify([f.db.all("SELECT value FROM meta WHERE key GLOB 'whale-mail:*'"),
    f.db.all('SELECT * FROM outbox')]);
  assert.doesNotMatch(records, /我会参加|项目会|example.invalid|read-fixture|renew-fixture/);
  assert.equal(calls, 1);
  f.ready(false);
  await f.send('查看草稿 ' + did);
  await f.send('删除草稿 ' + did);
  const count = f.sent.length;
  f.ready(true);
  await f.outbox.drain(10);
  assert.equal(f.sent.length, count + 1);
  assert.match(f.last(), /已删除/);
  await f.send('查看草稿 ' + did);
  assert.match(f.last(), /已过期/);
});

test('owner mail: calendar joins based on explicit local intervals only, withhold stale results after queued changes', async t => {
  for (const change of ['revoke', 'replace', 'owner', 'expire', 'calendar', 'disable', 'inbox']) {
    const f = flow(t, { list: async () => ({ items: [sampleMail, { ...sampleMail, subject: '没有确切时间' }] }) });
    const text = '今天哪些邮件需要我处理，和日程冲突吗？';
    await f.send(text);
    assert.match(f.last(), /与日程重叠/);
    assert.match(f.last(), /需核对时间/);
    f.ready(false);
    await f.send(text);
    if (change === 'revoke') f.vault.unlink(owner, 'work');
    if (change === 'replace') f.vault.link(owner, 'work', account());
    if (change === 'owner') f.cfg.ownerQQ = '10002';
    if (change === 'expire') f.advance(5 * 60000);
    if (change === 'calendar') f.agenda.revision = 'changed';
    if (change === 'disable') f.cfg.simulation.commitments.enabled = false;
    if (change === 'inbox') f.available(false);
    f.ready(true);
    await f.outbox.drain(5);
    assert.equal(f.sent.length, 1, change);
  }
});

test('owner mail: no old consent on refresh or query race, isolate failures, rotate safely and prune expired private data', async t => {
  let calls = 0, renewals = 0;
  const f = flow(t, {
    refresh: async () => { renewals++; return { access: 'next', refresh: 'next-renewal', expires: now + 3600000 }; },
    list: async row => {
      calls++;
      assert.equal(row.access, 'next');
      if (calls === 2) throw new Error('PRIVATE-FAILURE');
      if (calls === 3) f.vault.unlink(owner, 'work');
      return { items: [sampleMail] };
    },
  }, now + 100);
  await f.send('查邮件');
  assert.match(f.last(), /项目会/);
  assert.equal(f.vault.get(owner, 'work').refresh, 'next-renewal');
  const mid = f.last().match(/m_[a-f0-9]{12}/)[0];
  await f.send('查邮件');
  assert.doesNotMatch(f.last(), /PRIVATE-FAILURE|项目会/);
  await f.send('查邮件');
  assert.doesNotMatch(f.last(), /项目会/);
  assert.equal(renewals, 1);
  f.vault.link(owner, 'work', account());
  await f.send('草拟回复 ' + mid + ' 不可复用');
  assert.match(f.last(), /已过期/);
  f.advance(31 * 60000);
  pruneDatabase(f.db, { now: now + 31 * 60000 });
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-mail:*'").n, 0);

  const interrupted = flow(t, {
    refresh: async () => {
      interrupted.vault.unlink(owner, 'work');
      return { access: 'should-not-rotate', expires: now + 3000000 };
    },
    list: async () => { calls++; },
  }, now + 500);
  await interrupted.send('查邮件');
  assert.equal(interrupted.vault.get(owner, 'work'), null);
  assert.equal(calls, 3);
});

test('mail metadata: overall timeout and revoked authority stop response processing before an additional request', async () => {
  let calls = 0;
  const slow = createMailApi({ resolve, timeoutMs: 30, fetchImpl: async () => {
    calls++;
    await new Promise(r => setTimeout(r, 100));
    return json({ emailAddress: 'me@example.invalid' });
  } });
  await assert.rejects(slow.list(account()));
  await new Promise(r => setTimeout(r, 130));
  assert.equal(calls, 1);
  let active = true;
  const changed = createMailApi({ resolve, fetchImpl: async () => {
    calls++;
    active = false;
    return json({ emailAddress: 'me@example.invalid' });
  } });
  await assert.rejects(changed.list(account(), () => { if (!active) throw new Error('revoked'); }));
  assert.equal(calls, 2);
});

test('mail metadata: local OAuth listener rejects foreign hosts, verifies PKCE state, and closes on success or timeout without real sockets', async () => {
  const { EventEmitter } = await import('node:events');
  const { authorizeInBrowser } = await import('../tools/whale-mail.mjs');
  class StubServer extends EventEmitter {
    listen(port, host, start) { this.host = host; this.port = port || 57733; start(); }
    address() { return { port: this.port }; }
    close() { this.closed = true; }
    closeAllConnections() { this.flushed = true; }
    request(host, url) {
      return new Promise(resolve => {
        this.emit('request', { socket: { remoteAddress: '127.0.0.1' }, headers: { host }, method: 'GET', url }, {
          writeHead(code) { this.code = code; }, end(message) { resolve([this.code, message]); },
        });
      });
    }
  }
  for (const provider of ['gmail', 'outlook']) {
    const stub = new StubServer();
    let params, received = 0;
    const setup = { app: { provider, clientId: 'test' }, serve: () => stub, timeout: 2000,
      api: { exchange: async () => { received++; return { access: 'access-fixture' }; } },
      show(url) { params = new URL(url).searchParams; } };
    const result = authorizeInBrowser(setup);
    const redirect = new URL(params.get('redirect_uri'));
    assert.equal(redirect.hostname, '127.0.0.1');
    assert.equal(stub.host, redirect.hostname);
    const reply = redirect.pathname + '?state=' + params.get('state') + '&code=canary';
    assert.equal((await stub.request('foreign.invalid', reply))[0], 400);
    assert.equal((await stub.request(redirect.host, reply + '&state=x'))[0], 400);
    assert.equal(received, 0);
    const [code, text] = await stub.request(redirect.host, reply);
    assert.equal(code, 200);
    assert.doesNotMatch(text, /canary|access-fixture/);
    assert.equal((await result).access, 'access-fixture');
    assert.equal(received, 1);
    assert.ok(stub.closed && stub.flushed);
    const stalled = new StubServer();
    await assert.rejects(authorizeInBrowser({ ...setup, timeout: 15, serve: () => stalled }));
    assert.ok(stalled.closed && stalled.flushed);
  }
});

test('owner mail: invalid replies, key under the checkout, exclusive pairing, consent isolation and tampered metadata', async t => {
  const { vault, stateDir, options } = fixture(t);
  const key = path.join(stateDir, 'unsafe');
  fs.writeFileSync(key, crypto.randomBytes(32));
  assert.throws(() => createMailVault({ ...options, keyFile: key }).link(owner, 'work', account()));
  vault.link(owner, 'work', account());
  assert.throws(() => vault.link(owner, 'work', account('outlook'), { exclusive: true }));
  assert.equal(vault.get(owner, 'work').provider, 'gmail');
  const f = flow(t, { list: async () => ({ items: [{ ...sampleMail, replyTo: null }] }) });
  await f.send('查邮件');
  const ref = f.last().match(/m_[0-9a-f]{12}/)[0];
  await f.send('草拟回复 ' + ref + ' 取消');
  assert.match(f.last(), /无法确认/);
  const keyId = 'whale-mail:' + ref;
  const row = JSON.parse(f.db.get('SELECT value FROM meta WHERE key=?', keyId).value);
  row.until += 86400000;
  f.db.run('UPDATE meta SET value=? WHERE key=?', JSON.stringify(row), keyId);
  await f.send('草拟回复 ' + ref + ' 不能保存');
  assert.match(f.last(), /已过期/);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-mail:d_*'").n, 0);
});
