// Stage 1 可靠性底座回归：SQLite 适配层 / outbox / jobs / inbox / 配置 schema / 结构化日志。
// 全部离线，不碰生产 state、不发 QQ、不需要 DSH。
import test from 'node:test';
import { BudgetStore } from '../runtime/kernel/budget.js';
import { createTokenLedger } from '../services/social/token-ledger.js';
import { inspectBackup, runBackupCheck } from '../tools/backup-review.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson } from '../runtime/kernel/state-file.js';
import { SessionMapStore, SessionResetJournal, capturePrivateTurns } from '../runtime/kernel/session-map.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, pruneDatabase, SCHEMA_VERSION, dailyBackup, verifySnapshot, inspectDailySnapshot, pruneBackups, legacyRollbackRisks } from '../runtime/kernel/db.js';
import { Outbox, DirectReplyLog } from '../runtime/kernel/outbox.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Inbox, inboundDedupeKey } from '../runtime/kernel/inbox.js';
import {
  CONFIG_VERSION, buildConfigSchema, validateConfigPatch, validateConfigObject,
  migrateConfigObject, applyConfigPatch, validateField
} from '../runtime/kernel/config-schema.js';
import { createJsonlLogger, readRecentLogs, redactLogText } from '../runtime/kernel/logger.js';

// The test owns an isolated temp directory and must never touch OS ACLs.
const reserve = file => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `qqb-${label}-`));
}

test('db: legacy rollback risk counts use one read, include history and reveal no payloads', t => {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  assert.deepEqual(legacyRollbackRisks(db), { commitments: 0, deliveries: 0, protectedEvents: 0, privateRecords: 0 });
  for (const [type, state] of [['commitment.check', 'pending'], ['commitment.check', 'done'], ['other', 'done']]) {
    db.run('INSERT INTO jobs(type,state,run_after,created_at,updated_at) VALUES(?,?,1,1,1)', type, state);
  }
  for (const [kind, state] of [['commitment', 'sent'], ['commitment-reply', 'pending'],
    ['commitment-reply', 'dead'], ['commitment-extra', 'sent']]) {
    db.run("INSERT INTO outbox(key,kind,payload_json,state,created_at,updated_at) VALUES('test',?,'{}',?,1,1)", kind, state);
  }
  for (const payload of ['{"pairedInbox":"sealed"}', '{"pairedInbox":null}', '{"pairedInbox":false}',
    '{"broken":', '', 'null', '{"text":"pairedInbox"}', '{"nested":{"pairedInbox":1}}']) {
    db.run("INSERT INTO events(direction,key,payload_json,created_at,processed_at) VALUES('in','test',?,1,1)", payload);
  }
  for (const key of ['whale-approval:x', 'whale-mail:y', 'whale-x', 'memory-question:a', 'memory-seq:b',
    'memory-sequence:b', 'other-whale-x', 'Whale-x']) {
    db.run("INSERT INTO meta(key,value) VALUES(?,'1')", key);
  }
  db.exec('PRAGMA query_only=ON');
  let reads = 0;
  const counts = legacyRollbackRisks({ get(sql) {
    reads++;
    assert.match(sql, /^\s*SELECT\b/i);
    return db.get(sql);
  } });
  assert.equal(reads, 1);
  assert.deepEqual(counts, { commitments: 2, deliveries: 3, protectedEvents: 4, privateRecords: 5 });
});

test('db: legacy rollback risk checks fail closed on missing tables or unavailable counts', t => {
  const db = openDatabase({ file: ':memory:', migrate: false });
  t.after(() => db.close());
  assert.throws(() => legacyRollbackRisks(db), /no such table/);
  assert.throws(() => legacyRollbackRisks({ get: () => ({}) }));
});

test('db: 迁移建表、幂等、WAL、事务回滚', () => {
  const dir = tmpDir('db');
  const file = path.join(dir, 'bridge.db');
  const db = openDatabase({ file, logger: () => {} });
  const tables = db.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  for (const name of ['events', 'outbox', 'jobs', 'memory_facts', 'member_relationships', 'usage_ledger', 'schema_migrations']) {
    assert.ok(tables.includes(name), `缺少表 ${name}`);
  }
  assert.equal(db.get('PRAGMA journal_mode').journal_mode, 'wal');
  const version = db.get('SELECT MAX(version) AS v FROM schema_migrations').v;
  assert.equal(version, SCHEMA_VERSION);

  // 重开：不应重复应用迁移
  db.close();
  const db2 = openDatabase({ file, logger: () => {} });
  assert.equal(db2.all('SELECT * FROM schema_migrations').length, SCHEMA_VERSION);
  // 事务回滚
  assert.throws(() => db2.transaction(() => {
    db2.run('INSERT INTO meta(key, value) VALUES (?, ?)', 'a', '1');
    throw new Error('boom');
  }));
  assert.equal(db2.get('SELECT COUNT(*) AS n FROM meta').n, 0);
  db2.run('INSERT INTO meta(key, value) VALUES (?, ?)', 'a', '1');
  assert.equal(db2.get('SELECT value FROM meta WHERE key = ?', 'a').value, '1');
  const stat = db2.stats();
  assert.ok(stat.bytes > 0);
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('db: 迁移前自动备份并清理旧备份', () => {
  const dir = tmpDir('dbbackup');
  const file = path.join(dir, 'bridge.db');
  const backupDir = path.join(dir, 'backups');
  const db = openDatabase({ file, logger: () => {} });
  // 模拟已有旧库 + 旧备份
  fs.mkdirSync(backupDir, { recursive: true });
  const old = path.join(backupDir, 'bridge-old.db');
  fs.writeFileSync(old, 'x');
  const oldTime = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, oldTime, oldTime);
  // 删掉迁移记录，模拟升级（保留一条 v0，触发「库已存在」的备份分支）
  db.run('DELETE FROM schema_migrations');
  db.run('INSERT INTO schema_migrations(version, applied_at, note) VALUES (0, ?, ?)', Date.now(), 'legacy');
  db.close();
  const db2 = openDatabase({ file, backupDir, reserve, backupKeepDays: 7, logger: () => {} });
  assert.ok(db2.get('SELECT COUNT(*) AS n FROM schema_migrations').n >= 1);
  assert.equal(fs.existsSync(old), true, '无关文件不得删除');
  assert.ok(fs.readdirSync(backupDir).some(name => name.startsWith('bridge-migration-')));
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('db: snapshots restore WAL rows, tolerate corruption, prune only owned files and stop unsafe upgrades', () => {
  const dir = tmpDir('verify');
  const file = path.join(dir, 'bridge.db');
  const backupDir = path.join(dir, 'backups');
  const db = openDatabase({ file });
  try {
    db.run("INSERT INTO meta(key, value) VALUES ('proof', 'committed')");
    const now = Date.now();
    const old = dailyBackup(db, backupDir, { reserve, now: now - 32 * 86400000 });
    assert.equal(pruneBackups(backupDir, 7, now, db), 0);
    const snap = dailyBackup(db, backupDir, { reserve, now });
    assert.equal(fs.existsSync(old), false);
    assert.equal(dailyBackup(db, backupDir, { reserve, now }), snap);
    const copy = openDatabase({ file: snap, readonly: true });
    try { assert.equal(copy.get("SELECT value FROM meta WHERE key='proof'").value, 'committed'); }
    finally { copy.close(); }
    fs.writeFileSync(snap, 'corrupt');
    assert.throws(() => verifySnapshot(snap));
    assert.notEqual(dailyBackup(db, backupDir, { reserve, now }), snap);
    db.run('DELETE FROM schema_migrations WHERE version = ?', SCHEMA_VERSION);
    assert.throws(() => openDatabase({ file, backupDir, reserve: () => { throw new Error('denied'); } }), /备份失败/);
    assert.equal(db.get('SELECT MAX(version) v FROM schema_migrations').v, SCHEMA_VERSION - 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox: 落盘、去重、成功后不再重发', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const sent = [];
  const box = new Outbox({ db, deliver: async (payload) => { sent.push(payload.text); return { message_id: 'm1' }; }, logger: () => {} });
  const first = await box.sendNow({ key: 'group:1', payload: { text: '你好' }, dedupeKey: 'k1' });
  assert.equal(first.ok, true);
  assert.equal(first.state, 'sent');
  assert.deepEqual(sent, ['你好']);
  const second = await box.sendNow({ key: 'group:1', payload: { text: '你好' }, dedupeKey: 'k1' });
  assert.equal(second.duplicate, true);
  assert.equal(second.ok, true);
  assert.deepEqual(sent, ['你好'], '同一 dedupeKey 不得重复投递');
  assert.equal(box.stats().byState.sent, 1);
  db.close();
});

test('outbox: 失败留 pending 并退避重试，最终 dead', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  let attempts = 0;
  const box = new Outbox({
    db,
    maxAttempts: 3,
    retryBaseMs: 1000,
    deliver: async () => { attempts += 1; throw new Error('network down'); },
    logger: () => {}
  });
  const result = await box.sendNow({ key: 'group:1', payload: { text: 'x' }, dedupeKey: 'k2' });
  assert.equal(result.ok, false);
  assert.equal(result.queued, true);
  assert.equal(result.state, 'pending');
  assert.equal(attempts, 1);
  const row = box.list({ state: 'pending' })[0];
  assert.match(row.lastError, /network down/);
  assert.ok(row.nextAttemptAt > Date.now());
  db.close();
});

test('outbox: sending 崩溃恢复为 uncertain，且不自动重发', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  let sent = 0;
  const box = new Outbox({ db, deliver: async () => { sent += 1; }, logger: () => {} });
  box.enqueue({ key: 'group:1', payload: { text: 'mid-flight' }, dedupeKey: 'k3' });
  db.run('UPDATE outbox SET state = \'sending\', locked_until = ? WHERE dedupe_key = ?', Date.now() - 1, 'k3');
  const rec = box.recover();
  assert.equal(rec.uncertain, 1);
  assert.equal(box.list({ state: 'uncertain' }).length, 1);
  await box.drain();
  assert.equal(sent, 0, 'uncertain 行不得自动重发');
  assert.equal(box.retry(box.list({ state: 'uncertain' })[0].id), true);
  await box.drain();
  assert.equal(sent, 1, '人工 retry 后才发送');
  db.close();
});

test('outbox: pending 启动重放', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const sent = [];
  const box = new Outbox({ db, deliver: async (p) => sent.push(p.text), logger: () => {} });
  box.enqueue({ key: 'private:1', payload: { text: 'replay-me' }, dedupeKey: 'k4' });
  const rec = box.recover();
  assert.equal(rec.pending, 1);
  await box.drain();
  assert.deepEqual(sent, ['replay-me']);
  db.close();
});

test('outbox: 永久错误一次即 dead；holdMs 不消耗重试次数', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  let attempts = 0;
  const box = new Outbox({
    db,
    maxAttempts: 5,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) { const e = new Error('静默模式'); e.holdMs = 60000; throw e; }
      const e = new Error('目标不在白名单'); e.permanent = true; throw e;
    },
    logger: () => {}
  });
  const first = await box.sendNow({ key: 'group:1', payload: { text: 'hold' }, dedupeKey: 'hold-1' });
  assert.equal(first.state, 'pending');
  const row = box.list({ state: 'pending' })[0];
  assert.equal(row.attempts, 0, 'holdMs 不消耗 attempts');
  assert.match(row.lastError, /静默模式/);

  // 让挂起到期后再次尝试 → 永久错误直接 dead
  db.run('UPDATE outbox SET next_attempt_at = ? WHERE id = ?', Date.now() - 1, row.id);
  const outcome = await box.drainOnce();
  assert.equal(outcome, 'dead');
  assert.equal(box.list({ state: 'dead' }).length, 1);
  db.close();
});

test('jobs: 去重、成功、失败重试与 dead', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  let runs = 0;
  const q = new JobQueue({ db, tickMs: 60000, retryBaseMs: 1000, logger: () => {} });
  q.register('demo', async () => { runs += 1; return { ok: true }; });
  const a = q.enqueue({ type: 'demo', dedupeKey: 'demo:1', runAfter: 0 });
  const b = q.enqueue({ type: 'demo', dedupeKey: 'demo:1', runAfter: 0 });
  assert.equal(a.id, b.id);
  assert.equal(await q.runDueOnce(), 'done');
  assert.equal(runs, 1);
  assert.equal(q.stats().byState.done, 1);

  q.register('boom', async () => { throw new Error('bad'); });
  q.enqueue({ type: 'boom', dedupeKey: 'boom:1', runAfter: 0, maxAttempts: 1 });
  assert.equal(await q.runDueOnce(), 'dead');
  assert.equal(q.stats().dead, 1);
  assert.ok(q.list({ state: 'dead' })[0].lastError.includes('bad'));
  assert.equal(q.retry(q.list({ state: 'dead' })[0].id), true);
  db.close();
});

