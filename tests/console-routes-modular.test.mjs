import test from 'node:test';
import assert from 'node:assert/strict';
import { createPersonalRouteHandler } from '../console/routes-personal.js';
import { createMemoryRouteHandler } from '../console/routes-memory.js';

function baseCfg() {
  return {
    features: {
      outerWorld: false, share: false, shareModule: false,
      qzone: false, qzoneCommentReply: false, signature: false, dailyReport: false, voice: false,
    },
    simulation: {
      innerLife: { enabled: true }, dailyReport: { enabled: false }, rice: { enabled: false },
      lifeButler: { enabled: false, digest: { enabled: false } },
      reminders: { enabled: false },
    },
  };
}

function personalHarness(overrides = {}) {
  const calls = { readBody: [], sent: [], writes: [], resynced: null, logs: [] };
  const cfg = overrides.__cfg ?? baseCfg();
  const file = overrides.__file ?? { version: 1 };
  const deps = {
    getCfg: () => cfg,
    getRoot: () => 'C:/fixture-root',
    getStateDir: () => 'C:/fixture-state',
    getDb: () => null,
    isStorageReady: () => false,
    getCurrentMode: () => 'reserved2',
    isDshReady: () => true,
    snowlumaHealthSnapshot: () => ({ connected: false }),
    getOwnerCommitments: () => null,
    getLifeButler: () => null,
    isNightQuietNow: () => false,
    readConfigObject: () => file,
    writeConfigFile: (next, opts) => { calls.writes.push({ next, opts }); },
    resyncFeatureSchedules: (keys) => { calls.resynced = keys; },
    log: (...args) => { calls.logs.push(args); },
    getProcessEnv: () => ({}),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (key.startsWith('__')) continue;
    deps[key] = value;
  }
  const handler = createPersonalRouteHandler(deps);
  const invoke = async (method, pathTarget, body) => {
    const url = new URL('http://127.0.0.1:0' + pathTarget);
    const before = calls.sent.length;
    const handled = await handler({
      req: { method },
      url,
      readBody: (...args) => { calls.readBody.push(args); return Promise.resolve(body ?? {}); },
      sendJson: (json, status = 200) => { calls.sent.push({ json, status }); },
    });
    return {
      handled,
      sent: calls.sent.length - before,
      json: calls.sent.at(-1)?.json,
      status: calls.sent.at(-1)?.status,
    };
  };
  return { handler, calls, cfg, invoke };
}

test('personal routes: unknown path and wrong method return false with no readBody/sendJson side effects', async () => {
  const ui = personalHarness();
  for (const [method, target] of [
    ['GET', '/api/unknown'], ['POST', '/api/unknown'],
    ['POST', '/api/onboarding/status'], ['GET', '/api/onboarding/probe'], ['GET', '/api/onboarding/preset'],
    ['POST', '/api/brief/proactive'], ['GET', '/api/doc/extract'], ['GET', '/api/media/sanitize-image'],
    ['POST', '/api/voice/lite/status'], ['GET', '/api/voice/lite/preview'],
    ['GET', '/api/memory/facts'], ['GET', '/api/memory/personal/delete'],
  ]) {
    const result = await ui.invoke(method, target, {});
    assert.equal(result.handled, false, `${method} ${target}`);
    assert.equal(result.sent, 0, `${method} ${target} 不得调用 sendJson`);
  }
  assert.deepEqual(ui.calls.readBody, [], '未命中不得调用 readBody');
  assert.equal(ui.calls.writes.length, 0);
});

test('personal routes: GET /api/onboarding/status returns 200 with three presets and six checks', async () => {
  const ui = personalHarness();
  const result = await ui.invoke('GET', '/api/onboarding/status');
  assert.equal(result.handled, true);
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.presets.length, 3);
  assert.deepEqual(result.json.presets.map((item) => item.id), ['desktop-only', 'personal-plus-dm', 'full-companion']);
  assert.equal(result.json.summary.mode, 'reserved2');
  assert.equal(result.json.summary.dshReady, true);
  assert.equal(result.json.summary.snowlumaConnected, false);
  assert.equal(result.json.summary.checks.length, 6);
  assert.deepEqual(result.json.summary.checks.map((item) => item.id), ['dsh', 'storage', 'qq', 'pkm', 'calendar', 'mail']);
  assert.equal(ui.calls.readBody.length, 0, 'GET 不得读取请求体');
});

