// Bounded, owner-only comparisons against the existing GitHub sync.
// No network, account access, mutable configuration or extra scheduler here.
import { createHash } from 'node:crypto';

const day = 86400000;
const metricLabels = { stars: '星标', forks: 'Fork', pulls: '打开的 PR', issues: '打开的 Issue' };
const metrics = { star: 'stars', stars: 'stars', '星标': 'stars', fork: 'forks', forks: 'forks',
  pr: 'pulls', prs: 'pulls', issue: 'issues', issues: 'issues' };
const repoName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const digest = /^[a-f0-9]{64}$/;
const exact = n => Number.isSafeInteger(n) && n >= 0;
export const WATCH_KIND = 'github_watch';
export const WATCH_SCHEMA = 'commitment/github-watch/v1';
export const pollInterval = 5 * 60000;
export const watchHelp = '例如“关注 GitHub acme/demo 的 PR 数变化，到明天 18:00，最多提醒 2 次”。可选 PR、Issue、星标或 Fork。';
export const watchRequest = /^(?:关注|跟踪|帮我(?:盯着|跟一下))\s*GitHub(?:\s|$)/i;

function goal(name, metric) {
  return 'GitHub ' + name + ' · ' + metricLabels[metric] + ' 数量变化';
}
function sample(snapshot, name, metric, now) {
  if (!snapshot || !digest.test(snapshot.binding) || !Array.isArray(snapshot.repos) ||
      !Number.isSafeInteger(snapshot.at) || snapshot.at > now || now - snapshot.at >= day) return null;
  const row = snapshot.repos.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (!row || row.unavailable || !exact(row[metric]) || (metric === 'pulls' && row.limited)) return null;
  return { name: row.name, value: row[metric], at: snapshot.at };
}

export function validWatchPlan(plan) {
  const w = plan?.watch;
  return plan?.version === 3 && plan.kind === WATCH_KIND && w && typeof w.name === 'string' &&
    w.name.length <= 140 && repoName.test(w.name) && Object.hasOwn(metricLabels, w.metric) &&
    plan.goal === goal(w.name, w.metric) && digest.test(plan.eventId) && digest.test(w.binding) &&
    typeof w.revision === 'string' && w.revision.length > 0 && w.revision.length <= 80 &&
    Number.isSafeInteger(plan.first) && Number.isSafeInteger(w.at) && w.at > 0 && w.at < plan.first &&
    Number.isSafeInteger(plan.count) && plan.count >= 1 && plan.count <= 10 && exact(w.value);
}

export function proposeWatch({ text, eventId, reference, parseTime, now, github }) {
  const match = /^(?:关注|跟踪|帮我(?:盯着|跟一下))\s*GitHub\s+([a-z0-9_.-]+\/[a-z0-9_.-]+?)\s*(?:的|\s)\s*(PRs?|Issues?|Stars?|星标|Forks?)\s*(?:数量?|数目)?变化[，, ]+(?:截至|截止到?|到)\s*(.+?)[，, ]+最多(?:提醒我?)?\s*([1-9]\d?)\s*次$/i.exec(text);
  if (!match || match[1].length > 140) return { error: watchHelp };
  const metric = metrics[match[2].toLowerCase()];
  const until = parseTime(match[3].trim(), reference);
  const count = Number(match[4]);
  if (!until || until <= now + pollInterval || until > now + 30 * day || count > 10) {
    return { error: '请指定 5 分钟后至 30 天内的截止时间和 1–10 次的提醒上限。' + watchHelp };
  }
  const snapshot = github(eventId);
  const current = sample(snapshot, match[1], metric, now);
  if (!current) return { error: '请先核对仓库授权、指标开关和本次启动后的同步。计数不完整时不能开始关注。' };
  const watch = { ...current, binding: snapshot.binding, metric, revision: snapshot.revision };
  return { plan: { version: 3, kind: WATCH_KIND, first: until, goal: goal(current.name, metric), count, eventId, watch } };
}

