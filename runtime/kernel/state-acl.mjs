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
// 先核对目录 SID 并预授权，再切断继承。递归操作不带目录专用的继承标志。
// 以结构化回读确认根目录和默认继承权限，不依赖本机显示语言。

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

// Only read the directory descriptor here. Do not infer safety from localized
// icacls text, or from an empty or incomplete command response.
const directoryQuery = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:BRIDGE_PRIVATE_DIRECTORY',
  '$item = Get-Item -LiteralPath $p -Force',
  'if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 2 }',
  '$acl = [IO.Directory]::GetAccessControl($p)',
  '$entries = $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])',
  '$grants = @(foreach ($entry in $entries) {',
  '  [pscustomobject]@{',
  '    sid = $entry.IdentityReference.Value',
  "    allow = ($entry.AccessControlType -eq 'Allow')",
  "    full = ($entry.FileSystemRights -eq 'FullControl')",
  '    inherit = [int]$entry.InheritanceFlags',
  '    propagation = [int]$entry.PropagationFlags',
  '    inherited = $entry.IsInherited',
  '  }',
  '})',
  '[pscustomobject]@{',
  '  user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '  protected = $acl.AreAccessRulesProtected',
  '  grants = $grants',
  '} | ConvertTo-Json -Compress -Depth 4'
].join('\n');

function readDirectoryAcl(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const r = spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', directoryQuery], {
      encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: { ...process.env, BRIDGE_PRIVATE_DIRECTORY: path.resolve(dir) },
    });
    if (r.error || r.status !== 0) return null;
    const { user, protected: isolated, grants } = JSON.parse(r.stdout);
    const sid = id => typeof id === 'string' && /^S-1-\d+(?:-\d+)+$/.test(id);
    if (!sid(user) || typeof isolated !== 'boolean' || !Array.isArray(grants)) return null;
    const owners = [...new Set([user, 'S-1-5-18', 'S-1-5-32-544'])];
    const explicit = new Set(), inheritable = new Set();
    let privateOnly = isolated;
    for (const entry of grants) {
      if (!sid(entry.sid) || typeof entry.allow !== 'boolean' || typeof entry.full !== 'boolean'
          || typeof entry.inherited !== 'boolean' || ![0, 1, 2, 3].includes(entry.inherit)
          || ![0, 1, 2, 3].includes(entry.propagation)) return null;
      if (!entry.allow || entry.inherited || !owners.includes(entry.sid)) {
        privateOnly = false;
        continue;
      }
      if (!entry.full) continue;
      // InheritOnly does not grant access to the directory itself. Both file
      // and directory inheritance are required, without NoPropagateInherit.
      if (!(entry.propagation & 2)) explicit.add(entry.sid);
      if (entry.inherit === 3 && !(entry.propagation & 1)) inheritable.add(entry.sid);
    }
    const ready = owners.every(id => explicit.has(id) && inheritable.has(id))
      && grants.every(entry => entry.allow);
    if (ready && privateOnly) fs.readdirSync(dir);
    return { user, owners, ready, verified: ready && privateOnly };
  } catch { return null; }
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
  return readDirectoryAcl(target)?.verified === true;
}

/**
 * 收紧一个**目录**及其整棵子树的权限。
 * @param {string} dir - 目标目录。
 * @returns {{ok: boolean, detail: string, retryable?: boolean}}
 */
export function hardenDir(dir) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); return { ok: true, detail: 'chmod 700' }; }
    catch (error) { return { ok: false, detail: error?.message ?? String(error) }; }
  }
  const before = readDirectoryAcl(dir);
  if (!before) return { ok: false, detail: '目录或权限信息不可核实，未修改权限' };
  if (before.verified) return { ok: true, detail: 'verified' };
  const grants = before.owners.map(id => '*' + id);
  // Establish explicit rights first. A successful command alone does not
  // prove the original account can still access the directory.
  const result = icacls([dir, '/grant:r', ...grants.map(id => id + ':(OI)(CI)F'), '/Q']);
  if (result.error || result.status !== 0) {
    return { ok: false, retryable: !result.error && result.status > 0, detail: '目录预授权失败，未切断继承' };
  }
  const prepared = readDirectoryAcl(dir);
  if (!prepared?.ready || prepared.user !== before.user) {
    return { ok: false, detail: '目录预授权回读未通过，未切断继承' };
  }
  // Stop on the first error. /C can mask partial failures in a recursive operation.
  for (const args of [
    [dir, '/inheritance:r', '/Q'],
    [dir, '/remove:g', ...PERMISSIVE_SIDS, '/T', '/Q'],
    [dir, '/grant', ...grants.map(id => id + ':F'), '/T', '/Q'],
  ]) {
    const res = icacls(args);
    if (res.error || res.status !== 0) return { ok: false, detail: '目录权限处理未完成，请核对目录和子项' };
  }
  const after = readDirectoryAcl(dir);
  if (!after?.verified || after.user !== before.user) return { ok: false, detail: '目录 ACL 回读未通过' };
  return { ok: true, detail: 'icacls' };
}

/**
 * 收紧一个**文件**的权限（凭据文件用；文件不能带 (OI)(CI)）。
 * @param {string} file - 目标文件。
 * @returns {{ok: boolean, detail: string}}
 */