test('personal routes: POST /api/onboarding/probe dispatches pkm/calendar/mail and rejects unknown kind', async () => {
  const ui = personalHarness();
  const cal = await ui.invoke('POST', '/api/onboarding/probe', { kind: 'calendar', calendarKind: 'ics', url: 'https://127.0.0.1/feed.ics' });
  assert.equal(cal.handled, true);
  assert.equal(cal.status, 200);
  assert.equal(cal.json.ok, false);
  assert.equal(cal.json.code, 'calendar-url-private-host');

  const mail = await ui.invoke('POST', '/api/onboarding/probe', { kind: 'mail', allowedRecipients: '', dailyLimit: 10 });
  assert.equal(mail.handled, true);
  assert.equal(mail.status, 200);
  assert.equal(mail.json.code, 'mail-allowlist-empty');

  const pkm = await ui.invoke('POST', '/api/onboarding/probe', { kind: 'pkm', dirPath: 'relative/notes' });
  assert.equal(pkm.handled, true);
  assert.equal(pkm.status, 200);
  assert.equal(pkm.json.code, 'pkm-path-not-absolute');

  const bad = await ui.invoke('POST', '/api/onboarding/probe', { kind: 'shell' });
  assert.equal(bad.handled, true);
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { ok: false, code: 'probe-kind-invalid', message: '不支持的试检类型' });
});

test('personal routes: POST /api/onboarding/preset dry-runs by default without writing or mutating cfg', async () => {
  const ui = personalHarness();
  for (const body of [{ presetId: 'desktop-only' }, { presetId: 'desktop-only', dryRun: true }, { presetId: 'desktop-only', dryRun: 'false' }]) {
    const result = await ui.invoke('POST', '/api/onboarding/preset', body);
    assert.equal(result.handled, true);
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.dryRun, true);
    assert.equal(result.json.presetId, 'desktop-only');
    assert.equal(result.json.name, '仅桌面个人助理');
    assert.equal(result.json.changes.length, 12);
    assert.equal(result.json.cautions.length, 2);
  }
  assert.equal(ui.calls.writes.length, 0, '默认干跑不得写配置文件');
  assert.equal(ui.calls.resynced, null, '默认干跑不得触发排程重排');
  assert.equal(ui.cfg.simulation.reminders.enabled, false, '默认干跑不得修改内存 cfg');
  assert.equal(ui.cfg.simulation.lifeButler.enabled, false);
  assert.equal(ui.cfg.simulation.innerLife.enabled, true);
  assert.equal(ui.calls.logs.length, 0);

  const missing = await ui.invoke('POST', '/api/onboarding/preset', { presetId: 'not-a-preset' });
  assert.equal(missing.handled, true);
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.json, { ok: false, code: 'preset-not-found', error: '未知的预设场景' });
});

test('personal routes: POST /api/onboarding/preset writes only when dryRun === false', async () => {
  const ui = personalHarness({ __file: { version: 1, featureMarker: 'keep' } });
  const result = await ui.invoke('POST', '/api/onboarding/preset', { presetId: 'desktop-only', dryRun: false });
  assert.equal(result.handled, true);
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.dryRun, false);
  assert.equal(result.json.presetId, 'desktop-only');
  assert.equal(result.json.applied.length, 12);
  assert.equal(ui.calls.writes.length, 1);
  const { next, opts } = ui.calls.writes[0];
  assert.equal(opts.tag, 'onboarding');
  assert.equal(next.configVersion, 2);
  assert.equal(next.simulation.reminders.enabled, true);
  assert.equal(next.features.voice, false);
  assert.equal(next.simulation.innerLife.enabled, false);
  assert.equal(next.simulation.lifeButler.enabled, true);
  assert.equal(next.featureMarker, 'keep', '既有配置字段必须原样保留');
  assert.deepEqual(ui.calls.resynced, result.json.applied);
  assert.equal(ui.cfg.simulation.reminders.enabled, true, '内存 cfg 原地热更新');
  assert.equal(ui.cfg.features.voice, false);
  assert.equal(ui.cfg.simulation.lifeButler.enabled, true);
  assert.equal(ui.cfg.simulation.innerLife.enabled, false);
  assert.equal(ui.calls.logs.length, 1);
});

