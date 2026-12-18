import { createHash, randomBytes } from 'node:crypto';
import { latestTodayTasks, todayPlan } from './today-plan.js';
import { currentTodayBrief, todayBriefQuery } from './today-brief.js';
import { todayPosition, todayQuery } from './owner-today.js';
import { tomorrowRequest } from './owner-tomorrow.js';
import { delegateTomorrow } from './tomorrow-delegation.js';
import { isDigest } from './today-digest.js';
import { reminderConflict } from './commitments.js';
import { createDialogCalendar } from './workspace-dialog-calendar.js';
import { dialogReminder } from './workspace-dialog-reminder.js';
import { repositoryCommand } from './owner-repository.js';
import { notificationPolicy, notificationAnswer } from './notification-policy.js';
import { companionIntent, companionAnswer, companionGuide } from './owner-companion.js';

const notificationRead = /^(?:请)?(?:帮我)?(?:查看|查询|看看|查一下|查)?(?:我的)?(?:(?:私人)?(?:安静|静默)时段|私人静默|通知设置|通知与静默|免打扰时段)(?:是什么|是几点|是几点到几点|有哪些|呢)?[？?。！!]?$/u;
const quotaRead = /^(?:请)?(?:帮我)?(?:查看|查询|看看|查一下|查)?(?:我的)?(?:(?:今天|今日|每日|私人)的?)?(?:打扰|通知)预算(?:是多少|还剩多少|剩多少|用量|呢)?[？?。！!]?$/u;
const quotaChange = /^(?:请)?(?:帮我)?(?:把|将)?(?:修改|设置|清除|调整|取消|关闭|启用|解除|暂停|恢复)?(?:我的)?(?:每日|今天的?)?(?:打扰|通知)预算(?:设为|设置为|改成|改为|调为|调整为|清除|解除|关闭|暂停|恢复)?(?:[一二两三四五六七八九十零\d]+[条次]?)?[？?。！!]?$/u;
const pauseRead = /^(?:请)?(?:帮我)?(?:查看|查询|看看|查一下|查)?(?:我的)?(?:当前)?主动通知(?:的?状态|是否(?:已)?暂停|(?:已)?暂停了吗|暂停了没|有没有暂停)?[？?。！!]?$/u;
const changeVerb = /(?:暂停|恢复|停止|关闭|开启|打开|取消|设置|清除|调整|修改|关掉|停掉)(?:一下)?/.source;
const changeScope = /(?:我的)?(?:全部|所有|今天的)?(?:主动服务|主动通知|主动消息|主动提醒|主动推送|通知设置|(?:私人)?(?:安静|静默)时段|私人静默|免打扰|通知|推送)/.source;
const notificationChange = new RegExp('^(?:请)?(?:帮我)?(?:暂时|先|立即|今天)?(?:' +
  changeVerb + changeScope + '|(?:把|将)?' + changeScope + '(?:全部|都|先|暂时)?' + changeVerb +
  ')(?:一下|一会儿?|到.+|至.+|[一二两三四五六七八九十半0-9]+(?:小时|分钟|天))?(?:吧|好吗|可以吗)?[？?。！!]?$', 'u');
export const notificationQuery = new RegExp([notificationRead, notificationChange, quotaRead, quotaChange, pauseRead]
  .map(pattern => pattern.source).join('|'), 'u');
export const notificationGuide = '未更改任何设置。聊天里可查“主动通知状态”“静默时段”和“打扰预算”。请在 DSH“系统设置”的“通知与静默”中点“连接主动通知”，单独授权后再选择暂停或恢复并确认。私人安静时段和每日打扰预算也可在此分别授权管理。';

