import { proposalAccessCommand, privateProposalInput, trackAccessCommand } from './proposal-input.js';
import { trackReply } from './workspace-track.js';
import { mailAccessCommand, mailBriefAlias, privateMailInput } from './mail-input.js';
import { createOwnerMail, mailRequest } from './owner-mail.js';
import { createOwnerDocuments, documentRequest, documentReply } from './owner-documents.js';
import { createOwnerPulls, pullReply, pullRequest } from './owner-pulls.js';
import { createOwnerBuilds, buildReply, buildRequest } from './owner-builds.js';
import { createOwnerWeb, webReply, webRequest } from './owner-web.js';
import { DIGEST_KIND, DIGEST_PLACEHOLDER, isDigest } from './today-digest.js';
import { digestHelp, digestUnavailable, digestRequest, proposeDigest, pendingDigest, digestApproval, matchesDigestProposal,
  digestReceipt, digestDetail, digestText } from './owner-digest.js';
import { watchRequest, watchProgress, watchHelp, proposeWatch, currentPlan, WATCH_KIND } from './project-watch.js';
import { createTaskWorkspace } from './workspace-tasks.js';
import { notificationIntent, notificationGuide, readNotifications } from './workspace-dialog-actions.js';
import { notificationAnswer } from './notification-policy.js';
import { readPrivateQuiet } from './workspace-quiet.js';
import { readPrivateQuota } from './workspace-quota.js';
import { readPrivatePause } from './workspace-pause.js';
import { readPrivateCompanion } from './workspace-companion.js';
import { createPreferenceChoice, preferenceChoiceInput, preferenceChoiceReply, preferenceQuery, preferenceRevokeReply } from './workspace-preference.js';
export { preferenceChoiceInput };

// Recognition only. An encoded, quoted or split command never grants consent.
// The normal preference handler must still check the original event.
export const preferenceJournalInput = event => containsMemoryInput(event, preferenceChoiceInput);
import { createOwnerRepository, repositoryCommand, repositoryReply } from './owner-repository.js';
export { repositoryCommand };
import { companionIntent, companionReply, createOwnerCompanion } from './owner-companion.js';
export { companionQuery } from './owner-companion.js';
import { isBudgetedNotification, quotaUsage, quotaDelay } from './notification-usage.js';
export { notificationQuery } from './workspace-dialog-actions.js';
// Deterministic owner-only QQ delegation. Only original text segments are commands.
// No model-generated instructions, quoted messages, group events or transcriptions.
import { createOwnerPapers, isReadingRequest, readingReply, readingReplyLive } from './owner-reading.js';
import { paperReply, paperRequest } from './owner-papers.js';
import { createOwnerPaperDetail, paperDetailCommand, paperDetailReply } from './owner-paper-detail.js';
export { paperDetailCommand };
import { agendaCounts, ownerAgenda } from './owner-agenda.js';
import { agendaWindow, dayAgendaQuery, dayLookupText, partialAgenda } from './day-agenda.js';
import { createOwnerSlots, slotReply, slotRequest } from './owner-slots.js';
import { createOwnerTomorrow, tomorrowReply, tomorrowRequest } from './owner-tomorrow.js';
import { createOwnerGoalSteps, goalStepCommand, goalStepReply, parseGoalSteps, stepPlanHelp } from './owner-goal-steps.js';
import { activeStepPlan } from './goal-steps.js';
import { createOwnerDialog, dialogCommand, memoryAccessCommand, dialogReply, dualDialogCommand, mobileChangeCommand } from './owner-dialog.js';
import { containsMemoryInput, memoryQuestionInput, memoryDraftInput, mobileMemoryQuestion } from './workspace-memory.js';
import { claimMemoryQuestion } from './inbox.js';
export { memoryQuestionInput, memoryDraftInput, memoryAccessCommand };
import { syncCommand } from './workspace-dialog.js';
export { privateProposalInput, privateMailInput, slotRequest, goalStepCommand, tomorrowRequest, dialogCommand, todayBriefQuery, dayAgendaQuery };
import { currentTodayBrief, todayBrief, todayBriefQuery } from './today-brief.js';
import { isTodayBody, ownerTodayReply, todayLifetime, todayPosition, todayQuery } from './owner-today.js';
import { currentTodayList, latestTodayReceipt } from './today-receipt.js';
import { createScheduleApprovals } from './schedule-approvals.js';
import { matchesScheduleProposal, proposalDelivered, scheduleProposalText, scheduleReceipt } from './schedule-receipt.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { CommitmentService, commitmentsEnabled } from './commitments.js';

const labels = {
  active: '进行中', waiting_user: '等你确认', waiting_external: '等外部结果', blocked: '需要核对',
  paused: '已暂停', done: '已完成', failed: '失败', expired: '已过期', cancelled: '已取消',
};
const help = watchHelp + '长期跟进可说“长期目标”查看格式。还可说“委托 明天 18:00 提交材料”、“今日待办”、“我的委托”、“改期 编号 明天 19:00”，或“暂停/恢复/取消/完成委托 编号”。';
const two = n => String(n).padStart(2, '0');
function formatTime(at) {
  const date = new Date(at);
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) +
    ' ' + two(date.getHours()) + ':' + two(date.getMinutes());
}

export function parseDelegationTime(text, reference) {
  const relative = /^([1-9]\d{0,3})(分钟|小时|天)后$/.exec(text);
  if (relative) return reference + Number(relative[1]) * ({ 分钟: 60000, 小时: 3600000, 天: 86400000 })[relative[2]];
  const parts = /^(今天|明天|后天|下周[一二三四五六日天]|\d{4}-\d\d-\d\d)\s*(上午|下午|晚上)?([01]?\d|2[0-3])(?:[:：]([0-5]\d)|点(?:([0-5]?\d)分?)?)$/.exec(text);
  if (!parts) return null;
  const [, day, period, hour, minute, spoken] = parts;
  let h = Number(hour);
  if (period) {
    if (h < 1 || h > 12) return null;
    h = h % 12 + (period === '上午' ? 0 : 12);
  }
  const date = new Date(reference);
  const m = Number(minute ?? spoken ?? 0);
  if (day.startsWith('下周')) {
    const delta = 7 - (date.getDay() + 6) % 7 + '一二三四五六日'.indexOf(day[2] === '天' ? '日' : day[2]);
    date.setDate(date.getDate() + delta);
  } else if (day.includes('-')) {
    const [year, month, d] = day.split('-').map(Number);
    date.setFullYear(year, month - 1, d);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== d) return null;
  } else date.setDate(date.getDate() + ['今天', '明天', '后天'].indexOf(day));
  date.setHours(h, m, 0, 0);
  return date.getHours() === h && date.getMinutes() === m ? date.getTime() : null;
}

const stamp = '(?:[1-9]\\d{0,3}(?:分钟|小时|天)后|(?:今天|明天|后天|下周[一二三四五六日天]|\\d{4}-\\d\\d-\\d\\d)\\s*(?:上午|下午|晚上)?\\d{1,2}(?:[:：]\\d\\d|点(?:\\d{1,2}分?)?))';
const create = new RegExp('^委托\\s*(' + stamp + ')(?:[，, ]+|提醒我)(.+)$');
const follow = new RegExp('^帮我(?:盯着|跟一下)(.{1,200}?)[，, ]+(' + stamp + ')[，, ]*(?:提醒我|问我一次)(.*)$');
const action = /^(查询|暂停|恢复|取消|撤销|完成|改期)(?:委托)?\s+(c_[a-f0-9]{16})(?:\s+(.+))?$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const notificationPlaceholder = '请在主人私聊重新核对通知时段。';
const notificationReply = p => p && (Object.hasOwn(p, 'notificationRef') || p.text === notificationPlaceholder ||
  (p.type === 'command_reply' && typeof p.text === 'string' && p.text.startsWith('通知与静默（本机时间）\n')));
const prefix = 'commitment:';
const replyPrefix = 'commitment-reply:';
const type = 'commitment.check';
const pendingQuery = /^(?:我的)?待确认委托[？?]?$/;
const scheduleDecision = /^(确认|拒绝)委托 +(\d{6})$/;
const schedulePreview = /^(?:每日委托待确认，仅发到你的 QQ 私聊。|长期目标待确认，仅在你的 QQ 私聊每周跟进。|项目关注待确认，仅在你的 QQ 私聊提醒。|待确认 \d{6} · )/;
const listPlaceholder = '请在主人私聊重新核对待确认委托。';
const listLifetime = 5 * 60000;
const cutoff = p => Math.min(p.expiresAt, p.body.plan.first);
const exactTime = at => formatTime(at) + ':' + two(new Date(at).getSeconds());
const invalidSchedule = '消息时间或编号无法核实，请重新发送委托指令。';
const duplicateTrack = '已有相同的项目跟进，未重复创建。可用“我的委托”核对。';

// For routing only. Never authorize an operation with the normalized form,
// a quote, forwarded content, transcription or model-produced text.
export function scheduleCommand(text) {
  if (typeof text !== 'string') return false;
  const plain = text.normalize('NFKC').replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '');
  return pendingQuery.test(plain) || /^(?:确认|拒绝)委托(?:$|(?:确认码|编号|码)?[\p{P}\p{S}]*\d)/u.test(plain);
}

function validScheduleEvent(messageId, stamp, at) {
  return (Number.isSafeInteger(messageId) || typeof messageId === 'string') &&
    /^[^\s\p{C}]+$/u.test(String(messageId)) && !/^-?0+$/.test(String(messageId)) &&
    Number.isSafeInteger(stamp) && stamp > 0 && stamp <= at && at - stamp < 10 * 60000;
}

