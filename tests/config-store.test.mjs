#!/usr/bin/env node
/** 配置写入口：备份策略（每日一份 / 危险操作每次）+ 拒绝写坏 + 备份失败语义。 */
import { atomicWriteJson } from '../runtime/kernel/state-file.js';
import { CONFIG_VERSION, migrateConfigObject } from '../runtime/kernel/config-schema.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configBackupPath } from '../runtime/kernel/config-backup.js';
import { createConfigWriter } from '../runtime/kernel/config-store.js';

function sandbox(initial = { simulation: { enabled: true } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-store-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(initial));
  const writes = [];
  const writer = createConfigWriter({
    configFile: file,
    write: (target, obj) => { writes.push({ target, obj }); fs.writeFileSync(target, JSON.stringify(obj)); },
    now: () => new Date('2026-10-30T03:00:00Z')
  });
  return { dir, file, writer, writes };
}

function backups(dir, tag) {
  return fs.readdirSync(dir).filter((n) => n.startsWith(`config.json.bak-${tag}-`));
}

test('同一天多次普通写只备份一次', () => {
  const { dir, writer } = sandbox();
  writer.write({ a: 1 }, { tag: 'social' });
  writer.write({ a: 2 }, { tag: 'social' });
  writer.write({ a: 3 }, { tag: 'social' });
  assert.equal(backups(dir, 'social').length, 1);
});

test('危险写每次都备份（即使当天已备份过）', () => {
  const { dir, writer } = sandbox();
  writer.write({ a: 1 }, { tag: 'console' });
  writer.write({ allow: { groups: [] } }, { tag: 'console', danger: true });
  writer.write({ allow: { groups: [1] } }, { tag: 'console', danger: true });
  assert.equal(backups(dir, 'console').length, 3);
});

test('不同 tag 分桶，互不影响每日去重', () => {
  const { dir, writer } = sandbox();
  writer.write({ a: 1 }, { tag: 'social' });
  writer.write({ b: 1 }, { tag: 'share' });
  assert.equal(backups(dir, 'social').length, 1);
  assert.equal(backups(dir, 'share').length, 1);
});

test('写入内容落到磁盘且原文件被替换', () => {
  const { dir, file, writer } = sandbox();
  writer.write({ simulation: { enabled: false }, extra: 1 }, { tag: 'social' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { simulation: { enabled: false }, extra: 1 });
  assert.equal(backups(dir, 'social').length, 1);
  // 备份是写之前的内容
  const bak = path.join(dir, backups(dir, 'social')[0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(bak, 'utf8')), { simulation: { enabled: true } });
});

test('非对象目标一律拒绝，不落盘', () => {
  const { writer, writes } = sandbox();
  for (const bad of [null, [], 'x', 42]) {
    assert.throws(() => writer.write(bad, { tag: 'social' }), /目标不是普通对象/);
  }
  assert.equal(writes.length, 0);
});

test('危险写备份失败时拒绝写入（没有回滚点就不动手）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-store-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}');
  const writes = [];
  const writer = createConfigWriter({
    configFile: file,
    write: (target) => writes.push(target)
  });
  // 让备份目录不可读：把 config 换成一个不存在目录下的路径
  const broken = createConfigWriter({
    configFile: path.join(dir, 'no-such-dir', 'config.json'),
    write: (target) => writes.push(target)
  });
  assert.throws(() => broken.write({ a: 1 }, { tag: 'console', danger: true }), /备份失败/);
  assert.equal(writes.length, 0, '备份失败时不得写入');
  // An ordinary write to a valid existing source must retain a recovery point.
  assert.equal(writer.write({ a: 1 }, { tag: 'console' }).backedUp, true);
  assert.equal(backups(dir, 'console').length, 1);
  assert.equal(writes.length, 1);
});

