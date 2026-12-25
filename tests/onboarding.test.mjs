import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { bridgeHarness } from './bridge-harness.mjs';
import { validateField, validateConfigPatch } from '../runtime/kernel/config-schema.js';
import * as onboarding from '../runtime/kernel/onboarding.js';
import { createPersonalRouteHandler } from '../console/routes-personal.js';
import { atomicWriteJson, readJsonSafe } from '../runtime/kernel/state-file.js';
import {
  ONBOARDING_PRESETS,
  getOnboardingPreset,
  probePkmDirectory,
  probeCalendarSource,
  probeMailRule,
  buildOnboardingSummary,
} from '../runtime/kernel/onboarding.js';

const exampleCfg = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));

function tempDir(t, prefix = 'onboarding-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('onboarding presets: three frozen scenes expose expected fields and every patch passes validateConfigPatch', () => {
  assert.equal(Object.isFrozen(ONBOARDING_PRESETS), true);
  assert.equal(ONBOARDING_PRESETS.length, 3);
  assert.deepEqual(ONBOARDING_PRESETS.map((item) => item.id), ['desktop-only', 'personal-plus-dm', 'full-companion']);
  for (const preset of ONBOARDING_PRESETS) {
    assert.equal(Object.isFrozen(preset), true);
    assert.equal(Object.isFrozen(preset.cautions), true);
    assert.equal(Object.isFrozen(preset.patch), true);
    assert.equal(typeof preset.name, 'string');
    assert.equal(typeof preset.badge, 'string');
    assert.equal(typeof preset.summary, 'string');
    assert.ok(Array.isArray(preset.cautions) && preset.cautions.length >= 1);
    const result = validateConfigPatch(exampleCfg, preset.patch);
    assert.deepEqual(result.errors, [], `${preset.id} 预设必须 0 未知键 / 0 类型错误`);
    assert.equal(result.ok, true);
    assert.deepEqual(Object.keys(result.values).sort(), Object.keys(preset.patch).sort());
    const unknown = Object.keys(preset.patch).filter((key) => !key.includes('.'));
    assert.deepEqual(unknown, []);
  }
  // 高扰动项在全部预设中都不会被打开。
  for (const preset of ONBOARDING_PRESETS) {
    assert.notEqual(preset.patch['features.qzone'], true);
    assert.notEqual(preset.patch['features.qzoneCommentReply'], true);
    assert.notEqual(preset.patch['features.dailyReport'], true);
    assert.notEqual(preset.patch['features.voice'], true);
  }
  assert.deepEqual(ONBOARDING_PRESETS[0].patch, {
    'features.share': false,
    'features.shareModule': false,
    'features.qzone': false,
    'features.qzoneCommentReply': false,
    'features.signature': false,
    'features.dailyReport': false,
    'features.voice': false,
    'simulation.innerLife.enabled': false,
    'simulation.dailyReport.enabled': false,
    'simulation.lifeButler.enabled': true,
    'simulation.lifeButler.digest.enabled': false,
    'simulation.reminders.enabled': true,
  });
  assert.equal(ONBOARDING_PRESETS[1].patch['features.outerWorld'], true);
  assert.equal(ONBOARDING_PRESETS[1].patch['features.share'], false);
  assert.equal(ONBOARDING_PRESETS[2].patch['features.share'], true);
  assert.equal(ONBOARDING_PRESETS[2].patch['simulation.lifeButler.enabled'], true);
  assert.equal(ONBOARDING_PRESETS[2].patch['simulation.rice.enabled'], true);
  // 预设 patch 的值全为布尔，真实 schema 的字段定义也能逐项校验。
  for (const preset of ONBOARDING_PRESETS) {
    for (const [key, value] of Object.entries(preset.patch)) {
      assert.equal(typeof value, 'boolean', key);
      const field = { key, type: 'boolean' };
      assert.equal(validateField(field, value).ok, true, key);
    }
  }
});

