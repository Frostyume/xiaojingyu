import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ticket = () => randomBytes(12).toString('hex');
const stat = filename => fs.lstatSync(filename, { throwIfNoEntry: false });
function requireMatch(test, reason) {
  if (!test) throw new Error(reason);
}

// Reject directory links and leaf aliases. Recheck every component on each
// replacement, including rollback, in case verification changed the tree.
function locate(base, rel, createDirs) {
  const parts = rel.split('/');
  requireMatch(parts.length > 0 && parts.every(name => name && name !== '.' && name !== '..' &&
    !/[:\\\0]/.test(name) && (process.platform !== 'win32' || !/[. ]$/.test(name))), '提案文件名无效');
  let parent = base;
  for (const part of ['', ...parts.slice(0, -1)]) {
    if (part) parent = path.join(parent, part);
    const current = stat(parent);
    if (!current && part && createDirs) {
      fs.mkdirSync(parent);
      createDirs.push(parent);
    } else if (current || !part) requireMatch(current?.isDirectory(), '目录不可用或是链接');
  }
  const file = path.join(parent, parts.at(-1));
  const st = stat(file);
  requireMatch(!st || (st.isFile() && st.nlink === 1), '目标不是独立的普通文件');
  return file;
}

function fingerprint(file) {
  if (!stat(file)) return null;
  const fd = fs.openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(65536);
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function copyChecked(from, to, expected) {
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  requireMatch(fingerprint(to) === expected, '复制后文件内容不一致');
}

function replaceFile({ root, rel, from, before, after, created, confirm, pending }) {
  const dst = locate(root, rel, created);
  const tmp = path.join(path.dirname(dst), '.whale-merge-' + ticket());
  // An unpublished copy never truncates an existing destination.
  requireMatch(!stat(tmp), '暂存文件冲突');
  pending.add(tmp);
  copyChecked(from, tmp, after);
  confirm();
  requireMatch(fingerprint(locate(root, rel)) === before, '目标内容发生变化');
  fs.renameSync(tmp, dst);
  pending.delete(tmp);
}

function backupFolder(backupRoot, id) {
  if (!stat(backupRoot)) fs.mkdirSync(backupRoot, { recursive: true });
  requireMatch(stat(backupRoot)?.isDirectory(), '备份目录不可用');
  const first = path.join(backupRoot, id);
  const dir = stat(first) ? first + '-' + ticket() : first;
  fs.mkdirSync(dir);
  return dir;
}

export function inspectProposalBatch({ root, worktree, changed }) {
  const unique = new Set();
  return changed.map(rel => {
    const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
    requireMatch(!unique.has(key), '改动路径重复');
    unique.add(key);
    const src = locate(worktree, rel), dst = locate(root, rel);
    const after = fingerprint(src);
    requireMatch(after, '隔离副本缺少文件 ' + rel);
    const before = fingerprint(dst);
    return { rel, before, after };
  });
}

// The approval is bound to the exact proposed bytes AND current baseline.
// Ephemeral delivery counters are deliberately absent from the decision.
export function proposalFileRevision({ root, worktree, id, plan, decision }) {
  return createHash('sha256').update(JSON.stringify([
    'proposal-batch-v1', id, path.resolve(root), path.resolve(worktree), decision, plan,
  ])).digest('hex');
}

// The caller owns proposal policy and the result record. Only a verified,
// published result counts as success. Never overwrite a newer decision.
export function applyProposalBatch({ root, worktree, backupRoot, id, changed, verify, confirm, publish, decision, expectedRevision }) {
  const applied = [], created = [], pending = new Set();
  let backupDir, report, phase = '预检';
  try {
    confirm();
    const plan = inspectProposalBatch({ root, worktree, changed });
    if (expectedRevision !== undefined && expectedRevision !== proposalFileRevision({ root, worktree, id, plan, decision })) {
      return { ok: false, error: '提案内容或原文件已变化，请重新核对并申请确认' };
    }
    phase = '备份';
    backupDir = backupFolder(backupRoot, id);
    for (const { rel, before } of plan) {
      if (before !== null) copyChecked(locate(root, rel), locate(backupDir, rel, []), before);
    }

    phase = '应用';
    for (const step of plan) {
      replaceFile({ ...step, root, from: locate(worktree, step.rel), created, confirm, pending });
      applied.push(step);
    }
    phase = 'verify';
    confirm();
    report = verify ? verify() : { ok: false, output: 'no-verify-runner' };
    requireMatch(report?.ok === true, 'verify 未通过');
    phase = '核对结果';
    for (const { rel, after } of plan) {
      requireMatch(fingerprint(locate(root, rel)) === after, '验证期间文件发生变化 ' + rel);
    }
    phase = '保存结果';
    confirm();
    publish({ status: 'merged', mergedAt: Date.now(), mergeBackup: path.basename(backupDir),
      mergedFiles: plan.map(({ rel, after }) => ({ rel, sha256: after })) });
    return { ok: true, changed: plan.map(item => item.rel), backedUp: true };
  } catch (error) {
    const rollbackErrors = [];
    for (const { rel, before, after } of applied.reverse()) {
      try {
        const dst = locate(root, rel);
        const actual = fingerprint(dst);
        if (actual === before) continue;
        requireMatch(actual === after, '发现其他修改，保留现场');
        if (before === null) fs.unlinkSync(dst);
        else replaceFile({ root, rel, from: locate(backupDir, rel), before: after, after: before,
          confirm() {}, pending });
        requireMatch(fingerprint(locate(root, rel)) === before, '回读原内容失败');
      } catch (err) { rollbackErrors.push(rel + ' · ' + String(err.message)); }
    }
    for (const file of pending) {
      try { if (stat(file)) fs.unlinkSync(file); }
      catch { rollbackErrors.push('暂存文件未清理 ' + path.basename(file)); }
    }
    for (const dir of created.reverse()) {
      try { if (stat(dir)?.isDirectory()) fs.rmdirSync(dir); }
      catch { rollbackErrors.push('新增目录保留 ' + path.relative(root, dir)); }
    }
    const reason = String(report?.ok !== true && report?.reason || error.message || phase).slice(0, 300);
    const output = String(report?.ok !== true && report?.output || reason).slice(-4000);
    const logPath = String(report?.logPath || '');
    const failure = { lastMergeAt: Date.now(), lastMergePhase: phase, lastMergeReason: reason,
      lastMergeLog: logPath, lastMergeError: output.slice(-1200), lastMergeRollbackErrors: rollbackErrors.slice(0, 20),
      ...(backupDir ? { mergeBackup: path.basename(backupDir) } : {}) };
    let recorded = false;
    try { confirm(); publish(failure); recorded = true; } catch { /* preserve a superseding decision */ }
    const outcome = rollbackErrors.length ? '回滚未完成，请核对备份' : applied.length ? '已回滚' : '未替换目标文件';
    return { ok: false, error: phase + '失败，' + outcome + (recorded ? '' : '。未写入旧提案结果'),
      rolledBack: !!applied.length && !rollbackErrors.length, rollbackErrors: rollbackErrors.slice(0, 10),
      reason, logPath, output, failing: Array.isArray(report?.failing) ? report.failing.slice(0, 10) : [] };
  }
}
