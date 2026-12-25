// 单实例状态锁：防止独立桌面壳与 DSH 插件双进程并发写入同一本地 SQLite 状态库。
// wx 原子抢锁；存活且身份相符的 PID 绝不抢占；跨重启/死锁/损坏脏锁安全回收；release 绝不误删他人锁。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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

export function systemBootAt(now = Date.now()) {
  try {
    const uptimeMs = os.uptime() * 1000;
    if (Number.isFinite(uptimeMs) && uptimeMs >= 0) return now - uptimeMs;
  } catch { /* 读取失败时回退为 0，不触发跨重启回收 */ }
  return 0;
}

function parseWindowsDate(value) {
  if (typeof value !== 'string' || !value) return NaN;
  const match = /^\/Date\((\d+)\)\/$/.exec(value);
  if (match) return Number(match[1]);
  return Date.parse(value);
}

// 轻量查询进程创建时间与命令行；查询失败或进程不存在返回 null，调用方须按「未知」保守处理。
export function inspectProcess(targetPid, { timeoutMs = 1500 } = {}) {
  if (!Number.isSafeInteger(targetPid) || targetPid <= 0) return null;
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 5000) : 1500;
  try {
    if (process.platform === 'win32') {
      const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${targetPid}" -ErrorAction SilentlyContinue; ` +
        'if ($p) { [pscustomobject]@{ d = $p.CreationDate.ToString("o"); c = $p.CommandLine; e = $p.ExecutablePath } | ConvertTo-Json -Compress }';
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: limit, windowsHide: true, maxBuffer: 256 * 1024,
      });
      if (res.error || res.status !== 0 || !res.stdout?.trim()) return null;
      const row = JSON.parse(res.stdout.trim());
      const startedAt = parseWindowsDate(row?.d);
      if (!Number.isFinite(startedAt)) return null;
      return {
        pid: targetPid,
        startedAt,
        commandLine: typeof row.c === 'string' ? row.c : '',
        exe: typeof row.e === 'string' ? row.e : '',
      };
    }
    if (process.platform === 'linux') {
      const raw = fs.readFileSync(`/proc/${targetPid}/stat`, 'utf8');
      const closeIdx = raw.lastIndexOf(')');
      if (closeIdx < 0) return null;
      const fields = raw.slice(closeIdx + 2).split(' ');
      const ticks = Number(fields[19]);
      const bootAt = systemBootAt();
      if (!Number.isFinite(ticks) || ticks < 0 || !bootAt) return null;
      let commandLine = '';
      try { commandLine = fs.readFileSync(`/proc/${targetPid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' '); } catch {}
      let exe = '';
      try { exe = fs.readlinkSync(`/proc/${targetPid}/exe`); } catch {}
      return { pid: targetPid, startedAt: bootAt + ticks * 10, commandLine, exe };
    }
    const res = spawnSync('ps', ['-p', String(targetPid), '-o', 'lstart=', '-o', 'command='], {
      encoding: 'utf8', timeout: limit, maxBuffer: 256 * 1024,
    });
    if (res.error || res.status !== 0 || !res.stdout?.trim()) return null;
    const out = res.stdout.trim();
    const startedAt = Date.parse(out.slice(0, 24));
    if (!Number.isFinite(startedAt)) return null;
    return { pid: targetPid, startedAt, commandLine: out.slice(24).trim(), exe: '' };
  } catch {
    return null;
  }
}

export function acquireInstanceLock({
  lockFile,
  ownerTag = 'whale-bridge',
  pid = process.pid,
  now = () => Date.now(),
  isPidAlive = defaultIsPidAlive,
  inspectProcess: inspectFn,
  verifyProcess = false,
  bootAt,
} = {}) {
  if (typeof lockFile !== 'string' || !lockFile.trim()) {
    return { ok: false, code: 'instance-lock-invalid-path' };
  }
  const resolved = path.resolve(lockFile);
  const cleanOwnerTag = typeof ownerTag === 'string' && ownerTag ? ownerTag : 'whale-bridge';
  const parsedPid = Number(pid);
  const holderPid = Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : process.pid;
  const checkAlive = typeof isPidAlive === 'function' ? isPidAlive : defaultIsPidAlive;
  // 自定义 isPidAlive 回调（常见于测试或嵌入宿主）默认沿用原有语义；仅在默认存活判定或显式要求时核验跨重启/PID 复用。
  const verifyIdentity = verifyProcess === true || typeof inspectFn === 'function' ||
    (isPidAlive === defaultIsPidAlive) || Number.isFinite(bootAt);

  const readHolderRaw = () => {
    try {
      const raw = fs.readFileSync(resolved, 'utf8');
      const parsed = JSON.parse(raw);
      const valid = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      return { raw, parsed: valid };
    } catch {
      return { raw: null, parsed: null };
    }
  };
  const readHolder = () => readHolderRaw().parsed;

  const tryCreate = () => {
    const fd = fs.openSync(resolved, 'wx', 0o600);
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
    const { raw, parsed: existing } = readHolderRaw();
    const existingPid = existing ? Number(existing.pid) : NaN;
    if (existing && Number.isSafeInteger(existingPid) && existingPid > 0 && checkAlive(existingPid) === true) {
      let reclaimStale = false;
      if (verifyIdentity) {
        const currentBootAt = Number.isFinite(bootAt) ? bootAt : systemBootAt(now());
        const acquiredAt = Number(existing.acquiredAt);
        if (currentBootAt > 0 && Number.isFinite(acquiredAt) && acquiredAt < currentBootAt - 2000) {
          reclaimStale = true;
        } else {
          let info = null;
          try {
            info = typeof inspectFn === 'function' ? inspectFn(existingPid) : inspectProcess(existingPid);
          } catch { info = null; }
          // 进程实际创建时间晚于锁获取时间（留 2s 时钟误差余量）证明原持有者已退出、PID 被新进程复用。
          if (info && Number.isFinite(info.startedAt) && Number.isFinite(acquiredAt) &&
              info.startedAt > acquiredAt + 2000) {
            reclaimStale = true;
          }
        }
      }
      if (!reclaimStale) {
        return { ok: false, code: 'instance-lock-held', holder: existing };
      }
    }
    // 死锁（PID 不存在）、跨重启/PID 复用陈旧锁或损坏脏锁：复核内容未变后安全回收，再重试一次原子抢锁。
    try {
      const currentRaw = fs.readFileSync(resolved, 'utf8');
      if (raw === null || currentRaw === raw) fs.unlinkSync(resolved);
    } catch { /* 可能已被其它进程回收或替换 */ }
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
