import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createConsoleClient, consoleSurface } from '../integrations/dsh/whale-workspace/lib/console-transport.js';

function root(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-console-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return dir;
}

function serve(t, handler) {
  const calls = [];
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on('data', chunk => parts.push(chunk));
    request.on('end', () => {
      const call = { method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(parts).toString('utf8') };
      calls.push(call);
      handler(request, response, call);
    });
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, calls })));
}

test('allowlist and payload shape decide every request before a socket is opened', async t => {
  const client = createConsoleClient({ root: root(t), port: 0 });
  const allowed = [
    { method: 'GET', path: '/api/status' },
    { method: 'GET', path: '/api/live/snapshot' },
    { method: 'GET', path: '/api/tokens/series?hours=24&metric=cost' },
    { method: 'POST', path: '/api/mode', body: { mode: 'reserved2' } },
    { method: 'POST', path: '/api/services/snowluma/embed', body: {} },
    { method: 'POST', path: '/api/services/snowluma/webui-token/clear', body: {} },
    { method: 'GET', path: '/api/services/mail/status' },
    { method: 'POST', path: '/api/services/mail/save', body: {} },
    { method: 'POST', path: '/api/services/mail/delete', body: {} },
    { method: 'POST', path: '/api/services/mail/unread', body: {} },
    { method: 'POST', path: '/api/services/mail/drafts/save', body: {} },
    { method: 'POST', path: '/api/services/mail/drafts/delete', body: {} },
    { method: 'PATCH', path: '/api/slang/abc', body: { status: 'candidate' } },
    { method: 'DELETE', path: '/api/slang/abc', body: {} },
    { method: 'POST', path: '/api/slang/abc/confirm', body: {} },
    { method: 'POST', path: '/api/slang/abc/reject', body: {} },
  ];
  for (const payload of allowed) await assert.rejects(client(payload), { code: 'unavailable' });
  const refused = [
    null, [], 'status', {},
    { method: 'GET', path: '/api/nope' },
    { method: 'GET', path: '/api/slang/abc' },
    { method: 'GET', path: '/api/slang/abc/confirm' },
    { method: 'PATCH', path: '/api/slang/abc/confirm' },
    { method: 'POST', path: '/api/slang/abc', body: {} },
    { method: 'PATCH', path: '/api/slang/abc' },
    { method: 'PATCH', path: '/api/slang/a/b', body: {} },
    { method: 'POST', path: '/api/status', body: {} },
    { method: 'GET', path: '/api/restart' },
    { method: 'PUT', path: '/api/status' },
    { method: 'GET', path: '/api/status', body: {} },
    { method: 'GET', path: '/api/status', extra: 1 },
    { method: 'POST', path: '/api/mode' },
    { method: 'POST', path: '/api/mode', body: [] },
    { method: 'POST', path: '/api/mode', body: {}, extra: 1 },
    { method: 'GET', path: 'api/status' },
    { method: 'GET', path: '/api/status/../secret' },
    { method: 'GET', path: '/' + 'a'.repeat(97) },
    { method: 'GET', path: '/api/tokens/series?' + 'a'.repeat(513) },
    { method: 'GET', path: '/api/tokens/series?hours=24&x=<script>' },
    { method: 'GET', path: '/api/tokens/series?hours=24 x' },
  ];
  for (const payload of refused) await assert.rejects(client(payload), { code: 'bad-request' });
});

test('console token prefers config.json, falls back to state and caches for ten seconds', async t => {
  const dir = root(t, {
    'config.json': JSON.stringify({ consoleToken: 'c'.repeat(32) }),
    'state/console-token': 's'.repeat(32),
  });
  const { port, calls } = await serve(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  let clock = 1000;
  const client = createConsoleClient({ root: dir, port, now: () => clock });
  const read = async () => (await client({ method: 'GET', path: '/api/status' })).json;
  assert.deepEqual(await read(), { ok: true });
  assert.equal(calls[0].headers['x-console-token'], 'c'.repeat(32));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ consoleToken: 'd'.repeat(32) }));
  await read();
  assert.equal(calls[1].headers['x-console-token'], 'c'.repeat(32));
  clock += 10001;
  await read();
  assert.equal(calls[2].headers['x-console-token'], 'd'.repeat(32));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ consoleToken: 'not a token' }));
  clock += 10001;
  await read();
  assert.equal(calls[3].headers['x-console-token'], 's'.repeat(32));
  fs.rmSync(path.join(dir, 'config.json'));
  fs.rmSync(path.join(dir, 'state', 'console-token'));
  clock += 10001;
  await read();
  assert.equal(calls[4].headers['x-console-token'], undefined);
});

