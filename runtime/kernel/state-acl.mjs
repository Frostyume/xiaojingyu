// state/ 目录 ACL 收紧的**唯一实现**。
//
// 为什么单独成模块：这套逻辑原本在桥接进程（`app/whale.js` 的 hardenStateDirAcl）和
// 安装脚本（`tools/harden-acl.mjs`）里各写了一份，两份带着**同一个** bug：
//
//   icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /grant:r ... /T /C
//
// `(OI)(CI)` 是**目录专用**的继承标志。icacls 把它套到 `/T` 展开出来的**文件**上会失败，
// 而同一句里的 `/inheritance:r` 已经把文件原有的继承 ACE 摘掉了 —— 净结果是**子文件
// DACL 被清空，连属主自己都读不了**。实测后果：state/ 下 50 个子文件变成空 DACL，
// 桥接读不到自己的控制台令牌（"Access to the path ... is denied"），而启动日志只报
// 「未能收紧权限」，完全看不出已经造成了破坏。
//
// 第二个 bug 让第一个 bug 反复发生：回读自检用 `/\(I\)/.test(整段输出)` 判断「继承链是否
// 断干净」。但 DSH 的 ACL 沙箱会把工作区（含 state/）标记为 Low 完整性，而
// `Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)` 这一行**永远**带 (I) ——
// 于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
//
// 合并成一份实现，从结构上杜绝两份逻辑再次漂移。
//
// 正确顺序是四步，缺一不可：
//   1. 目录上停止继承；
//   2. 按 **SID** 删除宽松主体（不受系统显示语言影响）；
//   3. 对**每一个**条目显式授权 —— 不带 (OI)(CI)，所以对文件同样有效；
//   4. 给目录补一份可继承 ACE，让以后新建的文件自动拿到权限。
// 最后自检由调用方按需做（{@link isHardened}）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Authenticated Users=S-1-5-11, BUILTIN\Users=S-1-5-32-545, Everyone=S-1-1-0
const PERMISSIVE_SIDS = ['*S-1-5-11', '*S-1-5-32-545', '*S-1-1-0'];

/** icacls 的可执行封装（统一超时与隐藏窗口）。 */
export function icacls(args, timeout = 30000) {
  return spawnSync('icacls', args, { encoding: 'utf8', timeout, windowsHide: true });
}

/**
 * icacls 输出里是否还有**继承来的权限** ACE。
 *
 * 必须排除 Mandatory Label 行：那不是权限，而且 DSH 沙箱打过 Low 标签后它永远带 (I)。
 * 用全文 `/\(I\)/` 扫描会把「已收紧」判成「未收紧」，进而让调用方反复重跑破坏性命令。
 */
export function hasInheritedPermissionAce(icaclsOutput) {
  return String(icaclsOutput ?? '')
    .split(/\r?\n/)
    .filter((line) => !/Mandatory Label/i.test(line))
    .some((line) => /\(I\)/.test(line));
}

/** 是否还有本机任意用户可读的宽松主体授权。 */
export function hasPermissiveTrustee(icaclsOutput) {
  return /Authenticated Users|BUILTIN\\Users|\bEveryone\b/i.test(String(icaclsOutput ?? ''));
}

/**
 * 目标路径的权限是否已收紧：既没有继承来的权限 ACE，也没有宽松主体。
 * @param {string} target - 目录或文件路径。
 */
export function isHardened(target) {
  if (process.platform !== 'win32') {
    try { return (fs.statSync(target).mode & 0o077) === 0; } catch { return false; }
  }
  try {
    const st = fs.lstatSync(target);
    if (st.isFile()) return st.nlink === 1 && windowsPrivate(target, 'verify');
    if (!st.isDirectory()) return false;
  } catch { return false; }
  const res = icacls([target], 10000);
  if (res.error || res.status !== 0) return false;
  const out = res.stdout ?? '';
  return !hasInheritedPermissionAce(out) && !hasPermissiveTrustee(out);
}

