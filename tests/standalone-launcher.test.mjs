// PKG-SA-4：独立工作台启动监督器（tools/standalone-launcher.mjs）离线验收。
// 100% 离线：每个用例使用 fs.mkdtempSync 临时 state 目录 + 随机空闲端口，不触碰真实桥接或持久化 state。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validConsoleTokenShape } from '../console/policy.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LAUNCHER = path.join(REPO_ROOT, 'tools', 'standalone-launcher.mjs');
const CLIENT_PATH = path.join(REPO_ROOT, 'integrations', 'dsh', 'whale-workspace', 'lib', 'client.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function request(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const requestHeaders = { ...headers };
    if (payload !== undefined && requestHeaders['content-length'] === undefined) {
      requestHeaders['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: requestHeaders, timeout: 10000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buffer, body: buffer.toString('utf8') });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function createClient(child) {
  const rawLines = [];
  const events = [];
  const pending = new Set();
  let buffer = '';
  let cursor = 0;
  let stderrText = '';
  let exitInfo = null;

  function pump() {
    for (const waiter of [...pending]) {
      if (waiter.kind !== 'event') continue;
      for (let i = cursor; i < events.length; i += 1) {
        if (waiter.predicate(events[i].parsed)) {
          pending.delete(waiter);
          clearTimeout(waiter.timer);
          cursor = i + 1;
          waiter.resolve(events[i]);
          break;
        }
      }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrText += chunk; });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      rawLines.push(line);
      let parsed;
      try { parsed = JSON.parse(line); } catch { parsed = { __unparsed: line }; }
      events.push({ line, parsed });
    }
    pump();
  });
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
    for (const waiter of [...pending]) {
      if (waiter.kind === 'exit') {
        pending.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(exitInfo);
      }
    }
  });

  function waitForEvent(predicate, { timeoutMs = 25000, label = 'event' } = {}) {
    return new Promise((resolve, reject) => {
      const waiter = { kind: 'event', predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        pending.delete(waiter);
        reject(new Error(`等待 ${label} 超时（exit=${JSON.stringify(exitInfo)}）；stdout=${rawLines.join(' | ')}；stderr=${stderrText.trim()}`));
      }, timeoutMs);
      pending.add(waiter);
      pump();
    });
  }

  function waitForExit(timeoutMs = 15000) {
    if (exitInfo) return Promise.resolve(exitInfo);
    return new Promise((resolve, reject) => {
      const waiter = { kind: 'exit', resolve, timer: null };
      waiter.timer = setTimeout(() => {
        pending.delete(waiter);
        reject(new Error(`等待进程退出超时；stdout=${rawLines.join(' | ')}；stderr=${stderrText.trim()}`));
      }, timeoutMs);
      pending.add(waiter);
    });
  }

  return {
    child,
    rawLines,
    events,
    waitForEvent,
    waitForExit,
    send(payload) {
      child.stdin.write((typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n');
    },
    get stderr() { return stderrText; },
    get exitInfo() { return exitInfo; },
  };
}

function createSandbox(t, prefix = 'whale-standalone-launcher-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(base, 'state');
  const children = [];
  t.after(async () => {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    await sleep(50);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    base,
    stateDir,
    spawn(args, opts = {}) {
      const child = spawn(process.execPath, [LAUNCHER, ...args], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...(opts.env ? { env: opts.env } : {}),
      });
      children.push(child);
      return createClient(child);
    },
  };
}

function readHealth(stateDir) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'runtime-health.json'), 'utf8'));
}

function makeManifestServer(t) {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/app/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8' });
      res.end(JSON.stringify({ name: '小鲸鱼', short_name: '小鲸鱼', start_url: '/app', display: 'standalone' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => {
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        server.close(() => done());
      }));
      resolve({ server, port: server.address().port });
    });
  });
}