test('POST /api/console/token clears the cached token immediately', async t => {
  const first = 'a'.repeat(32);
  const rotated = 'b'.repeat(32);
  const dir = root(t, { 'config.json': JSON.stringify({ consoleToken: first }) });
  const { port, calls } = await serve(t, (request, response, call) => {
    if (call.url === '/api/console/token') {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ consoleToken: rotated }));
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  let clock = 1000;
  const client = createConsoleClient({ root: dir, port, now: () => clock });
  await client({ method: 'GET', path: '/api/status' });
  assert.equal(calls[0].headers['x-console-token'], first);
  await client({ method: 'POST', path: '/api/console/token', body: { token: '' } });
  assert.equal(calls[1].headers['x-console-token'], first);
  clock += 100; // still well inside the 10s TOKEN_TTL
  await client({ method: 'GET', path: '/api/status' });
  assert.equal(calls[2].headers['x-console-token'], rotated);
});

test('requests carry only the method, path and JSON body, and responses are parsed or rejected', async t => {
  const { port, calls } = await serve(t, (request, response, call) => {
    const send = (status, type, body) => { response.writeHead(status, { 'content-type': type }); response.end(body); };
    if (call.url === '/api/status') return send(200, 'application/json', '{"ok":true,"n":1}');
    if (call.url === '/api/mode') return send(200, 'application/json', '');
    if (call.url === '/api/reliability') return send(503, 'application/json', '{"ok":false,"error":"boom"}');
    if (call.url === '/api/social') return send(200, 'text/plain', 'not json');
    if (call.url === '/api/budget') return send(200, 'application/json', '{"pad":"' + 'x'.repeat(4 * 1024 * 1024) + '"}');
    return send(404, 'application/json', '{"ok":false}');
  });
  const client = createConsoleClient({ root: root(t), port });
  assert.deepEqual(await client({ method: 'GET', path: '/api/status' }), { status: 200, json: { ok: true, n: 1 } });
  assert.equal(calls[0].body, '');
  assert.equal(calls[0].headers['content-type'], undefined);
  const body = { mode: 'reserved2', nested: { a: [1, 2] } };
  assert.deepEqual(await client({ method: 'POST', path: '/api/mode', body }), { status: 200, json: null });
  assert.equal(calls[1].headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(calls[1].headers['content-length'], String(Buffer.byteLength(JSON.stringify(body))));
  assert.deepEqual(JSON.parse(calls[1].body), body);
  assert.deepEqual(await client({ method: 'GET', path: '/api/reliability' }), { status: 503, json: { ok: false, error: 'boom' } });
  await assert.rejects(client({ method: 'GET', path: '/api/social' }), { code: 'bad-response' });
  await assert.rejects(client({ method: 'GET', path: '/api/budget' }), { code: 'too-large' });
});

test('aborted calls never reach the console and in-flight aborts end without leaking details', async t => {
  const { port, calls } = await serve(t, () => { /* hold the response open */ });
  const client = createConsoleClient({ root: root(t), port });
  const before = new AbortController();
  before.abort();
  await assert.rejects(client({ method: 'GET', path: '/api/status' }, before.signal), { code: 'forbidden' });
  assert.equal(calls.length, 0);
  const during = new AbortController();
  const pending = assert.rejects(client({ method: 'GET', path: '/api/status' }, during.signal), { code: 'unavailable' });
  during.abort();
  await pending;
});

test('image proxy only forwards the three library paths and returns a data url', async t => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const { port } = await serve(t, (request, response) => {
    const send = (status, type, body) => { response.writeHead(status, { 'content-type': type }); response.end(body); };
    if (request.url === '/api/library/images/abc') return send(200, 'image/png', png);
    if (request.url === '/api/library/stickers/s1/image') return send(200, 'image/webp', png);
    if (request.url === '/api/sticker-library/image/mood/happy/1') return send(200, 'image/jpeg', png);
    if (request.url === '/api/library/images/text') return send(200, 'text/plain', 'x');
    if (request.url === '/api/library/images/missing') return send(404, 'image/png', png);
    if (request.url === '/api/library/images/big') return send(200, 'image/png', Buffer.alloc(1536 * 1024 + 1));
    return send(200, 'image/png', png);
  });
  const client = createConsoleClient({ root: root(t), port });
  assert.deepEqual(await client.image({ path: '/api/library/images/abc' }),
    { status: 200, dataUrl: 'data:image/png;base64,' + png.toString('base64') });
  assert.equal((await client.image({ path: '/api/library/stickers/s1/image' })).dataUrl,
    'data:image/webp;base64,' + png.toString('base64'));
  assert.equal((await client.image({ path: '/api/library/images/abc' })).status, 200);
  assert.equal((await client.image({ path: '/api/sticker-library/image/mood/happy/1' })).dataUrl,
    'data:image/jpeg;base64,' + png.toString('base64'));
  for (const name of ['wave', 'sit', 'idle', 'excited', 'pout']) {
    assert.equal((await client.image({ path: `/live-assets/whale-pixel-${name}.png` })).dataUrl,
      'data:image/png;base64,' + png.toString('base64'));
  }
  for (const name of ['hero', 'ribbon', 'pendant', 'hourglass', 'whale', 'lantern']) {
    assert.equal((await client.image({ path: `/live-assets/whale-theme-${name}.png` })).dataUrl,
      'data:image/png;base64,' + png.toString('base64'));
  }
  for (const payload of [
    null, [], { path: '/api/status' }, { path: '/api/library/images/../secret' }, { path: '/api/library/images/a\\b' },
    { path: '/api/library/images/abc?x=1' }, { path: '/api/library/images/' + 'a'.repeat(200) },
    { path: '/api/library/images/abc', extra: 1 }, { path: '/api/sticker-library/image/mood/happy' },
    { path: '/live-assets/other.png' }, { path: '/live-assets/whale-pixel-other.png' },
    { path: '/live-assets/whale-theme-other.png' }, { path: '/live-assets/whale-theme-hero.png?x=1' },
    { path: '/live-assets/../secret.png' }, { path: '/live-assets/whale-pixel-wave.png?x=1' },
  ]) await assert.rejects(client.image(payload), { code: 'bad-request' });
  await assert.rejects(client.image({ path: '/api/library/images/text' }), { code: 'bad-response' });
  await assert.rejects(client.image({ path: '/api/library/images/missing' }), { code: 'bad-response' });
  await assert.rejects(client.image({ path: '/api/library/images/big' }), { code: 'too-large' });
});

