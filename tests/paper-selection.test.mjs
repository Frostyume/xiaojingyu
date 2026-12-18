import test from 'node:test';
import assert from 'node:assert/strict';
import paper from '../services/social/life/adapters/paper/index.js';
import { normalizeLifeModules } from '../services/social/life/config.js';
import { createPipeline } from '../services/social/life/kernel/pipeline.js';
import { createScheduler } from '../services/social/life/kernel/scheduler.js';

const start = Date.parse('2026-03-05T09:05:00Z');
const day = 86400000;
const github = 'https://github.com/Acme/Demo';
const iso = time => new Date(time).toISOString();
const arxiv = (id, title, abstract = '', at = start - 1000 * id) =>
  '<entry><id>https://arxiv.org/abs/2603.' + (10000 + id) + 'v2</id>' +
  '<title>' + title + '</title><summary>' + abstract + '</summary><published>' +
  iso(at) + '</published></entry>';
const feed = (...entries) => '<feed>' + entries.join('') + '</feed>';
const sample = feed(arxiv(1, 'Retrieval tools', 'Code: ' + github));
const work = (extra = {}) => ({
  title: 'Learning tools', doi: 'https://doi.org/10.1234/Example', publication_date: '2026-03-04',
  abstract_inverted_index: { Retrieval: [0], tools: [1], [github]: [2] }, ...extra
});

function fixture({ settings, body = sample, respond } = {}) {
  const source = { enabled: true, source: 'arxiv', topics: ['cs.AI'], keywords: ['retrieval'], count: 5, ...settings };
  const config = { enabled: true, modules: normalizeLifeModules({ paper: source }), quietHours: { enabled: false } };
  const requests = [], writes = [], audits = [], pushes = [];
  const db = {
    transaction: fn => fn(), get: () => null, run: (...params) => writes.push(params)
  };
  const clock = { time: start, now() { return this.time; } };
  const audit = { record: event => audits.push(event) };
  const pipeline = createPipeline({ db, config, clock, audit });
  const adapter = {
    id: 'paper', enabled: true, impl: paper, config: structuredClone(config.modules.paper),
    manifest: { schedule: { timeoutMs: 45000 }, rateLimit: { perMinute: 10, perDay: 500 } },
    guard: { async fetch(url) {
      requests.push(url);
      const response = { url, status: 200, body };
      return respond ? respond(response, requests.length) : response;
    } }
  };
  const health = {
    canRun: () => ({ allowed: true }), snapshot: () => ({}),
    recordSuccess() {}, recordFailure: () => ({})
  };
  const port = {
    scheduler: { enqueue() {} },
    notify: async text => { pushes.push(text); return { ok: true, state: 'sent' }; }
  };
  const scheduler = createScheduler({ config, clock, port, health, pipeline, adapters: [adapter], audit });
  return {
    config, clock, source, adapter, pipeline, scheduler, db, health, audit, port, requests, writes, audits, pushes,
    sync: options => pipeline.syncAdapter(adapter, options),
    view: () => pipeline.paperSelection(source)
  };
}

test('Paper selection: same arXiv request, authorized count, date order and raw keyword evidence only', async () => {
  const body = feed(
    arxiv(4, 'Last paper', 'retrieval'), arxiv(2, 'VEHICLE tracking', '图像检索方法 (' + github + ').'),
    arxiv(1, 'Transformers for AI'), arxiv(3, 'Mail study', 'A note on https://github.com/AI/vision')
  );
  const f = fixture({ body, settings: { keywords: ['transformers', 'AI', '图像检索'], count: 3 } });
  const result = await f.sync();
  const view = f.view();
  assert.deepEqual(f.pipeline.paperSelection(), view);
  assert.equal(view.at, start);
  assert.equal(view.projectConfigured, true);
  assert.deepEqual(view.items.map(p => [p.arxivId, p.projectMatch, p.githubMention]), [
    ['2603.10001v2', true, false], ['2603.10002v2', true, true], ['2603.10003v2', false, true]
  ]);
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0], /^https:\/\/export\.arxiv\.org\/api\/query/);
  assert.doesNotMatch(JSON.stringify([view, result, f.writes, f.audits]), /github\.com/);
  assert.doesNotMatch(JSON.stringify([result, f.writes, f.audits]), /githubMention|projectMatch|projectConfigured/);
  assert.doesNotMatch(JSON.stringify(view), /summary|github\.com|图像检索方法|keywords/);
  view.items[0].title = 'changed';
  assert.notEqual(f.view().items[0].title, 'changed');
  assert.equal(f.requests.length, 1);
});

