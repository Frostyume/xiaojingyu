import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createQqReader } from '../runtime/kernel/qq-mail-reader.js';

const address = 'synthetic@qq.com';
const account = { address, provider: 'qq', authorizationCode: 'SyntheticCode123' };
const at = Date.parse('2026-03-14T10:00:00Z');
const sample = (uid = 910, seq = 205) => ({
  uid, seq, flags: new Set(['\\Recent']), internalDate: new Date(at),
  envelope: { from: [{ address: 'Reader@example.org' }], replyTo: [{ address: 'Reply@example.org' }],
    to: [{ address: 'private@example.org' }], subject: 'Study [CQ:at,qq=all]\nnotice', date: new Date(at - 1000) }
});
const expected = { from: 'reader@example.org', replyTo: 'reply@example.org',
  subject: 'Study ［CQ:at,qq=all］ notice', at };

function fixture(timeoutMs = 1000) {
  const f = {
    options: [], commands: [], calls: [], writes: [], events: [], closed: 0, valid: true, bytes: 1024,
    box: { path: 'INBOX', readOnly: true, uidValidity: 37n, exists: 205, uidNext: 1020 },
    matches: [910], rows: [sample()]
  };
  class Client extends EventEmitter {
    constructor(options) {
      super();
      f.client = this;
      f.options.push(options);
    }
    stats() { return { sent: 200, received: f.bytes }; }
    write(command) { f.writes.push(command); }
    async handleResponse() { return true; }
    async exec(command) {
      f.commands.push(command);
      await f.beforeWrite?.(command);
      this.write(command);
      await this.handleResponse();
    }
    async connect() {
      f.calls.push(['connect']);
      await f.opening?.();
      if (!f.preauth) await this.exec('LOGIN');
      this.authenticated = true;
      this.usable = true;
      await f.connected?.();
    }
    async mailboxOpen(path, options) {
      f.calls.push(['mailboxOpen', path, options]);
      await this.exec(options.readOnly ? 'EXAMINE' : 'SELECT');
      this.mailbox = f.box;
      return this.mailbox;
    }
    async search(query, options) {
      f.calls.push(['search', query, options]);
      await this.exec('UID SEARCH');
      await f.afterSearch?.();
      return f.matches;
    }
    async *fetch(range, query, options) {
      f.calls.push(['fetch', range, query, options]);
      await this.exec('UID FETCH');
      for (const row of f.rows) {
        await f.beforeRow?.();
        yield row;
      }
      await f.afterRows?.();
    }
    close() { this.isClosed = true; this.usable = false; f.closed++; this.emit('close'); }
  }
  const reader = createQqReader({ load: () => { if (f.unavailable) throw new Error('path to private component'); return Client; }, timeoutMs });
  f.check = () => f.valid;
  f.verify = (row = account, check = f.check) => reader.verify(row, check);
  f.list = (row = account, check = f.check) => reader.list(row, check);
  return f;
}

async function denied(promise) {
  await assert.rejects(promise, error => {
    assert.equal(error.message, '无法核对 QQ 邮箱，请在本机检查连接和授权。');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack, /SyntheticCode|synthetic@qq|private component|server detail/);
    return true;
  });
}

