// OpenAI Dot 式主动认知追问闭环（0-Token 确定性信号入队 + 未获肯定答复后续自动记起再问）。
// 独立懒建表 cognition_curiosity_queue，不改动 SCHEMA_VERSION，默认启用但严格尊重静默时段/每日上限/最小间隔。
import { createHash } from 'node:crypto';
import { isSensitiveMailBody } from '../../../services/social/life/kernel/mail-digest.js';

export const CURIOSITY_DEFAULTS = Object.freeze({
  enabled: true,
  maxAsksPerDay: 2,
  minGapMinutes: 180,
  followUpHours: 18,
  maxFollowUps: 3,
  respectQuietHours: true,
});

const MAIL_ANOMALY_RE = /(退信|失败|错误|异常|逾期|待确认|补交|未送达|拒绝|警告|超时|中断|bounce|failed|failure|error|urgent|revision|deadline|action\s+required|overdue|rejected|undelivered)/i;
const MAIL_PROMO_NOISE_RE = /(促销|限时折扣|满减|优惠券|会员福利|订阅周报|周刊推荐|推广|广告|unsubscribe|special\s+offer|newsletter|discount|sale\s+ends|promo\s+code)/i;
const MAIL_HARD_ANOMALY_RE = /(退信|失败|逾期|补交|未送达|截止|deadline|bounce|failed|failure|overdue|undelivered|payment\s+failed|action\s+required)/i;
const DISMISS_REPLY_RE = /(不用管|忽略|不用再问|别问了|不需要|算了|关掉|跳过|ignore|dismiss|skip|no need|never\s*mind)/i;
const DEFER_REPLY_RE = /(等下|稍后|晚点|一会儿|回头|不确定|再看看|还没来得及|还没看|晚些|明天再|忙着|待会|later|maybe|not sure|check later|busy)/i;
const RESOLVE_REPLY_RE = /^(?:好[的呀啦]?|嗯+|是[的啊]?|对|搞定了|解决了|处理好了|已完成|弄好了|妥当了|没问题了?|可以了|已经.{1,20}(?:了|好|完)|done|resolved|fixed|ok|yes|handled)/i;
const RESOLVE_ANY_RE = /(搞定了|解决了|处理好了|处理妥当|已完成|已经解决|已经处理|已经弄好|已经回复|不用担心了|已搞定|已解决|已处理|已提交|resolved|fixed it|already handled|all set)/i;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function clampInt(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function normalizeCuriosityConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    maxAsksPerDay: clampInt(src.maxAsksPerDay, CURIOSITY_DEFAULTS.maxAsksPerDay, 0, 20),
    minGapMinutes: clampInt(src.minGapMinutes, CURIOSITY_DEFAULTS.minGapMinutes, 5, 24 * 60),
    followUpHours: clampInt(src.followUpHours, CURIOSITY_DEFAULTS.followUpHours, 1, 168),
    maxFollowUps: clampInt(src.maxFollowUps, CURIOSITY_DEFAULTS.maxFollowUps, 1, 10),
    respectQuietHours: src.respectQuietHours !== false,
  };
}

