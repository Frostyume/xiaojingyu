import assert from 'node:assert/strict';
import test from 'node:test';
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { qqMailAvailable, loadQqImap, qqImapVersion } from '../runtime/kernel/qq-mail-runtime.js';
import { createQqReader } from '../runtime/kernel/qq-mail-reader.js';
import { createMailVault } from '../runtime/kernel/mail-vault.js';
import { mailProvider } from '../runtime/kernel/mail-api.js';
import { connectQqMailbox } from '../tools/whale-mail.mjs';

const principal = 'owner:123';
const credentials = () => ({ provider: 'qq', address: 'fixture' + randomBytes(3).toString('hex') + '@qq.com',
  authorizationCode: randomBytes(8).toString('hex') });

// Exercise the actual optional client with an in-memory Duplex transport.
// Only command names are retained. No server, TLS, DNS or real account.
export async function exerciseQqProtocol(ImapFlow, mode) {
  const events = [], commands = [], optionsSeen = [];
  let beforeFetch = false, opened = 0, ended = false;
  const valid = () => !(mode === 'revoked' && beforeFetch);
  const raw = credentials();
  const transport = {
    connect(options, ready) {
      opened++;
      assert.equal(options.host, 'imap.qq.com');
      assert.equal(options.port, 993);
      assert.equal(options.secure, true);
      assert.equal(options.tls.rejectUnauthorized, true);
      assert.equal(options.servername, options.host);
      const socket = new Duplex({
        read() {},
        destroy(err, callback) { ended = true; callback(err); },
        write(chunk, _, cb) {
          const line = chunk.toString('utf8').trim();
          const tag = line.split(' ')[0];
          const cmd = line.slice(tag.length + 1);
          const op = /^(?:UID )?[A-Z]+/.exec(cmd)?.[0] || 'invalid';
          commands.push(op);
          const finish = (...parts) => {
            cb();
            setImmediate(() => { if (!socket.destroyed) socket.push([...parts, tag + ' OK done'].join('\r\n') + '\r\n'); });
          };
          if (op === 'CAPABILITY') return finish('* CAPABILITY IMAP4rev1 AUTH=PLAIN');
          if (op === 'LOGIN') {
            assert.ok(cmd.includes(raw.address) && cmd.includes(raw.authorizationCode));
            return finish();
          }
          if (op === 'LIST') return finish('* LIST (\\HasNoChildren) "/" "INBOX"');
          if (op === 'LSUB') return finish('* LSUB () "/" "INBOX"');
          if (op === 'EXAMINE') {
            assert.match(cmd, /^EXAMINE "?INBOX"?$/);
            cb();
            setImmediate(() => socket.push([
              '* FLAGS (\\Seen \\Deleted)', '* 106 EXISTS', '* 0 RECENT',
              '* OK [UIDVALIDITY 555] stable', '* OK [UIDNEXT 1600] next',
              tag + ' OK [READ-ONLY] inbox', '',
            ].join('\r\n')));
            return;
          }
          if (op === 'UID SEARCH') {
            optionsSeen.push(cmd);
            beforeFetch = true;
            return finish('* SEARCH 55 800 820 835 1000 1511');
          }
          if (op === 'UID FETCH') {
            optionsSeen.push(cmd);
            const stamp = '"04-Nov-2026 09:15:12 +0800"';
            const address = '((NIL NIL "sender" "example.invalid"))';
            const rows = [800, 820, 835, 1000, 1511].map((uid, i) => {
              const subject = '"sample ' + uid + '"';
              const envelope = '(NIL ' + subject + ' ' + [address, address, address].join(' ') + ' NIL NIL NIL NIL NIL)';
              const flags = i === 1 ? '\\Seen' : '';
              return '* ' + (80 + i) + ' FETCH (UID ' + uid + ' FLAGS (' + flags +
                ') INTERNALDATE ' + stamp + ' ENVELOPE ' + envelope + ')';
            });
            return finish(...rows);
          }
          cb(new Error('Unexpected IMAP command ' + op));
        },
      });
      socket.authorized = true;
      socket.getCipher = () => ({ name: 'simulation', version: 'TLSv1.3' });
      setImmediate(() => {
        ready();
        socket.push('* ' + (mode === 'preauth' ? 'PREAUTH' : 'OK') + ' in-memory mailbox\r\n');
      });
      return socket;
    },
  };
  class LocalImap extends ImapFlow {
    constructor(options) {
      super({ ...options, transport });
      this.on('error', () => events.push('error'));
    }
    async connect() {
      assert.equal(this.options.transport, transport);
      return super.connect();
    }
  }
  const reader = createQqReader({ load: () => LocalImap, timeoutMs: 3000 });
  try {
    if (mode === 'bridge') {
      await approvedToDraft(raw, reader);
      assert.equal(opened, 2);
      assert.equal(commands.filter(c => c === 'EXAMINE').length, 2);
      assert.equal(commands.filter(c => c === 'UID SEARCH').length, 1);
      assert.equal(commands.filter(c => c === 'UID FETCH').length, 1);
      return commands;
    }
    if (mode === 'verify') {
      assert.equal(await reader.verify(raw, valid), true);
      assert.equal(commands.includes('UID SEARCH'), false);
    } else if (mode === 'preauth' || mode === 'revoked') {
      await assert.rejects(reader.list(raw, valid));
      assert.equal(commands.includes('UID FETCH'), false);
      assert.equal(commands.includes('UID SEARCH'), mode === 'revoked');
      if (mode === 'preauth') assert.ok(commands.every(c => c === 'CAPABILITY'));
    } else {
      const page = await reader.list(raw, valid);
      assert.equal(page.more, true);
      assert.deepEqual(page.items.map(i => i.subject), ['sample 1511', 'sample 1000', 'sample 835', 'sample 800']);
      assert.ok(page.items.every(i => i.from === 'sender@example.invalid' && i.replyTo === i.from && Number.isSafeInteger(i.at)));
      assert.equal(optionsSeen.length, 2);
      assert.match(optionsSeen[0], /^UID SEARCH /);
      assert.deepEqual(optionsSeen[0].slice(11).split(' ').sort(), ['7:106', 'UNDELETED', 'UNSEEN']);
      const [, ids, fields] = /^UID FETCH ([\d,]+) \(([A-Z ]+)\)$/.exec(optionsSeen[1]) || [];
      assert.deepEqual(ids?.split(',').map(Number).sort((a,b) => a-b), [800,820,835,1000,1511]);
      assert.deepEqual(fields?.split(' ').sort(), ['ENVELOPE', 'FLAGS', 'INTERNALDATE', 'UID']);
    }
    assert.equal(opened, 1);
    if (mode !== 'preauth') {
      assert.equal(commands.filter(c => c === 'LOGIN').length, 1);
      assert.equal(commands.filter(c => c === 'EXAMINE').length, 1);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ended, true);
    return commands;
  } catch (error) {
    throw new Error(mode + ' simulated protocol failed at ' + [...commands, ...events].join(', ') +
      ' / ' + optionsSeen.join(' | ') + ' / ' + error.name + ' ' + error.message.slice(0, 220));
  }
}