test('冷启动 --port 0 --json-handshake：ready 握手、/app 200、状态/心跳/台账全部落在 --state-dir', async (t) => {
  const box = createSandbox(t);
  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'ready' });
  assert.equal(ready.parsed.reused, false);
  assert.equal(ready.parsed.authRequired, true);
  assert.equal(Number.isInteger(ready.parsed.port) && ready.parsed.port > 0, true);
  assert.equal(ready.parsed.url, `http://127.0.0.1:${ready.parsed.port}/app`);
  const port = ready.parsed.port;

  // 未带令牌即可加载 /app 静态外壳；--root 默认仓库根，/app/client.js 必须是仓库真实文件。
  const appRes = await request(port, '/app');
  assert.equal(appRes.status, 200);
  assert.match(String(appRes.headers['content-type']), /text\/html/);
  assert.match(appRes.body, /\/app\/client\.js/);
  const manifest = await request(port, '/app/manifest.json');
  assert.equal(manifest.status, 200);
  assert.equal(JSON.parse(manifest.body).start_url, '/app');
  const clientRes = await request(port, '/app/client.js');
  assert.equal(clientRes.status, 200);
  assert.equal(clientRes.buffer.equals(fs.readFileSync(CLIENT_PATH)), true, '/app/client.js 与仓库真实 client.js 字节一致');

  // 数据接口未带令牌一律 401。
  const unauthStatus = await request(port, '/api/status');
  assert.equal(unauthStatus.status, 401);
  const unauthInfo = await request(port, '/api/standalone/info');
  assert.equal(unauthInfo.status, 401);

  // 状态/令牌/锁/心跳/台账全部写在 --state-dir，不触碰默认 state。
  const tokenFile = path.join(box.stateDir, 'console-token');
  assert.equal(fs.existsSync(tokenFile), true);
  const diskToken = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.equal(validConsoleTokenShape(diskToken), true);
  const lock = JSON.parse(fs.readFileSync(path.join(box.stateDir, 'standalone.lock'), 'utf8'));
  assert.equal(lock.pid, client.child.pid);
  assert.equal(lock.ownerTag, 'whale-standalone');
  assert.equal(fs.existsSync(path.join(box.stateDir, 'bridge.lock')), false, '独立模式不写 bridge.lock，避免与纯数字 PID 锁格式冲突');
  const health = readHealth(box.stateDir);
  assert.equal(health.protocol, 2);
  assert.equal(health.pid, client.child.pid);
  assert.equal(health.console, true);
  assert.equal(health.consolePort, port);
  assert.equal(health.receive, 'ok');
  assert.equal(health.qq, false);
  assert.equal(health.dsh, false);
  assert.equal(health.storage, true);
  assert.equal(health.stateWritable, true);
  assert.equal(Number.isInteger(health.startedAt), true);
  assert.equal(health.at >= health.startedAt, true);
  assert.match(String(health.instance), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'action-ledger.db')), true);

  // 带令牌：/api/status、/api/reliability 返回规范约定的最小摘要。
  const auth = { 'x-console-token': diskToken };
  const status = await request(port, '/api/status', { headers: auth });
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.body), { ok: true, mode: 'standalone', dshReady: false, qq: false, console: true });
  const reliability = await request(port, '/api/reliability', { headers: auth });
  assert.equal(reliability.status, 200);
  assert.deepEqual(JSON.parse(reliability.body), {
    ok: true,
    queues: { outboxPending: 0, outboxDead: 0, inboxUnprocessed: 0 },
  });

  // 只监听 127.0.0.1：坏 Host 被闸门拒绝。
  const badHost = await request(port, '/api/status', { headers: { ...auth, host: `evil.example:${port}` } });
  assert.equal(badHost.status, 403);

  // 无 bridge.lock + 自定义 --state-dir 下，standalone.lock 心跳应让 snapshot 与 console RPC 正常就绪。
  const snapRes = await request(port, '/api/standalone/rpc', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: { endpoint: 'snapshot', payload: {} },
  });
  assert.equal(snapRes.status, 200);
  const snapBody = JSON.parse(snapRes.body);
  assert.equal(snapBody.ok, true);
  assert.equal(snapBody.value?.state, 'snapshot');
  assert.equal(snapBody.value?.consolePort, port);

  const govRes = await request(port, '/api/standalone/rpc', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: { endpoint: 'console', payload: { method: 'GET', path: '/api/governance/status' } },
  });
  assert.equal(govRes.status, 200);
  const govBody = JSON.parse(govRes.body);
  assert.equal(govBody.ok, true);
  assert.equal(govBody.value?.status, 200);
  assert.equal(govBody.value?.json?.ok, true);

  client.send({ cmd: 'shutdown' });
  const stopped = await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  assert.deepEqual(stopped.parsed, { event: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
});