test('getOnboardingPreset returns a deep copy on hit and null on miss', () => {
  const hit = getOnboardingPreset('desktop-only');
  assert.equal(hit.id, 'desktop-only');
  assert.equal(hit.name, '仅桌面个人助理');
  hit.patch['features.voice'] = true;
  hit.cautions.push('被篡改');
  assert.equal(getOnboardingPreset('desktop-only').patch['features.voice'], false);
  assert.equal(getOnboardingPreset('desktop-only').cautions.includes('被篡改'), false);
  assert.equal(getOnboardingPreset('nope'), null);
  assert.equal(getOnboardingPreset(''), null);
  assert.equal(getOnboardingPreset('__proto__'), null);
  assert.equal(getOnboardingPreset('constructor'), null);
});

test('probePkmDirectory: safe temp tree passes with bounded read-only stats and never echoes the physical path', t => {
  const base = tempDir(t);
  const root = path.join(base, 'notes-root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.md'), '# A\n');
  fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'B\n');
  fs.writeFileSync(path.join(root, 'sub', 'c.markdown'), 'C\n');
  fs.writeFileSync(path.join(root, 'ignore.pdf'), 'PDF');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=fixture\n');
  fs.writeFileSync(path.join(root, '.hidden.md'), '# hidden\n');
  fs.writeFileSync(path.join(root, 'private.key'), 'KEY');
  fs.writeFileSync(path.join(root, 'token.json'), '{}');
  fs.writeFileSync(path.join(root, 'local.db'), 'DB');
  fs.writeFileSync(path.join(root, 'node_modules', 'skip.md'), '# skip\n');
  fs.writeFileSync(path.join(root, '.git', 'skip.md'), '# skip\n');
  fs.writeFileSync(path.join(root, 'state', 'skip.md'), '# skip\n');
  fs.writeFileSync(path.join(outside, 'outside.md'), '# outside\n');
  // 目录 junction 在 Windows 无需管理员权限，lstatSync 同样报告符号链接。
  fs.symlinkSync(outside, path.join(root, 'escape-link'), 'junction');

  const result = probePkmDirectory(root);
  assert.equal(result.ok, true);
  assert.equal(result.code, 'ok');
  assert.equal(result.message, '目录安全可读（试检未修改任何文件）');
  assert.equal(result.stats.eligibleFiles, 3);
  assert.equal(result.stats.skippedSymlinks, 1);
  // .env + .hidden.md + private.key + token.json + local.db + node_modules + .git + state
  assert.equal(result.stats.skippedSensitive, 8);
  assert.equal(result.stats.truncated, false);
  assert.deepEqual(result.stats.sampleNames, ['a.md', 'sub/b.txt', 'sub/c.markdown']);
  assert.ok(result.stats.sampleNames.every((name) => !name.includes('\\') && !name.includes(':') && !name.includes(base)));
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(root), false, '不得回显物理路径');
  assert.equal(serialized.includes(base), false, '不得回显父级物理路径');
  assert.equal(serialized.includes('outside.md'), false, '不得跟随逃逸软链');
  assert.equal(serialized.includes('SECRET'), false);

  // 上限：maxEntries 触发 truncated，maxSampleNames 限制示例条数。
  const bounded = probePkmDirectory(root, { maxEntries: 2, maxSampleNames: 1 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.stats.truncated, true);
  assert.ok(bounded.stats.sampleNames.length <= 1);
  const limitedSamples = probePkmDirectory(root, { maxSampleNames: 1 });
  assert.equal(limitedSamples.stats.eligibleFiles, 3);
  assert.equal(limitedSamples.stats.sampleNames.length, 1);
});

