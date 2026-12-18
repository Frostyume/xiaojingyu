// Manual URLs never trigger a fetch. Ordinals still require the last
// successfully delivered owner list, not a newly refreshed feed.
import { createHash, randomBytes } from 'node:crypto';
import { arxivNumber, bookmarkTarget } from './page-target.js';
import { createPaperSession, matchesPaperList, paperList, paperRequest } from './owner-papers.js';

const sha = text => createHash('sha256').update(text).digest('hex');
const prefix = owner => 'whale-reading:' + sha(owner) + ':';
const replyLifetime = 5 * 60000;
const pageSize = 5;
export const isReadingRequest = text => paperRequest(text) || /^(?:稍后读|我的稍后读|我的文献库|移除稍后读|移除文献)(?:\s|$)/.test(text);

function entry(title, link) {
  return { id: 'p_' + sha(link).slice(0, 16), title: Array.from(title).slice(0, 108).join(''), link };
}

function bookmark(raw) {
  const target = bookmarkTarget(raw);
  return target && entry(target.title, target.link);
}

function citation(item) {
  const title = String(item?.title ?? '').replace(/[\p{C}\[\]]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!title || /(?:https?:|www\.|CQ:)/i.test(title)) return null;
  const arxiv = String(item?.arxivId ?? '').trim().replace(/v\d+$/i, '');
  const doi = String(item?.doi ?? '').trim().toLowerCase();
  const link = arxivNumber.test(arxiv) ? 'https://arxiv.org/abs/' + arxiv
    : /^10\.\d{4,9}\/[a-z0-9()_.:/-]{1,130}$/.test(doi) && !doi.includes('..') ? 'https://doi.org/' + doi : '';
  if (!link) return null;
  return entry(title, link);
}

export function createOwnerPapers({ snapshot, ...options }) {
  return createPaperSession({ ...options,
    list: (mode, excluded) => paperList(snapshot(), options.now(), mode, citation, excluded),
    savedIds: () => library(options.db, options.owner()).map(row => row.id),
    saved: id => sha(JSON.stringify(library(options.db, options.owner()).find(row => row.id === id) ?? null)),
  });
}

function library(db, owner) {
  if (typeof owner !== 'string' || !/^owner:[1-9]\d*$/.test(owner)) return [];
  return db.all('SELECT key, value FROM meta WHERE key GLOB ?', prefix(owner) + '*').flatMap(row => {
    try {
      const value = JSON.parse(row.value);
      const paper = value.link.startsWith('https://github.com/') ? bookmark(value.link) : citation({
        title: value.title, arxivId: value.link.startsWith('https://arxiv.org/abs/') ? value.link.slice('https://arxiv.org/abs/'.length) : '',
        doi: value.link.startsWith('https://doi.org/') ? value.link.slice('https://doi.org/'.length) : '' });
      if (!paper || value.link !== paper.link || value.id !== paper.id || row.key !== prefix(owner) + paper.id ||
          !Number.isSafeInteger(value.at) || value.at <= 0 || value.at > 253402300799999 ||
          (value.generation !== undefined && (typeof value.generation !== 'string' || !/^[a-f0-9]{32}$/.test(value.generation)))) return [];
      return [{ ...paper, at: value.at, generation: value.generation ?? null }];
    } catch { return []; }
  }).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, 100);
}

// Internal identities only. Legacy saves have no generation, so include
// all canonical fields as well. Every fresh save adds a random generation.
export function savedPapers(db, owner) {
  return library(db, owner)
    .filter(({ link }) => link.startsWith('https://arxiv.org/abs/') || link.startsWith('https://doi.org/'))
    .map(({ id, title, link, at, generation }) => ({
      row: { id, title, link, at }, stamp: sha(JSON.stringify([id, title, link, at, generation])),
    }));
}

export function readingPage(db, owner, page = 0, id = null) {
  if (!Number.isSafeInteger(page) || page < 0 || page >= 20) throw new RangeError('阅读清单页码无效');
  if (id !== null && (typeof id !== 'string' || !/^p_[a-f0-9]{16}$/.test(id))) throw new RangeError('阅读条目编号无效');
  const all = library(db, owner);
  const index = id === null ? -1 : all.findIndex(row => row.id === id);
  if (index >= 0) page = Math.floor(index / pageSize);
  page = Math.min(page, Math.max(0, Math.ceil(all.length / pageSize) - 1));
  const start = page * pageSize;
  const rows = all.slice(start, start + pageSize).map(({ id, title, link, at }) => ({ id, title, link, at }));
  return { page, total: all.length, rows, ...(id !== null && { found: index >= 0 }) };
}

function version(rows, text, until, task) {
  const parts = [rows, text, until];
  if (task) parts.push(task.id, task.schedule_version, task.next_check_at, task.goal, task.source_event_id);
  return sha(JSON.stringify(parts));
}

function validReminder(task, owner, id) {
  return task?.owner === owner && task.target_session === 'private:' + owner.slice(6) && task.status === 'active' &&
    task.authorization?.explicit === true && !task.authorization.revoked &&
    (task.goal === '复现文献 ' + id || task.goal === '阅读收藏 ' + id);
}

function protect(payload, rows, text, now, task) {
  payload.readingIds = rows.map(row => row.id);
  payload.validUntil = now + replyLifetime;
  if (task) payload.readingTask = task.id;
  payload.readingRevision = version(rows, text, payload.validUntil, task);
  return text;
}