// 文件只授予当前 SID、SYSTEM 与管理员组。用数字 SID 回读，不依赖 icacls 显示语言。
// CreateNew 将受保护的 DACL 与空文件同时创建，写入凭据前先复查。拒绝重解析点。
const fileAclChecks = [
  '$check = [IO.File]::GetAccessControl($p)',
  '$entries = $check.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])',
  'if (!$check.AreAccessRulesProtected -or $entries.Count -ne $ids.Count) { exit 3 }',
  'foreach ($id in $ids) {',
  "  if (!($entries | Where-Object { $_.IdentityReference.Value -eq $id -and $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq 'FullControl' })) { exit 4 }",
  '}',
];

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
  ...fileAclChecks,
  '}'
].join('\n');

// One Windows process checks the local manifest and all document attributes.
// No caller input is interpolated into PowerShell. Nothing opens a document.
// The checked digest is compared again by the reader alongside file identity.
const documentQuery = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
$q = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
function Test-DocumentPath([string]$file, [bool]$missing) {
  try {
    if ($file -notmatch '^[A-Za-z]:\\' -or $file.Substring(3) -match '[:/]' -or
        [IO.Path]::GetFullPath($file) -cne $file) { return $false }
    $dir = [IO.Path]::GetPathRoot($file)
    if ([IO.DriveInfo]::new($dir).DriveType -ne [IO.DriveType]::Fixed) { return $false }
    foreach ($part in $file.Substring(3).Split('\')) {
      if (!$part -or $part.StartsWith('.') -or $part -match '[. ]$') { return $false }
      $dir = [IO.Path]::Combine($dir, $part)
      if ($missing -and $dir -eq $file -and ![IO.File]::Exists($dir)) { break }
      if ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]'Hidden,System,Offline,ReparsePoint') { return $false }
    }
    return $true
  } catch { return $false }
}
function Get-DocumentDigest([byte[]]$bytes) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose() }
}
if (!$q.manifest) {
  foreach ($file in $q.files) { [int](Test-DocumentPath $file $q.allowMissing) }
  exit 0
}
$p = $q.manifest
if (!(Test-DocumentPath $p $false)) { exit 2 }
$file = Get-Item -Force -LiteralPath $p
if ($file.PSIsContainer -or $file.LinkType -or $file.Length -gt 131072) { exit 2 }
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ids = @($sid, 'S-1-5-18', 'S-1-5-32-544') | Select-Object -Unique
${fileAclChecks.join('\n')}
$stream = [IO.File]::OpenRead($p)
try {
  if ($stream.Length -gt 131072) { exit 2 }
  $bytes = New-Object byte[] $stream.Length
  if ($stream.Read($bytes, 0, $bytes.Length) -ne $bytes.Length) { exit 2 }
} finally { $stream.Dispose() }
$outer = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($bytes))
if ((Get-DocumentDigest ([Text.Encoding]::UTF8.GetBytes($q.site + $outer.payload))) -cne $outer.checksum) { exit 5 }
$data = ConvertFrom-Json -InputObject $outer.payload
if ($data.version -ne 1 -or $data.owner -cne $q.owner -or $data.grants.Count -gt 32) { exit 5 }
Get-DocumentDigest $bytes
foreach ($grant in $data.grants) {
  $path = $grant.file
  if ($grant.at -gt $q.at -or $grant.until -le $q.at -or $grant.until -ne ($grant.at + 86400000) -or
      $path -notmatch '\.(txt|md|pdf|docx|xlsx|pptx)$' -or
      $path.StartsWith($q.root, [StringComparison]::OrdinalIgnoreCase) -or
      $path.StartsWith($q.state, [StringComparison]::OrdinalIgnoreCase)) { '0' }
  else { [int](Test-DocumentPath $path $false) }
}
`;

export function windowsDocumentCheck(query, run = spawnSync) {
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = run(cmd, ['-NoProfile', '-NonInteractive', '-Command', documentQuery], {
    windowsHide: true, timeout: 6500, input: JSON.stringify(query), encoding: 'utf8',
  });
  if (result.error || result.status !== 0) throw new Error('文档属性核对未通过');
  const lines = result.stdout.trim().split(/\r?\n/);
  const hash = query.manifest ? lines.shift() : null;
  if ((query.manifest ? !/^[a-f0-9]{64}$/.test(hash) : lines.length !== query.files.length) ||
      lines.length > 32 || lines.some(line => !/^[01]$/.test(line))) throw new Error('文档属性核对未通过');
  return { hash, allowed: lines.map(line => line === '1') };
}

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
  fillNewPrivateFile(file, bytes);
}

// 同一个 PowerShell 进程逐一 CreateNew 并回读两个文件的 SID，两个都通过后才写入内容。
export function writePrivatePair(backup, original, tmp, next) {
  if (process.platform !== 'win32' || path.resolve(backup) === path.resolve(tmp) ||
      !windowsPrivate([backup, tmp], 'create')) throw new Error('无法创建受保护备份和暂存文件');
  fillNewPrivateFile(backup, original);
  fillNewPrivateFile(tmp, next);
}

function fillNewPrivateFile(file, bytes) {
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

// Run the same guarded steps as startup, without retrying elevation or
// processing credential files. PowerShell single quotes keep paths literal.
export function manualDirCommand(dir) {
  if (process.platform !== 'win32') return 'chmod 700 ' + "'" + dir.replaceAll("'", "'\\''") + "'";
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const helper = path.join(path.dirname(dir), 'tools/harden-acl.mjs');
  return '& ' + quote(process.execPath) + ' ' + quote(helper) + ' --elevated --state-only';
}