test('get-token 严格一次性：首次令牌可访问 /api/standalone/info，第二次返回 already-consumed，ready 绝不含令牌', async (t) => {
  const box = createSandbox(t);
  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'ready' });
  const port = ready.parsed.port;

  client.send({ cmd: 'get-token' });
  const tokenEvent = await client.waitForEvent((e) => e.event === 'token' || e.event === 'token-denied', { label: 'token' });
  assert.equal(tokenEvent.parsed.event, 'token');
  const token = tokenEvent.parsed.token;
  assert.equal(typeof token, 'string');
  assert.equal(validConsoleTokenShape(token), true);
  assert.equal(fs.readFileSync(path.join(box.stateDir, 'console-token'), 'utf8').trim(), token);
  assert.equal(ready.line.includes(token), false, 'ready 事件不得包含令牌明文');
  assert.equal(JSON.stringify(ready.parsed).includes(token), false);
  assert.equal(client.child.spawnargs.join(' ').includes(token), false, '令牌不得进入命令行参数');

  const info = await request(port, '/api/standalone/info', { headers: { 'x-console-token': token } });
  assert.equal(info.status, 200);
  const infoJson = JSON.parse(info.body);
  assert.equal(infoJson.ok, true);
  assert.equal(infoJson.mode, 'standalone');
  assert.equal(infoJson.authRequired, true);
  const wrongToken = await request(port, '/api/standalone/info', {
    headers: { 'x-console-token': token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A') },
  });
  assert.equal(wrongToken.status, 401);

  client.send({ cmd: 'get-token' });
  const denied = await client.waitForEvent((e) => e.event === 'token-denied' || e.event === 'token', { label: 'token-denied' });
  assert.deepEqual(denied.parsed, { event: 'token-denied', code: 'already-consumed' });

  client.send({ cmd: 'status' });
  const status = await client.waitForEvent((e) => e.event === 'status', { label: 'status' });
  assert.deepEqual(status.parsed, { event: 'status', port, reused: false, pid: client.child.pid });

  // 令牌明文只在唯一一次 token 事件中出现。
  assert.equal(client.rawLines.filter((line) => line.includes(token)).length, 1);

  client.send({ cmd: 'shutdown' });
  await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
});

test('复用检测：首实例存活时第二 launcher 返回 reused:true 且端口一致，不抢占锁/心跳，关闭第二实例不影响首实例', async (t) => {
  const box = createSandbox(t);
  const first = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready1 = await first.waitForEvent((e) => e.event === 'ready', { label: 'ready#1' });
  assert.equal(ready1.parsed.reused, false);
  const port = ready1.parsed.port;
  const healthBefore = readHealth(box.stateDir);
  const lockRaw = fs.readFileSync(path.join(box.stateDir, 'standalone.lock'), 'utf8');

  const second = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready2 = await second.waitForEvent((e) => e.event === 'ready', { label: 'ready#2' });
  assert.equal(ready2.parsed.reused, true);
  assert.equal(ready2.parsed.authRequired, true);
  assert.equal(ready2.parsed.port, port);
  assert.equal(ready2.parsed.url, `http://127.0.0.1:${port}/app`);
  assert.notEqual(second.child.pid, first.child.pid);

  // 复用实例不得改写首实例的锁/心跳，也不得新建台账。
  assert.equal(fs.readFileSync(path.join(box.stateDir, 'standalone.lock'), 'utf8'), lockRaw);
  const healthAfter = readHealth(box.stateDir);
  assert.equal(healthAfter.pid, first.child.pid);
  assert.equal(healthAfter.instance, healthBefore.instance);
  assert.equal(healthAfter.at >= healthBefore.at, true);
  assert.equal(healthAfter.consolePort, port);

  // 复用实例的 get-token：读取 <stateDir>/console-token 校验通过，同样严格一次性。
  second.send({ cmd: 'get-token' });
  const tokenEvent = await second.waitForEvent((e) => e.event === 'token' || e.event === 'token-denied', { label: 'reused token' });
  assert.equal(tokenEvent.parsed.event, 'token');
  const token = tokenEvent.parsed.token;
  assert.equal(token, fs.readFileSync(path.join(box.stateDir, 'console-token'), 'utf8').trim());
  assert.equal(ready2.line.includes(token), false);
  const info = await request(port, '/api/standalone/info', { headers: { 'x-console-token': token } });
  assert.equal(info.status, 200);
  second.send({ cmd: 'get-token' });
  const denied = await second.waitForEvent((e) => e.event === 'token-denied' || e.event === 'token', { label: 'reused token denied' });
  assert.deepEqual(denied.parsed, { event: 'token-denied', code: 'already-consumed' });

  second.send({ cmd: 'status' });
  const status2 = await second.waitForEvent((e) => e.event === 'status', { label: 'status#2' });
  assert.deepEqual(status2.parsed, { event: 'status', port, reused: true, pid: second.child.pid });

  // 关闭复用实例：退出码 0，首实例的锁/心跳/服务完好。
  second.send({ cmd: 'shutdown' });
  const stopped2 = await second.waitForEvent((e) => e.event === 'stopped', { label: 'stopped#2' });
  assert.deepEqual(stopped2.parsed, { event: 'stopped' });
  const exit2 = await second.waitForExit();
  assert.equal(exit2.code, 0);
  assert.equal(fs.readFileSync(path.join(box.stateDir, 'standalone.lock'), 'utf8'), lockRaw);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'runtime-health.json')), true);
  const stillAlive = await request(port, '/app/manifest.json');
  assert.equal(stillAlive.status, 200);

  first.send({ cmd: 'status' });
  const status1 = await first.waitForEvent((e) => e.event === 'status', { label: 'status#1' });
  assert.deepEqual(status1.parsed, { event: 'status', port, reused: false, pid: first.child.pid });
  first.send({ cmd: 'shutdown' });
  await first.waitForEvent((e) => e.event === 'stopped', { label: 'stopped#1' });
  const exit1 = await first.waitForExit();
  assert.equal(exit1.code, 0);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'standalone.lock')), false);
});

