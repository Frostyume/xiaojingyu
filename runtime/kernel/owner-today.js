import { createHash } from 'node:crypto';
import { todayPlan } from './today-plan.js';

export const todayQuery = /^(?:今[天日]的?待办|(?:我今天|今天我?)(?:要做什么|还有什么要做的))[？?。]?$/;
export const todayLifetime = 5 * 60 * 1000;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const refresh = brief => ({ text: brief ? '上次简报的序号无法核对，请重新发送“今日简报”。'
  : '上次待办的序号无法核对，请重新发送“今日待办”。' });

// Match the generated headers only, never a title, command example or retry hint.
export function isTodayBody(text) {
  return typeof text === 'string' && (/^今日待办 · \d{4}-\d\d-\d\d · \d+ 项\n仅含主人委托，/.test(text) ||
    /^今日简报 · \d{4}-\d\d-\d\d/.test(text) ||
    /^第 [1-8] 项(?:（只读）)?\nc_[a-f0-9]{16} · /.test(text));
}

// Only explicit read requests. A bare ordinal, a paper, or an edit belongs elsewhere.
export function todayPosition(text) {
  const match = /^查看第([一二三四五六七八九十]|[1-9]\d?)项[？?。]?$/.exec(text) ||
    /^第([一二三四五六七八九十]|[1-9]\d?)项是什么[？?。]?$/.exec(text);
  return match ? Number(match[1]) || ' 一二三四五六七八九十'.indexOf(match[1]) : 0;
}

function describeToday({ date, total, items, more }, readOnly, heading) {
  const lines = heading ? [heading] : ['今日待办 · ' + date + ' · ' + total + ' 项', '仅含主人委托，提醒时间按本机时区显示。'];
  if (readOnly) lines.push('委托已停用，以下为只读记录。');
  if (!total) lines.push('暂时没有要处理的委托。可发“我的委托”查看其他事项。');
  for (const [index, item] of items.entries()) {
    const state = item.kind === 'waiting' ? '待你处理 · ' + (item.status === 'blocked' ? '需要核对' : '等你确认')
      : item.kind === 'overdue' ? '已逾期 · ' + item.timeText : '今天 · ' + item.timeText.slice(-5);
    lines.push((index + 1) + '. ' + state + ' · ' + item.title + '\n查询 ' + item.id);
  }
  if (more) lines.push('另有 ' + more + ' 项未显示。' + (heading ? '可发“今日待办”查看更多。' : ''));
  if (total) {
    lines.push((heading ? '简报有效期内（最长 5 分钟）' : '5 分钟内') +
      '可问“' + (items.length > 1 ? '第二项' : '第一项') + '是什么”，也可发“查询 编号”。');
    if (!heading && !readOnly && items.some(i => i.kind !== 'waiting')) lines.push('改时间可发“改期 编号 明天 10:00”。');
    if (!heading && !readOnly && items.some(i => i.status === 'waiting_user')) lines.push('确认已办妥后发“完成委托 编号”。');
  }
  return lines.join('\n');
}

export function ownerTodayReply({ tasks, now, formatTime, readOnly, position, reference, receipt, detail, brief }) {
  if (position && !receipt) return null;
  const changed = () => refresh(!!receipt?.payload?.brief || receipt?.brief);
  if (!tasks || (readOnly && !tasks.length) || receipt?.stale) return position ? changed() : null;
  const plan = brief?.plan ?? todayPlan({ tasks, now, formatTime });
  const text = describeToday(plan, readOnly, brief?.line);
  // Moving a task away and back can render the same text under a new schedule.
  const today = brief ? digest(['brief', brief.marker, brief.meta, brief.until, brief.revision, plan, text])
    : digest([readOnly, plan, tasks.map(c => [c.id, c.schedule_version])]);
  if (!position) return brief ? { today, text, brief: brief.meta, validUntil: brief.until }
    : { today, text, validUntil: now + todayLifetime };

  const original = receipt.payload;
  if (original.today !== today || original.text !== text) return changed();
  // Use the ID printed in the delivered list. Never resolve an ordinal against
  // an updated list, or accept a reference to one of the undisplayed rows.
  const ids = Array.from(original.text.matchAll(/^查询 (c_[a-f0-9]{16})$/gm), match => match[1]);
  const id = ids[position - 1];
  if (!id || id !== plan.items[position - 1]?.id) return changed();
  const selected = tasks.filter(task => task.id === id);
  if (selected.length !== 1) return changed();
  const proof = digest([receipt.id, receipt.dedupeKey, receipt.sentAt, receipt.result.message_id,
    today, original.validUntil, reference, position]);
  return {
    text: '第 ' + position + ' 项' + (readOnly ? '（只读）' : '') + '\n' + detail(selected[0]),
    todayPick: { position, reference, proof }, validUntil: original.validUntil,
  };
}
