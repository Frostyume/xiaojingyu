import { DIGEST_KIND, digestPlan, nextDigestAt } from './today-digest.js';
import { todayPlan } from './today-plan.js';

export const digestHelp = '每天只看总数，可发“订阅待办 08:30 共 5 天”，支持连续 2–14 天。';
export const digestUnavailable = '待办订阅当前不可用。请检查委托、提醒、主人私聊权限和消息存储。';
export const digestRequest = text => /^订阅待办(?:\s|$)/.test(text);
const heading = '待办订阅待确认';
const positive = n => Number.isSafeInteger(n) && n > 0;
const validId = id => (typeof id === 'string' || Number.isSafeInteger(id)) && !!String(id).trim() && String(id) !== '0';

function period(first, count, until, formatTime) {
  return formatTime(first).slice(0, 10) + ' 至 ' + formatTime(until - 1).slice(0, 10) +
    '，连续 ' + count + ' 天，每天 ' + formatTime(first).slice(-5) + '（本机时间）';
}

export function pendingDigest(plan, formatTime) {
  return '每日待办总数 · ' + period(plan.first, plan.count, plan.expiresAt, formatTime);
}

function proposal(plan, code, formatTime) {
  return [heading + '，仅发到你的 QQ 私聊。', pendingDigest(plan, formatTime),
    '每天最多一次，只发总数和“今日待办”入口，0 项也发。静默时段或断线时可能顺延，过日不补发。',
    '请在发起申请后 10 分钟内且首次计划前另发“确认委托 ' + code + '”或“拒绝委托 ' + code + '”。'].join('\n');
}

export function proposeDigest({ text, at, reference, messageId, eventId, owner, session, parseTime, formatTime,
  tasks, approvals, payload }) {
  const match = /^订阅待办 +(?:(今天|明天) *)?(\d{1,2}[:：]\d{2}) +共 *([1-9]\d?) *天$/.exec(text);
  if (!match) return digestHelp;
  if (!validId(messageId) || !positive(reference) || reference > at || at - reference >= 600000) {
    return '消息时间或编号无法核实，请重新发送订阅申请。';
  }
  let first = parseTime((match[1] || '今天') + ' ' + match[2], reference);
  if (!match[1] && first && first <= reference) first = parseTime('明天 ' + match[2], reference);
  const plan = first > at && digestPlan({ first, count: Number(match[3]), eventId });
  if (!plan) return '请指定今天或明天尚未到的时间。' + digestHelp;
  const active = tasks.activeDigest(owner, session);
  if (active) return '已有待办订阅，未重复申请。发“查询委托 ' + active.id + '”查看。';
  const pending = approvals.propose(owner, session, plan);
  if (!pending.ok) return pending.reason === 'digest_pending' ? '已有待确认的待办订阅，发“我的委托”核对。'
    : '暂时不能新增申请，请先核对待确认委托。';
  payload.approvals = [pending.id];
  payload.digestApproval = pending.id;
  return proposal(plan, pending.code, formatTime);
}

// The approval list is informational. Confirmation needs the original,
// delivered private proposal, including its exact plan and gateway receipt.
export const digestApproval = p => !!p && (Object.hasOwn(p, 'digestApproval') ||
  (p.type === 'command_reply' && typeof p.text === 'string' && p.text.startsWith(heading + '，仅发到你的 QQ 私聊。')));

export function matchesDigestProposal(item, pending, formatTime) {
  const p = item?.payload, plan = pending?.body?.plan;
  return plan?.kind === DIGEST_KIND && item?.key === pending.body.session &&
    item.dedupeKey === 'commitment-reply:' + plan.eventId && item.kind === 'commitment-reply' &&
    positive(item.id) && positive(item.createdAt) && item.createdAt >= pending.createdAt &&
    p?.owner === pending.body.owner && p.type === 'command_reply' &&
    Object.keys(p).sort().join(',') === 'approvals,digestApproval,owner,text,type' &&
    p.digestApproval === pending.id && Array.isArray(p.approvals) && p.approvals.length === 1 &&
    p.approvals[0] === pending.id && p.text === proposal(plan, pending.code, formatTime);
}

export function digestReceipt({ pending, outbox, reference, eventId, messageId, at, formatTime }) {
  const origin = pending.body.plan.eventId;
  if (eventId === origin || !validId(messageId) || !positive(reference) || reference > at) return null;
  const item = outbox.findByDedupe('commitment-reply:' + origin);
  if (!matchesDigestProposal(item, pending, formatTime) || item.state !== 'sent' || item.receiptConflict ||
      !positive(item.sentAt) || item.updatedAt !== item.sentAt || item.sentAt < item.createdAt ||
      reference <= item.sentAt) return null;
  const gateway = item.result?.message_id;
  if (!validId(gateway) || !/^-?[1-9]\d*$/.test(String(gateway)) || String(messageId) === String(gateway)) return null;
  return { messageId: gateway, sentAt: item.sentAt, reference };
}

export function digestDetail(task, describe, formatTime, at, available) {
  const { anchor, count } = task.recurrence || {};
  if (!positive(anchor) || !positive(count) || !positive(task.expires_at) || !task.notification_budget) {
    return task.id + ' · 待办订阅信息不完整，请核对。';
  }
  const lines = [describe(task), period(anchor, count, task.expires_at, formatTime),
    '已发送 ' + task.notification_budget.explicitRemindersSent + ' 次。每天只发总数，0 项也发。'];
  if (['active', 'paused'].includes(task.status)) {
    if (at >= task.expires_at) lines.push('原期限已到，不再发送。');
    else if (task.next_check_at >= task.expires_at || (task.status === 'paused' && !nextDigestAt(task, at))) {
      lines.push('原期限内已没有后续提醒。');
    } else if (!available) {
      lines.push(digestUnavailable + '可发“取消委托 ' + task.id + '”停止。');
    } else {
      const action = task.status === 'paused' ? '发“恢复委托 ' + task.id + '”按原计划恢复，过日不补，期限不变。'
        : '发“暂停委托 ' + task.id + '”暂停。';
      lines.push('静默时段或断线时可能顺延，过日不补发。', action + '发“取消委托 ' + task.id + '”停止。');
    }
  }
  return lines.join('\n');
}

export function digestText(tasks, now, formatTime) {
  const { date, total } = todayPlan({ tasks, now, formatTime });
  return date + ' · 今日待办共 ' + total + ' 项。\n发送“今日待办”查看详情。';
}