export function curiositySchemaExists(db) {
  if (!db) return false;
  try {
    return Boolean(db.get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='cognition_curiosity_queue'"));
  } catch {
    return false;
  }
}

export function ensureCuriositySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cognition_curiosity_queue (
      id TEXT PRIMARY KEY,
      dedup_key TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 50,
      subject TEXT NOT NULL,
      question_text TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      ask_count INTEGER NOT NULL DEFAULT 0,
      max_asks INTEGER NOT NULL DEFAULT 3,
      first_seen_at INTEGER NOT NULL,
      last_asked_at INTEGER,
      next_ask_at INTEGER NOT NULL,
      resolution_note TEXT NOT NULL DEFAULT '',
      memory_id INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_curiosity_status_next ON cognition_curiosity_queue(status, next_ask_at);
  `);
}

function stableId(seed) {
  return 'cur_' + createHash('sha256').update(String(seed)).digest('hex').slice(0, 16);
}

function safeJson(value) {
  try { return JSON.stringify(value ?? {}); } catch { return '{}'; }
}

function parseJson(raw) {
  try {
    const v = JSON.parse(String(raw ?? '{}'));
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

export function classifyOwnerReply(text) {
  const s = String(text ?? '').trim();
  if (!s) return 'unclear';
  if (DISMISS_REPLY_RE.test(s)) return 'dismissed';
  if (DEFER_REPLY_RE.test(s)) return 'deferred';
  if (RESOLVE_REPLY_RE.test(s) || RESOLVE_ANY_RE.test(s)) return 'resolved';
  return 'unclear';
}

export function detectMailAnomaly(mail = {}) {
  const subject = String(mail.subject ?? '').trim();
  const sender = String(mail.from ?? mail.sender ?? '').trim();
  if (!subject) return null;
  const rawSummary = String(mail.summary ?? '').trim();
  const rawSnippet = rawSummary ? '' : String(mail.snippet ?? '').trim();
  const rawCtx = rawSummary || rawSnippet;
  // 严守零敏感泄露：主题或正文/摘要命中敏感规则时直接跳过，绝不入队追问。
  if (isSensitiveMailBody(subject) || (rawCtx && isSensitiveMailBody(rawCtx))) return null;
  const combined = rawCtx ? `${subject} ${rawCtx}` : subject;
  // 降噪：纯促销/广告/营销折扣/订阅周报且不含真截止/失败/退信时抑制误报。
  if (MAIL_PROMO_NOISE_RE.test(combined) && !MAIL_HARD_ANOMALY_RE.test(combined)) return null;
  const hit = MAIL_ANOMALY_RE.exec(combined);
  if (!hit) return null;
  const safeCtx = rawCtx
    .replace(/https?:\/\/\S+|www\.\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  const ctxHint = safeCtx && !isSensitiveMailBody(safeCtx) ? `（大概说到：${safeCtx}）` : '';
  return {
    category: 'mail_anomaly',
    priority: 80,
    subject: subject.slice(0, 120),
    keyword: hit[0],
    questionText: `对了，刚看到一封关于「${subject.slice(0, 60)}」的邮件${ctxHint}，好像需要留意一下，处理妥当了跟我说声我就放心啦～`,
    evidence: { subject: subject.slice(0, 120), sender: sender.slice(0, 80), keyword: hit[0] },
  };
}

export function detectCalendarConflicts(events = []) {
  const list = (Array.isArray(events) ? events : [])
    .filter((e) => e && Number.isFinite(Number(e.startsAt)) && Number.isFinite(Number(e.endsAt)) && Number(e.endsAt) > Number(e.startsAt))
    .sort((a, b) => Number(a.startsAt) - Number(b.startsAt));
  const conflicts = [];
  for (let i = 0; i < list.length - 1; i++) {
    const a = list[i];
    const b = list[i + 1];
    if (Number(a.endsAt) > Number(b.startsAt)) {
      conflicts.push({
        aTitle: String(a.title || '日程 A').slice(0, 40),
        bTitle: String(b.title || '日程 B').slice(0, 40),
        startsAt: Number(b.startsAt),
      });
    }
  }
  return conflicts;
}

function rowToItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    dedupKey: row.dedup_key,
    category: row.category,
    priority: Number(row.priority) || 0,
    subject: row.subject,
    questionText: row.question_text,
    evidence: parseJson(row.evidence_json),
    status: row.status,
    askCount: Number(row.ask_count) || 0,
    maxAsks: Number(row.max_asks) || 3,
    firstSeenAt: Number(row.first_seen_at) || 0,
    lastAskedAt: row.last_asked_at == null ? null : Number(row.last_asked_at),
    nextAskAt: Number(row.next_ask_at) || 0,
    resolutionNote: row.resolution_note || '',
    memoryId: row.memory_id == null ? null : Number(row.memory_id),
    updatedAt: Number(row.updated_at) || 0,
  };
}

function localDayStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export class CuriosityLoop {
  constructor({ db, now = () => Date.now(), getConfig = null, config = {}, memoryStore = null, ownerKey = null, getOwnerKey = null, logger = () => {} } = {}) {
    if (!db) throw new Error('CuriosityLoop requires db');
    this.db = db;
    this.now = now;
    this._getConfig = typeof getConfig === 'function' ? getConfig : null;
    this._staticConfig = config;
    this.memoryStore = memoryStore;
    this._ownerKey = ownerKey;
    this._getOwnerKey = typeof getOwnerKey === 'function' ? getOwnerKey : null;
    this.logger = logger;
  }

  _resolveOwnerKey(override) {
    const k = override || (this._getOwnerKey ? this._getOwnerKey() : this._ownerKey);
    return typeof k === 'string' && k.trim() ? k.trim() : '';
  }

  config() {
    return normalizeCuriosityConfig(this._getConfig ? this._getConfig() : this._staticConfig);
  }

  ensureSchema() {
    ensureCuriositySchema(this.db);
  }

  enqueue({
    dedupKey,
    category = 'general',
    priority = 50,
    subject,
    questionText,
    evidence = {},
    nextAskAt = null,
    maxAsks = null,
    nowMs = null,
  } = {}) {
    const cfg = this.config();
    const key = String(dedupKey ?? '').trim().slice(0, 180);
    const subj = String(subject ?? '').trim().slice(0, 160);
    const q = String(questionText ?? '').trim().slice(0, 400);
    if (!key || !subj || !q) return { ok: false, reason: 'invalid' };
    this.ensureSchema();
    const at = Number(nowMs ?? this.now()) || Date.now();
    const existing = this.db.get('SELECT * FROM cognition_curiosity_queue WHERE dedup_key = ?', key);
    if (existing) return { ok: true, created: false, item: rowToItem(existing) };
    const id = stableId(key);
    const limit = maxAsks == null ? cfg.maxFollowUps : clampInt(maxAsks, cfg.maxFollowUps, 1, 10);
    const askAt = nextAskAt != null && Number.isFinite(Number(nextAskAt)) ? Math.trunc(Number(nextAskAt)) : at;
    this.db.run(
      `INSERT INTO cognition_curiosity_queue
       (id, dedup_key, category, priority, subject, question_text, evidence_json, status, ask_count, max_asks, first_seen_at, last_asked_at, next_ask_at, resolution_note, memory_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL, ?, '', NULL, ?)`,
      id, key, String(category).slice(0, 40), clampInt(priority, 50, 1, 100), subj, q, safeJson(evidence), limit, at, askAt, at,
    );
    const row = this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', id);
    return { ok: true, created: true, item: rowToItem(row) };
  }

  scanSignals({ mailHeaders = [], calendarEvents = [], overdueCommitments = [], dreamGaps = [], nowMs = null } = {}) {
    const at = Number(nowMs ?? this.now()) || Date.now();
    let enqueued = 0;
    for (const mail of Array.isArray(mailHeaders) ? mailHeaders : []) {
      const hit = detectMailAnomaly(mail);
      if (!hit) continue;
      const key = `mail:${mail.alias || 'default'}:${mail.uid || createHash('sha1').update(hit.subject).digest('hex').slice(0, 12)}`;
      const res = this.enqueue({ dedupKey: key, ...hit, nowMs: at });
      if (res.created) enqueued += 1;
    }
    for (const conflict of detectCalendarConflicts(calendarEvents)) {
      const key = `cal-conflict:${conflict.aTitle}:${conflict.bTitle}:${conflict.startsAt}`;
      const res = this.enqueue({
        dedupKey: key,
        category: 'calendar_conflict',
        priority: 75,
        subject: `日程冲突：${conflict.aTitle} 与 ${conflict.bTitle}`,
        questionText: `我看到日程里有时间重叠：「${conflict.aTitle}」和「${conflict.bTitle}」，需要我帮你标记冲突或调整提醒吗？`,
        evidence: conflict,
        nowMs: at,
      });
      if (res.created) enqueued += 1;
    }
    for (const task of Array.isArray(overdueCommitments) ? overdueCommitments : []) {
      const id = String(task?.id ?? '').trim();
      const goal = String(task?.goal ?? '').trim().slice(0, 80);
      if (!id || !goal) continue;
      const res = this.enqueue({
        dedupKey: `commitment-overdue:${id}`,
        category: 'overdue_commitment',
        priority: 85,
        subject: `逾期委托：${goal}`,
        questionText: `之前托我记的「${goal}」已经过了预定时间，现在完成了吗？还需要我继续提醒吗？`,
        evidence: { commitmentId: id, nextCheckAt: task.next_check_at ?? task.nextCheckAt ?? null },
        nowMs: at,
      });
      if (res.created) enqueued += 1;
    }
    for (const gap of Array.isArray(dreamGaps) ? dreamGaps : []) {
      const subj = String(gap?.subject ?? '').trim().slice(0, 120);
      const q = String(gap?.questionText ?? '').trim().slice(0, 320);
      if (!subj || !q) continue;
      const key = gap.dedupKey || `dream-gap:${createHash('sha1').update(`${subj}\0${q}`).digest('hex').slice(0, 16)}`;
      const res = this.enqueue({
        dedupKey: key,
        category: 'dream_gap',
        priority: clampInt(gap.priority, 45, 1, 100),
        subject: subj,
        questionText: q,
        evidence: gap.evidence || {},
        nowMs: at,
      });
      if (res.created) enqueued += 1;
    }
    return { enqueued };
  }

  expireStale(nowMs = null) {
    if (!curiositySchemaExists(this.db)) return 0;
    const at = Number(nowMs ?? this.now()) || Date.now();
    const res = this.db.run(
      `UPDATE cognition_curiosity_queue
       SET status = 'expired', updated_at = ?
       WHERE status = 'asked' AND ask_count >= max_asks AND next_ask_at <= ?`,
      at, at,
    );
    return Number(res?.changes || 0);
  }

  pickDue({ nowMs = null, isQuietHours = false } = {}) {
    const cfg = this.config();
    if (!cfg.enabled || cfg.maxAsksPerDay <= 0) return null;
    if (cfg.respectQuietHours && isQuietHours) return null;
    if (!curiositySchemaExists(this.db)) return null;
    const at = Number(nowMs ?? this.now()) || Date.now();
    this.expireStale(at);

    const dayStart = localDayStart(at);
    const askedToday = Number(this.db.get(
      'SELECT COUNT(*) AS n FROM cognition_curiosity_queue WHERE last_asked_at IS NOT NULL AND last_asked_at >= ?',
      dayStart,
    )?.n || 0);
    if (askedToday >= cfg.maxAsksPerDay) return null;

    const latestAsk = Number(this.db.get(
      'SELECT MAX(last_asked_at) AS t FROM cognition_curiosity_queue WHERE last_asked_at IS NOT NULL',
    )?.t || 0);
    if (latestAsk > 0 && at - latestAsk < cfg.minGapMinutes * 60_000) return null;

    const row = this.db.get(
      `SELECT * FROM cognition_curiosity_queue
       WHERE status IN ('pending', 'asked') AND next_ask_at <= ? AND ask_count < max_asks
       ORDER BY priority DESC, next_ask_at ASC, first_seen_at ASC
       LIMIT 1`,
      at,
    );
    return rowToItem(row);
  }

  markAsked(id, nowMs = null) {
    const cfg = this.config();
    this.ensureSchema();
    const row = this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', String(id));
    if (!row) return null;
    const at = Number(nowMs ?? this.now()) || Date.now();
    const nextCount = Number(row.ask_count || 0) + 1;
    const backoffHours = cfg.followUpHours * Math.pow(2, Math.max(0, nextCount - 1));
    const nextAskAt = at + Math.min(backoffHours, 24 * 14) * HOUR_MS;
    this.db.run(
      `UPDATE cognition_curiosity_queue
       SET status = 'asked', ask_count = ?, last_asked_at = ?, next_ask_at = ?, updated_at = ?
       WHERE id = ?`,
      nextCount, at, nextAskAt, at, row.id,
    );
    return rowToItem(this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', row.id));
  }

  buildAskText(item) {
    if (!item) return '';
    const subj = String(item.subject || '').slice(0, 60);
    const count = Number(item.askCount) || 0;
    if (count === 0) return item.questionText;
    if (count === 1) {
      return `前两天问过你「${subj}」，后来有空看吗？已经弄好或者不急的话告诉我一声就好。`;
    }
    return `最后确认一下「${subj}」啦～要是不需要管的话我就先不惦记啦。`;
  }

  async tick({ nowMs = null, isQuietHours = false, sendPrivate = null } = {}) {
    const at = Number(nowMs ?? this.now()) || Date.now();
    const due = this.pickDue({ nowMs: at, isQuietHours });
    if (!due) return { ok: true, asked: false, item: null };
    const text = this.buildAskText(due);
    if (typeof sendPrivate === 'function') {
      const sent = await sendPrivate(text, due);
      if (sent === false || sent?.ok === false) {
        return { ok: false, asked: false, item: due, error: sent?.error || 'send-failed' };
      }
    }
    const updated = this.markAsked(due.id, at);
    return { ok: true, asked: true, text, item: updated };
  }

  handleReply({ id = null, text = '', nowMs = null, memoryStore = null, forceStatus = null } = {}) {
    if (!curiositySchemaExists(this.db)) return { ok: false, reason: 'not-found' };
    const cfg = this.config();
    const at = Number(nowMs ?? this.now()) || Date.now();
    const row = id
      ? this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', String(id))
      : this.db.get("SELECT * FROM cognition_curiosity_queue WHERE status = 'asked' ORDER BY last_asked_at DESC LIMIT 1");
    if (!row) return { ok: false, reason: 'not-found' };

    const replyText = String(text ?? '').trim().slice(0, 400);
    const outcome = forceStatus || classifyOwnerReply(replyText);

    // 关键体验：未获肯定/明确忽略时保持 asked 状态，到 next_ask_at 再次记起追问。
    if (outcome === 'deferred' || outcome === 'unclear') {
      const bumpAt = at + Math.max(1, cfg.followUpHours) * HOUR_MS;
      const nextAskAt = row.status === 'asked' ? Math.max(Number(row.next_ask_at || 0), bumpAt) : bumpAt;
      this.db.run(
        `UPDATE cognition_curiosity_queue
         SET status = 'asked', next_ask_at = ?, resolution_note = ?, updated_at = ?
         WHERE id = ?`,
        nextAskAt, replyText || row.resolution_note, at, row.id,
      );
      return {
        ok: true,
        outcome,
        keptOpen: true,
        item: rowToItem(this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', row.id)),
      };
    }

    const nextStatus = outcome === 'dismissed' ? 'dismissed' : 'resolved';
    let memoryId = row.memory_id;
    const store = memoryStore || this.memoryStore;
    const scopedOwnerKey = this._resolveOwnerKey();
    if (nextStatus === 'resolved' && scopedOwnerKey && store && typeof store.remember === 'function' && replyText) {
      try {
        // 严格限定主人私聊作用域，严禁写 scope='global' 防止私密邮件/日程泄漏进群聊。
        const saved = store.remember({
          scope: 'member',
          ownerKey: scopedOwnerKey,
          topic: '认知追问闭环',
          fact: `${row.subject}：${replyText}`.slice(0, 400),
          source: 'curiosity-loop',
          confidence: 0.85,
        });
        memoryId = saved?.id ?? saved ?? null;
      } catch (error) {
        this.logger(`[curiosity] remember failed: ${error?.message || error}`);
      }
    }
    this.db.run(
      `UPDATE cognition_curiosity_queue
       SET status = ?, resolution_note = ?, memory_id = ?, updated_at = ?
       WHERE id = ?`,
      nextStatus, replyText, memoryId, at, row.id,
    );
    return {
      ok: true,
      outcome: nextStatus,
      keptOpen: false,
      item: rowToItem(this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', row.id)),
    };
  }

  snooze(id, hours = null, nowMs = null) {
    this.ensureSchema();
    const cfg = this.config();
    const row = this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', String(id));
    if (!row) return { ok: false, reason: 'not-found' };
    const at = Number(nowMs ?? this.now()) || Date.now();
    const delayH = clampInt(hours, cfg.followUpHours, 1, 24 * 14);
    const nextAskAt = at + delayH * HOUR_MS;
    this.db.run(
      `UPDATE cognition_curiosity_queue SET next_ask_at = ?, updated_at = ? WHERE id = ?`,
      nextAskAt, at, row.id,
    );
    return { ok: true, item: rowToItem(this.db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', row.id)) };
  }

  dismiss(id, note = '已忽略', nowMs = null) {
    return this.handleReply({ id, text: note, nowMs, forceStatus: 'dismissed' });
  }

  list({ status = '', limit = 50 } = {}) {
    if (!curiositySchemaExists(this.db)) return [];
    const lim = clampInt(limit, 50, 1, 200);
    const rows = status
      ? this.db.all('SELECT * FROM cognition_curiosity_queue WHERE status = ? ORDER BY priority DESC, updated_at DESC LIMIT ?', String(status), lim)
      : this.db.all('SELECT * FROM cognition_curiosity_queue ORDER BY CASE status WHEN \'asked\' THEN 0 WHEN \'pending\' THEN 1 ELSE 2 END, priority DESC, updated_at DESC LIMIT ?', lim);
    return rows.map(rowToItem);
  }

  stats(nowMs = null) {
    if (!curiositySchemaExists(this.db)) {
      return { pending: 0, asked: 0, resolved: 0, dismissed: 0, expired: 0, total: 0, askedToday: 0, dueNow: 0 };
    }
    const at = Number(nowMs ?? this.now()) || Date.now();
    const counts = { pending: 0, asked: 0, resolved: 0, dismissed: 0, expired: 0, total: 0 };
    for (const row of this.db.all('SELECT status, COUNT(*) AS n FROM cognition_curiosity_queue GROUP BY status')) {
      const n = Number(row.n || 0);
      if (Object.hasOwn(counts, row.status)) counts[row.status] = n;
      counts.total += n;
    }
    const askedToday = Number(this.db.get(
      'SELECT COUNT(*) AS n FROM cognition_curiosity_queue WHERE last_asked_at IS NOT NULL AND last_asked_at >= ?',
      localDayStart(at),
    )?.n || 0);
    const dueNow = Number(this.db.get(
      "SELECT COUNT(*) AS n FROM cognition_curiosity_queue WHERE status IN ('pending','asked') AND next_ask_at <= ? AND ask_count < max_asks",
      at,
    )?.n || 0);
    return { ...counts, askedToday, dueNow };
  }
}

export { DAY_MS };
