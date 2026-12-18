import { isQuietNow } from '../../services/persona/quiet-hours.js';

const maxTime = 253402300799999;
const clock = value => typeof value === 'string' && /^(?:\d|[01]\d|2[0-3]):[0-5]\d$/.test(value.trim())
  ? value.trim().padStart(5, '0') : null;

function channel(source, name, local) {
  try {
    if (!Object.hasOwn(source, name)) return null;
    const rule = source[name];
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) || !Object.hasOwn(rule, 'enabled')) return null;
    const enabled = rule.enabled;
    if (typeof enabled !== 'boolean') return null;
    const rawStart = Object.hasOwn(rule, 'start') ? rule.start : undefined;
    const rawEnd = Object.hasOwn(rule, 'end') ? rule.end : undefined;
    if (!enabled && rawStart === undefined && rawEnd === undefined) return { enabled };
    const start = clock(rawStart), end = clock(rawEnd);
    if (!start || !end) return null;
    if (!enabled) return { enabled };
    const active = isQuietNow({ enabled, start, end }, local);
    return { enabled, start, end, active, allDay: start === end };
  } catch {
    // An unreadable channel does not turn off its quiet hours or hide the other one.
    return null;
  }
}

export function notificationPolicy(source, at) {
  if (!Number.isSafeInteger(at) || at <= 0 || at >= maxTime ||
      !source || typeof source !== 'object' || Array.isArray(source)) return null;
  const local = new Date(at);
  const commitments = channel(source, 'commitments', local);
  const life = channel(source, 'life', local);
  if (!commitments && !life) return null;

  // In a 30-second view only the next local minute can change the rule.
  // Compare real local clocks to handle repeated or skipped hours.
  let until = Math.min(at + 30000, maxTime);
  const next = at + 60000 - local.getSeconds() * 1000 - local.getMilliseconds();
  if (next < until) {
    const then = new Date(next);
    if (local.getDate() !== then.getDate() ||
        [commitments, life].some(rule => rule?.enabled && isQuietNow(rule, then) !== rule.active)) until = next;
  }
  return { at, until, commitments, life };
}

function describe(rule) {
  if (!rule) return '暂时无法核对静默时段。';
  if (!rule.enabled) return '静默时段已关闭。';
  if (rule.allDay) return '全天静默，起止均为 ' + rule.start + '。';
  return rule.start + ' 至 ' + (rule.end < rule.start ? '次日 ' : '') + rule.end +
    (rule.active ? '，当前静默。' : '，当前不在静默时段。');
}

// null from the reader means no rule. Read failures hold only the affected
// notifications and must never appear as an explicit opt-out of quiet hours.
export function privateQuietWindow(read, at) {
  try {
    const rule = read();
    if (rule === null) return { enabled: false, active: false };
    const { start, end } = rule;
    if (!start || !end || clock(start) !== start || clock(end) !== end) return null;
    const policy = notificationPolicy({ commitments: { enabled: true, start, end } }, at);
    return policy?.commitments ? { ...policy.commitments, until: policy.until } : null;
  } catch { return null; }
}

function quotaStatus(read, at) {
  try {
    const { limit, usage } = read(at);
    if (limit === null || (Number.isInteger(limit) && limit >= 0 && limit <= 99)) {
      const rule = limit === null ? '未设限额' : limit === 0 ? '限额 0 条，已暂停' : '限额 ' + limit + ' 条';
      if (usage?.at === at && at < usage.until && /^\d{4}-\d\d-\d\d$/.test(usage.day) &&
          Number.isSafeInteger(usage.used) && usage.used >= 0 &&
          Number.isSafeInteger(usage.reserved) && usage.reserved >= 0) {
        return usage.day + '，' + rule + '，已送达 ' + usage.used + ' 条，待核对 ' + usage.reserved + ' 条。';
      }
      return rule + '，暂时无法核对用量。';
    }
  } catch { /* Keep the two other policies readable. */ }
  return '暂时无法核对，相关主动通知暂缓。';
}

function pauseStatus(read) {
  try {
    const value = read();
    if (value === true) return '已暂停。';
    if (value === null) return '未暂停，仍需符合授权、静默和预算规则。';
  } catch { /* Never show an unreadable setting as resumed. */ }
  return '暂时无法核对，相关主动通知暂缓。';
}

export function notificationAnswer(policy, privateQuiet, at, privateQuota = null, privatePause = null) {
  const rule = privateQuietWindow(privateQuiet, at);
  const until = Math.min(at + 30000, new Date(at).setHours(24, 0, 0, 0),
    policy?.until ?? Infinity, rule?.until ?? Infinity);
  const status = !rule ? '暂时无法核对，相关主动通知暂缓。' :
    !rule.enabled ? '未设置。' : describe(rule);
  return { until, text: renderNotifications(policy, [
    '私人安静时段 · ' + status,
    ...(privateQuota ? ['每日打扰预算 · ' + quotaStatus(privateQuota, at),
      '在途和结果不明的通知也占额度，按本机自然日计算。'] : []),
    '私人安静时段和打扰预算只限制每日待办订阅、项目关注委托和可选关怀。',
    ...(privatePause ? ['主动通知状态 · ' + pauseStatus(privatePause),
      '暂停范围还包括生活管家的七类主动推送。恢复后仍遵守原授权和其他设置，过期不补发。'] : []),
    '上述私人规则不影响显式提醒和手动查询。',
  ]) };
}

export function describeNotifications(policy) {
  return renderNotifications(policy, []);
}

function renderNotifications(policy, extra) {
  // Render only canonical clocks and fixed wording. Never echo configuration or errors.
  const current = notificationPolicy(policy, policy?.at);
  const checked = current && Number.isSafeInteger(policy.until) &&
    policy.until > current.at && policy.until <= current.until ? current : null;
  return [
    '通知与静默（本机时间）',
    '委托提醒与每日待办订阅 · ' + describe(checked?.commitments),
    '生活管家推送 · ' + describe(checked?.life),
    ...extra,
    '静默期间，提醒可能顺延，每日待办过日不补发，项目论文跳过当次推送。',
    '手动查询不受' + (extra.length ? '上述' : '这两项') + '静默设置限制，查询不会开启订阅或更改设置。',
  ].join('\n');
}
