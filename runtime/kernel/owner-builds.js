import { randomBytes } from 'node:crypto';

const day = 86400000;
const grantTime = 120000;
const resultTime = 300000;
const cooldown = 30000;
const placeholder = '请在主人私聊重新申请构建查询。';
const unavailable = '构建查询当前不可用。请检查主人委托和已启用的 GitHub 仓库监控。';
const hint = '请发“查看构建 所有者/仓库名”或“昨晚构建 所有者/仓库名”。仅配置一个仓库时可省略仓库名。';
const stale = '没有可确认的构建查询。请重新申请，并在收到确认码后用新消息确认。';
const wait = '构建查询正在进行或刚刚执行。两次查询至少间隔 30 秒。';
const name = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const positive = n => Number.isSafeInteger(n) && n > 0;
const repoName = value => typeof value === 'string' && name.test(value) && !value.includes('..') && !value.endsWith('.');
const token = () => randomBytes(16).toString('hex');

export const buildRequest = text => /^(?:确认构建查询|取消构建查询|(?:查看构建|昨晚构建|看看昨晚构建为什么失败)(?:[？?]?$|\s))/.test(text);
export const buildReply = p => !!p && (Object.hasOwn(p, 'buildRef') || p.text === placeholder);

function range(at, lastNight) {
  if (!lastNight) return { since: at - day, before: at };
  const from = new Date(at), to = new Date(at);
  from.setDate(from.getDate() - 1);
  from.setHours(18, 0, 0, 0);
  to.setHours(6, 0, 0, 0);
  return { since: +from, before: Math.min(at, +to) };
}

// Keep arbitrary provider text, full commit IDs and URLs out of every reply.
function describe(data, scope, formatTime) {
  const missing = '没有取得可核实的构建记录。本次授权已用完，不会自动重试。';
  switch (data?.state) {
    case 'empty': return '指定范围内未查到失败运行，不能据此判断所有构建都已通过。';
    case 'denied': return '无法读取构建记录，请核对 GitHub Actions 读取权限。';
    case 'quota': return 'GitHub 当前限制了请求次数。本次不会自动重试。';
    case 'timeout': return '本次构建查询超时，不会自动重试。';
    case 'failed': break;
    default: return missing;
  }
  const { runId, attempt, createdAt, sha, jobId, step, moreRuns, moreJobs } = data;
  if (!positive(runId) || !positive(attempt) || !positive(createdAt) ||
      createdAt < scope.since || createdAt >= scope.before ||
      typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) ||
      !(jobId === null || positive(jobId)) || !(step === null || (positive(step) && jobId !== null)) ||
      typeof moreRuns !== 'boolean' || typeof moreJobs !== 'boolean') return missing;
  const job = jobId === null ? '未核实具体失败作业。' :
    '失败作业 #' + jobId + (step === null ? '，具体步骤待核对。' : '，失败步骤 #' + step + '。');
  return [
    '样本中最近创建的失败运行 #' + runId + '（第 ' + attempt + ' 次尝试）',
    formatTime(createdAt) + ' 创建 · 提交 ' + sha.slice(0, 10),
    job + '未读取日志，无法确定失败根因。',
    (moreRuns || moreJobs) && '仅核对首页，可能还有其他运行或作业。',
  ].filter(Boolean).join('\n');
}

