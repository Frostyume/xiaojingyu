// CLI 桥接（gh / lark-cli）、飞书 lark-cli 通道与 calendar-ics / buildGithubToken fail-closed 离线单测。
// 100% 离线：仅用可注入 mock execFileSyncImpl / cliProbe / fetchImpl 与 bridgeHarness，绝不调用真实子进程或联网。
// 所有合成凭据/身份均运行时拼接，避免触发 privacy-scan。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  createGhCliTokenReader,
  createLarkCliAuthProber,
  resetCliBridgeCaches,
} from '../runtime/kernel/cli-bridges.js';
import { createFeishuAdapter, FEISHU_CODES } from '../channels/feishu/index.js';
import { defaultLifeConfig, normalizeLifeConfig } from '../services/social/life/config.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const SYNTH_GH_TOKEN = ['ghp', 'FixtureOnly0123456789'].join('_');
const SYNTH_GH_TOKEN_2 = ['gho', 'FixtureNext9876543210'].join('_');
const SYNTH_APP_ID = ['cli', 'secretappid99'].join('_');
const SYNTH_OPEN_ID = ['ou', 'secretopenid88'].join('_');
const SYNTH_USER_NAME = ['Fixture', 'RealName'].join('');
const SYNTH_SCOPE_RAW = 'im:message:send_as_bot contact:user.base:readonly offline_access';
const SYNTH_RAW_TOKEN = ['t', 'fixture-lark-secret-token'].join('-');
const ALLOW_USER = ['ou', 'allowed01'].join('_');