test('probePkmDirectory: relative, UNC, control-char, missing, symlink/file and sensitive roots are rejected without echoing paths', t => {
  const base = tempDir(t);
  const cases = [
    [probePkmDirectory(''), 'pkm-path-empty'],
    [probePkmDirectory(null), 'pkm-path-empty'],
    [probePkmDirectory(123), 'pkm-path-empty'],
    [probePkmDirectory('   '), 'pkm-path-empty'],
    [probePkmDirectory('relative/notes'), 'pkm-path-not-absolute'],
    [probePkmDirectory('C:/notes\u0000evil'), 'pkm-path-invalid'],
    [probePkmDirectory('C:/notes\nnext'), 'pkm-path-invalid'],
    [probePkmDirectory('\\\\server\\share\\notes'), 'pkm-path-not-absolute'],
    [probePkmDirectory('//server/share/notes'), 'pkm-path-not-absolute'],
    [probePkmDirectory(base + path.sep + 'sub' + path.sep + '..' + path.sep + 'other'), 'pkm-path-not-absolute'],
  ];
  for (const [result, code] of cases) {
    assert.equal(result.ok, false, `${code} 应被拦截`);
    assert.equal(result.code, code);
    assert.equal(typeof result.message, 'string');
    assert.equal(JSON.stringify(result).includes(base), false, '错误响应不得回显路径');
  }

  const missing = probePkmDirectory(path.join(base, 'does-not-exist'));
  assert.deepEqual([missing.ok, missing.code], [false, 'pkm-dir-missing']);

  const file = path.join(base, 'plain.md');
  fs.writeFileSync(file, '# file\n');
  const asFile = probePkmDirectory(file);
  assert.deepEqual([asFile.ok, asFile.code], [false, 'pkm-dir-symlink-or-file']);

  const realDir = path.join(base, 'real-notes');
  fs.mkdirSync(realDir);
  const linkedRoot = path.join(base, 'linked-root');
  fs.symlinkSync(realDir, linkedRoot, 'junction');
  const asRootLink = probePkmDirectory(linkedRoot);
  assert.deepEqual([asRootLink.ok, asRootLink.code], [false, 'pkm-dir-symlink-or-file']);
  assert.equal(JSON.stringify(asRootLink).includes(linkedRoot), false);

  for (const name of ['.git', 'state', 'node_modules', 'secrets', 'credentials', '.notes']) {
    // 让根目录名本身等于敏感/隐藏目录名。
    const holder = path.join(base, 'holder-' + name.replace(/\W/g, '_'));
    fs.mkdirSync(holder, { recursive: true });
    const root = path.join(holder, name);
    fs.mkdirSync(root);
    const result = probePkmDirectory(root);
    assert.deepEqual([result.ok, result.code], [false, 'pkm-dir-blocked'], `${name} 根目录应被拦截`);
    assert.equal(JSON.stringify(result).includes(root), false);
  }
});

