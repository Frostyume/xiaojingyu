// config.json 写前快照：统一命名 + 按 tag 轮转，避免 .bak-* 无限堆积。
//
// 为什么需要：写 config 的入口有七八个（控制台改配置、分享模块、功能中心、doctor、
// dsh-ensure、setup-dsh），早期各自 copyFileSync 一份带时间戳的备份却不清理，
// 结果单是 .bak-dsh-* 就攒了几十份。这里把「备份 + 只保留最近 N 份」收成一处。
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { writePrivateFile, writePrivatePair, isCredentialName } from './state-acl.mjs';
import path from 'node:path';

/** 每个 tag 保留的份数（按 tag 分桶，互不挤占）。 */
export const CONFIG_BACKUP_KEEP = 8;

function backupStamp(now) {
  return (now instanceof Date ? now : new Date(now)).toISOString().replace(/[:.]/g, '-');
}

// Treat ENOENT as first use only at the initial lookup. Access errors, links,
// unexpected file types and a path disappearing during a read all fail closed.
function identity(file, allowMissing = false) {
  let st;
  try { st = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!st.isFile() || st.nlink !== 1n || !st.size) throw new Error('配置文件类型或大小异常');
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
}

export function readConfigSnapshot(file, allowMissing = false) {
  const stamp = identity(file, allowMissing);
  if (stamp === null) return null;
  const bytes = fs.readFileSync(file);
  let data;
  try { data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('配置文件不是有效 JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || identity(file) !== stamp) {
    throw new Error('配置文件内容异常或在读取时发生变化');
  }
  return { stamp, bytes };
}

export function configSnapshotCurrent(file, before) {
  try {
    if (!before) return identity(file, true) === null;
    const current = readConfigSnapshot(file);
    return current.stamp === before.stamp && current.bytes.equals(before.bytes);
  } catch { return false; }
}

function candidates(file, tag, through) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.bak-' + tag + '-';
  const result = [];
  const limit = through == null ? null : backupStamp(through);
  let files;
  try { files = fs.readdirSync(dir); } catch { return result; }
  for (const name of files) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d{4}-\d{2}-\d{2})T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z(?:-(?:[2-9]|[1-9]\d+))?$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const [, day, h, m, s, ms] = match;
    const iso = day + 'T' + h + ':' + m + ':' + s + '.' + ms + 'Z';
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso || (limit && backupStamp(date) > limit)) continue;
    try {
      const target = path.join(dir, name);
      result.push({ name, target, stamp: readConfigSnapshot(target).stamp });
    } catch { /* Preserve unreadable, linked, changing or invalid copies for review. */ }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

export function validConfigBackups(file, tag, through = null) {
  return candidates(file, tag, through).map(entry => entry.name);
}

// Only this module can pair a recovery point with a prepared replacement.
// The public handle never exposes the path or accepts a caller-supplied one.
const pending = new WeakMap();

export function prepareConfigWrite(file, next) {
  if (process.platform !== 'win32' || !isCredentialName(path.basename(file))) return null;
  const record = {
    file, bytes: Buffer.from(JSON.stringify(next, null, 2) + '\n'),
    tmp: file + '.' + process.pid + '.' + randomBytes(12).toString('hex') + '.tmp',
    saved: null,
  };
  const handle = Object.freeze({
    publish(target, value, beforeReplace, rename) {
      if (!pending.has(handle) || target !== file || !record.saved ||
          !record.bytes.equals(Buffer.from(JSON.stringify(value, null, 2) + '\n'))) {
        throw new Error('配置暂存与申请内容不一致');
      }
      rename(record.tmp, file, 4, () => {
        beforeReplace?.();
        if (!configSnapshotCurrent(record.tmp, record.saved)) throw new Error('配置暂存已变化，未替换原文件');
      });
      pending.delete(handle);
    },
    discard() {
      if (!pending.delete(handle) || !record.saved || !configSnapshotCurrent(record.tmp, record.saved)) return;
      try { fs.unlinkSync(record.tmp); } catch { /* preserve protected file for local reconciliation */ }
    },
  });
  pending.set(handle, record);
  return handle;
}

export function configBackupPath(file, tag = 'cfg', now = new Date()) {
  const stamp = backupStamp(now);
  const base = `${file}.bak-${tag}-${stamp}`;
  // 同一毫秒内连写两次会撞名，copyFileSync 直接覆盖 → 前一份快照静默消失
  // （压测时表现为「只保留最近 keep 份」偶发少一份）。加序号后缀保证每份都留得住；
  // 后缀只会让同一时刻的备份排在原名之后，轮转顺序仍然稳定。
  let dest = base;
  for (let i = 2; fs.existsSync(dest); i += 1) dest = `${base}-${i}`;
  return dest;
}

/**
 * 复制一份快照并轮转。返回快照路径；源文件不存在或复制或校验失败时返回 null（已有配置必须拒绝覆盖）。
 * `now` 只给测试用（固定时钟），生产永远走真实时间。
 */
export function backupConfigFile(file, { tag = 'cfg', keep = CONFIG_BACKUP_KEEP, now = new Date(), prepared } = {}) {
  try {
    if (!/^[a-z0-9_-]+$/i.test(tag)) return null;
    const dest = configBackupPath(file, tag, now);
    const source = readConfigSnapshot(file);
    if (prepared) {
      const pair = pending.get(prepared);
      if (!pair || pair.file !== file || pair.saved) return null;
      writePrivatePair(dest, source.bytes, pair.tmp, pair.bytes);
      const staged = readConfigSnapshot(pair.tmp);
      if (!pair.bytes.equals(staged.bytes)) return null;
      pair.saved = staged;
    } else if (isCredentialName(path.basename(file))) writePrivateFile(dest, source.bytes);
    else fs.writeFileSync(dest, source.bytes, { flag: 'wx', mode: 0o600 });
    const saved = readConfigSnapshot(dest);
    if (!source.bytes.equals(saved.bytes) || !configSnapshotCurrent(file, source)) return null;
    // A backwards clock must not evict this write's own recovery point or
    // use a future copy to justify deleting an older verified backup.
    pruneConfigBackups(file, { tag, keep, now, preserve: path.basename(dest) });
    if (!configSnapshotCurrent(dest, saved) || !configSnapshotCurrent(file, source)) return null;
    return dest;
  } catch { return null; }
}

/** 仅轮转已经核验且未在检查期间被替换的副本。 */
export function pruneConfigBackups(file, { tag = 'cfg', keep = CONFIG_BACKUP_KEEP, now = new Date(), preserve } = {}) {
  const list = candidates(file, tag, now);
  keep = Math.max(1, Math.floor(Number(keep)) || CONFIG_BACKUP_KEEP);
  if (list.length <= keep) return [];
  if (preserve) {
    const index = list.findIndex(entry => entry.name === preserve);
    if (index < 0) return [];
    list.push(...list.splice(index, 1));
  }
  const retained = list.slice(-keep);
  const removed = [];
  for (const candidate of list.slice(0, -keep)) {
    try {
      if (retained.some(entry => identity(entry.target) !== entry.stamp)) break;
      if (identity(candidate.target) !== candidate.stamp) continue;
      fs.unlinkSync(candidate.target);
      removed.push(candidate.name);
    } catch { /* A missing or locked file is not a confirmed removal. */ }
  }
  return removed;
}
