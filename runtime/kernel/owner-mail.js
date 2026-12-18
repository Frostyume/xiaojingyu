import { createHash, randomBytes } from 'node:crypto';
import { createMailApi, displayMailText, mailAddress } from './mail-api.js';
import { createMailVault, mailAlias } from './mail-vault.js';
import { createQqReader } from './qq-mail-reader.js';
import { qqMailAvailable } from './qq-mail-runtime.js';
import { createDesktopMail } from './owner-mail-desktop.js';
import { importantMailRequest, mailBriefAlias, sensitiveMailSubject } from './mail-input.js';
import { mailBrief } from './mail-brief.js';

const minute = 60000;
const today = /^今天哪些邮件需要我处理(?:[，,]?和日程冲突吗)?[？?]?$/;
const query = /^(?:查邮件|查看邮件|未读邮件)(?:\s+(\S+)(?:\s+(和日程冲突吗)[？?]?)?)?$/;
const draftRequest = /^(?:草拟回复|回复草稿)\s+(m_[0-9a-f]{12})\s+(.+)$/;
const preview = /^(查看|删除)草稿\s+(d_[0-9a-f]{12})$/;
const draftList = /^我的草稿(?:\s+(\S+))?$/;
const scope = 'whale-mail:';
const tag = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const hint = '发送“我的邮箱”“查邮件 账户别名”“草拟回复 邮件编号 正文”“我的草稿 账户别名”或“查看草稿 草稿编号”。仅保存本地草稿。';
const offline = '邮箱未连接或授权已变更。请在本机核对账户、凭据、权限和网络。';
const qqSetup = '本机缺少兼容的 QQ 邮箱读取组件，请在本机核对安装。请勿在 QQ 中发送邮箱授权码。';
const qqFailed = '未能核对 QQ 邮箱的未读邮件，请在本机检查账户授权、读取组件和网络。';
const notFound = '该编号已过期或不属于当前账户，请重新查询。';
const briefGuide = '本次没有查信。请先用“我的邮箱”核对别名，再发“查邮件 账户别名 今日重点”。只按未读邮件头抽样提示，不代表完整收件箱。也可在 DSH 邮件中心单独授权后查未读。';

export function mailRequest(text) {
  return importantMailRequest(text) || today.test(text) ||
    /^(我的邮箱|查邮件|查看邮件|未读邮件|草拟回复|回复草稿|我的草稿|查看草稿|删除草稿)(?:\s|$)/.test(text);
}