export function notificationIntent(text) {
  const value = text.normalize('NFKC').replace(/[\s\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '');
  // “通知设置” is the name of the view, even though 设置 can also be a verb.
  if (notificationRead.test(value) || quotaRead.test(value) || pauseRead.test(value)) return 'read';
  return notificationChange.test(value) || quotaChange.test(value) ? 'guide' : null;
}

export function readNotifications(source, at) {
  try { return notificationPolicy(source?.(), at); } catch { return null; }
}

const token = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const taskId = value => typeof value === 'string' && /^c_[a-f0-9]{16}$/.test(value);
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const closed = new Set(['cancelled', 'done', 'failed', 'expired']);
const labels = new Map(Object.entries({
  active: '进行中', waiting_user: '待你处理', waiting_external: '等外部结果', blocked: '需要核对',
  paused: '已暂停', done: '已完成', cancelled: '已取消', failed: '失败', expired: '已过期',
}));
const reply = (text, cards = []) => ({ text, cards });
const denied = () => reply('对话授权已失效，请重新连接小鲸鱼。');
const stale = () => reply('上次列出的委托已变化或过期。请重新查看列表，或发送“查询委托 编号”。');
const expired = () => reply('这份提醒预览已失效或已处理。可以先问“我的委托”，核对后再发起提醒。');
const missingReminder = () => reply('无法核对刚才的提醒，未作更改。只能接着处理这次对话刚创建或正在预览的提醒。请查看“我的委托”，或重新说明时间和事项。');
const staleSlot = () => reply('空档已失效或有变化，未创建提醒。请重新查询空档，再从卡片选择。');
const quietSlot = () => reply('空档起点在静默时段，无法按时提醒。未改期、未预约，请重新查询并另选空档。');
const instructions = () => reply('请给出未来的具体时间和一件事，例如“明天 10:00 提醒我整理材料”或“明天下午三点提醒我带书”。请写清上下午或使用 24 小时制。事项限 1–200 字，确认前不会创建。');
const marker = 'workspace_dialog_confirmed';
const dayEnd = at => new Date(at).setHours(24, 0, 0, 0);
const clean = (value, max) => String(value ?? '').replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
  .replace(/短回执 *[a-f0-9]{8}|(?:确认|拒绝)委托 *\d{6}/giu, '（已隐藏）')
  .trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim();

const query = /^(?:查看|查询|看看|查一下|查)(?:委托)? *(c_[a-f0-9]{16})[？?。]?$/;
const ordinal = /^(?:查看|看看|查询)?第 *([1-9]\d?|[一二三四五六七八九十]) *(?:项|条|个)(?:委托)?(?:的?详情|是什么|是什么情况|怎么样了|呢)?[？?。]?$/;

function intent(text, ref) {
  const compact = text.normalize('NFKC').replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '');
  const numbered = /第(?:\d+|[一二三四五六七八九十]+)(?:个|段|项|条)?/.test(compact);
  if ((/(?:空档|空闲时[间段]|空余时[间段])/.test(compact) && (numbered || /(?:空档|空闲时[间段]|空余时[间段]).*提醒|选用|预约/.test(compact))) ||
      (numbered && /^(?:请)?(?:帮我)?(?:在|用|选|就选)?第.{1,6}提醒我/.test(compact))) return { op: 'slotHelp' };
  if (/^(?:(?:查看|看看|查一下|列出)(?:我的)?委托|我的委托|委托列表|我有哪些委托)[？?。]?$/.test(text)) return { op: 'list' };
  if (todayQuery.test(text)) return { op: 'today' };
  if (todayBriefQuery.test(compact)) return { op: 'brief' };
  if (tomorrowRequest(text)) return { op: 'tomorrow' };
  const id = query.exec(text)?.[1] ?? /^(c_[a-f0-9]{16})(?:的?详情)?[？?。]?$/.exec(text)?.[1];
  if (id) return { op: 'detail', id };
  const nth = ordinal.exec(text)?.[1];
  if (nth) return { op: 'ordinal', n: todayPosition(text) || Number(nth) || ' 一二三四五六七八九十'.indexOf(nth) };
  if (/^确认(?:(?:这条|这个)?提醒|取消提醒|完成提醒|改期)[。！!，, ]?$/.test(text)) return { op: 'button' };
  return dialogReminder(text, ref?.day, ref?.afternoon);
}

function localReminderTime(at, formatTime) {
  const seconds = new Date(at).getSeconds();
  return formatTime(at) + (seconds ? ':' + String(seconds).padStart(2, '0') : '');
}

// "waiting_user" also occurs when the reminder budget is exhausted.
export function waitingTaskStatus(task) {
  if (task.last_outcome === 'explicit_budget_exhausted') return '提醒次数已用完，待你处理';
  const sent = task.last_outcome === 'notified' && time(task.last_notified_at) && Array.isArray(task.evidence) &&
    task.evidence.some(e => e?.type === 'notification' && e.delivered === true &&
      e.kind === task.notification_kind && e.at === task.last_notified_at);
  return sent ? '已提醒，待你确认完成' : '待你处理，尚未核实送达';
}