test('personal routes: GET /api/brief/proactive stays 200 even when every collector getter throws', async () => {
  const explode = () => { throw new Error('fixture-boom'); };
  const ui = personalHarness({
    __cfg: { ...baseCfg(), simulation: { commitments: { enabled: true } } },
    getOwnerCommitments: explode,
    getLifeButler: explode,
    getDb: explode,
    isNightQuietNow: explode,
  });
  const result = await ui.invoke('GET', '/api/brief/proactive');
  assert.equal(result.handled, true);
  assert.equal(result.status, 200, '子源抛错不得导致 500');
  assert.equal(result.json.ok, true);
  assert.equal(result.json.actionCards.length, 0);
  assert.equal(result.json.headline, '今日暂无待处理冲突或高优事项');
  assert.equal(result.json.quietActive, false);
  for (const key of ['agenda', 'commitments', 'mail', 'papers', 'pkm']) {
    const source = result.json.sources[key];
    assert.equal(source.enabled, false, key);
    assert.equal(source.status, 'unconfigured', key);
    assert.equal(typeof source.summary, 'string', key);
  }
  assert.equal(result.json.sources.commitments.overdueCount, 0);

  // 正常空数据：仍为 200 + 未开启源降级。
  const healthy = personalHarness();
  const normal = await healthy.invoke('GET', '/api/brief/proactive');
  assert.equal(normal.status, 200);
  assert.equal(normal.json.ok, true);
  assert.equal(normal.json.actionCards.length, 0);
});

test('personal routes: doc extract and image sanitize pass readBody exactly 3 MiB', async () => {
  const ui = personalHarness();
  const doc = await ui.invoke('POST', '/api/doc/extract', { name: 'plan.md', mime: 'text/markdown', text: '# 计划\n\n第一段正文。' });
  assert.equal(doc.handled, true);
  assert.equal(doc.status, 200);
  assert.equal(doc.json.ok, true);
  assert.equal(doc.json.kind, 'markdown');
  assert.equal(doc.json.sections.length, 1);
  assert.deepEqual(ui.calls.readBody[0], [3 * 1024 * 1024], '文档提取请求体上限必须恰为 3MiB');

  const blocked = await ui.invoke('POST', '/api/doc/extract', { name: 'leak.txt', text: 'sk-1234567890abcdef' });
  assert.equal(blocked.handled, true);
  assert.equal(blocked.status, 400);
  assert.equal(blocked.json.code, 'doc-sensitive-blocked');
  assert.deepEqual(ui.calls.readBody[1], [3 * 1024 * 1024]);

  const image = await ui.invoke('POST', '/api/media/sanitize-image', { dataBase64: '', mime: 'image/png' });
  assert.equal(image.handled, true);
  assert.equal(image.status, 400);
  assert.equal(image.json.ok, false);
  assert.equal(image.json.code, 'image-corrupt');
  assert.deepEqual(ui.calls.readBody[2], [3 * 1024 * 1024], '图片净化请求体上限必须恰为 3MiB');
  assert.equal(ui.calls.readBody.every((args) => args.length === 1 && args[0] === 3 * 1024 * 1024), true);
});

