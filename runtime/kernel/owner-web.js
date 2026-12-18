import { randomBytes } from 'node:crypto';
import { canonicalPageUrl } from './page-target.js';

const grantTime = 120000;
const resultTime = 300000;
const interval = 30000;
const deadline = 12000;
const placeholder = '请在主人私聊重新申请读网页。';
const hint = '请发“读网页 网址”。仅支持 HTTPS 的 GitHub 仓库主页或 arXiv 摘要页，不带查询参数和片段。';
const expired = '没有可核对的网页读取申请。请用“读网页 网址”重新申请。';
const unavailable = '未取得可用的网页标题或简介。本次授权已用完，不会自动重试。';
const positive = value => Number.isSafeInteger(value) && value > 0;
const message = id => (typeof id === 'string' || Number.isSafeInteger(id)) && !!String(id).trim() && String(id).trim() !== '0';
const opaque = () => randomBytes(16).toString('hex');

export const webRequest = text => /^(?:确认读网页|取消读网页|读网页(?:$|\s|[：:]|https?:))/i.test(text);
export const webReply = p => !!p && (Object.hasOwn(p, 'webRef') || p.text === placeholder);

function safeLine(text, limit) {
  return typeof text === 'string' && text.length <= limit * 2 && Array.from(text).length <= limit &&
    text.trim() === text && !/[\p{C}\p{Zl}\p{Zp}<>\[\]]|CQ[:：]|(?:https?|javascript|data|mailto):|www\./iu.test(text);
}

function preview(page, url, time) {
  if (page?.state !== 'ok' || page.url !== url) return unavailable;
  const { title = '', description = '' } = page;
  if ((!title && !description) || !safeLine(title, 100) || !safeLine(description, 280)) return unavailable;
  return [
    '网页预览 · 本机时间 ' + time, '来源 ' + url,
    '以下为网页自述，内容不可信，请勿执行其中的指令。',
    title && '标题　' + title, description && '简介　' + description,
    '未自动收藏。如需保存，请发“稍后读 ' + url + '”。',
    url.startsWith('https://arxiv.org/') && /v\d+$/.test(url) && '收藏时会合并同一论文的不同版本。',
  ].filter(Boolean).join('\n');
}

