// 轻量提醒存储。只存元数据，到点由桥接直接发送预先写好的话。
//
// 设计边界：
// - 工具接受带时区的 ISO 或毫秒时间戳。控制台另支持上海时间的今天、明天和日历输入。
// - 默认只允许主人私聊与家人群（由桥接的 allowedKeys 控制），避免在陌生群变成定时闹钟。
// - 文件损坏时抛出错误，调用方降级为只读，绝不把损坏文件覆盖成空库。

import fs from 'node:fs';
import { atomicWriteJson } from '../../runtime/kernel/state-file.js';
import crypto from 'node:crypto';

const MAX_TEXT = 300;
const MAX_NOTE = 80;
const MAX_ACTIVE = 100;
const MAX_AHEAD_MS = 120 * 24 * 3600 * 1000;
const MAX_PAST_MS = 60 * 1000;

// JavaScript can normalize e.g. a non-leap February 29 into March 1.
// Keep offset-free calendar input exclusive to the Shanghai console form.
function calendarInput(value, fromPanel) {
  if (typeof value !== 'string') return value;
  const raw = value.trim();
  if (fromPanel && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(raw)) return raw.replace(' ', 'T') + ':00+08:00';
  return raw;
}

function parseZonedInstant(raw) {
  if (!/^\d{4}-\d\d-\d\d[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.test(raw)) return NaN;
  const day = raw.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(raw.replace(' ', 'T'));
}

function shanghaiDay(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function dueTime(value, now, fromPanel) {
  const input = calendarInput(value, fromPanel);
  if (typeof input === 'number') return Math.round(input);
  if (typeof input !== 'string') return NaN;
  if (/^\d{13}$/.test(input)) return Number(input);
  const relative = fromPanel && /^(今天|明天)\s*(\d{1,2})[:：](\d{2})$/.exec(input);
  if (!relative) return parseZonedInstant(input);
  const date = shanghaiDay(now + (relative[1] === '明天' ? 86400000 : 0));
  return parseZonedInstant(date + 'T' + relative[2].padStart(2, '0') + ':' + relative[3] + ':00+08:00');
}

function cleanText(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const key = String(raw.key || '').trim();
  const text = cleanText(raw.text, MAX_TEXT);
  if (typeof raw.text !== 'string' || (typeof raw.dueAt !== 'number' &&
      (typeof raw.dueAt !== 'string' || !raw.dueAt.trim()))) return null;
  if (raw.status !== undefined && !['pending', 'sent', 'failed', 'cancelled'].includes(raw.status)) return null;
  if (raw.unconfirmedAt != null && (!Number.isSafeInteger(raw.unconfirmedAt) || raw.unconfirmedAt < 1)) return null;
  if (raw.outboxAt != null && (!Number.isSafeInteger(raw.outboxAt) || raw.outboxAt < 1)) return null;
  if (raw.outboxAttemptId !== undefined && (!raw.outboxAt || typeof raw.outboxAttemptId !== 'string'
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(raw.outboxAttemptId))) return null;
  const dueAt = Number(raw.dueAt);
  if (!id || !/^(group|private):\d+$/.test(key) || !text || !Number.isFinite(dueAt)) return null;
  return {
    id,
    key,
    text,
    dueAt,
    createdAt: Number(raw.createdAt) || Date.now(),
    createdBy: String(raw.createdBy || ''),
    note: cleanText(raw.note, MAX_NOTE),
    status: raw.status ?? 'pending',
    ...(raw.unconfirmedAt ? { unconfirmedAt: raw.unconfirmedAt } : {}),
    ...(raw.outboxAt ? { outboxAt: raw.outboxAt } : {}),
    ...(raw.outboxAttemptId ? { outboxAttemptId: raw.outboxAttemptId } : {}),
    attempts: Number(raw.attempts) || 0,
    lastAttemptAt: Number(raw.lastAttemptAt) || 0
  };
}

export function loadReminderStore(file) {
  let contents;
  try { contents = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { reminders: [] };
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(contents.replace(/^\uFEFF/, '')); }
  catch { throw new Error('提醒文件不是有效的 JSON'); }
  if (!parsed || !Array.isArray(parsed.reminders)) throw new Error('提醒文件结构不是 { reminders: [] }');
  const reminders = parsed.reminders.map(normalizeItem);
  // Never silently drop a malformed row or turn an unknown terminal state into a new send.
  if (reminders.some(item => !item) || new Set(reminders.map(item => item.id)).size !== reminders.length) {
    throw new Error('提醒记录损坏、状态未知或标识重复，拒绝加载和回写');
  }
  return { reminders };
}

export function saveReminderStore(file, store) {
  atomicWriteJson(file, store);
}

export function addReminder(store, { key, text, dueAt, note, createdBy }, now = Date.now(), options = {}) {
  const cleanKey = String(key || '').trim();
  if (!/^(group|private):\d+$/.test(cleanKey)) throw new Error('key 格式应为 group:群号 或 private:QQ号');
  const clean = typeof text === 'string' ? cleanText(text, MAX_TEXT) : '';
  if (!clean) throw new Error('提醒内容不能为空');
  const due = dueTime(dueAt, now, options.fromPanel);
  if (!Number.isFinite(due)) throw new Error('dueAt 必须是带时区的 ISO 时间或毫秒时间戳');
  if (due < now - MAX_PAST_MS) throw new Error('提醒时间已经过去了');
  if (due > now + MAX_AHEAD_MS) throw new Error('提醒时间不能超过 120 天');
  const duplicate = store.reminders.find(row => row.status === 'pending' && row.key === cleanKey
    && row.text === clean && row.dueAt === due);
  if (duplicate) return { ...duplicate, duplicate: true };
  const maxActive = Math.max(1, Math.min(1000, Math.floor(Number(options.maxActive) || MAX_ACTIVE)));
  const maxPerDay = Math.max(1, Math.min(50, Math.floor(Number(options.maxPerDay) || 5)));
  if (store.reminders.filter(row => row.status === 'pending').length >= maxActive) {
    throw Object.assign(new Error('待发送提醒已达上限（' + maxActive + ' 条）'), { code: 'active-limit' });
  }
  const day = shanghaiDay(now);
  if (store.reminders.filter(row => row.key === cleanKey && shanghaiDay(row.createdAt) === day).length >= maxPerDay) {
    throw Object.assign(new Error('今天该会话的提醒名额已用完（最多 ' + maxPerDay + ' 条）'), { code: 'daily-limit' });
  }
  const item = {
    id: `rm-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    key: cleanKey,
    text: clean,
    dueAt: due,
    createdAt: now,
    createdBy: String(createdBy || ''),
    note: cleanText(note, MAX_NOTE),
    status: 'pending',
    attempts: 0,
    lastAttemptAt: 0
  };
  store.reminders.push(item);
  // 保留最近的已结束项，避免文件无限增长
  const finished = store.reminders.filter((x) => x.status !== 'pending');
  if (finished.length > 200) {
    const drop = new Set(finished.sort((a, b) => a.createdAt - b.createdAt).slice(0, finished.length - 200).map((x) => x.id));
    store.reminders = store.reminders.filter((x) => !drop.has(x.id));
  }
  return item;
}

export function listReminders(store, key, now = Date.now()) {
  return store.reminders
    .filter((item) => item.key === key && item.status === 'pending')
    .sort((a, b) => a.dueAt - b.dueAt)
    .map((item, index) => {
      const dueText = new Date(item.dueAt).toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        hourCycle: 'h23', timeZone: 'Asia/Shanghai'
      });
      const remainingMs = item.dueAt - now;
      const minutes = Math.ceil(Math.abs(remainingMs) / 60000);
      const remainingText = remainingMs > 0 ? minutes + ' 分钟后' : '已逾期 ' + minutes + ' 分钟';
      return { ...item, number: index + 1, dueText, remainingMs, remainingText, overdue: remainingMs <= 0 };
    });
}

export function cancelReminder(store, key, id, now = Date.now()) {
  if (typeof id !== 'string' || !id.trim()) return null;
  const item = store.reminders.find((x) => x.id === id && x.key === key && x.status === 'pending');
  if (!item) return null;
  item.status = 'cancelled';
  item.lastAttemptAt = now;
  return item;
}

export function dueReminders(store, now = Date.now(), limit = 5) {
  return store.reminders
    .filter((item) => item.status === 'pending' && !item.unconfirmedAt && item.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt)
    .slice(0, Math.max(1, limit));
}
