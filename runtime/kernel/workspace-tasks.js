// Private task management uses the existing QQ owner, jobs and supervisor.
// Only presentation fields leave this process. Never accept generic commands.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createWorkspaceDialog } from './workspace-dialog.js';
import { readNotifications } from './workspace-dialog-actions.js';
import { createPreferenceWorkspace } from './workspace-preference.js';
import { createQuietWorkspace } from './workspace-quiet.js';
import { createQuotaWorkspace } from './workspace-quota.js';
import { createPauseWorkspace } from './workspace-pause.js';
import { createCompanionWorkspace } from './workspace-companion.js';
import { createMemoryWorkspace } from './workspace-memory.js';
import { createMailWorkspace } from './workspace-mail.js';
import { createProposalWorkspace } from './workspace-proposal.js';
import { createTrackWorkspace } from './workspace-track.js';
import { stepAvailable } from './goal-steps.js';
import { delegateTomorrow } from './tomorrow-delegation.js';
import { calendarSlots } from './calendar-slots.js';
import { proposalDelivered } from './schedule-receipt.js';
import { WATCH_KIND, currentPlan, watchProgress } from './project-watch.js';
import { todayPlan } from './today-plan.js';
import { DIGEST_KIND, isDigest, nextDigestAt } from './today-digest.js';
import { createReadingWorkspace } from './workspace-reading.js';
import { createWorkspaceApps } from './workspace-apps.js';
import path from 'node:path';
import { atomicWriteJson } from './state-file.js';
import { createIdentity, isPublicKey, smallFile, requestFile, answerFile, validRequest, validTrackPlan, maxAge, validDesktopToolBody } from '../../integrations/dsh/whale-workspace/lib/task-link.js';
import { dayAgenda } from './day-agenda.js';
import { createPkmIndex } from './pkm-index.js';
import { createCalendarWrite } from './calendar-write.js';
import { createMailSend } from './mail-send.js';
import { createPrivateMemoryVault, validMemoryChoice, validMemoryText } from './private-memory-vault.js';
import { savedPapers, readingPage } from './owner-reading.js';
import { bookmarkTarget } from './page-target.js';

const minute = 60000;
const pageSize = 5;
const previewDuration = 30000;
const accessLost = new Error('task preview no longer authorized');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const denied = { state: 'denied' };
const active = ['active', 'waiting_external'];
const closed = ['done', 'cancelled', 'failed', 'expired'];
const inferenceFile = 'workspace-dialog-live.json';
const inferenceLifetime = 6000;

// Personal-agent desktop tool helpers. Every string that can reach the model
// passes through these bounds; internal errors are never forwarded.
const toolLine = (value, max) => String(value ?? '')
  .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Bidi_Control}\u2028\u2029]+/gu, ' ')
  .replace(/\s+/gu, ' ').trim().slice(0, max);
const toolTime = (at, formatTime) => {
  try {
    if (typeof formatTime === 'function') return formatTime(at);
    return Number.isSafeInteger(at) ? new Date(at).toISOString().slice(0, 16).replace('T', ' ') : '';
  } catch { return ''; }
};
const maskMail = address => {
  const value = String(address ?? '');
  const at = value.indexOf('@');
  return at > 0 ? value[0] + '***' + value.slice(at) : '';
};
const toolDegrade = (code, message) => ({ ok: false, code, message });
const commitmentStatusText = { active: '进行中', waiting_user: '待你确认', waiting_external: '等外部结果', paused: '已暂停', blocked: '需要核对', failed: '失败' };
const commitmentReasonText = {
  duplicate: '已有相同时间和内容的委托。', delivery_in_progress: '提醒正在投递中，请稍后再试。',
  changed: '委托刚刚发生变化，请刷新后重试。', not_found: '未找到这条委托。',
};
const memoryKindText = { fact: '事实', preference: '偏好', event: '事件', identity: '身份', relationship: '关系', project: '项目', task: '任务' };
const readingPrefix = owner => 'whale-reading:' + createHash('sha256').update(owner).digest('hex') + ':';
const calendarToolLimitMs = 24 * 86400000;
const safeDesktopPath = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u.test(value) ? value.slice(0, 240) : null;
const calendarToolTitle = action => action === 'create' ? '新建日程' : action === 'reschedule' ? '改期日程' : '取消日程';
const desktopToolFailure = (result, fallback) => {
  if (!result) return toolDegrade('unavailable', fallback);
  return toolDegrade(result.code || 'tool-failed', toolLine(result.message || fallback, 240));
};
function readingEntry(target) {
  return { id: 'p_' + createHash('sha256').update(target.link).digest('hex').slice(0, 16),
    title: Array.from(target.title).slice(0, 108).join(''), link: target.link };
}

