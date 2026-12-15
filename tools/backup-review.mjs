// Offline only. The caller explicitly selects an isolated copy of state/.
// Never follow a path from an outbox row, load config, or infer a delivery receipt.
import { BudgetStore } from '../runtime/kernel/budget.js';
import { inspectUsageJournal } from '../services/social/token-ledger.js';
import { isDeepStrictEqual } from 'node:util';
import { SessionMapStore, readResetCheckpoint, validateSessionMap, validateResetVersion, restoreMessageWindow } from '../runtime/kernel/session-map.js';
import { loadReminderStore } from '../services/social/reminders.js';
import fs from 'node:fs';
import path from 'node:path';
import { inspectDailySnapshot } from '../runtime/kernel/db.js';
import { Outbox, ReplyCheckpoints } from '../runtime/kernel/outbox.js';
import { shareDraftMatches, validateCommentState } from '../runtime/persona/share-guard.js';
import { normalizePendingLifeShare } from '../runtime/persona/life-share.js';
import { loadShareState } from '../runtime/share/share-state.js';

const samePath = (a, b) => path.relative(a, b) === '';
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function directoryStamp(dir) {
  if (!path.isAbsolute(dir) || /^[/\\]{2}/.test(dir)) throw new Error('Expected a local absolute state directory');
  try {
    const stat = fs.lstatSync(dir, { bigint: true });
    if (stat.isDirectory() && samePath(dir, fs.realpathSync.native(dir))) return [stat.dev, stat.ino].join('/');
  } catch { /* redact filesystem details */ }
  throw new Error('Invalid share state directory');
}

const usageFile = 'token-usage.jsonl';
function fileStamp(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (!stat.size && path.basename(file) !== usageFile)) throw new Error('Invalid state file');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

function readInner(file) {
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!object(state) || (state.pendingShare != null && !object(state.pendingShare))) throw new Error('Invalid inner state');
  const pendingLifeShare = normalizePendingLifeShare(state.pendingLifeShare);
  if (state.pendingLifeShare?.delivery !== undefined && !pendingLifeShare) throw new Error('Invalid life share');
  return { pendingLifeShare, pendingShare: state.pendingShare, pendingDraft: state.pendingDraft,
    invalidLife: state.pendingLifeShare != null && !pendingLifeShare };
}

// An approval can be marked before a send is queued. Posts and comment
// replies can also bypass the text outbox entirely. Inspect both directions.
function reviewApprovals(files) {
  const inner = files.read('inner-life.json', readInner);
  const modules = files.read('share-modules.json', loadShareState);
  const comments = files.read('qzone-comments.json', file =>
    validateCommentState(JSON.parse(fs.readFileSync(file, 'utf8'))));
  const state = inner.state;
  const invalid = state?.invalidLife || (state?.pendingDraft != null && !object(state.pendingDraft));
  const status = { inner: invalid ? 'unavailable' : inner.status, modules: modules.status, comments: comments.status };
  const byKind = { posts: 0, replies: 0, groups: 0, life: 0, modules: 0 };
  let unsubmittedDrafts = 0, pendingDeliveries = 0;
  function check(kind, draft) {
    if (!object(draft)) return;
    if (Object.hasOwn(draft, 'delivery')) {
      byKind[kind]++;
      pendingDeliveries++;
    } else unsubmittedDrafts++;
  }
  check('posts', state?.pendingDraft);
  check('groups', state?.pendingShare);
  check('life', state?.pendingLifeShare);
  check('replies', comments.state?.pendingCommentReply);
  for (const module of Object.values(modules.state?.modules ?? {})) check('modules', module.pending);
  return { files: status, byKind, pendingDeliveries, unsubmittedDrafts };
}