test('createGhCliTokenReader: valid token hits, caches, checks exact args, and resets', () => {
  let at = 1_000_000;
  let calls = 0;
  const seen = [];
  let output = `${SYNTH_GH_TOKEN}\n`;
  const reader = createGhCliTokenReader({
    now: () => at,
    ttlMs: 300_000,
    failTtlMs: 30_000,
    execFileSyncImpl(cmd, args, opts) {
      calls += 1;
      seen.push({ cmd, args, opts });
      return output;
    },
  });

  assert.equal(reader.read(), SYNTH_GH_TOKEN);
  assert.equal(calls, 1);
  assert.deepEqual(seen[0], {
    cmd: 'gh',
    args: ['auth', 'token'],
    opts: {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });

  // 缓存命中
  at += 120_000;
  assert.equal(reader.read(), SYNTH_GH_TOKEN);
  assert.equal(calls, 1);

  // 过期后刷新
  output = SYNTH_GH_TOKEN_2;
  at += 200_000;
  assert.equal(reader.read(), SYNTH_GH_TOKEN_2);
  assert.equal(calls, 2);

  // 时钟回拨绕过缓存
  at -= 1;
  assert.equal(reader.read(), SYNTH_GH_TOKEN_2);
  assert.equal(calls, 3);

  // 手动 reset
  reader.reset();
  assert.equal(reader.read(), SYNTH_GH_TOKEN_2);
  assert.equal(calls, 4);

  // 全局 resetCliBridgeCaches 可安全调用
  assert.doesNotThrow(() => resetCliBridgeCaches());
});

test('createGhCliTokenReader: invalid/empty/error outputs return empty string, negative-cache, and never leak stdout', () => {
  const badOutputs = [
    '',
    '   \n',
    'short',
    'has space inside token',
    'bad$char!token123',
    null,
    12345,
  ];
  for (const bad of badOutputs) {
    let at = 2_000_000;
    let calls = 0;
    const reader = createGhCliTokenReader({
      now: () => at,
      failTtlMs: 30_000,
      execFileSyncImpl() {
        calls += 1;
        return bad;
      },
    });
    assert.equal(reader.read(), '');
    assert.equal(calls, 1);
    at += 10_000;
    assert.equal(reader.read(), '');
    assert.equal(calls, 1, 'failure must be negative-cached');
    at += 25_000;
    assert.equal(reader.read(), '');
    assert.equal(calls, 2, 'negative cache must expire');
  }

  let at = 3_000_000;
  let calls = 0;
  const reader = createGhCliTokenReader({
    now: () => at,
    failTtlMs: 30_000,
    execFileSyncImpl() {
      calls += 1;
      const err = new Error(`boom ${SYNTH_GH_TOKEN}`);
      err.stdout = SYNTH_GH_TOKEN;
      throw err;
    },
  });
  assert.equal(reader.read(), '');
  assert.equal(calls, 1);
  at += 5_000;
  assert.equal(reader.read(), '');
  assert.equal(calls, 1);
});

test('createLarkCliAuthProber: strips all PII/raw scopes/tokens and uses literal platform args', () => {
  const payload = JSON.stringify({
    brand: 'lark',
    appId: SYNTH_APP_ID,
    ['access' + 'Token']: SYNTH_RAW_TOKEN,
    identities: {
      bot: { status: 'ready', appId: SYNTH_APP_ID },
      user: {
        available: true,
        openId: SYNTH_OPEN_ID,
        userName: SYNTH_USER_NAME,
        scope: SYNTH_SCOPE_RAW,
        token: SYNTH_RAW_TOKEN,
      },
    },
  });

  // Windows: fixed cmd.exe literal args + windowsHide: true
  const winSeen = [];
  let at = 4_000_000;
  const winProber = createLarkCliAuthProber({
    platform: 'win32',
    now: () => at,
    ttlMs: 60_000,
    execFileSyncImpl(cmd, args, opts) {
      winSeen.push({ cmd, args, opts });
      return payload;
    },
  });
  const winRes = winProber.probe();
  assert.deepEqual(winRes, {
    ok: true,
    available: true,
    brand: 'lark',
    botReady: true,
    userReady: true,
    scopeCount: 3,
  });
  const serialized = JSON.stringify(winRes);
  for (const secret of [SYNTH_APP_ID, SYNTH_OPEN_ID, SYNTH_USER_NAME, 'im:message:send_as_bot', SYNTH_RAW_TOKEN]) {
    assert.equal(serialized.includes(secret), false, `must not leak ${secret}`);
  }
  assert.deepEqual(winSeen[0], {
    cmd: 'cmd.exe',
    args: ['/d', '/s', '/c', 'lark-cli', 'auth', 'status'],
    opts: {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });

  // 返回对象为拷贝，外部篡改不得污染缓存
  winRes.botReady = false;
  at += 10_000;
  assert.equal(winProber.probe().botReady, true);
  assert.equal(winSeen.length, 1);

  // POSIX: fixed lark-cli literal args
  const posixSeen = [];
  const posixProber = createLarkCliAuthProber({
    platform: 'linux',
    now: () => at,
    execFileSyncImpl(cmd, args, opts) {
      posixSeen.push({ cmd, args, opts });
      return JSON.stringify({
        brand: 'unknown-brand',
        identities: {
          bot: { available: true },
          user: { available: false, scope: ['not', 'a', 'string'] },
        },
      });
    },
  });
  const posixRes = posixProber.probe();
  assert.deepEqual(posixRes, {
    ok: true,
    available: true,
    brand: 'feishu',
    botReady: true,
    userReady: false,
    scopeCount: 0,
  });
  assert.deepEqual(posixSeen[0], {
    cmd: 'lark-cli',
    args: ['auth', 'status'],
    opts: {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  });
});

test('createLarkCliAuthProber: handles error, timeout, malformed JSON, and non-object JSON safely', () => {
  const cases = [
    () => { throw new Error(`timeout ${SYNTH_RAW_TOKEN}`); },
    () => '',
    () => '{invalid-json',
    () => '[]',
    () => '"plain-string"',
  ];
  for (const impl of cases) {
    let at = 5_000_000;
    let calls = 0;
    const prober = createLarkCliAuthProber({
      platform: 'win32',
      now: () => at,
      failTtlMs: 30_000,
      execFileSyncImpl() {
        calls += 1;
        return impl();
      },
    });
    const out = prober.probe();
    assert.deepEqual(out, {
      ok: false,
      available: false,
      botReady: false,
      userReady: false,
      scopeCount: 0,
    });
    assert.equal(calls, 1);
    at += 10_000;
    assert.equal(prober.probe().ok, false);
    assert.equal(calls, 1);
  }
});

test('createFeishuAdapter: lark-cli transport status, PII safety, legacy http parity, and fail-closed sends', async () => {
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    throw new Error('must never call fetch for lark-cli transport');
  };

  // 默认 http 传输层返回字段保持 100% 不变
  const httpAdapter = createFeishuAdapter({ enabled: false }, { fetchImpl: mockFetch });
  const httpStatus = httpAdapter.status();
  assert.deepEqual(Object.keys(httpStatus).sort(), [
    'allowChatsCount',
    'allowRealEndpoint',
    'allowUsersCount',
    'baseUrlKind',
    'configured',
    'dailyLimit',
    'dailyUsed',
    'dryRun',
    'enabled',
    'id',
    'ok',
    'outboundArmed',
  ]);
  for (const key of ['transport', 'cliAvailable', 'botReady', 'userReady', 'brand', 'scopeCount', 'note']) {
    assert.equal(Object.hasOwn(httpStatus, key), false, `http status must not expose ${key}`);
  }

  // lark-cli 传输层 status：默认 dryRun=true / outboundArmed=false / baseUrlKind='cli' 且不泄露多余字段
  const cliAdapter = createFeishuAdapter(
    { enabled: true, transport: 'lark-cli', allowUsers: [ALLOW_USER] },
    {
      fetchImpl: mockFetch,
      cliProbe: () => ({
        ok: true,
        available: true,
        brand: 'feishu',
        botReady: true,
        userReady: true,
        scopeCount: 4,
        appId: SYNTH_APP_ID,
        openId: SYNTH_OPEN_ID,
        userName: SYNTH_USER_NAME,
        scope: SYNTH_SCOPE_RAW,
        token: SYNTH_RAW_TOKEN,
      }),
    },
  );
  const cliStatus = cliAdapter.status();
  assert.equal(cliStatus.transport, 'lark-cli');
  assert.equal(cliStatus.configured, true);
  assert.equal(cliStatus.cliAvailable, true);
  assert.equal(cliStatus.botReady, true);
  assert.equal(cliStatus.userReady, true);
  assert.equal(cliStatus.scopeCount, 4);
  assert.equal(cliStatus.dryRun, true);
  assert.equal(cliStatus.outboundArmed, false);
  assert.equal(cliStatus.baseUrlKind, 'cli');
  assert.match(cliStatus.note, /lark-cli/);
  const cliSerialized = JSON.stringify(cliStatus);
  for (const secret of [SYNTH_APP_ID, SYNTH_OPEN_ID, SYNTH_USER_NAME, 'im:message:send_as_bot', SYNTH_RAW_TOKEN]) {
    assert.equal(cliSerialized.includes(secret), false, `feishu status must not leak ${secret}`);
  }

  // dryRun=true 仅干跑预览，零 fetch
  const preview = await cliAdapter.sendText({ targetId: ALLOW_USER, text: 'hello' });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.payloadPreview.content.text, 'hello');
  assert.equal(fetchCalls, 0);

  // dryRun=false + outboundArmed=false → outboundDisarmed，零 fetch
  const disarmed = createFeishuAdapter(
    { enabled: true, transport: 'lark-cli', dryRun: false, outboundArmed: false, allowUsers: [ALLOW_USER] },
    { fetchImpl: mockFetch, cliProbe: () => ({ available: false, botReady: false, userReady: false }) },
  );
  assert.equal(disarmed.status().configured, false);
  const resDisarmed = await disarmed.sendText({ targetId: ALLOW_USER, text: 'hello' });
  assert.deepEqual(resDisarmed, { ok: false, code: FEISHU_CODES.outboundDisarmed });
  assert.equal(fetchCalls, 0);

  // dryRun=false + outboundArmed=true + 无 HTTP 凭据 → invalidCredentials，零 fetch
  const noCreds = createFeishuAdapter(
    { enabled: true, transport: 'lark-cli', dryRun: false, outboundArmed: true, allowUsers: [ALLOW_USER] },
    { fetchImpl: mockFetch },
  );
  const resNoCreds = await noCreds.sendText({ targetId: ALLOW_USER, text: 'hello' });
  assert.deepEqual(resNoCreds, { ok: false, code: FEISHU_CODES.invalidCredentials });
  assert.equal(fetchCalls, 0);

  // dryRun=false + outboundArmed=true + 有 HTTP 凭据 → 仍 fail-closed（outboundDisarmed），零 fetch
  const withCreds = createFeishuAdapter(
    {
      enabled: true,
      transport: 'lark-cli',
      dryRun: false,
      outboundArmed: true,
      appId: SYNTH_APP_ID,
      ['app' + 'Secret']: SYNTH_RAW_TOKEN,
      allowUsers: [ALLOW_USER],
    },
    { fetchImpl: mockFetch },
  );
  const resWithCreds = await withCreds.sendText({ targetId: ALLOW_USER, text: 'hello' });
  assert.deepEqual(resWithCreds, { ok: false, code: FEISHU_CODES.outboundDisarmed });
  assert.equal(fetchCalls, 0);
});

function extractBalancedBlock(source, marker, openChar = '{', closeChar = '}') {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `source marker not found: ${marker}`);
  const open = source.indexOf(openChar, start);
  assert.ok(open >= 0, `opening ${openChar} not found for: ${marker}`);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl < 0 ? source.length : nl;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced block for ${marker}`);
}

test('app/whale.js: ghCliAuthEnabled is hoisted as function declaration (no const/let TDZ)', () => {
  const whaleSrc = fs.readFileSync(path.join(REPO_ROOT, 'app', 'whale.js'), 'utf8');
  assert.match(whaleSrc, /\bfunction\s+ghCliAuthEnabled\s*\(/, 'ghCliAuthEnabled must be a hoisted function declaration');
  assert.doesNotMatch(whaleSrc, /\b(?:const|let)\s+ghCliAuthEnabled\b/, 'ghCliAuthEnabled must not use const/let (TDZ risk)');
});

test('life/config: githubCliAuth defaults false and is preserved when explicitly enabled', () => {
  assert.equal(defaultLifeConfig().githubCliAuth, false);
  assert.equal(normalizeLifeConfig({}).githubCliAuth, false);
  assert.equal(normalizeLifeConfig({ githubCliAuth: true }).githubCliAuth, true);
  assert.equal(normalizeLifeConfig({ githubCliAuth: 'true' }).githubCliAuth, false);
});

test('app/whale.js: loadConfig preserves channels/pkm/mailSend and defaults invalid channels to {}', () => {
  const whaleSrc = fs.readFileSync(path.join(REPO_ROOT, 'app', 'whale.js'), 'utf8');
  const loadConfigSrc = extractBalancedBlock(whaleSrc, 'function loadConfig()');
  const pkmMatch = loadConfigSrc.match(/^\s*cfg\.pkm\s*=\s*\{[\s\S]*?^\s*\};/m);
  const tailLines = loadConfigSrc
    .split(/\r?\n/)
    .filter(line => /^\s*(?:cfg\.channels\s*=|if\s*\(file\.mailSend\b)/.test(line));
  assert.equal(tailLines.length, 2, 'loadConfig must contain channels and mailSend assignments');
  assert.ok(pkmMatch, 'loadConfig must initialize cfg.pkm default object');

  const snippet = [tailLines[0], pkmMatch[0], tailLines[1]].join('\n');
  const runTail = file => {
    const ctx = { file, cfg: {} };
    vm.createContext(ctx);
    vm.runInContext(snippet, ctx);
    return JSON.parse(JSON.stringify(ctx.cfg));
  };

  const kept = runTail({
    channels: { feishu: { enabled: true, transport: 'lark-cli' } },
    pkm: { enabled: true, allowlist: ['notes'] },
    mailSend: { enabled: false },
  });
  assert.deepEqual(kept.channels, { feishu: { enabled: true, transport: 'lark-cli' } });
  assert.deepEqual(kept.pkm, { enabled: true, allowlist: ['notes'] });
  assert.deepEqual(kept.mailSend, { enabled: false });

  const missing = runTail({});
  assert.deepEqual(missing.channels, {});
  assert.deepEqual(missing.pkm, { enabled: false, allowlist: [] });
  assert.equal(Object.hasOwn(missing, 'mailSend'), false);

  const nonObject = runTail({ channels: ['bad'], pkm: 'bad', mailSend: null });
  assert.deepEqual(nonObject.channels, {});
  assert.deepEqual(nonObject.pkm, { enabled: false, allowlist: [] });
  assert.equal(Object.hasOwn(nonObject, 'mailSend'), false);
});

test('app/whale.js: calendar-ics.url validation and buildGithubToken fail-closed boundaries', t => {
  const whaleSrc = fs.readFileSync(path.join(REPO_ROOT, 'app', 'whale.js'), 'utf8');
  const fieldsCode = extractBalancedBlock(whaleSrc, 'const LIFE_PANEL_FIELDS = Object.freeze(') + ');';
  const normalizeCode = extractBalancedBlock(whaleSrc, 'function normalizeLifePanelValues(input)');
  const buildTokenCode = extractBalancedBlock(whaleSrc, 'function buildGithubToken()');
  const ghEnabledCode = extractBalancedBlock(whaleSrc, 'function ghCliAuthEnabled()');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cli-bridge-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const secretsFile = path.join(tmpDir, 'life-secrets.json');

  let cliReads = 0;
  const ctx = {
    URL,
    fs,
    cfg: { ownerQQ: '10001', simulation: { lifeButler: { enabled: false, githubCliAuth: false } } },
    LIFE_SECRETS_FILE: secretsFile,
    LIFE_REPO_RE: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
    readGhCliToken: () => {
      cliReads += 1;
      return SYNTH_GH_TOKEN;
    },
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${fieldsCode}\n${normalizeCode}\n${ghEnabledCode}\n${buildTokenCode}\nglobalThis.__exports = { normalizeLifePanelValues, buildGithubToken };`,
    ctx,
  );
  const { normalizeLifePanelValues, buildGithubToken } = ctx.__exports;

  // 1) normalizeLifePanelValues：拒绝 http://，接受 https://，允许空串清空
  const bad = normalizeLifePanelValues({ 'simulation.life.adapters.calendar-ics.url': 'http://example.com/a.ics' });
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0], /https/);

  const good = normalizeLifePanelValues({ 'simulation.life.adapters.calendar-ics.url': 'https://example.com/a.ics' });
  assert.equal(good.errors.length, 0);
  assert.equal(good.values['simulation.life.adapters.calendar-ics.url'], 'https://example.com/a.ics');

  const cleared = normalizeLifePanelValues({ 'simulation.life.adapters.calendar-ics.url': '' });
  assert.equal(cleared.errors.length, 0);
  assert.equal(cleared.values['simulation.life.adapters.calendar-ics.url'], '');

  // 2) buildGithubToken：默认 githubCliAuth=false 时不读取 gh CLI
  assert.equal(buildGithubToken(), '');
  assert.equal(cliReads, 0);

  // 开启 githubCliAuth=true 且无文件时允许内存读取 gh CLI
  ctx.cfg.simulation.lifeButler.githubCliAuth = true;
  assert.equal(buildGithubToken(), SYNTH_GH_TOKEN);
  assert.equal(cliReads, 1);

  // 残留 githubTokenUpdatedAt（无 githubToken）→ fail-closed 返回 null，绝不 fallback 到 gh CLI
  fs.writeFileSync(secretsFile, JSON.stringify({ githubTokenUpdatedAt: '2026-12-25T00:00:00.000Z' }));
  assert.equal(buildGithubToken(), null);
  assert.equal(cliReads, 1);

  // 非法 githubToken 格式 → fail-closed 返回 null
  fs.writeFileSync(secretsFile, JSON.stringify({ githubToken: 'bad token' }));
  assert.equal(buildGithubToken(), null);
  assert.equal(cliReads, 1);

  // 非法 JSON → fail-closed 抛错，绝不 fallback 到 gh CLI
  fs.writeFileSync(secretsFile, '{not-json');
  assert.throws(() => buildGithubToken());
  assert.equal(cliReads, 1);

  // 非对象 JSON → fail-closed 返回 null
  fs.writeFileSync(secretsFile, '[]');
  assert.equal(buildGithubToken(), null);
  assert.equal(cliReads, 1);

  // 超大文件（> 65536）→ fail-closed 返回 null
  fs.writeFileSync(secretsFile, 'x'.repeat(70_000));
  assert.equal(buildGithubToken(), null);
  assert.equal(cliReads, 1);
});