function proposalLine({ code, body: { plan } }) {
  const head = '待确认 ' + code + ' · ';
  if (plan.kind === DIGEST_KIND) return head + pendingDigest(plan, formatTime);
  if (plan.kind === WATCH_KIND) return head + '项目关注 · ' + plan.goal + ' · 基准 ' +
    plan.watch.value + ' · 截止 ' + formatTime(plan.first) + ' · 最多 ' + plan.count + ' 次';
  const cadence = plan.kind === 'weekly' ? '每周' + '日一二三四五六'[new Date(plan.first).getDay()] : '每天';
  return head + cadence + ' · 首次 ' + formatTime(plan.first) + ' · ' + plan.count + ' 次 · ' + plan.goal +
    (plan.acceptance ? ' · 验收 ' + plan.acceptance : '') + (plan.steps ? ' · 步骤 ' + plan.steps.join('；') : '');
}

function describe(c) {
  if (isDigest(c) && c.status === 'active' && c.next_check_at >= c.expires_at) {
    return c.id + ' · 等待到期 · 每日待办总数';
  }
  if (Number.isSafeInteger(c.event_at) && c.authorization?.source === 'workspace_dialog_confirmed') {
    return [c.id, labels[c.status] ?? '待核对', (c.status === 'cancelled' ? '原事项时间 ' : '事项时间 ') + formatTime(c.event_at),
      c.next_check_at ? '提醒时间 ' + formatTime(c.next_check_at) : '', c.goal].filter(Boolean).join(' · ');
  }
  return [c.id, labels[c.status] ?? '待核对', c.next_check_at ?
    (c.watch ? '下次核对 ' : '') + formatTime(c.next_check_at) : '', c.goal].filter(Boolean).join(' · ');
}

// Both explicit IDs and verified ordinals use the same read-only view.
function taskDetail(current, at, ready = true) {
  if (isDigest(current)) return digestDetail(current, describe, formatTime, at, ready);
  if (current.watch) return [describe(current), watchProgress(current, formatTime),
    '已提醒 ' + current.notification_budget.explicitRemindersSent + '/' + current.notification_budget.explicitReminders + ' 次',
    ...current.evidence.filter(e => e.type === 'github_observation').slice(-3)
      .map(e => formatTime(e.at) + ' · ' + e.before + ' → ' + e.after)].join('\n');
  if (current.recurrence?.kind !== 'weekly') return describe(current);
  const sent = current.notification_budget.explicitRemindersSent;
  return [describe(current), '验收 ' + current.acceptance_condition, '已跟进 ' + sent + '/' + current.recurrence.count + ' 次',
    ...(current.progress || []).slice(-3).map(item => formatTime(item.at) + ' · ' + item.note)].join('\n');
}

// The requested page or repository must come from the current owner's configured list.
const githubQuery = /^GitHub\s*近况(?:\s+(\S+))?$/i;
function githubReply(query, snapshot, payload, now) {
  if (!snapshot?.revision || !snapshot.repos?.length || !Number.isSafeInteger(snapshot.at) ||
      snapshot.at > now || now - snapshot.at >= 86400000) return '没有可核对的 GitHub 近况，请检查仓库授权和本次启动后的同步。';
  const rows = snapshot.repos;
  const pages = Math.ceil(rows.length / 5);
  const page = query == null ? 1 : /^[1-9]\d?$/.test(query) ? Number(query) : null;
  const chosen = page ? rows.slice(5 * (page - 1), 5 * page)
    : rows.filter(r => r.name.toLowerCase() === query.toLowerCase());
  if (!chosen.length) return '没有匹配的已配置仓库或页码。发送“GitHub 近况”查看。';
  payload.github = snapshot.revision;
  payload.validUntil = now + 5 * 60000;
  const lines = ['GitHub 近况 · ' + formatTime(snapshot.at) + ' 同步' + (pages > 1 && page ? ' · ' + page + '/' + pages : '')];
  for (const row of chosen) {
    if (row.unavailable) { lines.push(row.name + ' · 本轮未能核对'); continue; }
    const bits = [row.name];
    for (const [id, label] of [['stars', '★'], ['forks', 'Fork'], ['issues', 'Issue'], ['pulls', 'PR'], ['newReleases', '本轮新版本']]) {
      if (!Object.hasOwn(row, id)) continue;
      const value = row[id];
      const prefix = id === 'pulls' && row.limited ? '≥' : '';
      bits.push(label + ' ' + (Number.isSafeInteger(value) && value >= 0 ? prefix + value : '待核对'));
    }
    if (row.baseline) bits.push('首次同步');
    lines.push(bits.join(' · '));
  }
  if (page && page < pages) lines.push('下一页发“GitHub 近况 ' + (page + 1) + '”。');
  return lines.join('\n');
}