test('qq pairing: missing optional client never opens a socket and installations run the wire tests', async () => {
  if (!qqMailAvailable()) {
    assert.throws(loadQqImap, /兼容/);
    await assert.rejects(createQqReader().list(credentials(), () => true), /无法核对/);
    return;
  }
  for (const mode of ['verify', 'list', 'revoked', 'preauth', 'bridge']) await exerciseQqProtocol(loadQqImap(), mode);
});

function disposable(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-qq-mail-'));
  const repo = path.join(dir, 'checkout');
  fs.mkdirSync(repo);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'key.bin');
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const stateDir = path.join(repo, 'state');
  let time = 1800000000000;
  const options = { stateDir, keyFile, checkKey: () => true, now: () => time };
  const vault = createMailVault(options);
  return { dir, repo, stateDir, vault, options, tick(ms) { time += ms; } };
}

function consoleFixture(raw, overrides = {}) {
  const input = new EventEmitter();
  const prompts = [], states = [];
  const lines = [raw.address + '\r', raw.authorizationCode + '\r'];
  Object.assign(input, {
    isTTY: true, isRaw: false,
    setRawMode(value) { input.isRaw = value; states.push(value); }, pause() {},
    resume() {
      const line = lines.shift();
      queueMicrotask(() => input.emit('data', Buffer.from(line || '\u0003')));
    },
  });
  const output = { isTTY: true, write(message) { prompts.push(message); } };
  const settings = { input, output, principal, alias: 'personal', owner: () => principal,
    available: () => true, reader: { async verify(row, check) { return row.address === raw.address &&
      row.authorizationCode === raw.authorizationCode && check() === true; } }, ...overrides };
  return { input, prompts, states, lines, run: () => connectQqMailbox(settings) };
}

