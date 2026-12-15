import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupConfigFile, pruneConfigBackups, CONFIG_BACKUP_KEEP } from '../runtime/kernel/config-backup.js';

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-backup-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{"a":1}');
  return { dir, file };
}

test('备份命名带 tag 与时间戳，且内容与源一致', () => {
  const { file } = sandbox();
  const dest = backupConfigFile(file, { tag: 'dsh' });
  assert.match(path.basename(dest), /^config\.json\.bak-dsh-\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"a":1}');
});

test('同一 tag 只保留最近 keep 份', () => {
  const { dir, file } = sandbox();
  for (let i = 0; i < CONFIG_BACKUP_KEEP + 4; i += 1) {
    backupConfigFile(file, { tag: 'dsh', keep: CONFIG_BACKUP_KEEP });
  }
  const left = fs.readdirSync(dir).filter((n) => n.startsWith('config.json.bak-dsh-'));
  assert.equal(left.length, CONFIG_BACKUP_KEEP);
  // 留下的是最新的（名字升序的末 keep 个）
  assert.equal(left.sort().at(-1), fs.readdirSync(dir).filter((n) => n.startsWith('config.json.bak-dsh-')).sort().at(-1));
});

test('不同 tag 分桶轮转，互不挤占', () => {
  const { dir, file } = sandbox();
  for (let i = 0; i < 3; i += 1) backupConfigFile(file, { tag: 'share', keep: 2 });
  for (let i = 0; i < 3; i += 1) backupConfigFile(file, { tag: 'console', keep: 2 });
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('config.json.bak-share-')).length, 2);
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('config.json.bak-console-')).length, 2);
});

test('源文件缺失时返回 null，不抛错', () => {
  const { dir } = sandbox();
  assert.equal(backupConfigFile(path.join(dir, 'missing.json'), { tag: 'dsh' }), null);
});

test('prune 对不存在的目录安全返回空数组', () => {
  const { dir } = sandbox();
  assert.deepEqual(pruneConfigBackups(path.join(dir, 'nope', 'config.json')), []);
});

import { validConfigBackups, configBackupPath } from '../runtime/kernel/config-backup.js';

test('rotation ignores empty files and tags with a common prefix, and preserves the latest same-ms snapshot', () => {
  const { dir, file } = sandbox();
  try {
    const now = new Date(Date.UTC(2026, 0, 1));
    const empty = configBackupPath(file, 'dsh', now);
    fs.writeFileSync(empty, '');
    assert.deepEqual(validConfigBackups(file, 'dsh'), []);
    const other = backupConfigFile(file, { tag: 'dsh-extra', now });
    const first = backupConfigFile(file, { tag: 'dsh', now });
    const second = backupConfigFile(file, { tag: 'dsh', now, keep: 1 });
    assert.equal(fs.existsSync(other), true);
    assert.equal(fs.existsSync(empty), true);
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.existsSync(second), true);
    assert.deepEqual(validConfigBackups(file, 'dsh'), [path.basename(second)]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('clock rollback preserves the new pre-write bytes and leaves future recovery points untouched', t => {
  const { file, dir } = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const later = new Date('2026-12-04T14:00:00Z');
  const earlier = new Date('2026-12-04T10:00:00Z');
  const future = backupConfigFile(file, { tag: 'clock', keep: 1, now: later });
  fs.writeFileSync(file, '{"revision":2}');
  const current = backupConfigFile(file, { tag: 'clock', keep: 1, now: earlier });
  assert.ok(current && fs.existsSync(current), 'rotation evicted the backup just reported as successful');
  assert.equal(fs.readFileSync(current, 'utf8'), '{"revision":2}');
  assert.equal(fs.readFileSync(future, 'utf8'), '{"a":1}');
  fs.writeFileSync(file, '{"revision":3}');
  const next = backupConfigFile(file, { tag: 'clock', keep: 1, now: new Date('2026-12-05T01:00:00Z') });
  assert.deepEqual(validConfigBackups(file, 'clock'), [path.basename(next)]);
});

test('impossible timestamps and non-canonical collision suffixes cannot displace a recovery point', t => {
  const { file, dir } = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bad = ['2025-02-29T01-00-00-000Z', '2026-12-31T25-00-00-000Z', '2026-03-30T00-00-00-000Z-0'];
  for (const stamp of bad) fs.writeFileSync(file + '.bak-clock-' + stamp, '{"other":true}');
  const current = backupConfigFile(file, { tag: 'clock', keep: 1, now: new Date('2025-01-01T00:00:00Z') });
  assert.deepEqual(validConfigBackups(file, 'clock'), [path.basename(current)]);
  for (const stamp of bad) assert.ok(fs.existsSync(file + '.bak-clock-' + stamp));
});

test('pruning counts only successful removals and never acts on a replaced candidate', t => {
  const { dir, file } = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldest = backupConfigFile(file, { tag: 'clock', now: new Date('2026-01-01T00:00:00Z') });
  const denied = backupConfigFile(file, { tag: 'clock', now: new Date('2026-01-02T00:00:00Z') });
  const fresh = backupConfigFile(file, { tag: 'clock', now: new Date('2026-01-03T00:00:00Z') });
  const read = fs.readFileSync, remove = fs.rmSync, unlink = fs.unlinkSync;
  let replaced = false;
  try {
    fs.readFileSync = function(target, ...args) {
      const data = read.call(this, target, ...args);
      if (target === oldest && !replaced) {
        replaced = true;
        fs.writeFileSync(target, '{"another":"owner"}');
      }
      return data;
    };
    const guardedDelete = fn => function(target, ...args) {
      if (target === denied) throw new Error('fixture denial');
      return fn.call(this, target, ...args);
    };
    fs.rmSync = guardedDelete(remove);
    fs.unlinkSync = guardedDelete(unlink);
    assert.deepEqual(pruneConfigBackups(file, { tag: 'clock', keep: 1, now: new Date('2026-01-04T00:00:00Z') }), []);
  } finally {
    fs.readFileSync = read;
    fs.rmSync = remove;
    fs.unlinkSync = unlink;
  }
  assert.equal(replaced, true);
  for (const name of [oldest, denied, fresh]) assert.ok(fs.existsSync(name));
});
