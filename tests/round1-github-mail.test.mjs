// Round 1 验收单测：1A GitHub 主仓自动发现与监控 + 1B 邮件正文安全摘要。
// 100% 离线：使用 mock http/adapter 与内存样本，所有合成令牌均运行时拼接以零触发 privacy-scan。
import test from 'node:test';
import assert from 'node:assert/strict';
import githubAdapter, { discoverAccessibleRepos } from '../services/social/life/adapters/github/index.js';
import { extractMailBodySnippet } from '../console/imap-reader.js';
import {
  isSensitiveMailBody,
  summarizeMailFallback,
  filterAndDedupMailDigest,
} from '../services/social/life/kernel/mail-digest.js';

const NOW_MS = Date.parse('2026-12-26T10:00:00+08:00');
const SYNTH_TOKEN = ['ghp', 'Round1FakeToken0123456789'].join('_');

function makeRepo(fullName, opts = {}) {
  const [owner] = fullName.split('/');
  return {
    full_name: fullName,
    owner: { login: owner },
    private: Boolean(opts.private),
    archived: Boolean(opts.archived),
    fork: Boolean(opts.fork),
    pushed_at: opts.pushedAt ?? '2026-12-20T08:00:00Z',
    stargazers_count: opts.stars ?? 5,
    open_issues_count: opts.issues ?? 2,
  };
}

test('1A discoverAccessibleRepos: missing token fails closed without calling http', async () => {
  let calls = 0;
  const res = await discoverAccessibleRepos({
    http: { fetch: async () => { calls += 1; return { status: 200, body: '[]' }; } },
    token: '   ',
    nowMs: NOW_MS,
  });
  assert.equal(calls, 0);
  assert.equal(res.error, 'missing-token');
  assert.deepEqual(res.repos, []);
  assert.equal(res.total, 0);
});

test('1A discoverAccessibleRepos: includeOrgs, filters, cap 30, Bearer header only, zero token leak', async () => {
  const seenUrls = [];
  const seenAuth = [];
  const payload = [
    makeRepo('alice/core-app', { private: true, stars: 42 }),
    makeRepo('org-a/shared-lib'),
    makeRepo('alice/old-archived', { archived: true }),
    makeRepo('alice/my-fork', { fork: true }),
    makeRepo('blocked-org/secret-repo'),
    makeRepo('alice/ignored-repo'),
    makeRepo('alice/stale-repo', { pushedAt: '2025-01-01T00:00:00Z' }),
    ...Array.from({ length: 35 }, (_, i) => makeRepo(`alice/active-${i + 1}`)),
  ];
  const http = {
    fetch: async (url, opts = {}) => {
      seenUrls.push(String(url));
      seenAuth.push(String(opts?.headers?.authorization ?? opts?.headers?.Authorization ?? ''));
      return { status: 200, url: String(url), body: JSON.stringify(payload) };
    },
  };

  const withOrgs = await discoverAccessibleRepos({
    http,
    token: SYNTH_TOKEN,
    includeOrgs: true,
    excludeOwners: ['blocked-org'],
    excludeRepos: ['alice/ignored-repo'],
    activeWithinDays: 180,
    limit: 30,
    nowMs: NOW_MS,
  });
  assert.match(seenUrls[0], /affiliation=owner,collaborator,organization_member/);
  assert.equal(seenAuth[0], `Bearer ${SYNTH_TOKEN}`);
  assert.equal(seenUrls[0].includes(SYNTH_TOKEN), false, 'token must never appear in URL');
  assert.equal(withOrgs.repos.length, 30, 'default limit must cap at 30');
  assert.ok(withOrgs.total > 30, 'total must count all matching repos before cap');
  const names = new Set(withOrgs.repos.map((r) => r.repo));
  assert.equal(names.has('alice/core-app'), true);
  assert.equal(names.has('org-a/shared-lib'), true);
  assert.equal(names.has('alice/old-archived'), false);
  assert.equal(names.has('alice/my-fork'), false);
  assert.equal(names.has('blocked-org/secret-repo'), false);
  assert.equal(names.has('alice/ignored-repo'), false);
  assert.equal(names.has('alice/stale-repo'), false);
  assert.equal(JSON.stringify(withOrgs).includes(SYNTH_TOKEN), false, 'response must never leak token');

  const noOrgs = await discoverAccessibleRepos({
    http,
    token: SYNTH_TOKEN,
    includeOrgs: false,
    nowMs: NOW_MS,
  });
  assert.match(seenUrls[1], /affiliation=owner,collaborator(?=&|$)/);
  assert.equal(noOrgs.repos.length, 30);

  const non2xx = await discoverAccessibleRepos({
    http: { fetch: async () => ({ status: 403, url: 'https://api.github.com/user/repos', body: '{"message":"forbidden"}' }) },
    token: SYNTH_TOKEN,
    nowMs: NOW_MS,
  });
  assert.match(String(non2xx.error || ''), /HTTP 403/);
  assert.deepEqual(non2xx.repos, []);
});