export function bindOwnerCommitments({ persona, cfg, db, jobs, outbox, quietHours, available, initialPolicyPending = null, quietDelay, notificationSource = null, calendar = () => null, papers = () => null, projectPaperPolicy = null, github = () => null, publicRepository = null, repositoryRefresh = null, buildAccess = null, readPagePreview = null, workspaceWritable = () => true, workspaceApps = null, mailOptions = null, memoryOptions = null, documentLibrary = null, requireAuthorization = false, now = Date.now }) {
  if (!jobs) return null;
  const enabled = () => commitmentsEnabled(cfg);
  const historyAtStartup = !!db.get('SELECT 1 AS found FROM jobs WHERE type=? LIMIT 1', type);
  if (!enabled() && !historyAtStartup && !workspaceApps) return null;
  let paperSession, web, workspace, repository, choice;
  const owner = () => {
    const principal = /^[1-9]\d*$/.test(String(cfg.ownerQQ)) ? 'owner:' + cfg.ownerQQ : '';
    paperSession?.observeOwner(principal);
    repository?.observeOwner(principal);
    web?.observeOwner(principal);
    projectPaperPolicy?.observeOwner?.(principal);
    workspace?.taskObserveOwner?.(principal);
    workspace?.dialogObserveOwner?.(principal);
    workspace?.preferenceObserveOwner?.(principal);
    choice?.observeOwner(principal);
    workspace?.quietObserveOwner?.(principal);
    workspace?.quotaObserveOwner?.(principal);
    workspace?.pauseObserveOwner?.(principal);
    workspace?.companionObserveOwner?.(principal);
    workspace?.memoryObserveOwner?.(principal);
    workspace?.mailObserveOwner?.(principal);
    workspace?.proposalObserveOwner?.(principal);
    workspace?.trackObserveOwner?.(principal);
    return principal;
  };
  const target = () => owner() ? 'private:' + cfg.ownerQQ : '';
  const allowed = () => !!outbox && enabled() && !!owner() && available(target()) === true;
  const mine = c => c && !!owner() && c.owner === owner() && c.target_session === target();
  // Synchronous command changes join the transaction that queues their reply.
  // Scheduled jobs and other callers still open their own transaction.
  let inCommand = false;
  const transaction = fn => inCommand ? fn() : db.transaction(fn);
  const approvals = createScheduleApprovals(db, now, transaction);
  const privateQuiet = () => readPrivateQuiet(db, owner(), target());
  const privatePause = () => readPrivatePause(db, owner(), target());
  const privateCompanion = () => readPrivateCompanion(db, owner(), target());
  const privateQuota = at => {
    const principal = owner(), session = target();
    return { limit: readPrivateQuota(db, principal, session), usage: quotaUsage(db, principal, session, at) };
  };
  const tasks = new CommitmentService({ db, transaction, jobs, now, quietHours, outbox, github,
    privateQuiet: task => readPrivateQuiet(db, task.owner, task.target_session),
    privatePause: task => readPrivatePause(db, task.owner, task.target_session),
    privateQuotaDelay(task, claim) {
      try {
        if (!mine(task)) return 60000;
        const account = task.owner, session = task.target_session;
        const limit = readPrivateQuota(db, account, session);
        const at = now();
        const delay = quotaDelay({ db, account, session, at, limit, claim });
        const end = now();
        if (end < at || end >= new Date(at).setHours(24, 0, 0, 0)) return 1000;
        return delay;
      } catch { return 60000; }
    },
    verifyReceipt(row, task, time) {
      const id = row.result?.message_id;
      return (typeof id === 'string' || Number.isSafeInteger(id)) && /^-?[1-9]\d*$/.test(String(id)) &&
        Number.isSafeInteger(row.sentAt) && row.sentAt >= task.created_at && row.sentAt <= time &&
        (!task.watch || row.sentAt >= task.watch.candidate?.at);
    },
    notify: payload => outbox.sendNow({
      key: payload.target_session, kind: 'commitment', dedupeKey: payload.dedupe_key, payload,
    }),
  });
  function runCommand(fn) {
    inCommand = true;
    try { return fn(); } finally { inCommand = false; }
  }
  // Current owner only. The startup probe cannot see tasks created since boot.
  const hasHistory = () => summary()?.enabled === false && cached?.hasMine === true;
  const ownerRows = () => tasks.list().filter(mine);
  const tasksAllowed = () => allowed() && workspaceWritable();
  choice = createPreferenceChoice({ db, owner, target, allowed: tasksAllowed, now, outbox });
  const companion = createOwnerCompanion({ owner, target, allowed: tasksAllowed, now, privateCompanion });
  // The two clock ranges are easy to guess. Keep the signing key in this instance only.
  const notificationKey = randomBytes(32);
  function notificationSnapshot(marker, at) {
    const principal = owner(), session = target();
    if (!tasksAllowed()) return null;
    const policy = readNotifications(notificationSource, at);
    const { text, until } = notificationAnswer(policy, privateQuiet, at, privateQuota, privatePause);
    if (!tasksAllowed() || owner() !== principal || target() !== session || now() < at || now() >= until) return null;
    const proof = createHmac('sha256', notificationKey)
      .update(JSON.stringify([principal, session, marker, at, until, policy, text])).digest('hex');
    return { text, proof, until };
  }
  const notifications = {
    prepare(intent, input, marker, reference) {
      const at = now();
      if (!reference || reference > at || at - reference >= 30000 ||
          new Date(at).toDateString() !== new Date(reference).toDateString() ||
          input.length > 128 || /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(input)) {
        return { text: '请单独发送“静默时段”重新查询。未更改任何设置。' };
      }
      if (intent === 'guide') return { text: notificationGuide };
      const result = notificationSnapshot(marker, at);
      if (!result) return { text: '暂时无法核对通知时段，请检查委托、提醒及主人私聊权限。' };
      return { text: notificationPlaceholder, notificationRef: { at, until: result.until, proof: result.proof } };
    },
    delivery(item) {
      const p = item.payload, ref = p.notificationRef, current = now();
      if (!ref || p.text !== notificationPlaceholder || Object.keys(p).sort().join(',') !== 'notificationRef,owner,text,type' ||
          Object.keys(ref).sort().join(',') !== 'at,proof,until' || !Number.isSafeInteger(ref.at) || ref.at <= 0 ||
          !Number.isSafeInteger(item.createdAt) || item.createdAt < ref.at || item.createdAt > current ||
          !Number.isSafeInteger(ref.until) || ref.until <= current || ref.until > ref.at + 30000 ||
          new Date(ref.at).toDateString() !== new Date(current).toDateString()) return null;
      const result = notificationSnapshot(item.dedupeKey, ref.at);
      return result && result.until === ref.until && result.proof === ref.proof ? result.text : null;
    },
  };
  const pendingPlans = at => approvals.pending(owner(), target())
    .filter(p => p.body.plan.kind !== WATCH_KIND || currentPlan(p.body.plan, github, at))
    .sort((a, b) => cutoff(a) - cutoff(b) || a.id.localeCompare(b.id));

  // A list never substitutes for the delivered application. Keep only a
  // fingerprint in the outbox, including the receipt status of every item.
  function approvalList(view, at, entries, tasks, marker, until) {
    const lines = [], state = [];
    if (view === 'pending') {
      lines.push('待确认委托 · ' + entries.length + ' 项（本机时间）', '仅含每日、每周、项目关注和待办订阅。');
      if (entries.length) lines.push('最早确认截止 ' + exactTime(cutoff(entries[0])) + '，请在截止前另发新消息。');
      else lines.push('当前没有待确认的排程。');
    }
    for (const pending of entries) {
      const sent = proposalDelivered({ pending, outbox, at, formatTime });
      state.push([pending.id, pending.argsHash, pending.code, cutoff(pending), sent]);
      lines.push(proposalLine(pending));
      if (view === 'pending') {
        lines.push('确认截止 ' + exactTime(cutoff(pending)) + ' · 原申请回执' + (sent ? '已核实' : '待核实'),
          (sent ? '“确认委托 ' + pending.code + '”或' : '尚不能确认，可发') + '“拒绝委托 ' + pending.code + '”。');
      }
    }
    if (view === 'pending' && entries.length) lines.push('本列表不能代替原申请回执。请核对原申请后再确认。');
    if (view === 'all') {
      lines.push(...tasks.slice(0, 8).map(describe));
      if (tasks.length > 8) lines.push('另有 ' + (tasks.length - 8) + ' 项。');
    }
    const text = lines.join('\n');
    return { text, proof: digest(JSON.stringify([view, marker, owner(), until, state, text])) };
  }

  function showApprovals(view, payload, eventId, stamp, messageId) {
    const at = now();
    const rows = view === 'all' ? ownerRows() : [];
    const entries = tasksAllowed() ? pendingPlans(at) : null;
    if (view === 'all' && !entries?.length) {
      if (!rows.length) return '还没有委托。' + help;
      return [...rows.slice(0, 8).map(describe), ...(rows.length > 8 ? ['另有 ' + (rows.length - 8) + ' 项。'] : [])].join('\n');
    }
    if (!entries) return '待确认委托暂不可用，请核对委托、提醒、主人私聊和消息存储。';
    if (!validScheduleEvent(messageId, stamp, at)) return invalidSchedule;
    const until = Math.min(at + listLifetime, ...entries.map(cutoff));
    const { proof } = approvalList(view, at, entries, rows, replyPrefix + eventId, until);
    payload.approvalList = { view, proof, until };
    return listPlaceholder;
  }
  const historyAllowed = () => !enabled() && !!outbox && !!owner() && workspaceWritable() &&
    (workspaceApps ? workspaceApps.available(target()) : available(target())) === true && hasHistory();
  function todayReply(at, position = 0, reference = null, request = null, marker = null) {
    const account = owner(), session = target();
    const readOnly = !enabled();
    const receipt = position ? latestTodayReceipt({ db, outbox, owner: account, target: session, now: at, reference }) : null;
    const options = { now: at, formatTime, readOnly, position, reference, receipt, detail: taskDetail };
    if (position && (!receipt || receipt.stale)) return ownerTodayReply(options);
    const source = position ? receipt.payload : request;
    if (source && Object.hasOwn(source, 'brief')) {
      // A brief always needs current access. Historical read-only access to
      // tasks does not authorize calendar data, including conflict counts.
      const meta = source.brief;
      try {
        if (!meta || Object.keys(meta).sort().join(',') !== 'at,reference' ||
            !Number.isSafeInteger(meta.at) || meta.at > at || !Number.isSafeInteger(meta.reference) ||
            meta.reference < 1 || meta.reference > meta.at || at - meta.reference >= todayLifetime ||
            new Date(meta.reference).toDateString() !== new Date(at).toDateString() ||
            readOnly || !tasksAllowed()) return ownerTodayReply(options);
        const rows = ownerRows();
        const live = currentTodayBrief({ tasks: rows, now: at, calendar, formatTime });
        const until = source.validUntil ?? Math.min(live.expires, meta.reference + todayLifetime);
        if (until > live.expires || until > meta.reference + todayLifetime || until <= now() ||
            !tasksAllowed() || owner() !== account || target() !== session) return ownerTodayReply(options);
        const brief = { ...live, marker: receipt?.dedupeKey ?? marker, meta, until };
        return ownerTodayReply({ ...options, tasks: rows, brief });
      } catch { return ownerTodayReply(options); }
    }
    const readable = readOnly ? historyAllowed() : tasksAllowed();
    return ownerTodayReply({ ...options, tasks: readable ? ownerRows() : null });
  }
  const privateAppAllowed = () => enabled() && !!owner() && workspaceWritable() &&
    (workspaceApps ? workspaceApps.available(target()) : available(target())) === true;
  const slots = createOwnerSlots({ calendar, ownerRows, allowed: tasksAllowed, owner, target, now });
  const tomorrow = createOwnerTomorrow({ calendar, ownerRows, allowed: tasksAllowed, owner, target, now, formatTime });
  const steps = createOwnerGoalSteps({ db, outbox, owner, target, mine, tasks, allowed: tasksAllowed, now, describe });
  const mail = mailOptions && createOwnerMail({ ...mailOptions, db, outbox, owner, target, now, formatTime, calendar,
    allowed: privateAppAllowed });
  const documents = createOwnerDocuments({ db, outbox, owner, target, now, formatTime,
    library: documentLibrary, allowed: privateAppAllowed });
  const pulls = createOwnerPulls({ github, owner, now, formatTime, allowed: privateAppAllowed });
  repository = createOwnerRepository({ db, github, publicRepository, repositoryRefresh, owner, target,
    now, formatTime, outbox, allowed: privateAppAllowed });
  const builds = createOwnerBuilds({ db, outbox, buildAccess, owner, target, now, formatTime, allowed: privateAppAllowed });
  web = createOwnerWeb({ db, outbox, readPagePreview, owner, target, now, formatTime, allowed: privateAppAllowed });
  paperSession = createOwnerPapers({ db, outbox, owner, target, now, formatTime, projectPaperPolicy,
    allowed: privateAppAllowed, canRemind: tasksAllowed, snapshot: papers });
  const paperDetail = createOwnerPaperDetail({ source: paperSession.detailSource, owner, target, now,
    scope: () => workspace.dialogPaperScope() });
  workspace = createTaskWorkspace({ repository, paperDetail, mail: mail?.desktop, memoryOptions, persona, db, tasks, owner, target, cfg, calendar,
    notificationSource, privateQuiet, privateQuota, privatePause, privateCompanion, appOptions: workspaceApps && {
    ...workspaceApps, mailStatus: mail?.inventory, githubPullStatus: pulls.inventory, buildStatus: builds.inventory,
    ...(projectPaperPolicy?.status && { paperStatus: () => projectPaperPolicy.status() }),
    ...(documentLibrary ? { documentStatus: documents.inventory } : {}),
  },
    appsAllowed: () => !!workspaceApps && !!outbox && !!owner() && workspaceWritable() && workspaceApps.available(target()) === true,
    allowed: tasksAllowed, historyAllowed, mine, now, runCommand, approvalSource: { approvals, outbox, github },
    invalidate: () => { cached = null; }, parseTime: parseDelegationTime, formatTime, requireAuthorization });
  const dialog = createOwnerDialog({ workspace, owner, target, now, outbox, allowed: tasksAllowed });
  async function preferenceReply(key, event, messageId, input, stamp, draft = false) {
    const marker = replyPrefix + digest(key + '/' + messageId);
    try {
      await outbox.sendCommandReply(marker, store => {
        if (store !== db || key !== target() || String(event.user_id) !== String(cfg.ownerQQ)) return null;
        const result = choice.prepare(input, marker, stamp, messageId);
        // Draft containment also catches real style requests. Only an exact
        // selection may enqueue a confirmation, never an ambiguous draft.
        if (!result || (draft && !result.preferenceChoice)) return null;
        const { committed, ...fields } = result;
        return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: owner(), ...fields }, committed };
      });
    } catch { if (!preferenceQuery.test(input)) choice.reset(); }
    return true;
  }

  // Before journaling, reserve only the event identity shared by private
  // questions, drafts and ordinary messages. Never hash the private text.
  function captureMemoryQuestion({ kind, key, event, messageId, reserveOnly = false }) {
    const question = memoryQuestionInput(event), draft = memoryDraftInput(event);
    if (!question && !draft) return false;
    try {
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      const at = now();
      if (kind !== 'private' || !owner() || key !== target() || String(event.user_id) !== String(cfg.ownerQQ) ||
          event.message_type !== 'private' || event.group_id != null ||
          (event.post_type != null && event.post_type !== 'message') ||
          (event.sub_type != null && !['friend', 'normal'].includes(event.sub_type)) ||
          (event.sender?.user_id != null && String(event.sender.user_id) !== String(cfg.ownerQQ)) ||
          (event.message_id != null && String(event.message_id) !== String(messageId)) ||
          (event.msg_id != null && String(event.msg_id) !== String(messageId)) ||
          !validScheduleEvent(messageId, stamp, at) || at - stamp >= 120000) return true;
      // Reserve even malformed questions and drafts before inspecting their
      // segments. Removing a quote on replay cannot turn it into an original.
      if (!claimMemoryQuestion(db, key, event, messageId, at)) return true;
      if ((draft && question) || !Array.isArray(event.message) || event.message.length !== 1) return true;
      const segment = event.message[0], input = segment?.data?.text;
      if (segment?.type !== 'text' || typeof input !== 'string' || dualDialogCommand(input) ||
          Object.keys(segment.data).join(',') !== 'text' || Object.keys(segment).sort().join(',') !== 'data,type' ||
          (event.raw_message != null && event.raw_message !== input) ||
          event.reply != null || event.quote != null || event.forward != null) return true;
      if (question && !mobileMemoryQuestion(input)) return true;
      if (reserveOnly || !tasksAllowed() || key !== target()) return true;
      const hash = digest(key + '/' + messageId);
      if (draft) {
        if (!memoryDraftInput(input)) return true;
        if (preferenceChoiceInput(input)) return preferenceReply(key, event, messageId, input, stamp, true);
        workspace.memoryDraft(input, stamp, hash);
      } else {
        workspace.memoryQuestion(input, stamp, replyPrefix + hash);
      }
    } catch { /* Never echo, retry or pass a private command to normal chat. */ }
    return true;
  }
  function dialogInput({ scope, key, kind, event, messageId }) {
    if (memoryQuestionInput(event) || memoryDraftInput(event) || memoryAccessCommand(event, messageId)) return;
    if (kind !== 'private' || event?.message_type !== 'private' || event.group_id != null ||
        (event.sub_type != null && !['friend', 'normal'].includes(event.sub_type)) ||
        event.reply != null || event.quote != null || event.forward != null ||
        (event.sender?.user_id != null && String(event.sender.user_id) !== String(cfg.ownerQQ)) ||
        (event.post_type != null && event.post_type !== 'message') || key !== target() ||
        String(event.user_id) !== String(cfg.ownerQQ) || !Array.isArray(event.message) ||
        event.message.length !== 1 || event.message[0]?.type !== 'text' ||
        typeof event.message[0].data?.text !== 'string' || !Number.isSafeInteger(event.time) ||
        (event.message_id != null && String(event.message_id) !== String(messageId)) ||
        (event.msg_id != null && String(event.msg_id) !== String(messageId)) ||
        !validScheduleEvent(messageId, event.time * 1000, now())) return;
    const text = event.message[0].data.text;
    if ((event.raw_message != null && event.raw_message !== text) || dualDialogCommand(text) ||
        !text.trim() || text.trimStart().startsWith('/')) return;
    return dialog.mobile(scope, key, replyPrefix + digest(key + '/' + messageId), event.time * 1000, text, messageId);
  }
  // The first worker tick can precede the initial DSH policy probe. A
  // short recheck never authorizes delivery. Bound it even if no probe returns.
  const startup = typeof initialPolicyPending === 'function' ? now() : null;
  jobs.register(type, job => {
    const task = job.payload?.commitment;
    if (!allowed() || !mine(task)) {
      if (startup !== null && outbox && enabled() && task?.authorization?.explicit === true &&
          task.authorization.revoked === false && mine(task)) {
        const elapsed = now() - startup;
        if (elapsed >= 0 && elapsed < 60000) {
          try {
            if (initialPolicyPending(task.target_session) === true) return { retryAfterMs: 5000 };
          } catch { /* Unknown policy keeps the normal hold. */ }
        }
      }
      return { retryAfterMs: 300000 };
    }
    return tasks.handleJob(job);
  });

  function guard(item) {
    const marker = String(item.dedupeKey || '');
    const p = item.payload;
    const reject = () => { throw Object.assign(new Error('委托目标、版本或状态已变化'), { permanent: true }); };
    if (trackReply(p)) {
      if (!workspace.trackDelivery(item)) reject();
      return;
    }
    if (p && Object.hasOwn(p, 'mailGrant')) {
      if (item.kind !== 'commitment-reply' || p.type !== 'command_reply' || p.owner !== owner() ||
          item.key !== target() || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          Object.keys(p).sort().join(',') !== 'mailGrant,owner,text,type' ||
          typeof p.mailGrant !== 'string' || !/^[a-f0-9]{64}$/.test(p.mailGrant) ||
          !workspace.mailActive(p.mailGrant)) reject();
    }
    if (p && Object.hasOwn(p, 'proposalGrant')) {
      if (item.kind !== 'commitment-reply' || p.type !== 'command_reply' || p.owner !== owner() ||
          item.key !== target() || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          Object.keys(p).sort().join(',') !== 'owner,proposalGrant,text,type' ||
          typeof p.proposalGrant !== 'string' || !/^[a-f0-9]{64}$/.test(p.proposalGrant) ||
          !workspace.proposalActive(p.proposalGrant)) reject();
    }
    if (dialogReply(p)) {
      let body;
      try { body = dialog.delivery(item); } catch { reject(); }
      if (!body) reject();
      return body;
    }
    const grant = projectPaperPolicy?.isReply?.(p);
    if (!grant && projectGrantReply(p)) reject();
    const privateReply = preferenceChoiceReply(p) ? choice :
      paperDetailReply(p) ? paperDetail : companionReply(p) ? companion : notificationReply(p) ? notifications :
      tomorrowReply(p) ? tomorrow : goalStepReply(p) ? steps : slotReply(p) ? slots : grant ? projectPaperPolicy :
      repositoryReply(p) ? repository : documentReply(p) ? documents : pullReply(p) ? pulls : buildReply(p) ? builds :
      webReply(p) ? web : paperReply(p) ? paperSession : null;
    const subscription = p?.text === DIGEST_PLACEHOLDER || p?.kind === DIGEST_KIND;
    const listing = p && (Object.hasOwn(p, 'approvalList') || p.text === listPlaceholder);
    const proposal = p && (Object.hasOwn(p, 'approvals') || (p.type === 'command_reply' && schedulePreview.test(p.text)));
    if (!listing && !proposal && !privateReply && !subscription && !digestApproval(p) && !item.kind?.startsWith('commitment') && !marker.startsWith(prefix) && !marker.startsWith(replyPrefix)
        && p?.type !== 'commitment_notification') return;
    if (!owner() || item.key !== target() || !p?.text || p.owner !== owner()) reject();
    if (listing) {
      const at = now(), { view, proof, until } = p.approvalList ?? {};
      if (!tasksAllowed() || !['pending', 'all'].includes(view) || p.text !== listPlaceholder ||
          item.kind !== 'commitment-reply' || p.type !== 'command_reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          Object.keys(p).sort().join(',') !== 'approvalList,owner,text,type' ||
          Object.keys(p.approvalList).sort().join(',') !== 'proof,until,view' ||
          !Number.isSafeInteger(item.createdAt) || item.createdAt < 1 || item.createdAt > at ||
          !Number.isSafeInteger(until) || until <= at || until > item.createdAt + listLifetime) reject();
      const entries = pendingPlans(at);
      if (until > Math.min(...entries.map(cutoff))) reject();
      const live = approvalList(view, at, entries, view === 'all' ? ownerRows() : [], marker, until);
      if (proof !== live.proof || !live.text) reject();
      return live.text;
    }
    if (digestApproval(p)) {
      const pending = approvals.pending(owner(), target()).find(r => r.id === p.digestApproval);
      if (!tasksAllowed() || item.createdAt > now() || !matchesDigestProposal(item, pending, formatTime)) reject();
      return;
    }
    if (proposal) {
      const at = now();
      if (!tasksAllowed() || item.createdAt > at || !Array.isArray(p.approvals) || p.approvals.length !== 1) reject();
      const pending = pendingPlans(at).find(r => r.id === p.approvals[0]);
      if (!pending || !matchesScheduleProposal(item, pending, formatTime)) reject();
      return;
    }
    if (subscription && (item.kind !== 'commitment' || p.type !== 'commitment_notification' ||
        p.kind !== DIGEST_KIND || p.text !== DIGEST_PLACEHOLDER || p.atUserId || p.replyToMessageId)) reject();
    if (privateReply) {
      if (item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          p.type !== 'command_reply') reject();
      let body;
      try { body = privateReply.delivery(item); } catch { reject(); }
      if (!body) reject();
      return body;
    }
    if (Object.hasOwn(p, 'today') || Object.hasOwn(p, 'todayPick') || Object.hasOwn(p, 'brief')) {
      const at = now();
      if (item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          p.type !== 'command_reply' || p.atUserId || p.replyToMessageId ||
          !Number.isSafeInteger(item.createdAt) || item.createdAt > at ||
          !Number.isSafeInteger(p.validUntil) || p.validUntil <= at || p.validUntil > item.createdAt + todayLifetime) reject();
      if (Object.hasOwn(p, 'todayPick')) {
        const { position, reference, proof } = p.todayPick || {};
        if (Object.keys(p).sort().join(',') !== 'owner,text,todayPick,type,validUntil' ||
            !Number.isSafeInteger(position) || position < 1 || position > 8 ||
            !Number.isSafeInteger(reference) || reference < 1 || reference > item.createdAt) reject();
        const live = todayReply(at, position, reference);
        if (!live?.todayPick || proof !== live.todayPick.proof || p.validUntil !== live.validUntil || p.text !== live.text) reject();
      } else {
        const brief = Object.hasOwn(p, 'brief');
        if (Object.keys(p).sort().join(',') !== (brief ? 'brief,owner,text,today,type,validUntil' : 'owner,text,today,type,validUntil') ||
            (brief && !(p.brief?.at <= item.createdAt)) || !currentTodayList(db, item, at)) reject();
        const live = todayReply(at, 0, null, p, marker);
        if (!live || p.today !== live.today || p.text !== live.text) reject();
      }
      return;
    }
    // A damaged stored envelope must not fall through as an ordinary command reply.
    if (item.kind === 'commitment-reply' && p.type === 'command_reply' && isTodayBody(p.text)) reject();
    if (p.mail) {
      if (!mail || item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          p.type !== 'command_reply' || p.atUserId || p.replyToMessageId) reject();
      let body;
      try { body = mail.delivery(item); } catch { reject(); }
      if (typeof body !== 'string' || !body) reject();
      return body;
    }
    if (Object.hasOwn(p, 'readingGrant') && (item.kind !== 'commitment-reply' || p.type !== 'command_reply' ||
        p.atUserId || p.replyToMessageId || !workspace.readingActive(p.readingGrant))) reject();
    if (p.appGrant && !workspace.appActive(p.appGrant)) reject();
    if (Object.hasOwn(p, 'dialogGrant') && (item.kind !== 'commitment-reply' || p.type !== 'command_reply' ||
        Object.keys(p).sort().join(',') !== 'dialogGrant,owner,text,type' || !workspace.dialogActive(p.dialogGrant))) reject();
    if (p.workspaceGrant && !workspace.active(p.workspaceGrant)) reject();
    if (['readingTask', 'readingIds', 'readingRevision'].some(key => Object.hasOwn(p, key))) {
      if (!enabled() || item.kind !== 'commitment-reply' || p.type !== 'command_reply' ||
          p.atUserId || p.replyToMessageId || !/^commitment-reply:[a-f0-9]{64}$/.test(marker) ||
          !Number.isSafeInteger(item.createdAt) || item.createdAt > now() || p.validUntil > item.createdAt + 5 * 60000 ||
          !readingReplyLive({ db, owner: owner(), payload: p, now: now(), getTask: id => tasksAllowed() && tasks.get(id) })) reject();
    }
    if (p.github && (!enabled() || !Number.isSafeInteger(p.validUntil) || p.validUntil <= now() ||
        p.validUntil > now() + 5 * 60000 || p.github !== github()?.revision)) reject();
    if (p.agenda && (!enabled() || p.agenda !== calendar()?.revision || p.validUntil <= now())) reject();
    if (item.kind === 'commitment-reply' && /^commitment-reply:[a-f0-9]{64}$/.test(marker) && p.type === 'command_reply') return;
    if (item.kind !== 'commitment' || p.type !== 'commitment_notification' || !marker.startsWith(prefix)) reject();
    const c = tasks.get(p.commitment_id);
    if (!mine(c)) reject();
    if (subscription !== isDigest(c)) reject();
    if (subscription) {
      const holdMs = tasks.digestDelay(c);
      if (holdMs > 0) throw Object.assign(new Error('等候今日计划时刻'), { holdMs });
    }
    if (c.watch && tasks.watchReadiness(c) === 'waiting') {
      throw Object.assign(new Error('关注任务等待可信同步'), { holdMs: 60000 });
    }
    if (!tasks.matchesDelivery(item)) reject();
    if (!allowed()) throw Object.assign(new Error('委托暂不可投递'), { holdMs: 300000 });
    const holdMs = quietDelay(now());
    if (holdMs > 0) throw Object.assign(new Error('委托静默顺延'), { holdMs });
    if (Number.isSafeInteger(c.event_at) && c.authorization?.source === 'workspace_dialog_confirmed' &&
        c.notification_kind === 'explicit_reminder' && !c.recurrence && !c.watch) {
      return '提醒你「' + c.goal + '」。事项时间 ' + formatTime(c.event_at) +
        '，计划提醒时间 ' + formatTime(c.next_check_at) + '（本机时间）。';
    }
    if (subscription && !workspaceWritable()) throw Object.assign(new Error('暂不可核对委托'), { holdMs: 300000 });
    const digestAt = now();
    const body = subscription ? digestText(ownerRows(), digestAt, formatTime) : undefined;
    if (!isBudgetedNotification(item)) return;
    // Counting tasks and waiting for the SQLite writer lock can both cross
    // a boundary. Check the live attempt before the daily digest claim.
    const check = () => {
      if (!allowed() || !mine(c)) reject();
      const current = now();
      if (subscription && (current < digestAt || new Date(digestAt).toDateString() !== new Date(current).toDateString())) {
        throw Object.assign(new Error('需重新核对当日待办'), { holdMs: 1000 });
      }
      const quiet = quietDelay(current);
      if (quiet > 0) throw Object.assign(new Error('委托静默顺延'), { holdMs: quiet });
      const delay = tasks.privateNotificationDelay(c, item);
      if (delay > 0) throw Object.assign(new Error('等候主动通知恢复、静默结束或额度可用'), { holdMs: delay });
      const live = outbox.get(item.id);
      if (live?.state !== 'sending' || live.receiptConflict || live.key !== item.key ||
          live.dedupeKey !== item.dedupeKey || live.kind !== item.kind || item.state !== 'sending' ||
          !live.result?.pendingAttempt || item.result?.pendingAttempt !== live.result.pendingAttempt ||
          live.lockedUntil <= now() || JSON.stringify(live.payload) !== JSON.stringify(p)) reject();
      return true;
    };
    if (subscription) {
      if (!tasks.claimDigestDelivery(item, check)) reject();
    } else {
      db.transaction(() => {
        if (!tasks.matchesDelivery(item)) reject();
        check();
      });
    }
    return body;
  }

  function replyFor(text, eventId, reference, payload, messageId, stamp, commit) {
    if (digestRequest(text)) {
      if (!tasksAllowed()) return digestUnavailable;
      return proposeDigest({ text, at: now(), reference: stamp, messageId, eventId, owner: owner(), session: target(),
        parseTime: parseDelegationTime, formatTime, tasks, approvals, payload });
    }
    if (watchRequest.test(text) && !follow.test(text)) {
      if (!tasksAllowed()) return '请先启用委托和提醒，并检查消息存储。';
      if (!validScheduleEvent(messageId, stamp, now())) return invalidSchedule;
      const request = proposeWatch({ text, eventId, reference, parseTime: parseDelegationTime, now: now(), github });
      if (!request.plan) return request.error;
      const { plan } = request;
      const existing = tasks.activeWatch(owner(), target(), plan.watch);
      if (existing) return '已有关注，未重复创建。\n' + describe(existing);
      const pending = approvals.propose(owner(), target(), plan);
      if (!pending.ok) return '暂时不能新增申请，请先核对待确认委托。';
      payload.approvals = [pending.id];
      return scheduleProposalText(plan, pending.code, formatTime);
    }
    const project = githubQuery.exec(text);
    if (project) return githubReply(project[1], github(), payload, now());
    if (isReadingRequest(text)) {
      return readingReply({ db, owner: owner(), text, payload, now: now(), eventId, messageId, eventTime: stamp, commit,
        session: paperSession, getTask: id => tasks.get(id), reference, parseTime: parseDelegationTime, createReminder(due, goal) {
          if (!tasksAllowed()) return null;
          const result = tasks.create({ owner: owner(), target_session: target(), goal, source_event_id: eventId,
            authorization: { explicit: true, granted_by: 'user', source: 'qq_owner_private', scope: 'this_item' },
            next_check_at: due });
          return result.created && mine(result.commitment) ? { task: result.commitment, line: describe(result.commitment) } : null;
        } });
    }
    if (pendingQuery.test(text)) return showApprovals('pending', payload, eventId, stamp, messageId);
    if (text === '我的委托' || text === '查看委托') return showApprovals('all', payload, eventId, stamp, messageId);
    if (text === '委托帮助' || text === '委托') return help + digestHelp + '核对排程申请，可发“待确认委托”。分步验收请发“步骤帮助”。';
    const decision = scheduleDecision.exec(text);
    if (decision) {
      const accept = decision[1] === '确认';
      const at = now();
      const pending = approvals.pending(owner(), target()).find(p => p.code === decision[2]);
      const subscription = pending?.body.plan.kind === DIGEST_KIND;
      if (accept && !tasksAllowed()) return subscription ? digestUnavailable : '请先启用委托和提醒，并检查消息存储。';
      if (!validScheduleEvent(messageId, stamp, at)) return invalidSchedule;
      if (!accept && pending) {
        // Refusing a pending request does not require a successful delivery.
        const original = outbox.findByDedupe(replyPrefix + pending.body.plan.eventId);
        if (stamp + 999 < pending.createdAt || String(original?.result?.message_id) === String(messageId)) return invalidSchedule;
      }
      const receipt = accept && pending && (subscription ? digestReceipt : scheduleReceipt)({
        pending, outbox, reference: stamp, eventId, messageId, at, formatTime });
      if (accept && pending && !receipt) return '还无法核实原' + (subscription ? '订阅' : '委托') +
        '申请的送达回执或确认时间。如刚收到，请稍等 1 秒，再用新消息确认。';
      const result = approvals.settle({ owner: owner(), session: target(), code: decision[2], accept, eventId, tasks, github,
        ...(subscription ? { digestReceipt: receipt } : { scheduleReceipt: receipt }) });
      if (result.reason === 'digest_exists') return '已有待办订阅，未重复创建。可用“我的委托”核对。';
      if (result.reason === 'track_exists') return duplicateTrack;
      if (result.reason === 'watch_exists') return '已有关注，未重复创建。可用“我的委托”核对。';
      if (result.reason === 'watch_changed') return '同步或授权已变化，请核对近况后重新申请。';
      if (!result.ok) return '确认码无效、已使用或已过期，请重新核对委托。';
      if (!result.task) return '已拒绝，未安排提醒。';
      if (isDigest(result.task)) return '已确认待办订阅。\n' + taskDetail(result.task, now());
      if (result.task.watch) return '已确认项目关注。\n' + describe(result.task) + '\n' + watchProgress(result.task, formatTime);
      if (result.task.recurrence.kind === 'weekly') {
        const start = steps.detail(result.task, payload, eventId, stamp, messageId, 'start');
        if (start) return start;
      }
      return (result.task.recurrence.kind === 'weekly' ? '已确认长期目标。\n' : '已确认每日委托。\n') + describe(result.task);
    }
    if (text.startsWith('长期目标')) {
      const match = /^长期目标\s+([^，,]{1,120})[，,]\s*验收\s+([^，,]{1,120})[，,]\s*(?:步骤 +([^，,]{1,240})[，,]\s*)?每周([一二三四五六日天])\s*(\d{1,2}[:：]\d{2})\s+共\s*([1-9]\d?)\s*次$/.exec(text);
      if (!match || !match[1].trim() || !match[2].trim()) return stepPlanHelp;
      const requested = parseGoalSteps(match[3]);
      if (requested === null) return stepPlanHelp;
      const weekday = '日一二三四五六'.indexOf(match[4] === '天' ? '日' : match[4]);
      const local = new Date(reference);
      local.setDate(local.getDate() + (weekday - local.getDay() + 7) % 7);
      let first = parseDelegationTime('今天 ' + match[5], local.getTime());
      if (first && first <= reference) first = parseDelegationTime('下周' + match[4] + ' ' + match[5], reference);
      const count = Number(match[6]);
      if (!tasksAllowed()) return '请先启用委托和提醒，并检查消息存储。';
      if (!validScheduleEvent(messageId, stamp, now())) return invalidSchedule;
      if (!first || first <= now() || count < 2 || count > 26) return '需要有效时间和 2–26 次的每周跟进上限。';
      const goal = match[1].trim(), acceptance = match[2].trim();
      const plan = { version: 2, kind: 'weekly', first, goal, acceptance, count, eventId, ...(requested && { steps: requested }) };
      if (activeStepPlan(tasks, owner(), target(), plan)) return duplicateTrack;
      const pending = approvals.propose(owner(), target(), plan);
      if (!pending.ok) return '暂时无法新增确认，请先处理已有的待确认事项。';
      payload.approvals = [pending.id];
      return scheduleProposalText(plan, pending.code, formatTime);
    }
    if (text.startsWith('记录进展')) {
      const match = /^记录进展\s+(c_[a-f0-9]{16})\s+(.{1,200})$/.exec(text);
      if (!match || !match[2].trim()) return '用“记录进展 编号 进展内容”，内容最多 200 字。';
      if (!mine(tasks.get(match[1]))) return '找不到这项目标。';
      if (!enabled()) return '请先启用委托。';
      const result = tasks.recordProgress(match[1], { owner: owner(), eventId, note: match[2].trim() });
      return result.ok ? '已记下进展，目标仍需你确认完成。\n' + describe(result.commitment)
        : '只能给未结束的长期目标记录进展。';
    }
    const daily = /^委托\s*每天\s*(\d{1,2}[:：]\d{2})[，, ]+(.{1,200}?)[，, ]+共\s*([1-9]\d?)\s*次$/.exec(text);
    if (daily) {
      if (!tasksAllowed()) return '请先启用委托和提醒，并检查消息存储。';
      if (!validScheduleEvent(messageId, stamp, now())) return invalidSchedule;
      const count = Number(daily[3]), goal = daily[2].trim();
      let first = parseDelegationTime('今天 ' + daily[1], reference);
      if (first && first <= reference) first = parseDelegationTime('明天 ' + daily[1], reference);
      if (!first || first <= now() || !goal || count < 2 || count > 31) return '需要有效时间和 2–31 次的提醒上限。';
      const plan = { version: 1, first, goal, count, eventId };
      const pending = approvals.propose(owner(), target(), plan);
      if (!pending.ok) return '暂时无法新增确认，请先处理已有的待确认事项。';
      payload.approvals = [pending.id];
      return scheduleProposalText(plan, pending.code, formatTime);
    }
    const edit = action.exec(text);
    if (edit) {
      const [, verb, id, time] = edit;
      const current = tasks.get(id);
      if (!mine(current)) return '找不到这项委托。';
      if (!['改期', '恢复'].includes(verb) && time) return help;
      if (verb === '查询') {
        const detail = current.recurrence?.kind === 'weekly' && steps.detail(current, payload, eventId, stamp, messageId);
        return detail || taskDetail(current, now(), !isDigest(current) || tasksAllowed());
      }
      if (isDigest(current) && (verb === '完成' || verb === '改期' || (verb === '恢复' && time))) {
        return '订阅只能按原计划恢复。要结束或更改时间，请先发“取消委托 ' + id + '”。';
      }
      if (verb === '撤销' || verb === '取消') {
        const result = tasks.cancel(id);
        return result.ok ? describe(result.commitment) + '。已交给网关的消息可能仍会送达。' : describe(current);
      }
      if (['暂停', '改期'].includes(verb) && tasks.deliveryInProgress(current)) return '上次投递尚未核对，暂时无法暂停或改期。';
      if (verb === '暂停') {
        const result = tasks.pause(id);
        if (isDigest(current) && result.ok) return taskDetail(result.commitment, now(), tasksAllowed());
        return result.ok ? describe(result.commitment) : '当前无法暂停。' + describe(current);
      }
      if (verb === '完成') {
        const issue = current.recurrence?.kind === 'weekly' && steps.completionIssue(current, stamp, messageId);
        if (issue) return issue;
        const result = tasks.complete(id, { evidence: { source: 'user_confirmation', message_id: eventId, confirmed_by: owner() } });
        if (result.reason === 'steps_incomplete') return '目标还有步骤未通过验收，请先查询委托。';
        return result.ok ? describe(result.commitment) : '当前无法完成。' + describe(current);
      }
      if (isDigest(current) && !tasksAllowed()) return digestUnavailable;
      if (!allowed()) return '请先启用委托和提醒，并检查消息存储。';
      if (current.status === 'waiting_user') return '这项提醒已经送达。需要再提醒一次时，请新建委托。';
      if (current.status === 'blocked') return '请先核对上一次投递结果，避免重复。';
      const due = time && parseDelegationTime(time, reference);
      if ((time || verb === '改期') && !(due > now())) return '请给出未来的具体时间。' + help;
      if (current.watch && (current.expires_at <= now() || due >= current.expires_at)) return '核对时间须早于原截止时间，延长关注请重新委托。';
      const result = verb === '恢复' ? tasks.resume(id, { next_check_at: due }) : tasks.reschedule(id, { next_check_at: due });
      if (result.reason === 'duplicate' && mine(result.commitment)) {
        return '已有相同时间和内容的委托，原委托未更改。\n' + describe(result.commitment);
      }
      if (isDigest(current)) return result.ok ? taskDetail(result.commitment, now()) : '无法恢复。请核对是否已暂停、原期限内是否还剩计划时刻。';
      return result.ok ? describe(result.commitment) : '请检查委托状态和新的提醒时间。' + describe(current);
    }
    const request = create.exec(text), natural = follow.exec(text);
    if (!request && !natural) return /^委托(?:\s|[，,])/.test(text) ? help : null;
    if (!allowed()) return '请先启用委托和提醒，并检查消息存储。';
    const due = parseDelegationTime(request?.[1] ?? natural[2], reference);
    const goal = (request ? request[2] : [natural[1], natural[3]].filter(Boolean).join(' · ')).trim();
    if (!(due > now()) || !goal || goal.length > 200) return '需要未来的具体时间和 1–200 字的事项。' + help;
    const result = tasks.create({
      owner: owner(), target_session: target(), goal, source_event_id: eventId,
      authorization: { explicit: true, granted_by: 'user', source: 'qq_owner_private', scope: 'this_item' },
      next_check_at: due,
    });
    if (!mine(result.commitment)) return '委托未能建立。';
    return (result.created ? '已记下，按本机时间提醒一次。\n' : '已有该委托。\n') +
      describe(result.commitment) + (result.warnings?.length ? '\n' + result.warnings[0].message : '');
  }

  async function handle({ kind, key, event, messageId, scope }) {
    const memory = captureMemoryQuestion({ kind, key, event, messageId });
    if (memory) return memory;
    if (!outbox || kind !== 'private' || !owner() || key !== target() ||
        String(event?.user_id) !== String(cfg.ownerQQ) || !messageId ||
        event.group_id != null || (event.message_type != null && event.message_type !== 'private') ||
        (event.post_type != null && event.post_type !== 'message') ||
        !Array.isArray(event.message) || !event.message.length ||
        !event.message.every(seg => seg.type === 'text' && typeof seg.data?.text === 'string')) return false;
    if (memoryAccessCommand(event, messageId) === 'invalid') return true;
    const input = event.message.map(seg => seg.data.text).join('');
    const dual = dualDialogCommand(input);
    const withdraw = /^(?:撤销(?:双端)?对话|清空对话)$/u.test(input.trim());
    if (withdraw || dual || (event.raw_message !== input && dualDialogCommand(event.raw_message))) {
      // Never let a quote, forwarded code or mixed command reach a different
      // permission handler. Only one original private owner segment may act.
      const segment = event.message[0];
      if ((!withdraw && (!['approve', 'recover', 'context', 'page'].includes(dual) || event.message_type !== 'private')) ||
          event.message.length !== 1 ||
          (event.sub_type != null && !['friend', 'normal'].includes(event.sub_type)) ||
          (event.sender?.user_id != null && String(event.sender.user_id) !== String(cfg.ownerQQ)) ||
          (event.message_id != null && String(event.message_id) !== String(messageId)) ||
          (event.msg_id != null && String(event.msg_id) !== String(messageId)) ||
          Object.keys(segment).sort().join(',') !== 'data,type' || Object.keys(segment.data).join(',') !== 'text' ||
          (event.raw_message != null && event.raw_message !== input) ||
          event.reply != null || event.quote != null || event.forward != null) return true;
    }
    if (mobileChangeCommand(input)) {
      // Never acquire a new page here: the bridge captured the original
      // scope before asynchronous message resolution began.
      if (scope) await dialogInput({ scope, key, kind, event, messageId });
      return true;
    }
    const text = input.trim();
    if (syncCommand(input) && (event.message_type !== 'private' || event.message.length !== 1 ||
        (event.sender?.user_id != null && String(event.sender.user_id) !== String(cfg.ownerQQ)) ||
        (event.message_id != null && String(event.message_id) !== String(messageId)))) return true;
    const invalidText = text.length > 512 || /[\r\n]/.test(text);
    if (preferenceChoiceInput(input)) {
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      const segment = event.message[0];
      if (invalidText || event.message_type !== 'private' || event.message.length !== 1 ||
          (event.sub_type != null && !['friend', 'normal'].includes(event.sub_type)) ||
          (event.msg_id != null && String(event.msg_id) !== String(messageId)) ||
          Object.keys(segment).sort().join(',') !== 'data,type' || Object.keys(segment.data).join(',') !== 'text' ||
          (event.raw_message != null && event.raw_message !== input) ||
          event.reply != null || event.quote != null || event.forward != null ||
          !validScheduleEvent(messageId, stamp, now()) ||
          (event.sender?.user_id != null && String(event.sender.user_id) !== String(cfg.ownerQQ)) ||
          (event.message_id != null && String(event.message_id) !== String(messageId))) return true;
      return preferenceReply(key, event, messageId, input, stamp);
    }
    if (trackAccessCommand(input)) {
      // A quote, pasted challenge or split text may be private, but never
      // authorizes the plan. Accept the original single owner message only.
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      if (event.message.length !== 1 || !/^(?:授权项目跟进 [a-f0-9]{12}|撤销项目跟进)$/u.test(input) ||
          !validScheduleEvent(messageId, stamp, now())) return true;
      await outbox.sendCommandReply(replyPrefix + digest(key + '/' + messageId), store => {
        if (store !== db || !tasksAllowed() || key !== target() || String(event.user_id) !== String(cfg.ownerQQ)) return null;
        const request = workspace.trackConsent(input, stamp, messageId);
        return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: owner(), text: request.text,
          ...(request.id && { trackGrant: request.id }) }, committed: request.committed };
      });
      return true;
    }
    const mailAccess = mailAccessCommand(input);
    const proposalAccess = proposalAccessCommand(input);
    const paperFollowup = paperDetailCommand(input);
    if (proposalAccess || mailAccess || dialogCommand(input) || paperFollowup) {
      const marker = replyPrefix + digest(key + '/' + messageId);
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      await outbox.sendCommandReply(marker, store => {
        if (store !== db || key !== target() || String(event.user_id) !== String(cfg.ownerQQ) ||
            event.group_id != null || (event.message_type && event.message_type !== 'private') ||
            (event.post_type && event.post_type !== 'message')) return null;
        const reference = validScheduleEvent(messageId, stamp, now()) ? stamp : null;
        let reply;
        if (paperFollowup) {
          if (event.message_type !== 'private' || event.message.length !== 1) return null;
          reply = paperDetail.prepare(input, marker, reference, messageId);
        } else if (proposalAccess) {
          if (!reference || input.length > 64 || !/^(?:授权单次审批 [a-f0-9]{12}|撤销单次审批)$/u.test(input) ||
              /[\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(input)) return null;
          const request = workspace.proposalConsent(input, reference, messageId);
          reply = { text: request.text, ...(request.id && { proposalGrant: request.id }), committed: request.committed };
        } else if (mailAccess) {
          const valid = reference && input.length <= 64 && /^(?:授权邮件 +[a-f0-9]{12}|撤销邮件)$/iu.test(text) &&
            !/[\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(input);
          if (!valid) return null;
          const request = workspace.mailConsent(text, reference, messageId);
          reply = { text: request.text, ...(request.id && { mailGrant: request.id }), committed: request.committed };
        } else reply = dialog.prepare(input, marker, reference);
        if (reply.text === preferenceRevokeReply && reply.preferenceGrant) choice.reset();
        const { committed, ...fields } = reply;
        return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: owner(), ...fields }, committed };
      });
      return true;
    }
    if (repositoryCommand(input)) {
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      if (event.message_type !== 'private' || event.message.length !== 1 ||
          !validScheduleEvent(messageId, stamp, now())) return true;
      const marker = replyPrefix + digest(key + '/' + messageId);
      await outbox.sendCommandReply(marker, store => {
        if (store !== db || key !== target() || String(event.user_id) !== String(cfg.ownerQQ)) return null;
        const original = (event.message_id == null || String(event.message_id) === String(messageId)) &&
          (event.raw_message == null || event.raw_message === input) &&
          (event.sub_type == null || event.sub_type === 'friend' || event.sub_type === 'normal') &&
          (event.sender?.user_id == null || String(event.sender.user_id) === String(cfg.ownerQQ));
        const { committed, ...fields } = repository.prepare(input, marker, stamp, messageId, original);
        return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: owner(), ...fields }, committed };
      });
      return true;
    }
    if (goalStepCommand(input)) {
      const eventId = digest(key + '/' + messageId);
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      await outbox.sendCommandReply(replyPrefix + eventId, store => {
        if (store !== db || key !== target() || String(event.user_id) !== String(cfg.ownerQQ)) return null;
        return runCommand(() => {
          const payload = { type: 'command_reply', owner: owner() };
          payload.text = steps.command(input, payload, eventId, stamp, messageId);
          cached = null;
          return { key, kind: 'commitment-reply', payload };
        });
      });
      return true;
    }
    const slot = slotRequest(input);
    const notification = notificationIntent(input);
    const companionship = companionIntent(input);
    if (companionship || notification || slot || tomorrowRequest(input)) {
      const marker = replyPrefix + digest(key + '/' + messageId);
      const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
      await outbox.sendCommandReply(marker, store => {
        if (store !== db || key !== target() || String(event.user_id) !== String(cfg.ownerQQ)) return null;
        const reference = validScheduleEvent(messageId, stamp, now()) ? stamp : null;
        const request = companionship ? companion.prepare(companionship, input, marker, reference) :
          notification ? notifications.prepare(notification, input, marker, reference) :
          slot ? slots.prepare(slot, marker, reference) : tomorrow.prepare(input, marker, reference);
        return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: owner(), ...request } };
      });
      return true;
    }
    if (webRequest(text)) {
      // A recognized private request remains local even if no reply could be queued.
      await web.handle(input.length > 512 || /[\r\n]/.test(input) ? '' : input,
        key, replyPrefix + digest(key + '/' + messageId), Number.isSafeInteger(event.time) ? event.time * 1000 : null, messageId);
      return true;
    }
    if (projectPaperPolicy?.request?.(text)) return projectPaperPolicy.handle(invalidText ? '' : text, key,
      replyPrefix + digest(key + '/' + messageId), Number.isSafeInteger(event.time) ? event.time * 1000 : null, messageId);
    if (buildRequest(text)) return builds.handle(invalidText ? '' : text, key, replyPrefix + digest(key + '/' + messageId),
      Number.isSafeInteger(event.time) ? event.time * 1000 : null, messageId);
    if (documentRequest(text)) return documents.handle(invalidText ? '' : text, key, replyPrefix + digest(key + '/' + messageId));
    if (mail && mailRequest(text)) {
      if (mailBriefAlias(text)) {
        const at = now(), stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
        if (input !== text || event.message.length !== 1 || !validScheduleEvent(messageId, stamp, at) ||
            at - stamp >= 5 * 60000 || new Date(stamp).toDateString() !== new Date(at).toDateString()) return true;
      }
      return mail.handle(invalidText ? '' : text, key, replyPrefix + digest(key + '/' + messageId));
    }
    const pull = pullRequest(text);
    const subscription = digestRequest(text);
    const schedule = scheduleCommand(text);
    const wrongForm = schedule && (input.length > 512 || /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(input) ||
      (!pendingQuery.test(text) && !scheduleDecision.test(text)));
    if ((/^(?:委托\s*每天|长期目标)/.test(text) ||
        (watchRequest.test(text) && !follow.test(text))) &&
        (input.length > 512 || /[\r\n\p{Cf}\u2028\u2029]/u.test(input))) return true;
    if (invalidText && !pull && !subscription && !wrongForm) return false;
    const appAccess = /^(?:授权应用台(?:\s|$)|撤销应用台$|确认开关(?:\s|$))/.test(text);
    const readingAccess = /^(?:授权阅读清单(?:\s|$)|撤销阅读清单$)/.test(text);
    const access = appAccess || readingAccess || /^(?:授权任务台(?:\s|$)|撤销任务台$)/.test(text);
    const position = todayPosition(text);
    const lookup = dayLookupText(text);
    const brief = todayBriefQuery.test(lookup);
    const today = brief || !!position || todayQuery.test(text);
    const natural = dayAgendaQuery.exec(lookup);
    const localQuery = natural || today || pull || subscription || paperRequest(text) || schedule;
    if (!localQuery && !access && !enabled() && !/^拒绝委托/.test(text) && !action.test(text) && !['我的委托', '查看委托'].includes(text)) return false;
    const agenda = natural || /^(今天|明天)(?:的)?日程(?:和委托冲突吗[？?]?)?$/.exec(text);
    if (!localQuery && !access && !agenda && !watchRequest.test(text) && !githubQuery.test(text) && !isReadingRequest(text) && !/^(?:长期目标|记录进展|委托|确认委托|拒绝委托|我的委托|查看委托|帮我(?:盯着|跟一下))/.test(text) && !action.test(text)) return false;
    if (!localQuery && !appAccess && !readingAccess && !enabled() && !hasHistory()) return false;
    const reference = Number.isSafeInteger(event.time) && event.time > 0 ? Math.min(now(), event.time * 1000) : now();
    const eventId = digest(key + '/' + messageId);
    const dedupeKey = replyPrefix + eventId;
    const handled = await outbox.sendCommandReply(dedupeKey, store => {
      if (store !== db) throw new Error('委托与回执需要使用同一个数据库');
      let snapshot, window;
      if (agenda && enabled()) {
        if (natural) {
          if (key !== target() || String(event.user_id) !== String(cfg.ownerQQ)) return null;
          try {
            window = agendaWindow({ calendar: calendar(), tasks: ownerRows(), day: agenda[1], now: now() });
            snapshot = window?.calendar;
          } catch { /* No confirmed source. Keep this request local. */ }
        } else snapshot = calendar();
      }
      const payload = { type: 'command_reply', owner: owner() };
      if (wrongForm) {
        payload.text = '请在主人私聊单独发送“待确认委托”、“确认委托 六位码”或“拒绝委托 六位码”。';
        return { key, kind: 'commitment-reply', payload };
      }
      if (pull) {
        const reply = pulls.prepare(invalidText ? '' : text, payload.owner, dedupeKey);
        return { key, kind: 'commitment-reply', payload: { ...payload, ...reply } };
      }
      if (today) {
        const at = now();
        // A missing or future QQ timestamp cannot establish which list was visible.
        const stamp = Number.isSafeInteger(event.time) ? event.time * 1000 : null;
        if (brief) {
          const valid = validScheduleEvent(messageId, stamp, at) && at - stamp < todayLifetime &&
            new Date(stamp).toDateString() === new Date(at).toDateString() && input.length <= 512;
          const reply = valid && todayReply(at, 0, stamp, { brief: { at, reference: stamp } }, dedupeKey);
          payload.text = valid ? '今日简报暂不可用，请检查委托、提醒和主人私聊权限。'
            : '无法核实本次消息，请在主人私聊重新发送“今日简报”。';
          return { key, kind: 'commitment-reply', payload: reply ? { ...payload, ...reply } : payload };
        }
        const reply = todayReply(at, position, validScheduleEvent(messageId, stamp, at) ? stamp : null);
        if (!reply) return null;
        return { key, kind: 'commitment-reply', payload: { ...payload, ...reply } };
      }
      if (access) {
        const authorize = readingAccess ? workspace.readingConsent : appAccess ? workspace.appConsent : workspace.consent;
        const request = authorize(text, Number.isSafeInteger(event.time) ? event.time * 1000 : null, eventId);
        payload.text = request.text;
        if (request.id) payload[readingAccess ? 'readingGrant' : appAccess ? 'appGrant' : 'workspaceGrant'] = request.id;
        return { key, kind: 'commitment-reply', payload, committed: request.committed };
      }
      return runCommand(() => {
        const changes = [];
        const reply = !agenda ? replyFor(text, eventId, reference, payload, messageId,
          Number.isSafeInteger(event.time) ? event.time * 1000 : null, fn => changes.push(fn))
          : !snapshot ? '没有可核对的日历快照，请检查日历订阅授权和最近一次同步。'
          : (window?.partial ? partialAgenda + '\n' : '') +
            ownerAgenda({ calendar: snapshot, tasks: window?.tasks ?? ownerRows(), day: agenda[1], now: window?.now ?? now() });
        if (reply == null) return null;
        cached = null;
        payload.text = reply;
        if (snapshot) {
          payload.agenda = snapshot.revision;
          payload.validUntil = window?.expires ?? now() + 5 * 60 * 1000;
        }
        return { key, kind: 'commitment-reply', payload, committed: () => changes.forEach(fn => fn()) };
      });
    });
    if (handled && paperRequest(text)) paperSession.capture(dedupeKey);
    return brief || !!natural || handled;
  }

  let cached;
  function summaryCalendar(at) {
    try {
      const source = enabled() && calendar();
      if (!source || !Array.isArray(source.intervals)) return {};
      const { revision, at: synced, coverage } = source;
      const slots = source.intervals.map(({ start, end }) => ({ start, end }));
      const snapshot = { revision, at: synced, intervals: slots,
        coverage: coverage && { from: coverage.from, until: coverage.until } };
      // A repeated feed revision need not mean identical coverage or windows.
      return { snapshot, sourceKey: digest(JSON.stringify([snapshot, synced <= at, at - synced < 86400000])) };
    } catch { return {}; }
  }
  function summary() {
    const at = now(), account = owner();
    if (!account) return null;
    const day = new Date(at);
    day.setHours(0, 0, 0, 0);
    const start = day.getTime();
    try {
      const { snapshot, sourceKey } = summaryCalendar(at);
      let canReadBrief = false;
      try { canReadBrief = tasksAllowed() === true; } catch { /* Keep basic task counts. */ }
      if (owner() !== account) return null;
      if (cached?.owner === account && cached.day === start && cached.at <= at && at < cached.until &&
        cached.canReadBrief === canReadBrief && cached.sourceKey === sourceKey &&
        cached.value.enabled === enabled()) return cached.value;
      let until = at + 10000;
      const value = { enabled: enabled(), active: 0, awaiting: 0, paused: 0, blocked: 0, completedToday: 0 };
      if (value.enabled) {
        const pending = approvals.pending(account, target());
        value.awaiting = pending.length;
        for (const request of pending) until = Math.min(until, request.expiresAt, request.body.plan.first);
      }
      const items = ownerRows();
      if (snapshot) {
        try { value.agenda = agendaCounts(snapshot, items, at); } catch { /* Omit an invalid agenda only. */ }
      }
      if (canReadBrief) {
        try {
          const { counts, expires } = todayBrief({ tasks: items, calendar: snapshot, now: at, formatTime });
          if (expires > now() && owner() === account && tasksAllowed()) {
            value.brief = counts;
            until = Math.min(until, expires);
          }
        } catch { /* A brief must never interrupt the supervisor heartbeat. */ }
      }
      for (const task of items) {
        if (task.status === 'active' || task.status === 'waiting_external') value.active++;
        if (task.status === 'waiting_user') value.awaiting++;
        if (task.status === 'paused') value.paused++;
        if (task.status === 'blocked' || task.status === 'failed') value.blocked++;
        if (task.status === 'done' && task.completed_at >= start && task.completed_at <= at) value.completedToday++;
      }
      cached = { owner: account, hasMine: items.length > 0, at, until, day: start,
        sourceKey, canReadBrief, value };
      return value;
    } catch {
      // Failure to read tasks must never interrupt the supervisor heartbeat.
      return null;
    }
  }
  return { guard, handle, dialogInput, captureMemoryQuestion, tasks, summary, workspace, preferenceBusy: choice.busy, projectPapers: paperSession.projectPapers };
}