/**
 * 收紧一个**目录**及其整棵子树的权限。
 * @param {string} dir - 目标目录。
 * @returns {{ok: boolean, detail: string}}
 */
export function hardenDir(dir) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); return { ok: true, detail: 'chmod 700' }; }
    catch (error) { return { ok: false, detail: error?.message ?? String(error) }; }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '无法确定当前用户名（%USERNAME% 为空）' };
  if (isHardened(dir)) return { ok: true, detail: 'verified' };
  const steps = [
    [dir, '/grant:r', user + ':F', '/grant:r', '*S-1-5-18:F', '/grant:r', '*S-1-5-32-544:F', '/Q'],
    [dir, '/inheritance:r', '/Q'],
    [dir, '/remove:g', ...PERMISSIVE_SIDS, '/T', '/C', '/Q'],
    [dir, '/T', '/C', '/Q', '/grant', `${user}:F`, '/grant', 'SYSTEM:F', '/grant', 'Administrators:F'],
    [dir, '/Q', '/grant', `${user}:(OI)(CI)F`, '/grant', 'SYSTEM:(OI)(CI)F', '/grant', 'Administrators:(OI)(CI)F']
  ];
  for (const args of steps) {
    const res = icacls(args);
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    if (res.error || res.status !== 0) return { ok: false, detail: res.error?.message ?? 'icacls 失败' };
    // /C 会让 icacls 继续处理剩余文件、即使全失败退出码仍是 0，所以必须看输出。
    if (/access is denied/i.test(out)) {
      return { ok: false, detail: out.split('\n').filter(Boolean).slice(-3).join(' / ') };
    }
  }
  // 自检：属主必须仍能读到目录内容（防止把 DACL 清空这种"成功"的破坏）。
  try { fs.readdirSync(dir); }
  catch (error) { return { ok: false, detail: `收紧后目录已不可读，请检查 ACL（${error?.message ?? error}）` }; }
  return isHardened(dir) ? { ok: true, detail: 'icacls' } : { ok: false, detail: '目录 ACL 回读未通过' };
}

/**
 * 收紧一个**文件**的权限（凭据文件用；文件不能带 (OI)(CI)）。
 * @param {string} file - 目标文件。
 * @returns {{ok: boolean, detail: string}}
 */
// 文件只授予当前 SID、SYSTEM 与管理员组。用数字 SID 回读，不依赖 icacls 显示语言。
// CreateNew 将受保护的 DACL 与空文件同时创建，写入凭据前先复查。拒绝重解析点。
const protectScript = [
  "$ErrorActionPreference = 'Stop'",
  'foreach ($p in (ConvertFrom-Json -InputObject $env:BRIDGE_PRIVATE_FILES)) {',
  '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  "$ids = @($sid, 'S-1-5-18', 'S-1-5-32-544') | Select-Object -Unique",
  '$acl = New-Object System.Security.AccessControl.FileSecurity',
  '$acl.SetAccessRuleProtection($true,$false)',
  'foreach ($id in $ids) {',
  "  $ace = [System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($id), 'FullControl', 'Allow')",
  '  $acl.AddAccessRule($ace)',
  '}',
  "if ($env:BRIDGE_PRIVATE_ACTION -eq 'create') {",
  "  $stream = [System.IO.FileStream]::new($p,'CreateNew','Write','None',4096,'None',$acl)",
  '  $stream.Dispose()',
  '} else {',
  '  if ((Get-Item -Force -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }',
  "  if ($env:BRIDGE_PRIVATE_ACTION -eq 'protect') { [IO.File]::SetAccessControl($p,$acl) }",
  '}',
  '$check = [IO.File]::GetAccessControl($p)',
  '$entries = $check.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])',
  'if (!$check.AreAccessRulesProtected -or $entries.Count -ne $ids.Count) { exit 3 }',
  'foreach ($id in $ids) {',
  "  if (!($entries | Where-Object { $_.IdentityReference.Value -eq $id -and $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq 'FullControl' })) { exit 4 }",
  '}',
  '}'
].join('\n');

