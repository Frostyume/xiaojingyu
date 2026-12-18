import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memoryCommand } from '../tools/whale-memory.mjs';

// Synthetic directories and an exclusive mock writer only. Never run the
// actual ACL routines, read process configuration or open an existing key.
function fixture(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'whale-memory-init-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo'), keys = path.join(base, 'repo-extra');
  fs.mkdirSync(root);
  fs.mkdirSync(keys);
  const file = path.join(keys, 'private.key');
  const env = { WHALE_MEMORY_KEY_FILE: file };
  const calls = [];
  const acl = {
    writePrivateFile(target, key) {
      assert.equal(target, file);
      calls.push('write');
      fs.writeFileSync(target, key, { flag: 'wx' });
    },
    isHardened(target) {
      assert.equal(target, file);
      calls.push('verify');
      return true;
    },
  };
  const run = (args = ['init']) => {
    const reply = memoryCommand(args, { root, env, acl });
    assert.equal(typeof reply.message, 'string');
    assert.ok(!reply.message.includes(base) && !reply.message.includes('private.key'));
    assert.doesNotMatch(reply.message, /[a-f0-9]{64}/i);
    return reply;
  };
  return { base, root, keys, file, env, acl, calls, run };
}

test('memory init: explicit init creates distinct external 32-byte keys without opening state or overwriting', t => {
  const generated = [];
  for (let n = 0; n < 2; n++) {
    const f = fixture(t);
    f.env.WHALE_MAIL_KEY_FILE = path.join(f.keys, 'other.key');
    const reply = f.run();
    assert.equal(reply.ok, true);
    assert.deepEqual(f.calls, ['write', 'verify']);
    const bytes = fs.readFileSync(f.file);
    assert.equal(bytes.length, 32);
    assert.ok(!bytes.equals(Buffer.alloc(32)) && !reply.message.includes(bytes.toString('base64')));
    generated.push(bytes);
    assert.equal(f.run().ok, false);
    assert.ok(fs.readFileSync(f.file).equals(bytes));
    assert.deepEqual(f.calls, ['write', 'verify']);
    assert.deepEqual(fs.readdirSync(f.root), []);
    assert.deepEqual(fs.readdirSync(f.keys), ['private.key']);
  }
  assert.ok(!generated[0].equals(generated[1]));
});

test('memory init: no implicit operations, unset, relative, unsafe and repository paths rejected before ACL', t => {
  const f = fixture(t);
  for (const args of [[], ['show'], ['init', 'value'], ['INIT'], ['--init']]) assert.equal(f.run(args).ok, false);
  const invalid = [undefined, '', 'relative.key', f.file + '\n', f.file + path.sep, f.file + '\u200b',
    path.join(f.root, 'inside.key'), path.join(f.keys, 'missing', 'key'),
    f.keys + path.sep + '..' + path.sep + 'bad.key', '//example.invalid/share/key'];
  if (process.platform === 'win32') invalid.push(f.file + ':x', path.join(f.keys, 'CON.key'), f.file + '.',
    '\\\\?\\' + f.file, '\\\\server.invalid\\share\\key');
  for (const value of invalid) {
    f.env.WHALE_MEMORY_KEY_FILE = value;
    assert.equal(f.run().ok, false);
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(fs.readdirSync(f.keys), []);
});

test('memory init: refuses mail collision, existing empty files, hard links and linked directories', t => {
  const f = fixture(t);
  f.env.WHALE_MAIL_KEY_FILE = f.file;
  assert.equal(f.run().ok, false);
  if (process.platform === 'win32') {
    f.env.WHALE_MAIL_KEY_FILE = f.file.toUpperCase();
    assert.equal(f.run().ok, false);
  }
  delete f.env.WHALE_MAIL_KEY_FILE;
  fs.writeFileSync(f.file, '');
  assert.equal(f.run().ok, false);
  fs.linkSync(f.file, path.join(f.keys, 'other.key'));
  assert.equal(f.run().ok, false);
  assert.equal(fs.statSync(f.file).size, 0);
  const alias = path.join(f.base, 'alias');
  fs.symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.env.WHALE_MEMORY_KEY_FILE = path.join(alias, 'unsafe.key');
  assert.equal(f.run().ok, false);
  assert.deepEqual(fs.readdirSync(f.root), []);
  assert.deepEqual(f.calls, []);
});

test('memory init: an existing collection or SQLite sidecar prevents generating a replacement key', t => {
  for (const suffix of ['', '-wal', '-shm', '-journal', '.init-1234']) {
    const f = fixture(t), state = path.join(f.root, 'state');
    fs.mkdirSync(state);
    const file = path.join(state, 'private-memory.v1.sqlite' + suffix);
    fs.writeFileSync(file, 'synthetic collection');
    assert.equal(f.run().ok, false);
    assert.deepEqual(f.calls, []);
    assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic collection');
    assert.equal(fs.existsSync(f.file), false);
  }
});

test('memory init: errors stay opaque, an intervening file is not removed, and ACL verification must succeed', t => {
  const f = fixture(t);
  f.acl.writePrivateFile = (target, bytes) => { throw Error(target + bytes.toString('hex')); };
  assert.equal(f.run().ok, false);
  assert.equal(fs.existsSync(f.file), false);
  f.acl.writePrivateFile = (target, key) => {
    fs.writeFileSync(target, 'another process');
    fs.writeFileSync(target, key, { flag: 'wx' });
  };
  assert.equal(f.run().ok, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'another process');
  const g = fixture(t);
  g.acl.isHardened = () => false;
  assert.equal(g.run().ok, false);
  assert.equal(g.run().ok, false);
  assert.deepEqual(g.calls, ['write']);
});
