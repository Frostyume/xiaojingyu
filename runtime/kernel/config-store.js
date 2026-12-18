// config.json 的唯一写入口：备份策略 + 原子写 + 失败语义集中在一处。
//
// 背景：桥接里曾有 20 处各自 `atomicWriteJson(configFile, ...)`，其中只有 4 处带备份，
// 于是「改一次配置丢一次历史」是常态；备份策略也没人说得清（有的每次备份、
// 有的从不备份）。这里把规则写成代码，调用点只声明「这次写属于哪类操作」。
//
// 策略：
//   - 普通写：同一 tag 每个自然日最多留一份快照（UTC，时钟回拨时排除未来副本）；
//   - 危险写（改白名单/管理员/控制台令牌/删模块）：每次都备份，且备份失败就**拒绝写入**；
//   - 已有配置写前快照失败时拒绝覆盖；首次创建允许没有快照。
//   - 写入前校验目标必须是普通对象，避免把整份 config 覆盖成 null/数组。
import path from 'node:path';
import { backupConfigFile, prepareConfigWrite, validConfigBackups, readConfigSnapshot, configSnapshotCurrent } from './config-backup.js';

function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/**
 * @param {object} options
 * @param {string} options.configFile  config.json 绝对路径
 * @param {(file: string, obj: object, options: {beforeReplace: () => void}) => void} options.write  原子写实现（由调用方注入，便于测试）
 * @param {() => Date} [options.now]
 */
export function createConfigWriter({ configFile, write, now = () => new Date() }) {
  if (!configFile) throw new Error('createConfigWriter 需要 configFile');
  if (typeof write !== 'function') throw new Error('createConfigWriter 需要 write 函数');

  function existingBackup(tag, day, at) {
    const prefix = path.basename(configFile) + '.bak-' + tag + '-' + day;
    const name = validConfigBackups(configFile, tag, at).findLast(candidate => candidate.startsWith(prefix));
    return name ? path.join(path.dirname(configFile), name) : null;
  }

  function readCurrent() {
    try { return readConfigSnapshot(configFile, true); }
    catch { throw new Error('配置备份失败，源配置文件不可读、无效或已变化'); }
  }

  function publish(next, { tag = 'console', danger = false, check } = {}, before = readCurrent()) {
    if (!next || typeof next !== 'object' || Array.isArray(next) || typeof next.then === 'function') {
      throw new Error('配置写入被拒绝：目标不是普通对象');
    }
    const at = now();
    const day = utcDay(at);
    const reuse = before && !danger && existingBackup(tag, day, at);
    const prepared = before && !reuse ? prepareConfigWrite(configFile, next) : null;
    try {
      const backup = reuse || (before && backupConfigFile(configFile, { tag, now: at, prepared }));
      if ((danger || before) && !backup) throw new Error('配置备份失败，已拒绝写入');
      let saved;
      if (backup) {
        try { saved = readConfigSnapshot(backup); }
        catch { throw new Error('配置备份失败，恢复点不可用'); }
        if (!reuse && !saved.bytes.equals(before.bytes)) throw new Error('源配置文件与新备份不一致');
      }
      // Preparing the ACL-protected temporary file can take longer than the
      // original read. Repeat the check immediately before each rename attempt.
      function beforeReplace() {
        check?.();
        if (backup && !configSnapshotCurrent(backup, saved)) {
          throw new Error('配置备份在保存期间已变化，请重新确认恢复点');
        }
        if (!configSnapshotCurrent(configFile, before)) {
          throw new Error('源配置文件在备份期间已变化，请重新读取后再保存');
        }
      }
      beforeReplace();
      write(configFile, next, { beforeReplace, prepared });
      return { ok: true, tag, backedUp: !!backup && !reuse, backup };
    } finally { prepared?.discard(); }
  }

  function writeConfig(next, options) {
    const { ok, tag, backedUp } = publish(next, options);
    return { ok, tag, backedUp };
  }

  // Diagnostic probes may have awaited several external checks. Apply only
  // the requested repair to the latest verified input, never the probe copy.
  function update(transform, tag, check) {
    const before = readCurrent();
    if (!before) throw new Error('源配置文件缺失，无法执行修复');
    const next = transform(JSON.parse(before.bytes.toString('utf8').replace(/^\uFEFF/, '')));
    if (next === null) return { changed: false };
    const { backup } = publish(next, { tag, danger: true, check }, before);
    return { changed: true, backup };
  }

  function repairDshPort(port, expectedUrl, tag = 'dsh') {
    const number = Number(port);
    if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('DSH 端口无效');
    return update(current => {
      if (current.dsh !== undefined && (!current.dsh || typeof current.dsh !== 'object' || Array.isArray(current.dsh))) {
        throw new Error('配置文件中的 DSH 设置无效');
      }
      if (current.dsh?.baseUrl !== expectedUrl) throw new Error('探测期间 DSH 地址已变化，请重新检查');
      current.dsh = { ...current.dsh, baseUrl: 'http://127.0.0.1:' + number };
      return current;
    }, tag);
  }

  return { write: writeConfig, update, repairDshPort, configFile, path: configFile };
}
