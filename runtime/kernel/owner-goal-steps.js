import { createHash } from 'node:crypto';
import { validGoalSteps, stepAvailable, privateGoalStep, pendingStepRevision, lastGoalStepAt } from './goal-steps.js';

const placeholder = '请在主人私聊重新查询分步目标。';
const unavailable = '当前不能处理步骤，请检查主人私聊、委托权限和消息存储。';
const stale = '消息时间或编号无法核实，或与上次操作过近。请稍等 1 秒再另发新消息。';
const changed = '步骤或短回执已变化，请重新发送“查询委托 编号”核对。';
const invalid = '无法核对步骤记录，未执行操作。';
const lifetime = 5 * 60000;
const matchingPreview = " FROM outbox WHERE key=? AND kind='commitment-reply' AND " +
  "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.goalStep.tag')=? ELSE 0 END ";
const labels = { pending: '待提交', review: '待验收', returned: '已退回', accepted: '已通过' };
const headings = { start: '已确认长期目标。', submit: '已提交步骤证据，等待你验收。', accept: '步骤已通过验收。', return: '已退回步骤，请按意见重新提交。', query: '' };
const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const message = id => (Number.isSafeInteger(id) || typeof id === 'string') &&
  /^[^\s\p{C}]+$/u.test(String(id)) && !/^-?0+$/.test(String(id));
const clean = value => value.replaceAll('[', '［').replaceAll(']', '］');

export const stepPlanHelp = '例如“长期目标 复现论文，验收 表格一致，步骤 准备数据；复现实验；核对表格，每周五 18:00 共 6 次”。可选 2–5 步，用分号分隔，每步 1–40 字。';
const help = '按顺序发“提交步骤 编号 第1步 证据”，收到短回执后另发“验收步骤 编号 第1步 短回执”或“退回步骤 编号 第1步 短回执 意见”。证据和意见各 1–200 字。发“查询委托 编号”核对。全部通过后仍需另发“完成委托 编号”。';

export function parseGoalSteps(raw) {
  if (raw == null) return undefined;
  const steps = raw.split(/[；;]/).map(s => s.trim());
  return validGoalSteps(steps) ? steps : null;
}

// Routing only. A malformed command must not forward an evidence note or
// revision token to an unrelated pending question or ordinary model turn.
export function goalStepCommand(text) {
  if (typeof text !== 'string') return false;
  const plain = text.normalize('NFKC').replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '');
  return /^(?:提交|验收|退回)步骤\s/.test(text.trim()) ||
    /^(?:(?:提交|验收|退回)步骤(?:$|帮助|编号|[cC_]|第|\p{P})|(?:目标)?步骤帮助$)/u.test(plain) ||
    /短回执[:：]?[a-f0-9]{8}|(?:退回|验收)步骤c_[0-9a-f]{16}第[1-5一二三四五]步[0-9a-f]{8}/i.test(plain);
}
export const goalStepReply = p => !!p && (Object.hasOwn(p, 'goalStep') || p.text === placeholder);

function parse(raw) {
  if (raw.length > 512 || /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(raw)) return null;
  const match = /^(提交|验收|退回)步骤 +(c_[a-f0-9]{16}) +第 *([1-5一二三四五]) *步 +(.+)$/.exec(raw.trim());
  if (!match) return null;
  const [, verb, id, index, text] = match;
  const step = Number(index) || '〇一二三四五'.indexOf(index);
  if (verb === '提交') return text.length <= 200 ? { id, step, action: 'submit', note: text } : null;
  if (verb === '验收') return /^[a-f0-9]{8}$/.test(text) ? { id, step, action: 'accept', revision: text } : null;
  const feedback = /^([a-f0-9]{8}) +(.{1,200})$/.exec(text);
  return feedback ? { id, step, action: 'return', revision: feedback[1], note: feedback[2] } : null;
}

function fresh(reference, messageId, at) {
  return message(messageId) && Number.isSafeInteger(reference) && reference > 0 && reference <= at && at - reference < lifetime;
}