// Both the original list and later projections use the same sanitization.
// Reading status does not replay an action, renew a ticket or alter the list.
export function dialogTaskCard(task, { formatTime, steps, current = false }) {
  const next = task.next_check_at;
  const state = task.status === 'waiting_user' ? waitingTaskStatus(task) : labels.get(task.status) || '待核对';
  const description = current ? ['当前状态', state] : [state];
  if (task.watch) description.push('项目关注');
  else if (isDigest(task)) description.push('每日待办订阅');
  else if (task.recurrence?.kind === 'weekly') description.push('每周目标');
  else if (task.recurrence?.kind === 'daily') description.push('每日提醒');
  if (task.status === 'cancelled') description.push('历史记录，已停止后续提醒');
  if (time(task.event_at) && task.authorization?.source === marker) {
    description.push((closed.has(task.status) ? '原事项时间 ' : '事项时间 ') + localReminderTime(task.event_at, formatTime));
  }
  if (['active', 'waiting_external'].includes(task.status) && time(next) &&
      (task.expires_at == null || next < task.expires_at)) {
    description.push((task.watch ? '下次核对 ' : task.event_at ? '提醒时间 ' : '计划提醒 ') +
      (task.event_at ? localReminderTime(next, formatTime) : formatTime(next)));
  }
  if (task.recurrence?.kind === 'weekly') {
    if (steps && !steps.invalid) description.push('已验收 ' + steps.accepted + '/' + steps.items.length + ' 步');
    if (task.acceptance_condition) description.push('验收条件 ' + clean(task.acceptance_condition, 120));
  }
  return { kind: 'task', id: task.id, title: clean(task.goal, 100) || '委托',
    detail: clean(description.join(' · '), 300) };
}

