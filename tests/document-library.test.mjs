import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { windowsDocumentCheck } from '../runtime/kernel/state-acl.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { createDocumentLibrary } from '../runtime/kernel/document-library.js';
import { documentCommand } from '../tools/whale-files.mjs';

const owner = 'owner:7';
function fixture(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const base = fs.mkdtempSync(path.join(tmp, 'whale-docs-'));
  t.after(() => {
    assert.equal(path.dirname(base), tmp);
    assert.match(path.basename(base), /^whale-docs-[a-z0-9]+$/i);
    fs.rmSync(base, { recursive: true });
  });
  const root = path.join(base, 'bridge'), stateDir = path.join(root, 'state');
  const manifest = path.join(base, 'grants.json');
  const file = path.join(base, '计划.md');
  const config = path.join(root, 'config.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ ownerQQ: '7' }));
  fs.writeFileSync(file, 'must never be read');
  let now = Date.now();
  const opts = { root, stateDir, manifest, now: () => now,
    verifyPrivate: () => true,
    reservePrivate: (target, bytes) => fs.writeFileSync(target, bytes, { flag: 'wx' }),
    local: paths => paths.map(() => true) };
  const library = createDocumentLibrary(opts);
  const run = (...args) => documentCommand(args, opts);
  const grant = (target = file) => run('grant', target).match(/f_[a-f0-9]{12}/)[0];
  const snapshot = () => library.snapshot(owner).items;
  return { base, root, stateDir, config, file, manifest, opts, run, grant, library, snapshot, advance(ms) { now += ms; } };
}

test('lazy construction, explicit grants, owner scope and metadata only', t => {
  const disabled = createDocumentLibrary({ manifest: 'invalid' });
  assert.throws(() => disabled.snapshot(owner), /文档授权不可用/);
  const f = fixture(t);
  const open = fs.openSync;
  const opened = [];
  t.mock.method(fs, 'openSync', (file, ...args) => { opened.push(file); return open(file, ...args); });
  const id = f.grant();
  const [item] = f.snapshot();
  assert.deepEqual(Object.keys(item).sort(), ['id', 'mtimeMs', 'name', 'revision', 'size', 'until']);
  assert.equal(item.name, '计划.md');
  assert.equal(item.id, id);
  assert.equal(item.until, f.opts.now() + 86400000);
  assert.match(item.revision, /^[a-f0-9]{64}$/);
  assert.equal(item.size, Buffer.byteLength('must never be read'));
  assert.equal(item.mtimeMs, Number(fs.statSync(f.file, { bigint: true }).mtimeMs));
  assert.deepEqual(createDocumentLibrary(f.opts).snapshot(owner).items, [item]);
  assert.throws(() => f.library.snapshot('owner:8'), /文档授权不可用/);
  assert.match(f.run('list'), /计划\.md/);
  assert.ok(!opened.includes(f.file));
  assert.ok(!JSON.stringify(item).includes(f.base));
  assert.ok(!f.run('list').includes(f.base));
  assert.throws(() => f.run('list', '7'));
});

test('edits invalidate versions, replacements cannot inherit a grant, revocation and expiry', t => {
  const f = fixture(t);
  const first = f.grant();
  const [before] = f.snapshot();
  fs.appendFileSync(f.file, 'changed');
  const [updated] = f.snapshot();
  assert.equal(updated.id, first);
  assert.notEqual(updated.revision, before.revision);
  const second = f.grant();
  assert.notEqual(second, first);
  assert.equal(f.snapshot().length, 1);
  assert.notEqual(f.snapshot()[0].revision, updated.revision);
  fs.renameSync(f.file, path.join(f.base, 'old.md'));
  fs.writeFileSync(f.file, 'same name');
  assert.deepEqual(f.snapshot(), []);
  f.run('revoke', second);
  const third = f.grant();
  f.run('revoke', third);
  assert.deepEqual(f.snapshot(), []);
  f.grant();
  f.advance(86400000);
  assert.deepEqual(f.snapshot(), []);
  f.grant();
  f.run('revoke-all');
  assert.deepEqual(f.snapshot(), []);
});

test('no relative paths, directories, sensitive names, links, network or project files', t => {
  const f = fixture(t);
  for (const name of ['.hidden.txt', 'password.md', 'config.pdf', 'secret.txt', 'unsafe\u202e.txt', 'code.js',
    'ＴＯＫＥＮ.txt', '［CQ：提示］.md', 'access_key.md']) {
    const file = path.join(f.base, name);
    fs.writeFileSync(file, '');
    assert.throws(() => f.grant(file));
  }
  const other = path.join(f.base, 'alias.md');
  fs.linkSync(f.file, other);
  assert.throws(() => f.grant(other));
  fs.unlinkSync(other);
  for (const dir of [f.root, f.stateDir]) {
    const file = path.join(dir, 'blocked.txt');
    fs.writeFileSync(file, '');
    assert.throws(() => f.grant(file));
  }
  const alias = path.join(f.base, 'redirect');
  fs.symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.grant(path.join(alias, 'blocked.txt')));
  fs.unlinkSync(alias);
  const folder = path.join(f.base, 'not-a-file.md');
  fs.mkdirSync(folder);
  const seen = [];
  f.opts.local = files => { seen.push(...files); return files.map(() => true); };
  for (const candidate of ['relative.md', '//invalid.invalid/share/file.pdf', '\\\\invalid.invalid\\share\\file.md',
    f.file + ':stream.txt', f.base + path.sep + '..' + path.sep + 'other.md']) {
    assert.throws(() => f.grant(candidate));
    assert.ok(!seen.includes(candidate));
  }
  assert.throws(() => f.grant(folder));
  f.opts.manifest = path.join(f.stateDir, 'private.json');
  assert.throws(() => f.grant());
});

