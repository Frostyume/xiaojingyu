// A plan is frozen before the QQ challenge. Only the requesting desktop
// may inspect it and decide once. No QQ proposal, code or fake receipt is made.
import { createHash, randomBytes } from 'node:crypto';
import { activeStepPlan, validGoalSteps } from './goal-steps.js';
import { desktopDailyGoal } from './schedule-receipt.js';

const lifetime = 120000;
const token = bytes => randomBytes(bytes).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = (...fields) => hash(JSON.stringify(fields));
const time = at => Number.isSafeInteger(at) && at > 0 && at <= 253402300799999;
const denied = Object.freeze({ state: 'denied' });
const grantPrefix = '已授权此 DSH 页面确认一次项目跟进';
const revoked = '已撤销项目跟进授权。已经建立的委托仍按原计划执行。';
const unmatched = '没有匹配的项目跟进申请，或操作已过期。请在自己的 DSH 页面重新申请。';
export const TRACK_SOURCE = 'dsh_weekly_confirmed';
export const trackReply = payload => !!payload && (Object.hasOwn(payload, 'trackGrant') ||
  (typeof payload.text === 'string' && (payload.text.startsWith(grantPrefix) || payload.text.startsWith('已撤销项目跟进授权'))));

// Trust neither a source label nor a clone of a previously approved input.
const creating = new WeakMap();
export function consumeTrack(input, db) {
  return !!db && creating.get(input) === db && creating.delete(input);
}

function firstTime(plan, now) {
  const day = new Date(now);
  const [hour, minute] = plan.time.split(':').map(Number);
  day.setDate(day.getDate() + (plan.weekday - day.getDay() + 7) % 7);
  day.setHours(hour, minute, 0, 0);
  if (day.getTime() <= now) day.setDate(day.getDate() + 7);
  if (day.getDay() !== plan.weekday % 7 || day.getHours() !== hour || day.getMinutes() !== minute) return null;
  return day.getTime();
}

const planKey = ({ goal, acceptance, steps, weekday, time, count }) =>
  digest(goal, acceptance, steps, weekday, time, count);

function safePlan(plan, validate) {
  return validate(plan) && desktopDailyGoal(plan.goal) && desktopDailyGoal(plan.acceptance) &&
    validGoalSteps(plan.steps) && plan.steps.every(desktopDailyGoal);
}

function alreadyTracking(tasks, entry, except) {
  return activeStepPlan(tasks, entry.account, entry.session, { ...entry.plan, first: entry.first }, except);
}

function register(db, tasks, g, eventId, approval) {
  const { goal, acceptance, steps, count } = g.plan;
  const input = Object.freeze({
    owner: g.account, target_session: g.session, source_event_id: eventId,
    goal, acceptance_condition: acceptance, steps, next_check_at: g.first,
    authorization: Object.freeze({ explicit: true, granted_by: 'user', scope: 'this_item', source: TRACK_SOURCE }),
    recurrence: Object.freeze({ kind: 'weekly', count, approval }),
    notification_budget: Object.freeze({ explicitReminders: count }),
  });
  creating.set(input, db);
  try {
    const { created, commitment, job } = tasks.create(input);
    if (created !== true || creating.has(input) || job?.state !== 'pending' || job.existed ||
        !/^c_[a-f0-9]{16}$/.test(commitment?.id) || commitment.authorization.source !== TRACK_SOURCE ||
        commitment.source_event_id !== eventId || commitment.recurrence.approval !== approval) {
      throw new Error('项目跟进登记失败');
    }
    return { commitment, job };
  } finally { creating.delete(input); }
}

