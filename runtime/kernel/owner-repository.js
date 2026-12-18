import { createHash, randomBytes } from 'node:crypto';

const name = 'Frostyume/xiaojingyu';
const header = 'GitHub 仓库 · ' + name;
const placeholder = '请重新核对 GitHub 仓库近况。';
const help = '请单独问“帮我看看 Frostyume/xiaojingyu 最近怎么样”。这里只核对这个仓库已有的同步数据。';
const noSnapshot = '没有可核对的仓库快照。请确认 GitHub 连接器已配置这个仓库并完成同步。此次查询没有联网。';
const stale = '刚才的仓库快照已失效或无法核对。请重新问“看看 Frostyume/xiaojingyu 最近怎么样”。';
const ttl = 300000;
const count = n => Number.isSafeInteger(n) && n >= 0;
const stamp = n => Number.isSafeInteger(n) && n > 0 && n <= 253402300799999;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyOf = text => text.normalize('NFKC').replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '');
const metric = /^(?:那(?:么)?[，,]?|这个仓库|它|刚才(?:的|那个)仓库)?(?:现在|最近|目前|还有|有|开放的?|未关闭的?|共有|一共|一共有){0,3}(?:几个|多少个?|几条)?(?:开放的?|未关闭的?)?(stars?|星标|星星|forks?|分叉|issues?|prs?|拉取请求|合并请求|新版本|发布)(?:数|数量)?(?:还有几个|有几个|多少个?|还有多少个?|有多少个?|有几条|几条|怎么样|呢|是多少|吗)?$/iu;
const named = /^(?:请|麻烦你?)?(?:帮我|给我)?(?:查一下|查查|查|看看|看一下|查看|查询|介绍一下|说说|告诉我)?(?:github(?:上|的|上的)?(?:公开)?(?:仓库|项目)?|仓库|项目)?(?:https:\/\/github\.com\/)?frostyume\/xiaojingyu(?:这个)?(?:仓库|项目)?的?[，,]?(.*)$/iu;
const overview = /^(?:最近|近期|现在|目前|最新)?的?(?:怎么样了?|如何|有什么变化|有什么更新|有哪些更新|进展如何|近况|概况|状态|情况|数据|更新|动态|有更新吗)?$/u;
const combined = /^(?:stars?|forks?|issues?|prs?)(?:(?:、|,|和|与)(?:stars?|forks?|issues?|prs?)){1,3}(?:分别)?(?:有多少|是多少|呢|数量)?$/iu;

function parse(text) {
  if (typeof text !== 'string') return null;
  const normalized = keyOf(text);
  if (/^GitHub仓库·Frostyume\/xiaojingyu|^请重新核对GitHub仓库近况/iu.test(normalized)) return { invalid: true };
  const value = normalized.replace(/[。?!]$/, '');
  const direct = named.exec(value);
  const follow = !direct && metric.exec(value);
  // Keep stand-alone discussions about GitHub terminology conversational.
  const context = follow && (/^(?:那|它|这个仓库|刚才)/u.test(value) ||
    /^(?:开放的?)?(?:stars?|forks?|issues?|prs?|星标|分叉|拉取请求|合并请求)(?:数|数量)?(?:还有几个|有几个|还有多少个?|有多少个?|呢|是多少|多少个?)$/iu.test(value) ||
    /^(?:有几个|还有几个|还有多少个?|有多少个?)(?:开放的?)?(?:stars?|forks?|issues?|prs?)$/iu.test(value));
  if (!direct && !context) return null;
  if (text.length > 480 || /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(text) ||
      (direct && !/(?:^|[^a-z0-9_.-])frostyume\/xiaojingyu(?![a-z0-9_.\/-])/iu.test(text))) return { invalid: true };
  if (direct && (overview.test(direct[1]) || combined.test(direct[1]))) return { full: true, key: null };
  const term = (direct ? metric.exec(direct[1]) : follow)?.[1]?.toLowerCase();
  if (!term) return { invalid: true };
  const key = /^(?:star|星)/.test(term) ? 'stars' : /^(?:fork|分叉)/.test(term) ? 'forks' :
    /^issue/.test(term) ? 'issues' : /^(?:pr|拉取|合并)/.test(term) ? 'pulls' : 'newReleases';
  return { full: !!direct, key };
}

export const repositoryCommand = text => parse(text) !== null;
export const repositoryReply = p => !!p && (Object.hasOwn(p, 'repositoryRef') || p.text === placeholder ||
  (typeof p.text === 'string' && p.text.startsWith(header)));