test('an ordinary write cannot use a future same-day backup, or overwrite an invalid current file', t => {
  const { file, dir, writer, writes } = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const future = configBackupPath(file, 'console', new Date('2026-10-30T14:00:00Z'));
  fs.writeFileSync(future, '{"older":true}');
  assert.equal(writer.write({ a: 1 }).backedUp, true);
  assert.equal(backups(dir, 'console').length, 2);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => writer.write({ a: 2 }), /备份失败|配置文件/);
  assert.equal(writes.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('source change during rotation or permission failure must stop the config writer', t => {
  for (const change of ['replaced', 'unreadable', 'linked']) {
    const { file, dir, writer, writes } = sandbox();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const list = fs.readdirSync, stat = fs.lstatSync;
    let changed = false;
    try {
      fs.readdirSync = function(target, ...args) {
        const entries = list.call(this, target, ...args);
        if (target === dir && change === 'replaced' && !changed && entries.some(n => n.startsWith('config.json.bak-'))) {
          changed = true;
          fs.writeFileSync(file, '{"newer":true}');
        }
        return entries;
      };
      fs.lstatSync = function(target, ...args) {
        if (target === file && change === 'unreadable') throw Object.assign(new Error('fixture denial'), { code: 'EACCES' });
        if (target === file && change === 'linked') return { isFile: () => true, nlink: 2 };
        return stat.call(this, target, ...args);
      };
      assert.throws(() => writer.write({ overwrite: true }, { danger: change === 'replaced' }), /备份失败|配置文件/, change);
      assert.equal(writes.length, 0);
    } finally { fs.readdirSync = list; fs.lstatSync = stat; }
    if (change === 'replaced') assert.equal(fs.readFileSync(file, 'utf8'), '{"newer":true}');
  }
});

test('a verified missing source still supports the first ordinary write', t => {
  const { file, dir, writer } = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.unlinkSync(file);
  assert.equal(writer.write({ first: true }).backedUp, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { first: true });
});

test('a changed source or lost backup while preparing or retrying an atomic write stops publication', t => {
  for (const change of ['source', 'backup', 'retry', 'first']) {
    const { file, dir } = sandbox();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (change === 'first') fs.unlinkSync(file);
    const writer = createConfigWriter({ configFile: file, write: atomicWriteJson });
    const write = fs.writeFileSync, rename = fs.renameSync;
    let intervened = false;
    try {
      fs.writeFileSync = function(name, ...args) {
        const result = write.call(this, name, ...args);
        if (change !== 'retry' && !intervened && String(name).endsWith('.tmp') && fs.statSync(name).size > 0) {
          intervened = true;
          if (change === 'backup') fs.unlinkSync(path.join(dir, backups(dir, 'console')[0]));
          else write(file, '{"other":1}');
        }
        return result;
      };
      fs.renameSync = function(from, to) {
        if (change === 'retry' && to === file && !intervened) {
          intervened = true;
          write(file, '{"other":1}');
          throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
        }
        return rename.call(this, from, to);
      };
      assert.throws(() => writer.write({ accidental: true }), /备份|配置文件/, change);
    } finally { fs.writeFileSync = write; fs.renameSync = rename; }
    assert.equal(intervened, true);
    const expected = change === 'backup' ? { simulation: { enabled: true } } : { other: 1 };
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
    assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false);
  }
});

// Evaluate just the explicit repair branches, never the diagnostic's process,
// filesystem or network probes. Both entry points receive a synthetic port.
function repairBlock(source, marker) {
  const start = source.indexOf('  if (' + marker + ') {');
  const end = source.indexOf('\n  }', start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end + 4);
}

function repairFixture(t) {
  const cfg = { dsh: { baseUrl: 'http://127.0.0.1:18100' }, configVersion: 1 };
  const { file, dir } = sandbox(cfg);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const status = {};
  const globals = {
    cfg, CONFIG_VERSION, path, migrateConfigObject,
    configWriter: createConfigWriter({ configFile: file, write: atomicWriteJson }),
    FIX_DSH_PORT: true, FIX_CONFIG: true, FIX: true, discoveredDsh: [18101], target: 18101, configuredPort: 18100,
    add: (name, result) => { status[name] = result; },
  };
  const doctor = fs.readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8').replaceAll('\r','');
  const ensure = fs.readFileSync(new URL('../tools/dsh-ensure.mjs', import.meta.url), 'utf8').replaceAll('\r','');
  const execute = code => new Function(...Object.keys(globals), 'let fixed = false;\n' + code)(...Object.values(globals));
  return { file, dir, status, read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    port: () => execute(repairBlock(doctor, 'FIX_DSH_PORT')),
    migrate: () => execute(repairBlock(doctor, 'FIX_CONFIG')),
    ensure: () => execute(repairBlock(ensure, 'FIX && target && target !== configuredPort')) };
}

test('doctor combined repair preserves the fixed port and independent changes across config migration', t => {
  const f = repairFixture(t);
  f.port();
  assert.equal(f.status['dsh.fix'], 'ok');
  const interim = { ...f.read(), marker: 'keep' };
  fs.writeFileSync(f.file, JSON.stringify(interim));
  f.migrate();
  assert.equal(f.status['config.fix'], 'ok');
  assert.equal(f.read().dsh.baseUrl, 'http://127.0.0.1:18101');
  assert.equal(f.read().marker, 'keep');
  assert.equal(f.read().configVersion, CONFIG_VERSION);
  const copies = backups(f.dir, 'doctor');
  assert.equal(copies.length, 2);
  assert.ok(copies.some(name => JSON.parse(fs.readFileSync(path.join(f.dir, name))).marker === 'keep'));
});

test('both port repair entry points preserve unrelated edits and refuse a superseded target', t => {
  for (const method of ['port', 'ensure']) {
    const f = repairFixture(t);
    fs.writeFileSync(f.file, JSON.stringify({ ...f.read(), marker: 'keep' }));
    f[method]();
    assert.equal(f.read().marker, 'keep');
    assert.equal(f.read().dsh.baseUrl, 'http://127.0.0.1:18101');
    const newer = { dsh: { baseUrl: 'http://127.0.0.1:18102' } };
    fs.writeFileSync(f.file, JSON.stringify(newer));
    if (method === 'ensure') assert.throws(() => f.ensure(), /配置|地址/);
    else { f.port(); assert.equal(f.status['dsh.fix'], 'fail'); }
    assert.deepEqual(f.read(), newer);
  }
});

test('Windows 配置备份和暂存文件共同准备，保存前后分别核实权限和内容', { skip: process.platform !== 'win32' }, async t => {
  const { areFilesHardened } = await import('../runtime/kernel/state-acl.mjs');
  const { file, dir } = sandbox({ old: 1 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let prepared = false;
  const staged = () => fs.readdirSync(dir).filter(n => n.endsWith('.tmp'));
  const writer = createConfigWriter({ configFile: file, write(target, obj, options) {
    const tmp = staged();
    assert.equal(tmp.length, 1);
    assert.equal(backups(dir, 'workspace').length, 1);
    const [snap, candidate] = [backups(dir, 'workspace')[0], tmp[0]].map(n => path.join(dir, n));
    assert.equal(areFilesHardened([snap, candidate]), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(snap)), { old: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(candidate)), { old: 1, new: 2 });
    prepared = true;
    atomicWriteJson(target, obj, options);
  } });
  const result = writer.update(obj => ({ ...obj, new: 2 }), 'workspace');
  assert.equal(prepared, true);
  assert.equal(result.changed, true);
  assert.equal(areFilesHardened([file, result.backup]), true);
  assert.deepEqual(staged(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { old: 1, new: 2 });
});

test('Windows 暂存被调换、保存重试中被改动或失去授权时不能替换配置', { skip: process.platform !== 'win32' }, t => {
  for (const mode of ['staged','retry','denied']) {
    const { file, dir } = sandbox({ original: true });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const original = fs.renameSync;
    let intercepted = false, tmp;
    const writer = createConfigWriter({ configFile: file, write(target, obj, options) {
      const name = fs.readdirSync(dir).find(n => n.endsWith('.tmp'));
      assert.ok(name);
      tmp = path.join(dir, name);
      if (mode === 'denied') {
        intercepted = true;
        throw new Error('已撤权');
      }
      if (mode === 'staged') { intercepted = true; fs.writeFileSync(tmp, '{"changed":true}'); }
      if (mode === 'retry') fs.renameSync = (from, to) => {
        if (to === file && !intercepted) {
          intercepted = true;
          fs.writeFileSync(tmp, '{"changed":true}');
          throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
        }
        return original(from, to);
      };
      try { atomicWriteJson(target, obj, options); } finally { fs.renameSync = original; }
    } });
    assert.throws(() => writer.write({ unsafe: 2 }, { danger: true }), /暂存|已撤权/);
    assert.equal(intercepted, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { original: true });
    if (mode === 'denied') assert.equal(fs.existsSync(tmp), false);
    else assert.deepEqual(JSON.parse(fs.readFileSync(tmp)), { changed: true });
  }
});