export function createTrackWorkspace({ db, tasks, owner, target, allowed, now, formatTime, runCommand,
  invalidate, validTrackPlan, validRequest }) {
  let pending, grant, revocation, previousTime;
  const current = () => pending || grant || revocation;
  function reset() { pending = grant = revocation = previousTime = undefined; }
  function observeOwner(principal) {
    if (current() && current().account !== principal) reset();
  }
  function expire() {
    try {
      const account = allowed() === true && owner();
      const session = account && target(), at = now();
      if (!/^owner:[1-9]\d*$/.test(account) || session !== 'private:' + account.slice(6) ||
          !time(at) || at < previousTime) { reset(); return null; }
      observeOwner(account);
      const entry = current();
      if (entry && (at >= entry.until || (entry.plan && (at >= entry.first ||
          formatTime(entry.first) !== entry.firstText || firstTime(entry.plan, at) !== entry.first)))) reset();
      previousTime = at;
      return { account, session, at };
    } catch { reset(); return null; }
  }
  const live = entry => !!entry && !!expire() && current() === entry;

  function consent(input, stamp, messageId) {
    const context = expire(), entry = current();
    if (!context || !time(stamp) || stamp > context.at || context.at - stamp >= lifetime ||
        (entry && Math.floor(stamp / 1000) < Math.floor(entry.at / 1000)) ||
        !(typeof messageId === 'string' || Number.isSafeInteger(messageId)) ||
        !/^[^\s\p{C}]+$/u.test(String(messageId)) || /^-?0+$/.test(String(messageId))) return { text: unmatched };
    const marker = 'commitment-reply:' + hash(context.session + '/' + messageId);
    const id = token(32);
    if (input === '撤销项目跟进') {
      reset();
      revocation = { ...context, marker, text: revoked, id, until: stamp + lifetime };
      return { text: revoked, id };
    }
    if (!pending || pending !== entry || input !== '授权项目跟进 ' + entry.code || !live(entry)) return { text: unmatched };
    const until = Math.min(context.at + lifetime, entry.first);
    const text = grantPrefix + '。请在 2 分钟内且首次计划前核对并决定。' +
      entry.plan.steps.length + ' 步，首次计划 ' + entry.firstText + '，每周提醒，最多 ' + entry.plan.count +
      ' 次。仅在确认后建立，静默时段顺延。发送“撤销项目跟进”可收回权限。';
    return { text, id, committed() {
      if (pending !== entry || !live(entry) || now() >= until) return;
      grant = { ...entry, ...context, marker, text, id, until, ticket: token(16), shown: false };
      pending = undefined;
    } };
  }
  function delivery(item) {
    const entry = grant || revocation;
    const p = item?.payload;
    return live(entry) && !entry.used && item.kind === 'commitment-reply' &&
      item.key === entry.session && item.dedupeKey === entry.marker && time(item.createdAt) &&
      item.createdAt >= entry.at && item.createdAt <= now() && !item.receiptConflict &&
      Object.keys(p).sort().join(',') === 'owner,text,trackGrant,type' && p.type === 'command_reply' &&
      p.owner === entry.account && p.trackGrant === entry.id && p.text === entry.text;
  }

  function decide(g, { id, turn, accept }, scoped) {
    if (!g.shown || g.used || id !== g.ticket) return { state: 'stale' };
    g.used = true;
    const eventId = digest(TRACK_SOURCE, g.id, g.peer, g.ticket, turn, accept);
    const approval = digest(g.id, g.fingerprint, g.first).slice(0, 18);
    try {
      const result = db.transaction(() => runCommand(() => {
        // Recheck after BEGIN IMMEDIATE, before writing, and after the final
        // readback. Any late loss of the grant must roll back the whole job.
        const valid = () => live(g) && scoped() && g.fingerprint === planKey(g.plan) && safePlan(g.plan, validTrackPlan);
        if (!valid()) return denied;
        if (accept && alreadyTracking(tasks, g)) return { state: 'duplicate' };
        const created = accept ? register(db, tasks, g, eventId, approval) : null;
        const taskId = created?.commitment.id ?? '';
        const key = 'whale-track:' + approval;
        const audit = JSON.stringify({ source: TRACK_SOURCE, eventId, taskId, accept,
          plan: g.fingerprint, grant: digest(g.id, g.marker), first: g.first, decidedAt: now() });
        if (db.run('INSERT INTO meta(key,value) VALUES(?,?)', key, audit).changes !== 1 ||
            db.get('SELECT value FROM meta WHERE key=?', key)?.value !== audit) throw new Error('项目跟进确认异常');
        if (created) {
          const stored = tasks.get(taskId), view = tasks.goalStepView(stored);
          if (JSON.stringify(stored) !== JSON.stringify(created.commitment) || !view || view.invalid ||
              !db.get("SELECT 1 FROM jobs WHERE id=? AND type='commitment.check' AND job_key=? AND state='pending' AND run_after=?",
                created.job.id, taskId, stored.next_check_at) || alreadyTracking(tasks, g, taskId)) {
            throw new Error('项目跟进排程异常');
          }
        }
        if (!valid()) throw new Error('项目跟进授权失效');
        return { state: 'decided', id, accept, taskId };
      }));
      if (result.state === 'decided' && accept) invalidate();
      return result;
    } finally { if (grant === g) reset(); }
  }

  function execute(peer, body, deadline, ownsLock) {
    try {
      const context = expire();
      const scoped = () => time(deadline) && now() < deadline && ownsLock() === true;
      if (!context || typeof peer !== 'string' || !peer || !scoped()) return denied;
      if (!validRequest(body, true) || !['trackConnect', 'trackDecide', 'trackRead', 'trackClose'].includes(body.op)) return { state: 'invalid' };
      const entry = pending || grant;
      if (body.op === 'trackClose') {
        if (entry?.peer === peer) reset();
        return { state: 'closed' };
      }
      if (entry && entry.peer !== peer) return body.op === 'trackConnect' ? { state: 'busy' } : denied;
      if (body.op === 'trackConnect') {
        if (!safePlan(body.plan, validTrackPlan)) return { state: 'invalid' };
        const fingerprint = planKey(body.plan);
        if (entry && entry.fingerprint !== fingerprint) return { state: 'busy' };
        if (!entry) {
          const plan = Object.freeze({ ...body.plan, steps: Object.freeze([...body.plan.steps]) });
          const first = firstTime(plan, context.at);
          if (!time(first)) return { state: 'invalid' };
          const firstText = formatTime(first);
          if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(firstText) || firstText.slice(11) !== plan.time ||
              new Date(firstText.replace(' ', 'T') + ':00').getTime() !== first) return { state: 'invalid' };
          const request = { ...context, plan, first, firstText, fingerprint, peer, code: token(6),
            until: Math.min(first, context.at + lifetime) };
          if (alreadyTracking(tasks, request)) return { state: 'duplicate' };
          if (!scoped()) return denied;
          revocation = undefined;
          pending = request;
        }
      }
      if (pending && body.op !== 'trackDecide' && live(pending)) {
        return { state: 'pending', code: pending.code, until: pending.until };
      }
      const g = grant;
      if (!g || g.used || !live(g) || !scoped()) return denied;
      if (body.op === 'trackDecide') return decide(g, body, scoped);
      if (body.op !== 'trackRead') return { state: 'busy' };
      g.shown = true;
      return { state: 'ready', id: g.ticket, plan: structuredClone(g.plan), first: g.firstText, until: g.until };
    } catch { reset(); return denied; }
  }
  return { execute, consent, delivery, reset, observeOwner, expire };
}
