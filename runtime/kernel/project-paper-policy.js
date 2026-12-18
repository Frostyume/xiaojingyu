import { createHash, randomBytes } from 'node:crypto';
import { commitmentsEnabled } from './commitments.js';
import { normalizeLifeModules } from '../../services/social/life/config.js';
import { dayKey, zonedParts } from '../../services/social/life/kernel/time.js';
import { Outbox } from './outbox.js';

const minute = 60000;
const maxAge = 30 * 86400000;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const random = bytes => randomBytes(bytes).toString('hex');
const positive = n => Number.isSafeInteger(n) && n > 0;
const identifier = n => (Number.isSafeInteger(n) || typeof n === 'string') && /^-?[1-9]\d*$/.test(String(n));
const prompt = '请在主人私聊重新申请每日项目论文。';
const autoText = /^待核对项目论文 [0-9a-f]{32}$/;
const validBatch = value => /^life-notice:[0-9a-f]{64}$/.test(value);
const disabled = { mode: 'blocked' };
const blocked = { ok: false, state: 'blocked' };
const invalid = { state: 'unavailable' };
const privateKey = owner => 'project-papers:v1:' + digest(owner);
const journalKey = owner => 'project-papers:journal:' + digest(owner);
const read = (db, key) => {
  const row = db.get('SELECT value FROM meta WHERE key=?', key);
  if (!row) return null;
  const { value, check } = JSON.parse(row.value);
  if (!value || digest([key, value]) !== check) throw new Error('项目论文状态需核对');
  return value;
};
function write(db, key, value) {
  const text = JSON.stringify({ value, check: digest([key, value]) });
  if (db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, text).changes !== 1 ||
      db.get('SELECT value FROM meta WHERE key=?', key)?.value !== text) throw new Error('项目论文状态保存未确认');
}

export function projectPaperNotice(payload) {
  return typeof payload?.text === 'string' && payload.text.startsWith('待核对项目论文 ');
}