test('personal routes: voice lite status and preview wiring (empty 400, off engine 503)', async () => {
  const ui = personalHarness();
  const status = await ui.invoke('GET', '/api/voice/lite/status');
  assert.equal(status.handled, true);
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.zeroGpu, true);
  assert.equal(status.json.engine, 'auto');
  assert.equal(typeof status.json.enabled, 'boolean');
  assert.equal(typeof status.json.supportsOffline, 'boolean');
  assert.equal(status.json.enabled, process.platform === 'win32', '未配置 ONNX 时仅 Windows 默认可用 lite-sapi');
  assert.equal(ui.calls.readBody.length, 0);

  const empty = await ui.invoke('POST', '/api/voice/lite/preview', { text: '   ' });
  assert.equal(empty.handled, true);
  assert.equal(empty.status, 400);
  assert.equal(empty.json.ok, false);
  assert.equal(empty.json.code, 'tts-lite-empty');
  assert.equal(empty.json.fallback, 'text-only');
  assert.deepEqual(ui.calls.readBody[0], [], '轻量语音预览沿用默认 readBody 上限');

  const token = await ui.invoke('POST', '/api/voice/lite/preview', { text: '请朗读 sk-1234567890abcdef' });
  assert.equal(token.handled, true);
  assert.equal(token.status, 400);
  assert.equal(token.json.code, 'tts-lite-empty');
  assert.equal(JSON.stringify(token.json).includes('sk-1234567890'), false);

  // off 引擎：503 + tts-lite-disabled + text-only 降级；status 也反映 disabled。
  const off = personalHarness({ getProcessEnv: () => ({ WHALE_TTS_LITE_ENGINE: 'off' }) });
  const offStatus = await off.invoke('GET', '/api/voice/lite/status');
  assert.equal(offStatus.handled, true);
  assert.equal(offStatus.status, 200);
  assert.equal(offStatus.json.enabled, false);
  assert.equal(offStatus.json.engine, 'off');
  assert.equal(offStatus.json.activeBackend, null);
  const offPreview = await off.invoke('POST', '/api/voice/lite/preview', { text: '你好' });
  assert.equal(offPreview.handled, true);
  assert.equal(offPreview.status, 503);
  assert.equal(offPreview.json.ok, false);
  assert.equal(offPreview.json.code, 'tts-lite-disabled');
  assert.equal(offPreview.json.fallback, 'text-only');
  assert.match(offPreview.json.message, /轻量语音未启用/);
});