function short(value, length) {
  return value.length <= length ? value : value.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function maskedAddress(address) {
  if (!address) return '待核对';
  return short(address[0] + '***@' + address.split('@')[1], 32);
}

const hiddenTitle = '可能含隐私，标题已隐藏，请到邮箱核对';

function meeting(item, snapshot, now) {
  if (!snapshot) return '日程未同步';
  // Compare only a single, explicit local time interval in today's title.
  const ranges = [...item.subject.matchAll(/今天\s*([01]?\d|2[0-3])[:：]([0-5]\d)\s*[-–至]\s*([01]?\d|2[0-3])[:：]([0-5]\d)(?!\d)/g)];
  if (ranges.length !== 1 || /UTC|GMT|时区|北京时间以外|当地时间/i.test(item.subject)) return '需核对时间';
  const [, a, b, c, d] = ranges[0], start = new Date(now), end = new Date(now);
  start.setHours(Number(a), Number(b), 0, 0);
  end.setHours(Number(c), Number(d), 0, 0);
  if (start >= end || start.getHours() !== Number(a) || end.getHours() !== Number(c)) return '需核对时间';
  return snapshot.intervals.some(e => start < e.end && end > e.start) ? '与日程重叠' : '该时段未见重叠';
}

function draftText(d) {
  const hidden = sensitiveMailSubject(d.subject);
  return ['本地草稿 ' + d.id + ' · 尚未发送', '账户 ' + d.alias + ' · ' + d.address,
    '原发件人 ' + d.from, '回复给 ' + d.replyTo + (d.replyTo !== d.from ? '（与发件人不同，请核实）' : ''),
    '主题 ' + (hidden ? hiddenTitle : d.subject), hidden || sensitiveMailSubject(d.body) ?
      '正文可能含隐私，已隐藏，请在本机核对。' : '正文 ' + d.body, '无附件。删除请发“删除草稿 ' + d.id + '”。'].join('\n');
}

// Never seal a reader response wholesale. Only these headers may enter a local mail reference.
function headers(data) {
  if (!Array.isArray(data?.items) || data.items.length > 5 || typeof data.more !== 'boolean') throw new Error(qqFailed);
  const items = data.items.map(({ from, replyTo, subject, at }) => {
    if (typeof subject !== 'string' || !Number.isSafeInteger(at) || at <= 0 || at >= 253402300800000) throw new Error(qqFailed);
    const sender = mailAddress(from);
    return { from: sender, replyTo: sender ? mailAddress(replyTo) : null,
      subject: displayMailText(subject, 120) || '（无主题）', at };
  });
  return { items, more: data.more };
}

export function createOwnerMail({ db, outbox, owner, target, allowed, now, formatTime, calendar,
  stateDir, keyFile, vault = keyFile && createMailVault({ stateDir, keyFile, now }), api = createMailApi({ now }),
  qqReader = createQqReader(), qqAvailable = qqMailAvailable }) {
  const pending = new Map(), checking = new Set();
  const qqReady = () => {
    try { return qqAvailable() === true && typeof qqReader?.list === 'function'; }
    catch { return false; }
  };
  const rows = principal => vault?.list(principal) || [];
  const live = r => allowed() && owner() === r.owner && vault.get(r.owner, r.alias)?.grant === r.grant;
  const lookup = (principal, id) => {
    const found = rows(principal).find(item => item.grant === id);
    const row = found && vault.get(principal, found.alias);
    return row?.grant === id ? row : null;
  };
  function store(row, prefix, item, ttl) {
    const id = prefix + '_' + randomBytes(6).toString('hex');
    const until = Math.min(row.until, now() + ttl);
    const saved = { ...item, id, until, atSaved: now() };
    const sealed = vault.box(row, id, saved);
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', scope + id, JSON.stringify({ until, grant: row.grant, sealed }));
    return saved;
  }
  function read(id, principal, expected) {
    const raw = db.get('SELECT value FROM meta WHERE key=?', scope + id);
    if (!raw) return null;
    const { grant, until, sealed } = JSON.parse(raw.value);
    const account = expected ?? lookup(principal, grant);
    if (!account || account.owner !== principal || account.grant !== grant || now() >= until || until > account.until) return null;
    const item = vault.unbox(account, id, sealed);
    return item.id === id && item.until === until && now() >= item.atSaved ? { account, item } : null;
  }

  const saveHeader = (account, item) => store(account, 'm', item, 30 * minute);
  function saveDraft(account, item, body) {
    if (!item.from || !item.replyTo || !body || body.length > 400 || displayMailText(body, 400) !== body) return null;
    return store(account, 'd', { from: item.from, replyTo: item.replyTo, address: account.address,
      alias: account.alias, subject: /^re:/i.test(item.subject) ? item.subject : 'Re: ' + item.subject, body }, 7 * 86400000);
  }
  function removeDraft(id) {
    if (db.run('DELETE FROM meta WHERE key=?', scope + id).changes !== 1) throw new Error('草稿删除未提交');
  }

  function page(row, data, withAgenda) {
    const at = now(), snapshot = withAgenda ? calendar() : null;
    const items = data.items.filter(item => !withAgenda || new Date(item.at).toDateString() === new Date(at).toDateString());
    const qq = row.provider === 'qq';
    const range = qq ? 'QQ 邮箱只读抽样（收件箱最近 100 封中最多 5 封未读）' : '收件箱未读抽样（最多 5 封）';
    const lines = ['账户 ' + row.alias + ' · ' + range + (data.more ? '，还有其他邮件' : '')];
    if (withAgenda) lines.push('仅核对抽样中今天收到的邮件，按标题中的“今天 14:00-15:00”和本机时区比较。是否需处理由你确认。');
    if (!items.length) lines.push('本次抽样无匹配记录。');
    let references = 0;
    for (const item of items) {
      if (sensitiveMailSubject(item.subject)) {
        lines.push(formatTime(item.at) + ' · ' + maskedAddress(item.from), hiddenTitle);
        continue;
      }
      const { id } = saveHeader(row, item);
      references++;
      const mismatch = item.replyTo && item.replyTo !== item.from;
      lines.push(id + ' · ' + formatTime(item.at) + ' · ' + (item.from || '发件人需核对'),
        '标题「' + item.subject + '」' + (withAgenda ? ' · ' + meeting(item, snapshot, at) : ''));
      if (!item.replyTo) lines.push('回复地址无法确认，不能生成回复草稿。');
      else if (mismatch) lines.push('指定回复地址不同 · ' + item.replyTo);
    }
    if (references) lines.push('邮件标题来自外部。30 分钟内可发“草拟回复 邮件编号 正文”，草稿仅保存在本机。');
    return { text: lines.join('\n'), agenda: snapshot?.revision || null, day: withAgenda ? new Date(at).toDateString() : null,
      ...(qq && { qqHeaders: true }) };
  }

  // Reuse exactly this account's existing unread sample. Only matching local
  // day headers get a short-lived reference. No calendar or draft is opened.
  function briefPage(row, data, started) {
    const at = now(), briefDay = new Date(started).toDateString();
    if (at < started || new Date(at).toDateString() !== briefDay) throw new Error(offline);
    const safe = headers(data), report = mailBrief(safe.items, safe.more, at);
    const qq = row.provider === 'qq';
    const range = qq ? 'QQ 邮箱只读抽样（收件箱最近 100 封中最多 5 封未读）' : '收件箱未读抽样（最多 5 封）';
    const lines = [
      '今日邮件重点 · ' + report.day + '（桥接本机时间）',
      '账户 ' + row.alias + ' · ' + range + (report.more ? '，还有其他邮件' : ''),
      '仅按邮件头提示，不代表完整收件箱。抽样 ' + report.total + ' 封，非今天 ' + report.outside +
        ' 封，时间待核对 ' + report.unknown + ' 封。',
    ];
    let references = 0;
    for (const [title, group] of [['优先核对', report.priority], ['其余标题', report.ordinary]]) {
      if (!group.length) continue;
      lines.push(title + ' · ' + group.length + ' 封');
      for (const { row: item, time, reason, advice } of group) {
        const hidden = sensitiveMailSubject(item.subject);
        const prefix = hidden ? '' : saveHeader(row, item).id + ' · ';
        if (!hidden) references++;
        lines.push(prefix + time + ' · 发件人 ' + maskedAddress(item.from),
          '标题「' + (hidden ? hiddenTitle : short(item.subject, 64)) + '」' + (reason ? ' · ' + reason : ''), advice);
        if (!item.replyTo) lines.push('回复地址待核对，不能生成回复草稿。');
        else if (item.replyTo !== item.from) lines.push('回复地址与发件人不同 · ' + maskedAddress(item.replyTo));
      }
    }
    if (!report.priority.length && !report.ordinary.length) lines.push('本次抽样没有可核实为今天收到的未读邮件。');
    else if (references) lines.push('邮件标题来自外部。核实收件人后，30 分钟内可发“草拟回复 邮件编号 正文”。只存本地草稿，不发信。');
    return { text: lines.join('\n'), briefDay, ...(qq && { qqHeaders: true }) };
  }

  function recentDrafts(row) {
    const records = db.all("SELECT key FROM meta WHERE key GLOB 'whale-mail:d_*' AND json_extract(value,'$.grant')=? " +
      "AND json_extract(value,'$.until')>? ORDER BY rowid DESC LIMIT 6", row.grant, now());
    const items = records.slice(0, 5).map(({ key }) => read(key.slice(scope.length), row.owner, row)?.item);
    if (items.some(item => !item)) throw new Error(offline);
    return { items, more: records.length > 5 };
  }
  function drafts(row) {
    const { items } = recentDrafts(row);
    return {
      text: [row.alias + ' · 最近本地草稿（最多 5 份）', ...items.map(d => d.id + ' · ' +
        (sensitiveMailSubject(d.subject) ? hiddenTitle : d.subject)),
        !items.length ? '没有有效草稿。' : '发“查看草稿 编号”核对正文。'].join('\n'),
      drafts: items.map(d => d.id),
    };
  }

  function prepare(text, principal, row, data, started) {
    const source = draftRequest.exec(text), show = preview.exec(text);
    if (source || show) {
      const found = read(source?.[1] || show[2], principal);
      if (!found) return { plain: notFound };
      const { account, item } = found;
      if (source) {
        if (sensitiveMailSubject(item.subject)) return { plain: hiddenTitle + '。未创建草稿。' };
        if (!item.replyTo) return { plain: '无法确认唯一回复地址，未创建草稿。' };
        const draft = saveDraft(account, item, source[2].trim());
        if (!draft) {
          return { plain: '请提供 1 到 400 字单行纯文本，不含方括号、连续空格或控制字符。未保存。' };
        }
        return { row: account, text: draftText(draft), drafts: [draft.id] };
      }
      if (show[1] === '删除') {
        removeDraft(item.id);
        return { plain: '已删除这份本地草稿，已发送到 QQ 的预览可能仍然保留。' };
      }
      return { row: account, text: draftText(item), drafts: [item.id] };
    }
    if (text === '我的邮箱') {
      const list = rows(principal);
      if (!list.length) return { plain: offline };
      return {
        row: lookup(principal, list[0].grant), catalog: tag(list),
        text: ['本机邮件授权（仅查邮件头，连接状态在查询时核对）',
          ...list.map(i => i.alias + ' · ' + i.provider + ' · 至 ' + formatTime(i.until)), hint].join('\n'),
      };
    }
    if (row && live(row)) {
      if (data && mailBriefAlias(text)) return { row, ...briefPage(row, data, started) };
      if (data) return { row, ...page(row, data, today.test(text) || !!query.exec(text)?.[2]) };
      if (draftList.test(text)) return { row, ...drafts(row) };
    }
    return { plain: hint };
  }

  function execute(text, key, principal, dedupeKey, result) {
    return outbox.sendCommandReply(dedupeKey, storeDb => {
      if (storeDb !== db) throw new Error('邮件回复必须与委托共用数据库');
      if (owner() !== principal || key !== target()) return null;
      const payload = { type: 'command_reply', owner: principal };
      const plain = result.plain || (!allowed() ? offline : null);
      const reply = plain ? { plain } : prepare(text, principal, result.row, result.data, result.started);
      if (reply.plain) payload.text = reply.plain;
      else {
        const { row, ...content } = reply;
        if (!row || !live(row)) throw new Error('邮箱授权已失效');
        const time = now();
        payload.text = '请在主人私聊重新核对邮件。';
        payload.mail = { grant: row.grant, sealed: vault.box(row, dedupeKey, { ...content, time, protectedHeaders: true }) };
      }
      return { key, kind: 'commitment-reply', payload };
    });
  }

  // Both channels use the same grant lock, identity checks and token rotation.
  // No SQLite transaction spans a remote operation.
  async function load(row, authorized, finish) {
    const { grant, provider } = row;
    if (checking.has(grant)) throw new Error(offline);
    checking.add(grant);
    const check = () => {
      if (authorized() !== true || !live(row) || row.grant !== grant || row.provider !== provider ||
          (provider === 'qq' && !qqReady())) throw new Error(offline);
      return true;
    };
    try {
      check();
      let data;
      if (provider === 'qq') {
        data = headers(await qqReader.list(row, check));
      } else {
        if (row.expires <= now() + minute) {
          const tokens = await api.refresh(row, check);
          check();
          row = vault.rotate(row, tokens);
          check();
        }
        data = await api.list(row, check);
      }
      check();
      return finish(row, data);
    } finally { checking.delete(grant); }
  }

  async function run(text, key, principal, dedupeKey) {
    if (outbox.findByDedupe(dedupeKey)) return true;
    const finish = result => execute(text, key, principal, dedupeKey, result);
    if (importantMailRequest(text)) return finish({ plain: briefGuide });
    if (!vault || !allowed()) return finish({ plain: offline });
    const brief = mailBriefAlias(text), readRequest = query.exec(text), list = draftList.exec(text);
    const started = brief ? now() : null;
    if (!brief && !readRequest && !list && !today.test(text)) return finish({});
    const accounts = rows(principal);
    if (!accounts.length) return finish({ plain: offline });
    const alias = brief || readRequest?.[1] || list?.[1] || (accounts.length === 1 && accounts[0].alias);
    if (!mailAlias(alias) || !accounts.some(a => a.alias === alias)) {
      if (brief) return finish({ plain: briefGuide });
      return finish({ plain: '请用“我的邮箱”核对账户别名，再指定一个账户。可发送“查邮件 账户别名 和日程冲突吗？”核对日程。' });
    }
    const row = vault.get(principal, alias);
    if (!row || !live(row)) return finish({ plain: offline });
    if (list) return finish({ row });
    if (checking.has(row.grant)) return finish({ plain: '该邮箱正在核对，请稍后再查。' });
    if (row.provider === 'qq' && !qqReady()) return finish({ plain: qqSetup });
    try {
      const current = () => key === target() && (!brief || (now() >= started &&
        new Date(now()).toDateString() === new Date(started).toDateString()));
      return await load(row, current, (account, data) => finish({ row: account, data, started }));
    } catch { return finish({ plain: row.provider === 'qq' ? qqFailed : offline }); }
  }

  function handle(text, key, dedupeKey) {
    if (pending.has(dedupeKey)) return pending.get(dedupeKey);
    const principal = owner();
    const task = run(text, key, principal, dedupeKey).catch(() => execute(text, key, principal, dedupeKey, { plain: offline }))
      .then(() => true).finally(() => pending.delete(dedupeKey));
    pending.set(dedupeKey, task);
    return task;
  }

  function delivery(item) {
    const principal = owner();
    const { grant, sealed } = item.payload.mail;
    const row = allowed() && lookup(principal, grant);
    if (!row) return null;
    const data = vault.unbox(row, item.dedupeKey, sealed);
    if ((!data.catalog && data.protectedHeaders !== true) ||
        !Number.isSafeInteger(data.time) || data.time > now() || now() >= data.time + 5 * minute ||
        (data.qqHeaders && !qqReady()) ||
        (data.catalog && tag(rows(principal)) !== data.catalog) ||
        (data.briefDay && data.briefDay !== new Date(now()).toDateString()) ||
        (data.day && (data.day !== new Date(now()).toDateString() || data.agenda !== (calendar()?.revision || null))) ||
        data.drafts?.some(id => read(id, principal)?.account.grant !== grant)) return null;
    return data.text;
  }
  // Only an independently approved application view can fetch this summary.
  function inventory() {
    if (!allowed()) return { state: 'disabled' };
    if (!vault) return { state: 'setup' };
    try {
      const list = rows(owner());
      if (!list.length) return { state: 'setup' };
      const qq = list.filter(a => a.provider === 'qq').length;
      return { state: 'paired', ...(qq && { qq, qqAvailable: qqReady() }), gmail: list.filter(a => a.provider === 'gmail').length,
        outlook: list.filter(a => a.provider === 'outlook').length, until: Math.min(...list.map(a => a.until)) };
    } catch { return { state: 'unknown' }; }
  }
  const desktop = createDesktopMail({ db, vault, owner, target, now, allowed, live, load, headers,
    saveHeader, saveDraft, removeDraft, recentDrafts, read: (row, id) => read(id, row.owner, row)?.item });
  return { handle, delivery, inventory, desktop };
}