test('shutdown 干净退出：周期心跳 5 秒续写一次，退出码 0 释放锁并停止心跳，输出绝不含令牌明文', async (t) => {
  const box = createSandbox(t);
  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'ready' });
  client.send({ cmd: 'get-token' });
  const tokenEvent = await client.waitForEvent((e) => e.event === 'token', { label: 'token' });
  const token = tokenEvent.parsed.token;
  assert.equal(ready.line.includes(token), false, 'ready 事件输出字符串绝不含令牌明文');

  // 5 秒周期心跳：等待至少一次续写，确认 at 前进且身份不变。
  const healthAtStart = readHealth(box.stateDir);
  let ticked = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(250);
    const current = readHealth(box.stateDir);
    if (current.at > healthAtStart.at) { ticked = current; break; }
  }
  assert.ok(ticked, '心跳应在 5 秒周期内续写 runtime-health.json');
  assert.equal(ticked.pid, client.child.pid);
  assert.equal(ticked.instance, healthAtStart.instance);
  assert.equal(ticked.consolePort, ready.parsed.port);

  const healthBeforeStop = ticked;
  client.send({ cmd: 'shutdown' });
  const stopped = await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  assert.deepEqual(stopped.parsed, { event: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'standalone.lock')), false, 'shutdown 必须释放 standalone.lock');
  // 退出后心跳文件不再变化（心跳定时器已清理且进程已正常退出）。
  await sleep(1200);
  assert.equal(readHealth(box.stateDir).at, healthBeforeStop.at);
  // 服务端口已关闭。
  await assert.rejects(() => request(ready.parsed.port, '/app/manifest.json'));
  // 除 token 事件外 stdout 任何一行都不含令牌明文。
  assert.equal(client.rawLines.filter((line) => line.includes(token)).length, 1);
});

test('stdin end 触发优雅退出：释放锁并输出 stopped 后以退出码 0 结束', async (t) => {
  const box = createSandbox(t);
  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  await client.waitForEvent((e) => e.event === 'ready', { label: 'ready' });
  assert.equal(fs.existsSync(path.join(box.stateDir, 'standalone.lock')), true);
  client.child.stdin.end();
  const stopped = await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  assert.deepEqual(stopped.parsed, { event: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'standalone.lock')), false);
});