test('fail closed on manifest ACL, links, byte changes, replacement and changed owner', t => {
  const f = fixture(t);
  f.grant();
  const bytes = fs.readFileSync(f.manifest);
  f.opts.verifyPrivate = target => target !== f.manifest;
  assert.throws(f.snapshot, /文档授权不可用/);
  f.opts.verifyPrivate = () => true;
  const copy = path.join(f.base, 'copy.json');
  fs.linkSync(f.manifest, copy);
  assert.throws(f.snapshot);
  fs.unlinkSync(copy);
  fs.writeFileSync(f.manifest, bytes.toString().replace('计划.md', '替换.md'));
  assert.throws(f.snapshot);
  fs.renameSync(f.manifest, copy);
  fs.writeFileSync(f.manifest, bytes);
  assert.throws(f.snapshot);
  fs.unlinkSync(f.manifest);
  fs.renameSync(copy, f.manifest);
  fs.writeFileSync(f.manifest, bytes);
  fs.writeFileSync(f.config, JSON.stringify({ ownerQQ: '8' }));
  assert.throws(() => f.run('list'));
  assert.throws(() => f.run('revoke-all'));
});

test('one batch for document checks, expiry during verification and bounded output', t => {
  const f = fixture(t);
  for (let i = 0; i < 32; i++) {
    const file = path.join(f.base, i + '.' + ['txt', 'md', 'PDF', 'docx', 'xlsx', 'pptx'][i % 6]);
    fs.writeFileSync(file, '');
    f.grant(file);
  }
  assert.throws(() => f.grant());
  const groups = [];
  f.opts.local = files => { groups.push(files.length); return files.map(file => path.basename(file) !== '1.md'); };
  assert.equal(f.snapshot().length, 31);
  assert.deepEqual(groups, [1, 32]);
  f.opts.local = files => {
    if (files.length === 32) f.advance(86400000);
    return files.map(() => true);
  };
  assert.deepEqual(f.snapshot(), []);
});

test('late configuration or manifest races cannot publish a replacement', t => {
  const f = fixture(t);
  const id = f.grant();
  const original = fs.readFileSync(f.manifest);
  const reserve = f.opts.reservePrivate;
  f.opts.reservePrivate = (...args) => {
    reserve(...args);
    fs.writeFileSync(f.config, JSON.stringify({ ownerQQ: '8' }));
  };
  assert.throws(() => f.run('revoke', id));
  assert.deepEqual(fs.readFileSync(f.manifest), original);
  fs.writeFileSync(f.config, JSON.stringify({ ownerQQ: '7' }));
  f.opts.reservePrivate = (...args) => {
    reserve(...args);
    fs.writeFileSync(f.manifest, 'intervening edit');
  };
  assert.throws(() => f.run('revoke-all'));
  assert.equal(fs.readFileSync(f.manifest, 'utf8'), 'intervening edit');
});

test('one bounded Windows read per snapshot, digest and checked flags bind the exact grant list', t => {
  const f = fixture(t);
  f.grant();
  const second = path.join(f.base, 'later.txt');
  fs.writeFileSync(second, '');
  f.grant(second);
  const expected = createHash('sha256').update(fs.readFileSync(f.manifest)).digest('hex');
  f.opts.local = f.opts.verifyPrivate = () => assert.fail('unexpected additional ACL probe');
  let count = 0;
  f.opts.batch = query => windowsDocumentCheck(query, (cmd, args, options) => {
    count++;
    assert.equal(query.manifest, f.manifest);
    assert.equal(query.owner, owner);
    assert.deepEqual(JSON.parse(options.input), query);
    assert.equal(options.windowsHide, true);
    assert.ok(options.timeout > 0 && options.timeout < 8000);
    assert.ok(!args.join('').includes(f.manifest));
    assert.match(args.at(-1), /AreAccessRulesProtected/);
    assert.doesNotMatch(args.at(-1), /SetAccessControl|CreateNew/);
    return { status: 0, stdout: expected + '\r\n0\r\n1\r\n' };
  });
  assert.deepEqual(f.snapshot().map(i => i.name), ['later.txt']);
  assert.equal(count, 1);
  f.opts.batch = () => ({ hash: expected, allowed: [true] });
  assert.throws(f.snapshot);
  f.opts.batch = () => ({ hash: 'a'.repeat(64), allowed: [true, true] });
  assert.throws(f.snapshot);
  for (const result of [{ status: 1 }, { status: 0, stdout: expected + '\n2' },
    { status: null, error: new Error('timeout') }]) {
    f.opts.batch = query => windowsDocumentCheck(query, () => result);
    assert.throws(f.snapshot, /文档授权不可用/);
  }
});
