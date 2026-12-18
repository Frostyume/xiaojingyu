// 主控唤醒信号：任务入队/结果回传时写一个极小的请求文件，由主控会话的后台等待任务消费。
// 纯文件操作；不启动任何进程、不发消息。

import fs from 'node:fs';
import { atomicWriteJson } from '../kernel/state-file.js';
import path from 'node:path';

export function wakeFile(dir) {
  return path.join(dir, 'wake.request.json');
}

export function wakeArchiveFile(dir) {
  return path.join(dir, 'wake.last.json');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function coordinatorInboxFile(dir) {
  return path.join(dir, 'coordinator-inbox.json');
}

/**
 * 主控收件箱：目标为主控的事件**不写** wake.request.json。
 * 桌面插件只消费 wake.request.json（会据此建执行会话），所以把待复核项挡在门外，
 * 旧版插件在内存里也不会替主控开工。
 */
function readInboxSnapshot(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function noteCoordinatorItem(dir, { taskId = '', reason = '', reviewKey = '', now = Date.now() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = coordinatorInboxFile(dir);
  const snapshot = readInboxSnapshot(file);
  const prev = snapshot === null ? { items: [] } : JSON.parse(snapshot);
  if (!Array.isArray(prev?.items) || prev.items.some(item => typeof item?.id !== 'string')) {
    throw new Error('主控收件箱内容不完整，请先核对');
  }
  const items = prev.items;
  const id = String(taskId || '');
  const at = Number(now) || Date.now();
  const text = String(reason || 'task');
  const existing = id ? items.find(item => item.id === id) : null;
  if (reviewKey) {
    if (!id || !/^dev-proposal:[0-9a-f]{64}$/.test(reviewKey) || !/^result:(tested|failed)$/.test(text)) {
      throw new Error('复核凭据无效');
    }
    if (existing?.reviewKey === reviewKey && existing.reason === text) return prev;
  }
  const item = { ...existing, id, reason: text, firstAt: existing?.firstAt ?? at, lastAt: at,
    times: existing ? (Number(existing.times) || 1) + 1 : 1 };
  if (reviewKey) item.reviewKey = reviewKey;
  else delete item.reviewKey;
  const next = existing ? items.map(old => old === existing ? item : old) : [...items, item];
  const payload = { ...prev, version: 1, updatedAt: at, items: next.slice(-100) };
  atomicWriteJson(file, payload, {
    beforeReplace() {
      if (readInboxSnapshot(file) !== snapshot) throw new Error('主控收件箱已经变化，请重新核对');
    },
  });
  if (!reviewKey) return payload;
  const persisted = JSON.parse(readInboxSnapshot(file));
  if (!persisted?.items?.some(row => row.id === id && row.reason === text && row.reviewKey === reviewKey)) {
    throw new Error('主控复核未能核实入箱');
  }
  return persisted;
}

export function readCoordinatorInbox(dir) {
  const raw = readJson(coordinatorInboxFile(dir));
  return raw && Array.isArray(raw.items) ? raw.items.filter((item) => item && typeof item === 'object') : [];
}

/**
 * 合并式写入：连续多次唤醒只保留一个文件，pending 累积任务 id。
 * target='coordinator' 走主控收件箱（见 noteCoordinatorItem），不进 pending；
 * 其余事件（含执行器派单）照旧进 pending，由桌面插件建会话执行。
 */
export function requestWake(dir, { taskId = '', reason = '', target = '', reviewKey = '', now = Date.now() } = {}) {
  if (target === 'coordinator') return noteCoordinatorItem(dir, { taskId, reason, reviewKey, now });
  if (reviewKey) throw new Error('复核凭据只允许进入主控收件箱');
  fs.mkdirSync(dir, { recursive: true });
  const file = wakeFile(dir);
  const prev = readJson(file) || {};
  const pending = new Set(Array.isArray(prev.pending) ? prev.pending.map(String) : []);
  if (taskId) pending.add(String(taskId));
  const payload = {
    version: 1,
    requestedAt: Number(now) || Date.now(),
    firstRequestedAt: Number(prev.firstRequestedAt) || Number(now) || Date.now(),
    reason: String(reason || prev.reason || 'task'),
    pending: [...pending].slice(-50)
  };
  atomicWriteJson(file, payload);
  return payload;
}

export function readWake(dir) {
  return readJson(wakeFile(dir));
}

export function clearWake(dir) {
  try { fs.rmSync(wakeFile(dir), { force: true }); } catch {}
}

/** 消费：读取内容后把请求文件改名为 wake.last.json，避免“刚删又被写”的竞态。 */
export function consumeWake(dir, { now = Date.now() } = {}) {
  const payload = readWake(dir);
  if (!payload) return null;
  try {
    fs.renameSync(wakeFile(dir), wakeArchiveFile(dir));
  } catch {
    clearWake(dir);
  }
  return { ...payload, consumedAt: now, archive: 'wake.last.json' };
}