test('Paper selection: OpenAlex dedupe, valid evidence from original abstract, no model inference', async () => {
  const f = fixture({
    settings: { source: 'openalex' },
    body: JSON.stringify({ results: [work(), work({ title: 'Duplicate' })] })
  });
  const result = await f.sync();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.view().items, [{
    title: 'Learning tools', doi: '10.1234/example', arxivId: null, projectMatch: true, githubMention: true
  }]);
  assert.doesNotMatch(JSON.stringify([f.view(), f.writes, f.audits, result]), /github\.com/);
  let modelCalls = 0;
  const normal = fixture({ body: feed(arxiv(2, 'Study', 'Unrelated abstract text.')) });
  normal.adapter.summarizer = async () => { modelCalls++; return 'Retrieval ' + github; };
  await normal.sync();
  assert.equal(modelCalls, 1);
  assert.equal(normal.view().items[0].githubMention, false);
  assert.equal(normal.view().items[0].projectMatch, false);
});

test('Paper selection: keywords are literal, not URLs, topic defaults, query syntax or partial English words', async () => {
  const f = fixture({ settings: { keywords: ['AI', 'C++', 'retrieval'] }, body: feed(
    arxiv(1, 'Mail', 'draw ' + github + '/issues/2'), arxiv(2, 'C++ algorithm', 'https://github.com.evil.invalid/acme/demo'),
    arxiv(3, 'Study', 'https://example.invalid/?url=https://github.com/acme/retrieval'),
    arxiv(4, 'New retrieval method', 'https://github.com/acme/demo?secret'),
    arxiv(5, 'New study', 'https://github.com/acme/../demo')
  ) });
  await f.sync();
  assert.deepEqual(f.view().items.map(item => item.projectMatch), [false, true, false, true, false]);
  assert.equal(f.view().items.some(item => item.githubMention), false);
  const none = fixture({ settings: { keywords: [] } });
  await none.sync();
  assert.equal(none.view().projectConfigured, false);
  assert.equal(none.view().items[0].projectMatch, false);
});

test('Paper selection: preview never publishes, valid refresh replaces the generation even without new rows', async () => {
  let failed = false;
  const f = fixture({ respond: response => { if (failed) throw new Error('offline'); return response; } });
  await f.sync({ preview: true });
  assert.equal(f.view(), null);
  await f.sync();
  const first = f.view();
  await f.sync({ preview: true });
  assert.deepEqual(f.view(), first);
  f.db.get = sql => sql.includes('life_items')
    ? { title: 'Retrieval tools', summary: 'Code: [链接]', status: 'open', starts_at: start - 1000 } : null;
  assert.equal((await f.sync()).skipped, 1);
  assert.notEqual(f.view().revision, first.revision);
  assert.deepEqual(f.view().items, first.items);
  failed = true;
  await assert.rejects(f.sync(), /offline/);
  assert.equal(f.view(), null);
});

test('Paper selection: missing dates, malformed identifiers, mismatched endpoints and incomplete responses fail closed', async () => {
  const bad = fixture({ body: feed(
    arxiv(1, 'Future', '', start + 1), arxiv(2, 'Old', '', start - 8 * day),
    arxiv(3, 'Wrong domain').replace('arxiv.org', 'fakearxiv.org'),
    arxiv(4, 'Unknown date').replace(/<published>.*?<\/published>/, '')
  ) });
  await bad.sync();
  assert.deepEqual(bad.view().items, []);
  for (const patch of [{ url: 'https://api.openalex.org/works' }, { status: 206 }, { url: undefined }]) {
    const f = fixture({ respond: data => ({ ...data, ...patch }) });
    await f.sync();
    assert.equal(f.view(), null);
  }
  const a = fixture({ body: '{}', settings: { source: 'openalex' } });
  await a.sync();
  assert.equal(a.view(), null);
});

test('Paper selection: conflicting canonical preprint identifiers are not attributed to another paper', async () => {
  const a = fixture({ body: feed(arxiv(1, 'Retrieval').replace('</entry>',
    '<link href="https://arxiv.org/abs/2603.99999"/></entry>')) });
  await a.sync();
  assert.deepEqual(a.view().items, []);
  const b = fixture({ settings: { source: 'openalex' }, body: JSON.stringify({ results: [work({
    locations: [
      { landing_page_url: 'https://arxiv.org/abs/2603.10001' },
      { pdf_url: 'https://arxiv.org/pdf/2603.99999v2.pdf' }
    ]
  })] }) });
  await b.sync();
  assert.deepEqual(b.view().items, []);
});

