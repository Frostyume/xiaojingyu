import { createHash, randomBytes } from 'node:crypto';

const minute = 60000;
const lifetime = 30 * minute;
const unavailable = '没有可核对的近期列表，请重新发送“今日论文”或“项目论文”。如刚收到列表，请稍等 1 秒再另发新消息。';
const noApproval = '没有可核对的待确认复现申请。可发“我的文献库”或“我的委托”核对已登记的内容。';
const offline = '请先启用论文和委托功能，并等待本次启动后的有效同步。';
const placeholder = '请在主人私聊重新核对复现申请。';
const pick = /^第([一二三123])篇(?:放进|加入|存入)文献库(?:[，,]\s*(.+?)\s*提醒我复现)?$/;
const positive = n => Number.isSafeInteger(n) && n > 0;
const message = id => (typeof id === 'string' || Number.isSafeInteger(id)) && !!String(id).trim() && String(id).trim() !== '0';
const proof = (secret, key) => createHash('sha256').update(secret).update(key).digest('hex');
const kind = 'commitment-reply';
const keyOf = eventId => kind + ':' + eventId;
export const paperRequest = text => /^(?:(?:今日论文|今天的论文|项目论文)$|(?:确认|查询|取消|拒绝)复现(?:\s|$)|第[一二三四五六七八九十0-9]+篇(?:放进|加入|存入)文献库)/.test(text);
export const paperReply = p => !!p && (Object.hasOwn(p, 'paperApproval') || Object.hasOwn(p, 'paperRevision') ||
  Object.hasOwn(p, 'paperMode') || p.text === placeholder ||
  (p.type === 'command_reply' && /^(?:项目论文|最近同步的论文) · /.test(p.text)));

export function paperList(snapshot, at, mode, citation, excluded) {
  if (typeof snapshot?.revision !== 'string' || !snapshot.revision.trim() || !positive(snapshot.at) ||
      snapshot.at > at || at - snapshot.at >= 86400000 || !Array.isArray(snapshot.items) ||
      !['project', 'recent'].includes(mode)) return null;
  const project = mode === 'project';
  if (project && snapshot.projectConfigured !== true) return { error: '请先在论文模块配置项目关键词并完成同步。' };
  const source = project ? snapshot.items.filter(item => item?.projectMatch === true)
    .sort((a, b) => Number(b.githubMention === true) - Number(a.githubMention === true)) : snapshot.items;
  const items = [], lines = [];
  for (const item of source) {
    const row = citation(item);
    if (!row || excluded?.has(row.id) || items.some(p => p.id === row.id)) continue;
    items.push(row);
    lines.push(items.length + '. ' + row.title + '\n' + row.link);
    if (project && item.githubMention === true) lines.push('摘要提及 GitHub 链接，未核实代码或许可。');
    if (items.length === 3) break;
  }
  if (!items.length) return { error: project ? '本批符合项目关键词且可核对的论文有 0 篇。' : '本次没有带可核对 arXiv 编号或 DOI 的论文。' };
  const header = (project ? '项目论文' : '最近同步的论文') + ' · ' + new Date(snapshot.at).toLocaleString('zh-CN');
  if (project) lines.unshift('本批按已配置关键词筛选，列出 ' + items.length + ' 篇可核对的论文。');
  const text = [header, ...lines,
    '30 分钟内可说“第一篇放进文献库”，也可加“，明天 18:00 提醒我复现”或“，周末提醒我复现”。',
    '可问“刚才第一篇是什么”。要在已授权的桌面对话里追问，请单独发送“共享论文列表到对话”。'].join('\n');
  return { revision: snapshot.revision, items, text };
}

export function matchesPaperList(payload, list) {
  return !!list?.items?.length && payload.paperRevision === list.revision && payload.text === list.text &&
    Object.keys(payload).sort().join(',') === 'owner,paperMode,paperRevision,text,type,validUntil';
}

// A later unsent list, a late delivery or an automatic paper push makes
// "the second paper" ambiguous. Never fall back to an earlier receipt.
const competingList = 'SELECT 1 FROM outbox WHERE key=? AND id<>? AND (id>? OR sent_at>=?) ' +
  "AND kind IN ('commitment-reply','notice') AND CASE WHEN json_valid(payload_json) THEN " +
  "json_type(payload_json,'$.paperRevision') IS NOT NULL OR json_type(payload_json,'$.paperMode') IS NOT NULL OR " +
  "json_extract(payload_json,'$.text') GLOB '最近同步的论文 · *' OR json_extract(payload_json,'$.text') GLOB '项目论文 · *' OR " +
  "json_extract(payload_json,'$.lifeNotice')='life-push-paper' ELSE 1 END LIMIT 1";

