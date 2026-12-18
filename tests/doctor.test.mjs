// doctor 纯函数与探测 helper 的离线回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {
  parseNetstatListens, parseProcessList, isDshProcess, isSnowLumaProcess,
  listeningPortsOf, probeDshPorts, inspectDshEndpoint, checkTcp, classifyLogLines, deepMerge,
  freeDiskSpace, tailLines, pidAlive
} from '../runtime/kernel/health.js';

test('legacy.rollback checks all four record types independently without exposing owner data', async t => {
  // Run only the storage section. No process discovery, network probes or writes to the project.
  const source = fs.readFileSync(new URL('../tools/healthcheck.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('  const dbPath = ');
  const end = source.indexOf('  // ── DSH', start);
  assert.ok(start >= 0 && end > start);
  const section = source.slice(start, end).replace(/await import\('[^']+\/db\.js'\)/g, 'storage');
  assert.doesNotMatch(section, /import\(/);
  const storage = await import('../runtime/kernel/db.js');
  const { Inbox } = await import('../runtime/kernel/inbox.js');
  const { Outbox } = await import('../runtime/kernel/outbox.js');
  const { JobQueue } = await import('../runtime/kernel/jobs.js');
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-doctor-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const secret = 'private:174826391', body = 'fixture-private-content';
  const payload = JSON.stringify({ text: body, pairedInbox: 'fixture-opaque-id' });
  const fixtures = {
    commitments: db => db.run("INSERT INTO jobs(type,job_key,payload_json,state,run_after,created_at,updated_at) VALUES('commitment.check',?,?,'pending',1,1,1)", secret, payload),
    deliveries: db => db.run("INSERT INTO outbox(key,kind,payload_json,state,created_at,updated_at) VALUES(?,'commitment-reply',?,'pending',1,1)", secret, payload),
    protectedEvents: db => db.run("INSERT INTO events(direction,key,payload_json,created_at,processed_at) VALUES('in',?,?,1,1)", secret, payload),
    privateRecords: db => db.run("INSERT INTO meta(key,value) VALUES(?,?)", 'whale-preference:fixture-key', body)
  };
  for (const scenario of ['empty', ...Object.keys(fixtures), 'damaged', 'missing']) {
    const file = path.join(ROOT, scenario + '.db');
    if (scenario === 'damaged') fs.writeFileSync(file, body.repeat(50));
    else if (scenario !== 'missing') {
      const db = storage.openDatabase({ file });
      try { fixtures[scenario]?.(db); } finally { db.close(); }
    }
    const checks = [];
    const deps = { fs, path, ROOT, cfg: { storage: { dbPath: file } }, storage, Inbox, Outbox, JobQueue,
      SCHEMA_VERSION: storage.SCHEMA_VERSION, fmtBytes: n => String(n),
      add: (id, status, title, detail, data) => checks.push({ id, status, title, detail, data }) };
    await new Function(...Object.keys(deps), 'return (async () => {\n' + section + '\n})();')(...Object.values(deps));
    const rows = checks.filter(row => row.id === 'legacy.rollback');
    assert.equal(rows.length, 1, scenario);
    const [result] = rows;
    assert.doesNotMatch(JSON.stringify(result), /174826391|fixture-|private:/);
    if (scenario === 'damaged' || scenario === 'missing') {
      assert.ok(['warn', 'fail'].includes(result.status), scenario);
      assert.equal(fs.existsSync(file), scenario === 'damaged');
      continue;
    }
    assert.equal(result.status, scenario === 'empty' ? 'ok' : 'warn', scenario);
    assert.deepEqual(result.data, Object.fromEntries(Object.keys(fixtures).map(k => [k, Number(k === scenario)])));
    if (scenario === 'empty') assert.doesNotMatch(result.detail, /可直接启动|可安全回滚|允许启动旧版/);
  }
});

test('parseNetstatListens: 只取 LISTENING 且解析 pid', () => {
  const text = [
    '  TCP    127.0.0.1:3100         0.0.0.0:0              LISTENING       42448',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       976',
    '  TCP    127.0.0.1:5000         127.0.0.1:6000         ESTABLISHED     1234',
    '  UDP    0.0.0.0:500             *:*                                    999'
  ].join('\r\n');
  const rows = parseNetstatListens(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { addr: '127.0.0.1', port: 3100, pid: 42448 });
});

test('parseProcessList / 进程分类', () => {
  const json = JSON.stringify([
    { ProcessId: 1, Name: 'DeepSeek Harness.exe', Cmd: 'x --expose-internals' },
    { ProcessId: 2, Name: 'snowluma.exe', Cmd: 'snowluma' },
    { ProcessId: 3, Name: 'node.exe', Cmd: 'bridge.js' }
  ]);
  const procs = parseProcessList(json);
  assert.equal(procs.length, 3);
  assert.equal(procs.filter(isDshProcess).length, 1);
  assert.equal(procs.filter(isSnowLumaProcess).length, 1);
  const listens = parseNetstatListens([
    '  TCP    127.0.0.1:49983        0.0.0.0:0              LISTENING       1',
    '  TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       2'
  ].join('\n'));
  assert.deepEqual(listeningPortsOf(procs, listens), [3001, 49983]);
});

test('probeDshPorts: 401 + dsh 响应体才算 DSH；超时不误判', async () => {
  const fakeFetch = async (url) => {
    if (url.includes(':49983')) {
      return { status: 401, text: async () => 'dsh unauthorized', headers: new Map() };
    }
    if (url.includes(':5173')) {
      return { status: 200, text: async () => '<html>vite</html>', headers: new Map() };
    }
    throw new Error('ECONNREFUSED');
  };
  const results = await probeDshPorts([49983, 5173, 6000], { fetchImpl: fakeFetch });
  assert.equal(results.find((r) => r.port === 49983).looksDsh, true);
  assert.equal(results.find((r) => r.port === 5173).looksDsh, false);
  assert.equal(results.find((r) => r.port === 6000).looksDsh, false);
});

const host = { pid: 102, name: 'DeepSeek Harness.exe' };
const listener = port => ({ pid: host.pid, addr: '127.0.0.1', port });
const currentUrl = 'http://127.0.0.1:18080';
const pairingPage = '<title>Connect to this Host</title>' + ' '.repeat(4900) + '<div id="dsh-device-pairing">PRIVATE</div>';
const legacyPage = '<title>DeepSeek Harness</title>';
function endpoint(replies, ports, url = currentUrl, extra = []) {
  return inspectDshEndpoint(url, [host], [...ports.map(listener), ...extra], {
    fetchImpl: async (href, init) => {
      const reply = replies[new URL(href).port];
      if (!reply) throw Object.assign(new Error(), { cause: { code: 'ECONNREFUSED' } });
      if (reply === 'timeout') throw new Error('timeout');
      if (init.credentials !== 'omit' || init.redirect !== 'manual') return new Response('unsafe probe');
      return new Response(reply[1], { status: reply[0], headers: { 'X-DSH': 'DeepSeek', location: 'https://invalid.test/' } });
    },
  });
}

test('Desktop 0.3 pairing is detected beyond 2 KB without exposing data or claiming auth', async () => {
  for (const port of [18080, 18081]) {
    const result = await endpoint({ [port]: [401, pairingPage] }, [port]);
    assert.deepEqual(result.pairingPorts, [port]);
    assert.equal(result.state, 'pairing-page');
    assert.equal(result.auth, 'unverified');
    assert.equal(result.target, 0);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test('DSH port repair requires one identified owner and a definite refusal', async () => {
  const valid = [200, legacyPage], other = { 18081: valid };
  assert.equal((await endpoint(other, [18081])).target, 18081);
  assert.equal((await endpoint({ ...other, 18080: valid }, [18080, 18081])).state, 'matched');
  assert.equal((await endpoint({ ...other, 18082: valid }, [18081, 18082])).state, 'ambiguous');
  assert.equal(isDshProcess({ name: 'helper.exe', cmd: 'DeepSeek Harness dsh' }), false);
  for (const entry of [
    endpoint(other, []), endpoint(other, [18081, 18080]),
    endpoint(other, [18081], currentUrl, [{ ...listener(18081), pid: 42 }]),
    endpoint({ ...other, 18080: 'timeout' }, [18081]),
    endpoint({ ...other, 18080: valid }, [18081, 18080]),
    endpoint({ ...other, 18080: [200, 'unrelated'] }, [18081]),
    endpoint({ ...other, 18082: [401, pairingPage] }, [18081, 18082]),
    ...['https://127.0.0.1:18080', 'http://example.test', currentUrl + '/custom', currentUrl + '?PRIVATE'].map(url =>
      endpoint(other, [18081], url)),
  ]) {
    const result = await entry;
    assert.equal(result.target, 0);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test('DSH probe rejects arbitrary headers, redirects, oversized prefixes and unowned ports', async () => {
  for (const reply of [[200, 'DeepSeek dsh'], [302, legacyPage], [401, 'a'.repeat(32768) + pairingPage]]) {
    const result = await endpoint({ 18080: reply }, [18080]);
    assert.equal(result.state, 'unverified-listener');
    assert.deepEqual(result.candidates, []);
  }
  assert.equal((await endpoint({ 18080: [200, legacyPage] }, [])).state, 'unverified-listener');
});

test('checkTcp: 本机监听可连、未监听报错', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const ok = await checkTcp('127.0.0.1', port, 1000);
  assert.equal(ok.ok, true);
  await new Promise((resolve) => server.close(resolve));
  const bad = await checkTcp('127.0.0.1', port, 500);
  assert.equal(bad.ok, false);
});

test('classifyLogLines: 只留可疑行且脱敏', () => {
  const lines = [
    '正常一行',
    'QQ 发送失败 (group:1): timeout',
    'token=abcdef123456 错误',
    '⚠️ DSH 端口不可达',
    'error: Bearer abcdefghijklmnop failed',
    '自愈完成：账号 123456789（error {}）'
  ];
  const out = classifyLogLines(lines);
  assert.ok(out.some((l) => l.includes('QQ 发送失败')));
  assert.ok(out.every((l) => !l.includes('abcdef123456')));
  assert.ok(out.every((l) => !l.includes('abcdefghijklmnop')));
  assert.ok(out.every((l) => !l.includes('123456789')), 'QQ 号必须脱敏');
  assert.ok(!out.some((l) => l.includes('自愈完成')), '成功完成的自愈不应算作错误');
});

test('deepMerge: 对象深合并、数组/标量覆盖', () => {
  const base = { a: { b: 1, c: 2 }, list: [1, 2], flag: true };
  const out = deepMerge(base, { a: { c: 3 }, list: [9], flag: false });
  assert.deepEqual(out, { a: { b: 1, c: 3 }, list: [9], flag: false });
});

test('tailLines / freeDiskSpace / pidAlive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-doctor-'));
  const file = path.join(dir, 'log.txt');
  fs.writeFileSync(file, Array.from({ length: 10 }, (_, i) => `line-${i}`).join('\n'));
  const lines = tailLines(file, 3);
  assert.deepEqual(lines.slice(-2), ['line-8', 'line-9']);
  assert.equal(tailLines(path.join(dir, 'nope.txt'), 3).length, 0);

  const disk = freeDiskSpace(dir);
  assert.ok(disk === null || (disk.total > 0 && disk.free >= 0));
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
