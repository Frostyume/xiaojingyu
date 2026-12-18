import { createHash } from 'node:crypto';
import os from 'node:os';
import { applyProposalBatch, inspectProposalBatch, proposalFileRevision } from './proposal-merge.js';
// 代码提案通道：提案/结果文件约定、隔离副本合并（备份、verify 门禁、失败回滚）。
// 纯文件操作，verify 与发送消息由调用方注入，方便单测。

import fs from 'node:fs';
import { atomicWriteJson } from '../kernel/state-file.js';
import path from 'node:path';

export const PROPOSAL_ID_RE = /^[a-z][a-z0-9_-]{1,40}$/;

export const RESULT_STATUSES = ['proposed', 'implementing', 'tested', 'failed', 'merged', 'rejected'];

export function defaultWorktreeDir() {
  return process.env.DEV_WORKTREE_DIR || path.join(os.homedir(), 'dsh-dev-worktrees');
}

function samePath(a, b) {
  const norm = (p) => {
    const resolved = path.resolve(String(p || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * 隔离副本必须恰好是 `<worktreeDir>/<id>`。
 * 结果里的 worktree 由执行会话回传，属于外部输入；直接拿它复制/递归删除，
 * 一旦被改成仓库根或任意路径，合并会覆盖源码、丢弃会删掉整个目录。
 */
export function resolveProposalWorktree({ id, worktree, worktreeDir = defaultWorktreeDir() } = {}) {
  if (!validProposalId(id)) return { ok: false, error: '提案 id 非法' };
  const raw = String(worktree || '').trim();
  if (!raw) return { ok: false, error: '缺少 worktree（隔离副本路径）' };
  const root = path.resolve(String(worktreeDir));
  const expected = path.join(root, id);
  if (!samePath(raw, expected)) {
    return { ok: false, error: `隔离副本路径必须是 ${expected}（收到 ${raw}）` };
  }
  try {
    const stat = fs.lstatSync(expected, { throwIfNoEntry: false });
    if (stat) {
      const base = fs.realpathSync(root), resolved = fs.realpathSync(expected);
      if (!stat.isDirectory() || !samePath(path.dirname(resolved), base) || !samePath(resolved, path.join(base, id))) {
        return { ok: false, error: '隔离副本不是指定目录下的独立目录' };
      }
    }
  } catch { return { ok: false, error: '无法核实隔离目录' }; }
  return { ok: true, worktree: expected };
}

export function validProposalId(id) {
  return PROPOSAL_ID_RE.test(String(id || ''));
}

export function proposalFile(dir, id) {
  return path.join(dir, `${id}.json`);
}

export function resultFile(dir, id) {
  return path.join(dir, `${id}.result.json`);
}

export function patchFile(dir, id) {
  return path.join(dir, `${id}.patch`);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, value) {
  return atomicWriteJson(file, value);
}

export function createProposal({ dir, id, feature, now = Date.now() }) {
  if (!validProposalId(id)) return { ok: false, error: '提案 id 必须是 2–41 位小写字母/数字/下划线/连字符，且以字母开头' };
  if (readProposal(dir, id)?.rejectedAt) return { ok: false, error: '已拒绝的提案不能重新启用，请使用新编号' };
  const proposal = { id, feature, createdAt: now };
  writeJson(proposalFile(dir, id), proposal);
  return { ok: true, proposal };
}

export function readProposal(dir, id) {
  return readJson(proposalFile(dir, id));
}

export function readResult(dir, id) {
  const result = readJson(resultFile(dir, id));
  const proposal = readProposal(dir, id);
  if (proposal?.id === id && proposal.rejectedAt) {
    return { id, status: 'rejected', rejectedAt: proposal.rejectedAt, artifactsRetained: true };
  }
  return result;
}

export function writeResult(dir, id, result) {
  writeJson(resultFile(dir, id), { ...result, id });
}

export function listProposals(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((file) => file.endsWith('.json') && !file.endsWith('.result.json'))
    .map((file) => {
      const id = file.replace(/\.json$/, '');
      return { id, proposal: readProposal(dir, id), result: readResult(dir, id) };
    })
    .filter((item) => item.proposal || item.result);
}

export function proposalSummary({ id, proposal, result }) {
  return {
    id,
    label: String(proposal?.feature?.label || ''),
    status: String(result?.status || 'proposed'),
    summary: String(result?.diffStat || '').slice(0, 300),
    changed: Array.isArray(result?.changed) ? result.changed : [],
    worktree: String(result?.worktree || ''),
    error: String(result?.error || ''),
    noticeState: result?.notice?.state || null,
    reviewState: result?.notice?.review || null,
    notified: result?.notified === true
  };
}

/**
 * 归一化 Qoder 会话回传的结果；只接受 tested/failed，改动必须是仓库相对路径。
 * 返回 { ok, result } 或 { ok:false, error }。
 */
export function normalizeProposalResult(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const status = String(value.status || '').trim();
  if (!['tested', 'failed'].includes(status)) return { ok: false, error: `status 必须是 tested/failed（收到 ${status || '空'}）` };
  const worktree = String(value.worktree || '').trim();
  if (!worktree) return { ok: false, error: '缺少 worktree（隔离副本路径）' };
  const changed = [];
  for (const rel of Array.isArray(value.changed) ? value.changed : []) {
    const safe = safeRelTarget(rel);
    if (!safe) return { ok: false, error: `改动路径不安全：${String(rel)}` };
    if (!changed.includes(safe)) changed.push(safe);
  }
  if (status === 'tested' && !changed.length) return { ok: false, error: 'tested 结果必须列出至少一个改动文件' };
  return {
    ok: true,
    result: {
      status,
      worktree,
      changed,
      diffStat: String(value.diffStat || '').slice(0, 4000),
      logPath: String(value.logPath || '').slice(0, 400),
      error: String(value.error || '').slice(0, 1000),
      finishedAt: Number(value.finishedAt) || Date.now()
    }
  };
}

/** 仓库内相对路径；拒绝绝对路径、盘符、..、空串。 */
export function safeRelTarget(rel) {
  const raw = String(rel ?? '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  if (raw.startsWith('/')) return '';
  if (/^[a-zA-Z]:/.test(raw)) return '';
  const parts = raw.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.includes('..')) return '';
  return parts.join('/');
}

export function notificationFor(result) {
  if (!result || result.notified === true) return null;
  if (result.status === 'tested') {
    return `【代码提案完成】${result.id}
测试通过，改动 ${result.changed?.length || 0} 个文件。
${String(result.diffStat || '').slice(0, 500)}
回「合并 ${result.id}」我会二次确认后合并；回「丢弃 ${result.id}」放弃。`;
  }
  if (result.status === 'failed') {
    return `【代码提案失败】${result.id}
${String(result.logPath || result.error || '').slice(0, 120)}
可让我查看日志后重试，或丢弃提案。`;
  }
  return null;
}

function reviewedProposal({ dir, id, worktreeDir }) {
  if (!validProposalId(id)) return { ok: false, error: '提案 id 非法' };
  const result = readResult(dir, id);
  if (!result) return { ok: false, error: '提案结果不存在' };
  if (result.status !== 'tested') return { ok: false, error: '提案尚未通过测试（当前 ' + (result.status || '未知') + '）' };
  const checked = normalizeProposalResult(result);
  if (!checked.ok) return { ok: false, error: checked.error };
  const located = resolveProposalWorktree({ id, worktree: result.worktree, worktreeDir });
  if (!located.ok) return { ok: false, error: located.error };
  if (!fs.existsSync(located.worktree)) return { ok: false, error: '隔离副本已被清理，无法合并' };
  const { notified, notifiedAt, notifyAttempts, notifyError, notice, ...review } = result;
  const proposal = readProposal(dir, id);
  if (proposal?.id !== id || proposal.rejectedAt || (result.id && result.id !== id)) {
    return { ok: false, error: '原提案缺失、已拒绝或编号不符' };
  }
  return { ok: true, id, result, worktree: located.worktree, changed: checked.result.changed,
    decision: [proposal, review] };
}

export function proposalMergeRevision({ dir, id, root, worktreeDir }) {
  const reviewed = reviewedProposal({ dir, id, worktreeDir });
  if (!reviewed.ok) throw new Error(reviewed.error);
  const plan = inspectProposalBatch({ ...reviewed, root });
  return proposalFileRevision({ ...reviewed, root, plan });
}

export function mergeProposal({ dir, id, root, backupRoot, verify, worktreeDir, expectedRevision }) {
  const reviewed = reviewedProposal({ dir, id, worktreeDir });
  if (!reviewed.ok) return reviewed;
  const original = JSON.stringify([reviewed.decision[0], reviewed.result]);
  const confirm = () => {
    if (JSON.stringify([readProposal(dir, id), readResult(dir, id)]) !== original) throw new Error('提案状态已变更，请重新核对');
  };
  return applyProposalBatch({ ...reviewed, root, backupRoot, verify, confirm, expectedRevision,
    publish: patch => atomicWriteJson(resultFile(dir, id), { ...reviewed.result, ...patch }, { beforeReplace: confirm }),
  });
}

// 主人拒绝保存在提案本身。执行者迟到的结果文件不能让已拒绝的提案再次进入合并或通知。
function rejectionSnapshot(dir, id) {
  if (!validProposalId(id)) throw new Error('提案编号无效');
  const proposal = readProposal(dir, id);
  if (!proposal || proposal.id !== id) throw new Error('无法核对原提案');
  if (proposal.rejectedAt) throw new Error('提案已拒绝');
  const result = readResult(dir, id);
  if ((!result && fs.existsSync(resultFile(dir, id))) || (result?.id && result.id !== id)) {
    throw new Error('提案结果与编号不符');
  }
  if (result && !['tested', 'failed'].includes(result.status)) throw new Error('该提案当前不可拒绝');
  const revision = createHash('sha256').update(JSON.stringify([
    'reject', id, proposal, result ? noticeVersion(proposal, result) : null,
  ])).digest('hex');
  return { proposal, revision };
}

export function proposalRejectionRevision({ dir, id }) {
  return rejectionSnapshot(dir, id).revision;
}

export function recordProposalRejection({ dir, id, expectedRevision }) {
  try {
    const { proposal, revision } = rejectionSnapshot(dir, id);
    const confirm = current => {
      if (current !== revision || (expectedRevision !== undefined && current !== expectedRevision)) {
        throw new Error('提案或结果已变化，请核对后重新申请');
      }
    };
    confirm(revision);
    atomicWriteJson(proposalFile(dir, id), { ...proposal, rejectedAt: Date.now() }, {
      beforeReplace() { confirm(proposalRejectionRevision({ dir, id })); },
    });
    if (readResult(dir, id)?.status !== 'rejected') throw new Error('未能核对提案拒绝记录');
    return { ok: true, id, artifactsRetained: true, worktreeSkipped: true };
  } catch (error) { return { ok: false, error: error.message }; }
}

// 旧的本地清理接口。远程主人拒绝不调用此函数，不删除副本或补丁。
export function rejectProposal({ dir, id, worktree, worktreeDir }) {
  if (!validProposalId(id)) return { ok: false, error: '提案 id 非法' };
  const result = readResult(dir, id);
  const raw = String(worktree || result?.worktree || '').trim();
  const located = raw ? resolveProposalWorktree({ id, worktree: raw, worktreeDir }) : { ok: false, error: '' };
  if (result) writeResult(dir, id, { ...result, status: 'rejected', rejectedAt: Date.now() });
  let skipped = !located.ok && Boolean(raw);
  if (located.ok) {
    // 只删验证过的 <worktreeDir>/<id>；路径再奇怪也不碰。
    try { fs.rmSync(located.worktree, { recursive: true, force: true }); } catch { skipped = true; }
  }
  try { fs.rmSync(patchFile(dir, id), { force: true }); } catch {}
  return {
    ok: true,
    id,
    worktree: located.ok ? located.worktree : '',
    worktreeSkipped: skipped,
    error: located.ok ? '' : located.error
  };
}

/**
 * 交给 Qoder 会话的自包含任务文本（含回传路径约定）。
 * 只描述任务和边界，不包含 token、QQ 号或真实群号。
 */
export function buildQoderTaskPrompt({ id, feature, root, worktreeDir }) {
  const label = String(feature?.label || id);
  const requirement = String(feature?.action?.text || feature?.description || '').slice(0, 2000);
  const resultPath = path.join(root, 'state', 'dev-proposals', `${id}.result.json`);
  const worktree = worktreeDir ? path.join(worktreeDir, id) : '';
  return [
    `在隔离副本中实现一个代码类功能；不要修改主工作区。`,
    `提案 id：${id}`,
    `功能：${label}`,
    `需求：${requirement}`,
    worktree ? `隔离副本：${worktree}（从主工作区复制，排除 node_modules/state/audio/秘密配置；可用 junction 复用 node_modules）` : '',
    `工作步骤：`,
    `1. 在隔离副本内实现改动；`,
    `2. 在隔离副本执行 npm run verify，必须全绿；`,
    `3. 生成 diff（git diff 或文件对比），统计改动文件与增删行数；`,
    `4. 把结果写入主工作区文件：${resultPath}`,
    `   字段：{ "status": "tested" | "failed", "worktree": "<隔离副本绝对路径>", "changed": ["仓库相对路径"], "diffStat": "...", "logPath": "...", "error": "" }`,
    `5. 不要合并、不要提交、不要 push；不要向 QQ 或群发送任何消息。`,
    `回传后由桥接私聊主人，等主人确认才会合并。`
  ].filter(Boolean).join('\n');
}

function noticeVersion(proposal, result) {
  const { notified, notifiedAt, notifyAttempts, notifyError, notice, ...rest } = result;
  return createHash('sha256').update(JSON.stringify([proposal, rest])).digest('hex');
}

function noticeDigest(key, id, version, text) {
  return 'dev-proposal:' + createHash('sha256').update(JSON.stringify([key, id, version, text])).digest('hex');
}

// A terminal send is evidence only for the same revision and destination.
function matchesNotice(item, ownerKey, id, notice) {
  return item?.key === ownerKey && item.kind === 'dev-proposal' && item.payload?.proposalId === id &&
    item.dedupeKey === notice.key && typeof item.payload.text === 'string' &&
    notice.key === noticeDigest(ownerKey, id, notice.version, item.payload.text);
}

export function allowProposalDelivery(dir, ownerKey, item, now = Date.now()) {
  const id = item?.payload?.proposalId;
  if (!validProposalId(id) || !ownerKey) return false;
  const result = readResult(dir, id);
  const notice = result?.notice;
  return !!notice && notice.state === 'pending' && result.notified !== true &&
    notice.created <= now && now < notice.until && notice.version === noticeVersion(readProposal(dir, id), result) &&
    matchesNotice(item, ownerKey, id, notice);
}

function confirmedNotice(row, ownerKey, id, notice, now) {
  return matchesNotice(row, ownerKey, id, notice) && row.state === 'sent' &&
    Number.isSafeInteger(row.sentAt) && Number.isSafeInteger(notice.created) &&
    row.sentAt >= notice.created && row.sentAt <= now &&
    /^-?[1-9]\d*$/.test(String(row.result?.message_id ?? ''));
}

// 仅恢复已核实的复核入箱。此处永不重发 QQ，也不信任执行者自行写入的 notified 标记。
export function queueProposalReview({ dir, id, ownerKey, status, outbox, enqueue, now = Date.now }) {
  if (!outbox || !validProposalId(id) || !['tested', 'failed'].includes(status)) return false;
  const result = readResult(dir, id);
  const notice = result?.notice;
  if (result?.status !== status || (result.id && result.id !== id) || result.notified !== true ||
      notice?.state !== 'sent' || notice.review !== 'pending') return false;
  const proposal = readProposal(dir, id);
  if (!proposal || notice.version !== noticeVersion(proposal, result) ||
      typeof notice.key !== 'string' || !/^dev-proposal:[0-9a-f]{64}$/.test(notice.key)) return false;
  const receipt = outbox.findByDedupe(notice.key);
  if (!confirmedNotice(receipt, ownerKey, id, notice, now()) || receipt.sentAt !== result.notifiedAt) return false;

  const payload = enqueue(notice.key);
  if (!payload?.items?.some(item => item?.id === id && item.reason === 'result:' + status &&
      item.reviewKey === notice.key)) throw new Error('缺少主控收件箱回执');
  const next = { ...result, notice: { ...notice, review: 'queued', queuedAt: now() } };
  saveNoticeVersion(dir, id, result, notice.version, next);
  return true;
}

function saveNoticeVersion(dir, id, result, version, next) {
  atomicWriteJson(resultFile(dir, id), next, {
    beforeReplace() {
      if (JSON.stringify(readResult(dir, id)) !== JSON.stringify(result) ||
          noticeVersion(readProposal(dir, id), result) !== version) throw new Error('通知期间提案已变化');
    },
  });
}

export async function deliverProposalNotice({ dir, ownerKey, item, outbox, textFor, sendDirect, now = Date.now }) {
  const { id, proposal } = item;
  let result = item.result;
  if (!validProposalId(id) || !proposal || !result || result.notified === true ||
      !['tested', 'failed'].includes(result.status) || (result.id && result.id !== id)) return false;
  const version = noticeVersion(proposal, result);
  function save(patch) {
    const next = { ...result, ...patch };
    saveNoticeVersion(dir, id, result, version, next);
    result = next;
  }
  let notice = result.notice;
  let at;
  if (!notice) {
    if ((Number(result.notifyAttempts) || 0) >= 2) return false;
    const { text, expiresAt } = textFor();
    if (!text) return false;
    const created = now(), until = Math.min(created + 10 * 60000, expiresAt ?? Infinity);
    if (!(until > created)) return false;
    notice = { version, key: noticeDigest(ownerKey, id, version, text), created, until,
      state: outbox ? 'pending' : 'unconfirmed' };
    // Reserve before any I/O. An interrupted direct send must never auto-repeat.
    save({ notice, notified: false, notifyAttempts: (Number(result.notifyAttempts) || 0) + 1 });
    if (outbox) {
      await outbox.sendNow({ key: ownerKey, kind: 'dev-proposal', dedupeKey: notice.key, payload: { proposalId: id, text } });
    } else {
      if (await sendDirect(ownerKey, text) !== true) return false;
      at = now();
    }
  } else if (notice.version !== version || notice.state !== 'pending' || !outbox) return false;

  if (outbox) {
    const row = outbox.findByDedupe(notice.key);
    const matches = matchesNotice(row, ownerKey, id, notice);
    if (matches && ['pending','sending'].includes(row.state)) return false;
    if (!confirmedNotice(row, ownerKey, id, notice, now())) {
      save({ notice: { ...notice, state: 'unconfirmed' }, notifyError: '未核实投递结果，请人工核对' });
      return false;
    }
    at = row.sentAt;
  }
  save({ notice: { ...notice, state: 'sent', review: outbox ? 'pending' : 'manual' },
    notified: true, notifiedAt: at, notifyError: '' });
  return true;
}