test('probeCalendarSource: https public feed passes without echoing query secrets; http, credentials and private hosts are blocked', () => {
  const ok = probeCalendarSource({ kind: 'ics', url: 'https://cal.example.com/feed.ics?secret=abc' });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'ok');
  assert.equal(ok.kind, 'ics');
  assert.equal(ok.host, 'cal.example.com');
  assert.equal(ok.message, '地址格式与 HTTPS/私网边界校验通过（试检未发起外网连接）');
  const serialized = JSON.stringify(ok);
  assert.equal(serialized.includes('secret'), false, '不得回显 query secret');
  assert.equal(serialized.includes('abc'), false, '不得回显 token 片段');
  assert.equal(serialized.includes('/feed.ics'), false, '不得回显完整路径');

  const caldav = probeCalendarSource({ kind: 'caldav', url: 'https://dav.example.org/calendars/owner/' });
  assert.equal(caldav.ok, true);
  assert.equal(caldav.kind, 'caldav');
  assert.equal(caldav.host, 'dav.example.org');
  assert.equal(probeCalendarSource({ url: 'https://cal.example.com/feed.ics' }).kind, 'ics', '缺省 kind 为 ics');

  const kindInvalid = probeCalendarSource({ kind: 'imap', url: 'https://cal.example.com/feed.ics' });
  assert.deepEqual([kindInvalid.ok, kindInvalid.code], [false, 'calendar-kind-invalid']);

  for (const url of ['http://cal.example.com/feed.ics', 'ftp://cal.example.com/feed.ics', 'not a url', '', 'file:///etc/passwd']) {
    const result = probeCalendarSource({ kind: 'ics', url });
    assert.equal(result.ok, false, url);
    assert.equal(result.code, 'calendar-url-invalid', url);
  }
  const creds = probeCalendarSource({ kind: 'ics', url: 'https://' + 'user' + ':' + 'pass@example.com/feed.ics' });
  assert.deepEqual([creds.ok, creds.code], [false, 'calendar-url-credentials']);
  assert.equal(JSON.stringify(creds).includes('pass'), false);

  const privateUrls = [
    'https://localhost/feed.ics',
    'https://sub.localhost/feed.ics',
    'https://printer.local/feed.ics',
    'https://metadata.internal/feed.ics',
    'https://127.0.0.1/',
    'https://127.8.9.10/feed.ics',
    'https://10.0.0.8/',
    'https://192.168.1.5/',
    'https://172.16.0.1/',
    'https://172.31.255.254/',
    'https://169.254.169.254/latest/meta-data',
    'https://0.0.0.0/',
    'https://[::1]/',
    'https://[fe80::1]/',
    'https://[fc00::1]/',
    'https://[fd12:3456::1]/',
    'https://[::ffff:127.0.0.1]/',
  ];
  for (const url of privateUrls) {
    const result = probeCalendarSource({ kind: 'ics', url });
    assert.equal(result.ok, false, url);
    assert.equal(result.code, 'calendar-url-private-host', url);
  }
  // 相邻公网地址不应被误伤。
  for (const url of ['https://172.32.0.1/feed.ics', 'https://172.15.0.1/feed.ics', 'https://8.8.8.8/feed.ics']) {
    assert.equal(probeCalendarSource({ kind: 'ics', url }).ok, true, url);
  }
});

test('probeMailRule: empty list, bad recipients, newlines, wildcards and quota are rejected; valid lists summarize without echoing addresses', () => {
  const empty = [
    probeMailRule({}),
    probeMailRule({ allowedRecipients: [] }),
    probeMailRule({ allowedRecipients: '' }),
    probeMailRule({ allowedRecipients: ' , \n , ' }),
    probeMailRule({ allowedRecipients: [' ', ''] }),
  ];
  for (const result of empty) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'mail-allowlist-empty');
    assert.equal(result.message, '收件白名单不能为空；留空时邮件发送保持关闭');
  }

  for (const allowedRecipients of [
    'not-an-email',
    'a@b',
    'a@b.c@d.e',
    ['alice@example.com', 'bad address'],
    ['alice@example.com\nmallory@evil.test'],
    ['alice@example.com\r\nevil@test.com'],
    ['*@example.com'],
    ['@*.example.com'],
    ['@nodot'],
    'a@example.com, <script>@x.com',
  ]) {
    const result = probeMailRule({ allowedRecipients });
    assert.equal(result.ok, false, JSON.stringify(allowedRecipients));
    assert.equal(result.code, 'mail-recipient-invalid', JSON.stringify(allowedRecipients));
    assert.equal(JSON.stringify(result).includes('alice@example.com'), false, '错误信息不回显邮箱');
  }

  for (const dailyLimit of [0, 51, -1, 1.5, 'abc', '100', true, NaN]) {
    const result = probeMailRule({ allowedRecipients: ['alice@example.com'], dailyLimit });
    assert.equal(result.ok, false, String(dailyLimit));
    assert.equal(result.code, 'mail-limit-invalid', String(dailyLimit));
  }

  const okArray = probeMailRule({ allowedRecipients: ['alice@example.com', '@example.org', 'bob@partner.io'], dailyLimit: 10 });
  assert.equal(okArray.ok, true);
  assert.equal(okArray.code, 'ok');
  assert.equal(okArray.normalizedCount, 3);
  assert.equal(okArray.exactCount, 2);
  assert.equal(okArray.domainCount, 1);
  assert.equal(okArray.dailyLimit, 10);
  const serialized = JSON.stringify(okArray);
  assert.equal(serialized.includes('alice@example.com'), false, '不回显完整邮箱');
  assert.equal(serialized.includes('bob@partner.io'), false, '不回显完整邮箱');
  assert.equal(serialized.includes('@example.org'), false, '不回显域名条目');

  const okString = probeMailRule({ allowedRecipients: 'alice@example.com, bob@example.com\n@club.example', dailyLimit: 25 });
  assert.equal(okString.ok, true);
  assert.equal(okString.normalizedCount, 3);
  assert.equal(okString.exactCount, 2);
  assert.equal(okString.domainCount, 1);
  assert.equal(okString.dailyLimit, 25);
  assert.equal(probeMailRule({ allowedRecipients: 'alice@example.com' }).dailyLimit, 10, '默认每日上限 10');
  assert.equal(probeMailRule({ allowedRecipients: '@only-domain.test', dailyLimit: 50 }).ok, true);
  assert.equal(probeMailRule({ allowedRecipients: '@only-domain.test', dailyLimit: 1 }).ok, true);
});