test('1A github adapter sync: autoSyncRepos merges deduped repos, reports discoveredCount, and falls back on error', async () => {
  const seenRepos = [];
  const syncHttpOk = {
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/user/repos')) {
        return {
          status: 200,
          url: u,
          body: JSON.stringify([makeRepo('alice/manual'), makeRepo('alice/auto-1')]),
        };
      }
      const m = /\/repos\/([^/]+\/[^/?]+)/.exec(u);
      if (m) seenRepos.push(m[1]);
      if (u.includes('/pulls') || u.includes('/issues') || u.includes('/releases')) return { status: 200, url: u, body: '[]' };
      return { status: 200, url: u, body: JSON.stringify({ stargazers_count: 1, forks_count: 0, open_issues_count: 0 }) };
    },
  };
  const okRes = await githubAdapter.sync({
    config: { repos: ['alice/manual'], autoSyncRepos: true, token: SYNTH_TOKEN, includeOrgs: true },
    http: syncHttpOk,
    now: () => NOW_MS,
  });
  assert.equal(okRes.meta.discoveredCount, 2);
  const uniqSeen = new Set(seenRepos);
  assert.deepEqual([...uniqSeen].sort(), ['alice/auto-1', 'alice/manual']);

  // 发现失败时必须优雅回退到显式配置的 config.repos
  seenRepos.length = 0;
  const syncHttpFail = {
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/user/repos')) throw new Error('github-rate-limit');
      const m = /\/repos\/([^/]+\/[^/?]+)/.exec(u);
      if (m) seenRepos.push(m[1]);
      if (u.includes('/pulls') || u.includes('/issues') || u.includes('/releases')) return { status: 200, url: u, body: '[]' };
      return { status: 200, url: u, body: JSON.stringify({ stargazers_count: 1, forks_count: 0, open_issues_count: 0 }) };
    },
  };
  const fallbackRes = await githubAdapter.sync({
    config: { repos: ['alice/manual'], autoSyncRepos: true, token: SYNTH_TOKEN },
    http: syncHttpFail,
    now: () => NOW_MS,
  });
  assert.deepEqual([...new Set(seenRepos)], ['alice/manual']);
  assert.equal(fallbackRes.meta.errors?.length ?? 0, 0);
});

test('1B extractMailBodySnippet: multipart plain-first, HTML strip, base64, QP soft-wrap, GBK, quote & signature stripping', () => {
  // 1) multipart/alternative: text/plain 优先于 text/html
  const multipart = [
    '--bnd123',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '纯文本核心通知：明早十点评审。',
    '> 历史引用应该被剥离',
    'On Mon, Dec 21, 2026 Alice wrote:',
    '旧回复内容不应保留',
    '-- ',
    '签名栏手机号不要保留',
    '--bnd123',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><p>HTML备用正文不应被选用</p></body></html>',
    '--bnd123--',
  ].join('\r\n');
  const mpOut = extractMailBodySnippet(Buffer.from(multipart, 'utf8'), 'multipart/alternative; boundary="bnd123"', '', 600);
  assert.match(mpOut, /纯文本核心通知：明早十点评审/);
  assert.doesNotMatch(mpOut, /HTML备用正文|历史引用|旧回复内容|签名栏/);

  // 2) 纯 text/html：去 script/style/标签并解码实体
  const html = '<html><head><style>.x{color:red}</style><script>alert(1)</script></head><body><p>Release &amp; Review &lt;v2&gt;</p><br><div>-----Original Message-----</div><div>old mail</div></body></html>';
  const htmlOut = extractMailBodySnippet(Buffer.from(html, 'utf8'), 'text/html; charset=utf-8', '', 600);
  assert.match(htmlOut, /Release & Review <v2>/);
  assert.doesNotMatch(htmlOut, /alert\(1\)|color:red|old mail/);

  // 3) base64 + Chinese quote marker（发件人:）
  const b64Plain = '周报请于周五前提交。\n发件人: 老王\n旧邮件正文';
  const b64Out = extractMailBodySnippet(Buffer.from(b64Plain, 'utf8').toString('base64'), 'text/plain; charset=utf-8', 'base64', 600);
  assert.match(b64Out, /周报请于周五前提交/);
  assert.doesNotMatch(b64Out, /旧邮件正文/);

  // 4) quoted-printable 软换行（=\r\n）
  const qp = 'Line one =\r\ncontinued cleanly=21\r\n';
  const qpOut = extractMailBodySnippet(Buffer.from(qp, 'latin1'), 'text/plain; charset=utf-8', 'quoted-printable', 600);
  assert.match(qpOut, /Line one continued cleanly!/);

  // 5) GBK / GB18030 中文编码（「测试通知」的 GBK 字节）
  const gbkBuf = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xcd, 0xa8, 0xd6, 0xaa]);
  const gbkOut = extractMailBodySnippet(gbkBuf, 'text/plain; charset=GBK', '', 600);
  assert.equal(gbkOut, '测试通知');
});