function windowsPrivate(file, action) {
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', protectScript], {
    windowsHide: true, timeout: 15000, stdio: 'ignore',
    env: { ...process.env, BRIDGE_PRIVATE_FILES: JSON.stringify([file].flat().map(f => path.resolve(f))), BRIDGE_PRIVATE_ACTION: action }
  });
  return !result.error && result.status === 0;
}

// Run one read-only verification for a batch instead of launching a shell per backup on every boot.
export function areFilesHardened(files) {
  try {
    if (files.some(file => {
      const st = fs.lstatSync(file);
      return !st.isFile() || st.nlink !== 1;
    })) return false;
    if (process.platform !== 'win32') return files.every(isHardened);
    for (let i = 0; i < files.length; i += 32) {
      if (!windowsPrivate(files.slice(i, i + 32), 'verify')) return false;
    }
    return true;
  } catch { return false; }
}

export function hardenFile(file) {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error('跳过链接或非普通文件');
    if (process.platform === 'win32') {
      if (!windowsPrivate(file, 'protect')) throw new Error('文件权限设置或 SID 回读失败');
    } else {
      fs.chmodSync(file, 0o600);
      if (!isHardened(file)) throw new Error('权限回读失败');
    }
    return { ok: true, detail: 'verified' };
  } catch (error) { return { ok: false, detail: error.message }; }
}

export function writePrivateFile(file, bytes) {
  if (process.platform === 'win32') {
    if (!windowsPrivate(file, 'create')) throw new Error('无法创建受保护文件');
  } else {
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
  }
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size !== 0) throw new Error('文件已被替换');
    fs.writeFileSync(file, bytes, { flag: 'r+' });
  } catch (error) {
    try { fs.unlinkSync(file); } catch {}
    throw error;
  }
}

// Only checksum-bearing names participate in automated reuse or retention.
// Older snapshots still need ACL protection and can be inspected manually.
export function parseManagedSnapshotName(name) {
  const match = /^(?<stem>bridge-(?<kind>daily|migration)-(?<scope>[a-f0-9]{16})-(?<date>\d{4}-\d\d-\d\d)T\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{16})-(?<checksum>[a-f0-9]{32})\.db$/.exec(name);
  return match?.groups ?? null;
}

export function isBridgeSnapshotName(name) {
  if (parseManagedSnapshotName(name)) return true;
  return /^(?:bridge(?:-(?:daily|migration)(?:-[a-f0-9]{16})?)?|memory-before-remap)-\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-[a-f0-9]{6,16})?\.db$/i.test(name);
}

export function isCredentialName(name) {
  return /^config\.json(?:\.bak(?:[.-].*)?|\.[\w.-]+\.tmp)?$/i.test(name);
}

/**
 * 给人看的手动收紧命令（失败降级时打印）。
 *
 * 必须是**安全**的那一版：把 (OI)(CI) 授权和 /T 混在同一句里会把子文件 DACL 清空。
 */
export function manualDirCommand(dir) {
  if (process.platform !== 'win32') return `chmod -R go-rwx "${dir}"`;
  const d = `"${dir}"`;
  return [
    `icacls ${d} /inheritance:r /C /Q`,
    `icacls ${d} /remove:g "*S-1-5-11" "*S-1-5-32-545" "*S-1-1-0" /T /C /Q`,
    `icacls ${d} /T /C /Q /grant "%USERNAME%:F" /grant "SYSTEM:F" /grant "Administrators:F"`,
    `icacls ${d} /Q /grant "%USERNAME%:(OI)(CI)F" /grant "SYSTEM:(OI)(CI)F" /grant "Administrators:(OI)(CI)F"`
  ].join('\n             ');
}