function companionFiles(dir, sourcePath, snapshot) {
  const directory = directoryStamp(dir);
  const loaded = new Map();
  function read(name, load) {
    if (!loaded.has(name)) {
      const file = path.join(dir, name);
      let stamp;
      try {
        if (samePath(file, sourcePath) || samePath(file, snapshot)) throw new Error('Conflicting paths');
        stamp = fileStamp(file);
      } catch (error) {
        const status = error?.code === 'ENOENT' ? 'missing' : 'unavailable';
        loaded.set(name, { file, status });
      }
      if (stamp) {
        try { loaded.set(name, { file, stamp, status: 'loaded', state: load(file) }); }
        catch { loaded.set(name, { file, stamp, status: 'unavailable' }); }
      }
    }
    return loaded.get(name);
  }
  return {
    read,
    compare(key, guard) {
      try {
        const module = guard.source === 'module';
        const { state } = module ? read('share-modules.json', loadShareState) : read('inner-life.json', readInner);
        if (!state) return 'unavailable';
        const draft = module ? state.modules[guard.moduleId]?.pending
          : guard.source === 'life' ? state.pendingLifeShare : state.pendingShare;
        return shareDraftMatches(key, guard, draft) ? 'matched' : 'mismatch';
      } catch { return 'unavailable'; }
    },
    verify() {
      try {
        if (directoryStamp(dir) !== directory) throw new Error();
        for (const { file, stamp, status } of loaded.values()) {
          if (stamp && fileStamp(file) !== stamp) throw new Error();
          if (status === 'missing' && fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error();
        }
      } catch { throw new Error('Share state changed during verification'); }
    }
  };
}

function reviewUsage(db, files) {
  const store = new BudgetStore({ db });
  const storedSteps = db.get('SELECT COUNT(*) AS n FROM usage_ledger').n;
  const journal = files.read(usageFile, file => {
    const raw = fs.readFileSync(file, 'utf8');
    return { journal: raw.length ? 'loaded' : 'empty',
      ...inspectUsageJournal(raw, sample => store.reviewSample(sample)) };
  });
  const usage = { storedSteps, journal: journal.status, ...journal.state };
  usage.reviewRequired = usage.journal === 'unavailable' || (usage.journal === 'missing' && storedSteps > 0)
    || usage.pendingBudget > 0 || usage.unverifiedReceipts > 0 || usage.invalidBudget > 0 || usage.droppedLines > 0;
  return usage;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

// The mirror can be stale even when both JSON documents look plausible.
// Compare its actual rows as well as the marker. Do not run journal recovery.
function reviewSessions(db, files) {
  const primary = files.read('sessions.json', file => {
    const state = readJson(file);
    validateSessionMap(state);
    return state;
  });
  const chat = files.read('simulation.json', readJson);
  const state = primary.state;
  const report = { mapping: primary.status, reset: 'unavailable', conversations: chat.status, unread: null, privateSessions: null };
  if (state) {
    const mirror = db.all('SELECT key, session_id, policy_json FROM session_map');
    const store = new SessionMapStore({ db });
    let guardsMatch = false;
    try {
      const saved = store.readPrivateTurns();
      report.privateSessions = new Set([...Object.keys(saved), ...Object.keys(state.privateTurns ?? {})]).size;
      guardsMatch = isDeepStrictEqual(saved, state.privateTurns ?? {});
    } catch { /* unreadable privacy metadata cannot certify a matching backup */ }
    const same = guardsMatch && store.canRestore(state.sessionMapRevision)
      && mirror.length === Object.keys(state.sessions).length && mirror.every(row => {
        if (!Object.hasOwn(state.sessions, row.key) || state.sessions[row.key] !== row.session_id) return false;
        const policy = state.sessionPolicies?.[row.key] ?? null;
        try { return isDeepStrictEqual(row.policy_json == null ? null : JSON.parse(row.policy_json), policy); }
        catch { return false; }
      });
    report.mapping = !same ? 'mismatch' : state.sessionMapRevision ? 'matched' : 'unversioned';
  }
  if (chat.status === 'loaded') {
    const entries = chat.state?.conversations;
    let count = 0;
    const valid = object(entries) && Object.entries(entries).every(([key, value]) => {
      if (!/^(group|private):\d+$/.test(key) || !object(value)
          || (value.unread !== undefined && !Array.isArray(value.unread))
          || (value.recentMessages !== undefined && !Array.isArray(value.recentMessages))) return false;
      const window = restoreMessageWindow(value);
      if (!window) return false;
      count += window.unread.length;
      return true;
    });
    report.conversations = valid ? 'valid' : 'invalid';
    if (valid) report.unread = count;
  }
  // Presence alone requires review. Do not read or complete a JSON-mode journal.
  if (files.read('session-reset.json', () => true).status !== 'missing'
      || db.get("SELECT 1 FROM meta WHERE key='pending-chat-reset'")) {
    report.reset = 'pending';
  } else if (state && object(chat.state)) {
    try {
      const fence = readResetCheckpoint(db);
      const revision = validateResetVersion(state, fence);
      if (chat.state.resetRevision !== revision || (!fence && (revision !== undefined
          || Object.keys(state.deliveryEpochs ?? {}).length))) report.reset = 'mismatch';
      else report.reset = fence ? 'matched' : 'none';
    } catch { report.reset = 'mismatch'; }
  }
  return report;
}

// Check both directions. A missing tail, an old JSON attempt paired with a
// newer outbox, and an orphaned scheduled job are different recovery hazards.
function reviewReminders(db, files) {
  const ledger = files.read('reminders.json', loadReminderStore);
  const report = { ledger: ledger.status, matchedParts: 0, unmatchedParts: 0, legacyParts: 0,
    inFlightParts: 0, missingReceipts: 0, unconfirmedDirect: 0, conflicts: 0, unmatchedJobs: 0, heldByJob: 0, settledPending: 0 };
  const items = new Map((ledger.state?.reminders ?? []).map(item => [item.id, item]));
  const receipts = new Map();
  const displaced = items.size ? Outbox.displacedReminderIds(db) : null;
  for (const [id, item] of items) {
    if (item.status !== 'pending') continue;
    const { receipt: state, hold } = Outbox.reminderReview(db, item, { displaced });
    if (hold === 'review' || hold === 'stopped') report.heldByJob++;
    receipts.set(id, state);
    if (item.unconfirmedAt && state !== 'sent') report.unconfirmedDirect++;
    if (item.outboxAt && !state) report.missingReceipts++;
    if (hold === 'review' || state === 'conflict' || state === 'incomplete') report.conflicts++;
    if (['sent', 'cancelled', 'dead', 'failed'].includes(state)) report.settledPending++;
  }
  const parts = db.all("SELECT key, kind, state, dedupe_key, payload_json FROM outbox " +
    "WHERE state IN ('pending','sending','uncertain') AND (kind='reminder' OR dedupe_key GLOB 'reminder:*')");
  for (const row of parts) {
    if (row.state !== 'pending') report.inFlightParts++;
    const id = /^reminder:([^#]+)(?:#\d+)?$/.exec(row.dedupe_key)?.[1];
    const item = items.get(id);
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { /* counted below */ }
    if (!item || item.key !== row.key || item.unconfirmedAt || !['pending','sending','uncertain'].includes(receipts.get(id))
        || typeof payload?.text !== 'string' || !payload.text.trim()) report.unmatchedParts++;
    else if (row.kind !== 'reminder' || payload.reminderId !== id || !payload.reminderDigest || !payload.digest) report.legacyParts++;
    else report.matchedParts++;
  }
  for (const job of db.all("SELECT type, job_key, dedupe_key, payload_json FROM jobs " +
      "WHERE (type='reminder.due' OR dedupe_key GLOB 'reminder:*') AND state IN ('pending','running')")) {
    let id;
    try { id = JSON.parse(job.payload_json)?.reminderId; } catch { /* unmatched */ }
    const item = items.get(id);
    if (!item || item.status === 'cancelled' || job.type !== 'reminder.due'
        || job.job_key !== item.key || job.dedupe_key !== 'reminder:' + id) report.unmatchedJobs++;
  }
  return report;
}

export function inspectBackup(file, sourcePath, stateDir = null, { restore = false } = {}) {
  if (restore && !stateDir) throw new Error('Expected a local absolute state directory');
  let restoreReview;
  const report = inspectDailySnapshot(file, sourcePath, (rows, readBatch, all) => {
    const db = { all, get: (sql, ...params) => all(sql, ...params)[0] };
    Outbox.shareQuotaReceipts(db);
    const files = stateDir === null ? null : companionFiles(stateDir, sourcePath, file);
    const shares = Outbox.reviewShareRows(rows, readBatch, files?.compare);
    if (restore) {
      const sessions = reviewSessions(db, files);
      const chat = files.read('simulation.json', readJson);
      let replies;
      try { replies = new ReplyCheckpoints(db).load(chat.state?.replyCheckpoints); }
      catch { replies = { invalid: true }; }
      Object.assign(replies, Outbox.reviewReplyBatches(db));
      const r = reviewReminders(db, files);
      const approvals = reviewApprovals(files);
      const usage = reviewUsage(db, files);
      const invalidLifeBatches = Outbox.reviewLifeBatches(db);
      const reviewRequired = usage.reviewRequired || invalidLifeBatches > 0 || approvals.pendingDeliveries > 0 || Object.values(approvals.files).includes('unavailable')
        || sessions.privateSessions !== 0 || Boolean(replies.invalid || replies.conflicts || replies.invalidBatches || replies.legacyBatches) || sessions.mapping !== 'matched' || sessions.conversations !== 'valid'
        || !['none', 'matched'].includes(sessions.reset) || r.ledger !== 'loaded'
        || r.unmatchedParts > 0 || r.legacyParts > 0 || r.inFlightParts > 0 || r.missingReceipts > 0
        || r.unconfirmedDirect > 0 || r.conflicts > 0 || r.unmatchedJobs > 0 || shares.openParts !== shares.matched;
      // An unfinished submission may already have reached the provider.
      // Keep it separate from ordinary queued inbound and terminal refusals.
      const dispatchingInbound = db.get("SELECT COUNT(*) AS n FROM events WHERE direction='in' " +
        "AND processed_at IS NULL AND error='inbox:dispatching'").n;
      restoreReview = { sessions, replies, reminders: r, approvals, usage, invalidLifeBatches, dispatchingInbound, reviewRequired };
    }
    files?.verify();
    return shares;
  });
  if (!restore) return report;
  // Approval and ledger consistency alone cannot settle an external effect.
  // Use the counts from this same verified snapshot. The two older modes
  // still report unresolved effects without changing their exit semantics.
  if (restoreReview.dispatchingInbound || report.uncertainInbound || report.sendingOutbound ||
      report.uncertainOutbound || report.conflictingReceipts || report.unconfirmedRunningJobs || report.stoppedJobSettlements || report.unconfirmedDirectReplies ||
      report.unconfirmedLifeNotices || report.unconfirmedDirectReminders || report.shareReview.unclassifiedText) {
    restoreReview.reviewRequired = true;
  }
  return { ...report, restoreReview };
}

// Keep exit codes and redaction testable without starting a child process.
export function runBackupCheck(args, io = console) {
  let exitCode = 0;
  const restore = args[2] === '--check-state';
  const compare = args.length === 4 && (restore || args[2] === '--share-state') && Boolean(args[3]);
  if (args.length !== 2 && !compare) {
    io.error('用法  node tools/check-backup.mjs "<每日快照文件>" "<原数据库绝对路径>" [--share-state 或 --check-state "<隔离状态目录绝对路径>"]');
    exitCode = 2;
  } else {
    try {
      const report = inspectBackup(args[0], args[1], compare ? args[3] : null, { restore });
      io.log(JSON.stringify(report));
      const shares = report.shareReview;
      if (report.restoreReview?.reviewRequired) {
        io.error('数据库副本校验通过，仍有记录冲突、证据缺失或执行结果待确认。请核对配套状态、收发回执和任务记录，勿直接恢复投递或任务。');
        exitCode = 3;
      } else if (compare && shares.openParts !== shares.matched) {
        io.error('数据库副本校验通过，但部分分享缺少可匹配的审批证据。恢复出站前请人工核对。');
        exitCode = 3;
      } else {
        io.error('数据库副本校验通过。恢复前仍须核对配套状态、当前审批条件和快照后的实际投递回执。');
      }
      if (report.restoreReview?.reminders.settledPending) io.error('部分待办提醒已有终态回执，请先核对销账，勿重复发送。');
      if (report.restoreReview?.reminders.heldByJob) io.error('部分提醒受排程记录限制，投递已停止。请核对任务状态和实际回执，勿直接重发。');
      if (report.restoreReview?.usage.reviewRequired) io.error('用量明细和预算需要核对，请保留同一时点的两份副本，勿直接启动补记。');
      const approvals = report.restoreReview?.approvals;
      if (approvals) {
        const statuses = Object.values(approvals.files);
        if (statuses.includes('missing')) io.error('部分可选审批记录未提供，请核对相关功能的启用情况和备份范围。');
        if (statuses.includes('unavailable')) io.error('部分审批记录无法读取或校验，请核对完整副本。');
        if (approvals.pendingDeliveries) io.error('审批记录中有投递标记，请逐项核对发布、回复和分享回执，勿直接重发。');
      }
      if (report.conflictingReceipts) io.error('发件箱状态与投递凭据冲突，请逐条核对实际聊天记录，勿直接重试。');
      if (report.invalidJobSettlements || report.stoppedJobSettlements) io.error('任务结果记录异常，请先核对任务和实际执行结果，勿直接重试。');
      if (report.unconfirmedRunningJobs > report.invalidJobSettlements) {
        io.error('快照含无法确认结果的运行中任务。租约过期后可能再次执行，启用队列前请逐项核对。');
      }
      if (shares.unclassifiedText) io.error('有未标明来源的普通文字，请逐条核对是否属于历史分享。');
    } catch (error) {
      const reasons = new Map([
        ['Expected a local absolute state directory', '请指定隔离状态副本所在的本地绝对路径'],
        ['Invalid share state directory', '无法核验状态目录，请使用未链接的独立副本'],
        ['Share state changed during verification', '配套文件在检查时发生了变化，请重新核验'],
        ['Invalid share quota receipt', '分享额度记录与出站回执不符，请改用可核对的快照'],
        ['Snapshot source mismatch', '原库路径或首次迁移记录不匹配'],
        ['Expected an absolute source path', '请提供原库绝对路径'],
        ['Expected a checksummed daily snapshot', '需要保留原始文件名的新版每日快照'],
        ['Snapshot checksum mismatch', '内容或文件名与校验值不符'],
        ['Invalid snapshot or active SQLite sidecar', '文件异常或存在 SQLite 附属文件'],
        ['Schema version mismatch', '数据库版本与当前程序不匹配']
      ]);
      io.error('快照校验失败。' + (reasons.get(error.message) ?? '请核对文件、权限和数据库版本。'));
      exitCode = 1;
    }
  }
  return exitCode;
}
