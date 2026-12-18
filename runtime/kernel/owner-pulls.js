import { createHash } from 'node:crypto';

const day = 86400000;
const lifetime = 5 * 60000;
const placeholder = '请在主人私聊重新核对 PR 样本。';
const noSample = '没有可核对的开放 PR 样本。请检查仓库授权、PR 指标和本次启动后的 GitHub 同步。';
const hint = '请用“查看 PR 所有者/仓库名#编号”，指定已配置仓库和正整数编号。';
const repoName = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const validRepo = name => typeof name === 'string' && repoName.test(name) && !name.includes('..') && !name.endsWith('.');
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 100;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Consume malformed lookups locally, but let ordinary questions about PRs pass.
export const pullRequest = text => /^查看\s*PR(?:$|[#＃]|\s+(?:\S*[/#／＃]|\d+\b|[a-z0-9_.-]+\s+[/#／＃]))/i.test(text);
export const pullReply = payload => !!payload && (Object.hasOwn(payload, 'pullRef') || payload.text === placeholder);

// github is the bridge's synchronous projection of the last configured sync.
// No API client, scheduler or historical life_items source belongs here.
export function createOwnerPulls({ github, allowed, owner, now, formatTime }) {
  function read(principal, query) {
    try {
      if (!principal || principal !== owner() || !allowed()) return null;
      const view = github(null, query);
      const time = now();
      if (!view || view.revoked || typeof view.revision !== 'string' || !view.revision ||
          !timestamp(view.at) || view.at > time || time - view.at >= day ||
          !Array.isArray(view.repos) || !view.repos.length || view.repos.length > 20 ||
          principal !== owner() || !allowed()) return null;
      return view;
    } catch { return null; }
  }

  function inventory() {
    const view = read(owner(), { coverage: true });
    const { configured, covered } = view?.pullCoverage ?? {};
    // An issue-only sync can also request the open PR page to subtract its
    // count. That internal fetch never grants permission to inspect PRs.
    const enabled = view?.repos.filter(row => !row?.unavailable && validRepo(row?.name) && count(row.pulls)).length;
    if (!enabled || configured !== view.repos.length || !Number.isSafeInteger(covered) ||
        covered < 0 || covered > enabled) return { state: 'unavailable' };
    return { state: 'ready', configured, covered, at: view.at };
  }

  function sample(principal, repo, number) {
    if (!validRepo(repo) || !Number.isSafeInteger(number) || number <= 0) return null;
    const view = read(principal, { repo, number });
    if (!view || !Object.hasOwn(view, 'pull')) return null;
    const matches = view.repos.filter(row => validRepo(row?.name) && row.name.toLowerCase() === repo.toLowerCase());
    const row = matches[0];
    if (matches.length !== 1 || row.unavailable || !count(row.pulls)) return null;
    const pr = view.pull;
    if (pr !== null && (!row.pulls || pr?.repo !== row.name || pr.number !== number || pr.state !== 'open' ||
        !timestamp(pr.updatedAt) || pr.updatedAt > view.at ||
        (pr.draft !== null && typeof pr.draft !== 'boolean'))) return null;
    return {
      revision: view.revision, synced: view.at, index: view.repos.indexOf(row), repo: row.name, number,
      pull: pr && { updatedAt: pr.updatedAt, draft: pr.draft },
    };
  }

  function prepare(text, principal, dedupeKey) {
    const request = /^查看 *PR +([^#\s]+)#([1-9]\d{0,15})$/i.exec(text);
    if (!request || !validRepo(request[1]) || !Number.isSafeInteger(Number(request[2]))) return { text: hint };
    const result = sample(principal, request[1], Number(request[2]));
    if (!result) return { text: noSample };
    const at = now(), until = Math.min(at + lifetime, result.synced + day);
    // Neither the repository name nor the result is stored in the queue.
    const proof = digest([principal, dedupeKey, at, until, result]);
    return { text: placeholder, pullRef: { index: result.index, number: result.number, at, until, proof } };
  }

  function delivery({ payload, createdAt, dedupeKey }) {
    if (payload.text !== placeholder || !payload.pullRef ||
        Object.keys(payload.pullRef).sort().join(',') !== 'at,index,number,proof,until' ||
        Object.keys(payload).sort().join(',') !== 'owner,pullRef,text,type') return null;
    const { index, number, at, until, proof } = payload.pullRef;
    if (!timestamp(createdAt) || !timestamp(at) || !timestamp(until) || at > createdAt ||
        createdAt > now() || now() >= until || until > at + lifetime ||
        !Number.isSafeInteger(index) || index < 0 || index >= 20) return null;
    const view = read(payload.owner);
    const repo = view?.repos[index]?.name;
    const result = sample(payload.owner, repo, number);
    if (!result || view.revision !== result.revision || result.index !== index ||
        proof !== digest([payload.owner, dedupeKey, at, until, result]) ||
        now() < createdAt || now() >= until) return null;
    const { pull, synced } = result;
    const lines = ['PR #' + number + ' · 本机同步时间 ' + formatTime(synced)];
    if (pull) {
      const draft = pull.draft === null ? '' : pull.draft ? '（草稿）' : '（非草稿）';
      lines.push('同步时处于开放状态' + draft + '，最后更新于 ' + formatTime(pull.updatedAt) + '。');
    } else {
      lines.push('本次开放 PR 样本中未找到该编号，无法判断是否已关闭或合并。');
    }
    lines.push('仅核对最近创建的最多 100 个开放 PR，当前状态请在 GitHub 核实。');
    return lines.join('\n');
  }

  return { inventory, prepare, delivery };
}
