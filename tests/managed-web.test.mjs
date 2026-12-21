import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import childProcess, { spawn } from 'node:child_process';
import net, { createServer } from 'node:net';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { NodeApiClient } from '../channels/dsh/client.js';
import { managedOrigin } from '../channels/dsh/managed-web.js';

test('Managed Web rejects missing runtime, remote transport and legacy fallback', async () => {
  const api = new NodeApiClient('https://invalid.example', 1000, {
    token: 'synthetic-not-a-login', tokenExplicit: true, allowRemote: true,
    managedWeb: { home: '', cli: '' },
  });
  assert.equal(api.resolveBase(), managedOrigin);
  assert.equal(api.hasAuth(), true);
  assert.equal(api.launchToken, '');
  assert.equal(api.browserSessionSecret(), null);
  await assert.rejects(api.doFetch(new URL('https://invalid.example/api/test'), {}), /拒绝/);
  await assert.rejects(api._readSessionQueueViaControl('demo'), /单一控制连接/);
  await assert.rejects(api.ensureAuth(), /独立 DSH Web/);
  api.invalidateAuth();
  assert.equal(api.launchToken, '');
  await api.closeManagedWeb();
  await assert.rejects(api.ensureAuth(), /独立 DSH Web/);
});

test('Managed Web shares a pending exchange and does not repeat a prompt on 401', async t => {
  const api = new NodeApiClient(null, 1000, { managedWeb: {} });
  let calls = 0, issued = 0;
  t.mock.method(api._managed, 'connect', async () => { issued++; return 'session=synthetic'; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    assert.equal(url.href, managedOrigin + '/api/session/prompt');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.get('cookie'), 'session=synthetic');
    return new Response('', { status: 401 });
  });
  await Promise.all([api.ensureAuth(), api.ensureAuth()]);
  await assert.rejects(api.callUnary('session/prompt', {}));
  assert.equal(issued, 1);
  assert.equal(calls, 1);
  assert.equal(api.cookie, null);
  await api.closeManagedWeb();
});

// Exercise the real launcher state machine. All three process/network
// primitives are replaced before any connect call is permitted.
test('Managed Web childLifetime survives login rotation but never a child exit or explicit close', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'whale-lifetime-'));
  const cli = path.join(root, 'dsh', 'lib', 'bin.js');
  const home = path.join(root, 'sandbox');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'unrelated');
  const children = [];
  const api = new NodeApiClient(null, 1000, { managedWeb: { cli, home } });
  try {
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.mkdirSync(home);
    fs.writeFileSync(cli, 'throw new Error("must never execute")');
    fs.writeFileSync(path.join(root, 'dsh', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }));
    const fakePort = t.mock.method(net, 'createServer', () => Object.assign(new EventEmitter(), {
      listen(_options, ready) { ready(); },
      close(done) { done(); }
    }));
    const fakeSpawn = t.mock.method(childProcess, 'spawn', () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        kill() {
          this.killed = true;
          queueMicrotask(() => { this.emit('exit', 0); this.emit('close', 0); });
        }
      });
      children.push(child);
      queueMicrotask(() => child.stdout.write('dsh web: ' + managedOrigin + '/?token=' + 'x'.repeat(40) + '\n'));
      return child;
    });
    let issued = 0;
    t.mock.method(http, 'get', (_input, callback) => {
      callback({ statusCode: 302, headers: { location: './api/remote.mux',
        'set-cookie': ['test=synthetic-' + (++issued)] }, resume() {} });
      return new EventEmitter();
    });
    syncBuiltinESMExports();
    assert.equal(spawn, fakeSpawn);
    assert.equal(createServer, fakePort);
    assert.equal(new NodeApiClient(null, 1000, {}).childLifetime(), null);
    assert.equal(api.childLifetime(), null);
    await api.ensureAuth();
    const original = api.childLifetime();
    assert.ok(original instanceof AbortSignal);
    assert.equal(original.aborted, false);
    assert.deepEqual(Object.keys(original), []);
    assert.equal(original.token, undefined);
    let revoked = 0;
    original.addEventListener('abort', () => { revoked++; });
    api.invalidateAuth();
    assert.equal(api.childLifetime(), original);
    await api.ensureAuth();
    assert.equal(issued, 2);
    assert.equal(children.length, 1);
    assert.equal(api.childLifetime(), original);
    assert.equal(revoked, 0);
    children[0].emit('exit', 1);
    assert.equal(original.aborted, true);
    assert.equal(revoked, 1);
    assert.equal(api.childLifetime(), null);
    assert.equal(api.cookie, null);
    await api.ensureAuth();
    const replacement = api.childLifetime();
    assert.ok(replacement instanceof AbortSignal);
    assert.notEqual(replacement, original);
    children[0].emit('error', new Error('late event from previous child'));
    assert.equal(api.childLifetime(), replacement);
    assert.equal(replacement.aborted, false);
    const closing = api.closeManagedWeb();
    assert.equal(replacement.aborted, true);
    assert.equal(api.childLifetime(), null);
    await closing;
    assert.equal(revoked, 1);
    assert.equal(children.length, 2);
  } finally {
    await api.closeManagedWeb();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

// Mirrors the Web bundle declarations in the installer without loading any
// live profile, MCP process, bridge config, local launcher or package manager.
function setupOfflineBundles(home, cli) {
  const profile = path.join(home, 'profiles', 'web');
  const manifest = path.join(profile, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  pkg.dependencies ??= {};
  const bundles = pkg.dsh.profile.bundles;
  const expected = [];
  const modules = path.join(profile, 'node_modules');
  const sdk = path.resolve(cli, '../../..');
  for (const dependency of ['schemastery', 'cosmokit']) {
    fs.cpSync(path.join(sdk, dependency), path.join(modules, '@deepseek-ai', dependency), { recursive: true });
  }
  for (const name of ['mode-console', 'agent-presets']) {
    const source = fileURLToPath(new URL('../integrations/dsh/' + name + '/', import.meta.url));
    const dir = path.join(modules, name);
    const meta = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    if (name === 'agent-presets') {
      for (const patch of meta.dsh.bundle.patch) expected.push(path.basename(patch, '.patch.yml'));
    }
    const paths = ['package.json', ...[meta.dsh.bundle.patch].flat(), meta.main || 'qq-tool-restrict.mjs'];
    for (const file of paths) {
      assert.ok(!path.isAbsolute(file) && !file.includes('..'));
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(dir, file));
    }
    pkg.dependencies[name] = 'link:' + dir.replaceAll('\\', '/');
    bundles.push(name);
  }
  fs.writeFileSync(manifest, JSON.stringify(pkg));
  return expected;
}

// Exercise loss of the supervising IPC channel with a harmless child. Never
// terminate another service or signal a PID discovered from the OS.
async function checkDisconnect(home, offlineGuard) {
  const child = spawn(process.execPath, [
    '--require', offlineGuard, '--import', new URL('../channels/dsh/managed-web-guard.js', import.meta.url).href,
    '-e', 'process.send("ready"); setInterval(() => {}, 5000);',
  ], {
    cwd: home, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { HOME: home, USERPROFILE: home, TEMP: home, TMP: home, SystemRoot: process.env.SystemRoot },
  });
  const timeout = setTimeout(() => child.kill(), 8000);
  try {
    let ready = false;
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('message', message => {
        ready = message === 'ready';
        child.disconnect();
      });
      child.once('exit', resolve);
    });
    assert.equal(ready, true);
    assert.equal(result, 0);
  } finally {
    clearTimeout(timeout);
  }
}