export function createOwnerBuilds({ db, outbox, buildAccess, owner, target, allowed, now, formatTime }) {
  // Only one private conversation is eligible. Replacing this slot also
  // invalidates older queued replies. Nothing is restored after a restart.
  let active, timer, running, last;
  function replace(entry) {
    clearTimeout(timer);
    active = entry;
    if (entry) {
      timer = setTimeout(() => { if (active === entry) active = null; }, Math.max(0, entry.until - now()));
      timer.unref?.();
    }
  }

  function access() {
    try {
      if (!owner() || !allowed()) return null;
      const api = buildAccess?.();
      if (typeof api?.binding !== 'string' || !/^[a-f0-9]{64}$/.test(api.binding) || typeof api.query !== 'function' ||
          !Array.isArray(api.repos) || !api.repos.length || api.repos.length > 20 ||
          !api.repos.every(repoName) || new Set(api.repos.map(r => r.toLowerCase())).size !== api.repos.length) return null;
      return api;
    } catch { return null; }
  }

  function current(entry) {
    if (!entry || entry !== active) return null;
    const api = access();
    const at = now();
    if (entry.owner !== owner() || entry.key !== target() || !positive(at) || at < entry.seen || at >= entry.until ||
        !api || api.binding !== entry.binding || JSON.stringify(api.repos) !== entry.catalog) {
      replace(null);
      return null;
    }
    entry.seen = at;
    return api;
  }

  function inventory() {
    const api = active ? current(active) : access();
    return { state: api ? 'ready' : 'unavailable' };
  }

  function envelope(item, entry) {
    const p = item?.payload;
    return item?.key === entry.key && item.dedupeKey === entry.event && item.kind === 'commitment-reply' &&
      positive(item.id) && positive(item.createdAt) && item.createdAt >= entry.at && item.createdAt <= now() &&
      p?.owner === entry.owner && p.type === 'command_reply' && p.text === placeholder && p.buildRef === entry.ref &&
      Object.keys(p).sort().join(',') === 'buildRef,owner,text,type';
  }

  function delivery(item) {
    const entry = active;
    if (!entry || !envelope(item, entry) || !current(entry) || entry.consumed || (entry.request && !receipt(entry.request)) ||
        (entry.id && (entry.id !== item.id || entry.created !== item.createdAt))) return null;
    entry.id = item.id;
    entry.created = item.createdAt;
    return entry.body;
  }

  function receipt(entry) {
    try {
      const item = outbox.findByDedupe(entry.event);
      const message = item?.result?.message_id;
      if (!envelope(item, entry) || item.id !== entry.id || item.createdAt !== entry.created ||
          item.state !== 'sent' || item.receiptConflict || !positive(item.sentAt) ||
          item.sentAt < item.createdAt || item.sentAt > now() || item.updatedAt !== item.sentAt ||
          !(Number.isSafeInteger(message) || typeof message === 'string') || !/^-?[1-9]\d*$/.test(String(message))) return false;
      if (!entry.sent) entry.sent = { at: item.sentAt, message };
      return entry.sent.at === item.sentAt && entry.sent.message === message;
    } catch { return false; }
  }

  function precise(ms) {
    const date = new Date(ms);
    return formatTime(ms) + ':' + String(date.getSeconds()).padStart(2, '0') + '.' + String(date.getMilliseconds()).padStart(3, '0');
  }

  async function handle(text, key, event, reference, messageId) {
    if (outbox.findByDedupe(event) || running?.event === event) return true;
    const principal = owner(), at = now();
    const send = (plain, entry = null, committed) => outbox.sendCommandReply(event, store => {
      if (store !== db) throw new Error('构建查询回复必须与委托共用数据库');
      if (key !== target() || owner() !== principal) return null;
      const payload = { owner: principal, type: 'command_reply', text: plain };
      if (entry) payload.buildRef = entry.ref;
      return { key, kind: 'commitment-reply', payload, committed };
    });
    const queue = entry => send(placeholder, entry, () => replace(entry));
    if (text === '取消构建查询') {
      replace(null);
      return send('已取消本次构建查询。已发出的请求无法撤回，后续不会继续查询或发送结果。');
    }
    const confirm = /^确认构建查询 +([a-f0-9]{12})$/.exec(text);
    const request = /^(查看构建|昨晚构建|看看昨晚构建为什么失败)(?: +(\S+?))?[？?]?$/.exec(text);
    if (!confirm && (!request || (request[2] && !repoName(request[2])))) return send(hint);
    if (!positive(at) || !positive(reference) || reference > at || at - reference >= grantTime) return send(stale);
    if (running || (last?.owner === principal && at - last.at < cooldown)) return send(wait);
    if (request) {
      const api = access();
      if (!api) return send(unavailable);
      const repo = request[2] ? api.repos.find(r => r.toLowerCase() === request[2].toLowerCase())
        : api.repos.length === 1 ? api.repos[0] : null;
      if (!repo) return send('请指定一个已配置的 GitHub 仓库。' + hint);
      const { since, before } = range(at, request[1] !== '查看构建');
      const code = randomBytes(6).toString('hex');
      const header = repo + ' · 本机时间 ' + precise(since) + ' 至 ' + precise(before) + '（不含结束时刻）';
      const entry = { owner: principal, key, event, at, seen: at, until: at + grantTime, ref: token(), code, header,
        since, before, repo, binding: api.binding, catalog: JSON.stringify(api.repos),
        body: [header, '尚未访问 GitHub。仅授权本次最多 2 次只读请求，查看期间创建的失败运行（最多 20 条）及样本中最新一次的作业（最多 50 条）。不读日志，不修改仓库。',
          '申请有效期 2 分钟，' + precise(at + grantTime) + ' 失效。请另发“确认构建查询 ' + code + '”或“取消构建查询”。'].join('\n') };
      await queue(entry);
      if (entry === active) receipt(entry);
      return true;
    }

    const entry = active;
    const api = current(entry);
    if (!api || entry.consumed || entry.code !== confirm[1] || entry.event === event || !receipt(entry) ||
        reference <= entry.sent.at || String(messageId) === String(entry.sent.message)) return send(stale);
    // Consume before awaiting anything. No external calls inside SQLite.
    entry.consumed = true;
    entry.code = entry.body = null;
    running = { event };
    last = { owner: principal, at };
    const check = () => {
      if (running?.event !== event || !current(entry)) return false;
      if (receipt(entry)) return true;
      replace(null);
      return false;
    };
    try {
      let detail;
      try {
        if (!check()) return true;
        const data = await api.query({ repo: entry.repo, since: entry.since, before: entry.before, check });
        detail = describe(data, entry, formatTime);
      } catch { detail = describe(null); }
      if (!check()) return true;
      const finished = now();
      await queue({ owner: principal, key, event, at: finished, seen: finished, until: finished + resultTime,
        ref: token(), binding: entry.binding, catalog: entry.catalog, request: entry, body: entry.header + '\n' + detail });
      return true;
    } finally {
      running = null;
      if (entry === active) replace(null);
    }
  }

  return { handle, delivery, inventory };
}
