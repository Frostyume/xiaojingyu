import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { bridgeHarness } from './bridge-harness.mjs';

const TOKEN = 'fixture-console-token';

async function p03Fixture(t, { config = {}, files = {}, globals = {} } = {}) {
  let dispatch;
  const http = {
    createServer(handler) {
      dispatch = handler;
      return { listen(...args) { const cb = args.at(-1); if (typeof cb === 'function') cb(); }, on() {}, close(cb) { cb?.(); }, address: () => ({ port: 8181 }) };
    },
  };
  const h = await bridgeHarness({ config, files, globals: { http, ...globals } });
  t.after(() => h.close());
  h.startConsoleServer();

  async function rawRequest(url, { method = 'GET', body = {} } = {}) {
    const data = Buffer.from(JSON.stringify(body));
    const req = Object.assign(Readable.from([data]), {
      method,
      url,
      headers: {
        host: '127.0.0.1:8181',
        'content-type': 'application/json',
        'content-length': String(data.length),
        'x-console-token': TOKEN,
      },
    });
    return new Promise((resolve, reject) => {
      let status = 200, headers = {}, settled = false;
      const timer = setTimeout(() => reject(new Error('route did not answer within 8s: ' + url)), 8000);
      const res = {
        writeHead(code, hdrs = {}) { status = code; headers = hdrs || {}; },
        setHeader(name, value) { headers[name] = value; },
        end(value) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value ?? '', 'utf8');
          let json = null;
          try { json = JSON.parse(buffer.toString('utf8')); } catch { /* binary body */ }
          resolve({ status, headers, buffer, json });
        },
      };
      Promise.resolve(dispatch(req, res)).catch(error => {
        if (!settled) { settled = true; clearTimeout(timer); reject(error); }
      });
    });
  }
  return { h, rawRequest };
}

test('/api/presets degrades to empty presets within the timeout budget when DSH list hangs or fails, and maps valid lists', async t => {
  const { h, rawRequest } = await p03Fixture(t);

  h.api.agentPresets.list = async () => ({
    result: { ok: true, value: { presets: [{ id: 'preset-a', trust: 'user' }, { id: 'preset-broken', broken: true }, { trust: 'none' }] } },
  });
  const ok = await rawRequest('/api/presets');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { presets: [{ id: 'preset-a', trust: 'user' }] });

  h.api.agentPresets.list = async () => { throw new Error('private upstream stack detail'); };
  const failed = await rawRequest('/api/presets');
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.json, { presets: [] });
  assert.doesNotMatch(failed.buffer.toString('utf8'), /private upstream/);

  h.api.agentPresets.list = () => new Promise(() => {});
  const started = Date.now();
  const hung = await rawRequest('/api/presets');
  const elapsed = Date.now() - started;
  assert.equal(hung.status, 200);
  assert.deepEqual(hung.json, { presets: [] });
  assert.ok(elapsed >= 1800 && elapsed < 3500, `presets degraded after ${elapsed}ms`);
});

test('syncStickerLibrary coalesces concurrent manual syncs into one SDK call and clears single-flight after settle', async t => {
  const { h, rawRequest } = await p03Fixture(t);
  h.setSnowlumaConnected(true);
  h.cfg.simulation.sticker = { ...(h.cfg.simulation.sticker || {}), enabled: true };

  const releases = [];
  const calls = [];
  h.bot.request = (op, params) => {
    calls.push({ op, params });
    return new Promise(resolve => releases.push(resolve));
  };

  const batch = [0, 1, 2, 3].map(() => rawRequest('/api/stickers/sync', { method: 'POST', body: {} }));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1, '并发手动同步只发起一次 fetch_custom_face_detail');
  assert.equal(calls[0].op, 'fetch_custom_face_detail');

  releases[0]({ status: 'ok', retcode: 0, data: [{ emoji_id: 'remote-1', url: 'https://cdn.invalid/r1.png', desc: '远端表情' }] });
  const results = await Promise.all(batch);
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.fromCache, false);
  }
  const disk = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'stickers.json'), 'utf8'));
  assert.ok(disk.some(row => row.id === 'remote-1'));

  const next = rawRequest('/api/stickers/sync', { method: 'POST', body: {} });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2, '上一轮完成后 single-flight 已清空，可再次同步');
  releases[1]({ status: 'ok', retcode: 0, data: [{ emoji_id: 'remote-1', url: 'https://cdn.invalid/r1.png', desc: '远端表情' }] });
  assert.equal((await next).status, 200);
});

