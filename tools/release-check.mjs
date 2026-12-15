// 发布前自检（只读、离线）。不替代人工审查，只把“能把真实信息带进公开历史”的硬错误挡在提交前。
//
// 用法：npm run release:check
// 退出码：0 = 硬检查通过（仍需完成脚本末尾的人工清单）；1 = 有硬错误。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliveryClosure, deliveryInputs, inspectRelease, regularFile } from './release-files.mjs';
import { scanWorkspace } from './privacy-scan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function checkCandidate(root, { spawn } = {}) {
  const failures = [];
  const read = name => fs.readFileSync(regularFile(root, name), 'utf8').replace(/^\uFEFF/, '');
  const inspect = () => inspectRelease(root, JSON.parse(read('package.json')), spawn);
  let snapshot;
  try {
    snapshot = inspect();
    const { forbidden, missing, untracked, unstaged } = snapshot;
    if (forbidden) failures.push('Git 已跟踪禁入文件 ' + forbidden + ' 个');
    if (missing.length) failures.push('索引缺少交付文件 ' + missing.length + ' 个');
    if (untracked) failures.push('未跟踪的交付文件 ' + untracked + ' 个');
    if (unstaged) failures.push('工作树与索引不同的文件 ' + unstaged + ' 个');
  } catch {
    failures.push('无法确认 Git 索引，请检查 Git、合并冲突、链接或跳过检查的文件');
  }
  try {
    const rules = read('.gitignore').split(/\r?\n/).map(line => line.trim().replace(/^\//, ''));
    for (const rule of ['config.json', 'state/', 'audio/', 'tools/privacy-rules.json']) {
      if (!rules.includes(rule)) failures.push('.gitignore 缺少 ' + rule);
    }
  } catch {
    failures.push('无法读取 .gitignore');
  }
  for (const file of ['config.example.json', 'tools/privacy-rules.example.json']) {
    try { JSON.parse(read(file)); }
    catch { failures.push(file + ' 缺失或无法解析'); }
  }

  if (failures.length) return failures;
  try {
    const inputs = deliveryInputs(JSON.parse(read('package.json')));
    deliveryClosure(root, inputs, snapshot.paths);
  } catch (error) {
    failures.push(error.message === 'vm-required'
      ? '请使用 npm run release:check 启用模块解析'
      : '发布入口、静态依赖或贴纸资源不完整，请核对索引并执行 npm run test:release');
    return failures;
  }
  const checkScan = result => {
    if (result.source !== 'git ls-files' || result.incomplete.length) failures.push('隐私扫描未完整执行');
    if (result.findings.length) failures.push('隐私扫描命中 ' + result.findings.length + ' 处，请在本机复核');
  };
  const options = { spawn, expected: snapshot.paths };
  const scan = scanWorkspace(root, options);
  checkScan(scan);
  // Local exemptions must never weaken the clean-checkout rules.
  if (scan.rulesFromFile) checkScan(scanWorkspace(root, { ...options, localRules: false }));
  try {
    const after = inspect();
    if (after.fingerprint !== snapshot.fingerprint || after.unstaged || after.untracked || after.missing.length) {
      failures.push('扫描期间候选版本发生变化，请重新检查');
    }
  } catch {
    failures.push('无法复核候选版本');
  }
  return failures;
}

function main() {
  const failures = checkCandidate(ROOT);
  if (failures.length) {
    for (const failure of failures) console.error('  ✗ ' + failure);
    console.error('[release-check] 检查失败，禁止发布或推送');
    process.exitCode = 1;
    return;
  }
  console.log('\n[release-check] 硬检查通过。发布前仍需人工完成：');
  console.log('  1. 轮换 QQ 密码、SnowLuma 访问令牌、DSH 令牌、搜索 API Key');
  console.log('  2. 核对 config.example.json 的凭据、账号和名单均已留空，检查其余路径和网址');
  console.log('  3. 检查 personas/*.md 与 docs 中是否有真实昵称、群名、联系方式');
  console.log('  4. 用全新 clone 跑一次 npm ci && npm run verify，确认不依赖本机状态');
  console.log('  5. 确认 git 历史里没有曾经提交过 config.json/state/真实凭据');
}

if (import.meta.main ?? (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) main();
