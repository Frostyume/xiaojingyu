import { createHash } from 'node:crypto';
import { delegateTomorrow } from './tomorrow-delegation.js';

const lifetime = 5 * 60000;
const placeholder = '请在主人私聊重新核对明日安排。';
const unavailable = '当前无法生成明日安排，请检查委托、提醒、主人私聊权限和消息存储后重试。';
const stale = '无法核实消息时间或编号，请在主人私聊重新发送“明日安排”。';
const limits = '只读建议，未预约、未改期，未标记完成。';
const hex = /^[a-f0-9]{64}$/;
const time = /^(?:0\d|1\d|2[0-3]):[0-5]\d$/;
const unexpected = /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

// Classify for the bridge as well as for owner routing. Do not claim calendar
// lookups, bookings, reminder changes, or ordinary conversation about tomorrow.
export function tomorrowRequest(text) {
  if (typeof text !== 'string' || text.length > 256) return false;
  const command = text.normalize('NFKC').replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[?。!]$/, '');
  return /^(?:请)?(?:帮我|给我|替我)?(?:安排|规划)(?:一下)?(?:我的)?(?:明天|明日)的?待办(?:事项)?$/.test(command) ||
    /^(?:请)?(?:帮我)?(?:看看|查看|查询)?(?:我的)?(?:明日|明天)的?(?:待办)?安排$/.test(command);
}

export const tomorrowReply = p => !!p && (Object.hasOwn(p, 'tomorrowRef') || p.text === placeholder);

function render(plan, formatTime) {
  const ready = plan.state === 'ready';
  const lines = ['明日安排 · ' + plan.date + '（本机时间）',
    '截至 ' + formatTime(plan.at) + '，待你处理或已逾期且可供明日安排的普通委托共 ' + plan.total + ' 项。'];
  if (ready) {
    lines.push('日历同步于 ' + plan.syncedText + '。仅核对明天 09:00–18:00 已同步的忙碌时段和委托下次提醒，每项建议 30 分钟。');
  } else {
    lines.push('缺少覆盖明天的有效日历快照，仅列待办，不推算空档或冲突。');
  }
  for (const item of plan.items) {
    const range = ready ? (item.start ? item.start + '–' + item.end : '暂无合适空档') + ' · ' : '';
    lines.push(range + (item.kind === 'waiting' ? '待你处理' : '已逾期') + ' · ' + item.title,
      '查询委托 ' + item.id);
  }
  if (plan.total > plan.items.length) lines.push('另有 ' + (plan.total - plan.items.length) + ' 项未列出。');
  if (ready) {
    const more = plan.conflictCount - plan.conflicts.length;
    lines.push(plan.conflictCount ? '与日历重叠的提醒时间 ' + plan.conflicts.join('、') +
      (more ? '，另有 ' + more + ' 个时刻。' : '。') : '核对范围内未发现提醒时间与日历重叠。');
  }
  lines.push(limits);
  return lines.join('\n');
}

export function createOwnerTomorrow({ calendar, ownerRows, allowed, owner, target, now, formatTime }) {
  function snapshot(marker, at) {
    const delegated = delegateTomorrow({ calendar, ownerRows, allowed, owner, target, now, at });
    const { plan, revision } = delegated ?? {};
    const next = new Date(at);
    next.setDate(next.getDate() + 1);
    if (!hex.test(revision) || !['ready', 'no_calendar'].includes(plan?.state) ||
        plan.at !== at || plan.date !== formatTime(next.getTime()).slice(0, 10) ||
        !Number.isSafeInteger(plan.expires) || plan.expires > at + lifetime || plan.expires <= now() ||
        !Number.isSafeInteger(plan.total) || plan.items.length !== Math.min(3, plan.total) ||
        !Number.isSafeInteger(plan.conflictCount) || plan.conflicts.length !== Math.min(3, plan.conflictCount) ||
        !plan.conflicts.every(s => time.test(s)) ||
        !plan.items.every(item => /^c_[0-9a-f]{16}$/.test(item.id) && ['waiting', 'overdue'].includes(item.kind) &&
          typeof item.title === 'string' && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]|\[CQ:/iu.test(item.title) &&
          ((!item.start && !item.end) || (time.test(item.start) && time.test(item.end))))) return null;
    const body = render(plan, formatTime);
    const proof = createHash('sha256').update(JSON.stringify([
      owner(), target(), marker, revision, at, plan.expires, body,
    ])).digest('hex');
    return { body, proof, until: plan.expires };
  }

  function prepare(input, marker, reference) {
    const at = now();
    if (unexpected.test(input)) return { text: '请单独发送“明日安排”或“帮我安排明天的待办”。' };
    if (!reference || reference > at || at - reference >= lifetime ||
        new Date(at).toDateString() !== new Date(reference).toDateString()) return { text: stale };
    try {
      const result = allowed() && snapshot(marker, at);
      if (result) return { text: placeholder, tomorrowRef: { at, until: result.until, proof: result.proof } };
    } catch { /* Never expose calendar or task errors in a private reply. */ }
    return { text: unavailable };
  }

  function delivery(item) {
    const p = item.payload, ref = p.tomorrowRef, current = now();
    if (!ref || p.text !== placeholder || Object.keys(p).sort().join(',') !== 'owner,text,tomorrowRef,type' ||
        Object.keys(ref).sort().join(',') !== 'at,proof,until' || !hex.test(ref.proof) ||
        !Number.isSafeInteger(item.createdAt) || item.createdAt > current ||
        !Number.isSafeInteger(ref.at) || ref.at <= 0 || ref.at > item.createdAt ||
        !Number.isSafeInteger(ref.until) || ref.until <= current || ref.until > ref.at + lifetime ||
        new Date(ref.at).toDateString() !== new Date(current).toDateString() || !allowed()) return null;
    const result = snapshot(item.dedupeKey, ref.at);
    if (!result || result.proof !== ref.proof || result.until !== ref.until || now() >= ref.until) return null;
    return result.body;
  }
  return { prepare, delivery };
}