export function createProjectPaperPolicy({ cfg, db, outbox, settings, instance, available, now = Date.now }) {
  let pending, staged, lastAccount;
  const currentGrant = 'project-papers:current';
  const account = () => /^[1-9]\d*$/.test(String(cfg.ownerQQ)) ? 'owner:' + cfg.ownerQQ : '';
  const target = () => account() ? 'private:' + cfg.ownerQQ : '';
  const record = owner => {
    const value = read(db, privateKey(owner));
    if (!value) return null;
    if (!positive(value.since) || value.since > now() || !['standard', 'project', 'paused'].includes(value.mode) ||
        (value.mode === 'project' && (!/^[a-f0-9]{32}$/.test(value.grant) || !/^[a-f0-9]{64}$/.test(value.source)))) {
      throw new Error('项目论文授权状态需核对');
    }
    return value;
  };
  const suspend = owner => write(db, privateKey(owner), { mode: 'paused', since: now() });

  // The grant binds the normalized module (including search terms), recipient
  // and schedule timezone. Never retain a copy of the topics or credentials.
  // A change observed through any owner command also invalidates the grant.
  // Persist the binding so a restart under another owner cannot resurrect it.
  function changeOwner(owner) {
    if (owner === lastAccount) return;
    pending = staged = null;
    const binding = db && read(db, currentGrant);
    if (binding && binding.key !== privateKey(owner)) {
      if (!/^project-papers:v1:[0-9a-f]{64}$/.test(binding.key)) throw new Error('项目论文主人需核对');
      write(db, binding.key, { mode: 'paused', since: now() });
      db.run('DELETE FROM meta WHERE key=?', currentGrant);
    }
    lastAccount = owner;
  }
  function observeOwner(owner) {
    try { changeOwner(owner); } catch { pending = staged = null; lastAccount = undefined; }
  }
  function inspect() {
    const owner = account();
    changeOwner(owner);
    if (!owner || !db) return null;
    const current = settings();
    const module = normalizeLifeModules(current?.modules).paper;
    const timezone = current?.digest?.timezone ?? 'Asia/Shanghai';
    let slot;
    try {
      if (typeof timezone !== 'string' || timezone.length > 64 || !/^[A-Za-z0-9_+:\-/]+$/.test(timezone)) throw new Error();
      slot = dayKey(now(), timezone);
    } catch {
      pending = staged = null;
      if (record(owner)?.mode === 'project') suspend(owner);
      return null;
    }
    const hasKeywords = module.keywords.length > 0;
    const daily = module.frequency === 'daily';
    const configured = current?.enabled === true && module.enabled && daily && hasKeywords &&
      (!current.notify?.channel || current.notify.channel === 'owner-private');
    const source = digest([owner, module, timezone]);
    const life = instance();
    const ready = configured && commitmentsEnabled(cfg) && !!outbox && available(target()) === true &&
      life?.started === true && life.ownerKey === String(cfg.ownerQQ) && life.config?.enabled === true &&
      (life.config.digest?.timezone || 'Asia/Shanghai') === timezone &&
      life.adapters?.some(a => a.id === 'paper' && a.enabled === true) &&
      digest([owner, normalizeLifeModules(life.config.modules).paper, timezone]) === source;
    let grant = record(owner);
    if (grant?.mode === 'project' && (!configured || !commitmentsEnabled(cfg) || source !== grant.source ||
        read(db, currentGrant)?.key !== privateKey(owner))) {
      suspend(owner);
      grant = record(owner);
    }
    const live = grant?.mode === 'project' && ready;
    if (!live || staged?.grant !== grant.grant || staged?.slot !== slot) staged = null;
    if (!ready || pending?.source !== source || pending?.instance !== life || now() >= pending?.until) pending = null;
    return { owner, module, timezone, slot, source, grant, ready, live, life, configured, hasKeywords, daily };
  }
  function observe() {
    try { return inspect(); }
    catch { pending = staged = null; return null; }
  }
  function route() {
    const info = observe();
    if (!info) return disabled;
    if (info.live) return { mode: 'project', grant: info.grant.grant, since: info.grant.since };
    if (!info.grant) return { mode: 'standard' };
    return info.grant.mode === 'standard' ? { mode: 'standard', since: info.grant.since } : disabled;
  }
  function status() {
    const info = observe();
    if (!info) return invalid;
    const state = info.live ? 'active' : info.grant && info.grant.mode !== 'standard' ? 'paused' :
      !info.configured ? 'setup' : info.ready ? 'available' : 'unavailable';
    if (state === 'unavailable') return invalid;
    return { state, hasKeywords: info.hasKeywords, daily: info.daily, time: info.module.time, timezone: info.timezone };
  }

  const request = text => /^(?:开启每日项目论文|关闭每日项目论文|确认每日项目论文|取消每日项目论文申请|每日项目论文状态)/.test(text);
  const isReply = p => p && (Object.hasOwn(p, 'paperGrantRef') || p.text === prompt);
  const usable = entry => {
    const info = observe();
    return !!entry && pending === entry && info?.ready && entry.owner === info.owner &&
      entry.key === target() && entry.at <= now() && now() < entry.until && !info.live;
  };
  function matches(item, entry) {
    const p = item?.payload;
    return !!entry && item?.kind === 'commitment-reply' && item.key === entry.key && positive(item.id) &&
      item.dedupeKey === entry.event && positive(item.createdAt) && entry.at <= item.createdAt && item.createdAt <= now() &&
      p?.paperGrantRef === entry.ref && p.text === prompt && p.type === 'command_reply' && p.owner === entry.owner &&
      Object.keys(p).sort().join(',') === 'owner,paperGrantRef,text,type';
  }
  function delivery(item) {
    const entry = pending;
    if (!usable(entry) || !matches(item, entry) || item.state !== 'sending' ||
        (entry.id && (entry.id !== item.id || entry.created !== item.createdAt))) return null;
    entry.id = item.id;
    entry.created = item.createdAt;
    return entry.body;
  }
  function receipt(entry) {
    if (!entry?.id) return null;
    const row = outbox.findByDedupe(entry.event);
    if (!matches(row, entry) || row.id !== entry.id || row.createdAt !== entry.created ||
        row.state !== 'sent' || row.receiptConflict || !identifier(row.result?.message_id) ||
        !positive(row.sentAt) || row.sentAt < row.createdAt || row.sentAt > now() || row.sentAt !== row.updatedAt) return null;
    entry.sent ??= { at: row.sentAt, message: row.result.message_id };
    return entry.sent.at === row.sentAt && entry.sent.message === row.result.message_id ? entry.sent : null;
  }

  async function handle(text, key, event, reference, messageId) {
    if (key !== target() || !/^commitment-reply:[a-f0-9]{64}$/.test(event)) return false;
    let proposed;
    await outbox.sendCommandReply(event, store => {
      if (store !== db || key !== target()) throw new Error('每日项目论文需要同一会话与回执库');
      const at = now(), owner = account();
      const reply = (text, committed, extra) => ({ key, kind: 'commitment-reply', committed,
        payload: { owner, type: 'command_reply', text, ...extra } });
      const info = observe();
      const unknown = '暂时无法核对每日项目论文，请稍后再发“每日项目论文状态”。';
      if (!info || !available(key)) return reply(unknown);
      if (!positive(reference) || reference > at || at - reference >= 2 * minute ||
          messageId == null || !String(messageId).trim() || String(messageId) === '0') return reply('无法核实消息时间，请用新消息重新申请。');
      const { grant, module, timezone } = info;
      const current = grant?.mode;
      if (text === '取消每日项目论文申请') {
        return reply('已取消待确认申请，原推送模式未改变。', () => { pending = null; });
      }
      if (text === '关闭每日项目论文') {
        if (grant && reference < grant.since) return reply('指令早于最近一次授权变更，请另发新消息。');
        if (current && current !== 'standard') {
          write(db, privateKey(owner), { mode: 'standard', since: at });
          db.run('DELETE FROM meta WHERE key=?', currentGrant);
        }
        return reply('每日项目论文已关闭。普通论文推送按原开关和排程运行，已交给网关的消息可能仍会送达。',
          () => { pending = staged = null; });
      }
      const help = '请先打开主人委托、生活管家和论文推送，填写额外关键词，频率选每天。';
      const when = module.time + '（' + timezone + '）';
      if (text === '每日项目论文状态') {
        if (info.live) return reply('每日项目论文已开启，计划每天 ' + when + ' 替代普通论文推送。可发“关闭每日项目论文”。');
        if (current && current !== 'standard') return reply('每日项目论文已暂停。核对连接和配置后重新申请，或发“关闭每日项目论文”恢复原推送模式。');
        return reply('每日项目论文未开启。' + (info.ready ? '可发“开启每日项目论文”申请。' : help));
      }
      if (info.live) return reply('每日项目论文已开启，未重复授权。可发“每日项目论文状态”核对。');
      if (!info.ready) return reply(info.configured ? unknown : help);
      if (text === '开启每日项目论文') {
        const code = randomBytes(6).toString('hex');
        proposed = {
          owner, key, event, code, at, ref: random(16), until: at + 2 * minute, instance: info.life, source: info.source,
          body: [
            '确认后从下一次每日排程起，用项目论文替代普通论文推送，直到关闭或授权失效。',
            '计划时间 ' + when + '。按已配置的关键词从原同步结果中选最多三篇，每天至多一批。',
            '跳过已收藏和近 30 天已确认推送的项目论文。没有新匹配、静默或超过限额时跳过。不另加检索或模型调用。独立简报不变。',
            '请在两分钟内另发“确认每日项目论文 ' + code + '”或“取消每日项目论文申请”。随时可发“关闭每日项目论文”。',
          ].join('\n'),
        };
        return reply(prompt, () => { pending = proposed; }, { paperGrantRef: proposed.ref });
      }
      const entry = pending;
      if (!usable(entry) || text !== '确认每日项目论文 ' + entry.code || entry.event === event) {
        return reply('没有匹配的有效申请。请重新发送“开启每日项目论文”。');
      }
      const sent = receipt(entry);
      if (!sent || reference <= sent.at || String(messageId) === String(sent.message)) {
        return reply('无法核实原申请回执或确认时间。如刚收到申请，请等一秒再另发确认。');
      }
      const approval = {
        mode: 'project', since: at, source: info.source, grant: random(16),
        proof: digest([entry.event, entry.id, entry.created, sent.at, sent.message, event]),
      };
      write(db, privateKey(owner), approval);
      write(db, currentGrant, { key: privateKey(owner) });
      return reply('已开启每日项目论文，从下一次 ' + when + ' 的定时推送起生效。可发“关闭每日项目论文”。',
        () => { pending = staged = null; });
    });
    if (pending && proposed === pending) receipt(proposed);
    return true;
  }

  function accepts(input) {
    const info = observe();
    if (!info?.live || !input || input.grant !== info.grant.grant || !validBatch(input.batch) ||
        input.slot !== info.slot || !positive(input.scheduledAt) || input.scheduledAt > now() ||
        input.scheduledAt <= info.grant.since || input.scheduledAt % minute ||
        dayKey(input.scheduledAt, info.timezone) !== info.slot ||
        typeof input.revision !== 'string' || !input.revision) return false;
    const p = zonedParts(input.scheduledAt, info.timezone);
    return info.module.time === [p.hour, p.minute].map(n => String(n).padStart(2, '0')).join(':') &&
      info.life.pipeline?.paperSelection?.(info.module)?.revision === input.revision;
  }

  // Reserve at the actual transport boundary. A confirmed receipt supplies
  // the rolling exclusion list. A missing receipt never licenses a retry.
  function history(info, currentId = 0, includeStandard = true) {
    const at = now();
    const today = value => positive(value) && (value > at || dayKey(value, info.timezone) === info.slot);
    const records = read(db, journalKey(info.owner)) ?? [];
    const exclude = new Set();
    let taken = false;
    for (const row of records) {
      if (!positive(row.at) || !positive(row.id) || !validBatch(row.batch) || !Array.isArray(row.ids)) {
        throw new Error('项目论文发送记录需核对');
      }
      if (today(row.at) || today(row.sentAt)) taken = true;
      if (!row.sentAt) {
        const item = outbox.findByDedupe(row.batch + '#0');
        if (item?.id === row.id && item.key === target()) {
          if (item.state === 'sending' || (item.state === 'uncertain' && today(item.updatedAt)) || today(item.sentAt)) taken = true;
          if (item.state === 'sent' && identifier(item.result?.message_id) && !item.receiptConflict &&
              item.sentAt >= row.at && item.updatedAt === item.sentAt && item.sentAt <= at &&
              projectPaperNotice(item.payload) && outbox.validLifeNotice(item)) row.sentAt = item.sentAt;
        }
      }
      if (row.sentAt > at - maxAge) for (const id of row.ids) exclude.add(id);
    }
    if (!includeStandard) return { taken };
    // Also respect an ordinary paper push already dispatched before activation.
    const previous = db.all(
      "SELECT state, sent_at, updated_at FROM outbox WHERE key=? AND kind='notice' AND id<>? " +
      "AND state IN ('sent','sending','uncertain') AND (state='sending' OR updated_at>?) " +
      "AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.lifeNotice')='life-push-paper' ELSE 1 END",
      target(), currentId, at - 2 * 86400000);
    if (previous.some(r => r.state === 'sending' || today(r.sent_at ?? r.updated_at))) taken = true;
    return { taken, exclude: [...exclude], records: records.filter(r => (r.sentAt || r.at) > at - maxAge) };
  }

  function permitsStandard(item) {
    const mode = route();
    if (mode.mode !== 'standard') return false;
    if (!mode.since) return true;
    if (item && (!positive(item.createdAt) || item.createdAt <= mode.since)) return false;
    const info = observe();
    if (!info) return false;
    return !history(info, 0, false).taken;
  }

  const bound = (entry, batch, text) => !!entry && entry.batch === batch && entry.text === text &&
    accepts(entry) && entry === staged && entry.at <= now() && now() < entry.at + 5 * minute;

  async function publish(input, session, notify) {
    if (!session || !input || input.noticeId !== 'life:push:paper:' + input.scheduledAt) return blocked;
    const batch = Outbox.lifeNoticeBatch('life-push-paper', input.noticeId);
    const proof = { ...input, batch };
    if (!accepts(proof) || staged || outbox.findByDedupe(batch + '#0')) return blocked;
    const info = observe();
    if (!info?.live) return blocked;
    const { taken, exclude } = history(info);
    if (taken) return blocked;
    const prepared = session.prepare({ ...proof, exclude });
    if (!prepared) return { ok: false, state: 'empty' };
    if (!autoText.test(prepared.text) || !Array.isArray(prepared.ids) || !prepared.ids.length ||
        prepared.ids.length > 3 || prepared.ids.some(id => !/^p_[0-9a-f]{16}$/.test(id) || exclude.includes(id)) ||
        new Set(prepared.ids).size !== prepared.ids.length) return blocked;
    const entry = { ...proof, at: now(), text: prepared.text, ids: [...prepared.ids] };
    staged = entry;
    try {
      const result = await notify(entry.text, { kind: 'life-push-paper', channel: 'owner-private', noticeId: entry.noticeId });
      // Do not turn a queued row or a positive transport flag into a receipt.
      const sent = db.transaction(() => {
        const { records } = history(info);
        const stored = records.find(r => r.batch === batch);
        if (!stored?.sentAt) return false;
        write(db, journalKey(info.owner), records);
        return true;
      });
      if (sent) return { ok: true, state: 'sent' };
      return { ok: false, state: result?.state === 'pending' ? 'pending' : 'uncertain' };
    } finally {
      // An offline row cannot be transformed into a new day's recommendation.
      if (staged === entry && !outbox.findByDedupe(batch + '#0')) staged = null;
    }
  }

  function claim(item) {
    const entry = staged;
    if (!entry || !bound(entry, item.payload?.batch, item.payload?.text) || item.state !== 'sending' ||
        item.key !== target() || item.dedupeKey !== entry.batch + '#0' || item.payload.partCount !== 1 ||
        item.payload.lifeNotice !== 'life-push-paper' || !outbox.validLifeNotice(item)) return false;
    return db.transaction(() => {
      const info = observe();
      if (!info?.live || !bound(entry, item.payload.batch, item.payload.text)) return false;
      const { taken, records } = history(info, item.id);
      if (taken || records.some(r => r.batch === entry.batch)) return false;
      records.push({ id: item.id, batch: entry.batch, at: now(), ids: entry.ids });
      write(db, journalKey(info.owner), records);
      return true;
    });
  }
  return { observeOwner, request, isReply, handle, delivery, status, route, accepts, publish, claim, permitsStandard,
    permitsNotice: (batch, text) => projectPaperNotice({ text }) ? bound(staged, batch, text) : permitsStandard() };
}