test('存活 standalone.lock 且心跳/探测不成立：输出 instance-lock-held 并以非 0 退出', async (t) => {
  const box = createSandbox(t);
  fs.mkdirSync(box.stateDir, { recursive: true });
  const heldLock = JSON.stringify({ pid: process.pid, ownerTag: 'other-instance', acquiredAt: Date.now() });
  fs.writeFileSync(path.join(box.stateDir, 'standalone.lock'), heldLock);

  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const errorEvent = await client.waitForEvent((e) => e.event === 'error' || e.event === 'ready', { label: 'error' });
  assert.equal(errorEvent.parsed.event, 'error');
  assert.equal(errorEvent.parsed.code, 'instance-lock-held');
  assert.deepEqual(Object.keys(errorEvent.parsed).sort(), ['code', 'event', 'message']);
  assert.equal(typeof errorEvent.parsed.message, 'string');
  assert.ok(errorEvent.parsed.message.length > 0 && errorEvent.parsed.message.length <= 300);
  assert.doesNotMatch(errorEvent.parsed.message, /[\r\n]/);
  const exit = await client.waitForExit();
  assert.notEqual(exit.code, 0, '锁被占用时必须非 0 退出');
  // 不误删原持有者的锁、不写心跳/台账。
  assert.equal(fs.readFileSync(path.join(box.stateDir, 'standalone.lock'), 'utf8'), heldLock);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'runtime-health.json')), false);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'action-ledger.db')), false);
});

test('复用真实桥接：bridge.lock 纯数字 PID + 心跳未过期 + /app/manifest.json 200 -> reused:true，且不创建 standalone.lock / 台账', async (t) => {
  const box = createSandbox(t);
  fs.mkdirSync(box.stateDir, { recursive: true });
  const bridgeToken = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(path.join(box.stateDir, 'console-token'), bridgeToken);
  const manifest = await makeManifestServer(t);
  const bridgePid = process.pid;
  fs.writeFileSync(path.join(box.stateDir, 'bridge.lock'), String(bridgePid));
  const startedAt = Date.now() - 60_000;
  fs.writeFileSync(path.join(box.stateDir, 'runtime-health.json'), JSON.stringify({
    protocol: 2,
    pid: bridgePid,
    instance: crypto.randomUUID(),
    startedAt,
    at: Date.now(),
    receive: 'ok',
    qq: true,
    dsh: false,
    storage: true,
    stateWritable: true,
    console: true,
    consolePort: manifest.port,
  }));

  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'ready (reuse bridge)' });
  assert.equal(ready.parsed.reused, true);
  assert.equal(ready.parsed.authRequired, true);
  assert.equal(ready.parsed.port, manifest.port);
  assert.equal(ready.parsed.url, `http://127.0.0.1:${manifest.port}/app`);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'standalone.lock')), false, '复用模式不得创建/抢占 standalone.lock');
  assert.equal(fs.existsSync(path.join(box.stateDir, 'action-ledger.db')), false, '复用模式不得新建台账数据库');

  // reused 时 get-token 从 <stateDir>/console-token 读取并校验；严格一次性。
  client.send({ cmd: 'get-token' });
  const tokenEvent = await client.waitForEvent((e) => e.event === 'token' || e.event === 'token-denied', { label: 'reused bridge token' });
  assert.deepEqual(tokenEvent.parsed, { event: 'token', token: bridgeToken });
  assert.equal(ready.line.includes(bridgeToken), false);
  client.send({ cmd: 'get-token' });
  const denied = await client.waitForEvent((e) => e.event === 'token-denied' || e.event === 'token', { label: 'reused bridge token denied' });
  assert.deepEqual(denied.parsed, { event: 'token-denied', code: 'already-consumed' });

  client.send({ cmd: 'shutdown' });
  const stopped = await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  assert.deepEqual(stopped.parsed, { event: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
  // 复用实例退出不影响真实桥接的锁与心跳。
  assert.equal(fs.readFileSync(path.join(box.stateDir, 'bridge.lock'), 'utf8'), String(bridgePid));
  assert.equal(readHealth(box.stateDir).pid, bridgePid);
});