test('buildOnboardingSummary: six read-only checks reflect status without leaking secrets', () => {
  const empty = buildOnboardingSummary();
  assert.equal(empty.dshReady, false);
  assert.equal(empty.snowlumaConnected, false);
  assert.equal(empty.storageEnabled, true);
  assert.equal(empty.mode, 'unknown');
  assert.equal(empty.activePreset, null);
  assert.deepEqual(empty.checks.map((item) => item.id), ['dsh', 'storage', 'qq', 'pkm', 'calendar', 'mail']);
  assert.deepEqual(empty.checks.map((item) => item.level), ['warn', 'ok', 'info', 'info', 'info', 'info']);
  assert.equal(empty.checks[0].detail, '未连接，请确认 DSH 已启动');
  assert.equal(empty.checks[1].detail, '已启用（本地 WAL）');
  assert.equal(empty.checks[2].detail, '未连接（仅用桌面端可忽略）');

  const ready = buildOnboardingSummary({
    cfg: { storage: { enabled: false }, ownerQQ: 123456789, consoleToken: 'fixture-' + 'secret-123456' },
    status: { mode: 'reserved2', dshReady: true, snowluma: { connected: true, ['access' + 'Token']: 'fixture-snowluma' } },
    activePreset: 'desktop-only',
  });
  assert.equal(ready.dshReady, true);
  assert.equal(ready.snowlumaConnected, true);
  assert.equal(ready.storageEnabled, false);
  assert.equal(ready.mode, 'reserved2');
  assert.equal(ready.activePreset, 'desktop-only');
  assert.deepEqual(ready.checks.map((item) => item.level), ['ok', 'warn', 'ok', 'info', 'info', 'info']);
  assert.equal(ready.checks[0].detail, '已就绪');
  assert.equal(ready.checks[1].detail, '未启用');
  assert.equal(ready.checks[2].detail, '已连接');
  assert.equal(ready.checks[3].label, '本地知识库（PKM）');
  assert.equal(ready.checks[4].label, '日历写入（CalDAV）');
  assert.equal(ready.checks[5].label, '邮件审批发件');
  const serialized = JSON.stringify(ready);
  for (const secret of ['fixture-secret-token-123456', 'fixture-snowluma-token', '123456789', 'ownerQQ', 'accessToken', 'consoleToken']) {
    assert.equal(serialized.includes(secret), false, `摘要不得包含 ${secret}`);
  }
});