const labels = { stars: 'Star', forks: 'Fork', issues: '开放 Issue', pulls: '开放 PR', newReleases: '本轮新版本' };

function project(view, local, at) {
  if (view?.revoked || !Array.isArray(view?.repos) || !view.repos.length || view.repos.length > (local ? 20 : 1) ||
      typeof view.revision !== 'string' || !view.revision || !stamp(view.at) || view.at > at) return null;
  const until = view.at + (local ? 86400000 : ttl);
  if (at >= until) return null;
  const matching = view.repos.filter(row => typeof row?.name === 'string' && row.name.toLowerCase() === name.toLowerCase());
  if (matching.length !== 1 || matching[0].unavailable) return null;
  const row = matching[0], counts = {};
  if ((Object.hasOwn(row, 'private') && row.private !== false) ||
      (Object.hasOwn(row, 'visibility') && row.visibility !== 'public')) return null;
  for (const key of Object.keys(labels)) {
    if (!Object.hasOwn(row, key)) continue;
    if (row[key] !== null && !count(row[key])) return null;
    counts[key] = row[key];
  }
  if (!Object.keys(counts).length || counts.pulls > 100 || (row.limited === true && counts.pulls !== 100)) return null;
  const limited = counts.pulls === 100;
  if (limited && Object.hasOwn(counts, 'issues')) counts.issues = null;
  const metrics = { local, at: view.at, counts, limited };
  return { ...metrics, proof: hash([view.revision, metrics]), until };
}

function describe(view, key, formatTime) {
  const value = k => !count(view.counts[k]) ? '无法核对' :
    (k === 'pulls' && view.limited ? '至少 ' : '') + view.counts[k];
  const keys = key ? [key] : Object.keys(view.counts);
  const result = [header, (view.local ? '已配置的同步数据' : '公开只读快照') + ' · 本机时间 ' + formatTime(view.at),
    keys.map(k => labels[k] + ' ' + value(k)).join('，') + '。'];
  if (view.limited && (!key || key === 'pulls' || key === 'issues')) {
    result.push('开放 PR 只核对前 100 条，无法据此确定单独的 Issue 数。');
  }
  if (!key) result.push('可接着问“那有几个 PR？”或“Star 呢？”。');
  return result.join('\n');
}

const consumedKey = 'whale-public-repository-once:v1';
const queued = '已受理一次公开仓库查询。只匿名读取 Frostyume/xiaojingyu，最多两次请求。请稍后再问“看看 Frostyume/xiaojingyu 最近怎么样”。';
const exhausted = '本机的一次性查询已使用，没有可核对的快照。不会自动重试。';
const explicit = text => typeof text === 'string' && text === text.trim() &&
  /^(?:请|麻烦你?)?(?:帮我|给我)?(?:查一下|查查|查|看看|看一下|查看|查询|介绍一下|说说|告诉我)|frostyume\/xiaojingyu.*(?:近况|动态|怎么样|如何|有多少|哪[些个]|几个|有更新吗|[？?]$)/iu.test(text);