test('心跳过期（>=30s）或探测失败不触发复用：回退冷启动 reused:false 并取得 standalone.lock', async (t) => {
  const box = createSandbox(t);
  fs.mkdirSync(box.stateDir, { recursive: true });
  const manifest = await makeManifestServer(t);
  const bridgePid = process.pid;
  fs.writeFileSync(path.join(box.stateDir, 'bridge.lock'), String(bridgePid));
  fs.writeFileSync(path.join(box.stateDir, 'runtime-health.json'), JSON.stringify({
    protocol: 2,
    pid: bridgePid,
    instance: crypto.randomUUID(),
    startedAt: Date.now() - 90_000,
    at: Date.now() - 31_000,
    receive: 'ok',
    qq: true,
    dsh: false,
    storage: true,
    stateWritable: true,
    console: true,
    consolePort: manifest.port,
  }));

  const client = box.spawn(['--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'ready (fresh fallback)' });
  assert.equal(ready.parsed.reused, false, '心跳过期不得复用');
  assert.notEqual(ready.parsed.port, manifest.port);
  const lock = JSON.parse(fs.readFileSync(path.join(box.stateDir, 'standalone.lock'), 'utf8'));
  assert.equal(lock.pid, client.child.pid);
  const health = readHealth(box.stateDir);
  assert.equal(health.pid, client.child.pid);
  assert.equal(health.consolePort, ready.parsed.port);
  assert.equal(health.qq, false);
  assert.equal(health.dsh, false);

  // 残留过期 bridge.lock 不得遮蔽存活 standalone.lock 的心跳。
  const diskToken = fs.readFileSync(path.join(box.stateDir, 'console-token'), 'utf8').trim();
  const auth = { 'x-console-token': diskToken, 'content-type': 'application/json' };
  const snapRes = await request(ready.parsed.port, '/api/standalone/rpc', {
    method: 'POST', headers: auth, body: { endpoint: 'snapshot', payload: {} },
  });
  assert.equal(snapRes.status, 200);
  const snapBody = JSON.parse(snapRes.body);
  assert.equal(snapBody.ok, true);
  assert.equal(snapBody.value?.state, 'snapshot');
  assert.equal(snapBody.value?.consolePort, ready.parsed.port);
  const govRes = await request(ready.parsed.port, '/api/standalone/rpc', {
    method: 'POST', headers: auth, body: { endpoint: 'console', payload: { method: 'GET', path: '/api/governance/status' } },
  });
  assert.equal(govRes.status, 200);
  const govBody = JSON.parse(govRes.body);
  assert.equal(govBody.ok, true);
  assert.equal(govBody.value?.status, 200);
  assert.equal(govBody.value?.json?.ok, true);

  client.send({ cmd: 'shutdown' });
  await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'standalone.lock')), false);
});

test('--engine full 监督托管桥接：ready 返回 engine:full、一次领取令牌、shutdown 优雅退出', async (t) => {
  const box = createSandbox(t);
  fs.mkdirSync(box.stateDir, { recursive: true });
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(path.join(box.stateDir, 'console-token'), token);
  fs.writeFileSync(path.join(box.base, 'config.json'), JSON.stringify({ consolePort: 0 }));

  const mockBridge = path.join(box.base, 'mock-bridge.mjs');
  fs.writeFileSync(mockBridge, `
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import crypto from 'node:crypto';
    const stateDir = path.join(process.cwd(), 'state');
    const server = http.createServer((req, res) => {
      if (req.url === '/app/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'mock' }));
        return;
      }
      res.writeHead(404); res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      fs.writeFileSync(path.join(stateDir, 'bridge.lock'), String(process.pid));
      fs.writeFileSync(path.join(stateDir, 'runtime-health.json'), JSON.stringify({
        protocol: 2, pid: process.pid, instance: crypto.randomUUID(), startedAt: Date.now(), at: Date.now(),
        receive: 'ok', qq: false, dsh: false, storage: true, stateWritable: true, console: true, consolePort: port,
      }));
    });
    setInterval(() => {
      if (fs.existsSync(path.join(stateDir, 'restart-request.json'))) {
        try { server.close(); } catch {}
        process.exit(0);
      }
    }, 100);
  `);

  const client = box.spawn(['--engine', 'full', '--root', box.base, '--state-dir', box.stateDir, '--json-handshake'], {
    env: { ...process.env, WHALE_FULL_BRIDGE_ENTRY: mockBridge },
  });
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'full ready' });
  assert.equal(ready.parsed.engine, 'full');
  assert.equal(ready.parsed.reused, false);
  assert.equal(ready.line.includes(token), false);

  client.send({ cmd: 'get-token' });
  const tok = await client.waitForEvent((e) => e.event === 'token' || e.event === 'token-denied', { label: 'full token' });
  assert.deepEqual(tok.parsed, { event: 'token', token });

  client.send({ cmd: 'shutdown' });
  const stopped = await client.waitForEvent((e) => e.event === 'stopped', { label: 'full stopped' });
  assert.deepEqual(stopped.parsed, { event: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
});