export function currentPlan(plan, github, now) {
  if (!validWatchPlan(plan) || plan.first <= now || plan.first > now + 30 * day) return false;
  const view = github(plan.eventId);
  const w = plan.watch;
  const current = sample(view, w.name, w.metric, now);
  return !!current && view.binding === w.binding && view.revision === w.revision &&
    w.name === current.name && w.value === current.value && w.at === current.at;
}

// Keep an independent record of immutable scope in the consumed approval.
// The digest does not contain the code or any provider credential.
export function watchSeal(task) {
  const w = task.watch;
  return createHash('sha256').update(JSON.stringify([
    WATCH_SCHEMA, task.id, task.owner, task.target_session, task.source_event_id, task.goal,
    task.expires_at, task.notification_budget.explicitReminders, w.approval, w.name, w.metric,
    w.binding, w.at, w.value, w.revision,
  ])).digest('hex');
}

export function validWatchGrant(db, task) {
  const w = task.watch, budget = task.notification_budget;
  if (!w || !/^whale-approval:[a-f0-9]{64}$/.test(w.ledger) ||
      task.notification_kind !== WATCH_KIND || task.authorization?.source !== 'qq_github_confirmed' ||
      task.authorization.scope !== 'this_item' || !task.authorization.explicit || task.authorization.revoked ||
      !budget || !exact(budget.explicitRemindersSent) || budget.explicitRemindersSent >= budget.explicitReminders ||
      !validWatchPlan({ version: 3, kind: WATCH_KIND, first: task.expires_at, goal: task.goal,
        count: budget.explicitReminders, eventId: task.source_event_id, watch: w })) return false;
  const row = db.get('SELECT value FROM meta WHERE key=?', w.ledger);
  let approval;
  try { approval = JSON.parse(row?.value); } catch { return false; }
  return approval?.status === 'used' && approval.taskId === task.id && w.approval === approval.id &&
    approval.watchSeal === watchSeal(task) &&
    budget.explicitRemindersSent === task.evidence.filter(e => e.type === 'notification' && e.delivered === true).length;
}

// A failed refresh, partial page or restart is not evidence of a zero count.
export function readObservation(task, github, now) {
  const w = task.watch;
  const snapshot = github(task.source_event_id);
  if (snapshot?.revoked || (snapshot && snapshot.binding !== w.binding)) return { revoked: true };
  const current = sample(snapshot, w.name, w.metric, now);
  if (!current || current.name !== w.name || current.at < task.created_at ||
      current.at <= w.at || current.at < w.last.at || now < task.created_at) return null;
  return { at: current.at, value: current.value };
}

export function watchDelivery(task, github, now) {
  const change = task.watch?.candidate;
  if (!change || !exact(change.value) || change.at <= task.watch.last.at ||
      change.value === task.watch.last.value || change.at > now || now - change.at >= day) return 'stale';
  const fresh = readObservation(task, github, now);
  if (!fresh) return 'waiting';
  if (fresh.revoked || fresh.at < change.at || fresh.value !== change.value) return 'stale';
  return 'ready';
}

export function watchNotice(task) {
  const { candidate, last } = task.watch;
  if (!candidate) return '';
  const budget = task.notification_budget;
  return task.goal + '，' + last.value + ' → ' + candidate.value +
    '。\n依据 ' + new Date(candidate.at).toLocaleString('zh-CN', { hour12: false }) +
    ' 的同步，仅核对计数。\n第 ' + (budget.explicitRemindersSent + 1) + '/' + budget.explicitReminders +
    ' 次提醒。可发“查询委托 ' + task.id + '”。';
}

export function watchProgress(task, formatTime) {
  const w = task.watch;
  const state = task.last_outcome;
  const reason = state === 'watch_revoked' ? '授权或范围已变化，需重新委托' :
    state === 'watch_unavailable' ? '等待可核对的同步' :
    task.status === 'blocked' ? '上次提醒待核对，请勿重复提交' :
    task.status === 'waiting_user' ? '已达提醒上限，等待你确认完成' : '';
  return ['截止 ' + formatTime(task.expires_at), '对比基准 ' + w.last.value + '（' + formatTime(w.last.at) + '）',
    w.checkedAt > w.last.at ? '上次核对 ' + formatTime(w.checkedAt) : '', reason].filter(Boolean).join(' · ');
}