function fakeStore() {
  let seq = 0;
  const rows = [];
  return {
    rows,
    list({ scope = '', source = '', limit = 100 } = {}) {
      return rows
        .filter((row) => (!scope || row.scope === scope) && (!source || row.source === source))
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },
    stats() { return { total: rows.length }; },
    remember({ scope, ownerKey, topic, fact, source, confidence }) {
      const row = { id: ++seq, scope, ownerKey, topic, fact, source, weight: 1, confidence, lastSeenAt: 1000 + seq, expiresAt: null };
      rows.push(row);
      return row;
    },
    forget(id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

function memoryHarness({ store, personal } = {}) {
  const calls = { sent: [], bodies: 0, storeGets: 0 };
  const handler = createMemoryRouteHandler({
    getMemoryStore: () => { calls.storeGets += 1; return store ?? null; },
    listPersonalFacts: personal ?? ((limit = 50) => (store ? store.list({ scope: 'global', source: 'personal', limit }) : [])),
    personalMemorySource: 'personal',
  });
  const invoke = async (method, pathTarget, body) => {
    const url = new URL('http://127.0.0.1:0' + pathTarget);
    const before = calls.sent.length;
    const handled = await handler({
      req: { method },
      url,
      readBody: async () => { calls.bodies += 1; return body ?? {}; },
      sendJson: (json, status = 200) => { calls.sent.push({ json, status }); },
    });
    return { handled, sent: calls.sent.length - before, json: calls.sent.at(-1)?.json, status: calls.sent.at(-1)?.status };
  };
  return { handler, calls, invoke };
}

const MEMORY_ROUTES = [
  ['GET', '/api/memory/facts'],
  ['GET', '/api/memory/personal'],
  ['POST', '/api/memory/personal', { fact: 'x' }],
  ['POST', '/api/memory/personal/delete', { id: 1 }],
  ['POST', '/api/memory/personal/clear'],
];

test('memory routes: unknown path/method returns false without touching the store getter', async () => {
  const memory = memoryHarness({ store: fakeStore() });
  for (const [method, target] of [
    ['GET', '/api/unknown'], ['POST', '/api/memory/facts'], ['DELETE', '/api/memory/personal'],
    ['GET', '/api/memory/personal/delete'], ['GET', '/api/memory/personal/clear'], ['GET', '/api/memory/personal/extra'],
  ]) {
    const result = await memory.invoke(method, target, {});
    assert.equal(result.handled, false, `${method} ${target}`);
    assert.equal(result.sent, 0, `${method} ${target}`);
  }
  assert.equal(memory.calls.storeGets, 0, '未命中不得访问 memoryStore');
  assert.equal(memory.calls.bodies, 0, '未命中不得调用 readBody');
});

test('memory routes: null memoryStore makes all five routes return 503 长期记忆未启用', async () => {
  const memory = memoryHarness({ store: null });
  for (const [method, target, body] of MEMORY_ROUTES) {
    const result = await memory.invoke(method, target, body);
    assert.equal(result.handled, true, `${method} ${target}`);
    assert.equal(result.status, 503, `${method} ${target}`);
    assert.deepEqual(result.json, { ok: false, error: '长期记忆未启用' }, `${method} ${target}`);
    assert.equal(result.sent, 1, `${method} ${target}`);
  }
  assert.equal(memory.calls.bodies, 0, 'memoryStore 缺失时不应读取请求体');
});

test('memory routes: facts list filters by scope/source/query/limit and returns projected fields', async () => {
  const store = fakeStore();
  store.remember({ scope: 'global', ownerKey: null, topic: '偏好', fact: '喜欢手冲咖啡', source: 'personal', confidence: 0.9 });
  store.remember({ scope: 'global', ownerKey: null, topic: '工作', fact: '周五提交周报', source: 'personal', confidence: 0.8 });
  store.remember({ scope: 'group:9', ownerKey: null, topic: '群聊', fact: '咖啡话题讨论', source: 'chat', confidence: 0.5 });
  const memory = memoryHarness({ store });

  const all = await memory.invoke('GET', '/api/memory/facts');
  assert.equal(all.handled, true);
  assert.equal(all.status, 200);
  assert.equal(all.json.ok, true);
  assert.equal(all.json.facts.length, 3);
  assert.equal(all.json.total, 3);
  assert.deepEqual(all.json.stats, { total: 3 });
  assert.deepEqual(Object.keys(all.json.facts[0]).sort(), [
    'confidence', 'expiresAt', 'fact', 'id', 'lastSeenAt', 'ownerKey', 'scope', 'source', 'topic', 'weight',
  ]);

  const byQuery = await memory.invoke('GET', '/api/memory/facts?query=' + encodeURIComponent('咖啡'));
  assert.equal(byQuery.json.facts.length, 2);
  const byScope = await memory.invoke('GET', '/api/memory/facts?scope=global&source=personal');
  assert.equal(byScope.json.facts.length, 2);
  assert.equal(byScope.json.facts.every((fact) => fact.scope === 'global' && fact.source === 'personal'), true);
  const limited = await memory.invoke('GET', '/api/memory/facts?limit=1');
  assert.equal(limited.json.facts.length, 1);
  assert.equal(limited.json.total, 1, 'total 反映过滤并截断后的结果数');
  const capped = await memory.invoke('GET', '/api/memory/facts?limit=9999');
  assert.equal(capped.json.facts.length, 3, 'limit 上限 500 不影响小数据集');
  const none = await memory.invoke('GET', '/api/memory/facts?query=' + encodeURIComponent('不存在的关键词'));
  assert.deepEqual(none.json.facts, []);
  assert.equal(none.json.total, 0);
});

test('memory routes: personal list / add / delete / clear keep the original contract', async () => {
  const store = fakeStore();
  const memory = memoryHarness({ store });

  const emptyList = await memory.invoke('GET', '/api/memory/personal');
  assert.equal(emptyList.handled, true);
  assert.equal(emptyList.status, 200);
  assert.deepEqual(emptyList.json, { ok: true, facts: [], total: 0, stats: { total: 0 } });

  // 空内容 → 400，且不写入。
  for (const body of [{}, { fact: '' }, { fact: '   \n ' }]) {
    const bad = await memory.invoke('POST', '/api/memory/personal', body);
    assert.equal(bad.handled, true);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, error: 'fact 不能为空' });
  }
  assert.equal(store.rows.length, 0);

  // 正常写入：默认 topic=手动记录、source 来自 deps、confidence 0.9、scope=global/ownerKey=null。
  const added = await memory.invoke('POST', '/api/memory/personal', { fact: '喜欢喝乌龙茶' });
  assert.equal(added.handled, true);
  assert.equal(added.status, 200);
  assert.equal(added.json.ok, true);
  assert.equal(added.json.facts.length, 1);
  assert.equal(added.json.facts[0].fact, '喜欢喝乌龙茶');
  assert.equal(added.json.facts[0].topic, '手动记录');
  assert.equal(store.rows[0].scope, 'global');
  assert.equal(store.rows[0].ownerKey, null);
  assert.equal(store.rows[0].source, 'personal');
  assert.equal(store.rows[0].confidence, 0.9);
  assert.equal(store.rows[0].fact, '喜欢喝乌龙茶');

  const withTopic = await memory.invoke('POST', '/api/memory/personal', { fact: '每周五整理桌面', topic: ' 习惯 ' });
  assert.equal(withTopic.status, 200);
  assert.equal(withTopic.json.facts.length, 2);
  assert.equal(store.rows[1].topic, '习惯', 'topic 需 trim 后保存');

  const search = await memory.invoke('GET', '/api/memory/personal?query=' + encodeURIComponent('桌面'));
  assert.equal(search.status, 200);
  assert.equal(search.json.facts.length, 1);
  assert.equal(search.json.facts[0].fact, '每周五整理桌面');
  assert.deepEqual(Object.keys(search.json.facts[0]).sort(), ['confidence', 'fact', 'id', 'lastSeenAt', 'topic', 'weight']);
  const limited = await memory.invoke('GET', '/api/memory/personal?limit=1');
  assert.equal(limited.json.facts.length, 1);

  // 删除：非法 id → 400；合法 id → removed true/false。
  for (const body of [{}, { id: 'abc' }, { id: 'not-a-number' }]) {
    const bad = await memory.invoke('POST', '/api/memory/personal/delete', body);
    assert.equal(bad.handled, true);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, error: 'id 无效' });
  }
  // 原契约用 Number(body.id)：null → 0 属有限数，按「删除不存在的 0」返回 removed:false。
  const nullId = await memory.invoke('POST', '/api/memory/personal/delete', { id: null });
  assert.equal(nullId.status, 200);
  assert.equal(nullId.json.removed, false);
  const firstId = store.rows[0].id;
  const removed = await memory.invoke('POST', '/api/memory/personal/delete', { id: firstId });
  assert.equal(removed.handled, true);
  assert.equal(removed.status, 200);
  assert.equal(removed.json.ok, true);
  assert.equal(removed.json.removed, true);
  assert.equal(removed.json.facts.length, 1);
  const again = await memory.invoke('POST', '/api/memory/personal/delete', { id: firstId });
  assert.equal(again.json.removed, false);
  const numericString = await memory.invoke('POST', '/api/memory/personal/delete', { id: String(store.rows[0].id) });
  assert.equal(numericString.json.removed, true, '数字字符串 id 仍按 Number(id) 处理');

  // 清空：清掉全部个人记忆，返回 cleared 数量。
  store.remember({ scope: 'global', ownerKey: null, topic: '其他来源', fact: '非个人来源不应被清', source: 'chat', confidence: 0.5 });
  store.remember({ scope: 'global', ownerKey: null, topic: '偏好', fact: '第二条个人记忆', source: 'personal', confidence: 0.9 });
  const cleared = await memory.invoke('POST', '/api/memory/personal/clear');
  assert.equal(cleared.handled, true);
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json, { ok: true, cleared: 1, facts: [] });
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].source, 'chat', 'clear 只清个人来源，不影响其他来源');
});
