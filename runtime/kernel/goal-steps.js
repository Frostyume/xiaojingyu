import { createHash, randomBytes } from 'node:crypto';

export const STEP_SCHEMA = 'commitment/weekly-steps/v1';
const maxEntries = 128;
const event = id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
const time = n => Number.isSafeInteger(n) && n > 0;
const text = (s, max) => typeof s === 'string' && s.length <= max && !!s.trim() &&
  !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(s);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = Object.freeze({ invalid: true });
const refusal = reason => ({ ok: false, reason });

export function validGoalSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 5) return false;
  const distinct = new Set();
  for (const title of steps) {
    if (!text(title, 40) || /[;；]/.test(title)) return false;
    distinct.add(title.replace(/\s/gu, ''));
  }
  return distinct.size === steps.length;
}

export const hasGoalSteps = task => task?.steps !== undefined || task?.recurrence?.stepCount !== undefined;

// QQ and DSH may request the same weekly plan on different dates. Compare
// the local recurrence anchor, not a quiet-hours deferral or the next job.
export function activeStepPlan(tasks, owner, session, plan, except) {
  if (!plan.steps) return false;
  const first = new Date(plan.first);
  const titles = plan.steps.map(title => title.trim());
  return tasks.list().some(task => {
    if (task.id === except || task.owner !== owner || task.target_session !== session ||
        task.recurrence?.kind !== 'weekly' || task.recurrence.count !== plan.count ||
        !Array.isArray(task.steps?.titles) || task.steps.titles.length !== titles.length ||
        ['done', 'cancelled', 'expired', 'failed'].includes(task.status)) return false;
    const anchor = new Date(task.recurrence.anchor);
    return task.goal === plan.goal && task.acceptance_condition === plan.acceptance &&
      titles.every((title, index) => title === task.steps.titles[index]) &&
      anchor.getDay() === first.getDay() && anchor.getHours() === first.getHours() &&
      anchor.getMinutes() === first.getMinutes();
  });
}

export function goalSteps(titles, entries = []) {
  const names = titles.map(s => s.trim());
  return { titles: names, entries, seal: hash([names, entries]) };
}

// Rebuild the only legal ordered sequence. The log is independent of both
// free-form progress and the short rolling history used for the task list.
function replay(task) {
  const { titles, entries, seal } = task?.steps ?? {};
  if (!validGoalSteps(titles) || !Array.isArray(entries) || entries.length > maxEntries ||
      task.recurrence?.kind !== 'weekly' || task.recurrence.stepCount !== titles.length ||
      !['qq_weekly_confirmed', 'dsh_weekly_confirmed'].includes(task.authorization?.source) || !event(task.source_event_id) ||
      !time(task.created_at) || seal !== hash([titles, entries])) return null;
  const items = titles.map(title => ({ title, state: 'pending', note: null, feedback: null, revision: null }));
  const ids = new Set([task.source_event_id]), revisions = new Set();
  let accepted = 0, at = task.created_at;
  for (const entry of entries) {
    const item = items[accepted];
    if (!item || entry?.step !== accepted + 1 || !event(entry.eventId) || ids.has(entry.eventId) ||
        !time(entry.reference) || !time(entry.at) || entry.reference <= at ||
        entry.reference > entry.at || entry.at - entry.reference >= 300000) return null;
    const { action, revision, note } = entry;
    if (action === 'submit') {
      if (item.state === 'review' || typeof revision !== 'string' || !/^[a-f0-9]{8}$/.test(revision) ||
          revisions.has(revision) || !text(note, 200)) return null;
      revisions.add(revision);
      Object.assign(item, { state: 'review', note, feedback: null, revision });
    } else {
      if (item.state !== 'review' || revision !== item.revision) return null;
      if (action === 'return' && text(note, 200)) {
        Object.assign(item, { state: 'returned', revision: null, feedback: note });
      } else if (action === 'accept' && note === null) {
        Object.assign(item, { state: 'accepted', revision: null });
        accepted++;
      } else return null;
    }
    ids.add(entry.eventId);
    at = entry.at;
  }
  return { accepted, items, ids, revisions, at };
}

export function goalStepView(task) {
  if (!hasGoalSteps(task)) return null;
  const state = replay(task);
  if (!state) return invalid;
  return { accepted: state.accepted, items: state.items.map(({ title, state }) => ({ title, state })) };
}

// The command handler checks the current private owner and persisted view
// before using these helpers. They are never part of the workspace projection.
export const privateGoalStep = (task, step) => Number.isInteger(step) ? replay(task)?.items[step - 1] ?? null : null;
export const lastGoalStepAt = task => replay(task)?.at ?? null;
export function pendingStepRevision(task) {
  const current = replay(task);
  return current?.items[current.accepted]?.revision ?? null;
}

