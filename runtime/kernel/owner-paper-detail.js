import { createHmac, randomBytes } from 'node:crypto';

const share = '共享论文列表到对话', revoke = '撤回论文共享';
const placeholder = '请在主人私聊重新核对论文接续。';
const noList = '无法核对刚才的论文列表。请在 QQ 主人私聊重新发送“项目论文”或“今日论文”，收到后稍等 1 秒再问。';
const noShare = '当前对话没有可核对的论文列表。请在 QQ 主人私聊收到列表后，单独发送“共享论文列表到对话”。';
const noPaper = '这份列表中没有这一篇，请核对原列表的编号。';
const instructions = '请在 QQ 主人私聊单独发送“共享论文列表到对话”或“撤回论文共享”。未更改共享。';
const query = /^(?:请)?(?:帮我)?(?:把|将|展开讲讲|讲讲|看看|查看|介绍一下|详细说说)?(?:刚才|刚刚)(?:列出|推荐|发来)?的?(?:论文列表中?的?)?第([一二三四五六七八九十\d]{1,3})篇(?:论文)?(?:展开(?:讲讲|说说|介绍一下|一下)?|是(?:哪一?篇|什么)|讲的?什么|说的?什么|详情|讲讲|介绍一下|详细说说|呢)?[？?。！!]?$/u;
const fresh = (stamp, at) => Number.isSafeInteger(stamp) && stamp > 0 && stamp <= at && at - stamp < 120000;
const compact = text => text.normalize('NFKC').replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '');

export function paperDetailCommand(text) {
  if (typeof text !== 'string') return false;
  const value = compact(text);
  return query.test(value) ||
    /共享论文列表到对话|撤回论文共享|论文接续·|论文列表共享·|请在主人私聊重新核对论文接续/u.test(value);
}

export const paperDetailReply = p => !!p && (Object.hasOwn(p, 'paperDetail') || p.text === placeholder ||
  (p.type === 'command_reply' && /^(?:论文接续|论文列表共享) · /.test(p.text)));

function parse(text) {
  if (text === share) return 'share';
  if (text === revoke) return 'revoke';
  if (text.length > 96 || /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text)) return null;
  const index = query.exec(compact(text))?.[1];
  if (!index) return null;
  return /^[1-3]$/.test(index) ? Number(index) : ['一', '二', '三'].indexOf(index) + 1;
}

function describe(list, index) {
  const item = list.page.items[index - 1];
  if (!item) return noPaper;
  const project = list.mode === 'project';
  const mentioned = project && list.page.text.includes(item.link + '\n摘要提及 GitHub 链接');
  return ['论文接续 · ' + (project ? '项目论文' : '今日论文') + '第 ' + index + ' 篇',
    item.title, (item.link.startsWith('https://doi.org/') ? 'DOI' : 'arXiv') + ' · ' + item.link,
    ...(project ? ['入选依据为已配置的项目关键词。' + (mentioned ? '摘要提到 GitHub 链接，代码与许可尚未核实。' : '')] : []),
    '本次仅核对已同步的题录，未读取全文。复现前建议先查原文中的数据集、基线与评测指标。'].join('\n');
}