test('jobs: 执行中崩溃 → 启动后重新排队', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const q = new JobQueue({ db, logger: () => {} });
  q.enqueue({ type: 'x', dedupeKey: 'x:1', runAfter: 0 });
  db.run('UPDATE jobs SET state = \'running\', locked_until = ? WHERE dedupe_key = ?', Date.now() - 1, 'x:1');
  const rec = q.recover();
  assert.equal(rec.stale, 1);
  assert.equal(q.list({ state: 'pending' }).length, 1);
  db.close();
});

test('jobs: clearPending / cancel 记为 cancelled，不污染 dead', () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const q = new JobQueue({ db, logger: () => {} });
  q.enqueue({ type: 'tick', runAfter: 0 });
  assert.equal(q.clearPending('tick'), 1);
  assert.equal(q.list({ state: 'cancelled' }).length, 1);
  assert.equal(q.stats().dead ?? 0, 0);
  q.enqueue({ type: 'reminder.due', dedupeKey: 'r:1', runAfter: 0 });
  assert.equal(q.cancel('r:1'), 1);
  assert.equal(q.list({ state: 'cancelled' }).length, 2);
  db.close();
});

test('inbox: 去重、未处理统计、标记 processed', () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const inbox = new Inbox({ db, logger: () => {} });
  const key = inboundDedupeKey('group', 1, { message_id: 42 });
  assert.equal(key, 'group:1:msg:42');
  const a = inbox.record({ key: 'group:1', kind: 'group', messageId: '42', payload: { message_id: 42 }, dedupeKey: key });
  const b = inbox.record({ key: 'group:1', kind: 'group', messageId: '42', payload: { message_id: 42 }, dedupeKey: key });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(inbox.stats().unprocessed, 1);
  const pending = inbox.pending({ maxAgeMs: 60000 });
  assert.equal(pending.length, 1);
  inbox.markProcessed(pending[0].id);
  assert.equal(inbox.stats().unprocessed, 0);
  db.close();
});

test('inbox: 过旧未处理消息不进入重放', () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const inbox = new Inbox({ db, logger: () => {} });
  inbox.record({ key: 'group:1', messageId: '1', payload: {}, dedupeKey: 'a', createdAt: Date.now() - 3600_000 });
  const pending = inbox.pending({ maxAgeMs: 60000 });
  assert.equal(pending.length, 0);
  db.close();
});

test('config-schema: 覆盖现有开关、密钥脱敏、非法值拒绝', () => {
  const sample = {
    dsh: { baseUrl: 'http://127.0.0.1:1', authToken: 'secret-token-value', reasoningEffort: 'max' },
    snowluma: { wsUrl: 'ws://127.0.0.1:2', accessToken: 'abc' },
    role: { maxInjectChars: 6000 },
    consoleToken: 'console-secret',
    allow: { private: [], groups: [] },
    simulation: {
      enabled: true,
      tools: { sendGroup: true, sendVoice: false },
      voice: { enabled: true, maxPerMinute: 2 },
      send: { maxMessageChars: 500 },
      innerLife: { enabled: true }
    },
    webSearch: { provider: 'auto', apiKey: 'k' },
    tts: { enabled: true }
  };
  const schema = buildConfigSchema(sample);
  const keys = new Set(schema.fields.map((f) => f.key));
  for (const key of ['dsh.authToken', 'simulation.tools.sendVoice', 'simulation.voice.enabled', 'tts.enabled', 'webSearch.apiKey', 'role.maxInjectChars', 'consoleToken']) {
    assert.ok(keys.has(key), `schema 缺少 ${key}`);
  }
  const tokenField = schema.fields.find((f) => f.key === 'dsh.authToken');
  assert.equal(tokenField.secret, true);
  assert.equal(tokenField.value, '已配置');

  const ok = validateConfigPatch(sample, { 'simulation.voice.maxPerMinute': 3, 'simulation.enabled': false });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.values, { 'simulation.voice.maxPerMinute': 3, 'simulation.enabled': false });

  const badType = validateConfigPatch(sample, { 'simulation.enabled': 'yes' });
  assert.equal(badType.ok, false);
  assert.match(badType.errors[0], /布尔/);

  const badRange = validateConfigPatch(sample, { 'role.maxInjectChars': 999999 });
  assert.equal(badRange.ok, false);
  assert.match(badRange.errors[0], /不能大于/);

  const unknown = validateConfigPatch(sample, { 'simulation.voice.enabld': true });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors[0], /未知配置项/);

  const fileCheck = validateConfigObject(sample, { ...sample, role: { maxInjectChars: 'big' } });
  assert.equal(fileCheck.ok, false);
  assert.match(fileCheck.errors[0], /必须是数字/);
});

test('config-schema: v1 → v2 迁移与补丁应用', () => {
  const migrated = migrateConfigObject({ allow: { privates: [1] }, social: { enabled: true } });
  assert.equal(migrated.to, CONFIG_VERSION);
  assert.equal(migrated.config.configVersion, 2);
  assert.deepEqual(migrated.config.allow.private, [1]);
  assert.equal(migrated.config.allow.privates, undefined);
  assert.equal(migrated.config.storage.enabled, true);

  const next = applyConfigPatch({ simulation: { send: { maxMessageChars: 500 } } }, { 'simulation.send.maxMessageChars': 300 });
  assert.equal(next.simulation.send.maxMessageChars, 300);

  const field = { key: 'x', type: 'number', min: 1, max: 2 };
  assert.equal(validateField(field, 3).ok, false);
  assert.equal(validateField(field, 2).ok, true);
});