test('1B isSensitiveMailBody: blocks OTP/codes/password reset links/2FA/CVV and allows normal notices', () => {
  const blocked = [
    '您的登录验证码是 482910，5分钟内有效',
    'Your 2FA verification code: 739104',
    'Click here to password reset: https://example.com/reset?token=abc',
    '请勿泄漏您的 CVV 安全码 884',
    'Here is your one-time magic link to sign in',
    'Please use the following code: 123456 to reset',
    'Use 123456 to confirm your transaction',
  ];
  for (const body of blocked) {
    assert.equal(isSensitiveMailBody(body), true, `must block sensitive body: ${body}`);
  }

  const allowed = [
    '本周工程评审改至周四下午三点，请提前更新幻灯片与实验表格。',
    'Your paper submission #42 received camera-ready instructions from the chair.',
    '仓库 weekly release v2.0.0 构建完成，无异常。',
  ];
  for (const body of allowed) {
    assert.equal(isSensitiveMailBody(body), false, `must allow normal body: ${body}`);
  }
});

test('1B filterAndDedupMailDigest: filters bodySensitive & sensitive bodies, supports summarizeBody true/false & fallback', () => {
  const items = [
    {
      uid: '1',
      subject: '会议通知：下周评审',
      from: 'pm@example.com',
      summary: '下周三下午评审架构方案，请提前准备好接口文档。',
      snippet: 'raw snippet 1',
    },
    {
      uid: '2',
      subject: '周报提醒',
      from: 'lead@example.com',
      snippet: '请于周五前提交本周进展，并标注阻塞项。详细格式参见 https://example.com/tpl',
    },
    {
      uid: '3',
      subject: '账户提醒',
      from: 'noreply@example.com',
      snippet: '您的登录验证码为 665544，请勿告知他人。',
    },
    {
      uid: '4',
      subject: '普通主题无敏感词',
      from: 'sys@example.com',
      bodySensitive: true,
      snippet: 'safe text flagged by upstream',
    },
  ];

  const withSummary = filterAndDedupMailDigest({
    accountsResult: [{ alias: 'work', ok: true, items }],
    module: { enabled: true, summarizeBody: true, maxSummaryChars: 90 },
    nowMs: NOW_MS,
  });
  assert.equal(withSummary.count, 2);
  assert.equal(withSummary.filteredSensitive, 2, 'must count both sensitive body and bodySensitive flag');
  assert.match(withSummary.text, /摘要：下周三下午评审架构方案/);
  assert.match(withSummary.text, /摘要：请于周五前提交本周进展/);
  assert.doesNotMatch(withSummary.text, /665544|普通主题无敏感词|https:\/\/example\.com\/tpl/);
  assert.equal(summarizeMailFallback('详情见 https://example.com/a', 80), '详情见 [链接]');

  const withoutSummary = filterAndDedupMailDigest({
    accountsResult: [{ alias: 'work', ok: true, items }],
    module: { enabled: true, summarizeBody: false },
    nowMs: NOW_MS,
  });
  assert.equal(withoutSummary.count, 2);
  assert.doesNotMatch(withoutSummary.text, /摘要：/);
});
