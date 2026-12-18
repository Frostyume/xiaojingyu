import { validGoalSteps } from './goal-steps.js';
import { createHash } from 'node:crypto';
import { hashActionArgs, PENDING_ACTION_TTL_MS } from '../control/control-tiers.js';
import { WATCH_KIND, validWatchPlan } from './project-watch.js';
import { DIGEST_KIND, validDigestPlan } from './today-digest.js';
import { matchesDigestProposal } from './owner-digest.js';
import { privateProposalInput } from './proposal-input.js';

const positive = n => Number.isSafeInteger(n) && n > 0;
const prefix = 'commitment-reply:';
const issued = new WeakMap();
export const scheduleRoute = plan => plan?.kind === DIGEST_KIND ? 'whale/commitments/today-digest' :
  plan?.kind === WATCH_KIND ? 'whale/commitments/github' : plan?.kind === 'weekly' ? 'whale/commitments/weekly' : 'whale/commitments/daily';

export function validSchedulePlan(plan, time) {
  if (typeof plan?.eventId !== 'string' || !/^[a-f0-9]{64}$/.test(plan.eventId)) return false;
  if (plan.steps !== undefined && (plan.kind !== 'weekly' || !validGoalSteps(plan.steps))) return false;
  if (plan?.kind === DIGEST_KIND) return validDigestPlan(plan, time);
  if (plan?.kind === WATCH_KIND) return validWatchPlan(plan);
  const weekly = plan?.kind === 'weekly';
  if (weekly ? plan.version !== 2 || typeof plan.acceptance !== 'string' || !plan.acceptance.trim() || plan.acceptance.length > 120
    : plan?.version !== 1 || plan.kind !== undefined || plan.acceptance !== undefined) return false;
  return typeof plan.goal === 'string' && plan.goal.length > 0 && plan.goal.length <= 200 &&
    Number.isSafeInteger(plan.first) && plan.first > 0 && Number.isInteger(plan.count) &&
    plan.count >= 2 && plan.count <= (weekly ? 26 : 31);
}

export const validApprovalId = id => typeof id === 'string' && /^[a-f0-9]{18}$/.test(id);
export const validApprovalCode = code => typeof code === 'string' && /^\d{6}$/.test(code);

export function scheduleProposalText(plan, code, formatTime) {
  const decision = '“确认委托 ' + code + '”或“拒绝委托 ' + code + '”。';
  if (plan.kind === WATCH_KIND) {
    return '项目关注待确认，仅在你的 QQ 私聊提醒。\n' + plan.goal +
      '，当前 ' + plan.watch.value + '（' + formatTime(plan.watch.at) + ' 同步）。\n截止 ' +
      formatTime(plan.first) + '，最多 ' + plan.count + ' 次。仅比较已有同步的计数，不额外访问仓库，不调用模型。' +
      '无变化不打扰，静默时段顺延，过期不补发。\n请在 10 分钟内且截止前回复' + decision;
  }
  if (plan.kind === 'weekly') {
    return '长期目标待确认，仅在你的 QQ 私聊每周跟进。\n' + plan.goal + '\n验收条件 ' + plan.acceptance +
      (plan.steps ? '\n按顺序验收，全部通过后由你另行确认完成。\n' +
        plan.steps.map((title, i) => (i + 1) + '. ' + title).join('\n') : '') +
      '\n首次计划 ' + formatTime(plan.first) + '，每周' + '日一二三四五六'[new Date(plan.first).getDay()] + '，最多 ' + plan.count +
      ' 次。静默时段顺延，错过多周只补一次。由你确认达成。\n请在 10 分钟内且首次计划前回复' + decision;
  }
  if (plan.kind !== undefined || plan.version !== 1) return null;
  return '每日委托待确认，仅发到你的 QQ 私聊。\n' + plan.goal + '\n首次计划 ' + formatTime(plan.first) +
    '，之后每天同一时间，最多 ' + plan.count + ' 次。静默时段顺延，错过多天只补一次。\n请在 10 分钟内且首次计划前回复' + decision;
}

function current(pending, at) {
  const { owner, session, plan, scope } = pending?.body ?? {};
  const route = scheduleRoute(plan);
  return positive(at) && /^owner:[1-9]\d*$/.test(owner) && session === 'private:' + owner.slice(6) &&
    pending.status === 'pending' && validApprovalId(pending.id) && validApprovalCode(pending.code) &&
    positive(pending.createdAt) && pending.createdAt <= at && pending.expiresAt === pending.createdAt + PENDING_ACTION_TTL_MS &&
    pending.expiresAt > at && validSchedulePlan(plan, at) && plan.first > at && pending.route === route &&
    scope === hashActionArgs({ owner, session, route }) && pending.argsHash === hashActionArgs(pending.body);
}

// An informational list may carry exactly one approval id. Only the original
// private reply for the requesting event, with the entire plan, can authorize it.
export function matchesScheduleProposal(item, pending, formatTime) {
  try {
    const p = item?.payload;
    if (!current(pending, item?.createdAt) || pending.body.plan.kind === DIGEST_KIND) return false;
    const { plan, owner, session } = pending.body;
    return positive(item.id) && !item.receiptConflict && ['sending', 'sent'].includes(item.state) &&
      item.kind === 'commitment-reply' && item.key === session && item.dedupeKey === prefix + plan.eventId &&
      p?.owner === owner && p.type === 'command_reply' && Object.keys(p).sort().join(',') === 'approvals,owner,text,type' &&
      Array.isArray(p.approvals) && p.approvals.length === 1 && p.approvals[0] === pending.id &&
      typeof p.text === 'string' && p.text === scheduleProposalText(plan, pending.code, formatTime);
  } catch { return false; }
}