function nextSaturday(at) {
  const day = new Date(at);
  day.setDate(day.getDate() + (6 - day.getDay()));
  day.setHours(10, 0, 0, 0);
  if (+day <= at) day.setDate(day.getDate() + 7);
  return +day;
}

export function createPaperSession({ db, outbox, owner, target, allowed, canRemind, now, formatTime,
  list, saved, savedIds, projectPaperPolicy: policy }) {
  // One live list and one unconsumed proposal per owner service. A fresh
  // service cannot reconstruct either from old outbox text after restart.
  let latest, offer, offerTimer, listTimer;
  function dropOffer() { clearTimeout(offerTimer); offer = null; }
  function clear() { clearTimeout(listTimer); latest = null; dropOffer(); }
  function register(entry) {
    clear();
    latest = entry;
    listTimer = setTimeout(clear, entry.until + lifetime - now());
    listTimer.unref?.();
  }
  function observeOwner(principal) {
    if (latest && latest.owner !== principal) clear();
  }
  function changed(id) {
    if (offer?.paper.id === id) dropOffer();
  }
  function capture(event) {
    const entry = latest?.event === event ? latest : offer?.event === event ? offer : null;
    if (!entry || entry.sent) return;
    try {
      const row = outbox.findByDedupe(event);
      if (row?.state === 'sent') entry.sent = { id: row.id, at: row.sentAt, message: row.result?.message_id };
    } catch { clear(); }
  }
  function matches(item, entry) {
    const p = item?.payload;
    if (!entry || entry.owner !== owner() || entry.key !== target() || item?.key !== entry.key ||
        item.dedupeKey !== entry.event || !positive(item.id) || !positive(item.createdAt) ||
        item.createdAt < entry.at || item.createdAt > now()) return false;
    if (!entry.notice) return item.kind === kind && p?.type === 'command_reply' && p.owner === entry.owner;
    return item.kind === 'notice' && p?.lifeNotice === 'life-push-paper' && p.batch === entry.notice.batch &&
      p.partCount === 1 && p.transport === 'ws' && p.text === entry.placeholder &&
      typeof p.guardId === 'string' && /^[a-f0-9]{64}$/.test(p.guardId) && !item.receiptConflict &&
      outbox.validLifeNotice(item) === true;
  }

  // A scheduled list has a single normal life-notice receipt. It never
  // borrows a manual reply or a different delivery from the same day.
  function authorized(notice) {
    const route = policy?.route?.();
    if (!allowed() || route?.mode !== 'project' || route.grant !== notice.grant ||
        (route.since != null && (!positive(route.since) || route.since > notice.scheduledAt)) ||
        notice.scheduledAt > now() || policy.accepts(notice) !== true) return false;
    const zone = policy.status?.()?.timezone;
    if (!zone) return true; // accepts also validates the scheduler's day.
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    return day.format(notice.scheduledAt) === notice.slot && day.format(now()) === notice.slot;
  }

  function prepare(input) {
    try {
      const { revision, grant, slot, scheduledAt, batch, exclude = [] } = input || {};
      const key = target(), principal = owner(), at = now(), event = batch + '#0';
      if (!principal || key !== 'private:' + principal.slice(6) || !positive(at) || !positive(scheduledAt) ||
          typeof revision !== 'string' || !revision.trim() || typeof grant !== 'string' || !/^[a-f0-9]{32}$/.test(grant) ||
          typeof slot !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(slot) || typeof batch !== 'string' ||
          !/^life-notice:[a-f0-9]{64}$/.test(batch) || latest?.event === event || outbox.findByDedupe(event) ||
          !Array.isArray(exclude) || exclude.some(id => typeof id !== 'string' || !/^p_[a-f0-9]{16}$/.test(id))) return null;
      const notice = Object.freeze({ revision, grant, slot, scheduledAt, batch });
      if (!authorized(notice)) return null;
      const excluded = new Set([...exclude, ...savedIds()]);
      const page = list('project', excluded);
      if (page?.revision !== revision || !page.items?.length || principal !== owner() || !authorized(notice)) return null;
      const text = '待核对项目论文 ' + randomBytes(16).toString('hex');
      const ids = page.items.map(item => item.id);
      register({ owner: principal, key, event, at, mode: 'project', revision, text: page.text, until: at + 86400000,
        notice, placeholder: text, history: [...exclude], excluded, ids });
      return { text, ids: [...ids] };
    } catch { return null; }
  }

  function noticePage(entry, item) {
    if (entry !== latest || !authorized(entry.notice) || now() < entry.at || now() >= entry.until) return null;
    // Before dispatch, changing the candidate set invalidates the envelope.
    // After dispatch, use the frozen exclusions so saving #1 cannot move #2.
    const excluded = item.state === 'sent' ? entry.excluded : new Set([...entry.history, ...savedIds()]);
    const page = list('project', excluded);
    if (page?.revision !== entry.revision || page.text !== entry.text ||
        page.items.length !== entry.ids.length || page.items.some((row, i) => row.id !== entry.ids[i])) return null;
    return page;
  }

  function resolve(item) {
    const entry = latest;
    if (!entry?.notice || item?.dedupeKey !== entry.event || item.state !== 'sending') return null;
    try {
      const actual = outbox.findByDedupe(entry.event);
      if (actual?.state === 'sending' && actual.id === item.id && actual.createdAt === item.createdAt &&
          matches(item, entry) && noticePage(entry, item) &&
          !db.get(competingList, entry.key, item.id, item.id, now() + 1)) {
        entry.dispatchId = item.id;
        return entry.text;
      }
    } catch { /* Refuse the stale notice without leaking provider data. */ }
    if (latest === entry) clear();
    return null;
  }

  function receipt(entry, validate) {
    const item = outbox.findByDedupe(entry.event);
    const id = item?.result?.message_id;
    if (!matches(item, entry) || item.id !== entry.dispatchId || !validate(item) || item.state !== 'sent' || item.receiptConflict ||
        !positive(item.sentAt) || item.sentAt < item.createdAt || item.sentAt >= entry.until || item.sentAt > now() ||
        item.updatedAt !== item.sentAt || !message(id) || !/^-?[1-9]\d*$/.test(String(id))) return null;
    if (!entry.sent) entry.sent = { id: item.id, at: item.sentAt, message: id };
    if (entry.sent.id !== item.id || entry.sent.at !== item.sentAt || entry.sent.message !== id) return null;
    return item;
  }

  function current(entry, item) {
    if (entry?.notice) {
      if (item?.state !== 'sent') return null;
      try {
        if (matches(item, entry)) return noticePage(entry, item);
      } catch { /* The source or grant could not be rechecked. */ }
      return null;
    }
    if (!matches(item, entry) || !allowed() || now() < entry.at || now() >= entry.at + lifetime + 5 * minute) return null;
    const page = list(entry.mode), p = item.payload;
    if (p.paperMode !== entry.mode || p.validUntil !== entry.until || p.paperRevision !== entry.revision ||
        p.text !== entry.text || !matchesPaperList(p, page)) return null;
    return page;
  }

  function delivered() {
    const entry = latest;
    if (!entry) return null;
    try {
      let page;
      const item = receipt(entry, row => !!(page = current(entry, row)));
      if (item && now() < item.sentAt + lifetime && !db.get(competingList, entry.key, item.id, item.id, item.sentAt)) {
        return { item, page };
      }
    } catch { /* A damaged receipt must not permit fallback. */ }
    if (entry.notice && entry === latest) clear();
    return null;
  }

  // Read-only follow-ups share the exact same receipt and competing-list
  // checks as saving an item. Never reconstruct a list from a new feed.
  function detailSource() {
    const source = delivered();
    if (!source || !latest) {
      if (latest?.sent) clear();
      return null;
    }
    const { item, page } = source;
    return { page, mode: latest.mode, event: item.dedupeKey, id: item.id,
      sentAt: item.sentAt, message: String(item.result.message_id), until: item.sentAt + lifetime };
  }

  function verifiedOffer() {
    if (!offer || now() < offer.at || now() >= offer.until || !canRemind()) return false;
    const source = delivered();
    return !!source && source.item.id === offer.source && source.item.sentAt === offer.listSentAt &&
      source.item.result.message_id === offer.gateway && saved(offer.paper.id) === offer.saved;
  }

  function validApproval(item) {
    const p = item.payload;
    return p?.text === placeholder && Object.keys(p).sort().join(',') === 'owner,paperApproval,text,type' &&
      p.paperApproval === proof(offer.secret, item.dedupeKey);
  }

  function delivery(item) {
    if (!Object.hasOwn(item.payload, 'paperApproval')) {
      if (current(latest, item) && now() < latest.until) {
        latest.dispatchId = item.id;
        return item.payload.text;
      }
      return null;
    }
    if (!verifiedOffer() || !validApproval(item) || !matches(item, { ...offer, event: item.dedupeKey })) return null;
    if (item.dedupeKey !== offer.event && !receipt(offer, validApproval)) return null;
    if (item.dedupeKey === offer.event) offer.dispatchId = item.id;
    return offer.body;
  }

  function reply({ text, eventId, messageId, reference, payload, commit, save }) {
    const at = now(), key = target(), principal = owner(), event = keyOf(eventId);
    const fresh = message(messageId) && positive(reference) && reference <= at && at - reference < lifetime;
    const newer = item => fresh && reference > item.sentAt && item.dedupeKey !== event &&
      String(item.result.message_id) !== String(messageId);
    const preview = proposal => {
      payload.paperApproval = proof(proposal.secret, event);
      return placeholder;
    };
    if (!allowed() || !fresh) {
      commit(clear);
      return !fresh ? unavailable : offline;
    }
    if (['今日论文', '今天的论文', '项目论文'].includes(text)) {
      const mode = text === '项目论文' ? 'project' : 'recent';
      const page = list(mode);
      if (!page?.items?.length) { commit(clear); return page?.error || offline; }
      payload.paperMode = mode;
      payload.paperRevision = page.revision;
      payload.validUntil = at + 5 * minute;
      const entry = { owner: principal, key, event, at, mode, text: page.text, revision: page.revision, until: payload.validUntil };
      commit(() => register(entry));
      return page.text;
    }
    if (/^(?:确认|取消|拒绝|查询)复现/.test(text)) {
      if (!verifiedOffer()) { commit(dropOffer); return noApproval; }
      const approval = receipt(offer, validApproval);
      if (!approval || !newer(approval)) return '无法核实申请回执或确认时间。如刚收到，请稍等 1 秒再另发新消息。';
      if (text === '查询复现') return preview(offer);
      if (text === '取消复现' || text === '拒绝复现') {
        commit(dropOffer);
        return '已取消待确认的复现申请，没有新增收藏或提醒。';
      }
      if (text !== '确认复现 ' + offer.code) return '确认码不匹配。可发“查询复现”核对，或发“取消复现”。';
      const { paper, due } = offer;
      commit(dropOffer);
      return save(paper, due);
    }
    const selected = pick.exec(text);
    if (!selected) return '可以说“第一篇放进文献库，明天 18:00 提醒我复现”。';
    const source = delivered();
    if (!source) { commit(clear); return unavailable; }
    if (!newer(source.item)) return unavailable;
    const index = Number(selected[1]) || ' 一二三'.indexOf(selected[1]);
    const paper = source.page.items[index - 1];
    if (!paper) return '列表中没有这篇论文。';
    if (selected[2] !== '周末') return save(paper, selected[2]);
    if (!canRemind()) return '请先启用委托和提醒，并检查消息存储。';
    const due = nextSaturday(reference);
    const until = Math.min(at + 10 * minute, source.item.sentAt + lifetime, due);
    if (until <= at) return unavailable;
    const code = randomBytes(6).toString('hex');
    const next = { owner: principal, key, event, at, until, due, code, paper, saved: saved(paper.id),
      source: source.item.id, listSentAt: source.item.sentAt, gateway: source.item.result.message_id,
      secret: randomBytes(32), body: [
        '复现待确认 · ' + paper.id, paper.title, paper.link,
        '确认后收藏，计划在周六 ' + formatTime(due) + '（本机时间）提醒一次，静默时段顺延。',
        '请在 ' + formatTime(until) + ':' + String(new Date(until).getSeconds()).padStart(2, '0') +
          ' 前另发“确认复现 ' + code + '”或“取消复现”。可发“查询复现”核对。',
      ].join('\n') };
    commit(() => {
      dropOffer();
      offer = next;
      offerTimer = setTimeout(dropOffer, until - now());
      offerTimer.unref?.();
    });
    return preview(next);
  }
  return { reply, delivery, observeOwner, capture, changed, detailSource, projectPapers: { prepare, resolve } };
}
