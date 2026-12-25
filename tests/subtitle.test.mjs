import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  probeSubtitleTool,
  probeSubtitleToolAsync,
  fetchSubtitleTrack,
  cleanVtt,
} from '../services/social/outer-world/media/subtitle.js';

const moduleSource = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../services/social/outer-world/media/subtitle.js'), 'utf8');

test('subtitle probe uses async spawn without spawnSync and never blocks the event loop on a cold cache', async () => {
  assert.doesNotMatch(moduleSource, /spawnSync/, 'subtitle 探测不得再使用同步 spawnSync');
  assert.match(moduleSource, /spawn\(/, 'subtitle 探测应使用异步 spawn');

  const options = {
    ytDlpPath: process.execPath,
    envPath: '',
    pathBin: 'cold-cache-probe-' + randomUUID(),
  };
  const started = Date.now();
  const cold = probeSubtitleTool(options);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 100, `cold sync probe must return immediately, took ${elapsed}ms`);
  assert.deepEqual(cold, { ok: false, reason: 'dependency-missing' });

  const results = await Promise.all([
    probeSubtitleToolAsync(options),
    probeSubtitleToolAsync(options),
    probeSubtitleToolAsync(options),
  ]);
  for (const r of results) {
    assert.equal(r.ok, true);
    assert.equal(r.bin, process.execPath);
    assert.equal(r.source, 'config');
    assert.match(r.version, /^v\d+\.\d+\.\d+/);
  }
  assert.equal(results[0].version, results[1].version);

  const cached = probeSubtitleTool(options);
  assert.equal(cached.ok, true);
  assert.equal(cached.version, results[0].version);
});

test('missing yt-dlp is negative-cached, fetchSubtitleTrack degrades cleanly, and cleanVtt strips cues', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missingBin = path.join(dir, 'missing-yt-dlp-' + randomUUID());
  const options = { ytDlpPath: missingBin, envPath: '', pathBin: '' };

  const probed = await probeSubtitleToolAsync(options);
  assert.deepEqual(probed, { ok: false, reason: 'dependency-missing' });

  const t0 = Date.now();
  assert.deepEqual(probeSubtitleTool(options), { ok: false, reason: 'dependency-missing' });
  assert.ok(Date.now() - t0 < 50);

  const fetchResult = await fetchSubtitleTrack({ url: 'https://example.invalid/video', workDir: dir, ...options });
  assert.deepEqual(fetchResult, { ok: false, reason: 'dependency-missing' });

  const cleaned = cleanVtt('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n<c>你好</c> 世界\n\n你好 世界\n00:00:03.000 --> 00:00:04.000\n第二句\n');
  assert.equal(cleaned, '你好 世界\n第二句');
});