test('Paper selection: changing source, project, configuration, time or permission invalidates the cached list', async () => {
  for (const change of [
    f => { f.pipeline.paperSelection(null); }, f => { f.config.enabled = false; },
    f => { f.config.modules.paper.keywords = ['other']; }, f => { f.source.source = 'openalex'; },
    f => { f.source.topics = ['different']; }, f => { f.source.count++; },
    f => { f.source.enabled = false; }, f => { f.adapter.enabled = false; },
    f => { f.adapter.config.keywords = []; },
    f => { f.clock.time += day; }, f => { f.clock.time--; }, f => { f.scheduler.stop(); }
  ]) {
    const f = fixture();
    await f.sync();
    assert.ok(f.view());
    const original = structuredClone(f.source);
    change(f);
    assert.equal(f.view(), null);
    f.config.enabled = f.adapter.enabled = true;
    f.source = Object.assign(f.source, original);
    f.adapter.config = structuredClone(f.config.modules.paper = normalizeLifeModules({ paper: original }).paper);
    f.clock.time = start;
    assert.equal(f.view(), null);
  }
});

test('Paper selection: no late, superseded or revoked publication, including a delayed tail callback', async () => {
  for (const revoke of [true, false]) {
    const gate = Promise.withResolvers();
    const f = fixture({ respond: async (data, index) => { if (index === 1) await gate.promise; return data; } });
    const older = f.sync();
    let revision;
    if (revoke) f.pipeline.paperSelection(null);
    else {
      await f.sync();
      revision = f.view().revision;
    }
    gate.resolve();
    await older;
    assert.equal(f.view()?.revision, revision);
  }
  const f = fixture();
  let commit;
  await f.sync({ stagePaper: callback => { commit = callback; } });
  assert.equal(f.view(), null);
  f.pipeline.paperSelection(null);
  commit();
  assert.equal(f.view(), null);
});

test('Paper selection: service deadlines, storage, audit or scheduling errors do not release evidence', async () => {
  const f = fixture();
  f.audit.record = () => { f.clock.time += 45000; };
  await f.sync();
  assert.equal(f.view(), null);
  f.audit.record = () => { throw new Error('audit failed'); };
  await assert.rejects(f.sync(), /audit failed/);
  assert.equal(f.view(), null);
  f.db.transaction = () => { throw new Error('no commit'); };
  await assert.rejects(f.sync(), /no commit/);
  assert.equal(f.view(), null);
  const scheduler = fixture();
  scheduler.health.recordSuccess = () => { throw new Error('not committed'); };
  assert.match((await scheduler.scheduler.syncOnce('paper')).error, /not committed/);
  assert.equal(scheduler.view(), null);
});

test('Paper selection: auto push preserves notification format and waits for its final scheduler audit', async () => {
  const f = fixture();
  let visible;
  f.audit.record = row => {
    visible = f.view();
    if (row.action === 'push.sent') throw new Error('tail failed');
  };
  await assert.rejects(f.scheduler.runPush('paper'), /tail failed/);
  assert.equal(visible, null);
  assert.equal(f.view(), null);
  assert.match(f.pushes[0], /论文推送/);
  f.audit.record = () => {};
  assert.equal((await f.scheduler.runPush('paper')).delivered, true);
  assert.equal(f.view().items.length, 1);
  assert.equal(f.requests.length, 2);
});

for (const method of ['syncOnce', 'runPush']) {
  test('Paper selection: ' + method + ' accepts success only and discards late completion after stop or timeout', async () => {
    const ready = fixture();
    await ready.scheduler[method]('paper');
    assert.equal(ready.view().items[0].projectMatch, true);
    for (const stop of [true, false]) {
      const gate = Promise.withResolvers();
      const f = fixture({ respond: async response => { await gate.promise; return response; } });
      const sync = f.pipeline.syncAdapter;
      let running;
      f.pipeline.syncAdapter = (...args) => (running = sync(...args));
      if (!stop) f.adapter.manifest.schedule.timeoutMs = 10;
      const pending = f.scheduler[method]('paper');
      if (stop) {
        f.scheduler.stop();
        gate.resolve();
        assert.equal((await pending).skipped, 'stopped');
      } else {
        assert.match((await pending).error, /超时/);
        gate.resolve();
      }
      await running;
      assert.equal(f.view(), null);
    }
  });
}
