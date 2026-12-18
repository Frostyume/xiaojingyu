import { createHash } from 'node:crypto';

const lifetime = 5 * 60000;
const hint = '发送“查文档 关键词”或“找文件 关键词”，按文件名搜索。用“查看文件 编号”核对属性。';
const unavailable = '暂时无法核对文档，请在本机检查文档授权和委托开关。';
const placeholder = '请在主人私聊重新核对文档。';
const idPattern = /^f_[a-f0-9]{12}$/;
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const normalized = text => text.normalize('NFKC').toLowerCase();
const invalid = /[\p{C}\p{Zl}\p{Zp}\/\\:*?"<>|]|\[cq\b/iu;
const sensitive = /token|secret|password|passwd|(?:api|access)[-_ ]?key|密钥|密码|口令|凭据|(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{12,}/i;

export const documentRequest = text => /^(?:查文档|找文件|查看文件)(?:\s|$)/.test(text);
export const documentReply = payload => !!payload && (Object.hasOwn(payload, 'documents') || payload.text === placeholder);

function valid(row) {
  return typeof row?.id === 'string' && idPattern.test(row.id) &&
    typeof row.revision === 'string' && /^[a-f0-9]{64}$/.test(row.revision) &&
    typeof row.name === 'string' && row.name.length > 0 && row.name.length <= 160 && row.name.trim() === row.name &&
    !invalid.test(normalized(row.name)) && !sensitive.test(normalized(row.name)) &&
    Number.isSafeInteger(row.size) && row.size >= 0 && timestamp(row.mtimeMs) && timestamp(row.until);
}

// Bind the ordered selection to this command without persisting its query, file
// names, sizes or modification times. The library owns all filesystem access.
function proof(principal, key, detail, at, until, rows) {
  return createHash('sha256').update(JSON.stringify([principal, key, detail, at, until,
    rows.map(r => [r.id, r.revision, r.name, r.size, r.mtimeMs, r.until])])).digest('hex');
}

export function createOwnerDocuments({ db, outbox, owner, target, allowed, library, now, formatTime }) {
  function current(principal) {
    try {
      if (!library || !principal || principal !== owner() || !allowed()) return null;
      const { items } = library.snapshot(principal);
      if (!Array.isArray(items) || items.length > 32 || !items.every(valid) ||
          new Set(items.map(r => r.id)).size !== items.length || principal !== owner() || !allowed()) return null;
      const at = now();
      return items.filter(row => row.until > at);
    } catch {
      // Never forward a filesystem error or a manifest path.
      return null;
    }
  }

  function inventory() {
    const rows = current(owner());
    if (!rows?.length) return { state: rows ? 'empty' : 'unavailable', count: 0, until: null };
    return { state: 'ready', count: rows.length, until: Math.min(...rows.map(r => r.until)) };
  }

  function prepare(text, principal, dedupeKey) {
    const id = /^查看文件\s+(f_[a-f0-9]{12})$/.exec(text)?.[1];
    const word = /^(?:查文档|找文件)\s+(.{1,80})$/.exec(text)?.[1];
    if (!id && (!word || invalid.test(normalized(word)) || word.includes('..'))) return { text: hint };
    const rows = current(principal);
    if (!rows) return { text: unavailable };
    const found = id ? rows.filter(row => row.id === id)
      : rows.filter(row => normalized(row.name).includes(normalized(word)))
        .sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id)).slice(0, 5);
    if (!found.length) return { text: id ? '编号无效或授权已变更，请重新查文档。' : '已授权的文档中没有匹配的文件名。' };
    const at = now(), until = Math.min(at + lifetime, ...found.map(r => r.until));
    const detail = !!id;
    return { text: placeholder, documents: {
      at, until, detail, refs: found.map(({ id, revision }) => ({ id, revision })),
      proof: proof(principal, dedupeKey, detail, at, until, found),
    } };
  }

  function handle(text, key, dedupeKey) {
    // Keep local disk checks outside the outbox write transaction.
    if (outbox.findByDedupe(dedupeKey)) return true;
    const principal = owner();
    const reply = prepare(text, principal, dedupeKey);
    return outbox.sendCommandReply(dedupeKey, store => {
      if (store !== db) throw new Error('文档回复必须与委托共用数据库');
      if (principal !== owner() || key !== target()) return null;
      return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: principal, ...reply } };
    });
  }

  function delivery(item) {
    const { payload, createdAt, dedupeKey } = item;
    if (payload.text !== placeholder || !payload.documents ||
        Object.keys(payload).sort().join(',') !== 'documents,owner,text,type') return null;
    const { at, until, detail, refs, proof: expected } = payload.documents;
    if (!timestamp(at) || !timestamp(until) || !timestamp(createdAt) || at > createdAt || createdAt > now() ||
        now() >= until || until > at + lifetime || typeof detail !== 'boolean' ||
        !Array.isArray(refs) || !refs.length || refs.length > (detail ? 1 : 5)) return null;
    const rows = current(payload.owner);
    if (!rows) return null;
    const selected = refs.map(ref => rows.find(r => r.id === ref?.id && r.revision === ref.revision));
    if (selected.some(r => !r || r.until < until) ||
        expected !== proof(payload.owner, dedupeKey, detail, at, until, selected) ||
        now() < createdAt || now() >= until) return null;
    if (detail) {
      const [row] = selected;
      return ['文档属性 · ' + row.id, '「' + row.name + '」', '大小 ' + row.size + ' 字节',
        '修改时间 ' + formatTime(row.mtimeMs), '授权至 ' + formatTime(row.until) + '（本机时间）',
        '仅核对文件属性，未读取正文。'].join('\n');
    }
    return ['已授权文档 · 按修改时间从新到旧显示，最多 5 份',
      ...selected.map(r => '「' + r.name + '」 · ' + formatTime(r.mtimeMs) + '\n查看文件 ' + r.id),
      '发送“查看文件 编号”核对大小、修改时间和授权期限。'].join('\n');
  }

  return { inventory, handle, delivery };
}