test('every console path the client uses is covered by the host allowlist', () => {
  const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
  const paths = new Set();
  for (const match of client.matchAll(/[`'"](\/api\/[A-Za-z0-9/_.:-]*)/g)) paths.add(match[1]);
  const dynamic = [/^\/api\/slang\/[^/]+$/, /^\/api\/slang\/[^/]+\/(?:confirm|reject)$/];
  const image = [/^\/api\/library\/stickers\/[^/]+\/image$/, /^\/api\/library\/images\/[^/]+$/,
    /^\/api\/sticker-library\/image\/(?:mood|scene)\/[^/]+\/[^/]+$/];
  const uncovered = [...paths].filter(item => !item.endsWith('/') && !consoleSurface.get.has(item) &&
    !consoleSurface.post.has(item) && !dynamic.some(rule => rule.test(item)) && !image.some(rule => rule.test(item)));
  assert.deepEqual(uncovered, []);
  assert.deepEqual([...paths].filter(item => item.endsWith('/')).sort(),
    ['/api/', '/api/library/images/', '/api/library/stickers/', '/api/slang/', '/api/sticker-library/image/']);
});

test('route-specific timeouts are wired into setTimeout for presets, doc extract, stickers and sticker images', async t => {
  const opened = [];
  t.mock.method(http, 'request', (options, _cb) => {
    const req = new EventEmitter();
    const record = { path: options.path, ms: 0, fireTimeout: null };
    req.setTimeout = (ms, cb) => { record.ms = ms; record.fireTimeout = cb; };
    req.write = () => {};
    req.end = () => {};
    req.destroy = error => queueMicrotask(() => { if (error) req.emit('error', error); });
    opened.push(record);
    return req;
  });
  const baseDir = root(t, { 'config.json': JSON.stringify({ consoleToken: 'synthetic-console-token-0001' }) });
  const client = createConsoleClient({ root: baseDir, port: 12345 });

  const cases = [
    [() => client({ method: 'GET', path: '/api/presets' }), '/api/presets', 3000],
    [() => client({ method: 'POST', path: '/api/doc/extract', body: { data: 'x' } }), '/api/doc/extract', 20000],
    [() => client({ method: 'GET', path: '/api/stickers' }), '/api/stickers', 15000],
    [() => client({ method: 'GET', path: '/api/sticker-library' }), '/api/sticker-library', 15000],
    [() => client.image({ path: '/api/library/stickers/s1/image' }), '/api/library/stickers/s1/image', 15000],
    [() => client({ method: 'GET', path: '/api/status' }), '/api/status', 8000],
    [() => client({ method: 'POST', path: '/api/stickers/sync', body: {} }), '/api/stickers/sync', 45000],
    [() => client({ method: 'POST', path: '/api/services/mail/save', body: {} }), '/api/services/mail/save', 18000],
    [() => client({ method: 'POST', path: '/api/services/mail/unread', body: {} }), '/api/services/mail/unread', 18000],
  ];
  for (const [start, pathname, expectedMs] of cases) {
    const pending = start();
    const record = opened.at(-1);
    assert.equal(record.path, pathname);
    assert.equal(record.ms, expectedMs, pathname);
    record.fireTimeout();
    await assert.rejects(pending, { code: 'timeout' });
  }
});

test('hanging /api/presets times out around 3s instead of the 8s default while stickers outlive it', async t => {
  const { port } = await serve(t, () => { /* hold responses open */ });
  const client = createConsoleClient({ root: root(t), port });
  const start = Date.now();
  await assert.rejects(client({ method: 'GET', path: '/api/presets' }), { code: 'timeout' });
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 2500 && elapsed < 6000, `presets timed out after ${elapsed}ms`);

  const controller = new AbortController();
  const stickers = assert.rejects(client({ method: 'GET', path: '/api/stickers' }, controller.signal));
  const later = Date.now() + 3500;
  while (Date.now() < later) await new Promise(resolve => setTimeout(resolve, 100));
  controller.abort();
  await stickers;
});
