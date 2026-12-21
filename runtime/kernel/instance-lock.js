// 单实例状态锁：防止独立桌面壳与 DSH 插件双进程并发写入同一本地 SQLite 状态库。
// 仅使用 node:fs / node:path：wx 原子抢锁；存活 PID 绝不抢占；死锁/损坏脏锁安全回收；release 绝不误删他人锁。
import fs from 'node:fs';
import path from 'node:path';

export function defaultIsPidAlive(targetPid) {
  if (!Number.isInteger(targetPid) || targetPid <= 0) return false;
  try {
    process.kill(targetPid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    if (error && error.code === 'EPERM') return true;
    return false;
  }
}

export function acquireInstanceLock({
  lockFile,
  ownerTag = 'whale-bridge',
  pid = process.pid,
  now = () => Date.now(),
  isPidAlive = defaultIsPidAlive,
} = {}) {
  if (typeof lockFile !== 'string' || !lockFile.trim()) {
    return { ok: false, code: 'instance-lock-invalid-path' };
  }
  const resolved = path.resolve(lockFile);
  const cleanOwnerTag = typeof ownerTag === 'string' && ownerTag ? ownerTag : 'whale-bridge';
  const parsedPid = Number(pid);
  const holderPid = Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : process.pid;
  const checkAlive = typeof isPidAlive === 'function' ? isPidAlive : defaultIsPidAlive;

  const readHolder = () => {
    try {
      const raw = fs.readFileSync(resolved, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const tryCreate = () => {
    const fd = fs.openSync(resolved, 'wx');
    try {
      const payload = JSON.stringify({ pid: holderPid, ownerTag: cleanOwnerTag, acquiredAt: now() });
      fs.writeSync(fd, payload, 0, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  } catch {
    return { ok: false, code: 'instance-lock-invalid-path' };
  }

  let created = false;
  try {
    tryCreate();
    created = true;
  } catch (error) {
    if (!error || error.code !== 'EEXIST') return { ok: false, code: 'instance-lock-invalid-path' };
  }

  if (!created) {
    const existing = readHolder();
    const existingPid = existing ? Number(existing.pid) : NaN;
    if (existing && Number.isSafeInteger(existingPid) && existingPid > 0 && checkAlive(existingPid) === true) {
      return { ok: false, code: 'instance-lock-held', holder: existing };
    }
    // 死锁（PID 不存在）或损坏脏锁：安全回收后重试一次原子抢锁。
    try { fs.unlinkSync(resolved); } catch { /* 可能已被其它进程回收 */ }
    try {
      tryCreate();
      created = true;
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        return { ok: false, code: 'instance-lock-held', holder: null };
      }
      return { ok: false, code: 'instance-lock-invalid-path' };
    }
  }

  let released = false;
  const release = () => {
    if (released) return false;
    released = true;
    const current = readHolder();
    if (!current) return false;
    if (Number(current.pid) !== holderPid || current.ownerTag !== cleanOwnerTag) return false;
    try {
      fs.unlinkSync(resolved);
      return true;
    } catch {
      return false;
    }
  };

  const inspect = () => readHolder();

  return { ok: true, lockFile: resolved, release, inspect };
}