// A single durable bit is shared across both surfaces and all bridge restarts.
// Only the selected counters live in memory. No question, owner, grant or
// credential can be sent as input to the fixed-endpoint reader.
export function createOwnerRepository({ db, github, publicRepository, repositoryRefresh, owner, target, allowed, now, formatTime, outbox }) {
  let latest = null, attempt = null;
  const observeOwner = who => {
    if (latest && latest.principal !== who) latest = null;
    if (attempt && attempt.principal !== who) attempt = null;
  };
  const live = principal => /^owner:[1-9]\d*$/.test(principal) && principal === owner() &&
    target() === 'private:' + principal.slice(6) && allowed() === true;

  function reserve(text, principal, at, scope) {
    if (!repositoryRefresh || typeof scope !== 'function' || !explicit(text)) return null;
    const { enabled, read } = repositoryRefresh;
    const run = { principal, at, state: 'waiting' };
    function check() {
      try {
        const time = now();
        return attempt === run && stamp(time) && time >= at && time < at + ttl &&
          enabled() === true && live(principal) && scope() === true && attempt === run;
      } catch { return false; }
    }
    try {
      if (typeof read !== 'function' || typeof read.snapshot !== 'function' || enabled() !== true ||
          !stamp(at) || !live(principal) || scope() !== true) return null;
      if (attempt) return null;
      if (db.run('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)', consumedKey, '1').changes !== 1) return null;
    } catch { return null; }
    return () => {
      attempt = run;
      // For QQ this callback runs only after the outbox transaction commits.
      // For the paired page the single INSERT above is already committed.
      void Promise.resolve().then(async () => {
        if (!check() || db.get('SELECT value FROM meta WHERE key=?', consumedKey)?.value !== '1') return;
        const result = await read({ check });
        if (check() && result?.state === 'ready') run.state = 'ready';
      }).catch(() => {}).finally(() => {
        if (run.state !== 'ready') run.state = 'unavailable';
      });
    };
  }

  function read(principal, at) {
    try {
      if (!stamp(at) || !live(principal)) return null;
      const fresh = attempt?.principal === principal && attempt.state === 'ready' ? repositoryRefresh.read.snapshot() : null;
      const view = project(fresh, false, at) ?? project(publicRepository?.(), false, at) ?? project(github?.(), true, at);
      if (!view || !live(principal) || now() < at || now() >= view.until) return null;
      return view;
    } catch { return null; }
  }
  function current(ref, at) {
    if (!ref || at < ref.at || at >= ref.until) return null;
    const view = read(ref.principal, at);
    if (ref.waiting) return view && !view.local && attempt?.state === 'ready' ? view : null;
    return view?.proof === ref.proof ? view : null;
  }
  function lookup(text, previous, scope) {
    const request = parse(text), at = now();
    if (!request || request.invalid) return { text: help };
    const principal = owner();
    const start = request.full && reserve(text, principal, at, scope);
    if (start || (attempt?.principal === principal && attempt.state === 'waiting' && request.full && live(principal))) {
      return { text: queued, start, reference: { principal, at, until: at + ttl, waiting: true } };
    }
    const view = request.full ? read(principal, at) : current(previous, at);
    if (!view) {
      if (!request.full) return { text: stale };
      try {
        if (repositoryRefresh?.enabled() === true && live(principal) &&
            db.get('SELECT 1 AS used FROM meta WHERE key=?', consumedKey)) return { text: exhausted };
      } catch {}
      return { text: noSnapshot };
    }
    const reference = request.full || previous?.waiting ?
      { principal, proof: view.proof, at, until: Math.min(at + ttl, view.until) } : previous;
    return { text: describe(view, request.key, formatTime), reference };
  }

  function answer(text, previous, scope) {
    const result = lookup(text, previous, scope);
    result.start?.();
    return result;
  }

  function receipt(stampMs, messageId) {
    const ref = latest;
    if (!ref || ref.principal !== owner() || !stamp(stampMs) || stampMs <= ref.at || stampMs >= ref.until) return null;
    const item = outbox.findByDedupe(ref.marker);
    const id = item?.result?.message_id;
    if (item?.state !== 'sent' || item.receiptConflict || !stamp(item.sentAt) || item.sentAt !== item.updatedAt ||
        item.createdAt > item.sentAt || item.sentAt >= stampMs || !/^-?[1-9]\d*$/.test(String(id)) ||
        !(Number.isSafeInteger(id) || typeof id === 'string') || String(id) === String(messageId) ||
        !matches(item, ref)) return null;
    return ref;
  }
  function matches(item, ref) {
    const p = item.payload;
    return item.key === target() && item.kind === 'commitment-reply' && item.dedupeKey === ref.marker &&
      stamp(item.createdAt) && item.createdAt >= ref.at && item.createdAt <= now() &&
      p?.text === placeholder && p.repositoryRef === ref.token && p.owner === ref.principal && p.type === 'command_reply' &&
      Object.keys(p).sort().join(',') === 'owner,repositoryRef,text,type';
  }
  function prepare(text, marker, stampMs, messageId, original = false) {
    const request = parse(text);
    const at = now();
    const fresh = original === true && stamp(stampMs) && stampMs <= at && at - stampMs < 120000;
    const result = lookup(text, request?.full ? null : receipt(stampMs, messageId), fresh ? () => true : null);
    if (!result.reference) return { text: result.text, committed: () => { latest = null; } };
    const token = randomBytes(16).toString('hex');
    const reference = { ...result.reference, marker, token, key: request.key };
    return { text: placeholder, repositoryRef: token, committed() {
      latest = reference;
      result.start?.();
    } };
  }
  function delivery(item) {
    const ref = latest;
    if (!ref || !matches(item, ref)) return null;
    if (ref.waiting) {
      if (now() < ref.at || now() >= ref.until || !live(ref.principal) || attempt?.principal !== ref.principal ||
          repositoryRefresh?.enabled() !== true) return null;
      return queued;
    }
    const view = current(ref, now());
    if (!view || ref !== latest || now() >= ref.until) { latest = null; return null; }
    return describe(view, ref.key, formatTime);
  }
  return { answer, prepare, delivery, observeOwner };
}