const projectGrantReply = p => !!p && (Object.hasOwn(p, 'paperGrantRef') || p.text === '请在主人私聊重新申请每日项目论文。');

// Keep old pending entries closed even after the feature or its storage is disabled.
export function guardDelegationDelivery(service, item) {
  if (service) return service.guard(item);
  if (trackReply(item.payload)) throw Object.assign(new Error('项目跟进授权已失效'), { permanent: true });
  if (item.payload && Object.hasOwn(item.payload, 'proposalGrant')) throw Object.assign(new Error('单次审批已失效'), { permanent: true });
  if (item.payload && Object.hasOwn(item.payload, 'mailGrant')) throw Object.assign(new Error('邮件授权失效'), { permanent: true });
  if (dialogReply(item.payload)) throw Object.assign(new Error('桌面接续已失效'), { permanent: true });
  if (preferenceChoiceReply(item.payload)) throw Object.assign(new Error('回答偏好申请已失效'), { permanent: true });
  if (paperDetailReply(item.payload) || companionReply(item.payload) || notificationReply(item.payload) || tomorrowReply(item.payload) || goalStepReply(item.payload) || slotReply(item.payload) || projectGrantReply(item.payload) || webReply(item.payload) ||
      repositoryReply(item.payload) || documentReply(item.payload) || pullReply(item.payload) || buildReply(item.payload) || paperReply(item.payload) || digestApproval(item.payload) ||
      item.payload?.text === DIGEST_PLACEHOLDER || item.payload?.kind === DIGEST_KIND || String(item.kind || '').startsWith('commitment') ||
      /^commitment(?:-reply)?:/.test(item.dedupeKey) ||
      item.payload?.type === 'commitment_notification') {
    throw Object.assign(new Error('委托服务尚未就绪'), { holdMs: 300000 });
  }
}