test('QQ reader: pairing authenticates on a fixed TLS endpoint and examines only INBOX', async () => {
  const f = fixture();
  assert.equal(await f.verify({ ...account, host: 'other.invalid', tls: { rejectUnauthorized: false }, debug: true }), true);
  assert.deepEqual(f.calls, [['connect'], ['mailboxOpen', 'INBOX', { readOnly: true }]]);
  assert.deepEqual(f.writes, ['LOGIN', 'EXAMINE']);
  assert.equal(f.closed, 1);
  const opts = f.options[0];
  assert.equal(opts.host, 'imap.qq.com');
  assert.equal(opts.servername, opts.host);
  assert.equal(opts.port, 993);
  assert.equal(opts.secure, true);
  assert.deepEqual(opts.tls, { rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  assert.deepEqual(opts.auth, { user: address, pass: account.authorizationCode, loginMethod: 'LOGIN' });
  for (const key of ['logger', 'logRaw', 'emitLogs']) assert.equal(opts[key], false);
  for (const key of ['disableAutoIdle', 'disableAutoEnable', 'disableCompression', 'disableBinary']) assert.equal(opts[key], true);
  for (const key of ['connectionTimeout', 'greetingTimeout', 'socketTimeout']) assert.equal(opts[key], 1000);
  for (const key of ['maxLineLength', 'maxLiteralSize', 'maxResponseSize', 'maxResponseTokens']) {
    assert.ok(opts[key] > 0 && opts[key] <= 65536);
  }
});

test('QQ reader: bound sequence search, sparse UIDs, one metadata-only fetch of the highest five', async () => {
  const f = fixture();
  f.matches = [120, 154, 189, 260, 835, 910];
  f.rows = [sample(154, 115), sample(189, 131), sample(260, 147), sample(835, 190), sample()];
  for (const row of f.rows) row.envelope.subject = 'Mail ' + row.uid;
  const result = await f.list();
  assert.deepEqual(f.writes, ['LOGIN', 'EXAMINE', 'UID SEARCH', 'UID FETCH']);
  assert.deepEqual(f.calls[2], ['search', { seq: '106:205', seen: false, deleted: false }, { uid: true, strict: true }]);
  assert.deepEqual(f.calls[3], ['fetch', '910,835,260,189,154',
    { uid: true, flags: true, envelope: true, internalDate: true }, { uid: true }]);
  assert.deepEqual(result, { items: [910, 835, 260, 189, 154].map(uid => ({ ...expected, subject: 'Mail ' + uid })), more: true });
  assert.equal(f.closed, 1);
});

test('QQ reader: no content requests when inbox or unread sample is empty', async () => {
  for (const exists of [0, 3]) {
    const f = fixture();
    f.box.exists = exists;
    f.matches = [];
    assert.deepEqual(await f.list(), { items: [], more: false });
    assert.equal(f.calls.some(c => c[0] === 'fetch'), false);
    if (exists) assert.equal(f.calls[2][1].seq, '1:3');
    else assert.equal(f.calls.length, 2);
  }
});

test('QQ reader: current flags, receipt date, display sanitization and exact reply target', async () => {
  const f = fixture();
  assert.deepEqual(await f.list(), { items: [expected], more: false });
  for (const flag of ['\\seen', '\\Deleted', '\\SEEN']) {
    const g = fixture();
    g.rows[0].flags.add(flag);
    assert.deepEqual(await g.list(), { items: [], more: false });
  }
  for (const values of [undefined, [], [{ address: 'a@invalid' }], [{ address: 'a@a.org' }, { address: 'b@b.org' }]]) {
    const g = fixture();
    g.rows[0].envelope.replyTo = values;
    assert.equal((await g.list()).items[0].replyTo, null);
    g.rows[0].envelope = { from: values, replyTo: [{ address: 'a@a.org' }] };
    assert.deepEqual((await g.list()).items[0], { from: null, replyTo: null, subject: '（无主题）', at });
  }
  const g = fixture();
  g.rows[0].envelope.subject = '鲸🐳'.repeat(100);
  assert.equal((await g.list()).items[0].subject, '鲸🐳'.repeat(60));
});

test('QQ reader: no credentials outside the selected account or without exact current consent', async () => {
  const f = fixture();
  for (const change of [{ address: 'other@example.org' }, { address: 'user@evilqq.com' }, { address: 'a@b@qq.com' },
    { provider: 'gmail' }, { authorizationCode: '' }, { authorizationCode: 'invalid\nvalue' }]) {
    await denied(f.verify({ ...account, ...change }));
  }
  for (const check of [null, () => false, () => 1, async () => true, () => { throw new Error('server detail'); }]) {
    await denied(f.list(account, check));
  }
  f.unavailable = true;
  await denied(f.list());
  assert.equal(f.options.length, 0);
});

test('QQ reader: PREAUTH may not enumerate mailboxes or issue any mailbox operation without a successful LOGIN', async () => {
  for (const command of ['LIST', 'LSUB', 'NAMESPACE', 'EXAMINE', 'UID SEARCH', 'UID FETCH']) {
    const f = fixture();
    f.preauth = true;
    f.connected = () => f.client.exec(command);
    await denied(f.list());
    assert.deepEqual(f.writes, []);
  }
});

test('QQ reader: fail closed on PREAUTH, mutable or unconfirmed read-only state and UID validity mismatches', async () => {
  for (const change of [
    f => { f.preauth = true; }, f => { f.box.path = 'Trash'; }, f => { f.box.readOnly = false; },
    f => { delete f.box.readOnly; }, f => { f.box.uidValidity = 0n; }, f => { f.box.uidValidity = 0x100000000n; },
    f => { f.box.exists = -1; }, f => { f.box.uidNext = 100; },
    f => { f.afterSearch = () => { f.box.uidValidity++; }; },
    f => { f.beforeRow = () => { f.box.readOnly = false; }; },
    f => { f.afterRows = () => { f.client.mailbox = { ...f.box }; }; }
  ]) {
    const f = fixture();
    change(f);
    await denied(f.list());
    assert.equal(f.closed, 1);
  }
});

test('QQ reader: reject oversized, duplicate, absent, unexpected or malformed results', async () => {
  for (const matches of [false, null, [910, 910], [0], [1.2], [1020], ['910'], Array.from({ length: 101 }, (_, i) => i + 300)]) {
    const f = fixture();
    f.matches = matches;
    await denied(f.list());
    assert.equal(f.writes.includes('UID FETCH'), false);
  }
  for (const rows of [[], [sample(), sample()], [sample(911)], [sample(910, 105)], [sample(910, 206)],
    [{ ...sample(), flags: undefined }], [{ ...sample(), internalDate: new Date(NaN) }], [{ ...sample(), envelope: null }],
    [{ ...sample(), envelope: { subject: 'x'.repeat(8193) } }]]) {
    const f = fixture();
    f.rows = rows;
    await denied(f.list());
    assert.equal(f.closed, 1);
  }
});

test('QQ reader: guard each command and write, close on disconnect, undue response volume or a hidden retry', async () => {
  for (const change of [
    f => { f.opening = () => { f.valid = false; }; },
    f => { f.connected = () => { f.valid = false; }; },
    f => { f.beforeWrite = op => { if (op === 'UID FETCH') f.valid = false; }; },
    f => { f.afterSearch = () => { f.valid = false; }; },
    f => { f.beforeRow = () => { f.valid = false; }; },
    f => { f.afterRows = () => { f.valid = false; }; },
    f => { f.afterSearch = () => { f.bytes = 256 * 1024 + 1; }; },
    f => { f.connected = async () => { for (let i = 0; i < 129; i++) await f.client.handleResponse(); }; },
    f => { f.afterSearch = () => f.client.emit('expunge'); },
    f => { f.beforeRow = () => f.client.emit('error', new Error('server detail')); },
    f => { f.afterRows = () => f.client.emit('close'); },
    f => { f.afterRows = () => f.client.exec('UID FETCH'); },
    f => { f.afterSearch = () => f.client.exec('UID STORE'); },
    f => { f.afterSearch = () => { throw new Error('server detail'); }; }
  ]) {
    const f = fixture();
    change(f);
    await denied(f.list());
    assert.equal(f.closed, 1);
    assert.equal(f.writes.includes('UID STORE'), false);
    assert.ok(f.writes.filter(command => command === 'UID FETCH').length <= 1);
    if (f.beforeWrite) assert.equal(f.writes.includes('UID FETCH'), false);
    if (f.opening) assert.equal(f.writes.length, 0);
  }
});

test('QQ reader: a swallowed guard failure still aborts the whole request immediately', { timeout: 1000 }, async () => {
  const f = fixture(5000);
  f.connected = async () => {
    f.valid = false;
    try { await f.client.exec('NAMESPACE'); } catch {}
    return new Promise(() => {});
  };
  await denied(f.verify());
  assert.equal(f.closed, 1);
  assert.deepEqual(f.writes, ['LOGIN']);
});

test('QQ reader: deadline includes authentication and delayed callbacks cannot start new commands', async () => {
  const f = fixture(20);
  const gate = Promise.withResolvers();
  f.opening = () => gate.promise;
  await denied(f.list());
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.writes, []);
  assert.equal(f.closed, 1);
  const delay = fixture(20);
  const pending = Promise.withResolvers();
  delay.afterSearch = () => pending.promise;
  await denied(delay.list());
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delay.closed, 1);
  assert.equal(delay.writes.includes('UID FETCH'), false);
});