// Keep only a per-process binding to one delivered list and one paired window.
// Neither a recent feed nor the reading library can stand in for a receipt.
export function createOwnerPaperDetail({ source, scope, owner, target, now }) {
  const secret = randomBytes(32);
  const sign = (...fields) => createHmac('sha256', secret).update(JSON.stringify(fields)).digest('hex');
  let change;
  function current() {
    try {
      const principal = owner(), session = target(), list = source();
      if (!list || !principal || session !== 'private:' + principal.slice(6) || list.sentAt > now() ||
          list.until <= now() || principal !== owner() || session !== target()) return null;
      const identity = sign(principal, session, list.event, list.id, list.message, list.sentAt,
        list.mode, list.page.revision, list.page.text, list.page.items);
      return { list, identity };
    } catch { return null; }
  }

  function active(record) {
    if (!record || change !== record) return null;
    try {
      const window = scope();
      if (window === record.window && now() >= record.at && now() < window.until) {
        if (record.revoked) return record;
        const entry = current();
        if (entry?.identity === record.identity && now() < window.until) return entry;
      }
    } catch { /* Lost permission, storage or page. */ }
    if (change === record) change = null;
    return null;
  }

  function seal(marker, stamp, action, identity) {
    return sign(owner(), target(), marker, stamp, action, identity);
  }
  function prepare(input, marker, stamp, messageId) {
    const action = parse(input), at = now();
    if (action === null) return { text: instructions };
    if (action === 0) return { text: noPaper };
    if (!fresh(stamp, at)) return { text: '消息时间无法核对，请重新发送。未更改共享。' };
    const entry = action === 'revoke' ? null : current();
    if (action !== 'revoke' && (!entry || entry.list.sentAt >= stamp ||
        entry.list.event === marker || entry.list.message === String(messageId))) return { text: noList };
    const queue = (identity, committed) => ({ text: placeholder,
      paperDetail: { action, stamp, proof: seal(marker, stamp, action, identity) }, committed });
    if (typeof action === 'number') {
      if (!entry.list.page.items[action - 1]) return { text: noPaper };
      return queue(entry.identity);
    }
    const window = scope();
    if (!window || stamp <= window.at || (change?.window === window && stamp <= change.at)) {
      return { text: '请先连接已授权的桌面对话。若刚连接或更改共享，请等 1 秒再发。' };
    }
    const record = { at, marker, window, identity: entry?.identity, revoked: action === 'revoke' };
    // An outbox write failure must never prolong a withdrawn permission.
    if (record.revoked) {
      change = record;
      return queue(window.id);
    }
    return queue(window.id, () => {
      if (scope() === window && current()?.identity === record.identity) change = record;
    });
  }

  function delivery(item) {
    const p = item.payload, ref = p.paperDetail, at = now();
    if (!ref || p.text !== placeholder || Object.keys(p).sort().join(',') !== 'owner,paperDetail,text,type' ||
        Object.keys(ref).sort().join(',') !== 'action,proof,stamp' || !fresh(ref.stamp, at) ||
        !Number.isSafeInteger(item.createdAt) || item.createdAt < ref.stamp || item.createdAt > at) return null;
    const { action, stamp, proof } = ref;
    if (action === 'share' || action === 'revoke') {
      const record = change;
      if (!active(record) || record.marker !== item.dedupeKey || record.revoked !== (action === 'revoke') ||
          proof !== seal(item.dedupeKey, stamp, action, record.window.id)) return null;
      return record.revoked ? '论文列表共享 · 已撤回。已显示的内容无法收回。' :
        '论文列表共享 · 仅本次列表可在当前已授权的桌面对话查询。可问“把刚才第二篇展开讲讲”。列表送达 30 分钟、对话到期或换批即失效。发送“撤回论文共享”可提前结束。';
    }
    const entry = current();
    if (!entry || ![1, 2, 3].includes(action) || stamp <= entry.list.sentAt ||
        proof !== seal(item.dedupeKey, stamp, action, entry.identity)) return null;
    return describe(entry.list, action);
  }

  function desktop(text, requestedAt) {
    const index = parse(text);
    if (typeof index !== 'number') return { text: instructions };
    if (index === 0) return { text: noPaper };
    const record = change;
    if (!record || record.revoked || !Number.isSafeInteger(requestedAt) || requestedAt <= record.at || !active(record)) {
      return { text: noShare, question: text };
    }
    // Store a resolver rather than paper data in the paired page. Every later
    // read must still refer to this share, even after a revoke + re-share.
    return { text: noShare, question: text, resolve() {
      const entry = active(record);
      return entry ? describe(entry.list, index) : null;
    } };
  }
  return { prepare, delivery, desktop };
}