test('logger: JSONL 写入、脱敏、读取', () => {
  const dir = tmpDir('logs');
  const logger = createJsonlLogger({ dir, extraSecrets: ['my-secret-token'] });
  logger.info('hello', { token: 'abc', note: 'Bearer abcdefghijklmnop' });
  logger.warn('使用 my-secret-token 调用');
  const rows = readRecentLogs(dir, { limit: 10 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].level, 'info');
  assert.equal(rows[0].token, '***');
  assert.equal(rows[1].msg.includes('my-secret-token'), false);
  assert.match(redactLogText('https://x?a=1&token=abcdef'), /token=\*\*\*/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('db: 保留期清理只删已结束记录', () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  const old = Date.now() - 90 * 24 * 3600 * 1000;
  db.run('INSERT INTO outbox(key, kind, payload_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', 'group:1', 'text', '{}', 'sent', old, old);
  db.run('INSERT INTO outbox(key, kind, payload_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', 'group:1', 'text', '{}', 'pending', old, old);
  const removed = pruneDatabase(db, { retentionDays: 30 });
  assert.equal(removed.outbox, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM outbox').n, 1);
  db.close();
});

import { claimInstance, createSupervisorPoll, supervisorView, requestRestart, runtimeBuild, ownsConsole, checkConsoleReply, receiveStatus } from '../runtime/kernel/supervisor.js';

test('instance ownership remains exclusive during boot, port binding and stale-lock takeover', () => {
  const dir = tmpDir('lock');
  const lock = path.join(dir, 'bridge.lock');
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
  try {
    assert.ok(claimInstance(lock, 1, assert.fail));
    assert.equal(claimInstance(lock, 2, () => {}), false);
    assert.equal(claimInstance(lock, 2, () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); }), false);
    assert.equal(fs.readFileSync(lock, 'utf8'), '1');
    assert.equal(claimInstance(lock, 2, () => {
      assert.equal(claimInstance(lock, 3, gone), false);
      gone();
    }), true);
    assert.equal(fs.readFileSync(lock, 'utf8'), '2');
    fs.writeFileSync(lock, '');
    assert.equal(claimInstance(lock, 3, gone), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('claimInstance: 跨重启、PID 复用、owner sidecar 与 EPERM 身份核验接管', () => {
  const dir = tmpDir('lock-reuse');
  const lock = path.join(dir, 'bridge.lock');
  const ownerFile = lock + '.owner';
  const bootAt = Date.now() - 3_600_000;
  const now = bootAt + 1_800_000;
  try {
    // 1. 跨重启陈旧锁：mtime 早于 bootAt，即便 probe 报告存活（重启后 PID 复用）也直接接管并备份旧锁。
    fs.writeFileSync(lock, '37460');
    fs.utimesSync(lock, new Date(bootAt - 60_000), new Date(bootAt - 60_000));
    const crossBootBackups = [];
    assert.equal(claimInstance(lock, 5001, () => {}, {
      verifyProcess: true, now: () => now, bootAt,
      inspectProcess: () => ({ startedAt: now - 10_000, commandLine: 'C:\\node.exe src\\bridge.js', exe: 'C:\\node.exe' }),
      onReject: info => crossBootBackups.push(info),
    }), true);
    assert.equal(fs.readFileSync(lock, 'utf8'), '5001', '主锁仍是裸十进制 PID 字符串');
    assert.deepEqual(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pid, 5001);
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith('bridge.lock.stale-')), '跨重启接管前备份旧锁');
    assert.deepEqual(crossBootBackups, []);

    // 2. 存活同桥接进程且创建于锁之前：绝不接管。
    fs.rmSync(lock, { force: true });
    fs.rmSync(ownerFile, { force: true });
    fs.writeFileSync(lock, '40001');
    fs.utimesSync(lock, new Date(now - 60_000), new Date(now - 60_000));
    assert.equal(claimInstance(lock, 5002, () => {}, {
      verifyProcess: true, now: () => now, bootAt,
      inspectProcess: () => ({ startedAt: now - 120_000, commandLine: 'node C:\\app\\src\\bridge.js', exe: 'node.exe' }),
    }), false, '同进程持有（startedAt <= 锁创建时间）不得抢占');

    // 3. PID 复用：锁早于开机后新进程创建时间，现存活 PID 实际是后启动的非桥接进程（如 language_server）。
    fs.utimesSync(lock, new Date(now - 300_000), new Date(now - 300_000));
    let lastReject = null;
    assert.equal(claimInstance(lock, 5003, () => {}, {
      verifyProcess: true, now: () => now, bootAt,
      inspectProcess: () => ({ startedAt: now - 120_000, commandLine: 'language_server.exe --rpc', exe: 'language_server.exe' }),
      onReject: info => { lastReject = info; },
    }), true, 'PID 被后启动的非桥接进程复用时允许接管');
    assert.equal(fs.readFileSync(lock, 'utf8'), '5003');
    assert.equal(lastReject, null);

    // 4. EPERM（signal 0 被拒）时通过 inspectProcess 证实 PID 复用 → 接管；证实仍是原桥接 → 拒绝。
    fs.rmSync(lock, { force: true });
    fs.rmSync(ownerFile, { force: true });
    fs.writeFileSync(lock, '40002');
    fs.utimesSync(lock, new Date(now - 300_000), new Date(now - 300_000));
    const eperm = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
    assert.equal(claimInstance(lock, 5004, eperm, {
      verifyProcess: true, now: () => now, bootAt,
      inspectProcess: () => ({ startedAt: now - 310_000, commandLine: 'node C:\\app\\src\\bridge.js', exe: 'node.exe' }),
    }), false, 'EPERM 且仍是原创建时间桥接进程时保守拒抢');
    assert.equal(fs.readFileSync(lock, 'utf8'), '40002');
    assert.equal(claimInstance(lock, 5005, eperm, {
      verifyProcess: true, now: () => now, bootAt,
      inspectProcess: () => ({ startedAt: now - 10_000, commandLine: 'C:\\tools\\language_server.exe', exe: 'C:\\tools\\language_server.exe' }),
    }), true, 'EPERM 但证实 PID 已被新进程复用时安全接管');

    // 5. inspectProcess 返回 null（无法核实）时不误删锁。
    fs.rmSync(lock, { force: true });
    fs.rmSync(ownerFile, { force: true });
    fs.writeFileSync(lock, '40003');
    assert.equal(claimInstance(lock, 5006, () => {}, {
      verifyProcess: true, now: () => now, bootAt, inspectProcess: () => null,
    }), false);
    assert.equal(fs.readFileSync(lock, 'utf8'), '40003');

    // 6. 缺省 options（不传 verifyProcess）保持原有行为：不写 sidecar 强制身份校验、存活 probe 一律拒抢。
    fs.rmSync(lock, { force: true });
    fs.rmSync(ownerFile, { force: true });
    fs.writeFileSync(lock, '40004');
    assert.equal(claimInstance(lock, 5007, () => {}), false);
    assert.equal(fs.existsSync(ownerFile), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('legacy SQLite remains byte-identical on refused backup, and a permitted snapshot restores the pre-upgrade schema', () => {
  const dir = tmpDir('legacy');
  const file = path.join(dir, 'fixture.db');
  const backupDir = path.join(dir, 'snapshots');
  try {
    const raw = new DatabaseSync(file);
    try {
      raw.exec("CREATE TABLE legacy(data TEXT); INSERT INTO legacy VALUES ('fixture')");
    } finally { raw.close(); }
    const bytes = fs.readFileSync(file);
    assert.throws(() => openDatabase({ file, backupDir, reserve() { throw new Error('denied'); } }), /备份失败/);
    assert.equal(fs.readFileSync(file).equals(bytes), true, 'no migration table or WAL change before a verified snapshot');
    assert.deepEqual(fs.readdirSync(backupDir), []);
    const upgraded = openDatabase({ file, backupDir, reserve });
    try {
      assert.equal(upgraded.get('SELECT data FROM legacy').data, 'fixture');
      assert.equal(upgraded.get('SELECT MAX(version) AS v FROM schema_migrations').v, SCHEMA_VERSION);
    } finally { upgraded.close(); }
    const names = fs.readdirSync(backupDir);
    assert.equal(names.length, 1);
    const snapshot = path.join(backupDir, names[0]);
    const restored = openDatabase({ file: snapshot, readonly: true });
    try {
      assert.equal(restored.get('SELECT data FROM legacy').data, 'fixture');
      assert.equal(restored.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='schema_migrations'").n, 0);
    } finally { restored.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an older bridge refuses to write to a database from a newer schema', () => {
  const dir = tmpDir('future');
  const file = path.join(dir, 'future.db');
  try {
    const db = openDatabase({ file });
    try {
      db.run('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)', SCHEMA_VERSION + 1, Date.now());
    } finally { db.close(); }
    assert.throws(() => openDatabase({ file }).close(), /schema|版本/i);
    const diagnostic = openDatabase({ file, readonly: true });
    try { assert.equal(diagnostic.get('SELECT MAX(version) AS v FROM schema_migrations').v, SCHEMA_VERSION + 1); }
    finally { diagnostic.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('guarded restart keeps the owner on failed save and requires the matching replacement to bind', () => {
  const dir = tmpDir('guarded');
  const lock = path.join(dir, 'bridge.lock');
  let saves = 0, shutdowns = 0, bound = true;
  const mock = pid => createSupervisorPoll({
    dir, guarded: true, pid, log: () => {},
    status: () => ({ console: bound, consolePort: bound ? 8181 : 0, dsh: false, qq: false, version: 'fixture' }),
    prepareRestart() {
      if (++saves === 1) throw new Error('simulated storage failure');
      return saves > 2;
    },
    shutdown() { shutdowns++; }
  });
  try {
    fs.writeFileSync(lock, '11');
    const first = mock(11);
    first();
    assert.throws(() => requestRestart(dir, 12));
    assert.equal(supervisorView(dir, 12), null);
    for (let i = 0; i < 2; i++) {
      const id = requestRestart(dir, 11);
      assert.equal(requestRestart(dir, 11), id);
      first();
      first();
      assert.deepEqual(supervisorView(dir).restart, { id, state: 'refused' });
      assert.equal(shutdowns, 0);
      assert.equal(saves, i + 1);
      assert.equal(fs.readFileSync(lock, 'utf8'), '11');
    }
    const id = requestRestart(dir);
    first();
    assert.equal(shutdowns, 1);
    assert.deepEqual(supervisorView(dir).restart, { id, state: 'pending' });
    fs.writeFileSync(lock, '12');
    assert.equal(supervisorView(dir), null);
    const second = mock(12);
    bound = false;
    second();
    assert.equal(supervisorView(dir).restart, null);
    bound = true;
    second();
    const view = supervisorView(dir);
    assert.deepEqual(view.restart, { id, state: 'replaced' });
    assert.equal(view.version, 'fixture');
    assert.equal(view.qq || view.dsh, false);
    assert.equal('pid' in view || 'instance' in view, false);
    first();
    assert.equal(shutdowns, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('restart safety: restoring refused or failed request bytes cannot trigger a later exit', () => {
  for (const fault of ['busy', 'shutdown', 'heartbeat', 'receipt']) {
    const dir = tmpDir('restart-once');
    const pending = path.join(dir, 'restart-request.json');
    const heartbeat = path.join(dir, 'runtime-health.json');
    const receipt = path.join(dir, 'restart-result.json');
    let broken = true, attempts = 0, exits = 0;
    try {
      fs.writeFileSync(path.join(dir, 'bridge.lock'), '11');
      let bound = true;
      const poll = createSupervisorPoll({
        dir, guarded: true, pid: 11, log: () => {},
        status: () => ({ console: bound, consolePort: bound ? 8181 : 0 }),
        prepareRestart(refusal) {
          attempts++;
          if (fault === 'busy' && broken) { refusal.reason = 'busy'; return false; }
          return true;
        },
        shutdown() {
          if (fault === 'shutdown' && broken) throw new Error('simulated exit failure');
          exits++;
        }
      });
      poll();
      const first = requestRestart(dir);
      const original = fs.readFileSync(pending);
      if (fault === 'heartbeat') {
        fs.unlinkSync(heartbeat);
        fs.mkdirSync(heartbeat);
        bound = false;
      }
      if (fault === 'receipt') fs.mkdirSync(receipt);
      poll();
      const before = attempts;
      assert.equal(exits, 0, fault);
      assert.equal(before, fault === 'heartbeat' ? 0 : 1, fault);
      if (fault === 'receipt') fs.rmdirSync(receipt);
      if (fault === 'heartbeat') fs.rmdirSync(heartbeat);
      broken = false;
      poll();
      assert.equal(exits, 0, fault + ' recovery must not execute the old request');
      for (let i = 0; i < 2; i++) {
        fs.writeFileSync(pending, original);
        poll();
        assert.equal(exits, 0, fault + ' replay');
        assert.equal(attempts, before, fault);
      }
      assert.notEqual(requestRestart(dir), first, fault);
      poll();
      assert.equal(exits, 1, fault + ' new request');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('restart safety: only a newly bound guarded instance can confirm a valid receipt', () => {
  const dir = tmpDir('restart-receipt');
  try {
    const at = Date.now();
    fs.writeFileSync(path.join(dir, 'bridge.lock'), '12');
    const previous = { id: randomUUID(), instance: randomUUID(), at: at - 2000, state: 'prepared' };
    const info = { protocol: 2, pid: 12, guarded: true, console: true, consolePort: 8181,
      at, startedAt: at - 1000, instance: randomUUID() };
    function check(patch = {}, heartbeat = {}) {
      atomicWriteJson(path.join(dir, 'runtime-health.json'), { ...info, ...heartbeat });
      atomicWriteJson(path.join(dir, 'restart-result.json'), { ...previous, ...patch });
      return supervisorView(dir);
    }
    for (const instance of [undefined, null, [], 'bad', '-'.repeat(36)]) {
      assert.equal(check({ instance }).restart, null);
    }
    for (const consolePort of [undefined, 0, -1, '8181', 65536]) {
      assert.equal(check({}, { consolePort }).restart, null);
    }
    for (const startedAt of [undefined, at - 3000, at + 1000]) {
      assert.equal(check({}, { startedAt }).restart, null);
    }
    assert.equal(check({ instance: info.instance, state: 'unknown' }).restart, null);
    const view = check();
    assert.deepEqual(view.restart, { id: previous.id, state: 'replaced' });
    assert.equal(view.privateStateUnverified, null);
    assert.equal(view.privateSessions, null);
    assert.equal(check({}, { privateStateUnverified: 'false', privateSessions: -1 }).privateStateUnverified, null);
    assert.equal(check({}, { privateSessions: '0' }).privateSessions, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('expired or unguarded restart requests cannot exit a running instance', () => {
  const dir = tmpDir('expired');
  try {
    fs.writeFileSync(path.join(dir, 'bridge.lock'), '11');
    const make = guarded => createSupervisorPoll({
      dir, guarded, pid: 11, log: assert.fail, status: () => ({ console: true }),
      prepareRestart: assert.fail, shutdown: assert.fail
    });
    make(false)();
    assert.throws(() => requestRestart(dir));
    const poll = make(true);
    poll();
    requestRestart(dir);
    const file = path.join(dir, 'restart-request.json');
    const request = JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify({ ...request, at: Date.now() - 20000 }));
    poll();
    assert.equal(supervisorView(dir).restart, null);
    assert.notEqual(requestRestart(dir), request.id);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('health checks bind version, launch identity, port owner and QQ receive evidence', () => {
  const view = { console: true, consolePort: 8181, runId: 'one', version: 'fixture', entryHash: '0123456789abcdef' };
  const local = { addr: '127.0.0.1', port: 8181, pid: 12 };
  const params = { alive: true, pid: 12, listeners: [local], port: 8181, view };
  assert.equal(ownsConsole(params), true);
  for (const delta of [{ pid: 11 }, { view: null }, { alive: false }, { port: 0 },
    { listeners: [local, { ...local, pid: 20 }] }]) assert.equal(ownsConsole({ ...params, ...delta }), false);
  const body = { mode: 'fixture', dshReady: false, snowluma: { connected: true }, supervisor: view };
  assert.ok(checkConsoleReply(body, view));
  assert.equal(checkConsoleReply({}, view), false);
  assert.equal(checkConsoleReply(body, { ...view, runId: 'other' }), false);
  assert.equal(checkConsoleReply(body, { ...view, version: 'different' }), false);
  assert.equal(checkConsoleReply(body, { ...view, entryHash: 'different' }), false);
  assert.equal(receiveStatus(body.snowluma), 'unknown');
  const ok = { connected: true, accountOnline: true, good: true, lastPacketAgoMs: 1 };
  assert.equal(receiveStatus(ok), 'ok');
  for (const condition of [{ good: false }, { accountOnline: false }, { silent: true }]) {
    assert.equal(receiveStatus({ ...ok, ...condition }), 'degraded');
  }
  assert.equal(receiveStatus({ ...ok, lastPacketAgoMs: null }), 'unknown');
  const dir = tmpDir('entry');
  try {
    const entry = path.join(dir, 'app.js');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: 'fixture' }));
    fs.writeFileSync(entry, 'original');
    const build = runtimeBuild(dir, entry);
    assert.equal(build.version, 'fixture');
    assert.ok(build.entryHash);
    fs.writeFileSync(entry, 'changed');
    assert.notEqual(build.entryHash, runtimeBuild(dir, entry).entryHash);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a partial session-map write rolls back both rows and revision', () => {
  const db = openDatabase({ file: ':memory:' });
  try {
    const store = new SessionMapStore({ db });
    store.saveAll({ first: 'before', other: 'keep' }, {}, 'previous');
    db.exec("CREATE TRIGGER stop_mirror BEFORE INSERT ON session_map WHEN NEW.key = 'bad' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    assert.throws(() => store.saveAll({ first: 'after', bad: 'test' }, {}, 'rejected'), /fixture/);
    assert.equal(store.get('first').sessionId, 'before');
    assert.equal(store.get('other').sessionId, 'keep');
    assert.equal(store.canRestore('previous'), true);
    assert.equal(store.canRestore('rejected'), false);
  } finally { db.close(); }
});

test('a crash during stale-lock recovery does not strand the next confirmed-dead owner', () => {
  const dir = tmpDir('orphaned-guard');
  const lock = path.join(dir, 'bridge.lock');
  const guard = lock + '.reclaim';
  try {
    fs.writeFileSync(lock, '11');
    fs.writeFileSync(guard, '12');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(guard, old, old);
    assert.equal(claimInstance(lock, 13, () => {}), false);
    assert.equal(claimInstance(lock, 13, () => { throw Object.assign(new Error('unknown'), { code: 'EPERM' }); }), false);
    assert.equal(fs.readFileSync(guard, 'utf8'), '12');
    const probed = [];
    const gone = pid => {
      probed.push(pid);
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    };
    assert.equal(claimInstance(lock, 13, gone), true);
    assert.deepEqual(probed, [12, 11]);
    assert.equal(fs.readFileSync(lock, 'utf8'), '13');
    assert.equal(fs.existsSync(guard), false);
    assert.equal(fs.existsSync(guard + '.reclaim'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('changing the owner during a stale check cannot delete a replacement lock', () => {
  const dir = tmpDir('replaced-lock');
  const lock = path.join(dir, 'bridge.lock');
  try {
    fs.writeFileSync(lock, '31');
    assert.equal(claimInstance(lock, 32, () => {
      fs.writeFileSync(lock, '33');
      throw Object.assign(new Error('old owner exited'), { code: 'ESRCH' });
    }), false);
    assert.equal(fs.readFileSync(lock, 'utf8'), '33');
    assert.equal(fs.existsSync(lock + '.reclaim'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshots: same-day reuse and retention stay inside the source database', () => {
  const dir = tmpDir('separate-sources');
  const backups = path.join(dir, 'snapshots');
  const now = Date.UTC(2026, 1, 5);
  const a = openDatabase({ file: path.join(dir, 'alpha.db'), now: () => now });
  const b = openDatabase({ file: path.join(dir, 'beta.db'), now: () => now });
  try {
    a.run("INSERT INTO meta(key,value) VALUES ('source','alpha')");
    b.run("INSERT INTO meta(key,value) VALUES ('source','beta')");
    const old = dailyBackup(a, backups, { now: now - 40 * 86400000, reserve });
    const other = dailyBackup(b, backups, { now, reserve });
    assert.ok(fs.existsSync(old), 'another database cannot retire the last copy');
    const current = dailyBackup(a, backups, { now, reserve });
    assert.notEqual(current, other);
    assert.equal(dailyBackup(a, backups, { now, reserve }), current);
    assert.equal(dailyBackup(b, backups, { now, reserve }), other);
    assert.equal(fs.existsSync(old), false);
    const legacy = current.replace(/daily-[a-f0-9]{16}-/, 'daily-');
    fs.copyFileSync(current, legacy);
    fs.unlinkSync(current);
    assert.notEqual(dailyBackup(a, backups, { now, reserve }), legacy);
    assert.ok(fs.existsSync(legacy));
    for (const [file, expected] of [[dailyBackup(a, backups, { now, reserve }), 'alpha'], [other, 'beta']]) {
      const copy = openDatabase({ file, readonly: true });
      try { assert.equal(copy.get("SELECT value FROM meta WHERE key='source'").value, expected); }
      finally { copy.close(); }
    }
  } finally {
    a.close();
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshots: quick_check and MAX(version) cannot prove a restorable application schema', () => {
  const dir = tmpDir('missing-schema');
  const backups = path.join(dir, 'snapshots');
  const db = openDatabase({ file: path.join(dir, 'source.db') });
  try {
    db.run("INSERT INTO meta(key,value) VALUES ('marker','retained')");
    const now = Date.UTC(2026, 2, 1);
    let current = dailyBackup(db, backups, { now, reserve });
    for (const sql of [
      'DROP TABLE jobs',
      'DELETE FROM schema_migrations WHERE version = 2',
      'ALTER TABLE outbox RENAME COLUMN payload_json TO unexpected',
      'DROP TABLE events; CREATE VIEW events AS SELECT 1 AS id',
      'DROP INDEX idx_memory_hash'
    ]) {
      const copy = new DatabaseSync(current);
      try {
        copy.exec(sql);
        assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check, 'ok');
        assert.equal(copy.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, SCHEMA_VERSION);
      } finally { copy.close(); }
      assert.throws(() => verifySnapshot(current), /schema|migration|index/i, sql);
      const replacement = dailyBackup(db, backups, { now, reserve });
      assert.notEqual(replacement, current);
      assert.ok(fs.existsSync(current));
      current = replacement;
    }
    // Restore into a new writeable file without the source WAL, then exercise real queue writes.
    const restored = path.join(dir, 'restored.db');
    fs.copyFileSync(current, restored);
    const copy = openDatabase({ file: restored });
    try {
      assert.equal(copy.get("SELECT value FROM meta WHERE key='marker'").value, 'retained');
      const queue = new JobQueue({ db: copy });
      queue.enqueue({ type: 'fixture', payload: { text: 'sample' }, dedupeKey: 'once' });
      assert.equal(copy.get('SELECT COUNT(*) n FROM jobs').n, 1);
      assert.equal(db.get('SELECT COUNT(*) n FROM jobs').n, 0);
    } finally { copy.close(); }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime build tracks the bridge workspace dependencies and rejects a linked ancestor', () => {
  const root = tmpDir('runtime-workspace');
  const entry = path.join(root, 'app.js');
  const workspace = path.join(root, 'integrations/dsh', 'whale-workspace');
  const lib = path.join(workspace, 'lib');
  try {
    fs.writeFileSync(entry, 'export {}');
    fs.mkdirSync(lib, { recursive: true });
    for (const name of ['whale-persona.js', 'task-link.js']) {
      const file = path.join(lib, name);
      fs.writeFileSync(file, 'export const value = 1;');
      const before = runtimeBuild(root, entry).entryHash;
      fs.writeFileSync(file, 'export const value = 2;');
      const after = runtimeBuild(root, entry).entryHash;
      assert.ok(before && after);
      assert.notEqual(before, after);
    }
    const moved = path.join(root, 'other');
    fs.renameSync(workspace, moved);
    fs.symlinkSync(moved, workspace, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(runtimeBuild(root, entry).entryHash, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runtime build distinguishes module-only changes, independent of local state and documentation', () => {
  const root = tmpDir('runtime-source');
  const entry = path.join(root, 'app.js');
  const module = path.join(root, 'runtime', 'worker.js');
  try {
    fs.mkdirSync(path.dirname(module));
    fs.writeFileSync(entry, "import './runtime/worker.js';");
    fs.writeFileSync(module, "export { run } from './dep.mjs';");
    const dep = path.join(root, 'runtime', 'dep.mjs');
    fs.writeFileSync(dep, 'export function run() { return 1; }');
    const initial = runtimeBuild(root, entry);
    assert.ok(initial.entryHash);
    fs.writeFileSync(path.join(root, 'config.json'), '{}');
    fs.writeFileSync(path.join(root, 'notes.md'), 'notes');
    assert.deepEqual(runtimeBuild(root, entry), initial);
    fs.writeFileSync(dep, 'export function run() { return 2; }');
    assert.notEqual(runtimeBuild(root, entry).entryHash, initial.entryHash);
    fs.unlinkSync(dep);
    assert.notEqual(runtimeBuild(root, entry).entryHash, initial.entryHash);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('migration: a lost v2 receipt can be repaired without accepting the old copy as a healthy daily snapshot', () => {
  const dir = tmpDir('lost-receipt');
  const file = path.join(dir, 'fixture.db');
  const backupDir = path.join(dir, 'snapshots');
  try {
    const old = openDatabase({ file });
    try {
      old.run("INSERT INTO meta(key, value) VALUES ('marker','prior')");
      old.run('DELETE FROM schema_migrations WHERE version = 2');
    } finally { old.close(); }
    const current = openDatabase({ file, backupDir, reserve });
    try {
      assert.equal(current.get('SELECT COUNT(*) n FROM schema_migrations').n, SCHEMA_VERSION);
      assert.equal(current.get("SELECT value FROM meta WHERE key='marker'").value, 'prior');
      const files = fs.readdirSync(backupDir);
      assert.equal(files.length, 1);
      const before = path.join(backupDir, files[0]);
      assert.throws(() => verifySnapshot(before), /migration/i);
      const raw = openDatabase({ file: before, readonly: true });
      try {
        assert.equal(raw.get('SELECT COUNT(*) n FROM schema_migrations WHERE version=2').n, 0);
        assert.equal(raw.get("SELECT value FROM meta WHERE key='marker'").value, 'prior');
      } finally { raw.close(); }
      const now = Date.UTC(2026, 2, 5);
      const after = dailyBackup(current, backupDir, { reserve, now });
      assert.equal(verifySnapshot(after), SCHEMA_VERSION);
      current.exec('DROP TABLE schema_migrations');
      assert.throws(() => dailyBackup(current, backupDir, { reserve, now }), /schema/i);
      assert.equal(verifySnapshot(after), SCHEMA_VERSION);
    } finally { current.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reset journal: interrupted renames are idempotent for every scope and store', () => {
  const dir = tmpDir('reset-rename');
  const sessionsFile = path.join(dir, 'sessions.json');
  const chatFile = path.join(dir, 'chat.json');
  const ids = ['group:1', 'private:2', 'group:3'];
  const original = Object.fromEntries(ids.map((key, index) => [key, 'fixture-' + index]));
  const conversations = Object.fromEntries(ids.map(key => [key, { text: 'before' }]));
  const scopes = [null, [], ids.slice(0, 1), ids.slice(0, 2)];
  let cases = 0, interruptions = 0;
  function runCase(db, keys, savedSessions, savedChat, failAfter) {
    const journal = (writeJson = atomicWriteJson) => new SessionResetJournal({ db, sessionsFile, chatFile, writeJson });
    const previous = randomUUID(), resetRevision = randomUUID();
    const epochs = { '*': previous };
    const resetPause = keys !== null && keys.length !== 1;
    const keep = ids.filter(key => keys !== null && !keys.includes(key));
    atomicWriteJson(sessionsFile, { sessions: original, sessionPolicies: original, deliveryEpochs: epochs, resetRevision: previous });
    atomicWriteJson(chatFile, { conversations, paused: true, resetRevision: previous });
    const deliveryEpochs = journal().begin(keys, resetRevision, resetPause, epochs, () => {});
    if (savedSessions) atomicWriteJson(sessionsFile, { sessions: { 'group:1': 'new' }, deliveryEpochs, resetRevision });
    if (savedChat) atomicWriteJson(chatFile, { conversations: { 'group:1': { text: 'after' } }, resetRevision });
    let writes = 0;
    const recovery = journal((file, value) => {
      atomicWriteJson(file, value);
      if (++writes === failAfter) throw new Error('interrupted after rename');
    });
    const needed = Number(!savedSessions) + Number(!savedChat);
    if (failAfter > 0 && failAfter <= needed) {
      assert.throws(() => recovery.recover(), /interrupted after rename/);
      interruptions++;
      assert.equal(journal().recover(), true);
    } else assert.equal(recovery.recover(), true);
    const sessions = JSON.parse(fs.readFileSync(sessionsFile));
    const chat = JSON.parse(fs.readFileSync(chatFile));
    assert.equal(sessions.resetRevision, resetRevision);
    assert.equal(chat.resetRevision, resetRevision);
    assert.deepEqual(sessions.deliveryEpochs, deliveryEpochs);
    for (const key of ids) assert.equal(deliveryEpochs[key] ?? deliveryEpochs['*'], keep.includes(key) ? previous : resetRevision);
    if (savedSessions) assert.deepEqual(sessions.sessions, { 'group:1': 'new' });
    else {
      assert.deepEqual(Object.keys(sessions.sessions), keep);
      assert.deepEqual(Object.keys(sessions.sessionPolicies), keep);
    }
    if (savedChat) assert.deepEqual(chat.conversations, { 'group:1': { text: 'after' } });
    else {
      assert.deepEqual(Object.keys(chat.conversations), keep);
      assert.equal(chat.paused, !resetPause);
    }
    const again = journal(() => assert.fail('unexpected rewrite'));
    assert.equal(again.recover(), false);
    again.verify(sessions, false);
    cases++;
  }
  try {
    for (const sql of [true, false]) for (const keys of scopes) {
      for (const savedSessions of [true, false]) for (const savedChat of [true, false]) {
        for (const failAfter of [0, 1, 2]) {
          const db = sql ? openDatabase({ file: ':memory:' }) : null;
          try { runCase(db, keys, savedSessions, savedChat, failAfter); }
          finally { db?.close(); }
        }
      }
    }
    assert.equal(cases, 96);
    assert.equal(interruptions, 32);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshots: a valid database under the wrong name never displaces the last good copy', () => {
  const dir = tmpDir('swapped');
  const backups = path.join(dir, 'snapshots');
  const now = Date.UTC(2026, 2, 3);
  const a = openDatabase({ file: path.join(dir, 'a.db'), now: () => now });
  const b = openDatabase({ file: path.join(dir, 'b.db'), now: () => now });
  try {
    a.run("INSERT INTO meta(key,value) VALUES ('source','left')");
    b.run("INSERT INTO meta(key,value) VALUES ('source','right')");
    const old = dailyBackup(a, backups, { now: now - 40 * 86400000, reserve, keepDays: 90 });
    const current = dailyBackup(a, backups, { now, reserve, keepDays: 90 });
    const other = dailyBackup(b, backups, { now, reserve, keepDays: 90 });
    fs.copyFileSync(other, current);
    assert.equal(pruneBackups(backups, 7, now, a), 0, 'do not count swapped content for retention');
    assert.ok(fs.existsSync(old));
    assert.throws(() => verifySnapshot(current), /checksum/i);
    const replacement = dailyBackup(a, backups, { now, reserve });
    assert.notEqual(replacement, current);
    assert.equal(dailyBackup(a, backups, { now, reserve }), replacement);
    assert.equal(verifySnapshot(other), SCHEMA_VERSION);
    assert.ok(fs.existsSync(current));
    assert.ok(!fs.existsSync(old), 'prune only after a valid replacement exists');
    const copy = openDatabase({ file: replacement, readonly: true });
    try { assert.equal(copy.get("SELECT value FROM meta WHERE key='source'").value, 'left'); }
    finally { copy.close(); }
    const renamed = replacement.replace('2026-03-03T', '2026-03-04T');
    fs.copyFileSync(replacement, renamed);
    assert.throws(() => verifySnapshot(renamed), /checksum/i);
    const retagged = replacement.replace('bridge-daily-', 'bridge-migration-');
    fs.copyFileSync(replacement, retagged);
    assert.throws(() => verifySnapshot(retagged), /checksum/i);
    const another = replacement.replace(/daily-[a-f0-9]{16}-/, path.basename(other).match(/daily-[a-f0-9]{16}-/)[0]);
    fs.copyFileSync(replacement, another);
    assert.throws(() => verifySnapshot(another), /checksum/i);
    const later = dailyBackup(a, backups, { now: now + 86400000, reserve });
    assert.notEqual(later, renamed);
    assert.equal(verifySnapshot(later), SCHEMA_VERSION);
  } finally { a.close(); b.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshots: edits with intact schema, legacy names and SQLite sidecars are not reusable', () => {
  const dir = tmpDir('edited');
  const backups = path.join(dir, 'snapshots');
  const db = openDatabase({ file: path.join(dir, 'source.db') });
  try {
    db.run("INSERT INTO meta(key,value) VALUES ('fixture',?)", 'x'.repeat(700000));
    const now = Date.UTC(2026, 2, 3);
    const first = dailyBackup(db, backups, { now, reserve });
    const edit = new DatabaseSync(first);
    try {
      edit.exec("UPDATE meta SET value='changed' WHERE key='fixture'");
      assert.equal(edit.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    } finally { edit.close(); }
    assert.throws(() => verifySnapshot(first), /checksum/i);
    let current = dailyBackup(db, backups, { now, reserve });
    assert.notEqual(current, first);
    const legacy = current.replace(/-[a-f0-9]{32}\.db$/, '.db');
    assert.notEqual(legacy, current);
    fs.renameSync(current, legacy);
    current = dailyBackup(db, backups, { now, reserve });
    assert.notEqual(current, legacy);
    assert.equal(verifySnapshot(legacy), SCHEMA_VERSION, 'legacy copies keep structural diagnostics');
    const dirty = [];
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const file = current + suffix;
      fs.writeFileSync(file, 'fixture', { flag: 'wx' });
      assert.throws(() => verifySnapshot(current), /snapshot|sidecar/i);
      dirty.push(current);
      current = dailyBackup(db, backups, { now, reserve });
      assert.notEqual(current + suffix, file);
      assert.equal(fs.readFileSync(file, 'utf8'), 'fixture');
    }
    const later = dailyBackup(db, backups, { now: now + 45 * 86400000, reserve });
    assert.equal(verifySnapshot(later), SCHEMA_VERSION);
    for (const saved of [legacy, first, ...dirty]) assert.ok(fs.existsSync(saved));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// A complete recovery check must work with no live source and must not
// rewrite either ledger. No bridge instance, provider, ACL or service is used.
function recoverySet(t, prepare = () => {}) {
  const root = fs.realpathSync.native(tmpDir('recovery-set'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'isolated');
  fs.mkdirSync(state);
  const source = path.join(root, 'gone.db');
  const db = openDatabase({ file: source });
  const key = 'private:78315', id = 'fixture-reminder', revision = randomUUID(), generation = randomUUID();
  const sessions = { sessions: { [key]: 'private-session' }, sessionPolicies: { [key]: 'secret-policy' },
    sessionMapRevision: revision, resetRevision: generation, deliveryEpochs: { [key]: generation } };
  const chat = { resetRevision: generation, conversations: { [key]: {
    lastUnreadSeq: 6, lastReadThroughSeq: 5, unread: [{ seq: 6, text: 'fixture-message' }] } } };
  const reminder = { id, key, text: 'fixture-private-message', status: 'pending', dueAt: 1700000000000 };
  const files = { sessions: 'sessions.json', chat: 'simulation.json', ledger: 'reminders.json', sidecar: 'session-reset.json' };
  const fileOf = name => path.join(state, files[name]);
  const put = (name, data) => fs.writeFileSync(fileOf(name), typeof data === 'string' ? data : JSON.stringify(data));
  let origin, file;
  try {
    origin = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
    new SessionMapStore({ db }).saveAll(sessions.sessions, sessions.sessionPolicies, revision);
    db.run("INSERT INTO meta(key,value) VALUES ('chat-reset-checkpoint',?)",
      JSON.stringify({ resetRevision: generation, deliveryEpochs: sessions.deliveryEpochs }));
    const box = new Outbox({ db, deliver: async () => assert.fail('offline') });
    const parts = ['fixture-private-', 'message'].map(text => ({
      text, transport: 'ws', reminderId: id, reminderDigest: Outbox.reminderDigest(key, id, reminder.text)
    }));
    box.prepareBatch({ key, kind: 'reminder', dedupeKey: 'reminder:' + id, parts }).close();
    const jobs = new JobQueue({ db });
    jobs.enqueue({ type: 'reminder.due', key, payload: { reminderId: id }, dedupeKey: 'reminder:' + id });
    prepare({ db, sessions, chat, reminder, key, box, jobs, state });
    put('sessions', sessions);
    put('chat', chat);
    put('ledger', { reminders: [reminder] });
    file = dailyBackup(db, path.join(root, 'snapshots'), { reserve });
  } finally { db.close(); }
  fs.unlinkSync(source);
  const check = () => inspectBackup(file, origin, state, { restore: true });
  return { root, state, file, origin, source, sessions, chat, reminder, key, put, fileOf, check };
}

function runRecoveryCli(f, ...args) {
  const logs = [], notes = [];
  const exit = runBackupCheck([f.file, f.origin, ...args], {
    log: value => logs.push(value), error: value => notes.push(value)
  });
  const output = JSON.stringify([logs, notes]);
  assert.ok(!output.includes(f.root) && !output.includes('private-fixture') && !output.includes('live:'));
  return { exit, notes, report: logs.length ? JSON.parse(logs[0]) : null };
}

for (const recovered of [false, true]) {
  test('recovery preflight: a single invalid result requires review ' + (recovered ? 'after' : 'before') + ' recovery', t => {
    const f = recoverySet(t, ({ db, jobs }) => {
      const { lastInsertRowid } = db.run("INSERT INTO jobs(type,state,run_after,created_at,updated_at,attempts,locked_until) " +
        "VALUES ('private-fixture','running',1,1,2,1,5000)");
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'job-claim:' + lastInsertRowid, '{private-fixture');
      if (recovered) jobs.recover();
    });
    const result = runRecoveryCli(f, '--check-state', f.state);
    assert.equal(result.exit, 3);
    assert.equal(result.report.pendingJobSettlements, 0);
    assert.equal(result.report.invalidJobSettlements, recovered ? 0 : 1);
    assert.equal(result.report.stoppedJobSettlements, recovered ? 1 : 0);
    assert.equal(result.report.restoreReview.reviewRequired, true);
    assert.match(result.notes.join(' '), /任务结果记录异常/);
    assert.doesNotMatch(result.notes.join(' '), /租约过期后可能/);
  });
}

test('recovery preflight: a saved reminder completion without a delivery receipt cannot clear a pending ledger', t => {
  for (const state of ['done', 'pending', 'dead']) {
    const f = recoverySet(t, ({ db, jobs, reminder }) => {
      db.run("DELETE FROM outbox WHERE dedupe_key GLOB 'reminder:*'");
      const job = jobs.findByDedupe('reminder:' + reminder.id);
      db.run("UPDATE jobs SET state='running',locked_until=5000,attempts=1 WHERE id=?", job.id);
      db.run("INSERT INTO meta(key,value) VALUES(?,?)", 'job-claim:' + job.id, JSON.stringify({
        id: job.id, lockedUntil: 5000, token: 'live:' + randomUUID(), attempts: 1, at: 5, state,
        ...(state === 'pending' && { runAfter: 25 })
      }));
    });
    const result = runRecoveryCli(f, '--check-state', f.state);
    assert.equal(result.report.pendingJobSettlements, 1);
    assert.equal(result.report.restoreReview.reminders.conflicts, state === 'done' ? 1 : 0);
    assert.equal(result.exit, state === 'done' ? 3 : 0);
  }
});

test('recovery preflight: reminder parts can be intact while a job prevents automatic delivery', t => {
  for (const state of ['damaged', 'stopped', 'reviewed', 'cancelled']) {
    const f = recoverySet(t, ({ db, jobs, reminder }) => {
      const job = jobs.findByDedupe('reminder:' + reminder.id);
      if (state === 'cancelled') {
        jobs.cancel(job.dedupeKey);
        return;
      }
      db.run("UPDATE jobs SET state='running',locked_until=5000,attempts=1 WHERE id=?", job.id);
      db.run("INSERT INTO meta(key,value) VALUES(?,?)", 'job-claim:' + job.id, 'live:broken');
      if (state !== 'damaged') jobs.recover();
      if (state === 'reviewed') assert.equal(jobs.acknowledge(job.id, () => true), true);
    });
    const result = runRecoveryCli(f, '--check-state', f.state);
    const r = result.report.restoreReview.reminders;
    assert.equal(r.matchedParts, 2);
    assert.equal(r.heldByJob, 1);
    assert.equal(result.exit, state === 'reviewed' ? 0 : 3);
    assert.match(result.notes.join(' '), /提醒.*排程.*停止/);
  }
});

test('recovery preflight: invalid job evidence is not a restorable settlement', t => {
  const f = recoverySet(t, ({ db }) => {
    const insert = change => {
      const { lastInsertRowid } = db.run("INSERT INTO jobs(type,state,run_after,created_at,updated_at,attempts,locked_until) " +
        "VALUES ('private-fixture','running',1,1,2,1,5000)");
      const id = Number(lastInsertRowid);
      const plan = { id, lockedUntil: 5000, state: 'pending', attempts: 1, at: 5, runAfter: 12, token: 'live:' + randomUUID() };
      const value = typeof change === 'string' ? change : JSON.stringify({ ...plan, ...change });
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'job-claim:' + id, value);
    };
    for (const bad of ['{bad', 'live:truncated', { lockedUntil: 1 }, { attempts: 3 }, { token: 'live:' },
      { runAfter: 5 }, { state: 'cancelled' }, { id: -1 }]) insert(bad);
  });
  assert.equal(runRecoveryCli(f).exit, 0);
  assert.equal(runRecoveryCli(f, '--share-state', f.state).exit, 0);
  const verified = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(verified.exit, 3);
  assert.equal(verified.report.invalidJobSettlements, 8);
  assert.equal(verified.report.pendingJobSettlements, 0);
  assert.equal(verified.report.unconfirmedRunningJobs, 8);
  assert.equal(verified.report.restoreReview.reviewRequired, true);
  assert.match(verified.notes.join(' '), /任务结果记录异常/);
});

test('recovery preflight: valid finished and delayed job results survive the same snapshot checks', t => {
  const f = recoverySet(t, ({ db }) => {
    for (const outcome of [{ state: 'done' }, { state: 'dead' }, { state: 'pending', runAfter: 11 },
      { state: 'pending', attempts: 0, runAfter: 11 }]) {
      const { lastInsertRowid } = db.run("INSERT INTO jobs(type,state,run_after,created_at,updated_at,attempts,locked_until) " +
        "VALUES ('private-fixture','running',1,1,2,1,5000)");
      const id = Number(lastInsertRowid);
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'job-claim:' + id, JSON.stringify({
        id, lockedUntil: 5000, attempts: 1, at: 5, token: 'live:' + randomUUID(), ...outcome
      }));
    }
  });
  const result = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(result.exit, 0);
  assert.equal(result.report.pendingJobSettlements, 4);
  assert.equal(result.report.unconfirmedRunningJobs, 0);
  assert.equal(result.report.invalidJobSettlements, 0);
});

test('recovery preflight: durable delivery markers require review even without outbox rows', t => {
  const f = recoverySet(t);
  const delivery = () => ({ id: randomUUID(), startedAt: 12 });
  const text = 'private-fixture';
  const write = (name, value) => fs.writeFileSync(path.join(f.state, name), JSON.stringify(value));
  const originals = () => [f.file, ...fs.readdirSync(f.state).map(n => path.join(f.state, n))].map(n => fs.readFileSync(n));
  const drafts = {
    pendingDraft: { text, delivery: delivery() },
    pendingShare: { text, target: 'group:456', delivery: delivery() },
    pendingLifeShare: { text, target: 'group:456', scene: 'reading', createdAt: 1, expiresAt: 7, delivery: delivery() }
  };
  write('inner-life.json', drafts);
  write('share-modules.json', { modules: {
    'private-fixture': { pending: { text, delivery: delivery() } },
    second: { pending: { text, delivery: delivery() } },
    third: { pending: { text } }
  } });
  write('qzone-comments.json', { pendingCommentReply: { reply: text, tid: text, expiresAt: 1,
    delivery: { id: randomUUID(), at: 9 } } });
  const before = originals();
  for (const args of [[], ['--share-state', f.state]]) {
    const result = runRecoveryCli(f, ...args);
    assert.equal(result.exit, 0);
    assert.equal(result.report.restoreReview, undefined);
  }
  const combined = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(combined.exit, 3);
  assert.equal(combined.report.shareReview.openParts, 0);
  assert.equal(combined.report.restoreReview.reviewRequired, true);
  const approvals = combined.report.restoreReview.approvals;
  assert.deepEqual(approvals.files, { inner: 'loaded', modules: 'loaded', comments: 'loaded' });
  assert.equal(approvals.pendingDeliveries, 6);
  assert.equal(approvals.unsubmittedDrafts, 1);
  assert.deepEqual(approvals.byKind, { posts: 1, replies: 1, groups: 1, life: 1, modules: 2 });
  assert.ok(!JSON.stringify(combined).includes(drafts.pendingShare.delivery.id));
  assert.deepEqual(originals(), before);
});

test('recovery preflight: no marker and no corresponding outbox evidence never prove optional files existed', t => {
  const f = recoverySet(t);
  const initial = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(initial.exit, 0);
  assert.deepEqual(initial.report.restoreReview.approvals.files, { inner: 'missing', modules: 'missing', comments: 'missing' });
  assert.match(initial.notes.join(' '), /可选.*未提供/);
  const write = (name, value) => fs.writeFileSync(path.join(f.state, name), JSON.stringify(value));
  write('inner-life.json', { pendingDraft: { text: 'private-fixture' }, pendingShare: null });
  write('qzone-comments.json', { pendingCommentReply: { tid: 'private-fixture', reply: 'private-fixture', expiresAt: 99 } });
  write('share-modules.json', { modules: { old: { pending: { text: 'private-fixture' } } } });
  const result = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(result.exit, 0);
  assert.equal(result.report.restoreReview.approvals.unsubmittedDrafts, 3);
  assert.equal(result.report.restoreReview.approvals.pendingDeliveries, 0);
});

test('recovery preflight: malformed or linked approval records cannot silently disappear', t => {
  const f = recoverySet(t);
  for (const [kind, name, content] of [['comments','qzone-comments.json','{"pendingCommentReply":true}'],
    ['inner','inner-life.json','{"pendingDraft":"private-fixture"}'], ['modules','share-modules.json','{"modules":[]}']]) {
    const target = path.join(f.state, name);
    fs.writeFileSync(target, content);
    const result = runRecoveryCli(f, '--check-state', f.state);
    assert.equal(result.exit, 3, kind);
    assert.equal(result.report.restoreReview.approvals.files[kind], 'unavailable');
    assert.equal(fs.readFileSync(target, 'utf8'), content);
    fs.unlinkSync(target);
  }
  const file = path.join(f.state, 'qzone-comments.json');
  fs.writeFileSync(file, '{}');
  const original = fs.lstatSync;
  const read = fs.readFileSync;
  let linked = true, reads = 0;
  t.mock.method(fs, 'lstatSync', (name, ...args) => name === file && linked
    ? { isFile: () => true, nlink: 2n, size: 2n } : original(name, ...args));
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    const data = read(name, ...args);
    if (name === file) { reads++; fs.writeFileSync(file, '{"count":1}'); }
    return data;
  });
  assert.equal(runRecoveryCli(f, '--check-state', f.state).exit, 3);
  assert.equal(reads, 0);
  linked = false;
  assert.equal(runRecoveryCli(f, '--share-state', f.state).exit, 0);
  assert.equal(reads, 0);
  assert.equal(runRecoveryCli(f, '--check-state', f.state).exit, 1);
  assert.equal(reads, 1);
});

test('recovery set: verify actual snapshot, reset, map and both reminder parts without changing or exposing either side', t => {
  const f = recoverySet(t);
  const snapshot = () => [f.file, ...fs.readdirSync(f.state).map(name => path.join(f.state, name))].map(file => fs.readFileSync(file));
  const original = snapshot();
  const report = f.check();
  assert.equal(report.restoreReview?.reviewRequired, false);
  assert.equal(report.receiptReviewRequired, true);
  assert.equal(report.openReminderParts, 2);
  assert.deepEqual(report.restoreReview.sessions, {
    mapping: 'matched', reset: 'matched', conversations: 'valid', unread: 1, privateSessions: 0
  });
  assert.equal(report.restoreReview.reminders.matchedParts, 2);
  assert.equal(report.restoreReview.reminders.unmatchedJobs, 0);
  assert.equal(inspectBackup(f.file, f.origin).restoreReview, undefined);
  assert.equal(inspectBackup(f.file, f.origin, f.state).restoreReview, undefined);
  assert.deepEqual(snapshot(), original);
  assert.equal(fs.existsSync(f.source), false);
  assert.equal(fs.readdirSync(path.dirname(f.file)).length, 1);
  for (const secret of [f.key, f.reminder.text, f.reminder.id, f.sessions.resetRevision,
    'fixture-message', 'private-session', 'secret-policy', f.root, f.file]) assert.ok(!JSON.stringify(report).includes(secret));
});

test('recovery set: reject mismatched primary content, policies, revisions, epochs and unread positions', t => {
  const f = recoverySet(t);
  for (const [field, change] of [
    ['mapping', () => ({ ...f.sessions, sessionMapRevision: randomUUID() })],
    ['mapping', () => ({ ...f.sessions, sessions: {} })],
    ['mapping', () => ({ ...f.sessions, sessions: { [f.key]: 'other' } })],
    ['mapping', () => ({ ...f.sessions, sessionPolicies: { [f.key]: 'other-policy' } })],
    ['reset', () => ({ ...f.sessions, deliveryEpochs: { [f.key]: randomUUID() } })]
  ]) {
    f.put('sessions', change());
    const review = f.check().restoreReview;
    assert.equal(review?.sessions[field], 'mismatch', field);
    assert.equal(review.reviewRequired, true);
  }
  f.put('sessions', f.sessions);
  f.put('chat', { ...f.chat, resetRevision: randomUUID() });
  assert.equal(f.check().restoreReview.sessions.reset, 'mismatch');
  f.put('chat', { ...f.chat, conversations: { [f.key]: { lastReadThroughSeq: 3, lastUnreadSeq: 4, unread: [{ seq: 8 }] } } });
  assert.equal(f.check().restoreReview.sessions.conversations, 'invalid');
  f.put('chat', f.chat);
  f.put('sidecar', '{}');
  assert.equal(f.check().restoreReview.sessions.reset, 'pending');
});

test('recovery set: mismatched reminder content, attempt and missing item require review before any replay', t => {
  const f = recoverySet(t);
  for (const override of [{ text: 'new text' }, { key: 'private:99' }, { status: 'sent' },
    { outboxAt: 1000, outboxAttemptId: randomUUID() }, { unconfirmedAt: 1000 }, { outboxAt: 1000 }]) {
    f.put('ledger', { reminders: [{ ...f.reminder, ...override }] });
    const review = f.check().restoreReview;
    assert.equal(review?.reviewRequired, true);
    assert.equal(review.reminders.matchedParts, 0);
    assert.equal(review.reminders.unmatchedParts, 2);
  }
  f.put('ledger', { reminders: [] });
  const empty = f.check().restoreReview.reminders;
  assert.equal(empty.unmatchedJobs, 1);
  assert.equal(empty.unmatchedParts, 2);
  f.put('ledger', '{broken');
  assert.equal(f.check().restoreReview.reminders.ledger, 'unavailable');
  fs.unlinkSync(f.fileOf('ledger'));
  assert.equal(f.check().restoreReview.reminders.ledger, 'missing');
  assert.equal(fs.existsSync(f.fileOf('ledger')), false);
});

test('recovery set: detect a missing tail, no remaining parts, uncertain delivery and attempted direct sends', t => {
  for (const change of ['tail', 'all', 'unknown', 'direct', 'job-only', 'settled', 'pending-reset']) {
    const f = recoverySet(t, ({ db, reminder, jobs, key }) => {
      if (change === 'tail') db.run("DELETE FROM outbox WHERE dedupe_key GLOB '*#1'");
      if (change === 'all') { db.run('DELETE FROM outbox'); reminder.outboxAt = 123; reminder.outboxAttemptId = randomUUID(); }
      if (change === 'unknown') db.run("UPDATE outbox SET state='uncertain' WHERE dedupe_key GLOB '*#0'");
      if (change === 'direct') { db.run('DELETE FROM outbox'); reminder.unconfirmedAt = 123; }
      if (change === 'job-only') jobs.enqueue({ type: 'reminder.due', key, payload: { reminderId: 'lost' }, dedupeKey: 'reminder:lost' });
      if (change === 'settled') db.run("UPDATE outbox SET state='sent', sent_at=123");
      if (change === 'pending-reset') db.run("INSERT INTO meta(key,value) VALUES ('pending-chat-reset','{}')");
    });
    const review = f.check().restoreReview;
    assert.equal(review?.reviewRequired, change !== 'settled', change);
    const r = review.reminders;
    if (change === 'tail') assert.equal(r.unmatchedParts, 1);
    if (change === 'all') assert.equal(r.missingReceipts, 1);
    if (change === 'unknown') assert.equal(r.inFlightParts, 1);
    if (change === 'direct') assert.equal(r.unconfirmedDirect, 1);
    if (change === 'job-only') assert.equal(r.unmatchedJobs, 1);
    if (change === 'settled') assert.equal(r.settledPending, 1);
    if (change === 'pending-reset') assert.equal(review.sessions.reset, 'pending');
  }
});

test('recovery set: an untrusted companion cannot be opened and concurrent changes invalidate verification', t => {
  const f = recoverySet(t);
  const target = f.fileOf('sessions');
  const original = fs.lstatSync, read = fs.readFileSync;
  let linked = true, reads = 0;
  try {
    fs.lstatSync = function (name, ...args) {
      if (name === target && linked) return { isFile: () => true, nlink: 2n, size: 10n };
      return original.call(this, name, ...args);
    };
    fs.readFileSync = function (name, ...args) {
      const bytes = read.call(this, name, ...args);
      if (name === target) { reads++; fs.writeFileSync(name, '{}'); }
      return bytes;
    };
    assert.equal(f.check().restoreReview?.sessions.mapping, 'unavailable');
    assert.equal(reads, 0);
    linked = false;
    assert.throws(() => f.check(), /state changed/i);
    assert.equal(reads, 1);
  } finally {
    fs.lstatSync = original;
    fs.readFileSync = read;
  }
});

test('recovery set: an unfinished private turn alone requires review even on a matching pair', t => {
  for (const active of [false, true]) {
    const f = recoverySet(t, ({ db, sessions, key }) => {
      if (!active) return;
      sessions.privateTurns = { [key]: capturePrivateTurns(sessions.sessions[key], [{ silent: true }]) };
      new SessionMapStore({ db }).saveAll(sessions.sessions, sessions.sessionPolicies, sessions.sessionMapRevision, sessions.privateTurns);
    });
    const output = [], logs = [];
    const run = (...args) => runBackupCheck([f.file, f.origin, ...args], {
      log: line => output.push(line), error: line => logs.push(line)
    });
    assert.equal(run('--check-state', f.state), active ? 3 : 0);
    const review = JSON.parse(output[0]).restoreReview;
    assert.equal(review.sessions.mapping, 'matched');
    assert.equal(review.sessions.privateSessions, active ? 1 : 0);
    assert.equal(review.reviewRequired, active);
    assert.equal(run(), 0);
    assert.equal(run('--share-state', f.state), 0);
    const shown = JSON.stringify([output, logs]);
    for (const secret of [f.sessions.sessions[f.key], f.key, f.root, f.origin, f.reminder.text,
      ...Object.values(f.sessions.privateTurns ?? {}).map(value => value.session)]) {
      assert.equal(shown.includes(secret), false);
    }
  }
});

test('recovery set: CLI exit codes, privacy and opt-in boundaries remain explicit', t => {
  const f = recoverySet(t);
  const run = (...args) => {
    const output = [], diagnostics = [];
    const status = runBackupCheck(args, { log: text => output.push(text), error: text => diagnostics.push(text) });
    const combined = JSON.stringify([output, diagnostics]);
    for (const value of [f.root, f.origin, f.key, f.reminder.id, f.reminder.text,
      'private-session', 'secret-policy', 'fixture-message', 'bad-payload', f.sessions.resetRevision]) {
      assert.equal(combined.includes(value), false);
    }
    assert.equal(output.length, [0, 3].includes(status) ? 1 : 0);
    return { status, result: output.length ? JSON.parse(output[0]) : null };
  };
  assert.equal(run(f.file, f.origin, '--check-state', f.state).status, 0);
  assert.equal(run(f.file, 'relative', '--check-state', f.state).status, 1);
  assert.equal(run(f.file, f.origin, '--check-state', 'relative').status, 1);
  assert.equal(run(f.file, f.origin, '--check-state').status, 2);
  assert.equal(run(f.file, f.origin, '--bogus', f.state).status, 2);
  f.put('sessions', '{bad-payload');
  assert.equal(run(f.file, f.origin).status, 0);
  assert.equal(run(f.file, f.origin, '--share-state', f.state).status, 0);
  const failure = run(f.file, f.origin, '--check-state', f.state);
  assert.equal(failure.status, 3);
  assert.equal(failure.result.restoreReview.sessions.mapping, 'unavailable');
  assert.equal(failure.result.receiptReviewRequired, true);
  fs.writeFileSync(f.file + '-shm', '');
  assert.equal(run(f.file, f.origin, '--check-state', f.state).status, 1);
});

test('recovery set: unresolved effects outside reminders and unclassified texts block only the combined check', t => {
  const cases = [
    ['sendingOutbound', "INSERT INTO outbox(key,kind,dedupe_key,payload_json,state,created_at,updated_at) VALUES ('fixture','text','reply:a','{}','sending',1,1)"],
    ['uncertainOutbound', "INSERT INTO outbox(key,kind,dedupe_key,payload_json,state,created_at,updated_at) VALUES ('fixture','text','reply:b','{}','uncertain',1,1)"],
    ['dispatchingInbound', "INSERT INTO events(direction,key,payload_json,created_at,error) VALUES ('in','fixture','{}',1,'inbox:dispatching')"],
    ['uncertainInbound', "INSERT INTO events(direction,key,payload_json,created_at,processed_at,error) VALUES ('in','fixture','{}',1,2,'inbox:uncertain')"],
    ['unconfirmedRunningJobs', "INSERT INTO jobs(type,state,run_after,created_at,updated_at) VALUES ('fixture','running',1,1,1)"],
    ['unconfirmedDirectReplies', "INSERT INTO meta(key,value) VALUES ('reply-direct:fixture','{}')"],
    ['unconfirmedLifeNotices', "INSERT INTO meta(key,value) VALUES ('life-direct:fixture','{}')"],
    ['unconfirmedDirectReminders', "INSERT INTO meta(key,value) VALUES ('reminder-direct:fixture','{}')"],
    ['unclassifiedText', "INSERT INTO outbox(key,kind,payload_json,state,created_at,updated_at) VALUES ('fixture','text','{}','pending',1,1)"]
  ];
  const io = { log() {}, error() {} };
  const failures = [];
  for (const [kind, sql] of cases) {
    const f = recoverySet(t, ({ db }) => db.run(sql));
    const result = f.check();
    assert.equal(result.restoreReview.reminders.matchedParts, 2);
    assert.equal(result.restoreReview.reminders.inFlightParts, 0);
    const run = (...args) => runBackupCheck([f.file, f.origin, ...args], io);
    assert.equal(run(), 0);
    assert.equal(run('--share-state', f.state), 0);
    const status = run('--check-state', f.state);
    const n = result[kind] ?? result.restoreReview[kind] ?? result.shareReview[kind];
    if (n !== 1 || !result.restoreReview.reviewRequired || status !== 3) failures.push(kind);
  }
  assert.deepEqual(failures, []);
});

test('receipt conflict: combined restore refuses stale dispatch metadata with redacted counts', t => {
  for (const [state, at, lock, raw] of [
    ['pending', 100, null, null], ['pending', null, 200, null],
    ['pending', null, null, '{"message_id":"private-fixture"}'],
    ['sent', 100, null, '{"pendingAttempt":"private-fixture"}'],
    ['sent', 100, 200, null], ['sent', 100, null, 'broken']
  ]) {
    const f = recoverySet(t, ({ db }) => {
      db.run("UPDATE outbox SET state=?,sent_at=?,locked_until=?,result_json=? WHERE dedupe_key GLOB '*#0'", state, at, lock, raw);
      if (state === 'sent') db.run("UPDATE outbox SET state='sent', sent_at=200 WHERE dedupe_key GLOB '*#1'");
    });
    const { report, exit } = runRecoveryCli(f, '--check-state', f.state);
    assert.equal(exit, 3, state);
    assert.equal(report.conflictingReceipts, 1);
    assert.ok(report.restoreReview.reviewRequired);
    assert.equal(report.restoreReview.reminders.settledPending, 0);
    assert.doesNotMatch(JSON.stringify(report), /private-fixture|pendingAttempt|message_id/);
    assert.equal(runRecoveryCli(f).exit, 0);
  }
});

test('receipt conflict: legacy and current confirmations remain compatible', t => {
  const f = recoverySet(t, ({ db }) => {
    db.run("UPDATE outbox SET state='sent',sent_at=123");
    db.run("UPDATE outbox SET result_json=? WHERE dedupe_key GLOB '*#0'", '{"message_id":9999}');
  });
  const { report, exit } = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(exit, 0);
  assert.equal(report.conflictingReceipts, 0);
  assert.equal(report.restoreReview.reminders.settledPending, 1);
});

function settledDirectEvidence(db) {
  const hash = 'c'.repeat(64);
  const text = new DirectReplyLog(db);
  const key = 'private:123';
  assert.ok(text.begin(key, 'fixture-confirmed', hash)(['sent', 'sent']));
  assert.ok(text.begin(key, 'fixture-refused', hash)(['failed']));
  const notice = Outbox.beginLifeNotice(db, { key, text: 'private-fixture', batch: 'life-notice:' + hash, direct: true });
  assert.ok(notice.confirm());
  Outbox.beginDirectDailyReport(db, 'group:456', '2026-09-01', ['private-fixture'], Date.now()).confirm();
}

test('receipt review: damaged terminal flags need review and survive cleanup', t => {
  const hash = 'a'.repeat(64), at = 1;
  const invalid = [
    ['reply-direct:bad', { at, state: 'failed' }],
    ['reply-direct:' + hash, { at, fingerprint: hash, state: 'sent', outcomes: ['sent', 'uncertain'] }],
    ['reply-direct:' + 'b'.repeat(64), { at, state: 'failed', fingerprint: hash, outcomes: [] }],
    ['reply-direct:' + 'c'.repeat(64), { at, nonce: randomUUID(), report: hash, fingerprint: hash, state: 'sent' }],
    ['reply-direct:' + 'd'.repeat(64), { at: -1, fingerprint: hash, state: 'sent', outcomes: ['sent'] }],
    ['life-direct:life-notice:' + hash, { at, sent: 1, fingerprint: hash }],
    ['life-direct:life-notice:' + 'b'.repeat(64), { at, sent: true, fingerprint: 'private-fixture' }],
    ['life-direct:bad', { at, sent: true, fingerprint: hash }]
  ];
  const f = recoverySet(t, ({ db }) => {
    for (const [k, row] of invalid) db.run('INSERT INTO meta(key,value) VALUES (?,?)', k, JSON.stringify(row));
  });
  const { exit, report } = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(exit, 3);
  assert.equal(report.unconfirmedDirectReplies, 5);
  assert.equal(report.unconfirmedLifeNotices, 3);
  assert.ok(report.restoreReview.reviewRequired);
  assert.doesNotMatch(JSON.stringify(report), /life-direct|reply-direct|private-fixture|aaaaaaa/);
  const db = openDatabase({ file: ':memory:' });
  try {
    for (const [k, row] of invalid) db.run('INSERT INTO meta(key,value) VALUES (?,?)', k, JSON.stringify(row));
    const stats = Outbox.localUpdateStats(db);
    assert.equal(stats.unconfirmedDirectReplies, report.unconfirmedDirectReplies);
    assert.equal(stats.unconfirmedLifeNotices, report.unconfirmedLifeNotices);
    pruneDatabase(db);
    assert.equal(db.get("SELECT COUNT(*) n FROM meta WHERE key GLOB '*-direct:*'").n, invalid.length);
  } finally { db.close(); }
});

test('receipt review: valid historical shapes still settle and expire, including daily reports', t => {
  const legacy = db => {
    const at = 1, fingerprint = 'a'.repeat(64), report = 'b'.repeat(64);
    const save = (key, row) => db.run('INSERT INTO meta(key,value) VALUES (?,?)', key, JSON.stringify(row));
    save('reply-direct:' + fingerprint, { at, fingerprint, state: 'failed', outcomes: ['failed'] });
    save('reply-direct:' + report, { at, fingerprint, state: 'sent', report, nonce: randomUUID() });
    save('life-direct:life-notice:' + fingerprint, { at, fingerprint, sent: true });
  };
  const f = recoverySet(t, ({ db }) => legacy(db));
  assert.equal(runRecoveryCli(f, '--check-state', f.state).exit, 0);
  const db = openDatabase({ file: ':memory:' });
  try {
    legacy(db);
    pruneDatabase(db);
    assert.equal(db.get("SELECT COUNT(*) n FROM meta WHERE key GLOB '*-direct:*'").n, 0);
  } finally { db.close(); }
});

test('receipt review: moving complete receipts between identities is detected before retention', t => {
  const f = recoverySet(t, ({ db }) => {
    settledDirectEvidence(db);
    for (const prefix of ['reply-direct:', 'life-direct:life-notice:']) {
      const { key } = db.get("SELECT key FROM meta WHERE key GLOB ? AND json_extract(value,'$.report') IS NULL", prefix + '*');
      db.run('UPDATE meta SET key=? WHERE key=?', prefix + 'd'.repeat(64), key);
    }
    pruneDatabase(db, { now: Date.now() + 40 * 86400000 });
  });
  const result = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(result.exit, 3);
  assert.equal(result.report.unconfirmedDirectReplies, 1);
  assert.equal(result.report.unconfirmedLifeNotices, 1);
});

test('receipt review: an intact queued notice is safe for combined review', t => {
  const f = recoverySet(t, ({ box, key }) => {
    const batch = Outbox.lifeNoticeBatch('life-push-github', 'fixture');
    const parts = ['private-', 'fixture'].map(text => ({ text, transport: 'ws', lifeNotice: 'life-push-github', guardId: 'd'.repeat(64) }));
    box.prepareBatch({ key, kind: 'notice', dedupeKey: batch, parts }).close();
  });
  const result = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(result.report.restoreReview.invalidLifeBatches, 0);
  assert.equal(result.exit, 0);
});

test('receipt review: altered but well-shaped text, daily and life outcomes do not settle', t => {
  const f = recoverySet(t, ({ db }) => {
    settledDirectEvidence(db);
    db.run("UPDATE meta SET value=json_set(value,'$.at',1) WHERE key GLOB 'reply-direct:*' OR key GLOB 'life-direct:*'");
    assert.ok(new DirectReplyLog(db).lookup('reply:private:123:fixture-confirmed', 'c'.repeat(64), 2).conflict);
    assert.equal(Outbox.dailyReportReceipt(db, 'group:456', '2026-09-01').state, 'conflict');
    assert.equal(Outbox.beginLifeNotice(db, { key: 'private:123', text: 'private-fixture',
      batch: 'life-notice:' + 'c'.repeat(64), direct: true }).state, 'uncertain');
    pruneDatabase(db);
  });
  const { report, exit } = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(exit, 3);
  assert.equal(report.unconfirmedLifeNotices, 1);
  assert.equal(report.unconfirmedDirectReplies, 3);
});

test('receipt review: confirmed queue and direct receipts for one identity retain both sides', t => {
  const f = recoverySet(t, ({ db, box }) => {
    settledDirectEvidence(db);
    for (const batch of ['reply:private:123:fixture-confirmed', 'dailyReport-send:group:456:2026-09-01']) {
      const key = batch.startsWith('reply:') ? 'private:123' : 'group:456';
      const row = box.enqueue({ key, kind: 'text', payload: { batch, text: 'fixture' }, dedupeKey: batch + '#0' });
      db.run("UPDATE outbox SET state='sent' WHERE id=?", row.id);
    }
    pruneDatabase(db, { now: Date.now() + 40 * 86400000 });
    assert.equal(db.get("SELECT COUNT(*) n FROM outbox WHERE state='sent'").n, 2);
  });
  const { report, exit } = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(exit, 3);
  assert.equal(report.unconfirmedDirectReplies, 2);
  assert.equal(report.unconfirmedLifeNotices, 0);
});

test('receipt review: a damaged pending notice cannot pass combined restore checks', t => {
  const f = recoverySet(t, ({ box, db, key }) => {
    const batch = 'life-notice:' + 'c'.repeat(64);
    const parts = ['private-', 'fixture'].map(text => ({ text, transport: 'ws', lifeNotice: 'life-brief-morning', guardId: 'd'.repeat(64) }));
    box.prepareBatch({ key, kind: 'notice', dedupeKey: batch, parts }).close();
    db.run('DELETE FROM outbox WHERE dedupe_key=?', batch + '#1');
  });
  const result = runRecoveryCli(f, '--check-state', f.state);
  assert.equal(result.exit, 3);
  assert.equal(result.report.restoreReview.invalidLifeBatches, 1);
  assert.equal(runRecoveryCli(f).exit, 0);
});

test('recovery set: queued messages, explicit refusals and settled direct receipts are not unknown effects', t => {
  const f = recoverySet(t, ({ db }) => {
    db.run("INSERT INTO events(direction,key,payload_json,created_at,error) VALUES ('in','fixture','{}',1,'inbox:retry')");
    db.run("INSERT INTO events(direction,key,payload_json,created_at,processed_at,error) VALUES ('in','fixture','{}',1,2,'inbox:rejected')");
    db.run("INSERT INTO outbox(key,kind,dedupe_key,payload_json,state,created_at,updated_at) VALUES ('fixture','text','reply:a','{}','pending',1,1)");
    settledDirectEvidence(db);
  });
  const result = f.check();
  assert.equal(result.openInbound, 1);
  assert.equal(result.rejectedInbound, 1);
  assert.equal(result.pendingOutbound, 3);
  assert.equal(result.restoreReview.dispatchingInbound, 0);
  assert.equal(result.restoreReview.reviewRequired, false);
  assert.equal(result.receiptReviewRequired, true);
});

test('recovery set: count legacy, orphan and unversioned evidence without presenting it as verified', t => {
  const f = recoverySet(t, ({ db, sessions, chat, key, reminder, box }) => {
    delete sessions.deliveryEpochs;
    delete sessions.sessionMapRevision;
    delete sessions.resetRevision;
    delete chat.resetRevision;
    db.run("DELETE FROM meta WHERE key IN ('session-map-revision','chat-reset-checkpoint')");
    db.run('DELETE FROM outbox');
    box.enqueue({ key, kind: 'text', dedupeKey: 'reminder:' + reminder.id, payload: { text: reminder.text } });
    box.enqueue({ key, kind: 'reminder', payload: { text: 'unbound' } });
  });
  const first = f.check();
  assert.equal(first.restoreReview.sessions.mapping, 'unversioned');
  assert.equal(first.restoreReview.sessions.reset, 'none');
  assert.equal(first.restoreReview.reminders.legacyParts, 1);
  assert.equal(first.restoreReview.reminders.unmatchedParts, 1);
  assert.equal(first.restoreReview.reviewRequired, true);
  assert.equal(first.openReminderParts, 2);
  fs.unlinkSync(f.fileOf('chat'));
  assert.equal(f.check().restoreReview.sessions.conversations, 'missing');
});

test('daily snapshot inspection: validates offline origin, counts unfinished work, never opens the source or prints rows', () => {
  const dir = tmpDir('offline-check');
  const backups = path.join(dir, 'snapshots');
  const source = path.resolve(dir, 'original.db');
  const now = Date.UTC(2026, 2, 8);
  try {
    const db = openDatabase({ file: source });
    const dbPath = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
    let file;
    try {
      db.run("INSERT INTO events(direction,key,payload_json,created_at) VALUES ('in','fixture','{}',1)");
      db.run("INSERT INTO events(direction,key,payload_json,created_at,processed_at,error) VALUES ('in','fixture','{}',1,2,'inbox:uncertain')");
      db.run("INSERT INTO events(direction,key,payload_json,created_at,processed_at,error) VALUES ('in','fixture','{}',1,2,'inbox:rejected')");
      for (const [state,kind] of [['pending','reminder'],['sending','text'],['uncertain','text'],['sent','reminder']]) {
        db.run("INSERT INTO outbox(key,kind,payload_json,state,created_at,updated_at) VALUES ('fixture',?,'{}',?,1,1)", kind, state);
      }
      // A legacy running job without a claim receipt needs review. Queued and cancelled jobs do not.
      db.run("INSERT INTO jobs(type,state,run_after,created_at,updated_at) VALUES " +
        "('fixture','pending',1,1,1), ('fixture','running',1,1,1), ('fixture','cancelled',1,1,1)");
      db.run("INSERT INTO meta(key,value) VALUES ('outbox-read:fixture','private-payload'), ('outbox-history:fixture','private-proof'), ('life-direct:broken','unreadable'), ('pending-chat-reset','{}')");
      file = dailyBackup(db, backups, { now, reserve });
    } finally { db.close(); }
    fs.unlinkSync(source);
    const bytes = fs.readFileSync(file);
    const entries = fs.readdirSync(backups);
    const result = inspectDailySnapshot(file, dbPath);
    assert.deepEqual(result, {
      schemaVersion: SCHEMA_VERSION, snapshotDayUtc: '2026-03-08', receiptReviewRequired: true,
      pendingOutbound: 1, sendingOutbound: 1, uncertainOutbound: 1, openReminderParts: 1,
      openInbound: 1, uncertainInbound: 1, rejectedInbound: 1, openJobs: 2, pendingJobSettlements: 0, invalidJobSettlements: 0, stoppedJobSettlements: 0, unconfirmedRunningJobs: 1,
      conflictingReceipts: 0,
      unconfirmedDirectReplies: 0, unconfirmedLifeNotices: 1, unconfirmedDirectReminders: 0, pendingHistoryUpdates: 1, pendingReadUpdates: 1, pendingSessionReset: true
    });
    assert.equal(fs.existsSync(source), false);
    assert.equal(JSON.stringify(result).includes('fixture'), false);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(backups), entries);
    assert.throws(() => inspectDailySnapshot(file, path.resolve(dir, 'different.db')), /source/i);
    assert.throws(() => inspectDailySnapshot(file, 'relative.db'), /absolute/i);
    const legacy = file.replace(/-[a-f0-9]{32}\.db$/, '.db');
    fs.copyFileSync(file, legacy);
    assert.throws(() => inspectDailySnapshot(legacy, dbPath), /daily/i);
    fs.writeFileSync(file + '-shm', '', { flag: 'wx' });
    assert.throws(() => inspectDailySnapshot(file, dbPath), /snapshot|sidecar/i);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshots: a WAL-mode database without sidecars is rejected before SQLite can create any', () => {
  const dir = tmpDir('wal-restore');
  const file = path.join(dir, 'source.db');
  try {
    const db = openDatabase({ file });
    db.close();
    const before = fs.readdirSync(dir);
    assert.equal(fs.readFileSync(file)[18], 2);
    assert.throws(() => verifySnapshot(file), /standalone|journal/i);
    assert.deepEqual(fs.readdirSync(dir), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function usageFixture(t, kinds = []) {
  const f = recoverySet(t, ({ db, key, state }) => {
    const store = new BudgetStore({ db });
    const ledger = createTokenLedger({ file: path.join(state, 'token-usage.jsonl'), resolveKey: () => key,
      onSample: sample => {
        const kind = kinds[sample.turn - 1];
        if (kind === 'missing' || (kind === 'replace' && sample.seq > 1)) return false;
        const saved = store.record({ ...sample, at: sample.t, tokensIn: kind === 'conflict' ? 660 : sample.buckets.cacheMiss,
          tokensOut: sample.buckets.output, replaceSample: true });
        return (kind === 'replace' || kind === 'saved') && saved;
      } });
    kinds.forEach((kind, i) => {
      for (const seq of kind === 'replace' ? [1, 2] : [1]) {
        const event = { type: 'assistant/message', seq, time: Date.UTC(2026, 6, 1) + seq,
          data: { turn: i + 1, step: 0, usage: { inputTokens: 120 * seq, outputTokens: 5 } } };
        assert.ok(ledger.ingestEvent({ sessionId: 'private-fixture', event }));
      }
    });
  });
  f.usage = path.join(f.state, 'token-usage.jsonl');
  f.review = () => runRecoveryCli(f, '--check-state', f.state);
  return f;
}

test('usage restore: pending charges require review before and after compaction, even with a lost acknowledgement', t => {
  const f = usageFixture(t, ['missing', 'matched', 'replace', 'conflict']);
  for (const compact of [false, true]) {
    if (compact) assert.ok(createTokenLedger({ file: f.usage }).compact());
    const original = () => [fs.readFileSync(f.usage), fs.readFileSync(f.file)];
    const before = original();
    const result = f.review();
    assert.equal(result.exit, 3);
    assert.match(result.notes.join(' '), /用量/);
    const u = result.report.restoreReview.usage;
    assert.equal(u.journal, 'loaded');
    assert.equal(u.storedSteps, 3);
    assert.equal(u.pendingBudget, 4);
    assert.deepEqual([u.missingCharges, u.matched, u.replacements, u.conflicts], [1, 1, 1, 1]);
    assert.equal(u.invalidBudget + u.droppedLines, 0);
    assert.deepEqual(original(), before);
    assert.ok(!JSON.stringify(result).includes(f.key));
  }
  for (const args of [[], ['--share-state', f.state]]) {
    const result = runRecoveryCli(f, ...args);
    assert.equal(result.exit, 0);
    assert.equal(result.report.restoreReview, undefined);
  }
});

test('usage restore: malformed acknowledgements and partial rows cannot clear pending charges', t => {
  const f = usageFixture(t, ['missing']);
  const row = JSON.parse(fs.readFileSync(f.usage, 'utf8'));
  const invalid = [{ ...row, k: 'budget-pending', budget: 'saved' },
    { ...row, budget: 'saved', b: null }, { ...row, budget: { ...row.budget, previous: {} } }];
  fs.appendFileSync(f.usage, invalid.map(r => JSON.stringify(r) + '\n').join('') + '{"k":');
  const result = f.review();
  assert.equal(result.exit, 3);
  const u = result.report.restoreReview.usage;
  assert.deepEqual([u.invalidBudget, u.droppedLines, u.pendingBudget, u.missingCharges], [3, 1, 1, 1]);
  let calls = 0;
  const loaded = createTokenLedger({ file: f.usage, onSample: () => { calls++; return true; } });
  assert.equal(calls, 0);
  assert.equal(loaded.stats().invalidBudget, 3);
  assert.equal(loaded.stats().pendingBudget, 1);
  assert.equal(loaded.compact(), false);
  assert.equal(loaded.reset(), false);
});

test('usage restore: distinguish first use, reset, missing history and unsafe files', t => {
  const fresh = usageFixture(t);
  assert.equal(fresh.review().exit, 0);
  assert.equal(fresh.check().restoreReview.usage.journal, 'missing');
  const f = usageFixture(t, ['saved']);
  assert.equal(f.review().exit, 0);
  assert.ok(createTokenLedger({ file: f.usage }).reset());
  assert.equal(f.review().exit, 0);
  assert.equal(f.check().restoreReview.usage.journal, 'empty');
  fs.unlinkSync(f.usage);
  assert.equal(f.review().exit, 3);
  assert.equal(f.check().restoreReview.usage.journal, 'missing');
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (name, ...args) => name === f.usage
    ? { isFile: () => true, nlink: 2n, size: 2n } : original(name, ...args));
  assert.equal(f.review().exit, 3);
  assert.equal(f.check().restoreReview.usage.journal, 'unavailable');
});

test('usage restore: a successful repair retires its pending entry without another write during preflight', t => {
  const f = usageFixture(t, ['matched']);
  assert.equal(f.review().exit, 3);
  const repaired = createTokenLedger({ file: f.usage, onSample: () => true });
  assert.equal(repaired.stats().pendingBudget, 0);
  const before = fs.readFileSync(f.usage);
  assert.equal(f.review().exit, 0);
  assert.equal(f.check().restoreReview.usage.pendingBudget, 0);
  assert.deepEqual(fs.readFileSync(f.usage), before);
});

test('usage restore: a newer receipt cannot certify an older database snapshot', t => {
  for (const kind of ['missing', 'conflict']) {
    const f = usageFixture(t, [kind]);
    const ledger = createTokenLedger({ file: f.usage, onSample: () => true });
    assert.equal(ledger.stats().pendingBudget, 0);
    const result = f.review();
    assert.equal(result.exit, 3);
    const u = result.report.restoreReview.usage;
    assert.equal(u.pendingBudget, 0);
    assert.equal(u.unverifiedReceipts, 1);
    assert.equal(u.invalidBudget, 0);
  }
});

test('usage restore: the last correction and quoted retry compare the same input buckets as live writes', t => {
  let target;
  const f = recoverySet(t, ({ db, key, state }) => {
    target = path.join(state, 'token-usage.jsonl');
    const store = new BudgetStore({ db });
    const ledger = createTokenLedger({ file: target, resolveKey: () => key,
      onSample: sample => sample.seq > 1 && store.recordSample(sample) });
    for (const seq of [1, 2]) {
      const event = { type: 'assistant/message', seq, time: Date.UTC(2026, 7, 1) + seq,
        data: { turn: 2, step: 0, usage: { cacheHit: 75, cacheMiss: 88, cacheWrite: 8, output: 30, reasoning: 2 } } };
      assert.ok(ledger.ingestEvent({ sessionId: 'private-fixture', event }));
    }
    assert.equal(ledger.stats().pendingBudget, 0);
    assert.equal(store.usageSince(0).tokens, 201);
  });
  const before = fs.readFileSync(target, 'utf8');
  const check = () => runRecoveryCli(f, '--check-state', f.state);
  assert.equal(check().exit, 0);
  assert.equal(check().report.restoreReview.usage.confirmedReceipts, 1);
  const rows = before.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows[1].budget, 'saved');
  rows[1].b.cacheHit++;
  fs.writeFileSync(target, rows.map(r => JSON.stringify(r) + '\n').join(''));
  assert.equal(check().exit, 3);
  assert.equal(check().report.restoreReview.usage.unverifiedReceipts, 1);
});

test('usage restore: a stale correction cannot displace a newer pending sample', t => {
  const f = usageFixture(t, ['missing']);
  const first = JSON.parse(fs.readFileSync(f.usage, 'utf8'));
  const newer = { ...first, seq: first.seq + 1, b: { ...first.b, output: 44 } };
  fs.appendFileSync(f.usage, JSON.stringify(newer) + '\n' + JSON.stringify({ ...first, budget: 'saved' }) + '\n');
  const u = f.check().restoreReview.usage;
  assert.equal(u.invalidBudget, 1);
  assert.equal(u.pendingBudget, 1);
  const ledger = createTokenLedger({ file: f.usage });
  assert.equal(ledger.stats().invalidBudget, 1);
  assert.equal(ledger.stats().pendingBudget, 1);
  assert.equal(ledger.reset(), false);
});