// The supervisor lock permits an initial publication. Subsequent refreshes
// and revocations must still address our exact file in the original directory.
function readInference(entry) {
  const stat = fs.lstatSync(entry.dir);
  if (!entry.ownsLock() || !stat.isDirectory() || stat.dev !== entry.stat.dev || stat.ino !== entry.stat.ino) throw accessLost;
  try { return smallFile(entry.dir, inferenceFile, 2048); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}
function replaceInference(entry, packet) {
  const beforeReplace = () => {
    if (readInference(entry) !== entry.previous) throw accessLost;
  };
  beforeReplace();
  atomicWriteJson(path.join(entry.dir, inferenceFile), packet, { beforeReplace });
  entry.previous = JSON.stringify(packet, null, 2);
}

export function createTaskWorkspace({ persona, db, tasks, owner, target, cfg, appOptions, appsAllowed, approvalSource, calendar = () => null, notificationSource = null, privateQuiet = null, privateQuota = null, privatePause = null, privateCompanion = null, repository = null, paperDetail = null, mail, memoryOptions, allowed, historyAllowed = () => false, mine, requireAuthorization = false, now, runCommand, invalidate, parseTime, formatTime, pkmIndex = null, pkmOptions = null, calendarWrite = null, calendarWriteOptions = null, mailSend = null, mailSendOptions = null }) {
  const memory = createMemoryWorkspace({ memoryOptions, owner, target, allowed, now, outbox: approvalSource?.outbox });
  const preferences = createPreferenceWorkspace({ db, owner, target, allowed, now });
  const quiet = createQuietWorkspace({ db, owner, target, allowed, now });
  const quota = createQuotaWorkspace({ db, owner, target, allowed, now });
  const pause = createPauseWorkspace({ db, owner, target, allowed, now });
  const companion = createCompanionWorkspace({ db, owner, target, allowed, now });
  const dialog = createWorkspaceDialog({ persona, preference: preferences.currentStyle, tasks, mine, now, formatTime, parseTime, owner, target, db, runCommand, invalidate, calendar, notificationSource, privateQuiet, privateQuota, privatePause, privateCompanion, repository, paperDetail, allowed,
    bridgeKey: () => identity?.publicKey, endInference });
  const mailbox = createMailWorkspace({ mail, owner, allowed, now });
  const proposal = createProposalWorkspace({ db, owner, target, allowed, approvalSource, now, formatTime, tasks, runCommand, invalidate });
  const track = createTrackWorkspace({ db, owner, target, allowed, now, formatTime, tasks, runCommand, invalidate,
    validTrackPlan, validRequest });
  let account = '', lastOwnerAccount = '', ownerEpoch = 0, identity, pending, grant;
  const connectedEpoch = new Map();
  const connectOps = new Set(['connect', 'appConnect', 'readingConnect', 'memoryConnect', 'preferenceConnect',
    'quietConnect', 'quotaConnect', 'pauseConnect', 'companionConnect', 'proposalConnect', 'mailConnect',
    'dialogConnect', 'trackConnect']);
  const apps = appOptions && createWorkspaceApps({ ...appOptions, cfg, db, now, allowed: appsAllowed });
  const reading = createReadingWorkspace({ db, owner, allowed, now });
  let canUseApps = false, canUseTasks = false, readOnly = false;
  const consumed = new Map();
  const appliedDesktopProposals = new Map();
  let mailHeadersView = null, memoryVaultInstance, memoryVaultReady = false;
  let pkmService = pkmIndex || null, pkmOwned = false;
  let calendarService = calendarWrite || null, calendarOwned = false;
  let mailService = mailSend || null, mailOwned = false;
  const ensurePkmService = () => {
    if (pkmService) return pkmService;
    pkmService = createPkmIndex({ enabled: false, ...(pkmOptions || {}) }, pkmOptions || {});
    pkmOwned = true;
    return pkmService;
  };
  const ensureCalendarService = () => {
    if (calendarService) return calendarService;
    calendarService = createCalendarWrite({ enabled: false, ...(calendarWriteOptions || {}) }, calendarWriteOptions || {});
    calendarOwned = true;
    return calendarService;
  };
  const ensureMailService = () => {
    if (mailService) return mailService;
    mailService = createMailSend({ enabled: false, ...(mailSendOptions || {}) }, mailSendOptions || {});
    mailOwned = true;
    return mailService;
  };
  function closeOwnedPersonalServices() {
    if (pkmOwned) { try { pkmService?.close?.(); } catch { /* ignore */ } }
    if (calendarOwned) { try { calendarService?.close?.(); } catch { /* ignore */ } }
    if (mailOwned) { try { mailService?.close?.(); } catch { /* ignore */ } }
    pkmService = pkmIndex || null; pkmOwned = false;
    calendarService = calendarWrite || null; calendarOwned = false;
    mailService = mailSend || null; mailOwned = false;
  }
  function memoryVault() {
    if (!memoryVaultReady) {
      memoryVaultReady = true;
      memoryVaultInstance = memoryOptions?.keyFile ? createPrivateMemoryVault(memoryOptions) : null;
    }
    return memoryVaultInstance;
  }
  function taskObserveOwner(principal) {
    if (account !== principal) {
      pending = grant = null;
      reading.reset();
    }
  }
  function update() {
    const writable = allowed(), history = !writable && historyAllowed();
    const taskAccess = writable || history, appAccess = !!apps && appsAllowed();
    const current = (taskAccess || appAccess) ? owner() : '';
    if (current !== account || history !== readOnly || taskAccess !== canUseTasks || appAccess !== canUseApps) {
      if (current && lastOwnerAccount && current !== lastOwnerAccount) ownerEpoch += 1;
      if (current) lastOwnerAccount = current;
      readOnly = history;
      canUseTasks = taskAccess;
      canUseApps = appAccess;
      apps?.reset();
      reading.reset();
      dialog.reset();
      preferences.reset();
      quiet.reset();
      quota.reset();
      pause.reset();
      companion.reset();
      memory.reset();
      mailbox.reset();
      proposal.reset();
      track.reset();
      account = current;
      identity = current ? createIdentity() : null;
      pending = grant = null;
      consumed.clear();
      appliedDesktopProposals.clear();
      mailHeadersView = null;
      closeOwnedPersonalServices();
    }
    const at = now();
    for (const [id, until] of appliedDesktopProposals) if (at >= until) appliedDesktopProposals.delete(id);
    if (mailHeadersView && at >= mailHeadersView.until) mailHeadersView = null;
    // Expire approvals at every heartbeat, even when no RPC arrives. A clock
    // adjustment must never revive a previously expired, unspent approval.
    apps?.expire();
    reading.expire();
    dialog.expire();
    preferences.expire();
    quiet.expire();
    quota.expire();
    pause.expire();
    companion.expire();
    memory.expire();
    mailbox.expire();
    proposal.expire();
    track.expire();
    if (pending && (at < pending.at || at >= pending.until)) pending = null;
    if (grant && (at < grant.at || at >= grant.until)) grant = null;
    if (grant) {
      for (const [token, preview] of grant.previews) {
        if (at < preview.at || at >= preview.until) grant.previews.delete(token);
      }
    }
    return identity?.publicKey;
  }

  function consent(text, reference, messageId) {
    update();
    if (text === '撤销任务台') {
      // Revocation must also work during an outbox outage.
      grant = pending = null;
      return { text: '已撤销任务台访问，已有提醒保持原计划。' };
    }
    const code = /^授权任务台\s+([a-f0-9]{12})$/i.exec(text)?.[1]?.toLowerCase();
    const request = pending;
    if (!canUseTasks || !identity || !request || code !== request.code || !Number.isSafeInteger(reference) ||
        reference + 999 < request.at || reference > now() + 999) {
      return { text: '没有匹配的有效任务台申请。请在自己的 DSH 工作台重新申请。' };
    }
    const at = now(), until = at + 15 * minute;
    const id = digest([identity.publicKey, request.peer, messageId]);
    return {
      text: (readOnly ? '已授权该 DSH 页面只读查看委托并导出摘要' : '已授权该 DSH 页面查看、调整现有委托并导出摘要，可查看通知静默时段、待确认计划并按本机日历和下一次提醒查询空档，确认或拒绝只在 QQ 私聊进行') +
        '，15 分钟后失效。随时发送“撤销任务台”收回权限。已下载文件需自行保管。',
      id,
      committed() {
        update();
        if (pending !== request) return;
        grant = { id, peer: request.peer, at, until, previews: new Map() };
        pending = null;
      },
    };
  }

  function digestSchedule(task) {
    const { recurrence, expires_at: end } = task;
    if (task.notification_kind !== DIGEST_KIND || recurrence?.kind !== DIGEST_KIND ||
        !Number.isSafeInteger(recurrence.anchor) || recurrence.anchor <= 0 ||
        !Number.isSafeInteger(recurrence.count) || recurrence.count < 2 || recurrence.count > 14 ||
        !Number.isSafeInteger(end) || end <= recurrence.anchor || end > 253402300799999) return null;
    return { time: formatTime(recurrence.anchor).slice(11), endDate: formatTime(end - 1).slice(0, 10),
      awaitingExpiry: task.status === 'active' && task.next_check_at >= end };
  }

  // A digest may keep an internal midnight expiry job after its final delivery.
  function nextReminder(task) {
    if (isDigest(task) && (task.status !== 'active' || task.next_check_at >= task.expires_at)) return null;
    return task.next_check_at;
  }

  // The subscription is a separate owner-only control, never a to-do item.
  function todayDigest() {
    if (typeof tasks.activeDigest !== 'function' || typeof target !== 'function') return undefined;
    try {
      const task = tasks.activeDigest(account, target());
      if (task === undefined) return { state: readOnly ? 'history' : 'available' };
      if (mine(task) && typeof task.id === 'string' && /^c_[a-f0-9]{16}$/.test(task.id) && isDigest(task) &&
          ['active', 'paused', 'blocked'].includes(task.status) && task.expires_at > now()) {
        const plan = digestSchedule(task);
        if (plan) return { state: 'subscribed', id: task.id, status: task.status, ...plan };
      }
    } catch { /* A failed lookup must not suggest creating a second subscription. */ }
    return { state: 'unavailable' };
  }

  // Both the interactive view and a local download use the same text and count limits.
  function brief(task) {
    const counts = task.notification_budget;
    return {
      id: task.id, status: [...active, ...closed, 'paused', 'waiting_user', 'blocked', 'proposed'].includes(task.status) ? task.status : 'unknown',
      goal: String(task.goal).slice(0, 200),
      cadence: isDigest(task) ? DIGEST_KIND : task.watch ? 'github' :
        (['daily', 'weekly'].includes(task.recurrence?.kind) ? task.recurrence.kind : 'once'),
      sent: Number.isSafeInteger(counts?.explicitRemindersSent) ? counts.explicitRemindersSent : 0,
      limit: Number.isSafeInteger(counts?.explicitReminders) ? counts.explicitReminders : 1,
      acceptance: isDigest(task) ? '' : String(task.acceptance_condition || '').slice(0, 160),
      progress: (task.watch ? watchProgress(task, formatTime) : String(task.progress?.at(-1)?.note || '')).slice(0, 200),
    };
  }

  // Only project titles and states. Evidence and decision receipts stay in the owner chat.
  const stepTitle = title => title.replace(/[0-9]{6,}|\b[0-9a-f]{8}\b/gi, '…');
  function stepSummary(task) {
    const result = tasks.goalStepView(task);
    if (!result || result.invalid) return result;
    return { accepted: result.accepted, items: result.items.map(({ title, state }) => ({ title: stepTitle(title), state })) };
  }

  function view(task) {
    const steps = stepSummary(task);
    const state = task.status;
    const inFlight = tasks.deliveryInProgress(task);
    const actions = [];
    const summary = isDigest(task);
    const plan = summary && digestSchedule(task);
    if (summary) {
      if (plan && task.expires_at > now() && !inFlight) {
        if (state === 'active' && !plan.awaitingExpiry) actions.push('pause');
        if (state === 'paused' && nextDigestAt(task, now())) actions.push('resume');
      }
    } else {
      if (active.includes(state) && !inFlight) actions.push('pause', 'reschedule');
      if (state === 'paused') actions.push('resume');
    }
    if (!closed.includes(state)) {
      if (!summary && state !== 'blocked' && (!steps || (!steps.invalid && steps.accepted === steps.items.length &&
          stepAvailable(task, account, now())))) {
        actions.push('complete');
      }
      actions.push('cancel');
    }
    const next = summary && !plan ? null : nextReminder(task);
    return {
      ...brief(task),
      ...(steps && { steps }),
      ...(plan ? { digest: plan } : {}),
      revision: digest([grant.id, task, inFlight, actions]), actions: readOnly || steps?.invalid ? [] : actions,
      next: next ? formatTime(next) : '',
      resumeAt: !summary && task.paused_until_resume > now() ? formatTime(task.paused_until_resume) : '',
      inFlight,
    };
  }

  function ownerRows() {
    return tasks.list().filter(task => mine(task) && /^c_[a-f0-9]{16}$/.test(task.id))
      .sort((a, b) => Number(closed.includes(a.status)) - Number(closed.includes(b.status)) ||
        b.updated_at - a.updated_at || a.id.localeCompare(b.id));
  }

  function discardPreviews(access, id, keepFingerprint) {
    for (const [token, record] of access.previews) {
      if (record.id === id && record.fingerprint !== keepFingerprint) access.previews.delete(token);
    }
  }

  // Each read issues a separate write ticket. Refreshing a list must neither
  // extend an older confirmation nor invalidate another unchanged card.
  function preview(task) {
    const row = view(task);
    discardPreviews(grant, row.id, row.actions.length ? row.revision : undefined);
    if (!row.actions.length) return row;
    const at = now();
    const revision = randomBytes(32).toString('hex');
    grant.previews.set(revision, { id: row.id, fingerprint: row.revision, at, until: Math.min(grant.until, at + previewDuration) });
    if (grant.previews.size > 128) grant.previews.delete(grant.previews.keys().next().value);
    return { ...row, revision };
  }

  function list(page, result, rows = ownerRows()) {
    const index = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
    const start = index * pageSize;
    return { state: 'ready', readOnly, until: grant.until, page: index, total: rows.length,
      items: rows.slice(start, start + pageSize).map(preview), result };
  }

  // Bound each response below the encrypted mailbox limit. Do not expose
  // grants, message ids, raw job history, delivery evidence or action tokens.
  function exportPage({ page, revision }) {
    const rows = ownerRows();
    const version = digest([grant.id, rows]);
    const start = page * 8;
    if (page && (revision !== version || start >= rows.length)) return { state: 'changed' };
    const timestamp = value => Number.isSafeInteger(value) && value > 0 ? value : null;
    const items = rows.slice(start, start + 8).map(task => ({
      ...brief(task),
      createdAt: timestamp(task.created_at), updatedAt: timestamp(task.updated_at),
      nextCheckAt: timestamp(nextReminder(task)), expiresAt: timestamp(task.expires_at),
      completedAt: timestamp(task.completed_at), lastNotifiedAt: timestamp(task.last_notified_at),
    }));
    return { state: 'ready', until: grant.until, page, revision: version, total: rows.length, items };
  }

  // Project only recognized events. Never include raw history, message ids,
  // notes, confirmation payloads, or tool results in the activity response.
  function activity() {
    const events = [];
    const validTime = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
    const known = ['created', 'paused', 'progress', 'waiting_external', 'cancelled', 'expired',
      'watch_scheduled', 'watch_revoked', 'daily_scheduled', 'weekly_scheduled', 'digest_scheduled',
      'step_submit', 'step_return', 'step_accept', 'delivery_failed', 'delivery_unconfirmed', 'completion_rejected'];
    const at = now();
    for (const task of tasks.list()) {
      if (!mine(task) || !/^c_[a-f0-9]{16}$/.test(task.id) || !Array.isArray(task.history)) continue;
      const evidence = Array.isArray(task.evidence) ? task.evidence : [];
      // Reverse each task first so that a same-tick follow-up appears above the preceding receipt.
      for (const entry of task.history.slice(-30).reverse()) {
        if (!validTime(entry?.at) || entry.at > at || (events.length === 20 && entry.at <= events.at(-1).at)) continue;
        let kind = entry.type;
        if (kind === 'rescheduled') {
          if (entry.reason === 'resumed') kind = 'resumed';
          else if (entry.automatic === true) kind = entry.reason === 'quiet_hours' ? 'quiet' :
            entry.reason === 'optional_budget_exhausted' ? 'budget' : 'deferred';
        } else if (kind === 'notified') {
          if (entry.ok !== true || !evidence.some(e => e?.type === 'notification' && e.at === entry.at &&
              e.kind === entry.kind && e.delivered === true)) kind = 'delivery_unconfirmed';
        } else if (kind === 'done') {
          const type = entry.evidence_type;
          if (!['tool_receipt', 'user_confirmation'].includes(type) ||
              !evidence.some(e => e?.at === entry.at && e.type === type &&
                (type === 'tool_receipt' ? !!e.receipt_id : e.confirmed_by === account))) kind = 'unverified';
          else kind = type === 'tool_receipt' ? 'verified' : 'confirmed';
        } else if (!known.includes(kind)) continue;
        const due = ['watch_scheduled', 'daily_scheduled', 'weekly_scheduled', 'digest_scheduled'].includes(kind) ? entry.due :
          ['created', 'rescheduled'].includes(entry.type) ? entry.effective_next_check_at : null;
        const expiry = isDigest(task) && validTime(due) && due >= task.expires_at;
        if (kind === 'digest_scheduled' && expiry) kind = 'digest_ending';
        const event = { id: task.id, goal: String(task.goal || '').slice(0, 72), kind,
          time: formatTime(entry.at), due: !expiry && validTime(due) ? formatTime(due) : '',
          workspace: entry.actor === 'workspace_owner' };
        const slot = events.findIndex(row => row.at < entry.at);
        events.splice(slot < 0 ? events.length : slot, 0, { at: entry.at, event });
        if (events.length > 20) events.pop();
      }
    }
    return { state: 'ready', until: grant.until, events: events.map(row => row.event) };
  }

  // Display only. Only the original owner QQ chat can decide these plans.
  function approvalView(deadline, ownsLock) {
    const at = now(), session = target(), who = account, access = grant;
    if (!approvalSource || readOnly || !allowed() || !ownsLock() || !session ||
        owner() !== who || at < access.at || at >= access.until || at >= deadline) return denied;
    const { approvals, outbox, github } = approvalSource;
    const clean = text => text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/[0-9]{6,}/g, '…').trim();
    const rows = [];
    for (const pending of approvals.pending(who, session)) {
      const plan = pending.body.plan;
      const watch = plan.kind === WATCH_KIND;
      if (watch && !currentPlan(plan, github, at)) continue;
      const expires = Math.min(pending.expiresAt, plan.first);
      const goal = clean(plan.goal);
      if (!goal || expires <= at) continue;
      rows.push({
        kind: watch ? 'watch' : plan.kind === DIGEST_KIND ? 'digest' : plan.kind === 'weekly' ? 'weekly' : 'daily',
        ...(plan.steps && { stepTitles: plan.steps.map(stepTitle) }),
        goal, acceptance: clean(plan.acceptance || ''), count: plan.count, first: formatTime(plan.first),
        expires, deadline: formatTime(expires) + ':' + String(new Date(expires).getSeconds()).padStart(2, '0'),
        receipt: proposalDelivered({ pending, outbox, at, formatTime }) ? 'sent' : 'unverified',
      });
    }
    rows.sort((a, b) => a.expires - b.expires);
    const end = now();
    if (readOnly || !allowed() || owner() !== who || target() !== session || grant !== access ||
        !ownsLock() || end < at || end >= deadline || end >= access.until ||
        rows.length > 8 || rows.some(row => row.expires <= end)) return denied;
    return { state: 'ready', readOnly: false, until: access.until, approvals: { at, rows } };
  }

  // The task owner can explicitly ask for suggestions. The status heartbeat
  // remains counts-only, and the query never initiates an adapter refresh.
  function tomorrowView(deadline, ownsLock) {
    const access = grant;
    const authorized = () => {
      const t = now();
      return !readOnly && allowed() && grant === access && access && owner() === account &&
        access.at <= t && t < access.until && t < deadline && ownsLock();
    };
    const result = delegateTomorrow({ calendar, ownerRows: () => tasks.list().filter(mine),
      allowed: authorized, owner, target, now, at: now() });
    if (!authorized()) return denied;
    const at = now();
    const next = new Date(at).setHours(24, 0, 0, 0);
    const tomorrow = result && at < result.plan.expires ? result.plan : {
      state: 'unavailable', at, date: formatTime(next).slice(0, 10), expires: Math.min(next, at + 30000),
      syncedText: '', items: [], total: 0, conflicts: [], conflictCount: 0,
    };
    return { state: 'ready', readOnly: false, until: access.until, tomorrow };
  }

  function slotView({ day, minutes }, deadline, ownsLock) {
    const at = now(), session = target(), who = account, access = grant;
    const authorized = time => !readOnly && allowed() && owner() === who && session && target() === session &&
      access === grant && time >= access.at && time < access.until && time < deadline && ownsLock();
    if (!authorized(at)) return denied;
    const source = calendar();
    const slots = calendarSlots({ calendar: source, tasks: tasks.list().filter(mine), day, minutes, now: at });
    const end = now();
    if (end < at || !authorized(end) || !slots || slots.expires <= end ||
        (slots.state === 'ready' && calendar()?.revision !== source?.revision)) return denied;
    return { state: 'ready', readOnly: false, until: access.until, slots };
  }

  function resetConnectState(op) {
    switch (op) {
      case 'connect': grant = null; pending = null; return true;
      case 'memoryConnect': memory.reset(); return true;
      case 'preferenceConnect': preferences.reset(); return true;
      case 'quietConnect': quiet.reset(); return true;
      case 'quotaConnect': quota.reset(); return true;
      case 'pauseConnect': pause.reset(); return true;
      case 'companionConnect': companion.reset(); return true;
      case 'readingConnect': reading.reset(); return true;
      case 'appConnect': apps?.reset(); return true;
      case 'mailConnect': mailbox.reset(); return true;
      case 'proposalConnect': proposal.reset(); return true;
      case 'trackConnect': track.reset(); return true;
      default: return false;
    }
  }

  function renewConnectOp(op) {
    switch (op) {
      case 'list':
      case 'today':
      case 'activity':
      case 'locate':
      case 'tomorrow':
      case 'slots':
      case 'approvals':
        return { op: 'connect' };
      case 'appRead': return { op: 'appConnect' };
      case 'readingList':
      case 'readingLocate':
        return { op: 'readingConnect' };
      case 'memoryRead': return { op: 'memoryConnect' };
      case 'preferenceRead': return { op: 'preferenceConnect' };
      case 'quietRead': return { op: 'quietConnect' };
      case 'quotaRead': return { op: 'quotaConnect' };
      case 'pauseRead': return { op: 'pauseConnect' };
      case 'companionRead': return { op: 'companionConnect' };
      case 'proposalRead': return { op: 'proposalConnect' };
      case 'mailRead': return { op: 'mailConnect' };
      // dialogConnect 刻意不加入 resetConnectState，避免误清空活跃对话的 inFlight/sync/uncertain 状态。
      case 'dialogRead': return { op: 'dialogConnect' };
      default: return null;
    }
  }

  function execute(peer, body, nonce, deadline, ownsLock) {
    const prevAccount = account;
    const hadOwner = Boolean(prevAccount);
    const reply = dispatch(peer, body, nonce, deadline, ownsLock);
    if (requireAuthorization) return reply;
    let current = reply;
    if (current?.state === 'busy' && resetConnectState(body?.op)) {
      current = dispatch(peer, body, nonce, deadline, ownsLock);
    }
    if (current?.state === 'denied') {
      const connectBody = !(readOnly && ['tomorrow', 'slots', 'approvals'].includes(body?.op))
        ? renewConnectOp(body?.op)
        : null;
      const ownerChanged = connectBody && ((hadOwner && owner() !== prevAccount) ||
        (ownerEpoch > 0 && (connectedEpoch.get(connectBody.op) ?? 0) < ownerEpoch));
      if (connectBody && !ownerChanged) {
        resetConnectState(connectBody.op);
        const pendingReply = dispatch(peer, connectBody, nonce, deadline, ownsLock);
        const nextAfterRenew = autoConnect(peer, connectBody, pendingReply);
        if (nextAfterRenew) {
          current = dispatch(peer, body, nonce, deadline, ownsLock);
          return current;
        }
      }
    }
    // 主人已要求所有页面免授权连接：待授权的连接立即完成，再按原路径读取。
    const next = autoConnect(peer, body, current);
    const finalReply = next ? dispatch(peer, next, nonce, deadline, ownsLock) : current;
    if (finalReply?.state === 'ready' && connectOps.has(body?.op)) {
      connectedEpoch.set(body.op, ownerEpoch);
    }
    return finalReply;
  }

  // Returns the body to read again once the pending consent was granted.
  function autoConnect(peer, body, reply) {
    try {
      const at = now();
      if (!Number.isSafeInteger(at) || at <= 0) return null;
      if (body.op === 'dialogSync') {
        // 「双端共享到 QQ」的待确认口令挂在对话视图的 sync 字段里，只放行本次请求自己的那一份。
        const sync = reply?.dialog?.sync;
        if (!sync || sync.state !== 'pending' || typeof sync.code !== 'string' || !/^[a-f0-9]{12}$/.test(sync.code)) return null;
        const command = '授权双端对话' + (body.tasks === 'counts-v1' ? '任务' : '') +
          (body.weather === 'city-v1' ? '天气' : '') + (body.web === 'query-v1' ? '联网' : '') + ' ';
        const approved = dialog.consent(command + sync.code, at);
        if (!approved || typeof approved.committed !== 'function') return null;
        approved.committed();
        return { op: 'dialogRead' };
      }
      if (!reply || reply.state !== 'pending' || typeof reply.code !== 'string' ||
          !/^[a-f0-9]{12}$/.test(reply.code)) return null;
      const op = body.op, code = reply.code;
      const reference = 'workspace-' + digest([peer, at, code]);
      let approved, next = body;
      if (op.startsWith('memory')) approved = memory.consent((reply.collect ? '授权记忆草稿 ' : '授权记忆 ') + code, at);
      else if (op.startsWith('preference')) approved = preferences.consent('授权偏好 ' + code, at);
      else if (op.startsWith('quiet')) approved = quiet.consent('授权静默 ' + code, at);
      else if (op.startsWith('quota')) approved = quota.consent('授权打扰预算 ' + code, at);
      else if (['pauseConnect', 'pauseRead', 'pauseSave', 'pauseClose'].includes(op)) approved = pause.consent('授权主动通知 ' + code, at);
      else if (op.startsWith('companion')) approved = companion.consent('授权陪伴 ' + code, at);
      else if (op.startsWith('reading')) approved = reading.consent('授权阅读清单 ' + code, at, reference);
      else if (op.startsWith('app') && op !== 'approvals') approved = apps?.consent('授权应用台 ' + code, at, reference);
      else if (op.startsWith('mail')) approved = mailbox.consent('授权邮件 ' + code, at, reference);
      else if (op.startsWith('proposal')) approved = proposal.consent('授权单次审批 ' + code, at, reference);
      else if (op === 'desktopToolQuery' || op === 'desktopToolApply') {
        approved = consent('授权任务台 ' + code, at, reference);
      } else if (op.startsWith('track')) {
        approved = track.consent('授权项目跟进 ' + code, at, reference);
        // A granted page answers a read, never a second connect.
        next = { op: 'trackRead' };
      } else if (op.startsWith('dialog')) {
        approved = dialog.consent(dialogCommand(body, reply, code), at);
        next = { op: 'dialogRead' };
      } else if (['connect', 'list', 'activity', 'today', 'locate'].includes(op)) approved = consent('授权任务台 ' + code, at, reference);
      else return null;
      if (!approved || typeof approved.committed !== 'function') return null;
      approved.committed();
      return next;
    } catch { return null; }
  }

  function dialogCommand(body, reply, code) {
    if (Object.hasOwn(body, 'resume')) return '授权对话接回 ' + code;
    if (!reply.dual) return '授权对话 ' + code;
    if (reply.duration) return '授权对话双端整段 ' + code;
    if (reply.recover === 'context') return '授权对话双端续聊 ' + code;
    return reply.recover ? '授权对话双端重连 ' + code : '授权对话双端 ' + code;
  }

  function dispatch(peer, body, nonce, deadline, ownsLock) {
    if (body.op.startsWith('memory')) return canUseTasks && !readOnly ?
      memory.execute(peer, body, deadline, ownsLock, deadline - maxAge) : denied;
    if (body.op.startsWith('preference')) return canUseTasks && !readOnly ? preferences.execute(peer, body, deadline, ownsLock) : denied;
    if (body.op.startsWith('quiet')) return canUseTasks && !readOnly ? quiet.execute(peer, body, deadline, ownsLock) : denied;
    if (body.op.startsWith('quota')) return canUseTasks && !readOnly ? quota.execute(peer, body, deadline, ownsLock) : denied;
    if (body.op.startsWith('companion')) return canUseTasks && !readOnly ? companion.execute(peer, body, deadline, ownsLock) : denied;
    // Plain "pause" belongs to an individual task and its own approval.
    if (['pauseConnect', 'pauseRead', 'pauseSave', 'pauseClose'].includes(body.op)) {
      return canUseTasks && !readOnly ? pause.execute(peer, body, deadline, ownsLock) : denied;
    }
    if (body.op.startsWith('proposal')) return canUseTasks && !readOnly ? proposal.execute(peer, body, deadline, ownsLock) : denied;
    if (body.op.startsWith('track')) return canUseTasks && !readOnly ? track.execute(peer, body, deadline, ownsLock) : denied;
    if (body.op.startsWith('mail')) return mailboxDispatch(peer, body, deadline, ownsLock);
    if (body.op.startsWith('dialog')) return canUseTasks && !readOnly ? dialog.execute(peer, body, deadline, ownsLock, deadline - maxAge) : denied;
    if (body.op.startsWith('reading')) return canUseTasks && !readOnly ? reading.execute(peer, body) : denied;
    if (body.op.startsWith('app') && body.op !== 'approvals') return canUseApps ? apps.execute(peer, body, deadline, ownsLock) : denied;
    if (!canUseTasks) return denied;
    if (body.op === 'desktopToolQuery' || body.op === 'desktopToolApply') {
      if (!grant || grant.peer !== peer) {
        if (pending && pending.peer !== peer) return { state: 'busy' };
        const at = now();
        pending ??= { peer, code: randomBytes(6).toString('hex'), at, until: at + 2 * minute };
        return { state: 'pending', readOnly, code: pending.code, until: pending.until };
      }
      return desktopToolExecute(peer, body, deadline, ownsLock);
    }
    if (body.op === 'connect') {
      if (grant?.peer === peer) return list(0);
      const at = now();
      if (pending && pending.peer !== peer) return { state: 'busy' };
      pending ??= { peer, code: randomBytes(6).toString('hex'), at, until: at + 2 * minute };
      return { state: 'pending', readOnly, code: pending.code, until: pending.until };
    }
    if (body.op === 'disconnect') {
      if (grant?.peer === peer) grant = null;
      if (pending?.peer === peer) pending = null;
      return { state: 'closed' };
    }
    if (['list', 'activity', 'today', 'locate'].includes(body.op) && pending?.peer === peer) {
      return { state: 'pending', readOnly, code: pending.code, until: pending.until };
    }
    if (!grant || grant.peer !== peer) return denied;
    if (body.op === 'tomorrow') return tomorrowView(deadline, ownsLock);
    if (body.op === 'slots') return slotView(body, deadline, ownsLock);
    if (body.op === 'approvals') return approvalView(deadline, ownsLock);
    if (body.op === 'list') return list(body.page);
    if (body.op === 'locate') {
      // Resolve the page and its contents from the same owner-scoped snapshot.
      const rows = ownerRows();
      const index = rows.findIndex(task => task.id === body.id);
      return index < 0 ? list(0, 'missing', rows) : list(Math.floor(index / pageSize), undefined, rows);
    }
    if (body.op === 'activity') return activity();
    if (body.op === 'today') {
      const today = todayPlan({ tasks: tasks.list().filter(mine), now: now(), formatTime });
      const subscription = todayDigest();
      const entry = grant;
      const live = () => entry === grant && entry.peer === peer && !readOnly && canUseTasks &&
        owner() === account && allowed() === true && now() >= entry.at && now() < entry.until &&
        now() < deadline && ownsLock() === true;
      let notificationPolicy;
      if (!readOnly && notificationSource) {
        if (!live()) return denied;
        const policy = readNotifications(notificationSource, now());
        if (!live()) return denied;
        const current = now();
        if (policy && policy.at <= current && current < policy.until) notificationPolicy = policy;
      }
      return { state: 'ready', until: entry.until, readOnly, today, ...(subscription ? { todayDigest: subscription } : {}),
        ...(notificationPolicy ? { notificationPolicy } : {}) };
    }
    if (body.op === 'export') return exportPage(body);
    if (readOnly) return denied;
    return changeTask(body, nonce, deadline, ownsLock);
  }

  function changeTask(body, nonce, deadline, ownsLock) {
    const access = grant, principal = account, session = target();
    const live = () => allowed() === true && owner() === principal && target() === session &&
      !readOnly && grant === access && now() >= access.at && now() < access.until && now() < deadline && ownsLock() === true;
    const apply = () => {
      // BEGIN IMMEDIATE may have waited behind a QQ edit or revocation.
      if (!live()) return denied;
      const { id, op, page } = body;
      const shown = access.previews.get(body.revision);
      const fresh = () => shown && now() >= shown.at && now() < shown.until;
      const task = tasks.get(id);
      const owned = mine(task);
      if (!live()) return denied;
      if (!owned) return list(page, 'changed');
      const current = view(task);
      if (!fresh() || shown.id !== id || shown.fingerprint !== current.revision ||
          !current.actions.includes(op)) return list(page, 'changed');
      const options = { actor: 'workspace_owner' };
      if (body.time) {
        if (isDigest(task)) return list(page, 'changed');
        const due = parseTime(body.time, now());
        if (!Number.isSafeInteger(due) || due <= now() || formatTime(due) !== body.time) return list(page, 'time');
        if (task.watch && due >= task.expires_at) return list(page, 'time');
        options.next_check_at = due;
      }
      if (op === 'resume' && !task.watch && !isDigest(task) && !options.next_check_at && !current.resumeAt) return list(page, 'time');
      if (op === 'complete') options.evidence = {
        source: 'user_confirmation', confirmed_by: account, message_id: 'workspace:' + nonce,
      };
      if (!live() || !fresh()) return denied;
      const result = tasks[op](id, options);
      if (!live() || !fresh()) throw accessLost;
      if (!result.ok) return list(page, 'changed');
      const saved = tasks.get(id);
      if (!mine(saved) || digest(saved) !== digest(result.commitment)) throw new Error('task update not durable');
      discardPreviews(access, id);
      invalidate();
      const response = list(page, 'saved');
      if (!live() || !fresh()) throw accessLost;
      return response;
    };
    try {
      return db.transaction(() => runCommand(apply));
    } catch (error) {
      if (error !== accessLost) throw error;
      if (grant === access) grant = null;
      return denied;
    }
  }

  // The mail workspace owns its own per-page grant. Keep only the latest
  // authorized header summary in memory so the desktop tool bus cannot bypass it.
  function mailboxDispatch(peer, body, deadline, ownsLock) {
    if (!(canUseTasks && !readOnly)) return denied;
    const reply = mailbox.execute(peer, body, deadline, ownsLock);
    const at = now();
    if (reply && reply.state === 'ready' && reply.mail && reply.mail.status === 'headers' &&
        Number.isSafeInteger(reply.until) && reply.until > at) {
      mailHeadersView = { until: reply.until, alias: reply.mail.alias, more: reply.mail.more === true,
        items: reply.mail.items.slice(0, 5).map(({ subject, at: received, from, replyTo }) => ({
          subject: toolLine(subject, 80) || '（无主题）', time: toolTime(received, formatTime),
          sender: maskMail(from), replyDiffers: !!(replyTo && from && replyTo !== from) })) };
    } else if (body.op === 'mailClose' || reply?.state === 'closed' || reply?.state === 'denied') {
      mailHeadersView = null;
    }
    return reply;
  }

  function desktopToolRequire() {
    const access = grant, principal = account, session = target();
    return {
      access, principal, session,
      live: () => !readOnly && canUseTasks && allowed() === true && owner() === principal && target() === session &&
        access != null && grant === access && now() >= access.at && now() < access.until,
    };
  }

  function desktopToolExecute(peer, body, deadline, ownsLock) {
    try {
      const context = desktopToolRequire();
      const live = () => context.live() && now() < deadline && ownsLock() === true;
      if (!live() || !validDesktopToolBody(body)) return denied;
      const reply = value => {
        if (!live()) return denied;
        return { state: 'ready', until: context.access.until, tool: body.tool, result: value };
      };
      if (body.op === 'desktopToolQuery') {
        const result = desktopToolPreview(body, live);
        return result && typeof result.then === 'function' ? result.then(reply, () => denied) : reply(result);
      }
      const id = body.proposal, at = now();
      if (appliedDesktopProposals.has(id)) return reply(toolDegrade('duplicate', '这份提案已经处理过，没有重复执行。'));
      // Consume before the first write. A lost reply must never reapply it.
      appliedDesktopProposals.set(id, at + 15 * minute);
      const result = desktopToolApply(body, live, context.principal, context.session);
      return result && typeof result.then === 'function' ? result.then(reply, () => denied) : reply(result);
    } catch { return denied; }
  }

  function desktopToolFields(body, wrapper) {
    const fields = {};
    for (const key of Object.keys(body)) if (!wrapper.includes(key)) fields[key] = body[key];
    return fields;
  }

  function desktopCalendarTimes(fields, at) {
    if (fields.action === 'cancel') return { ok: true, startAt: null, endAt: null };
    const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d\d:\d\d$/.test(value);
    if (!valid(fields.start) || !valid(fields.end)) {
      return toolDegrade('invalid-input', '日历起止时间必须使用本机时间 YYYY-MM-DD HH:mm。');
    }
    const startAt = typeof parseTime === 'function' ? parseTime(fields.start, at) : null;
    const endAt = typeof parseTime === 'function' ? parseTime(fields.end, at) : null;
    if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) ||
        (typeof formatTime === 'function' && (formatTime(startAt) !== fields.start || formatTime(endAt) !== fields.end))) {
      return toolDegrade('invalid-time', '日历时间无效，请重新核对本机时间。');
    }
    if (startAt <= at || endAt <= startAt || endAt - startAt > calendarToolLimitMs) {
      return toolDegrade('invalid-time', '日历时间必须晚于现在，单场时长不能超过 24 小时。');
    }
    return { ok: true, startAt, endAt };
  }

  function desktopBusyIntervals() {
    try {
      const snapshot = typeof calendar === 'function' ? calendar() : null;
      if (!Array.isArray(snapshot?.intervals)) return [];
      return snapshot.intervals
        .filter(row => Number.isSafeInteger(row?.start) && Number.isSafeInteger(row?.end) &&
          row.end > row.start && row.start > 0 && row.end <= 253402300799999)
        .slice(0, 200).map(row => ({ start: row.start, end: row.end }));
    } catch { return []; }
  }

  function desktopCalendarAction(fields) {
    const action = { action: fields.action };
    if (fields.uid) action.uid = fields.uid;
    if (fields.title) action.title = fields.title;
    if (fields.action !== 'cancel') {
      action.start = fields.start;
      action.end = fields.end;
    }
    if (fields.note) action.note = fields.note;
    return action;
  }

  function desktopCalendarDetail(fields, startAt, endAt, conflicts) {
    const range = Number.isSafeInteger(startAt) && Number.isSafeInteger(endAt)
      ? ' · ' + toolTime(startAt, formatTime) + ' → ' + toolTime(endAt, formatTime) : '';
    const subject = toolLine(fields.title || fields.uid, 60);
    let detail = calendarToolTitle(fields.action) + '：' + subject + range + '（本机时间）';
    if (fields.action !== 'cancel') detail += conflicts?.length ? '；与 ' + conflicts.length + ' 段现有日程冲突' : '；暂未发现忙段冲突';
    return toolLine(detail, 240);
  }

  async function applyCalendarDesktop(fields, proposal, live) {
    const at = now();
    const times = desktopCalendarTimes(fields, at);
    if (!times.ok) return times;
    if (!live()) return toolDegrade('access-lost', '桌面授权已失效，未写入外部日历。');
    const service = ensureCalendarService();
    if (!service || typeof service.applyCalendarWrite !== 'function') return toolDegrade('calendar-unconfigured', '目标日历尚未配置，未写入外部日历。');
    const input = { action: fields.action, dedupeKey: 'desktop-cal-' + proposal };
    if (Number.isSafeInteger(times.startAt)) input.startAt = times.startAt;
    if (Number.isSafeInteger(times.endAt)) input.endAt = times.endAt;
    if (fields.title) input.title = fields.title;
    if (fields.uid) input.uid = fields.uid;
    if (fields.note) input.note = fields.note;
    let result;
    try { result = await service.applyCalendarWrite(input); } catch { result = { ok: false, uncertain: true, code: 'calendar-write-failed' }; }
    if (result?.uncertain === true || result?.code === 'calendar-write-uncertain' || result?.code === 'calendar-uncertain-locked') {
      return toolDegrade('calendar-uncertain-locked', '外部日历请求状态未知，已锁定防重发；请先在日历页面核对，不能自动重试。');
    }
    if (!live()) return toolDegrade('access-lost', '桌面授权已失效，请刷新后核对日历；本次未自动重试。');
    if (result?.ok === true && ['applied', 'cancelled'].includes(result.state)) {
      const subject = toolLine(fields.title || fields.uid || result.uid, 60);
      return { ok: true, detail: toolLine((result.state === 'cancelled' ? '已回读确认取消：' : '已回读确认写入：') + subject, 200) };
    }
    return desktopToolFailure(result, '未能完成日历操作，请先到日历页面核对，避免重复提交。');
  }

  async function applyMailDesktop(fields, proposal, live) {
    const service = ensureMailService();
    if (!service || typeof service.sendApprovedMail !== 'function') return toolDegrade('mail-transport-unconfigured', '邮件发送 transport 尚未配置，未发送。');
    if (!live()) return toolDegrade('access-lost', '桌面授权已失效，未发送邮件。');
    const draft = { to: fields.to, subject: fields.subject, text: fields.text, dedupeKey: 'desktop-mail-' + proposal };
    let preview;
    try { preview = service.previewMailDraft(draft); } catch { preview = { ok: false, code: 'mail-draft-invalid' }; }
    if (preview?.ok !== true || !/^[a-f0-9]{64}$/.test(preview.preview?.revision ?? '')) {
      return desktopToolFailure(preview, '邮件草稿未通过白名单或内容校验，未发送。');
    }
    let result;
    try { result = await service.sendApprovedMail({ draft, expectedRevision: preview.preview.revision }); } catch {
      result = { ok: false, uncertain: true, code: 'mail-send-uncertain' };
    }
    if (result?.uncertain === true || result?.code === 'mail-send-uncertain' || result?.code === 'mail-send-uncertain-locked') {
      return toolDegrade('mail-send-uncertain-locked', '邮件投递状态未知，已锁定防重发；请先核对邮箱发件记录，不能自动重试。');
    }
    if (!live()) return toolDegrade('access-lost', '桌面授权已失效，请刷新后核对邮件；本次未自动重试。');
    if (result?.ok === true && result.state === 'sent') {
      const id = toolLine(result.messageId || '', 60);
      return { ok: true, detail: toolLine('已确认发送：' + preview.preview.subject + (id ? '（' + id + '）' : ''), 200) };
    }
    return desktopToolFailure(result, '邮件未能发送，请先核对收件白名单和邮箱状态。');
  }

  function desktopToolPreview(body, live) {
    const tool = body.tool;
    const fields = desktopToolFields(body, ['op', 'tool']);
    const at = now(), principal = account, session = target();
    try {
      if (tool === 'query_agenda') {
        const snapshot = typeof calendar === 'function' ? calendar() : null;
        if (!snapshot) return toolDegrade('calendar-unavailable', '日程暂不可用：尚未配置或启用日历。');
        const agenda = dayAgenda({ calendar: snapshot, tasks: tasks.list().filter(mine),
          day: fields.day === 'today' ? '今天' : '明天', now: at });
        const timeline = agenda?.cards?.[0]?.timeline;
        if (!timeline) return toolDegrade('agenda-unavailable', '暂时无法核对日程，请稍后再试。');
        const busy = [], reminders = [];
        for (const row of timeline.rows) {
          if (row.type === 'busy') busy.push({ start: row.start, end: row.end });
          else if (row.type === 'reminder') reminders.push({ start: row.start, conflict: row.conflict === true });
        }
        return { ok: true, day: fields.day, date: timeline.date, partial: timeline.partial === true,
          busy, reminders, gaps: timeline.gaps.map(({ start, end }) => ({ start, end })),
          summary: toolLine(agenda.cards[0].detail, 240) };
      }
      if (tool === 'query_commitments') {
        const rows = tasks.list().filter(mine);
        const own = rows.filter(task => /^c_[a-f0-9]{16}$/.test(String(task.id)));
        const allActive = own.filter(task => !closed.includes(task.status))
          .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0) || String(a.id).localeCompare(String(b.id)));
        const activeRows = allActive.slice(0, 8).map(task => ({
          id: task.id, title: toolLine(task.goal, 80), status: task.status,
          statusText: commitmentStatusText[task.status] || '待核对',
          next: Number.isSafeInteger(task.next_check_at) ? toolTime(task.next_check_at, formatTime) : '' }));
        const allPending = [];
        try {
          for (const row of approvalSource?.approvals?.pending?.(principal, session) ?? []) {
            const plan = row?.body?.plan;
            if (!plan || !Number.isSafeInteger(plan.first)) continue;
            const expires = Math.min(Number.isSafeInteger(row.expiresAt) ? row.expiresAt : plan.first, plan.first);
            allPending.push({ kind: plan.kind === WATCH_KIND ? 'watch' : toolLine(plan.kind || 'daily', 16),
              title: toolLine(plan.goal, 80), first: toolTime(plan.first, formatTime),
              expires: toolTime(expires, formatTime) });
          }
        } catch { /* Pending approvals are optional; active rows still work. */ }
        return { ok: true, active: activeRows, pending: allPending.slice(0, 8),
          counts: { active: allActive.length, pending: allPending.length }, note: '按本机时间核对。' };
      }
      if (tool === 'search_memory') {
        const vault = memoryVault();
        if (!vault) return toolDegrade('memory-unconfigured', '私人记忆尚未配置，暂时无法检索。');
        const query = fields.query.normalize('NFKC').toLowerCase();
        let found = [];
        let started = false;
        const check = () => {
          const current = now();
          if (!live() || (started && current < at) || current < at) throw new Error('lost');
          started = true;
          return current;
        };
        vault.access({ marker: vault.marker(), account: principal, session }, false, check, ({ items }) => {
          found = items.filter(item => item.sensitivity === 'private' &&
            String(item.text).normalize('NFKC').toLowerCase().includes(query))
            .sort((a, b) => b.updatedAt - a.updatedAt || String(a.id).localeCompare(String(b.id))).slice(0, 5)
            .map(item => ({ id: item.id, kind: item.kind, text: toolLine(item.text, 160),
              updatedAt: toolTime(item.updatedAt, formatTime) }));
          return { ok: true };
        });
        return { ok: true, query: toolLine(fields.query, 60), count: found.length, items: found };
      }
      if (tool === 'search_papers') {
        const query = (fields.query || '').normalize('NFKC').toLowerCase();
        const all = savedPapers(db, principal).map(({ row }) => ({
          id: row.id, title: toolLine(row.title, 108), link: row.link, savedAt: toolTime(row.at, formatTime) }))
          .filter(item => !query || item.title.toLowerCase().includes(query) ||
            item.link.toLowerCase().includes(query) || item.id.toLowerCase().includes(query));
        return { ok: true, query: toolLine(fields.query, 80), total: all.length, items: all.slice(0, 5) };
      }
      if (tool === 'list_mail_headers') {
        if (!mailHeadersView || mailHeadersView.until <= at)
          return toolDegrade('mail-not-authorized', '邮件授权未开启或已过期：请先在邮件中心完成授权并查看未读邮件头。');
        return { ok: true, alias: mailHeadersView.alias, more: mailHeadersView.more,
          headers: mailHeadersView.items.map(item => ({ ...item })), note: '仅未读邮件头摘要，不读取正文，也不能发信。' };
      }
      if (tool === 'search_pkm') {
        const service = ensurePkmService();
        let result;
        try { result = service?.search?.({ query: fields.query, limit: 5 }); } catch { result = { ok: false, code: 'pkm-search-failed' }; }
        if (result?.ok !== true) {
          const fallback = result?.code === 'pkm-disabled' ? '受控知识库默认关闭，未扫描任何目录。'
            : result?.code === 'pkm-unconfigured' ? '尚未登记可检索的知识库目录，未扫描任何目录。'
            : result?.code === 'pkm-index-not-ready' ? '知识库索引尚未建立，请先由主人配置目录后同步。'
            : '受控知识库暂时不可用，未返回结果。';
          return toolDegrade(result?.code || 'pkm-unavailable', fallback);
        }
        const items = (Array.isArray(result.items) ? result.items : []).map(item => {
          const relPath = safeDesktopPath(item?.relPath);
          if (!relPath) return null;
          return {
            id: toolLine(item.id, 32), rootId: toolLine(item.rootId, 32), label: toolLine(item.label, 60),
            relPath, heading: toolLine(item.heading, 100), snippet: toolLine(item.snippet, 180),
            updatedAt: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : 0,
          };
        }).filter(Boolean).slice(0, 5);
        return { ok: true, query: toolLine(fields.query, 80), count: items.length, items };
      }
      if (tool === 'propose_calendar_event') {
        const times = desktopCalendarTimes(fields, at);
        if (!times.ok) return times;
        const service = ensureCalendarService();
        const busy = desktopBusyIntervals();
        const preview = service?.previewCalendarWrite?.({
          action: fields.action, startAt: times.startAt, endAt: times.endAt,
          title: fields.title || '', uid: fields.uid, note: fields.note || '',
          dedupeKey: 'desktop-preview-' + digest(['calendar', fields]).slice(0, 32),
        }, busy);
        if (preview?.ok !== true) return desktopToolFailure(preview, '目标日历尚未配置或未通过安全校验，未写入外部日历。');
        return { ok: true, kind: 'calendar', title: calendarToolTitle(fields.action),
          detail: desktopCalendarDetail(fields, times.startAt, times.endAt, preview.conflicts),
          action: desktopCalendarAction(fields) };
      }
      if (tool === 'propose_mail_draft') {
        const service = ensureMailService();
        const preview = service?.previewMailDraft?.({
          to: fields.to, subject: fields.subject, text: fields.text,
          dedupeKey: 'desktop-preview-' + digest(['mail', fields]).slice(0, 32),
        });
        if (preview?.ok !== true || !Array.isArray(preview.preview?.to) || !preview.preview.to.length) {
          const mapped = desktopToolFailure(preview, '邮件发送尚未开启、白名单未配置或收件人不在允许范围。');
          if (preview?.code === 'mail-recipient-blocked' && Array.isArray(preview.blocked)) {
            return { ...mapped, blocked: preview.blocked.map(value => toolLine(value, 160)).filter(Boolean) };
          }
          return mapped;
        }
        return { ok: true, kind: 'mail', title: '发送待确认邮件',
          detail: toolLine('收件 ' + maskMail(preview.preview.to[0]) + ' · 主题 ' + preview.preview.subject +
            ' · 正文 ' + preview.preview.charCount + ' 字', 240),
          action: { to: preview.preview.to[0], subject: preview.preview.subject, text: fields.text } };
      }
      if (tool === 'propose_commitment') {
        if (fields.action === 'create') {
          const due = typeof parseTime === 'function' ? parseTime(fields.when, at) : null;
          if (!Number.isSafeInteger(due) || due <= at || due > at + 366 * 86400000)
            return toolDegrade('invalid-time', '时间无效或已经过去，请给出未来的本机时间，例如“明天 10:00”。');
          const goal = toolLine(fields.goal, 100);
          if (!goal) return toolDegrade('invalid-input', '委托内容为空或包含不可用字符。');
          return { ok: true, kind: 'commitment', title: '新建委托',
            detail: '「' + goal + '」· ' + toolTime(due, formatTime) + '（本机时间）',
            action: { action: 'create', goal, when: fields.when } };
        }
        const task = tasks.get(fields.id);
        if (!mine(task)) return toolDegrade('not-found', '未找到属于你的这条委托。');
        const goal = toolLine(task.goal, 60);
        if (fields.action === 'reschedule') {
          if (closed.includes(task.status)) return toolDegrade('closed', '这条委托已结束，不能再改期。');
          const due = typeof parseTime === 'function' ? parseTime(fields.when, at) : null;
          if (!Number.isSafeInteger(due) || due <= at || due > at + 366 * 86400000)
            return toolDegrade('invalid-time', '新时间无效或已经过去，请给出未来的本机时间。');
          return { ok: true, kind: 'commitment', title: '改期委托',
            detail: '「' + goal + '」→ ' + toolTime(due, formatTime) + '（本机时间）',
            action: { action: 'reschedule', id: fields.id, when: fields.when } };
        }
        if (fields.action === 'pause') {
          if (task.status === 'paused') return { ok: true, kind: 'commitment', title: '暂停委托',
            detail: '「' + goal + '」已经处于暂停状态。', action: { action: 'pause', id: fields.id } };
          if (!['active', 'waiting_external'].includes(task.status))
            return toolDegrade('cannot-change', '这条委托当前不能暂停。');
          return { ok: true, kind: 'commitment', title: '暂停委托', detail: '「' + goal + '」暂停后不再提醒。',
            action: { action: 'pause', id: fields.id } };
        }
        if (fields.action === 'complete') {
          if (task.status === 'done') return { ok: true, kind: 'commitment', title: '完成委托',
            detail: '「' + goal + '」已经标记为完成。', action: { action: 'complete', id: fields.id } };
          if (closed.includes(task.status)) return toolDegrade('closed', '这条委托已结束。');
          return { ok: true, kind: 'commitment', title: '完成委托',
            detail: '「' + goal + '」标记为已完成，不再提醒。', action: { action: 'complete', id: fields.id } };
        }
        return toolDegrade('invalid-input', '不支持的委托操作。');
      }
      if (tool === 'propose_memory_save') {
        if (!memoryOptions?.keyFile) return toolDegrade('memory-unconfigured', '私人记忆尚未配置，未生成保存提案。');
        if (!validMemoryChoice(fields.kind, fields.days, fields.sensitivity) || !validMemoryText(fields.text, 240))
          return toolDegrade('invalid-input', '这条记忆不符合保存规则（可能含敏感指令、凭据或超长内容）。');
        return { ok: true, kind: 'memory', title: '记下私人记忆',
          detail: '[' + (memoryKindText[fields.kind] || '记录') + ' · ' +
            (fields.sensitivity === 'private' ? '私人' : '受限') + ' · 保留 ' + fields.days + ' 天] ' +
            toolLine(fields.text, 80),
          action: { text: fields.text, kind: fields.kind, days: fields.days, sensitivity: fields.sensitivity } };
      }
      if (tool === 'propose_reading_save') {
        const target = bookmarkTarget(fields.url);
        if (!target) return toolDegrade('invalid-input', '只支持 GitHub 仓库主页或 arXiv 摘要页链接。');
        const entry = readingEntry(target);
        let exists = false;
        try { exists = !!db.get('SELECT 1 AS found FROM meta WHERE key=?', readingPrefix(principal) + entry.id); }
        catch { /* Preview still works if the lookup fails; apply rechecks. */ }
        return { ok: true, kind: 'reading', title: '加入阅读清单',
          detail: entry.title + (exists ? '（已在清单中，不会重复添加）' : ''),
          action: { url: fields.url } };
      }
      return toolDegrade('invalid-input', '不支持的桌面工具。');
    } catch { return toolDegrade('unavailable', '暂时无法完成查询，请稍后再试。'); }
  }

  function desktopToolApply(body, live, principal, session) {
    const tool = body.tool;
    const fields = desktopToolFields(body, ['op', 'proposal', 'tool']);
    try {
      if (tool === 'propose_calendar_event') return applyCalendarDesktop(fields, body.proposal, live);
      if (tool === 'propose_mail_draft') return applyMailDesktop(fields, body.proposal, live);
      if (tool === 'propose_commitment') return applyCommitment(fields, body.proposal, live, principal, session);
      if (tool === 'propose_memory_save') return applyMemorySave(fields, live, principal, session);
      if (tool === 'propose_reading_save') return applyReadingSave(fields, live, principal);
      return toolDegrade('invalid-input', '不支持的桌面工具。');
    } catch { return toolDegrade('failed', '未能完成操作，请先到对应页面核对，避免重复提交。'); }
  }

  function applyCommitment(fields, proposal, live, principal, session) {
    const at = now();
    const write = fn => typeof db?.transaction === 'function'
      ? db.transaction(() => (typeof runCommand === 'function' ? runCommand(fn) : fn()))
      : (typeof runCommand === 'function' ? runCommand(fn) : fn());
    const result = write(() => {
      if (!live() || now() < at) throw new Error('lost');
      if (fields.action === 'create') {
        const due = typeof parseTime === 'function' ? parseTime(fields.when, at) : null;
        if (!Number.isSafeInteger(due) || due <= at || due > at + 366 * 86400000)
          return { ok: false, code: 'invalid-time', message: '时间无效或已经过去，未创建委托。' };
        const goal = toolLine(fields.goal, 100);
        if (!goal) return { ok: false, code: 'invalid-input', message: '委托内容无效，未创建委托。' };
        const created = tasks.create({
          owner: principal, target_session: session, goal, next_check_at: due,
          source_event_id: 'desktop-tool:' + proposal,
          authorization: { explicit: true, granted_by: 'user', source: 'workspace_dialog_confirmed', scope: 'this_item' },
        });
        if (!created.created) {
          if (created.reason === 'duplicate' && created.commitment)
            return { ok: true, detail: '已有相同时间和内容的委托，没有重复创建。' };
          return { ok: false, code: 'rejected', message: '未能创建委托：时间或内容无效，请重新发起。' };
        }
        const saved = tasks.get(created.commitment.id);
        if (!mine(saved) || saved.status !== 'active' || saved.goal !== goal || !Number.isSafeInteger(saved.next_check_at))
          throw new Error('verify');
        return { ok: true, detail: '已创建委托「' + goal + '」，计划 ' +
          toolTime(saved.next_check_at, formatTime) + ' 提醒。' };
      }
      const task = tasks.get(fields.id);
      if (!mine(task)) return { ok: false, code: 'missing', message: '未找到可修改的委托，请刷新任务列表。' };
      if (closed.includes(task.status)) return { ok: false, code: 'closed', message: '这条委托已结束，不能再修改。' };
      const goal = toolLine(task.goal, 60);
      if (fields.action === 'reschedule') {
        const due = typeof parseTime === 'function' ? parseTime(fields.when, at) : null;
        if (!Number.isSafeInteger(due) || due <= at || due > at + 366 * 86400000)
          return { ok: false, code: 'invalid-time', message: '新时间无效或已经过去，未改期。' };
        const changed = tasks.reschedule(fields.id, { next_check_at: due, actor: 'user' });
        if (!changed.ok) return { ok: false, code: 'rejected',
          message: '未能改期：' + (commitmentReasonText[changed.reason] || '当前状态无法改期。') };
        const saved = tasks.get(fields.id);
        if (!mine(saved) || saved.schedule_version !== task.schedule_version + 1 ||
            !Number.isSafeInteger(saved.next_check_at)) throw new Error('verify');
        return { ok: true, detail: '已改期「' + goal + '」到 ' + toolTime(saved.next_check_at, formatTime) + '。' };
      }
      if (fields.action === 'pause') {
        const changed = tasks.pause(fields.id, { actor: 'user' });
        if (!changed.ok) return { ok: false, code: 'rejected', message: '这一条委托当前不能暂停。' };
        const saved = tasks.get(fields.id);
        if (!mine(saved) || saved.status !== 'paused') throw new Error('verify');
        return { ok: true, detail: '已暂停委托「' + goal + '」。' };
      }
      if (fields.action === 'complete') {
        const done = tasks.complete(fields.id, { actor: 'user',
          evidence: { source: 'user_confirmation', confirmed_by: principal, message_id: 'desktop-tool:' + proposal } });
        if (!done.ok) return { ok: false, code: 'rejected', message: '这一条委托当前不能标记完成。' };
        const saved = tasks.get(fields.id);
        if (!mine(saved) || saved.status !== 'done') throw new Error('verify');
        return { ok: true, detail: '已完成委托「' + goal + '」。' };
      }
      return { ok: false, code: 'invalid-input', message: '不支持的委托操作。' };
    });
    try { if (typeof invalidate === 'function') invalidate(); } catch { /* list refresh is best-effort */ }
    return result;
  }

  function applyMemorySave(fields, live, principal, session) {
    const vault = memoryVault();
    if (!vault) return toolDegrade('memory-unconfigured', '私人记忆尚未配置，未保存。');
    if (!validMemoryChoice(fields.kind, fields.days, fields.sensitivity) || !validMemoryText(fields.text, 240))
      return toolDegrade('invalid-input', '这条记忆不符合保存规则，未保存。');
    const at = now();
    let outcome = 'unavailable', savedId = '', previous = at;
    const check = () => {
      const current = now();
      if (!live() || current < at || current < previous) throw new Error('lost');
      previous = current;
      return current;
    };
    const result = vault.access({ marker: vault.marker(), account: principal, session }, true, check, ({ items, at: current }) => {
      if (items.length >= 8) { outcome = 'full'; return { ok: false }; }
      const item = { id: randomBytes(16).toString('hex'), kind: fields.kind, sensitivity: fields.sensitivity,
        text: fields.text, createdAt: current, updatedAt: current, expiresAt: current + fields.days * 86400000 };
      savedId = item.id;
      outcome = 'saved';
      return { outcome, replace: [item, ...items] };
    });
    if (outcome === 'full') return toolDegrade('full', '私人记忆已满（最多 8 条），请先在记忆管理页删除不再需要的条目。');
    if (outcome !== 'saved' || !result.items.some(item => item.id === savedId && item.text === fields.text))
      return toolDegrade('failed', '未能核实保存结果，请先在记忆管理页核对，避免重复保存。');
    return { ok: true, detail: '已记下私人记忆（保留 ' + fields.days + ' 天）。' };
  }

  function applyReadingSave(fields, live, principal) {
    const target = bookmarkTarget(fields.url);
    if (!target) return toolDegrade('invalid-input', '只支持 GitHub 仓库主页或 arXiv 摘要页链接。');
    const entry = readingEntry(target);
    const key = readingPrefix(principal) + entry.id;
    const at = now();
    const existing = db.get('SELECT 1 AS found FROM meta WHERE key=?', key);
    if (existing) return { ok: true, detail: '这篇内容已经在阅读清单中，没有重复添加。' };
    const page = readingPage(db, principal, 0);
    if (page.total >= 100) return toolDegrade('full', '阅读清单已达 100 条，请先移除不再需要的条目。');
    if (!live() || now() < at) throw new Error('lost');
    const row = { ...entry, at, generation: randomBytes(16).toString('hex') };
    const inserted = db.run('INSERT INTO meta(key,value) VALUES(?,?)', key, JSON.stringify(row));
    if (inserted?.changes !== 1) throw new Error('insert');
    const check = readingPage(db, principal, 0, entry.id);
    if (!check.found || !check.rows.some(item => item.id === entry.id && item.link === entry.link)) throw new Error('verify');
    return { ok: true, detail: '已加入阅读清单：' + toolLine(entry.title, 80) + '。' };
  }

  let liveInference;
  function endInference(failed = false, mayWrite = true) {
    const entry = liveInference;
    if (!entry) return;
    liveInference = null;
    if (failed) entry.permit.invalidate();
    if (mayWrite && entry.at != null) {
      // Do not touch a successor's file, even when our reply arrives late.
      try { replaceInference(entry, {}); } catch { /* The sealed proof also expires on its own. */ }
    }
  }
  function publishInference(entry, time) {
    if (entry.bridge !== identity || !entry.permit.current() || liveInference !== entry ||
        time >= entry.until || (entry.at != null && (time < entry.at || time - entry.at >= inferenceLifetime))) throw accessLost;
    const packet = entry.bridge.seal(entry.peer, { nonce: entry.nonce, turn: entry.turn, until: entry.until, at: time });
    replaceInference(entry, packet);
    entry.at = time;
  }
  function beginInference(dir, ownsLock, peer, nonce, inference) {
    const permit = dialog.inferencePermit(peer, inference);
    if (!permit || liveInference) throw accessLost;
    const { turn, until } = inference;
    const entry = liveInference = { dir, ownsLock, peer, nonce, turn, until, permit, bridge: identity };
    entry.stat = fs.lstatSync(dir);
    entry.previous = readInference(entry);
    if (entry.previous !== null) {
      const saved = JSON.parse(entry.previous);
      // An unclean exit can leave the previous bridge's sealed envelope.
      if (entry.previous !== '{}' && !(saved && Object.keys(saved).sort().join(',') === 'from,packet' &&
          isPublicKey(saved.from) && typeof saved.packet === 'string' && /^[\w-]{40,}$/.test(saved.packet))) throw accessLost;
    }
    publishInference(entry, now());
  }
  function refreshInference(dir, ownsLock) {
    const entry = liveInference;
    if (!entry) return;
    let held = false;
    try {
      held = entry.dir === dir && ownsLock() === true;
      const at = now();
      if (!held || at < entry.at || at - entry.at >= inferenceLifetime) throw accessLost;
      if (at - entry.at < 2000 && at < entry.until) return;
      update();
      if (entry === liveInference) publishInference(entry, at);
    } catch { endInference(true, held); }
  }
  function poll(dir, ownsLock) {
    refreshInference(dir, ownsLock);
    // The normal supervisor heartbeat must continue even on malformed IPC.
    let issuing = false;
    try {
      const file = path.join(dir, requestFile);
      if (!fs.existsSync(file) || !ownsLock() || !fs.lstatSync(dir).isDirectory()) return;
      const raw = smallFile(dir, requestFile, 4096);
      if (!ownsLock()) return;
      fs.unlinkSync(file);
      if (!update()) return;
      const envelope = JSON.parse(raw);
      const { at, nonce, body } = identity.open(envelope);
      const time = now();
      if (!Number.isSafeInteger(at) || at > time || time - at >= maxAge ||
          !/^[0-9a-f]{32}$/.test(nonce) || !validRequest(body, true) || !ownsLock()) return;
      for (const [id, until] of consumed) if (time >= until) consumed.delete(id);
      if (consumed.has(nonce)) return;
      consumed.set(nonce, at + maxAge);
      let reply = execute(envelope.from, body, nonce, at + maxAge, ownsLock);
      const finish = value => {
        let finalReply = value;
        if (finalReply?.inference) {
          issuing = true;
          try { beginInference(dir, ownsLock, envelope.from, nonce, finalReply.inference); }
          catch { endInference(true); finalReply = denied; issuing = false; }
        }
        const packet = identity.seal(envelope.from, { nonce, at: now(), reply: finalReply });
        atomicWriteJson(path.join(dir, answerFile), packet, {
          beforeReplace() { if (!ownsLock()) throw new Error('lost supervisor lock'); },
        });
      };
      if (reply && typeof reply.then === 'function') {
        return reply.then(finish, () => finish(denied)).catch(() => {
          if (issuing) endInference(true);
        });
      }
      finish(reply);
    } catch {
      if (issuing) endInference(true);
      // The UI expires its view and requires a fresh read. Never replay a write.
    }
  }

  // 断开所有页面授权。页面默认免授权连接，重新打开会直接连上。
  function resetAccess() {
    apps?.reset();
    reading.reset();
    dialog.reset();
    preferences.reset();
    quiet.reset();
    quota.reset();
    pause.reset();
    companion.reset();
    memory.reset();
    mailbox.reset();
    proposal.reset();
    track.reset();
    pending = grant = null;
    consumed.clear();
    appliedDesktopProposals.clear();
    mailHeadersView = null;
    closeOwnedPersonalServices();
  }

  return {
    poll, publicKey: update, consent, taskObserveOwner, active: id => !!update() && !!grant && grant.id === id,
    resetAccess,
    get appAccess() { return canUseApps; },
    get taskAccess() { return canUseTasks; },
    get historyAccess() { return readOnly; },
    mailConsent(text, reference, messageId) { update(); return mailbox.consent(text, reference, messageId); },
    mailActive: id => !!update() && canUseTasks && !readOnly && mailbox.active(id),
    mailObserveOwner: mailbox.observeOwner,
    preferenceConsent(input, stamp) { update(); return preferences.consent(input, stamp); },
    preferenceActive: id => !!update() && canUseTasks && !readOnly && preferences.active(id),
    preferenceObserveOwner: preferences.observeOwner,
    quietConsent(input, stamp) { update(); return quiet.consent(input, stamp); },
    quietActive: id => !!update() && canUseTasks && !readOnly && quiet.active(id),
    quietObserveOwner: quiet.observeOwner,
    quotaConsent(input, stamp) { update(); return quota.consent(input, stamp); },
    quotaActive: id => !!update() && canUseTasks && !readOnly && quota.active(id),
    quotaObserveOwner: quota.observeOwner,
    pauseConsent(input, stamp) { update(); return pause.consent(input, stamp); },
    pauseActive: id => !!update() && canUseTasks && !readOnly && pause.active(id),
    pauseObserveOwner: pause.observeOwner,
    companionConsent(input, stamp) { update(); return companion.consent(input, stamp); },
    companionActive: id => !!update() && canUseTasks && !readOnly && companion.active(id),
    companionObserveOwner: companion.observeOwner,
    memoryConsent(input, stamp) { update(); return memory.consent(input, stamp); },
    memoryActive: (id, collect) => !!update() && canUseTasks && !readOnly && memory.active(id, collect),
    memoryObserveOwner: memory.observeOwner,
    memoryBusy: memory.busy,
    memoryQuestion: (input, stamp, marker) => !!update() && canUseTasks && !readOnly && memory.capture(input, stamp, marker),
    memoryDraft: (input, stamp, marker) => !!update() && canUseTasks && !readOnly && memory.draft(input, stamp, marker),
    memoryDelivery: item => update() && canUseTasks && !readOnly ? memory.delivery(item) : null,
    proposalConsent(text, reference, messageId) { update(); return proposal.consent(text, reference, messageId); },
    proposalActive: id => !!update() && canUseTasks && !readOnly && proposal.active(id),
    proposalObserveOwner: proposal.observeOwner,
    trackConsent(text, reference, messageId) { update(); return track.consent(text, reference, messageId); },
    trackDelivery: item => !!update() && canUseTasks && !readOnly && track.delivery(item),
    trackObserveOwner: track.observeOwner,
    dialogConsent(text, stamp) { update(); return dialog.consent(text, stamp); },
    dialogActive(id) { update(); return dialog.active(id); },
    dialogObserveOwner: dialog.observeOwner,
    dialogSyncScope() { update(); return dialog.syncScope(); },
    dialogBusy: dialog.busy,
    dialogHoldReply: dialog.holdReply,
    dialogRecoverActive(scope) { update(); return dialog.recoverActive(scope); },
    dialogContextActive(scope) { update(); return dialog.contextActive(scope); },
    dialogEndSync: dialog.endSync,
    dialogMobile: dialog.mobile,
    dialogShared() { return update() && canUseTasks && !readOnly ? dialog.shared() : null; },
    dialogPaperScope() { return update() && canUseTasks && !readOnly ? dialog.paperScope() : null; },
    readingConsent(text, reference, id) {
      update();
      return reading.consent(text, reference, id);
    },
    readingActive: id => !!update() && canUseTasks && !readOnly && reading.active(id),
    appConsent(text, reference, id) {
      if (!update() || !canUseApps) return { text: '当前无法使用应用台，请核对主人权限和桥接状态。' };
      return apps.consent(text, reference, id);
    },
    appActive: id => !!update() && canUseApps && apps.active(id),
  };
}
