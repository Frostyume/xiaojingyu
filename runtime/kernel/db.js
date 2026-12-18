// SQLite 薄适配层。
//
// 业务只依赖这里导出的接口，不直接 import 'node:sqlite'：Node 升级如果改了实验 API，
// 只需要替换本文件（或切到 better-sqlite3），表结构与调用方不动。
//
// 约定：
//   · 所有时间都是毫秒时间戳（INTEGER）；
//   · 所有 JSON 列都存 TEXT，由调用方显式 stringify/parse（便于离线排查）；
//   · 写操作尽量走 transaction()，避免半条记录。

import fs from 'node:fs';
import { parseManagedSnapshotName, writePrivateFile } from './state-acl.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { JobQueue } from './jobs.js';
import { Outbox, directReminderMarker, settledDirectReminderSql } from './outbox.js';

export const SCHEMA_VERSION = 4;

const MIGRATIONS = [
  {
    version: 1,
    note: 'initial: events/outbox/jobs/memory/relationships/usage_ledger',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY,
          direction TEXT NOT NULL,              -- in / out
          key TEXT NOT NULL,
          kind TEXT,
          message_id TEXT,
          seq INTEGER,
          payload_json TEXT NOT NULL,
          dedupe_key TEXT UNIQUE,
          created_at INTEGER NOT NULL,
          processed_at INTEGER,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
        CREATE INDEX IF NOT EXISTS idx_events_unprocessed ON events(direction, processed_at, created_at);

        CREATE TABLE IF NOT EXISTS outbox (
          id INTEGER PRIMARY KEY,
          key TEXT NOT NULL,
          kind TEXT NOT NULL,                   -- text/reply/media/voice/reminder/notice
          payload_json TEXT NOT NULL,
          dedupe_key TEXT UNIQUE,
          state TEXT NOT NULL,                  -- pending/sending/sent/failed/dead/uncertain
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER,
          locked_until INTEGER,
          last_error TEXT,
          result_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          sent_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(state, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_outbox_key ON outbox(key, created_at);

        CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY,
          type TEXT NOT NULL,
          job_key TEXT,
          payload_json TEXT,
          dedupe_key TEXT UNIQUE,
          state TEXT NOT NULL,                  -- pending/running/done/failed/dead/cancelled
          run_after INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          locked_until INTEGER,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(state, run_after);
        CREATE INDEX IF NOT EXISTS idx_jobs_type ON jobs(type, state);

        CREATE TABLE IF NOT EXISTS memory_facts (
          id INTEGER PRIMARY KEY,
          scope TEXT NOT NULL,                  -- global/group/member
          owner_key TEXT,
          topic TEXT,
          fact TEXT NOT NULL,
          source TEXT,
          confidence REAL NOT NULL DEFAULT 0.7,
          weight REAL NOT NULL DEFAULT 1,
          last_seen_at INTEGER,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_facts(scope, owner_key);

        CREATE TABLE IF NOT EXISTS member_relationships (
          key TEXT NOT NULL,
          user_id TEXT NOT NULL,
          familiarity REAL NOT NULL DEFAULT 0,
          affinity REAL NOT NULL DEFAULT 0,
          trust REAL NOT NULL DEFAULT 0,
          last_interaction_at INTEGER,
          note TEXT,
          updated_at INTEGER,
          PRIMARY KEY (key, user_id)
        );

        CREATE TABLE IF NOT EXISTS usage_ledger (
          id INTEGER PRIMARY KEY,
          key TEXT,
          session_id TEXT,
          turn INTEGER,
          step INTEGER,
          model TEXT,
          provider TEXT,
          tokens_in INTEGER,
          tokens_out INTEGER,
          cost REAL,
          tier TEXT,
          dedupe_key TEXT UNIQUE,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_created ON usage_ledger(created_at);
        CREATE INDEX IF NOT EXISTS idx_ledger_key ON usage_ledger(key, created_at);
      `);
    }
  },
  {
    version: 2,
    note: 'session_map + memory FTS (trigram)',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_map (
          key TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          policy_json TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_session_map_sid ON session_map(session_id);
      `);
      // 迁移记录丢失后重跑 v2 时，列可能已存在；显式检查，保证迁移可重入。
      const columns = db.all('PRAGMA table_info(memory_facts)').map((c) => String(c.name));
      if (!columns.includes('fact_hash')) db.exec('ALTER TABLE memory_facts ADD COLUMN fact_hash TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_hash ON memory_facts(fact_hash)');
      // trigram：中文按 3 字符切片，能搜「天气和」这类子串；2 字查询由应用层 LIKE 兜底。
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          fact, topic, scope UNINDEXED, owner_key UNINDEXED, tokenize='trigram'
        );
      `);
    }
  },
  {
    version: 3,
    note: 'relationship v2: four axes + stages + events/daily',
    up(db) {
      const addColumn = (table, column, definition) => {
        const columns = db.all(`PRAGMA table_info(${table})`).map((c) => String(c.name));
        if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      };
      addColumn('member_relationships', 'affection', 'REAL NOT NULL DEFAULT 8');
      addColumn('member_relationships', 'rapport', 'REAL NOT NULL DEFAULT 0');
      addColumn('member_relationships', 'bond', 'REAL NOT NULL DEFAULT 0');
      addColumn('member_relationships', 'stage', 'INTEGER NOT NULL DEFAULT 0');
      addColumn('member_relationships', 'stage_changed_at', 'INTEGER');
      addColumn('member_relationships', 'stage_hold_until', 'INTEGER');
      addColumn('member_relationships', 'interaction_count', 'INTEGER NOT NULL DEFAULT 0');
      addColumn('member_relationships', 'last_delta_json', 'TEXT');
      addColumn('member_relationships', 'daily_json', 'TEXT');
      addColumn('member_relationships', 'flags_json', 'TEXT');
      // v2 的 familiarity/trust 是 0~1；迁移到 0~100（只转换看起来仍是旧尺度的行）。
      db.exec(`
        UPDATE member_relationships
        SET affection = MIN(100, MAX(0, affinity * 100)),
            familiarity = MIN(100, MAX(0, familiarity * 100)),
            trust = MIN(100, MAX(0, trust * 100))
        WHERE familiarity <= 1 AND trust <= 1
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS relationship_events (
          id INTEGER PRIMARY KEY,
          key TEXT NOT NULL,
          user_id TEXT NOT NULL,
          type TEXT NOT NULL,
          reason TEXT,
          affection_delta REAL NOT NULL DEFAULT 0,
          trust_delta REAL NOT NULL DEFAULT 0,
          familiarity_delta REAL NOT NULL DEFAULT 0,
          rapport_delta REAL NOT NULL DEFAULT 0,
          bond_delta REAL NOT NULL DEFAULT 0,
          context_json TEXT,
          source_message_id TEXT,
          dedupe_key TEXT UNIQUE,
          created_at INTEGER NOT NULL,
          day_key TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rel_events_member ON relationship_events(key, user_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_rel_events_day ON relationship_events(day_key);

        CREATE TABLE IF NOT EXISTS relationship_daily (
          key TEXT NOT NULL,
          user_id TEXT NOT NULL,
          day_key TEXT NOT NULL,
          affection_delta REAL NOT NULL DEFAULT 0,
          trust_delta REAL NOT NULL DEFAULT 0,
          familiarity_delta REAL NOT NULL DEFAULT 0,
          rapport_delta REAL NOT NULL DEFAULT 0,
          interactions INTEGER NOT NULL DEFAULT 0,
          stage_end INTEGER,
          bond_end REAL,
          PRIMARY KEY (key, user_id, day_key)
        );
        CREATE INDEX IF NOT EXISTS idx_rel_daily_day ON relationship_daily(day_key);
      `);
    }
  },
  {
    version: 4,
    note: 'recalibrate legacy relationship rows (v2 0.5 → 50 inflation)',
    up(db) {
      const now = Date.now();
      // v3 从旧模型迁移时把“中性 0.5”换成了 50 分，导致老成员一上来就是熟人/眼熟。
      // 只重算“从未被新模型观察过、没有事件、且数值看起来像旧迁移值”的行；
      // 主人/手动设置的高数值行保持不动。
      db.exec(`
        UPDATE member_relationships
        SET affection = 8,
            trust = 5,
            familiarity = 0,
            rapport = 0,
            bond = 4.85,
            stage = 0,
            stage_changed_at = ${now},
            stage_hold_until = ${now + 24 * 3600 * 1000},
            updated_at = ${now}
        WHERE interaction_count = 0
          AND affection BETWEEN 40 AND 85
          AND familiarity <= 20
          AND trust <= 5
          AND NOT EXISTS (
            SELECT 1 FROM relationship_events e
            WHERE e.key = member_relationships.key AND e.user_id = member_relationships.user_id
          )
          AND NOT (affection >= 90 AND trust >= 90 AND familiarity >= 90)
      `);
      // 旧列 affinity 之前被新写入逻辑误写成 0~100；统一恢复成 0~1，避免以后误读。
      db.exec('UPDATE member_relationships SET affinity = affinity / 100.0 WHERE affinity > 1');
    }
  },

];

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function quoteSqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export class Db {
  constructor(database, { file, readonly = false } = {}) {
    this.raw = database;
    this.file = file;
    this.readonly = readonly;
  }

  exec(sql) {
    return this.raw.exec(sql);
  }

  prepare(sql) {
    return this.raw.prepare(sql);
  }

  run(sql, ...params) {
    return this.raw.prepare(sql).run(...params);
  }

  get(sql, ...params) {
    return this.raw.prepare(sql).get(...params);
  }

  all(sql, ...params) {
    return this.raw.prepare(sql).all(...params);
  }

  transaction(fn) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.raw.exec('ROLLBACK'); } catch { /* 已回滚/未开启 */ }
      throw error;
    }
  }

  /**
   * 在线备份（VACUUM INTO）。WAL 模式下比直接 copy 文件安全：包含尚未 checkpoint 的页。
   * 返回写出的文件路径；同秒重名时追加随机后缀。
   */
  backupTo(dir, prefix = 'bridge', { now = Date.now(), reserve = writePrivateFile, priorVersions = null } = {}) {
    if (!/^[a-z0-9_-]+$/i.test(prefix)) throw new Error('Invalid backup name');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid backup directory');
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const stem = prefix + '-' + stamp + '-' + crypto.randomBytes(8).toString('hex');
    let target = path.join(dir, stem + '.db');
    const tmp = target + '.part';
    reserve(tmp, '');
    try {
      const version = snapshotVersion(this.raw);
      this.raw.exec(`VACUUM INTO ${quoteSqlString(tmp)}`);
      const stampBefore = snapshotFileStamp(tmp);
      checkSnapshot(tmp, version, priorVersions);
      if (/^bridge-(daily|migration)-[a-f0-9]{16}$/.test(prefix)) {
        target = path.join(dir, stem + '-' + snapshotChecksum(tmp, stem) + '.db');
      }
      if (!stampBefore || stampBefore !== snapshotFileStamp(tmp)) throw new Error('Snapshot changed before publication');
      fs.renameSync(tmp, target);
      return target;
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  stats() {
    const pageCount = this.get('PRAGMA page_count')?.page_count ?? 0;
    const pageSize = this.get('PRAGMA page_size')?.page_size ?? 0;
    const journal = this.get('PRAGMA journal_mode')?.journal_mode ?? 'unknown';
    return { file: this.file, bytes: pageCount * pageSize, journalMode: journal };
  }

  close() {
    try { this.raw.close(); } catch { /* 关闭失败不阻断退出 */ }
  }
}

function hasMigrationTable(raw) {
  return Boolean(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get());
}

function snapshotVersion(raw) {
  return hasMigrationTable(raw) ? raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v : null;
}

// Several deployments can share a backup directory. Bind reuse and retention
// to the database location and its first migration, never to a date alone.
// Keep unsuffixed legacy snapshots outside automatic reuse and deletion.
const volatileScopes = new WeakMap();
function snapshotScope(db) {
  const file = db.get("SELECT file FROM pragma_database_list WHERE name='main'")?.file;
  if (!file) {
    if (!volatileScopes.has(db)) volatileScopes.set(db, crypto.randomBytes(8).toString('hex'));
    return volatileScopes.get(db);
  }
  const first = hasMigrationTable(db.raw)
    ? db.get('SELECT applied_at FROM schema_migrations WHERE version=1')?.applied_at : null;
  return sourceScope(file, first);
}

function sourceScope(file, first) {
  return crypto.createHash('sha256').update(JSON.stringify([path.resolve(file), first ?? null]))
    .digest('hex').slice(0, 16);
}

function appliedVersions(db) {
  if (!hasMigrationTable(db.raw)) return new Set();
  return new Set(db.all('SELECT version FROM schema_migrations').map((row) => Number(row.version)));
}

/**
 * 打开数据库并跑迁移。
 *
 * 迁移前默认做一次在线备份（backupDir 为空则跳过）；备份失败阻断升级。
 */
export function openDatabase({
  file,
  backupDir = '',
  backupKeepDays = 7,
  reserve = writePrivateFile,
  readonly = false,
  migrate = true,
  now = () => Date.now(),
  logger = () => {}
} = {}) {
  if (!file) throw new Error('openDatabase 需要 file');
  if (!readonly && file !== ':memory:') ensureDir(file);
  const db = new DatabaseSync(file, { readOnly: readonly });
  const wrapped = new Db(db, { file, readonly });

  // busy_timeout 必须最先设置：启动瞬间 MCP 工具进程也可能在读同一个库。
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* 老版本忽略 */ }
  if (readonly) return wrapped;
  try {
    // Inspect first. Both activating WAL and creating the migrations table mutate old files.
    const before = appliedVersions(wrapped);
    if ([...before].some(version => version > SCHEMA_VERSION)) {
      throw new Error('数据库版本高于当前程序支持范围，请使用匹配的版本或只读检查');
    }
    const pending = migrate ? MIGRATIONS.filter(m => !before.has(m.version)) : [];
    if (pending.length && backupDir && file !== ':memory:' && wrapped.get('SELECT 1 FROM sqlite_master LIMIT 1')) {
      try {
        wrapped.backupTo(backupDir, 'bridge-migration-' + snapshotScope(wrapped), { reserve, now: now(), priorVersions: before });
        logger('SQLite 迁移前备份已校验');
      } catch (cause) {
        throw new Error('SQLite 备份失败，已中止迁移', { cause });
      }
      try { pruneBackups(backupDir, backupKeepDays, now(), wrapped); } catch { logger('SQLite 旧备份清理失败'); }
    }

    try { db.exec('PRAGMA journal_mode = WAL'); } catch (error) { logger(`SQLite 无法开启 WAL：${error?.message ?? error}`); }
    try { db.exec('PRAGMA synchronous = NORMAL'); } catch {}
    try { db.exec('PRAGMA foreign_keys = ON'); } catch {}
    for (const migration of pending) {
      wrapped.transaction(() => {
        db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, note TEXT)');
        migration.up(wrapped);
        db.prepare('INSERT INTO schema_migrations(version, applied_at, note) VALUES (?, ?, ?)')
          .run(migration.version, now(), migration.note ?? '');
      });
      logger(`SQLite 迁移已应用：v${migration.version} ${migration.note ?? ''}`.trim());
    }
    return wrapped;
  } catch (error) {
    wrapped.close();
    throw error;
  }
}

// Derive the minimum schema from the same migrations used on a clean startup.
// Runtime modules may add columns or tables. Only require the baseline and the
// uniqueness guarantees relied on by INSERT OR IGNORE / ON CONFLICT.
const referenceSchemas = new Map();
function tableContract(raw, table) {
  const columns = raw.prepare('SELECT name, pk FROM pragma_table_info(?)').all(table)
    .map(row => JSON.stringify([row.name, row.pk]));
  const unique = raw.prepare('SELECT name FROM pragma_index_list(?) WHERE "unique"=1 AND partial=0').all(table)
    .map(({ name }) => JSON.stringify(raw.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(name).map(row => row.name)));
  return { columns, unique };
}

function referenceSchema(version) {
  if (referenceSchemas.has(version)) return referenceSchemas.get(version);
  const scratch = new Db(new DatabaseSync(':memory:'), { file: ':memory:' });
  try {
    scratch.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, note TEXT)');
    for (const step of MIGRATIONS) if (step.version <= version) step.up(scratch);
    const tables = scratch.all("SELECT name, type FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual') AND name NOT LIKE 'sqlite_%'");
    const schema = tables.map(({ name, type }) => ({ name, type, ...tableContract(scratch.raw, name) }));
    referenceSchemas.set(version, schema);
    return schema;
  } finally { scratch.close(); }
}

function verifyApplicationSchema(raw, version, priorVersions) {
  if (!Number.isSafeInteger(version) || version < 1 || version > SCHEMA_VERSION) throw new Error('Unsupported schema version');
  const versions = raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version);
  if (versions.some(v => !Number.isSafeInteger(v) || v < 0)) throw new Error('Invalid migration history');
  const steps = versions.filter(v => v !== 0);
  if (priorVersions) {
    // A pre-upgrade copy must preserve even a missing receipt that a rerunnable
    // migration is about to repair. Never count that copy as a clean restore point.
    if (versions.length !== priorVersions.size || versions.some(v => !priorVersions.has(v))) {
      throw new Error('Migration history mismatch');
    }
  } else if (steps.length !== version || steps.some((v, i) => v !== i + 1)) {
    throw new Error('Incomplete migration history');
  }
  const tables = new Map(raw.prepare("SELECT name, type FROM pragma_table_list WHERE schema='main'").all()
    .map(row => [row.name, row.type]));
  for (const expected of referenceSchema(version)) {
    if (tables.get(expected.name) !== expected.type) throw new Error('Missing schema table');
    const actual = tableContract(raw, expected.name);
    if (!expected.columns.every(column => actual.columns.includes(column))) throw new Error('Missing schema column or primary key');
    if (!expected.unique.every(index => actual.unique.includes(index))) throw new Error('Missing unique index');
  }
  if (raw.prepare('PRAGMA foreign_key_check').get()) throw new Error('Schema foreign key check failed');
}

// An archive must be a standalone SQLite image. Never reuse or prune a
// snapshot that may depend on a live journal, including an empty sidecar.
export function snapshotFileStamp(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || !stat.size) return '';
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) return '';
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
}

// Include the source scope, purpose, timestamp and nonce in the digest.
// This detects accidental substitution, not intentional forgery.
function snapshotChecksum(file, stem) {
  const hash = crypto.createHash('sha256').update(stem).update('\0');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      hash.update(buffer.subarray(0, size));
    }
    return hash.digest('hex').slice(0, 32);
  } finally { fs.closeSync(fd); }
}

export function verifySnapshot(file, expectedVersion = undefined) {
  return checkSnapshot(file, expectedVersion, null);
}

// VACUUM INTO produces a standalone rollback-mode image. Even a read-only
// connection to a WAL-mode file can create -shm or -wal next to the file.
function requireStandaloneImage(file) {
  const bytes = Buffer.alloc(2);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, bytes, 0, 2, 18) !== 2 || bytes[0] !== 1 || bytes[1] !== 1) {
      throw new Error('Expected a standalone SQLite snapshot');
    }
  } finally { fs.closeSync(fd); }
}

// A shared schema version does not mean a previous worker can interpret
// newer commands or recover their delivery proofs. Count historical rows
// too, from one read snapshot, without returning their contents.
export function legacyRollbackRisks(db) {
  const { commitments, deliveries, protectedEvents, privateRecords } = db.get(`
    SELECT
      (SELECT COUNT(*) FROM jobs WHERE type='commitment.check') AS commitments,
      (SELECT COUNT(*) FROM outbox WHERE kind IN ('commitment','commitment-reply')) AS deliveries,
      (SELECT COUNT(*) FROM events WHERE CASE
         WHEN payload_json IS NULL OR payload_json='' THEN 0
         WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pairedInbox') IS NOT NULL
         ELSE 1 END) AS protectedEvents,
      (SELECT COUNT(*) FROM meta WHERE key GLOB 'whale-*' OR key GLOB 'memory-question:*'
         OR key GLOB 'memory-seq:*') AS privateRecords
  `);
  const counts = { commitments, deliveries, protectedEvents, privateRecords };
  if (!Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Invalid rollback risk counts');
  }
  return counts;
}

// Offline preflight. The original database path is identity input only.
// Never open that path, migrate a file, or include individual rows in output.
export function inspectDailySnapshot(file, sourcePath, reviewShares = null) {
  const name = parseManagedSnapshotName(path.basename(file));
  if (name?.kind !== 'daily') throw new Error('Expected a checksummed daily snapshot');
  if (!sourcePath || !path.isAbsolute(sourcePath)) throw new Error('Expected an absolute source path');
  return checkSnapshot(file, SCHEMA_VERSION, null, copy => {
    const first = copy.prepare('SELECT applied_at FROM schema_migrations WHERE version=1').get()?.applied_at;
    if (!Number.isSafeInteger(first) || sourceScope(sourcePath, first) !== name.scope) {
      throw new Error('Snapshot source mismatch');
    }
    const count = sql => copy.prepare('SELECT COUNT(*) AS n FROM ' + sql).get().n;
    const evidenceDb = {
      all: (sql, ...params) => copy.prepare(sql).all(...params),
      get: (sql, ...params) => copy.prepare(sql).get(...params)
    };
    const settlements = JobQueue.settlementStats(evidenceDb);
    let shareReview;
    if (reviewShares) {
      const rows = copy.prepare("SELECT id, key, kind, dedupe_key, payload_json, state, locked_until, sent_at, result_json FROM outbox WHERE state IN ('pending','sending','uncertain') ORDER BY id");
      const batch = copy.prepare('SELECT id, key, kind, dedupe_key, payload_json, state, locked_until, sent_at, result_json FROM outbox WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY id');
      shareReview = reviewShares(rows.iterate(), (lower, upper) => batch.all(lower, upper),
        (sql, ...params) => copy.prepare(sql).all(...params));
    }
    return {
      ...(shareReview && { shareReview }),
      schemaVersion: SCHEMA_VERSION, snapshotDayUtc: name.date, receiptReviewRequired: true,
      pendingOutbound: count("outbox WHERE state='pending'"),
      sendingOutbound: count("outbox WHERE state='sending'"),
      uncertainOutbound: count("outbox WHERE state='uncertain'"),
      openReminderParts: count("outbox WHERE state IN ('pending','sending','uncertain') " +
        "AND (kind='reminder' OR dedupe_key GLOB 'reminder:*')"),
      openInbound: count("events WHERE direction='in' AND processed_at IS NULL"),
      uncertainInbound: count("events WHERE direction='in' AND error='inbox:uncertain'"),
      rejectedInbound: count("events WHERE direction='in' AND processed_at IS NOT NULL AND error='inbox:rejected'"),
      openJobs: count("jobs WHERE state IN ('pending','running')"),
      unconfirmedRunningJobs: settlements.unconfirmedRunning,
      pendingJobSettlements: settlements.pendingSettlements,
      invalidJobSettlements: settlements.invalidSettlements,
      stoppedJobSettlements: settlements.stoppedSettlements,
      ...Outbox.directEvidence(evidenceDb).stats,
      conflictingReceipts: Outbox.conflictingReceipts(evidenceDb).length,
      unconfirmedDirectReminders: count(`meta WHERE key GLOB 'reminder-direct:*' AND NOT (${settledDirectReminderSql})`),
      pendingHistoryUpdates: count("meta WHERE key GLOB 'outbox-history:*'"),
      pendingReadUpdates: count("meta WHERE key GLOB 'outbox-read:*' OR key GLOB 'outbox-reply:*'"),
      pendingSessionReset: count("meta WHERE key='pending-chat-reset'") > 0
    };
  });
}

function checkSnapshot(file, expectedVersion, priorVersions, inspect = null) {
  const before = snapshotFileStamp(file);
  if (!before) throw new Error('Invalid snapshot or active SQLite sidecar');
  const name = parseManagedSnapshotName(path.basename(file));
  requireStandaloneImage(file);
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    copy.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const rows = copy.prepare('PRAGMA quick_check').all();
    if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new Error('SQLite quick_check failed');
    const version = snapshotVersion(copy);
    // Only an explicitly unversioned source may produce an unversioned snapshot.
    if (version === null && expectedVersion !== null) throw new Error('Missing schema version');
    if (expectedVersion !== undefined && version !== expectedVersion) throw new Error('Schema version mismatch');
    // Legacy unversioned/v0 files are allowed only during explicit pre-migration capture.
    if (version !== null && !(version === 0 && expectedVersion === 0)) verifyApplicationSchema(copy, version, priorVersions);
    if (name && name.checksum !== snapshotChecksum(file, name.stem)) throw new Error('Snapshot checksum mismatch');
    const result = inspect ? inspect(copy) : version;
    if (before !== snapshotFileStamp(file)) throw new Error('Snapshot changed during verification');
    return result;
  } finally { copy.close(); }
}

// 仅管理本模块生成的名字。最近两份迁移快照、保留期内的日快照、近四周每周一份。
// 删除旧文件前必须有同类更新的可读副本。损坏文件和外来文件留给人工处理。
function ownedSnapshots(dir, kind, scope) {
  if (!fs.existsSync(dir)) return [];
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid backup directory');
  return fs.readdirSync(dir).filter(name => {
    const parsed = parseManagedSnapshotName(name);
    return parsed?.kind === kind && parsed.scope === scope;
  })
    .sort().reverse().map(name => path.join(dir, name));
}

export function pruneBackups(dir, keepDays, now = Date.now(), db) {
  if (!db) return 0; // No verified owner, no deletion.
  const scope = snapshotScope(db);
  const day = 86400000;
  let removed = 0;
  for (const kind of ['daily', 'migration']) {
    const weeks = new Set();
    let valid = 0;
    for (const file of ownedSnapshots(dir, kind, scope)) {
      const { date } = parseManagedSnapshotName(path.basename(file));
      const age = (now - Date.parse(date)) / day;
      if (age < 0 || !Number.isFinite(age)) continue;
      const week = Math.floor((Date.parse(date) / day + 3) / 7);
      const weekly = kind === 'daily' && weeks.size < 4 && !weeks.has(week) && age < 28;
      const keep = kind === 'migration' ? valid < 2 : !valid || age < Math.max(1, Number(keepDays) || 7) || weekly;
      if (keep && valid && !weekly && kind === 'daily') continue;
      try { verifySnapshot(file); } catch { continue; }
      valid++;
      if (weekly) weeks.add(week);
      if (!keep) { fs.unlinkSync(file); removed++; }
    }
  }
  return removed;
}

export function dailyBackup(db, dir, { now = Date.now(), keepDays = 7, reserve } = {}) {
  const date = new Date(now).toISOString().slice(0, 10);
  if (snapshotVersion(db.raw) !== SCHEMA_VERSION) throw new Error('Daily snapshot requires a current schema');
  const scope = snapshotScope(db);
  const prefix = 'bridge-daily-' + scope;
  for (const file of ownedSnapshots(dir, 'daily', scope)) {
    if (!path.basename(file).startsWith(prefix + '-' + date + 'T')) continue;
    try { verifySnapshot(file, SCHEMA_VERSION); return file; } catch {}
  }
  const target = db.backupTo(dir, prefix, { now, reserve });
  pruneBackups(dir, keepDays, now, db);
  return target;
}

/** 删除过期行；返回各表删除数量。用于 7×24 运行时的容量控制。 */
export function pruneDatabase(db, {
  retentionDays = 30, now = Date.now(), pendingReminderIds = null, reminderGraceMs = 6 * 3600000
} = {}) {
  const cutoff = now - Math.max(1, Number(retentionDays) || 30) * 24 * 3600 * 1000;
  // A stale list can resume delivery through the end of quiet hours plus
  // grace. Allow for a local clock change before the next quiet-hours end.
  const reminderCutoff = Math.min(cutoff, now - 26 * 3600000 - Math.max(60000, Number(reminderGraceMs) || 6 * 3600000));
  const out = {};
  out.events = db.run('DELETE FROM events WHERE created_at < ? AND (processed_at IS NOT NULL OR direction = ?)', cutoff, 'out').changes;
  // Age a segmented message as one unit. Earlier foreground receipts are
  // dependencies of any pending/uncertain tail, even before a deferred read
  // cursor exists. A late update starts a fresh retention period for the batch.
  const batchKey = "substr(dedupe_key, 1, instr(dedupe_key, '#') - 1)";
  // JSON can still be pending after SQLite committed a receipt. Keep both
  // legacy and segmented evidence if the reminder store cannot be read.
  const pendingKeys = Array.isArray(pendingReminderIds)
    ? JSON.stringify(pendingReminderIds.map(id => 'reminder:' + id)) : null;
  const reminderSettled = `(dedupe_key IS NULL OR dedupe_key NOT GLOB 'reminder:*' OR
    (max(created_at,updated_at) < ? AND ? IS NOT NULL AND (CASE WHEN instr(dedupe_key, '#') > 0 THEN ${batchKey} ELSE dedupe_key END)
      NOT IN (SELECT value FROM json_each(?))))`;
  out.outbox = db.transaction(() => {
    // Retire jobs and delivery evidence in the same commit. A surviving
    // retryable job still needs its receipts, even if a delete was ignored.
    // A dead job with an unreadable outcome still needs review. An explicit
    // acknowledgment starts the normal retention period at its updated_at.
    // Preserve the newest open delegation even after its scheduler has finished.
    // An unreadable latest entry requires review before deleting its only record.
    out.jobs = db.run("DELETE FROM jobs WHERE created_at < ? AND updated_at < ? AND state IN ('done','dead','cancelled') " +
      "AND NOT (type='commitment.check' AND id IN (SELECT MAX(id) FROM jobs WHERE type='commitment.check' GROUP BY job_key) " +
      "AND CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json,'$.commitment.status'),'') " +
      "NOT IN ('done','cancelled','expired','failed') ELSE 1 END) " +
      "AND NOT (state='dead' AND last_error IS ?) " +
      "AND NOT (type='reminder.due' AND state='cancelled' AND run_after >= ?) AND " + reminderSettled,
      cutoff, cutoff, JobQueue.reviewStopReason, reminderCutoff, reminderCutoff, pendingKeys, pendingKeys).changes;
    // Proposals may contain private goals. Remove expired requests and age out
    // consumed receipts using the normal retention period.
    db.run("DELETE FROM meta WHERE key GLOB 'whale-mail:*' AND CASE WHEN json_valid(value) THEN " +
      "CAST(json_extract(value,'$.until') AS INTEGER)<=? ELSE 0 END", now);
    db.run("DELETE FROM meta WHERE key GLOB 'whale-approval:*' AND CASE WHEN json_valid(value) THEN " +
      "(json_extract(value,'$.status')='pending' AND json_extract(value,'$.expiresAt')<=?) OR " +
      "(json_extract(value,'$.decidedAt')<? AND COALESCE(json_extract(value,'$.retainUntil'),0)<=?) ELSE 0 END", now, cutoff, now);
    // Memory checkpoints carry only a day/target hash and completion time.
    db.run("DELETE FROM meta WHERE key GLOB 'daily-memory:*' AND value<>'' AND value NOT GLOB '*[^0-9]*' AND CAST(value AS INTEGER)<?", cutoff);
    // Keep the delivery evidence until its originating job can no longer
    // resume, even when a deferred run outlives the normal receipt window.
    const retained = Outbox.retainedLifeBatches(db);
    // Preserve both the conflicting receipt and any related segments and
    // recovery cursor until the operator resolves the ambiguity.
    const conflicts = Outbox.conflictingReceipts(db);
    const protectedIds = JSON.stringify(conflicts.map(row => row.id));
    for (const { key } of conflicts) {
      if (key?.includes('#')) retained.add(key.slice(0, key.indexOf('#')));
    }
    const { removable } = Outbox.directEvidence(db, cutoff, retained);
    const retainedBatches = JSON.stringify([...retained]);
    if (removable.length) db.run('DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(removable));
    if (Array.isArray(pendingReminderIds)) {
      // A pre-dispatch cancellation may predate the due time by months.
      // Old markers have only a digest, so use their historical 120-day limit.
      const legacyHorizon = 120 * 86400000;
      db.run(`DELETE FROM meta WHERE key GLOB 'reminder-direct:*' AND CASE WHEN ${settledDirectReminderSql}
        THEN json_extract(value,'$.at') < ? AND (json_extract(value,'$.state')='sent' OR
          coalesce(json_extract(value,'$.dueAt'), json_extract(value,'$.at') + ?) < ?)
        ELSE 0 END AND key NOT IN (SELECT value FROM json_each(?))`,
        reminderCutoff, legacyHorizon, reminderCutoff, JSON.stringify(pendingReminderIds.map(directReminderMarker)));
    }
    // A permanently incomplete reply cannot settle an unread cursor. Remove
    // the old recovery marker only after the failed segment ages out.
    db.run(`DELETE FROM meta WHERE key GLOB 'outbox-reply:*' AND key IN (
      SELECT 'outbox-reply:' || ${batchKey} FROM outbox
      WHERE state IN ('dead', 'cancelled') AND updated_at < ? AND dedupe_key GLOB 'reply:*#*'
        AND ${batchKey} NOT IN (SELECT value FROM json_each(?)))`, cutoff, retainedBatches);
    // Only retire pointers whose receipts actually disappear in this transaction.
    // Preserve an already orphaned pointer for investigation, even during cleanup.
    const quotaKeys = db.all(`SELECT m.key FROM meta m JOIN outbox o ON o.id=CAST(m.value AS INTEGER)
      WHERE m.key GLOB 'share-quota:*' AND m.value=CAST(o.id AS TEXT) AND o.kind='share'
        AND o.state='sent' AND o.updated_at < ? AND o.created_at < ?`, cutoff, cutoff).map(row => row.key);
    const removed = db.run(`WITH retained(batch) AS MATERIALIZED (
        SELECT ${batchKey} FROM outbox WHERE instr(dedupe_key, '#') > 0
          AND (updated_at >= ? OR created_at >= ? OR state NOT IN ('sent','dead','cancelled')
            OR (dedupe_key GLOB 'reminder:*' AND max(created_at,updated_at) >= ?))
        UNION SELECT value FROM json_each(?)
        UNION SELECT substr(key, length('outbox-history:') + 1) FROM meta WHERE key GLOB 'outbox-history:*'
        UNION SELECT substr(key, length('outbox-reply:') + 1) FROM meta WHERE key GLOB 'outbox-reply:*'
      )
      DELETE FROM outbox WHERE created_at < ? AND updated_at < ? AND state IN ('sent','dead','cancelled')
        AND id NOT IN (SELECT value FROM json_each(?))
        -- A local day can exceed the minimum 24-hour retention window.
        AND NOT (kind='commitment' AND updated_at >= ?)
        AND NOT (kind='commitment' AND EXISTS (
          SELECT 1 FROM jobs j WHERE j.type='commitment.check'
            AND j.dedupe_key=replace(outbox.dedupe_key, ':notify:', ':')
            AND j.state IN ('pending','running','dead')
        ))
        AND ${reminderSettled}
        AND (dedupe_key IS NULL OR instr(dedupe_key, '#') = 0 OR ${batchKey} NOT IN (SELECT batch FROM retained))`,
      cutoff, cutoff, reminderCutoff, retainedBatches, cutoff, cutoff, protectedIds,
      new Date(now).setHours(0, 0, 0, 0), reminderCutoff, pendingKeys, pendingKeys).changes;
    if (quotaKeys.length) db.run(`DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM outbox WHERE id=CAST(meta.value AS INTEGER))`, JSON.stringify(quotaKeys));
    return removed;
  });
  out.usage = db.run('DELETE FROM usage_ledger WHERE created_at < ?', cutoff).changes;
  return out;
}

// A separately keyed store for local account grants. Never run the bridge
// migrations or start the regular backup cycle against this database.
export function openCredentialDatabase(file, readonly) {
  return new Db(new DatabaseSync(file, { readOnly: readonly }), { file, readonly });
}