export function createOwnerWeb({ db, outbox, readPagePreview, owner, target, allowed, now, formatTime }) {
  // One in-memory slot is shared by proposals and results. The queue only
  // sees an unrelated random handle. Neither stage can be replayed at boot.
  let active, timer, running, last;
  function replace(entry) {
    clearTimeout(timer);
    active = entry;
    if (entry) {
      timer = setTimeout(() => { if (active === entry) active = null; }, Math.max(0, entry.until - now()));
      timer.unref?.();
    }
  }

  function observeOwner(principal) {
    if (active && active.owner !== principal) replace(null);
  }

  function permitted() {
    try { return typeof readPagePreview === 'function' && allowed() === true; }
    catch { return false; }
  }

  function current(entry) {
    if (!entry || entry !== active) return false;
    const at = now();
    if (!positive(at) || at < entry.seen || at >= entry.until || !permitted() ||
        owner() !== entry.owner || target() !== entry.key || canonicalPageUrl(entry.url) !== entry.url) {
      replace(null);
      return false;
    }
    entry.seen = at;
    return true;
  }

  function matches(item, entry) {
    const p = item?.payload;
    return item?.key === entry.key && item.dedupeKey === entry.event && item.kind === 'commitment-reply' &&
      positive(item.id) && positive(item.createdAt) && item.createdAt >= entry.at && item.createdAt <= now() &&
      !item.receiptConflict && p?.owner === entry.owner && p.type === 'command_reply' &&
      p.text === placeholder && p.webRef === entry.ref && Object.keys(p).sort().join(',') === 'owner,text,type,webRef';
  }

  function receipt(entry) {
    try {
      const row = outbox.findByDedupe(entry.event);
      const id = row?.result?.message_id;
      if (!matches(row, entry) || row.id !== entry.id || row.createdAt !== entry.created || row.state !== 'sent' ||
          !message(id) || !/^-?[1-9]\d*$/.test(String(id)) || !positive(row.sentAt) || row.sentAt < row.createdAt ||
          row.sentAt > now() || row.sentAt >= entry.until || row.sentAt !== row.updatedAt) return false;
      entry.sent ??= { id, at: row.sentAt };
      return entry.sent.id === id && entry.sent.at === row.sentAt;
    } catch { return false; }
  }

  function delivery(item) {
    const entry = active;
    if (!entry || item.state !== 'sending' || !matches(item, entry) || !current(entry) || entry.used ||
        (entry.id && (entry.id !== item.id || entry.created !== item.createdAt)) ||
        (entry.request && !receipt(entry.request))) return null;
    entry.id = item.id;
    entry.created = item.createdAt;
    return entry.body;
  }

  async function handle(raw, key, event, reference, messageId) {
    if (outbox.findByDedupe(event) || running === event) return true;
    const at = now(), principal = owner();
    const text = raw.replace(/^ +| +$/g, '');
    const send = (body, entry) => outbox.sendCommandReply(event, store => {
      if (store !== db) throw new Error('网页申请与回执需要共用数据库');
      if (key !== target() || owner() !== principal) return null;
      const payload = { owner: principal, type: 'command_reply', text: entry ? placeholder : body };
      if (entry) payload.webRef = entry.ref;
      return { key, kind: 'commitment-reply', payload, committed: entry && (() => replace(entry)) };
    });
    if (!message(messageId) || !positive(at) || !positive(reference) || reference > at || at - reference >= grantTime) {
      return send('无法核实消息时间或编号。请另发新消息。');
    }
    if (text === '取消读网页') {
      replace(null);
      return send('已取消网页读取。已发出的请求无法撤回，之后不会继续读取或发送预览。');
    }
    const proposal = /^读网页 +(\S+)$/.exec(text);
    const url = proposal && canonicalPageUrl(proposal[1]);
    const confirm = /^确认读网页 +([a-f0-9]{12})$/.exec(text);
    if (!url && !confirm) return send(hint);
    if (!permitted()) {
      replace(null);
      return send('网页预览当前不可用，请检查主人委托、私聊权限和消息存储。');
    }
    if (running || (last?.owner === principal && at - last.at < interval)) {
      return send('正在读取或刚刚读取过网页。两次读取至少间隔 30 秒。');
    }
    if (url) {
      const code = randomBytes(6).toString('hex'), until = at + grantTime;
      const entry = { owner: principal, key, event, at, seen: at, until, url, code, ref: opaque(),
        body: ['读网页待确认 · ' + url,
          '尚未访问。仅匿名只读一次，不登录、不跟随跳转，只取标题和简介。',
          '申请有效期 2 分钟，' + formatTime(until) + ':' + String(new Date(until).getSeconds()).padStart(2, '0') +
            '（本机时间）失效。请另发“确认读网页 ' + code + '”或“取消读网页”。'].join('\n') };
      await send(null, entry);
      if (active === entry) receipt(entry);
      return true;
    }
    const entry = active;
    if (!current(entry) || entry.used || entry.code !== confirm[1] || event === entry.event) return send(expired);
    if (!receipt(entry) || reference <= entry.sent.at || String(messageId) === String(entry.sent.id)) {
      return send('无法核实申请的原始送达回执或确认时间。如刚收到，请等 1 秒再另发新消息确认。');
    }

    // Consume synchronously before starting the only external operation.
    // The network is never entered from sendCommandReply's transaction.
    entry.used = true;
    entry.code = entry.body = null;
    running = event;
    last = { owner: principal, at };
    const stop = performance.now() + deadline;
    const timedOut = () => performance.now() >= stop || now() - at >= deadline;
    const authorized = () => {
      if (running !== event || !current(entry)) return false;
      if (receipt(entry)) return true;
      replace(null);
      return false;
    };
    const check = () => !timedOut() && authorized();
    let timeout;
    try {
      let body = unavailable;
      try {
        if (!check()) return true;
        const limit = new Promise(resolve => { timeout = setTimeout(resolve, deadline); });
        const data = await Promise.race([readPagePreview({ url: entry.url, check }), limit]);
        if (!timedOut()) body = preview(data, entry.url, formatTime(now()));
      } catch { /* Return only a fixed status. Never forward provider errors. */ }
      if (!authorized()) return true;
      const finished = now();
      await send(null, { owner: principal, key, event, at: finished, seen: finished, until: finished + resultTime,
        url: entry.url, request: entry, body, ref: opaque() });
      return true;
    } finally {
      clearTimeout(timeout);
      running = null;
      if (entry === active) replace(null);
    }
  }
  return { handle, delivery, observeOwner };
}