// Only an explicit isolated SDK smoke run may launch a Web child. No session,
// agent, tool or model is created and no server output is forwarded.
if (process.argv.includes('--offline-web')) test('Managed Web 0.3 API and Mux lifecycle', async () => {
  const cli = process.env.WHALE_TEST_MANAGED_CLI;
  const offlineGuard = process.env.WHALE_TEST_MANAGED_OFFLINE;
  assert.ok(cli && offlineGuard && path.isAbsolute(cli) && path.isAbsolute(offlineGuard));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-managed-'));
  const api = new NodeApiClient(null, 105000, { managedWeb: { cli, home, offlineGuard } });
  try {
    await checkDisconnect(home, offlineGuard);
    const [settings, presets] = await Promise.all([api.settings.describe({}), api.agentPresets.list({})]);
    assert.ok(settings.result?.ok === true && settings.result.value);
    assert.ok(presets.result?.ok === true && Array.isArray(presets.result.value?.presets));
    const lifetime = api.childLifetime();
    assert.ok(lifetime instanceof AbortSignal);
    const occupied = new NodeApiClient(null, 3000, { managedWeb: { cli, home, offlineGuard } });
    try {
      await assert.rejects(occupied.ensureAuth(), /独占本机端口/);
      assert.equal(occupied.cookie, null);
    } finally { await occupied.closeManagedWeb(); }
    let prior;
    for (let i = 0; i < 2; i++) {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 12000);
      let ready = false;
      const stream = api.events.mux({}, stop.signal, () => { ready = true; });
      const draining = (async () => { for await (const frame of stream) assert.fail('unexpected event'); })();
      try {
        while (!ready && !stop.signal.aborted) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(ready, true);
        assert.ok(api.cookie && api.cookie !== prior);
        prior = api.cookie;
        const duplicate = api.events.mux({})[Symbol.asyncIterator]();
        await assert.rejects(duplicate.next(), /已占用/);
        assert.ok((await api.agentPresets.list({})).result?.ok === true);
      } finally {
        stop.abort();
        clearTimeout(timer);
        await draining;
      }
      assert.equal(api.cookie, null);
      assert.equal(api.childLifetime(), lifetime);
      assert.equal(lifetime.aborted, false);
    }
    await api.closeManagedWeb();
    assert.equal(lifetime.aborted, true);
    assert.equal(api.childLifetime(), null);
    const expected = setupOfflineBundles(home, cli);
    const withPlugins = new NodeApiClient(null, 105000, { managedWeb: { cli, home, offlineGuard } });
    try {
      const settings = await withPlugins.settings.describe({});
      const ns = settings.result?.value?.namespaces?.find(item => item.ns === 'qq-mode');
      assert.ok(ns?.user?.mode || ns?.value?.mode, 'qq-mode setting unavailable');
      const loaded = await withPlugins.agentPresets.list({});
      const ids = loaded.result?.value?.presets?.filter(row => !row.broken).map(row => row.id);
      assert.ok(expected.includes('qq-chat'));
      for (const preset of expected) assert.ok(ids?.includes(preset));
    } finally { await withPlugins.closeManagedWeb(); }
  } finally {
    await api.closeManagedWeb();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