export function readingReplyLive({ db, owner, now, payload, snapshot, getTask }) {
  if (!payload || typeof payload.text !== 'string' || !payload.text ||
      !Number.isSafeInteger(payload.validUntil) || now >= payload.validUntil ||
      payload.validUntil > now + replyLifetime) return false;
  const hasIds = Object.hasOwn(payload, 'readingIds');
  const hasRevision = Object.hasOwn(payload, 'readingRevision');
  if (Object.hasOwn(payload, 'paperRevision')) {
    if (hasIds || hasRevision || typeof payload.paperRevision !== 'string' || !payload.paperRevision.trim()) return false;
    return matchesPaperList(payload, paperList(snapshot(), now, payload.paperMode, citation));
  }
  // Legacy library entries remain readable. Queued library replies without
  // a version cannot establish whether a saved link has since been replaced.
  const ids = payload.readingIds;
  if (!hasIds || !hasRevision || !Array.isArray(ids) || !ids.length || ids.length > pageSize ||
      !ids.every(id => typeof id === 'string' && /^p_[a-f0-9]{16}$/.test(id)) || new Set(ids).size !== ids.length ||
      typeof payload.readingRevision !== 'string' || !/^[a-f0-9]{64}$/.test(payload.readingRevision)) return false;
  const all = library(db, owner);
  const rows = ids.map(id => all.find(row => row.id === id));
  let task;
  if (Object.hasOwn(payload, 'readingTask')) {
    if (ids.length !== 1 || typeof payload.readingTask !== 'string' || !/^c_[a-f0-9]{16}$/.test(payload.readingTask)) return false;
    task = getTask?.(payload.readingTask);
    if (!validReminder(task, owner, ids[0])) return false;
  }
  return rows.every(Boolean) && payload.readingRevision === version(rows, payload.text, payload.validUntil, task);
}

export function readingReply({ db, owner, text, payload, now, reference, parseTime, createReminder, getTask,
  session, eventId, messageId, eventTime, commit }) {
  // The owner command, optional reminder and outbox insertion share one
  // transaction. Each fresh insertion gets a generation, even in the same ms.
  function save(paper, when, goal) {
    const due = Number.isSafeInteger(when) ? when : when && parseTime(when.trim(), reference);
    if (when && !(due > now)) return '未保存。请给出明确的未来提醒时间。';
    const key = prefix(owner) + paper.id;
    const all = library(db, owner);
    const existing = all.find(row => row.id === paper.id);
    if (!existing && all.length >= 100) return '个人文献库已达 100 条，请先移除不再需要的收藏。';
    if (!existing && db.get('SELECT 1 AS found FROM meta WHERE key=?', key)) return '原收藏记录需要核对。';
    const reminder = due ? createReminder(due, goal + paper.id) : null;
    if (due && !reminder) return '提醒未能建立，本次未新增收藏。';
    const row = existing || { ...paper, at: now, generation: randomBytes(16).toString('hex') };
    if (!existing && db.run('INSERT INTO meta(key,value) VALUES(?,?)', key, JSON.stringify(row)).changes !== 1) {
      throw new Error('文献收藏写入未确认');
    }
    if (!existing || reminder) commit(() => session.changed(row.id));
    const task = reminder && getTask(reminder.task.id);
    if (!library(db, owner).some(value => JSON.stringify(value) === JSON.stringify(row)) ||
        (reminder && (!validReminder(task, owner, row.id) || task.source_event_id !== eventId ||
          task.schedule_version !== reminder.task.schedule_version || task.next_check_at !== reminder.task.next_check_at))) {
      throw new Error('未核实文献和提醒的完整写入');
    }
    return protect(payload, [row], (existing ? '已在文献库 ' : '已收藏 ') + row.id + ' · ' + row.title +
      (reminder ? '\n已安排提醒 ' + reminder.line : ''), now, task);
  }
  if (/^稍后读(?:\s|$)/.test(text)) {
    const input = /^稍后读 +([^\s，,]+)(?:[，,] *(.+?) *提醒我阅读)?$/.exec(text);
    const item = input && bookmark(input[1]);
    if (!item) return '请发送“稍后读 网址”，只支持 GitHub 仓库主页和 arXiv 摘要页。可加“，明天 18:00 提醒我阅读”。';
    return save(item, input[2], '阅读收藏 ');
  }
  const page = /^(?:我的文献库|我的稍后读)(?:\s+([1-9]\d?))?$/.exec(text);
  if (page) {
    const rows = library(db, owner), index = Number(page[1] || 1) - 1;
    const shown = rows.slice(index * pageSize, (index + 1) * pageSize);
    if (!shown.length) return index === 0 ? '文献库还是空的。' : '没有这一页。';
    return protect(payload, shown, ['个人文献库 · 第 ' + (index + 1) + '/' + Math.ceil(rows.length / pageSize) + ' 页',
      ...shown.map(r => r.id + ' · ' + r.title + '\n' + r.link)].join('\n'), now);
  }
  const remove = /^(?:移除文献|移除稍后读)\s+(p_[a-f0-9]{16})$/.exec(text);
  if (remove) {
    if (db.run('DELETE FROM meta WHERE key=?', prefix(owner) + remove[1]).changes !== 1) return '未找到这篇文献。';
    commit(() => session.changed(remove[1]));
    return '已移除本地收藏，原有提醒请另行取消。';
  }
  if (/^(?:我的文献库|我的稍后读|移除文献|移除稍后读)/.test(text)) return '请用“我的稍后读 页码”或“移除稍后读 编号”。';
  return session.reply({ text, eventId, messageId, reference: eventTime, payload, commit,
    save: (paper, when) => save(paper, when, '复现文献 ') });
}