function delivered({ pending, outbox, at, formatTime }) {
  try {
    if (!current(pending, at)) return null;
    const { plan } = pending.body;
    const item = outbox.findByDedupe(prefix + plan.eventId);
    const matches = plan.kind === DIGEST_KIND ? matchesDigestProposal : matchesScheduleProposal;
    const id = item?.result?.message_id;
    if (!matches(item, pending, formatTime) || item.state !== 'sent' || item.receiptConflict ||
        !positive(item.sentAt) || item.sentAt < item.createdAt || item.sentAt > at || item.sentAt !== item.updatedAt ||
        !(typeof id === 'string' || Number.isSafeInteger(id)) || !/^-?[1-9]\d*$/.test(String(id))) return null;
    return item;
  } catch { return null; }
}

export function proposalDelivered(options) {
  return !!options && !!delivered(options);
}

// A desktop decision must show the exact, complete daily goal. Never approve
// a redacted, truncated or normalized substitute for the QQ original.
export function desktopDailyGoal(goal) {
  if (typeof goal !== 'string' || !goal || goal.length > 200 || goal.trim() !== goal ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(goal)) return false;
  if (privateProposalInput(goal, true)) return false;
  const plain = goal.normalize('NFKC');
  const compact = plain.replace(/\s/gu, '');
  if (/\p{Nd}{6}|\[CQ:|(?:password|passwd|passphrase|api[_-]?key|access[_-]?key|token|secret|authorization|cookie|otp|sessionid)["']?[:=].|-----begin.*privatekey/iu.test(compact) ||
      /bearer\s+[a-z0-9_./+=-]+|(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}/iu.test(plain) ||
      /[a-z][a-z0-9+.-]*:\/\/[^/\s]*@|[?&](?:key|code|sig|signature|auth)=/iu.test(compact)) return false;
  const words = compact.replace(/[\p{P}\p{S}]/gu, '');
  if (/授权|撤权|审批|口令|验证码|短回执|密码|密钥|令牌|私钥|助记词|凭据/u.test(words)) return false;
  return !/(?:确认|拒绝|同意|取消)(?:委托|开关|复现|读网页|构建查询|每日项目论文)|(?:验收|提交|退回)步骤|撤销(?:任务台|对话|应用台|邮件|阅读清单)/u.test(words);
}

// This is only a snapshot for the internal approval store. Its hash is not
// a credential. Only a proof issued by that store can be used for a decision.
export function desktopDailyReceipt({ pending, outbox, db, at, formatTime }) {
  try {
    const plan = pending.body.plan;
    if (outbox.db !== db || plan.version !== 1 || !desktopDailyGoal(plan.goal) ||
        Object.keys(plan).sort().join(',') !== 'count,eventId,first,goal,version' ||
        Object.keys(pending.body).sort().join(',') !== 'owner,plan,scope,session') return null;
    const item = delivered({ pending, outbox, at, formatTime });
    if (!item) return null;
    const first = formatTime(plan.first);
    if (typeof first !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(first) ||
        new Date(first.replace(' ', 'T') + ':00').getTime() !== plan.first) return null;
    const fingerprint = createHash('sha256').update(JSON.stringify([pending, item, first])).digest('hex');
    return { first, fingerprint, expiresAt: Math.min(pending.expiresAt, plan.first) };
  } catch { return null; }
}

export function scheduleReceipt({ pending, outbox, reference, eventId, messageId, at, formatTime }) {
  const plan = pending?.body?.plan;
  if (!plan || plan.kind === DIGEST_KIND || !positive(reference) || reference > at || eventId === plan.eventId ||
      !(Number.isSafeInteger(messageId) || typeof messageId === 'string') ||
      !/^[^\s\p{C}]+$/u.test(String(messageId)) || /^-?0+$/.test(String(messageId)) ||
      eventId !== createHash('sha256').update(pending.body.session + '/' + messageId).digest('hex')) return null;
  const item = delivered({ pending, outbox, at, formatTime });
  if (!item || reference <= item.sentAt || String(messageId) === String(item.result.message_id)) return null;
  const receipt = Object.freeze({ messageId: item.result.message_id, sentAt: item.sentAt, reference });
  issued.set(receipt, { outbox, formatTime, eventId, at, id: item.id, created: item.createdAt,
    approval: pending.id, code: pending.code, hash: pending.argsHash });
  return receipt;
}

// Re-read inside the settlement transaction. A restart can issue a fresh proof
// from durable records, without persisting or accepting a caller-supplied copy.
export function verifyScheduleReceipt(receipt, pending, eventId, at, db) {
  const proof = issued.get(receipt);
  if (!proof || proof.outbox.db !== db || proof.eventId !== eventId || proof.at > at ||
      proof.approval !== pending.id || proof.code !== pending.code || proof.hash !== pending.argsHash) return false;
  const item = delivered({ pending, outbox: proof.outbox, at, formatTime: proof.formatTime });
  return !!item && item.id === proof.id && item.createdAt === proof.created && item.sentAt === receipt.sentAt &&
    item.result.message_id === receipt.messageId && receipt.sentAt < receipt.reference && receipt.reference <= at;
}