// One instance per authorized DSH conversation. No QQ input is synthesized.
// The only write is an explicit, still-live button decision in the owner DB.
export function createDialogActions({ tasks, mine, now, formatTime, parseTime, owner, target, db,
  runCommand, invalidate, calendar, allowed, notificationSource = null, privateQuiet = null, privateQuota = null,
  privatePause = null, privateCompanion = null, reminderChanges = false, repository = null, repositoryActive = null,
  bindTaskCard = null }) {
  const principal = owner(), session = target();
  const turns = new Set();
  let context = null, pending = null, agenda = null, reminder = null;
  let repoReference = null;
  function live() {
    return /^owner:[1-9]\d*$/.test(principal) && session === 'private:' + principal.slice(6) &&
      owner() === principal && target() === session && allowed() === true;
  }
  function clear() {
    pending = context = agenda = reminder = repoReference = null;
    return denied();
  }
  const visible = item => taskId(item?.id) && mine(item) && item.owner === principal && item.target_session === session;
  const ownerRows = () => tasks.list().filter(visible);
  function taskCard(task) {
    const steps = task.recurrence?.kind === 'weekly' ? tasks.goalStepView?.(task) : null;
    const card = dialogTaskCard(task, { formatTime, steps });
    bindTaskCard?.(card, task);
    return card;
  }

  function details(id) {
    const item = tasks.get(id);
    if (!visible(item) || item.id !== id) return reply('没找到你名下的这条委托，请核对编号或查看“我的委托”。');
    const card = taskCard(item);
    return reply('这条委托是“' + (clean(item.goal, 200) || card.title) + '”。时间以小鲸鱼所在电脑为准。', [card]);
  }

  function overview(op, at) {
    const until = Math.min(at + 300000, dayEnd(at));
    if (op === 'tomorrow') {
      const result = delegateTomorrow({ calendar, ownerRows, allowed: live, owner, target, now, at });
      if (!result) return null;
      const { plan, revision } = result;
      const ready = plan.state === 'ready';
      const cards = plan.items.map(item => ({ kind: 'calendar', id: item.id, title: clean(item.title, 100) || '委托',
        detail: [plan.date, item.kind === 'waiting' ? '待你处理' : '已逾期',
          item.start ? '建议 ' + item.start + '–' + item.end : ready ? '暂无合适空档' : '仅列待办'].join(' · ') }));
      const lines = ['明日安排 · ' + plan.date + '（本机时间）。当前待你处理或已逾期、可供安排的普通委托共 ' +
        plan.total + ' 项' + (plan.total > 3 ? '，先列 3 项。' : '。')];
      if (ready) {
        lines.push('按 ' + plan.syncedText + ' 的日历和委托下次提醒，核对明天 09:00–18:00 的 30 分钟空档。');
        if (plan.conflictCount) lines.push('与日历重叠的提醒时间有 ' + plan.conflictCount + ' 个，包括 ' + plan.conflicts.join('、') + '。');
      } else lines.push('缺少有效的日历快照，只列待办，不推算时间或冲突。');
      lines.push('仅供参考，未预约、未改期，未标记完成。');
      return { response: reply(lines.join(''), cards), revision, until: plan.expires };
    }
    const rows = ownerRows();
    if (op === 'brief') {
      if (!live()) return null;
      const { plan, line, revision, expires } = currentTodayBrief({ tasks: rows, calendar, now: at, formatTime });
      const index = latestTodayTasks(rows);
      const cards = plan.items.map(item => taskCard(index.get(item.id)));
      const lines = [line];
      if (plan.more) lines.push('另有 ' + plan.more + ' 项未显示。');
      if (cards.length) lines.push('可以问“第' + (cards.length > 1 ? '二' : '一') + '项是什么”，也可以用编号查询。');
      const done = now();
      if (done < at || done >= expires || !live()) return null;
      return { response: reply(lines.join('\n'), cards), revision: digest([revision, cards]), until: expires };
    }
    let selected, text;
    if (op === 'today') {
      const plan = todayPlan({ tasks: rows, now: now(), formatTime });
      const index = new Map(rows.map(item => [item.id, item]));
      selected = plan.items.slice(0, 3).map(item => index.get(item.id));
      text = '今日待办 · ' + plan.date + '，共 ' + plan.total + ' 项。';
    } else {
      selected = rows.sort((a, b) => Number(closed.has(a.status)) - Number(closed.has(b.status)) ||
        b.updated_at - a.updated_at || a.id.localeCompare(b.id)).slice(0, 3);
      const history = rows.filter(item => closed.has(item.status)).length;
      text = rows.length ? '未结束的委托 ' + (rows.length - history) + ' 条，历史记录 ' + history + ' 条。优先显示未结束和最近更新的记录。' :
        '还没有委托。你可以说“明天 10:00 提醒我整理材料”。';
    }
    if (selected.length) text += '可以问“第' + (selected.length > 1 ? '二' : '一') + '项是什么”，也可以用编号查询。';
    const response = reply(text, selected.map(taskCard));
    return { response, revision: digest([op, response, selected]), until };
  }

  function show(op, at) {
    const list = overview(op, at);
    if (!list) return reply('当前无法核对委托，请稍后重新查询。');
    const ids = list.response.cards.map(c => c.id);
    if (ids.length) context = { op, at, until: list.until, ids, revision: list.revision };
    return list.response;
  }

  function position(entry, n, at) {
    if (!entry || at < entry.at || at >= entry.until || !entry.ids[n - 1]) return stale();
    const current = overview(entry.op, entry.op === 'brief' ? at : entry.at);
    if (!current || current.revision !== entry.revision || now() >= entry.until ||
        current.response.cards[n - 1]?.id !== entry.ids[n - 1]) return stale();
    context = entry;
    return details(entry.ids[n - 1]);
  }

  const duplicate = request => reminderConflict(ownerRows(), {
    id: request.reference?.id, owner: principal, target_session: session, goal: request.goal,
    requested_next_check_at: request.due, next_check_at: request.effective, event_at: request.eventAt,
  });
  const existing = item => reply('已有相同时间和内容的委托，没有重复创建。', [taskCard(item)]);
  function schedule(due) {
    const effective = tasks._scheduleNotice(due).effective;
    if (!time(effective) || effective < due) throw new Error('invalid reminder schedule');
    return effective;
  }
  const reminderTime = at => localReminderTime(at, formatTime);
  function plannedTime(due, effective, eventAt) {
    if (eventAt !== undefined) {
      return '事项时间 ' + reminderTime(eventAt) + '，提醒时间 ' + reminderTime(effective) +
        '（本机时间，提前 ' + ((eventAt - due) / 60000) + ' 分钟）';
    }
    return effective === due ? '本机时间 ' + reminderTime(due) :
      '原定 ' + reminderTime(due) + ' 落在静默时段，计划顺延至 ' + reminderTime(effective) + '（本机时间）';
  }
  function preview(request) {
    const { goal, when, ticket, expires } = request;
    if (request.action) {
      const cancel = request.action === 'cancel', complete = request.action === 'complete';
      const verb = complete ? '完成提醒' : cancel ? '取消提醒' : '改期';
      const question = complete ? '要把提醒“' + goal + '”标记为已完成吗？' :
        (cancel ? '要取消提醒“' : '要给“') + goal + (cancel ? '”吗？' : '”这条提醒改期吗？');
      return reply(question + '编号 ' + request.reference.id +
        '。请核对后点击“确认' + verb + '”。确认前原提醒仍然有效。', [{
        kind: 'reminder', action: request.action, ticket, expires, title: verb + ' · ' + clean(goal, 90),
        detail: '当前' + (request.reference.when.startsWith('事项时间') ? '' : '提醒时间 ') +
          request.reference.when + '。' + (complete ? '确认后标记为已完成，不再发送这次 QQ 私聊提醒。' :
          cancel ? '确认后不再发送这次 QQ 私聊提醒。' :
          '改为' + when + '。只更新这条 QQ 私聊提醒。'),
      }]);
    }
    const scope = request.selection ? '只在这个空档开始时通过 QQ 私聊提醒一次，不预约日历。' : '到时会在你的 QQ 私聊提醒一次。';
    return reply('要创建一次性提醒“' + goal + '”吗？请核对下面的时间，再用按钮确认或取消。确认前不会创建。', [{
      kind: 'reminder', title: clean(goal, 100), detail: when + '。' + scope, ticket, expires,
    }]);
  }

  const validGoal = goal => typeof goal === 'string' && goal.length > 0 && goal.length <= 200 &&
    clean(goal, 200) === goal.replace(/\s+/gu, ' ') &&
    !/提醒我|^(?:每日|每天|每周|每月|每隔)|[\p{Cc}\p{Cs}\p{Cf}\u2028\u2029]|\[CQ:/iu.test(goal);

  // Keep just one conversational reference. Never search by title, sort
  // order, pasted task ID or history, even when there is only one reminder.
  function clarify({ goal, day }, at) {
    if (!validGoal(goal)) return instructions();
    const noon = parseTime(day + ' 12:00', at);
    if (!time(noon) || dayEnd(noon) <= at) return instructions();
    reminder = { goal, day: formatTime(noon).slice(0, 10), at, expires: Math.min(at + 120000, dayEnd(at)) };
    return reply(day + '几点提醒你“' + goal + '”？可以回复“下午三点”或“15:00”。确认前不会创建提醒。');
  }

  function remember(item, at, afternoon) {
    if (reminderChanges !== true) return;
    const anchor = item.event_at ?? item.requested_next_check_at;
    reminder = { id: item.id, proof: digest(item), goal: item.goal, at, afternoon,
      day: formatTime(anchor).slice(0, 10), anchor, lead: anchor - item.requested_next_check_at,
      expires: Math.min(at + 120000, dayEnd(at), item.next_check_at),
      when: plannedTime(item.requested_next_check_at, item.next_check_at, item.event_at) };
  }

  function currentReminder(ref, at) {
    if (reminderChanges !== true || !ref?.id || !live() || at < ref.at || at >= ref.expires) return null;
    const item = tasks.get(ref.id);
    return visible(item) && item.id === ref.id && digest(item) === ref.proof &&
      item.status === 'active' && !item.watch && !item.recurrence && !item.authorization?.revoked &&
      item.authorization?.source === marker && item.authorization.explicit === true &&
      item.authorization.scope === 'this_item' && item.authorization.granted_by === 'user' &&
      time(item.next_check_at) && item.next_check_at > at && tasks.deliveryInProgress(item) === false &&
      plannedTime(item.requested_next_check_at, item.next_check_at, item.event_at) === ref.when ? item : null;
  }

  function follow(request, ref, turnId, at) {
    if (!ref || at < ref.at || at >= ref.expires) return missingReminder();
    const item = ref.id ? currentReminder(ref, at) : null;
    if (ref.id && !item) return missingReminder();
    if (request.op === 'clarify') {
      reminder = ref;
      return reply('请说清要改到的时间，例如“改成下午三点”。也可以说“取消刚才那个提醒”。目前没有变更。');
    }
    if (request.op === 'cancel' || request.op === 'complete') {
      if (!item && request.op === 'complete') return reply('还没有创建这条提醒，不能标记完成。');
      if (!item) return reply('已放弃这份草稿，没有创建提醒。');
      pending = { action: request.op, goal: ref.goal, turnId, at, ticket: randomBytes(16).toString('hex'),
        expires: ref.expires, reference: ref, due: item.requested_next_check_at, effective: item.next_check_at,
        when: ref.when, eventAt: item.event_at };
      reminder = ref;
      return preview(pending);
    }
    if (request.op === 'advance') {
      if (!time(ref.anchor)) {
        reminder = ref;
        return reply('请先说清事项的具体时间，例如“下午三点”，再告诉我要提前多久提醒。');
      }
      return prepare({ fixed: ref.anchor, lead: request.minutes * 60000, goal: ref.goal, afternoon: ref.afternoon },
        turnId, at, null, ref);
    }
    return prepare({ stamp: request.stamp, goal: ref.goal, lead: ref.lead, afternoon: request.afternoon }, turnId, at, null, ref);
  }

  function prepare({ stamp, goal, fixed, lead = 0, afternoon = false }, turnId, at, selection = null, ref = null) {
    if (!validGoal(goal) || (selection && /\p{Default_Ignorable_Code_Point}/u.test(goal))) {
      return selection ? reply('请重新查询空档，选择后填写一件事，限 1–200 字单行文字。未创建提醒。') : instructions();
    }
    const anchor = selection ? selection.due : fixed ?? parseTime(stamp, at);
    if (!time(anchor)) return selection ? staleSlot() : instructions();
    const due = anchor - lead;
    if (lead && due <= at) {
      reminder = ref;
      return reply('提前后的提醒时间已经过去，未作更改。请改用未来的时间。');
    }
    if (due <= at) return selection ? staleSlot() : reply('这个时间已经过去。请重新指定未来的时间，例如“明早九点提醒我读书”。未创建或更改提醒。');
    const effective = schedule(due);
    if (selection && effective !== due) return quietSlot();
    if (lead && effective !== due) {
      reminder = ref;
      return reply('提前后的提醒时间落在静默时段，未作更改。请换一个能按时提醒的时间。');
    }
    const request = { turnId, goal, due, effective, at, selection, afternoon, eventAt: lead ? anchor : undefined,
      expires: Math.min(at + 120000, dayEnd(at), due, selection?.expires ?? Infinity, ref?.expires ?? Infinity),
      ticket: randomBytes(16).toString('hex') };
    request.when = plannedTime(request.due, request.effective, request.eventAt);
    if (ref?.id) {
      if (request.when === ref.when) {
        reminder = ref;
        return reply('这条提醒已经安排在这个时间，未作更改。' + request.when + '。');
      }
      request.action = 'reschedule';
      request.reference = ref;
    }
    const found = duplicate(request);
    if (found) return request.action ? reply('已有相同时间和内容的提醒，原提醒未改期。') : existing(found);
    if (selection && (agenda.valid(selection) !== true || now() >= request.expires)) return staleSlot();
    pending = request;
    // Subsequent clocks refer to the most recent preview date, while any
    // write must still match the original stored version.
    if (!selection) reminder = { ...(request.reference || { goal, at }), day: formatTime(anchor).slice(0, 10), anchor, lead, afternoon,
      expires: request.expires };
    return preview(request);
  }

  // Select once from the current server-side result. The client supplies an
  // opaque handle and a goal, never a clock, an index or a replacement date.
  function prepareSlot(slot, goal, turnId) {
    try {
      if (!live()) return clear();
      const at = now();
      if (!token(turnId) || turns.has(turnId) || !time(at)) return staleSlot();
      turns.add(turnId);
      context = pending = reminder = repoReference = null;
      const selection = agenda?.select(slot);
      if (!token(slot) || !selection || !time(selection.expires) || selection.expires <= at) return staleSlot();
      const result = prepare({ goal }, turnId, at, selection);
      return live() ? result : clear();
    } catch { clear(); return staleSlot(); }
    finally { if (!pending?.selection) agenda = null; }
  }

  function ask(text, turnId) {
    if (typeof text !== 'string') return null;
    const previous = context, ref = reminder, repo = repoReference;
    try {
      if (!live()) return clear();
      const at = now();
      if (!token(turnId)) return expired();
      if (turns.has(turnId)) {
        if (pending?.turnId === turnId && pending.requestHash === digest(text) &&
            at >= pending.at && at < pending.expires &&
            (!pending.reference || currentReminder(pending.reference, at))) return preview(pending);
        return expired();
      }
      turns.add(turnId);
      context = pending = reminder = repoReference = null;
      // Even an ordinary message invalidates the previous set of choices.
      agenda ??= createDialogCalendar({ calendar, ownerRows, now, allowed: live });
      const answer = agenda.ask(text);
      if (!live()) return clear();
      if (answer) return answer;
      if (repositoryCommand(text)) {
        const result = repository?.answer(text, repo, repositoryActive);
        if (!live()) return clear();
        repoReference = result?.reference ?? null;
        return reply(result?.text ?? '没有可核对的仓库快照。');
      }
      const companion = companionIntent(text);
      if (companion === 'guide') return reply(companionGuide);
      if (companion === 'read') {
        const status = companionAnswer(privateCompanion);
        return live() ? reply(status) : clear();
      }
      const notification = notificationIntent(text);
      if (notification === 'guide') return reply(notificationGuide);
      if (notification === 'read') {
        const policy = readNotifications(notificationSource, at);
        const answer = notificationAnswer(policy, privateQuiet, at, privateQuota, privatePause);
        if (!live()) return clear();
        const current = now();
        return reply(current >= at && current < answer.until ? answer.text : '通知设置已过期，请重新查询。');
      }
      const request = intent(text.trim(), ref);
      if (!request) return null;
      if (['prepare', 'date', 'cancel', 'complete', 'adjust', 'advance', 'clarify', 'help'].includes(request.op) && text.length > 480) {
        return reply('整句请控制在 480 字以内，提醒事项限 1–200 字。没有截断或创建提醒。');
      }
      if (request.op === 'slotHelp') return reply('请先查空档，再从最新的空档卡片选择起点、填写事项并确认提醒。文字序号不能代选，未预约。');
      if (!time(at) || text.length > 512 || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text)) return instructions();
      let result;
      if (request.op === 'date') result = clarify(request, at);
      else if (['prepare', 'cancel', 'complete', 'adjust', 'advance', 'clarify'].includes(request.op)) {
        result = request.op === 'prepare' ? prepare(request, turnId, at) : follow(request, ref, turnId, at);
        if (pending) pending.requestHash = digest(text);
      } else if (request.op === 'ordinal') result = position(previous, request.n, at);
      else if (request.op === 'detail') result = details(request.id);
      else if (request.op === 'button') result = reply('聊天文字不会创建、改期或取消提醒，也不会标记完成。请重新核对提醒，使用预览卡上的按钮。');
      else if (request.op === 'help') result = instructions();
      else result = show(request.op, at);
      return live() ? result : clear();
    } catch { clear(); return reply('暂时无法核对委托。请稍后再试。'); }
  }

  function change(request, valid, decisionId) {
    const cancel = request.action === 'cancel', complete = request.action === 'complete';
    const reschedule = request.action === 'reschedule';
    if (!cancel && !complete && !reschedule) return expired();
    if (complete && (typeof decisionId !== 'string' || !/^(?:workspace:[a-f0-9]{32}|[a-f0-9]{64})$/.test(decisionId))) return expired();
    if (reschedule && (duplicate(request) || schedule(request.due) !== request.effective)) return expired();
    const previous = currentReminder(request.reference, now());
    if (!previous || !valid()) return expired();
    const result = complete ? tasks.complete(previous.id, { actor: 'user',
      evidence: { source: 'user_confirmation', confirmed_by: principal, message_id: decisionId } }) :
      cancel ? tasks.cancel(previous.id, { actor: 'user' }) :
      tasks.reschedule(previous.id, { actor: 'user', next_check_at: request.due, event_at: request.eventAt });
    const saved = tasks.get(previous.id);
    const evidence = saved?.evidence?.at(-1);
    if (!result.ok || result.already || !visible(saved) || digest(saved) !== digest(result.commitment) ||
        saved.id !== previous.id || saved.source_event_id !== previous.source_event_id ||
        saved.schedule_version !== previous.schedule_version + 1 || saved.goal !== request.goal ||
        digest(saved.authorization) !== digest(previous.authorization) ||
        (complete ? saved.status !== 'done' || saved.next_check_at !== null || saved.completed_by !== 'user' ||
          evidence?.type !== 'user_confirmation' || evidence.confirmed_by !== principal ||
          evidence.message_id !== decisionId || evidence.at !== saved.completed_at :
          cancel ? saved.status !== 'cancelled' || saved.next_check_at !== null :
          saved.status !== 'active' || saved.requested_next_check_at !== request.due || saved.event_at !== request.eventAt ||
          saved.next_check_at !== request.effective || schedule(request.due) !== request.effective) ||
        !valid()) throw new Error('reminder changed');
    if (reschedule) remember(saved, now(), request.afternoon);
    return reply((complete ? '已标记提醒完成 ' : cancel ? '已取消提醒 ' : '已改期，' + request.when + '。将通过 QQ 私聊提醒你。编号 ') +
      saved.id + '。', [taskCard(saved)]);
  }

  function decide(ticket, accept, decisionId) {
    const request = pending;
    if (!token(ticket) || !request || request.ticket !== ticket || typeof accept !== 'boolean') return expired();
    const sourceCalendar = agenda;
    pending = agenda = reminder = null;
    const changed = request.selection ? staleSlot : expired;
    const valid = () => {
      if (!live() || plannedTime(request.due, request.effective, request.eventAt) !== request.when) return false;
      const at = now();
      return at >= request.at && at < request.expires;
    };
    try {
      if (!valid()) return changed();
      if (!accept) return reply(request.action ? '已放弃本次更改。' : '已取消这次预览，没有创建提醒。');
      if (request.selection && sourceCalendar?.valid(request.selection) !== true) return staleSlot();
      const result = db.transaction(() => runCommand(() => {
        if (!valid()) return changed();
        if (request.action) return change(request, valid, decisionId);
        if (schedule(request.due) !== request.effective) return request.selection ? quietSlot() : expired();
        const found = duplicate(request);
        if (found) return existing(found);
        // BEGIN IMMEDIATE can wait. Recheck after the lock and duplicate read,
        // immediately before our own insert changes the reminder snapshot.
        if (request.selection && sourceCalendar.valid(request.selection) !== true) return staleSlot();
        if (!valid()) return changed();
        const source = digest([marker, principal, session, request.turnId]);
        const saved = tasks.create({
          owner: principal, target_session: session, goal: request.goal, source_event_id: source,
          authorization: { explicit: true, granted_by: 'user', source: marker, scope: 'this_item' },
          next_check_at: request.due, event_at: request.eventAt,
        });
        if (!saved.created) return expired();
        const item = tasks.get(saved.commitment.id);
        if (!visible(item) || item.status !== 'active' || item.source_event_id !== source || item.recurrence ||
            item.authorization?.source !== marker || !item.authorization.explicit || item.authorization.revoked ||
            item.goal !== request.goal || item.next_check_at !== request.effective ||
            item.requested_next_check_at !== request.due || item.event_at !== request.eventAt || schedule(request.due) !== request.effective ||
            !valid()) throw new Error('reminder changed');
        if (!request.selection) remember(item, now(), request.afternoon);
        const savedText = request.selection ? '已创建空档起点的一次性提醒，未预约日历。' : '已创建一次性委托。';
        return reply(savedText + (request.eventAt ? request.when + '。将' : '计划在本机时间 ' + reminderTime(item.next_check_at)) +
          ' 通过 QQ 私聊提醒你，也可以在 QQ 发送“查询委托 ' + item.id + '”。', [taskCard(item)]);
      }));
      invalidate();
      return live() ? result : clear();
    } catch {
      reminder = null;
      if (request.action) return reply('未能核实更改，请先查看“我的委托”。');
      return reply('未能核实保存结果，请先查看“我的委托”，避免重复创建。');
    }
  }
  // The mobile channel may only propose an edit to the reminder just
  // confirmed on this page. It never chooses an id, supplies a new goal,
  // or invokes another action. Approval is a separate, receipt-bound turn.
  function previewReminderChange(text, id, turnId) {
    if (!reminder?.id || reminder.id !== id || pending || !token(turnId) || turns.has(turnId)) return null;
    const ref = reminder;
    const request = dialogReminder(text.trim(), ref.day, ref.afternoon);
    if (!['cancel', 'complete', 'adjust', 'advance'].includes(request?.op)) return null;
    const at = now();
    if (!live() || !currentReminder(ref, at)) return false;
    turns.add(turnId);
    const result = follow(request, ref, turnId, at);
    if (!live() || pending?.reference !== ref || !result.cards[0]?.ticket) {
      pending = null;
      reminder = ref;
      return false;
    }
    return result;
  }

  return { ask, prepareSlot, decide, previewReminderChange, hasReminder: () => !!reminder?.id && !pending };
}