test('qq pairing: a first link works before boot and cannot cross the OAuth or owner boundary', async t => {
  const { stateDir, vault, options } = disposable(t);
  const raw = credentials();
  const term = consoleFixture(raw, { vault });
  term.lines[1] = 'x\b' + raw.authorizationCode + '\r\n';
  assert.deepEqual(vault.list(principal), []);
  assert.equal(fs.existsSync(stateDir), false);
  await term.run();
  assert.deepEqual(term.states, [true, false, true, false]);
  assert.equal(term.input.listenerCount('data'), 0);
  assert.equal(term.input.listenerCount('error'), 0);
  const linked = createMailVault(options).get(principal, 'personal');
  assert.ok(linked?.provider === 'qq' && linked.authorizationCode === raw.authorizationCode);
  assert.equal(linked.until - linked.created, 30 * 86400000);
  assert.equal(vault.get('owner:456', 'personal'), null);
  assert.throws(() => mailProvider('qq'));
  const tokens = { access: 'new', expires: linked.until, refresh: 'refresh' };
  assert.throws(() => vault.rotate(linked, tokens));
  assert.throws(() => vault.rotate({ ...linked, provider: 'gmail' }, tokens));
  assert.throws(() => vault.link(principal, 'personal', credentials()));
  const google = { provider: 'gmail', address: 'me@example.invalid', ...tokens, clientId: 'fixture' };
  assert.throws(() => vault.link(principal, 'personal', google));
  assert.throws(() => vault.link(principal, 'work', { ...google, authorizationCode: raw.authorizationCode }));
  assert.throws(() => vault.link(principal, 'work', { ...raw, ...tokens }));
  assert.throws(() => vault.link(principal, 'work', { ...raw, address: 'me@example.invalid' }));
  vault.link(principal, 'work', google);
  assert.throws(() => vault.link(principal, 'work', raw));
  for (const secret of [raw.address, raw.authorizationCode]) {
    assert.ok(!term.prompts.join('').includes(secret));
    assert.ok(!JSON.stringify(vault.list(principal)).includes(secret));
    for (const file of fs.readdirSync(stateDir)) assert.ok(!fs.readFileSync(path.join(stateDir, file)).includes(secret));
  }
  assert.equal(vault.unlink(principal, 'personal'), true);
  assert.equal(vault.get(principal, 'personal'), null);
  assert.equal(vault.get(principal, 'work').provider, 'gmail');
});

test('qq pairing: no echo, no pairing on cancellation, malformed paste, changed owner, stale alias or failure', async t => {
  for (const mode of ['cancel', 'paste', 'bad', 'eof', 'redirected', 'no-peer', 'revoked', 'replaced', 'throw', 'no-receipt']) {
    const { vault } = disposable(t);
    let owner = principal, attempts = 0;
    const raw = credentials();
    const term = consoleFixture(raw, { vault, owner: () => owner, available: () => mode !== 'no-peer',
      reader: { async verify(row, check) {
        attempts++;
        assert.ok(check());
        if (mode === 'throw') throw new Error(raw.authorizationCode);
        if (mode === 'revoked') owner = 'owner:456';
        if (mode === 'replaced') vault.link(principal, 'personal', credentials());
        return mode !== 'no-receipt';
      } },
    });
    if (mode === 'cancel') term.lines[1] = '\u0003';
    if (mode === 'paste') term.lines[1] += 'second\n';
    if (mode === 'bad') term.lines[1] = 'not valid\r';
    if (mode === 'eof') term.input.resume = () => queueMicrotask(() => term.input.emit('end'));
    if (mode === 'redirected') term.input.isTTY = false;
    await assert.rejects(term.run(), e => !String(e).includes(raw.authorizationCode));
    assert.equal(attempts, ['revoked', 'replaced', 'throw', 'no-receipt'].includes(mode) ? 1 : 0);
    assert.equal(term.input.isRaw, false);
    assert.equal(term.input.listenerCount('data'), 0);
    assert.ok(!term.prompts.join('').includes(raw.authorizationCode));
    assert.ok(vault.get(principal, 'personal')?.authorizationCode !== raw.authorizationCode);
    assert.equal(vault.list(principal).length, mode === 'replaced' ? 1 : 0);
  }
});

test('qq pairing: the eight active account limit excludes expired aliases but rejects clock rollback', t => {
  const { vault, tick } = disposable(t);
  for (let i = 0; i < 8; i++) vault.link(principal, 'acct' + i, credentials());
  assert.throws(() => vault.link(principal, 'next', credentials()));
  tick(-1000);
  assert.throws(() => vault.link(principal, 'acct0', credentials()));
  tick(1000 + 30 * 86400000);
  assert.deepEqual(vault.list(principal), []);
  vault.link(principal, 'next', credentials());
  assert.deepEqual(vault.list(principal).map(row => row.alias), ['next']);
});

