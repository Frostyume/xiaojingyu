// Durable, fixed notification windows. Only the port reads the jobs table.
// The queue remains the single writer for job payloads and scheduling state.
import { createHash } from 'node:crypto';

export const NOTICE_TYPE = 'life.notify';
const MAX_MEMBERS = 64;
const MAX_CHARS = 4000;

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function group(moduleId) {
  return 'life:window:' + moduleId;
}

function sourceKey(moduleId, id) {
  return hash([moduleId, id]);
}

// This checksum detects incomplete/corrupt rows. It cannot authorize delivery.
// Always re-evaluate recipient and module policy at release and at the gateway.
export function verifyWindow(job) {
  const { seal, ...data } = job.payload ?? {};
  const { module, text, noticeId, members, opened, closes } = data;
  if (!Array.isArray(members) || members.length === 0 || members.length > MAX_MEMBERS
      || !Number.isSafeInteger(opened) || !Number.isSafeInteger(closes) || closes <= opened
      || typeof text !== 'string' || !text.trim() || typeof noticeId !== 'string' || !noticeId
      || job.type !== NOTICE_TYPE || job.key !== group(module)
      || job.dedupeKey !== job.key + ':' + sourceKey(module, noticeId)
      || members[0]?.id !== sourceKey(module, noticeId) || hash(data) !== seal) {
    throw new Error('生活通知合并记录不完整，已停止投递');
  }
  return data;
}

function readWindow(row) {
  return verifyWindow({ type: row.type, key: row.job_key, dedupeKey: row.dedupe_key, payload: JSON.parse(row.payload_json) });
}

// Include already claimed or settled jobs. JobQueue.enqueue would otherwise
// turn a finished window back into a pending one during source-job recovery.
export function hasWindowSource(db, moduleId, noticeId) {
  const id = sourceKey(moduleId, noticeId);
  const key = group(moduleId);
  const row = db.get(
    'SELECT type,job_key,dedupe_key,payload_json FROM jobs WHERE type=? AND job_key=? AND (dedupe_key=? OR instr(payload_json,?)>0) LIMIT 1',
    NOTICE_TYPE, key, key + ':' + id, id);
  return Boolean(row && readWindow(row).members.some(member => member.id === id));
}

// Called in the same synchronous BEGIN IMMEDIATE transaction as the cursor
// write. Never append to an expired, running, retried or rescheduled window.
export function appendWindow(port, input, at, duration) {
  const { module, noticeId, recipient, text, count } = input;
  const { db, scheduler } = port;
  if (hasWindowSource(db, module, noticeId)) return null;
  const key = group(module);
  const member = { id: sourceKey(module, noticeId), body: hash(text) };
  const rows = db.all(
    "SELECT type,job_key,dedupe_key,payload_json,run_after FROM jobs WHERE type=? AND job_key=? AND state='pending' " +
    'AND attempts=0 AND run_after>? ORDER BY id DESC', NOTICE_TYPE, key, at);
  let data;
  // After a resume, yesterday's pending content can expire independently.
  // Keep today's updates out of that batch, even before its closing time.
  const localMidnight = new Date(at).setHours(0, 0, 0, 0);
  for (const row of rows) {
    const old = readWindow(row);
    if (old.recipient !== recipient || old.opened < localMidnight || old.opened > at || old.closes !== row.run_after) continue;
    if (module === 'paper' && input.paperSince && old.opened <= input.paperSince) continue;
    const same = old.members.some(item => item.body === member.body);
    const combined = same ? old.text : old.text + '\n\n' + text;
    // A full window starts a new one. Never clip a summary or reorder it
    // into an older window that happens to have more free space.
    if (old.members.length >= MAX_MEMBERS || Array.from(combined).length > MAX_CHARS) break;
    data = { ...old, text: combined, count: old.count + (same ? 0 : count), members: [...old.members, member] };
    break;
  }
  data ??= { module, noticeId, recipient, text, count, opened: at, closes: at + duration, members: [member] };
  const dedupeKey = key + ':' + data.members[0].id;
  const payload = { ...data, seal: hash(data) };
  const result = scheduler.enqueue({ type: NOTICE_TYPE, key, dedupeKey, payload, runAfter: data.closes, maxAttempts: 3 });
  if (!result || result.running) throw new Error('生活通知合并任务入队失败');
  const saved = db.get("SELECT payload_json FROM jobs WHERE dedupe_key=? AND state='pending' AND run_after=?", dedupeKey, data.closes);
  if (saved?.payload_json !== JSON.stringify(payload)) throw new Error('生活通知合并记录未保存');
  return { closes: data.closes, sources: data.members.length };
}