test('bridge-exited 输出脱敏去换行的 message，透传子进程 [bridge] 原因且不含令牌片段', async (t) => {
  const box = createSandbox(t);
  const badBridge = path.join(box.base, 'bad-bridge.mjs');
  fs.writeFileSync(badBridge, [
    String.raw`process.stderr.write('ExperimentalWarning: fixture warning\n');`,
    String.raw`process.stderr.write('[bridge] 已有实例锁冲突 token=supersecretvalue123456，无法启动\n');`,
    'process.exit(2);',
    '',
  ].join('\n'));
  const client = box.spawn(['--engine', 'full', '--root', box.base, '--state-dir', box.stateDir, '--json-handshake'], {
    env: { ...process.env, WHALE_FULL_BRIDGE_ENTRY: badBridge },
  });
  const errorEvent = await client.waitForEvent((e) => e.event === 'error' || e.event === 'ready', { label: 'bridge-exited error' });
  assert.equal(errorEvent.parsed.event, 'error');
  assert.equal(errorEvent.parsed.code, 'bridge-exited');
  assert.deepEqual(Object.keys(errorEvent.parsed).sort(), ['code', 'event', 'message']);
  assert.match(errorEvent.parsed.message, /已有实例锁冲突/);
  assert.equal(errorEvent.parsed.message.includes('supersecretvalue123456'), false, 'message 必须脱敏令牌片段');
  assert.doesNotMatch(errorEvent.parsed.message, /[\r\n]/);
  assert.ok(errorEvent.parsed.message.length <= 300);
  const exit = await client.waitForExit();
  assert.notEqual(exit.code, 0);
});

test('跨重启遗留的 bridge.lock 不被误判为可复用实例（mtime 早于本次开机时间）', async (t) => {
  const { systemBootAt } = await import('../runtime/kernel/instance-lock.js');
  const bootAt = systemBootAt();
  if (!(bootAt > 0 && Date.now() - bootAt > 120_000)) t.skip('本次开机不足 2 分钟，跳过跨重启 mtime 夹具');
  const box = createSandbox(t);
  fs.mkdirSync(box.stateDir, { recursive: true });
  fs.writeFileSync(path.join(box.stateDir, 'console-token'), crypto.randomBytes(24).toString('base64url'));
  const manifest = await makeManifestServer(t);
  fs.writeFileSync(path.join(box.stateDir, 'bridge.lock'), String(process.pid));
  const oldTime = new Date(bootAt - 60_000);
  fs.utimesSync(path.join(box.stateDir, 'bridge.lock'), oldTime, oldTime);
  fs.writeFileSync(path.join(box.stateDir, 'runtime-health.json'), JSON.stringify({
    protocol: 2, pid: process.pid, instance: crypto.randomUUID(), startedAt: Date.now() - 1000, at: Date.now(),
    receive: 'ok', qq: true, dsh: false, storage: true, stateWritable: true, console: true, consolePort: manifest.port,
  }));

  const client = box.spawn(['--engine', 'lite', '--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'fresh ready not reused' });
  assert.equal(ready.parsed.reused, false);
  client.send({ cmd: 'shutdown' });
  await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
});

test('GET /api/config/schema 在 lite 模式下要求令牌（401），鉴权后返回 200 与 fields 数组', async (t) => {
  const box = createSandbox(t);
  const client = box.spawn(['--engine', 'lite', '--port', '0', '--state-dir', box.stateDir, '--json-handshake']);
  const ready = await client.waitForEvent((e) => e.event === 'ready', { label: 'ready' });
  const port = ready.parsed.port;

  const unauth = await request(port, '/api/config/schema');
  assert.equal(unauth.status, 401);

  client.send({ cmd: 'get-token' });
  const tok = await client.waitForEvent((e) => e.event === 'token' || e.event === 'token-denied', { label: 'token' });
  assert.equal(tok.parsed.event, 'token');

  const authed = await request(port, '/api/config/schema', {
    headers: { 'x-console-token': tok.parsed.token },
  });
  assert.equal(authed.status, 200);
  const json = JSON.parse(authed.body);
  assert.equal(json.ok, true);
  assert.ok(Array.isArray(json.fields) && json.fields.length > 0);
  assert.ok(json.fields.some((f) => f && f.key === 'features.voice'));

  client.send({ cmd: 'shutdown' });
  await client.waitForEvent((e) => e.event === 'stopped', { label: 'stopped' });
  const exit = await client.waitForExit();
  assert.equal(exit.code, 0);
});