export function stepAvailable(task, owner, now) {
  return !!task && typeof owner === 'string' && task.owner === owner && /^owner:[1-9]\d*$/.test(owner) &&
    task.target_session === 'private:' + owner.slice(6) &&
    task.authorization?.explicit === true && task.authorization.granted_by === 'user' &&
    task.authorization.scope === 'this_item' && !task.authorization.revoked &&
    ['active', 'waiting_user', 'waiting_external'].includes(task.status) &&
    time(now) && time(task.updated_at) && now >= task.updated_at &&
    (task.expires_at === null || (time(task.expires_at) && task.expires_at > now));
}

export function advanceGoalStep(task, { owner, step, action, note, eventId, reference, revision }, now) {
  const state = replay(task);
  if (!state || !stepAvailable(task, owner, now)) return refusal('step_unavailable');
  const submit = action === 'submit';
  if (!event(eventId) || !Number.isInteger(step) || !['submit', 'return', 'accept'].includes(action) ||
      (action === 'accept' ? note != null && note !== '' : !text(note, 200)) ||
      (submit && revision != null)) return refusal('invalid_step');
  if (state.ids.has(eventId) || task.progress?.some(p => p.eventId === eventId)) return refusal('step_duplicate');
  if (!time(reference) || reference <= state.at || reference <= task.status_changed_at ||
      reference > now || now - reference >= 300000) return refusal('step_stale');
  const current = state.items[state.accepted];
  if (!current || step !== state.accepted + 1 || submit === (current.state === 'review')) return refusal('step_order');
  if (!submit && revision !== current.revision) return refusal('step_revision');
  // Keep enough space to submit and accept every remaining step.
  if (action === 'return' && task.steps.entries.length + 1 + 2 * (state.items.length - state.accepted) > maxEntries) {
    return refusal('step_unavailable');
  }
  if (submit) {
    do { revision = randomBytes(4).toString('hex'); } while (state.revisions.has(revision));
  }
  const entry = { step, action, eventId, reference, at: now, revision, note: action === 'accept' ? null : note.trim() };
  return { ok: true, steps: goalSteps(task.steps.titles, [...task.steps.entries, entry]), ...(submit && { revision }) };
}

export function canFinishSteps(task, evidence, now) {
  const state = replay(task), id = evidence?.message_id;
  return state && state.accepted === state.items.length && stepAvailable(task, evidence?.confirmed_by, now) &&
    evidence?.source === 'user_confirmation' && typeof id === 'string' &&
    (event(id) || /^workspace:[a-f0-9]{32}$/.test(id)) && !state.ids.has(id) &&
    !task.progress?.some(p => p.eventId === id);
}

const key = id => 'whale-goal-steps:' + id;
const grant = id => 'whale-goal-approval:' + id;

export function existingSteps(db, id, approval) {
  return !!db.get('SELECT 1 FROM meta WHERE key IN (?, ?)', key(id), grant(approval));
}

// An independent digest detects rollback or removal of the steps, even if
// the latest job was replaced with an otherwise valid unstepped weekly task.
export function checkedGoalStepView(db, task) {
  const view = goalStepView(task);
  if (view?.invalid || !task?.id) return view;
  const row = db.get('SELECT value, length(CAST(value AS BLOB)) AS bytes FROM meta WHERE key=?', key(task.id));
  if (!view) return row ? invalid : null;
  return row?.bytes === 64 && row.value === hash(task) &&
    db.get('SELECT 1 FROM meta WHERE key=? AND value=?', grant(task.recurrence.approval), task.id) ? view : invalid;
}

// Both schedule approval and ordinary commands can already own a transaction.
// The savepoint covers standalone calls as well as those nested writes.
export function persistGoalStepChange(db, previous, task, write) {
  if (!hasGoalSteps(previous) && !hasGoalSteps(task)) return write();
  db.run('SAVEPOINT whale_goal_steps');
  try {
    if (!replay(task)) throw new Error('目标步骤异常');
    if (previous) {
      const count = db.run('UPDATE meta SET value=? WHERE key=? AND value=?', hash(task), key(task.id), hash(previous));
      if (count.changes !== 1) throw new Error('目标步骤已变化');
    } else {
      const inserted = db.run('INSERT INTO meta(key,value) VALUES(?,?),(?,?)',
        key(task.id), hash(task), grant(task.recurrence.approval), task.id);
      if (inserted.changes !== 2) throw new Error('目标步骤登记失败');
    }
    const result = write();
    db.run('RELEASE whale_goal_steps');
    return result;
  } catch (error) {
    db.run('ROLLBACK TO whale_goal_steps');
    db.run('RELEASE whale_goal_steps');
    throw error;
  }
}