function request(port, pathname, { method = 'GET', token = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { host: `127.0.0.1:${port}` };
    if (token) headers['x-console-token'] = token;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers.origin = `http://127.0.0.1:${port}`;
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('bridge onboarding routes: status/probe/preset stay behind console auth, dry run never writes, explicit apply persists', async t => {
  const notesDir = tempDir(t);
  fs.writeFileSync(path.join(notesDir, 'welcome.md'), '# 欢迎\n');
  fs.writeFileSync(path.join(notesDir, 'secret.key'), 'KEY');
  const h = await bridgeHarness({
    // 让运行期 cfg 带齐向导预设会触碰的键（与 config.example.json 一致）。
    config: { simulation: { innerLife: { enabled: true } } },
    globals: { ...onboarding },
  });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await h.close();
  });
  server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const token = String(h.cfg.consoleToken);
  const call = (pathname, opts = {}) => request(port, pathname, { token, ...opts });

  // 未带控制台令牌一律 401。
  const anonymous = await request(port, '/api/onboarding/status');
  assert.equal(anonymous.status, 401);

  const status = await call('/api/onboarding/status');
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.presets.length, 3);
  assert.deepEqual(status.json.presets.map((item) => item.id), ['desktop-only', 'personal-plus-dm', 'full-companion']);
  assert.equal(status.json.presets[0].name, '仅桌面个人助理');
  assert.equal(status.json.presets[1].badge, '日常效率平衡');
  assert.equal(status.json.presets[2].name, '完整双端（桌面 + QQ 陪伴）');
  assert.ok(status.json.presets.every((item) => Array.isArray(item.cautions) && item.patch && typeof item.patch === 'object'));
  assert.equal(status.json.summary.dshReady, true);
  assert.equal(status.json.summary.snowlumaConnected, true);
  assert.equal(status.json.summary.storageEnabled, true);
  assert.equal(status.json.summary.mode, h.getMode());
  assert.equal(status.json.summary.activePreset, null);
  assert.deepEqual(status.json.summary.checks.map((item) => item.id), ['dsh', 'storage', 'qq', 'pkm', 'calendar', 'mail']);
  assert.equal(status.json.summary.checks[0].level, 'ok');
  assert.equal(status.json.summary.checks[2].level, 'ok');
  assert.equal(status.text.includes(token), false, '状态响应不得包含控制台令牌');

  const pkm = await call('/api/onboarding/probe', { method: 'POST', body: { kind: 'pkm', dirPath: notesDir } });
  assert.equal(pkm.status, 200, pkm.text);
  assert.equal(pkm.json.ok, true);
  assert.equal(pkm.json.stats.eligibleFiles, 1);
  assert.equal(pkm.json.stats.skippedSensitive, 1);
  assert.equal(pkm.text.includes(notesDir), false, '试检响应不得回显目录路径');
  const pkmBlocked = await call('/api/onboarding/probe', { method: 'POST', body: { kind: 'pkm', dirPath: 'relative/notes' } });
  assert.equal(pkmBlocked.status, 200);
  assert.equal(pkmBlocked.json.ok, false);
  assert.equal(pkmBlocked.json.code, 'pkm-path-not-absolute');

  const cal = await call('/api/onboarding/probe', {
    method: 'POST', body: { kind: 'calendar', calendarKind: 'caldav', url: 'https://cal.example.com/feed.ics?secret=abc' },
  });
  assert.equal(cal.status, 200, cal.text);
  assert.equal(cal.json.ok, true);
  assert.equal(cal.json.kind, 'caldav');
  assert.equal(cal.text.includes('secret=abc'), false, '不得回显 query secret');
  const calBlocked = await call('/api/onboarding/probe', { method: 'POST', body: { kind: 'calendar', calendarKind: 'ics', url: 'https://127.0.0.1/feed.ics' } });
  assert.equal(calBlocked.json.ok, false);
  assert.equal(calBlocked.json.code, 'calendar-url-private-host');

  const mail = await call('/api/onboarding/probe', {
    method: 'POST', body: { kind: 'mail', allowedRecipients: 'alice@example.com, @example.org', dailyLimit: 10 },
  });
  assert.equal(mail.status, 200, mail.text);
  assert.equal(mail.json.ok, true);
  assert.equal(mail.json.normalizedCount, 2);
  assert.equal(mail.json.exactCount, 1);
  assert.equal(mail.json.domainCount, 1);
  assert.equal(mail.json.dailyLimit, 10);
  assert.equal(mail.text.includes('alice@example.com'), false, '不得回显完整邮箱');
  const mailBlocked = await call('/api/onboarding/probe', { method: 'POST', body: { kind: 'mail', allowedRecipients: '', dailyLimit: 10 } });
  assert.equal(mailBlocked.json.ok, false);
  assert.equal(mailBlocked.json.code, 'mail-allowlist-empty');

  const badKind = await call('/api/onboarding/probe', { method: 'POST', body: { kind: 'shell' } });
  assert.equal(badKind.status, 400);
  assert.equal(badKind.json.ok, false);
  assert.equal(badKind.json.code, 'probe-kind-invalid');

  const configFile = path.join(h.temp, 'config.json');
  const beforeText = fs.readFileSync(configFile, 'utf8');
  const beforeCfg = JSON.parse(beforeText);

  const unknownPreset = await call('/api/onboarding/preset', { method: 'POST', body: { presetId: 'not-a-preset' } });
  assert.equal(unknownPreset.status, 400);
  assert.equal(unknownPreset.json.ok, false);

  // 默认（不传 dryRun）就是干跑预览，不写盘也不改内存配置。
  const previewDefault = await call('/api/onboarding/preset', { method: 'POST', body: { presetId: 'desktop-only' } });
  assert.equal(previewDefault.status, 200, previewDefault.text);
  assert.equal(previewDefault.json.ok, true);
  assert.equal(previewDefault.json.dryRun, true);
  assert.equal(previewDefault.json.presetId, 'desktop-only');
  assert.equal(previewDefault.json.name, '仅桌面个人助理');
  assert.equal(previewDefault.json.changes.length, 12);
  assert.deepEqual(previewDefault.json.changes.find((item) => item.key === 'features.voice'), { key: 'features.voice', value: false });
  assert.deepEqual(previewDefault.json.cautions, ['不会主动向群聊或空间发送内容', '外部日历写、邮件发与本地 PKM 索引仍保持默认关闭']);
  assert.equal(fs.readFileSync(configFile, 'utf8'), beforeText, '干跑预览不得改写 config.json');
  assert.equal(h.cfg.features.voice, beforeCfg.features.voice, '干跑预览不得改内存配置');

  const preview = await call('/api/onboarding/preset', { method: 'POST', body: { presetId: 'full-companion', dryRun: true } });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.dryRun, true);
  assert.equal(preview.json.changes.length, 11);
  assert.deepEqual(preview.json.changes.find((item) => item.key === 'features.share'), { key: 'features.share', value: true });
  assert.equal(fs.readFileSync(configFile, 'utf8'), beforeText, 'dryRun:true 不得改写 config.json');

  const applied = await call('/api/onboarding/preset', { method: 'POST', body: { presetId: 'desktop-only', dryRun: false } });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.json.ok, true);
  assert.equal(applied.json.dryRun, false);
  assert.equal(applied.json.presetId, 'desktop-only');
  assert.equal(applied.json.applied.length, 12);
  assert.ok(applied.json.applied.includes('simulation.reminders.enabled'));
  assert.ok(applied.json.applied.includes('simulation.innerLife.enabled'));
  assert.ok(applied.json.applied.includes('simulation.lifeButler.enabled'));

  const afterCfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(afterCfg.features.share, false);
  assert.equal(afterCfg.features.shareModule, false);
  assert.equal(afterCfg.features.qzone, false);
  assert.equal(afterCfg.features.qzoneCommentReply, false);
  assert.equal(afterCfg.features.signature, false);
  assert.equal(afterCfg.features.dailyReport, false);
  assert.equal(afterCfg.features.voice, false);
  assert.equal(afterCfg.simulation.innerLife.enabled, false);
  assert.equal(afterCfg.simulation.dailyReport.enabled, false);
  assert.equal(afterCfg.simulation.lifeButler.enabled, true);
  assert.equal(afterCfg.simulation.lifeButler.digest.enabled, false);
  assert.equal(afterCfg.simulation.reminders.enabled, true);
  assert.equal(afterCfg.configVersion, 2);
  // 其余配置（白名单/主人等）必须原样保留。
  assert.deepEqual(afterCfg.allow, beforeCfg.allow);
  assert.equal(afterCfg.ownerQQ, beforeCfg.ownerQQ);
  assert.equal(afterCfg.consoleToken, beforeCfg.consoleToken);
  // 内存热更新立即生效。
  assert.equal(h.cfg.features.voice, false);
  assert.equal(h.cfg.simulation.reminders.enabled, true);
  assert.equal(h.cfg.simulation.innerLife.enabled, false);
  assert.equal(h.cfg.simulation.lifeButler.enabled, true);

  const after = await call('/api/onboarding/status');
  assert.equal(after.status, 200);
  assert.equal(after.json.ok, true);
});