test('GET /api/stickers serves local cache immediately without remote sync, and sticker image lookup skips sync for local entries', async t => {
  const localRows = [{ id: 'local-s1', url: 'https://cdn.invalid/local-s1.png', desc: '本地表情', localNote: '已缓存' }];
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const fetchedUrls = [];
  const { h, rawRequest } = await p03Fixture(t, {
    files: { 'state/stickers.json': JSON.stringify(localRows) },
    globals: {
      safeFetchBuffer: async url => { fetchedUrls.push(url); return { buffer: png, mime: 'image/png' }; },
    },
  });
  h.setSnowlumaConnected(true);
  h.cfg.simulation.sticker = { ...(h.cfg.simulation.sticker || {}), enabled: true };
  let sdkCalls = 0;
  h.bot.request = () => { sdkCalls += 1; return new Promise(() => {}); };

  const started = Date.now();
  const listed = await rawRequest('/api/stickers');
  const elapsed = Date.now() - started;
  assert.equal(listed.status, 200);
  assert.equal(listed.json.ok, true);
  assert.equal(listed.json.fromCache, true);
  assert.equal(listed.json.stickers[0].id, 'local-s1');
  assert.ok(elapsed < 1000, `cached sticker list took ${elapsed}ms`);
  assert.equal(sdkCalls, 0, '本地缓存命中不得触发远端同步');

  const image = await rawRequest('/api/library/stickers/local-s1/image');
  assert.equal(image.status, 200);
  assert.deepEqual(image.buffer, png);
  assert.deepEqual(fetchedUrls, ['https://cdn.invalid/local-s1.png']);
  assert.equal(sdkCalls, 0, '已知本地表情取图不得触发同步');
});

test('/api/library/images paginates with offset, limit, total, hasMore and query-filtered totals with backward-compatible fields', async t => {
  const rows = Array.from({ length: 7 }, (_, i) => ({
    id: 'img-' + i,
    name: (i % 2 === 0 ? '猫咪' : '小狗') + i,
    file: 'img' + i + '.png',
    useCount: 100 - i,
    createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
    tags: ['tag' + i],
  }));
  const { h, rawRequest } = await p03Fixture(t, { files: { 'state/images.json': JSON.stringify(rows) } });
  h.cfg.simulation.imageLibrary = { ...(h.cfg.simulation.imageLibrary || {}), enabled: true };

  const all = await rawRequest('/api/library/images');
  assert.equal(all.status, 200);
  assert.equal(all.json.ok, true);
  assert.equal(all.json.total, 7);
  assert.equal(all.json.count, 7);
  assert.equal(all.json.offset, 0);
  assert.equal(all.json.limit, 100);
  assert.equal(all.json.hasMore, false);
  assert.equal(all.json.entries.length, 7);
  assert.deepEqual(all.json.entries.map(e => e.id), rows.map(r => r.id));
  assert.equal(all.json.entries[0].url, '/api/library/images/img-0');

  const page = await rawRequest('/api/library/images?limit=2&offset=2');
  assert.equal(page.json.total, 7);
  assert.equal(page.json.offset, 2);
  assert.equal(page.json.limit, 2);
  assert.equal(page.json.count, 2);
  assert.equal(page.json.hasMore, true);
  assert.deepEqual(page.json.entries.map(e => e.id), ['img-2', 'img-3']);

  const last = await rawRequest('/api/library/images?limit=2&offset=6');
  assert.equal(last.json.offset, 6);
  assert.equal(last.json.count, 1);
  assert.equal(last.json.hasMore, false);
  assert.deepEqual(last.json.entries.map(e => e.id), ['img-6']);

  const filtered = await rawRequest('/api/library/images?limit=3&offset=0&query=' + encodeURIComponent('猫咪'));
  assert.equal(filtered.json.total, 4);
  assert.equal(filtered.json.count, 3);
  assert.equal(filtered.json.hasMore, true);

  const filteredPage = await rawRequest('/api/library/images?limit=3&offset=3&query=' + encodeURIComponent('猫咪'));
  assert.equal(filteredPage.json.total, 4);
  assert.equal(filteredPage.json.offset, 3);
  assert.equal(filteredPage.json.count, 1);
  assert.equal(filteredPage.json.hasMore, false);
  assert.deepEqual(filteredPage.json.entries.map(e => e.id), ['img-6']);

  for (const badOffset of ['-5', 'abc']) {
    const r = await rawRequest('/api/library/images?offset=' + badOffset);
    assert.equal(r.json.offset, 0);
    assert.equal(r.json.count, 7);
  }
});