test('qq pairing: optional client is resolved strictly inside the checkout without loading on inventory', async t => {
  const { repo } = disposable(t);
  const kernel = path.join(repo, 'src', 'core');
  fs.mkdirSync(kernel, { recursive: true });
  const module = path.join(kernel, 'qq-mail-runtime.mjs');
  fs.copyFileSync(fileURLToPath(new URL('../runtime/kernel/qq-mail-runtime.js', import.meta.url)), module);
  const current = await import(pathToFileURL(module).href);
  assert.equal(current.qqMailAvailable(), false);
  const folder = path.join(repo, 'node_modules', 'imapflow');
  const entry = path.join(folder, 'dist', 'cjs', 'imap-flow.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  const write = version => fs.writeFileSync(path.join(folder, 'package.json'),
    JSON.stringify({ name: 'imapflow', version, main: './dist/cjs/imap-flow.js' }));
  fs.writeFileSync(entry, "throw new Error('fixture must never execute on inventory');\n");
  write('0.0.0');
  assert.equal(current.qqMailAvailable(), false);
  assert.throws(current.loadQqImap, /兼容/);
  write(qqImapVersion);
  assert.equal(current.qqMailAvailable(), true);
  assert.throws(current.loadQqImap, /兼容/);
  fs.writeFileSync(entry, 'module.exports = { ImapFlow: class Simulated {} };\n');
  assert.equal(current.loadQqImap().name, 'Simulated');
});

async function approvedToDraft(raw, reader) {
  const cleanup = [];
  const { vault } = disposable({ after(fn) { cleanup.push(fn); } });
  try {
    const { bridgeHarness } = await import('./bridge-harness.mjs');
    const { bindOwnerCommitments } = await import('../runtime/kernel/owner-commitments.js');
    const term = consoleFixture(raw, { vault, reader });
    await term.run();
    const h = await bridgeHarness({
      config: { simulation: { commitments: { enabled: true }, reminders: { enabled: false } } },
      globals: {
        http: { createServer() { throw new Error('no listeners'); } },
        bindOwnerCommitments(options) {
          assert.ok(options.mailOptions.stateDir);
          return bindOwnerCommitments({ ...options, mailOptions: {
            vault, qqReader: reader, qqAvailable: () => true,
            api: { async refresh() { assert.fail('unexpected OAuth'); }, async list() { assert.fail('unexpected API'); } },
          } });
        },
      },
    });
    cleanup.push(() => h.close());
    h.setMode('simulation');
    h.setSnowlumaConnected(true);
    let seq = 33000;
    const send = async (text, id = ++seq) => {
      const event = { user_id: 123, self_id: 999, message_id: id, time: Math.floor(Date.now() / 1000),
        message: [{ type: 'text', data: { text } }] };
      await h.processInbound('private', 123, event, h.recordInbound('private', 123, event));
      assert.equal(h.calls.prompts.length, 0);
      return h.calls.sent.at(-1)?.text;
    };
    assert.match(await send('我的邮箱'), /personal · qq/);
    const id = ++seq;
    const list = await send('查邮件 personal', id);
    assert.match(list, /QQ 邮箱只读抽样/);
    assert.match(list, /sample 1511/);
    assert.doesNotMatch(list, /sample 820/);
    assert.equal(list.match(/m_[0-9a-f]{12}/g).length, 4);
    await send('查邮件 personal', id);
    const item = list.match(/m_[0-9a-f]{12}/)[0];
    const draft = await send('草拟回复 ' + item + ' 明早核对安排。');
    assert.match(draft, /本地草稿 d_/);
    assert.match(draft, /回复给 sender@example.invalid/);
    const db = h.getOutbox().db;
    const rows = JSON.stringify([db.all('SELECT payload_json FROM outbox'),
      db.all("SELECT value FROM meta WHERE key GLOB 'whale-mail:*'")]);
    assert.ok(!rows.includes(raw.authorizationCode) && !rows.includes(raw.address));
    assert.doesNotMatch(rows, /明早核对安排|sample 1511|sender@example/);
    vault.unlink(principal, 'personal');
    assert.doesNotMatch(await send('查看草稿 ' + draft.match(/d_[0-9a-f]{12}/)[0]), /明早核对安排/);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}

test('qq pairing: private bridge intake consumes a separately authorized local account and protects its draft', async () => {
  const raw = credentials();
  let reads = 0;
  await approvedToDraft(raw, {
    async verify(row, check) { return row.authorizationCode === raw.authorizationCode && check(); },
    async list(row, check) {
      assert.ok(check() && row.address === raw.address);
      reads++;
      return { more: true, items: [1511,1000,835,800].map(id => ({
        from: 'sender@example.invalid', replyTo: 'sender@example.invalid', subject: 'sample ' + id, at: Date.now(),
      })) };
    },
  });
  assert.equal(reads, 1);
});