test('POST /api/onboarding/preset works on blank cfg = {} using config.example.json and still rejects unknown keys', async (t) => {
  const root = tempDir(t, 'onboarding-blank-');
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(path.join(root, 'config.example.json'), JSON.stringify(exampleCfg, null, 2));
  const cfg = {};
  const makeHandler = (extra = {}) => createPersonalRouteHandler({
    getCfg: () => cfg,
    getRoot: () => root,
    getStateDir: () => path.join(root, 'state'),
    readConfigObject: (file) => (fs.existsSync(file) ? readJsonSafe(file, {}, true) : {}),
    writeConfigFile: (next) => atomicWriteJson(configFile, next),
    resyncFeatureSchedules: () => {},
    log: () => {},
    ...extra,
  });
  const callPreset = async (handler, body) => {
    let status = 200;
    let json = null;
    const handled = await handler({
      req: { method: 'POST' },
      url: new URL('http://127.0.0.1/api/onboarding/preset'),
      readBody: async () => body,
      sendJson: (obj, code = 200) => { status = code; json = obj; },
    });
    assert.equal(handled, true);
    return { status, json };
  };

  const handler = makeHandler();
  const dry = await callPreset(handler, { presetId: 'desktop-only', dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.ok, true);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.presetId, 'desktop-only');
  assert.equal(fs.existsSync(configFile), false, 'dryRun:true must not create config.json');

  const typoHandler = makeHandler({
    getOnboardingPreset: () => ({
      id: 'typo-preset',
      name: 'Typo',
      cautions: [],
      patch: { 'features.typoUnknownKey': true },
    }),
  });
  const typo = await callPreset(typoHandler, { presetId: 'typo-preset', dryRun: false });
  assert.equal(typo.status, 400);
  assert.equal(typo.json.ok, false);
  assert.equal(typo.json.code, 'preset-invalid');
  assert.equal(fs.existsSync(configFile), false, 'invalid preset must not write config.json');

  const applied = await callPreset(handler, { presetId: 'desktop-only', dryRun: false });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.ok, true);
  assert.equal(applied.json.dryRun, false);
  assert.equal(applied.json.presetId, 'desktop-only');
  assert.ok(fs.existsSync(configFile));
  const disk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(disk.configVersion, 2);
  assert.equal(disk.features.voice, false);
  assert.equal(disk.simulation.lifeButler.enabled, true);
  assert.equal(cfg.features.voice, false);
  assert.equal(cfg.simulation.lifeButler.enabled, true);
});
