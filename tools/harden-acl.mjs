// state/ 目录权限收紧的「可提权」入口。
//
// 为什么需要单独一个文件：
//   Windows 上收紧 ACL 需要对该目录有 WRITE_DAC。**正常情况下目录属主本来就有**，
//   所以这个脚本只是"设一次就走"，不会每次启动都弹 UAC；只有当系统策略把属主权限也收走、
//   或目录属于别的账户时，才会用 Start-Process -Verb RunAs 提权重试一次。
//
// 设计原则（必须是"零 bug 风险"的那种实用主义）：
//   1) 失败返回非零退出码，避免在保护失败时继续启动。
//   2) 权限工具单独解析参数。启动时仍须检查配置和备份。
//   3) 输出给人看：中文、直白、给出下一步。
//
// ⚠️ 具体的 icacls 逻辑**不在本文件**，而是与桥接进程共用 `runtime/kernel/state-acl.mjs`。
// 这套逻辑曾经在这里和 app/whale.js 里各写一份，两份带着同一个 bug：
// `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` 会把子文件 DACL 清空
// （(OI)(CI) 是目录专用标志，套到文件上失败，而 /inheritance:r 已经摘掉了继承 ACE），
// 加上回读自检被 Low 完整性标签行的 (I) 误判，导致**每次启动都重跑一次这个破坏性命令**。
// 合并成一份，从结构上杜绝再次漂移。
//
// 用法：node tools/harden-acl.mjs [--quiet]
//   --quiet 时只在真正做了事情/失败时输出（bin/boot.cmd 用这个模式）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hardenDir, hardenFile, isCredentialName, isBridgeSnapshotName, areFilesHardened, isHardened, manualDirCommand } from '../runtime/kernel/state-acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
const quiet = process.argv.includes('--quiet');
// 提权子进程只重试预授权被拒的目录操作，不重复处理凭据，也不再请求提权。
const isElevatedRun = process.argv.includes('--elevated');
const directoryOnly = isElevatedRun && process.argv.includes('--state-only');

function say(msg) { if (!quiet) console.log(msg); }
function sayAlways(msg) { console.log(msg); }

// state/ 之外的凭据文件：config.json 里是真实的 SnowLuma OneBot accessToken ——
// 拿到它等于拿到 QQ 账号的收发控制权。它跟 state/ 一样在仓库树里，继承来的 ACE 同样
// 对 BUILTIN\Users 可读，所以一并收紧。
const SECRET_FILES = directoryOnly ? [] : fs.readdirSync(ROOT).filter(isCredentialName)
  .map((name) => path.join(ROOT, name))
  .filter((file) => fs.existsSync(file));

/** 用 UAC 提权跑一次自己，然后回读确认。返回 { ok, detail }。 */
function elevateAndRetry() {
  if (process.platform !== 'win32') return { ok: false, detail: '非 Windows 平台不需要提权' };
  const script = fileURLToPath(import.meta.url);
  // -Wait 让父进程等到子进程结束；用户点"否"时 Start-Process 会抛错，这里要吞掉。
  //
  // 路径经**环境变量**传入，不拼进 -Command 字符串：Node 安装路径或脚本路径里只要
  // 有一个双引号，字符串拼接就会被写出引号边界；反引号或 $(...) 更会直接在
  // **提权后**的 PowerShell 里执行。环境变量由 PowerShell 当普通字符串读取，
  // 从构造上消除了转义/注入面。
  const ps = [
    '$ErrorActionPreference = "Stop";',
    'try {',
    '  $arguments = ([string][char]34) + $env:DSH_HARDEN_SCRIPT + ([string][char]34) + " --elevated --state-only --quiet";',
    '  $child = Start-Process -FilePath $env:DSH_HARDEN_NODE -ArgumentList $arguments -Verb RunAs -Wait -PassThru -WindowStyle Hidden;',
    '  exit $child.ExitCode',
    '} catch { exit 2 }'
  ].join(' ');
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    env: { ...process.env, DSH_HARDEN_NODE: process.execPath, DSH_HARDEN_SCRIPT: script }
  });
  if (res.error) return { ok: false, detail: `无法启动提权进程：${res.error.message}` };
  if (res.status === 2) return { ok: false, detail: '用户取消了 UAC 提权' };
  if (res.status === 0 && isHardened(STATE_DIR)) return { ok: true, detail: '提权后已收紧' };
  return { ok: false, detail: res.status === 0 ? '提权进程结束但权限仍未收紧' : `提权进程退出码 ${res.status}` };
}

/** 收紧凭据文件；返回仍未收紧的个数。 */
function hardenSecretFiles() {
  if (areFilesHardened(SECRET_FILES)) return 0;
  let stillOpen = 0;
  for (const file of SECRET_FILES) {
    const label = path.relative(ROOT, file);
    if (isHardened(file)) { say(`[harden-acl] ${label} 权限已收紧，无需处理`); continue; }
    const result = hardenFile(file);
    if (result.ok) sayAlways(`[harden-acl] ✅ 已收紧 ${label} 权限（只保留当前用户 / SYSTEM / Administrators）。`);
    else { stillOpen += 1; sayAlways(`[harden-acl] ⚠️ 未能收紧 ${label}（${result.detail}）。`); }
  }
  return stillOpen;
}

// 凭据文件放在所有 state/ 分支之前：这样即使 state/ 已经收紧、脚本原本会提前 exit，
// 它们也一定会被收一遍。
// External archives are opt-in only. Never change the ACL of a mixed-use parent directory.
const archiveIndex = process.argv.indexOf('--backup-dir');
if (!directoryOnly && archiveIndex >= 0) {
  const dir = process.argv[archiveIndex + 1];
  if (!dir || !path.isAbsolute(dir) || !fs.lstatSync(dir).isDirectory()) throw new Error('需要备份目录的绝对路径');
  const files = fs.readdirSync(dir).filter(isBridgeSnapshotName);
  if (!files.length) throw new Error('未找到匹配的数据库快照');
  SECRET_FILES.push(...files.map(name => path.join(dir, name)));
}
if (!directoryOnly && (hardenSecretFiles() > 0 || !areFilesHardened(SECRET_FILES))) process.exit(1);

if (!fs.existsSync(STATE_DIR)) {
  say(`[harden-acl] state/ 还不存在（首次启动时桥接会创建并自行收紧）：${STATE_DIR}`);
  process.exit(0);
}

if (isHardened(STATE_DIR)) {
  say(`[harden-acl] state/ 权限已收紧，无需处理：${STATE_DIR}`);
  process.exit(0);
}

sayAlways('[harden-acl] 无法确认 state/ 的访问权限，请注意令牌与聊天记录的保护。');
sayAlways(`[harden-acl] 正在核对并尝试收紧：${STATE_DIR}`);

let result = hardenDir(STATE_DIR);
if (!result.ok && result.retryable === true && !isElevatedRun) {
  sayAlways(`[harden-acl] 直接收紧失败（${result.detail}），改用管理员权限重试（会弹出 UAC 确认框）…`);
  result = elevateAndRetry();
}

if (result.ok) {
  sayAlways('[harden-acl] ✅ 已收紧 state/ 权限（只保留当前用户 / SYSTEM / Administrators）。');
  process.exit(0);
}

sayAlways(`[harden-acl] ⚠️ 未能收紧（${result.detail}）。守护启动已中止，本机其他用户可能读到 state/ 里的令牌与聊天记录。`);
sayAlways('[harden-acl] 检查目录与子项后，可在同一账户的管理员 PowerShell 中重试目录修复：');
sayAlways(`             ${manualDirCommand(STATE_DIR)}`);
process.exit(1);