export function createOwnerGoalSteps({ db, outbox, owner, target, mine, tasks, allowed, now, describe }) {
  function preview(task, view, mode) {
    const step = view.accepted + 1;
    const rows = [headings[mode], describe(task), '验收条件 ' + task.acceptance_condition,
      '步骤进度 ' + view.accepted + '/' + view.items.length,
      ...view.items.map((item, i) => '第' + (i + 1) + '步 · ' + labels[item.state] + ' · ' + clean(item.title))];
    let tag = null;
    if (stepAvailable(task, owner(), now())) {
      if (step > view.items.length) {
        rows.push('全部步骤已通过，目标尚未完成。请另发“完成委托 ' + task.id + '”。');
      } else {
        const item = privateGoalStep(task, step);
        if (!item) return null;
        const args = task.id + ' 第' + step + '步';
        if (item.state === 'review') {
          const revision = pendingStepRevision(task);
          if (!revision || revision !== item.revision || !item.note || !['submit', 'query'].includes(mode)) return null;
          const submitted = lastGoalStepAt(task);
          tag = hash([task.owner, task.id, task.source_event_id, step, item.title, submitted, item.note, revision]);
          rows.push('第' + step + '步证据「' + clean(item.note) + '」', '短回执 ' + revision,
            '通过请另发“验收步骤 ' + args + ' ' + revision + '”。',
            '需修改请发“退回步骤 ' + args + ' ' + revision + ' 意见”。');
        } else {
          if (item.state === 'returned') rows.push('退回意见「' + clean(item.feedback) + '」');
          rows.push('下一步请发“提交步骤 ' + args + ' 证据”。');
        }
      }
    } else if (task.status === 'paused') rows.push('目标已暂停。请先发“恢复委托 ' + task.id + '”。');
    const body = rows.filter(Boolean).join('\n');
    return { tag, body, state: hash([task.schedule_version, task.updated_at, body]) };
  }

  const proof = (marker, ref) => hash([owner(), target(), marker, ref.id, ref.mode, ref.at, ref.state, ref.tag]);
  function respond(task, view, mode, payload, eventId) {
    if (!view || view.invalid) return invalid;
    const data = preview(task, view, mode);
    if (!data) return invalid;
    const ref = { id: task.id, mode, at: now(), state: data.state, tag: data.tag };
    payload.goalStep = { ...ref, proof: proof('commitment-reply:' + eventId, ref) };
    return placeholder;
  }

  function envelope(item) {
    const p = item?.payload, ref = p?.goalStep;
    return ref && p.text === placeholder && p.type === 'command_reply' && p.owner === owner() && item.key === target() &&
      item.kind === 'commitment-reply' && /^commitment-reply:[0-9a-f]{64}$/.test(item.dedupeKey) &&
      Object.keys(p).sort().join(',') === 'goalStep,owner,text,type' &&
      Object.keys(ref).sort().join(',') === 'at,id,mode,proof,state,tag' &&
      /^c_[a-f0-9]{16}$/.test(ref.id) && Object.hasOwn(headings, ref.mode) && /^[0-9a-f]{64}$/.test(ref.state) &&
      (ref.tag === null || /^[0-9a-f]{64}$/.test(ref.tag)) &&
      Number.isSafeInteger(ref.at) && ref.at > 0 && Number.isSafeInteger(item.createdAt) && item.createdAt >= ref.at &&
      ref.proof === proof(item.dedupeKey, ref) ? ref : null;
  }

  function delivery(item) {
    const ref = envelope(item), at = now();
    if (!ref || item.createdAt > at || at >= ref.at + lifetime || !allowed()) return null;
    if (ref.tag && db.get('SELECT 1' + matchingPreview +
        "AND id>? AND state IN ('sent','sending','uncertain') LIMIT 1", target(), ref.tag, item.id)) return null;
    const task = tasks.get(ref.id);
    if (!mine(task)) return null;
    const view = tasks.goalStepView(task);
    if (!view || view.invalid) return null;
    const data = preview(task, view, ref.mode);
    return data && data.state === ref.state && data.tag === ref.tag ? data.body : null;
  }

  // A later query never replaces a valid earlier delivery of the same
  // submission. Neither the evidence nor the short token is in the outbox.
  function delivered(task, view, reference, messageId) {
    const tag = preview(task, view, 'query')?.tag;
    if (!tag) return false;
    // Check the gateway identity independently of the receipt window. Even a
    // newer or older query's outgoing message cannot be a fresh owner event.
    if (db.get('SELECT 1' + matchingPreview + "AND state='sent' AND CASE WHEN json_valid(result_json) " +
        "THEN CAST(json_extract(result_json,'$.message_id') AS TEXT)=? ELSE 0 END LIMIT 1", target(), tag, String(messageId))) return false;
    const candidates = db.all('SELECT id' + matchingPreview +
      "AND state='sent' AND sent_at>=? AND sent_at<? AND sent_at=updated_at AND result_json IS NOT NULL " +
      'ORDER BY id DESC LIMIT 32', target(), tag, lastGoalStepAt(task), reference);
    for (const { id } of candidates) {
      const item = outbox.get(id);
      const ref = envelope(item), gateway = item?.result?.message_id;
      if (!ref || ref.id !== task.id || ref.tag !== tag || !['submit', 'query'].includes(ref.mode) ||
          item.state !== 'sent' || item.receiptConflict || !Number.isSafeInteger(item.sentAt) ||
          item.updatedAt !== item.sentAt || item.sentAt < item.createdAt || item.sentAt >= ref.at + lifetime ||
          !message(gateway) || !/^-?[1-9]\d*$/.test(String(gateway))) continue;
      if (String(messageId) === String(gateway)) return false;
      if (reference > item.sentAt) return true;
    }
    return false;
  }

  function command(raw, payload, eventId, reference, messageId) {
    const cmd = parse(raw);
    if (!cmd) return /^(?:目标)?步骤帮助$/.test(raw.trim()) ? stepPlanHelp + '\n' + help : help;
    if (!allowed()) return unavailable;
    const { id, ...input } = cmd;
    const task = tasks.get(id);
    if (!mine(task)) return '找不到这项目标。';
    const view = tasks.goalStepView(task);
    if (!view) return '该委托未设置分步验收。' + stepPlanHelp;
    if (view.invalid) return invalid;
    if (!stepAvailable(task, owner(), now())) return '该目标当前不能处理步骤，请先查询委托状态。';
    if (!fresh(reference, messageId, now()) || reference <= Math.max(lastGoalStepAt(task), task.status_changed_at || 0)) return stale;
    if (input.step !== view.accepted + 1 || !view.items[input.step - 1]) return '请按顺序处理步骤，发“查询委托 ' + id + '”核对。';
    if (input.action !== 'submit') {
      if (pendingStepRevision(task) !== input.revision) return changed;
      if (!delivered(task, view, reference, messageId)) {
        return '无法核实提交回执或操作时间。请先发“查询委托 ' + id + '”，收到后稍等 1 秒再另发新消息。';
      }
    }
    const result = tasks.step(id, { ...input, owner: owner(), eventId, reference });
    if (!result.ok) {
      if (result.reason === 'step_stale') return stale;
      if (result.reason === 'invalid_step') return help;
      return changed;
    }
    return respond(result.commitment, tasks.goalStepView(result.commitment), input.action, payload, eventId);
  }

  function detail(task, payload, eventId, reference, messageId, mode = 'query') {
    const view = tasks.goalStepView(task);
    if (!view) return null;
    if (!allowed()) return unavailable;
    if (mode === 'query' && !fresh(reference, messageId, now())) return stale;
    return respond(task, view, mode, payload, eventId);
  }

  function completionIssue(task, reference, messageId) {
    const view = tasks.goalStepView(task);
    if (!view) return null;
    if (view.invalid) return invalid;
    if (!allowed()) return unavailable;
    if (!fresh(reference, messageId, now()) || reference <= Math.max(lastGoalStepAt(task), task.status_changed_at || 0)) return stale;
    if (!stepAvailable(task, owner(), now())) return '该目标当前不能完成，请先查询委托状态。';
    if (view.accepted < view.items.length) return '还有步骤未通过验收，目标未完成。请发“查询委托 ' + task.id + '”。';
    return null;
  }
  return { command, detail, completionIssue, delivery };
}
