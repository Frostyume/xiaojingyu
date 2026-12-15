#!/usr/bin/env node
/** 生活分享（生活日常）红自测：间隔、场景加权/避重复、草稿不自动发、审批/拒绝、目标轮换、像素底图回避。
 * 不触网、不发真实 QQ：inner-life 用假 DSH 回合，发送只进内存数组。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DAY_MS,
  LIFE_SHARE_DEFAULTS,
  normalizeLifeShareConfig,
  lifeShareIntervalDays,
  nextLifeShareAt,
  pickLifeScene,
  resolveLifeShareLine,
  pickLifeShareTarget,
  normalizeLifeShareTarget,
  normalizePendingLifeShare,
  lifeShareTextSimilar,
  LIFE_SCENE_TEMPLATES,
  normalizeLifeShareLine,
  buildLifeShareDraft
} from '../runtime/persona/life-share.js';
import { pickPixelSticker, mergeRecentPixelBases, normalizeRecentPixelBases } from '../services/media/pixel-stickers.js';
import { ANIME_SCENE_STICKER_DIR, SCENE_STICKER_DIR, loadSceneStickers } from '../services/media/scene-stickers.js';
import { createInnerLife } from '../services/persona/inner-life.js';

test('red: 间隔落在 [minDays,maxDays] 天（旧逻辑没有这个作业，锚点先证明区间）', () => {
  const cfg = normalizeLifeShareConfig({ minDays: 1, maxDays: 7 });
  assert.equal(lifeShareIntervalDays(cfg, () => 0), 1);
  assert.equal(lifeShareIntervalDays(cfg, () => 0.999), 7);
  for (const r of [0, 0.1, 0.5, 0.999]) {
    const days = lifeShareIntervalDays(cfg, () => r);
    assert.ok(days >= 1 && days <= 7, `间隔 ${days} 天必须在 1–7 天内`);
  }
  assert.equal(nextLifeShareAt(1000, cfg, () => 0), 1000 + 1 * DAY_MS);
  // max 不得小于 min；非法值回落到默认区间
  assert.deepEqual(normalizeLifeShareConfig({ minDays: 5, maxDays: 2 }), { enabled: false, minDays: 5, maxDays: 5 });
  assert.equal(normalizeLifeShareConfig({ minDays: -3, maxDays: 200 }).maxDays, 30, 'max 上限 30 天');
  assert.equal(LIFE_SHARE_DEFAULTS.enabled, false, '开源默认关，开启后仍由审批闸拦住');
  assert.equal(normalizeLifeShareConfig({ enabled: true }).enabled, true);
});

test('场景加权：时段 + 兴趣提高权重，近期用过的场景先被排掉', () => {
  const catalog = [
    { scene: 'sunbathing', label: '晒太阳', tags: ['晒太阳'] },
    { scene: 'coding', label: '写代码', tags: ['代码'] }
  ];
  const noon = new Date(2026, 10, 23, 13, 0, 0).getTime();
  const picked = pickLifeScene({ now: noon, interests: ['晒太阳'], recentScenes: [], rng: () => 0.1, catalog });
  assert.equal(picked.scene, 'sunbathing', '兴趣+时段加权应压过另一场景');
  const noInterest = pickLifeScene({ now: noon, interests: [], recentScenes: [], rng: () => 0.1, catalog });
  assert.equal(noInterest.scene, 'sunbathing', '13 点在晒太阳时段内应加权');
  const avoided = pickLifeScene({ now: noon, interests: [], recentScenes: ['sunbathing'], rng: () => 0.1, catalog });
  assert.equal(avoided.scene, 'coding', '近期用过的场景应先被排掉');
  const allRecent = pickLifeScene({ now: noon, interests: [], recentScenes: ['sunbathing', 'coding'], rng: () => 0, catalog });
  assert.ok(allRecent && allRecent.scene, '全被排掉时放宽回全库，不能空');
});

test('文本兜底：模型不可用/无效时用场景模板句；近似重复会被换掉', () => {
  for (const [scene, templates] of Object.entries(LIFE_SCENE_TEMPLATES)) {
    for (const text of templates) {
      const line = normalizeLifeShareLine(text, 30);
      assert.ok(line, `${scene} 模板必须可用且 ≤30 字：${text}`);
      assert.ok(!/[。．.]$/.test(line), '模板不得留中文句号');
    }
  }
  const fallback = resolveLifeShareLine({ raw: '', scene: 'sunbathing', recentTexts: [], rng: () => 0 });
  assert.equal(fallback.source, 'template');
  assert.equal(fallback.text, LIFE_SCENE_TEMPLATES.sunbathing[0]);
  const overlong = resolveLifeShareLine({ raw: '这是一句故意写得非常非常长的生活分享句子用来测试超过三十字上限的情况', scene: 'sunbathing', recentTexts: [], rng: () => 0 });
  assert.equal(overlong.source, 'template', '超长必须退回模板，不能截断造半句');
  const first = LIFE_SCENE_TEMPLATES.sunbathing[0];
  const dup = resolveLifeShareLine({ raw: first, scene: 'sunbathing', recentTexts: [first], rng: () => 0 });
  assert.notEqual(dup.text, first, '与近期重复时不得重复使用');
  assert.ok(lifeShareTextSimilar('中午晒了会儿太阳，整个人暖乎乎的', '中午晒了会儿太阳整个人暖乎乎'), '近似句应判重');
});

test('目标轮换：空间与白名单群轮流，跳过上一个目标', () => {
  assert.equal(normalizeLifeShareTarget('group:123'), 'group:123');
  assert.equal(normalizeLifeShareTarget('123'), 'group:123');
  assert.equal(normalizeLifeShareTarget('private:1'), '');
  const one = pickLifeShareTarget({ groups: ['group:456'], qzone: true, cursor: 0, lastTarget: '' });
  assert.equal(one.target, 'qzone');
  const two = pickLifeShareTarget({ groups: ['group:456'], qzone: true, cursor: one.cursor, lastTarget: one.target });
  assert.equal(two.target, 'group:456');
  const three = pickLifeShareTarget({ groups: ['group:456'], qzone: true, cursor: two.cursor, lastTarget: two.target });
  assert.equal(three.target, 'qzone');
  const jump = pickLifeShareTarget({ groups: ['group:456', 'group:789'], qzone: true, cursor: 1, lastTarget: 'group:456' });
  assert.equal(jump.target, 'group:789', '上一个仍是目标时跳过它');
  assert.equal(pickLifeShareTarget({ groups: [], qzone: false }).target, '', '没有目标时返回空');
});

// ── inner-life 夹具：假 DSH 回合 + 内存发送记录 ──────────────────────────────
test('生活分享草稿冻结风格：非法/缺失风格回退像素', () => {
  const now = Date.now();
  const base = { text: '晒了会儿太阳', scene: 'sunbathing', target: 'group:456', now };
  assert.equal(buildLifeShareDraft({ ...base, style: 'anime' }).style, 'anime');
  assert.equal(buildLifeShareDraft(base).style, 'pixel');
  assert.equal(buildLifeShareDraft({ ...base, style: 'chibi' }).style, 'pixel');
  const pending = normalizePendingLifeShare({ ...buildLifeShareDraft(base), expiresAt: now + 3600000 });
  assert.equal(pending.style, 'pixel');
  assert.equal(normalizePendingLifeShare({ ...pending, style: 'unknown' }).style, 'pixel');
});

function makeInner(tmp, { output = '', cfgExtra = {}, deps = {} } = {}) {
  let innerRef = null;
  let currentOutput = output;
  const ownerMessages = [];
  const groupSends = [];
  const sceneSends = [];
  const contextNotes = [];
  const api = {
    events: { follow: () => {} },
    workspace: {
      create: async () => ({ result: { ok: true, value: { created: true, workspaceId: 'ws1' } } }),
      rename: async () => ({ result: { ok: true, value: {} } })
    },
    sessions: {
      create: async () => ({ result: { ok: true, value: { sessionId: 'sess1' } } }),
      prompt: async ({ sessionId }) => {
        const text = String(currentOutput ?? '');
        innerRef.handleEvent(sessionId, { type: 'turn/start', data: { turn: 't1' } });
        innerRef.handleEvent(sessionId, { type: 'assistant/message', data: { turn: 't1', message: { content: [{ type: 'text', text }] } } });
        innerRef.handleEvent(sessionId, { type: 'turn/end', data: { turn: 't1', reason: { kind: 'completed' } } });
        return { result: { ok: true } };
      }
    }
  };
  const cfg = {
    ownerQQ: 999,
    allow: { groups: ['456'], private: ['999'] },
    features: { qzone: false },
    simulation: {
      agentPreset: 'standard',
      nightQuiet: { enabled: false },
      sceneSticker: { enabled: true },
      lifeShare: { enabled: true, minDays: 1, maxDays: 7 },
      innerLife: { enabled: true, qzone: { enabled: false }, groupShare: { enabled: true, maxPerDay: 20, minGapMs: 0, idleMs: 0 } },
      ...(cfgExtra.simulation || {})
    },
    ...(cfgExtra.top || {})
  };
  const inner = createInnerLife({
    cfg,
    api,
    stateDir: tmp,
    log: () => {},
    sendToQQ: async (key, msg) => { groupSends.push({ key, msg: String(msg) }); return true; },
    onebotSend: async (kind, id, msg) => { ownerMessages.push({ kind, id, msg: String(msg) }); return { message_id: '101' }; },
    sendSceneSticker: async (key, text, opts) => { sceneSends.push({ key, text, scene: opts?.scene, style: opts?.style, sceneFile: opts?.sceneFile }); return true; },
    lastSendSucceeded: () => true,
    getSimulationState: () => ({ recentMessages: [], unread: [], lastIncomingAt: 0 }),
    isSessionAllowedInCurrentMode: () => true,
    ensureChatModel: async () => 'applied',
    resolvePresetName: () => 'standard',
    unwrap: (r) => r.result.value,
    getRoleText: () => '',
    getRoleName: () => '小鲸鱼',
    isDshReady: () => true,
    getMode: () => 'simulation',
    isPaused: () => false,
    mdToPlain: (t) => String(t ?? ''),
    appendActivity: () => {},
    imageLibrary: null,
    collectImageStickers: async () => {},
    relationshipStore: null,
    listChatTargets: () => ({ groups: [{ key: 'group:456', name: '测试群' }], privates: [] }),
    noteSelfSent: (key, text) => { contextNotes.push({ key, text }); },
    ...deps
  });
  innerRef = inner;
  return { inner, cfg, ownerMessages, groupSends, sceneSends, contextNotes, setOutput: (value) => { currentOutput = value; } };
}

function writePending(tmp, overrides = {}) {
  const now = Date.now();
  const draft = {
    text: '中午晒了会儿太阳，整个人暖乎乎的',
    scene: 'sunbathing',
    sceneLabel: '晒太阳',
    sceneFile: 'scene-sunbathing-01.png',
    target: 'group:456',
    createdAt: now,
    expiresAt: now + 3600 * 1000,
    ...(overrides.target === 'qzone' && { previewVisibility: 4, messageId: '101' }),
    ...overrides
  };
  fs.writeFileSync(path.join(tmp, 'inner-life.json'), JSON.stringify({ pendingLifeShare: draft }));
  return draft;
}

test('生成后不自动发送：草稿含 text+scene+target，等主人这句批准（红）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  const line = '今天过得慢慢悠悠的，没什么大事也挺好';
  const h = makeInner(tmp, { output: line });
  try {
    const result = await h.inner.runJob('lifeShare', { force: true });
    assert.equal(result.status, 'pending-approval', '生成后应是待审状态，不能直接发');
    assert.ok(result.text && result.scene && result.target, '草稿必须包含 text/scene/target');
    assert.equal(h.groupSends.length, 0, '未批准前绝不能发到群里');
    assert.equal(h.sceneSends.filter((item) => item.key.startsWith('group:')).length, 0, '未批准前不能发群贴纸');
    const state = h.inner.getState();
    assert.ok(state.pendingLifeShare, '待审草稿应落盘');
    assert.equal(state.pendingLifeShare.text, line);
    assert.ok(state.pendingLifeShare.scene);
    assert.equal(state.pendingLifeShare.target, 'group:456');
    assert.ok(state.pendingLifeShare.sceneFile, '草稿要记下对应的场景贴纸');
    const notice = h.ownerMessages.map((m) => m.msg).join('\n');
    assert.match(notice, /生活分享草稿/, '必须私聊主人告知有草稿');
    assert.match(notice, /发生活/, '必须告诉主人怎么同意');
    assert.match(notice, /不发生活/, '必须告诉主人怎么拒绝');
    assert.match(notice, /测试群/, '目标要说清是哪个群');
    assert.equal(h.sceneSends[0]?.key, 'private:999', '贴纸先作为预览发给主人');
    assert.equal(h.sceneSends[0]?.scene, state.pendingLifeShare.scene);
  } finally {
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('二次元草稿：预览与批准群发都使用生成时冻结的风格', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-anime-'));
  const h = makeInner(tmp, { output: '晒了会儿太阳，整个人暖乎乎的' });
  try {
    h.cfg.simulation.sceneSticker.style = 'anime';
    const result = await h.inner.runJob('lifeShare', { force: true });
    assert.equal(result.status, 'pending-approval');
    assert.equal(result.style, 'anime');
    assert.ok(result.scene);
    const pending = h.inner.getState().pendingLifeShare;
    assert.equal(pending.style, 'anime');
    assert.ok(pending.sceneFile.startsWith('anime-'));
    assert.equal(h.sceneSends[0]?.style, 'anime');
    assert.match(pending.sceneDigest, /^[0-9a-f]{64}$/);
    assert.equal(h.sceneSends[0].sceneFile, pending.sceneFile);

    h.cfg.simulation.sceneSticker.style = 'pixel';
    await h.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true });
    const groupSticker = h.sceneSends.find((item) => item.key === 'group:456');
    assert.equal(groupSticker?.sceneFile, pending.sceneFile);
    assert.equal(groupSticker?.style, 'anime', '批准时热切换不能串库');
    assert.equal(h.groupSends.length, 1);
  } finally {
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('模型不可用/无效时退回场景模板，仍然是待审草稿', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  const overlong = '这一句故意写得很长很长很长超过三十个字的上限以便测试模板兜底是否生效';
  const h = makeInner(tmp, { output: overlong });
  try {
    const result = await h.inner.runJob('lifeShare', { force: true });
    assert.equal(result.status, 'pending-approval');
    assert.ok(result.text && result.text.length <= 30, '模板兜底也要 ≤30 字');
    assert.notEqual(result.text, overlong, '超长模型输出不能直接拿来用');
    assert.equal(h.groupSends.length, 0);
  } finally {
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('批准 → 发到目标群：文字 + 指定场景贴纸 + 入上下文', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  const h = makeInner(tmp);
  try {
    const draft = writePending(tmp);
    const handled = await h.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true });
    assert.equal(handled, true);
    assert.equal(h.groupSends.length, 1);
    assert.equal(h.groupSends[0].key, 'group:456');
    assert.equal(h.groupSends[0].msg, draft.text);
    assert.equal(h.sceneSends.filter((item) => item.key === 'group:456').length, 1, '同群要发对应场景贴纸');
    assert.equal(h.sceneSends.find((item) => item.key === 'group:456').scene, 'sunbathing');
    assert.equal(h.contextNotes.length, 1, '发出去的话要写回会话上下文');
    const state = h.inner.getState();
    assert.equal(state.pendingLifeShare, null, '批准后草稿清空');
    assert.equal(state.lifeShare.recent.at(-1).status, 'sent');
    assert.ok(state.next.lifeShare > Date.now(), '成功发送后要重排下一次 1–7 天后的排期');
    const done = h.ownerMessages.map((m) => m.msg).join('\n');
    assert.match(done, /已发到/);
  } finally {
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('拒绝 → 丢弃，不发送；过期草稿也不发送', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  const h = makeInner(tmp);
  try {
    const draft = writePending(tmp);
    const handled = await h.inner.handleOwnerCommand('不发生活', { kind: 'private', isOwner: true });
    assert.equal(handled, true);
    assert.equal(h.groupSends.length, 0, '拒绝后绝不能发送');
    const state = h.inner.getState();
    assert.equal(state.pendingLifeShare, null);
    assert.equal(state.lifeShare.recent.at(-1).status, 'rejected');
    assert.ok(state.next.lifeShare > Date.now());
    assert.equal(draft.text, '中午晒了会儿太阳，整个人暖乎乎的');
  } finally {
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('过期草稿：runJob 丢弃不再发；主人再批准也只会告知已过期', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  const expired = { createdAt: Date.now() - 3 * 3600 * 1000, expiresAt: Date.now() - 2 * 3600 * 1000 };
  writePending(tmp, expired);
  const h = makeInner(tmp);
  try {
    await h.inner.runJob('lifeShare', { force: true });
    const state = h.inner.getState();
    assert.equal(state.pendingLifeShare, null, '过期草稿必须清掉');
    assert.equal(h.groupSends.length, 0, '过期草稿不得被发送');
  } finally {
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  writePending(tmp2, expired);
  const h2 = makeInner(tmp2);
  try {
    const handled = await h2.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true });
    assert.equal(handled, true);
    assert.equal(h2.groupSends.length, 0);
    assert.match(h2.ownerMessages.map((m) => m.msg).join('\n'), /过期/);
    assert.equal(h2.inner.getState().pendingLifeShare, null);
  } finally {
    h2.inner.stop();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('批准目标为空间 → 发一条带场景配图的说说（网关只在内存里响应）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-'));
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body ?? '{}')) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: 'ok', retcode: 0, data: { tid: '123456789' } })
    };
  };
  const h = makeInner(tmp);
  // 空间目标需要顶层 features.qzone 与 innerLife.qzone 同时可用（运行期直接读 cfg）。
  h.cfg.features.qzone = true;
  h.cfg.simulation.innerLife.qzone.enabled = true;
  try {
    writePending(tmp, { target: 'qzone', text: '晒了会儿太阳，整个人暖乎乎的' });
    const handled = await h.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true });
    assert.equal(handled, true);
    assert.equal(calls.length, 1, '应向 SnowLuma 发一次 send_qzone_msg');
    assert.match(calls[0].url, /send_qzone_msg$/);
    assert.equal(calls[0].body.content, '晒了会儿太阳，整个人暖乎乎的');
    assert.ok(Array.isArray(calls[0].body.images) && calls[0].body.images[0].startsWith('base64://'), '说说要带场景贴纸配图');
    // base64 必须是库内 PNG（scene-sunbathing-01.png）
    const png = Buffer.from(calls[0].body.images[0].slice('base64://'.length), 'base64');
    assert.equal(png.subarray(0, 4).toString('hex'), '89504e47', '配图应是 PNG');
    assert.match(h.ownerMessages.map((m) => m.msg).join('\n'), /已发空间/);
    const state = h.inner.getState();
    assert.equal(state.pendingLifeShare, null);
    assert.equal(state.lifeShare.recent.at(-1).status, 'sent');
    assert.equal(state.lifeShare.lastTarget, 'qzone');
  } finally {
    globalThis.fetch = originalFetch;
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('二次元空间分享：配图使用草稿冻结风格的精确资产字节', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-qzone-anime-'));
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body ?? '{}')) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', retcode: 0, data: { tid: '123456789' } }) };
  };
  const h = makeInner(tmp);
  h.cfg.features.qzone = true;
  h.cfg.simulation.innerLife.qzone.enabled = true;
  try {
    writePending(tmp, {
      target: 'qzone', style: 'anime', sceneFile: 'anime-scene-sunbathing-01.png',
      text: '晒了会儿太阳，整个人暖乎乎的'
    });
    h.cfg.simulation.sceneSticker.style = 'pixel';
    assert.equal(await h.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true }), true);
    assert.equal(calls.length, 1);
    const png = Buffer.from(calls[0].body.images[0].slice('base64://'.length), 'base64');
    assert.ok(png.equals(fs.readFileSync(path.join(ANIME_SCENE_STICKER_DIR, 'anime-scene-sunbathing-01.png'))));
  } finally {
    globalThis.fetch = originalFetch;
    h.inner.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('空间配图白名单：跨库文件与路径穿越都不进入 images', async () => {
  assert.ok(fs.existsSync(path.join(SCENE_STICKER_DIR, 'scene-sunbathing-01.png')));
  assert.ok(loadSceneStickers('pixel').some((entry) => entry.file === 'scene-sunbathing-01.png'));
  const originalFetch = globalThis.fetch;
  try {
    for (const sceneFile of ['scene-sunbathing-01.png', '../anime-scene-sunbathing-01.png', 'not-listed.png']) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-share-qzone-safe-'));
      const calls = [];
      globalThis.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body ?? '{}')) });
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', retcode: 0, data: { tid: '123456789' } }) };
      };
      const h = makeInner(tmp);
      h.cfg.features.qzone = true;
      h.cfg.simulation.innerLife.qzone.enabled = true;
      try {
        writePending(tmp, { target: 'qzone', style: 'anime', sceneFile });
        assert.equal(await h.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true }), true);
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].body.images || [], [], `${sceneFile} 不得作为空间配图`);
      } finally {
        h.inner.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('控制台可见：配置/卡片/FIELD_META/控制台面板/实时页/审批接口都登记', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const read = (rel) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
  const example = JSON.parse(read('config.example.json'));
  assert.ok(example.simulation.lifeShare, 'config.example.json 要有 lifeShare 默认值');
  assert.equal(example.simulation.lifeShare.enabled, false, '开源默认关');
  const fc = read('runtime/control/feature-control.js');
  assert.match(fc, /id: 'lifeShare'[\s\S]*configKey: 'simulation\.lifeShare\.enabled'/, '功能控制台要登记卡片');
  const schema = read('runtime/kernel/config-schema.js');
  for (const key of ['simulation.lifeShare.enabled', 'simulation.lifeShare.minDays', 'simulation.lifeShare.maxDays']) {
    assert.ok(schema.includes(`'${key}'`), `FIELD_META 要登记 ${key}`);
  }
  const deck = read('web/deck.html');
  assert.match(deck, /data-feature-panel="lifeShare"/, '控制台要有生活分享面板');
  assert.match(deck, /\/api\/inner-life\/life-share/, '控制台审批要走管理接口');
  const live = read('web/live.html');
  assert.match(live, /生活分享/, '实时页要展示生活分享状态');
  const bridge = read('app/whale.js');
  assert.match(bridge, /'\/api\/inner-life\/life-share'/, '桥接要暴露审批接口');
  assert.match(bridge, /pendingLifeShare/, '实时/内容快照要暴露待审草稿');
  assert.match(bridge, /normalizeLifeShareConfig/, '桥接配置默认值要与核心归一化一致');
});

test('像素贴纸：挑图避开最近用过的底图，最近列表推进且去重', () => {
  const all = pickPixelSticker('idle', () => 0, null, []);
  assert.ok(all?.base);
  const avoid = [all.base];
  const next = pickPixelSticker('idle', () => 0, null, avoid);
  assert.ok(next, '有替代底图时必须还能挑出来');
  assert.notEqual(next.base, all.base, '不能连续挑同一个底图');
  let recent = [];
  for (const base of ['a.png', 'b.png', 'c.png', 'd.png']) recent = mergeRecentPixelBases(recent, base, 3);
  assert.deepEqual(recent, ['b.png', 'c.png', 'd.png'], '只保留最近 3 个');
  recent = mergeRecentPixelBases(recent, 'c.png', 3);
  assert.deepEqual(recent, ['b.png', 'd.png', 'c.png'], '重复出现时移到末尾而不是留两份');
  assert.deepEqual(normalizeRecentPixelBases(['x.png', '', 'x.png', 'y.png'], 3), ['x.png', 'y.png']);
});

test('two overlapping approvals cannot repost a draft, and a changed image cannot publish', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-approval-'));
  const h = makeInner(tmp);
  try {
    const approve = () => h.inner.handleOwnerCommand('发生活', { kind: 'private', isOwner: true });
    writePending(tmp, { sceneDigest: '0'.repeat(64) });
    await approve();
    assert.equal(h.groupSends.length, 0);
    writePending(tmp);
    await Promise.all([approve(), approve()]);
    assert.equal(h.groupSends.length, 1);
  } finally { h.inner.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

function approvalFixture(t, deps = {}, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-approval-bound-'));
  const h = makeInner(tmp, { ...options, deps });
  t.after(() => { h.inner.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });
  return { ...h, tmp, decide: (text = '发生活') => h.inner.handleOwnerCommand(text, { kind: 'private', isOwner: true }) };
}

test('life approval: uncertain send survives reload, expiry, ordinary approval and cancellation without resending', async t => {
  let attempts = 0;
  const deps = { sendToQQ: async () => { attempts++; return false; } };
  const h = approvalFixture(t, deps);
  writePending(h.tmp);
  await h.decide();
  const second = makeInner(h.tmp, { deps });
  t.after(() => second.inner.stop());
  const act = text => second.inner.handleOwnerCommand(text, { kind: 'private', isOwner: true });
  await act('发生活');
  assert.equal(attempts, 1);
  await act('不发生活');
  const file = path.join(h.tmp, 'inner-life.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(raw.pendingLifeShare?.delivery?.id);
  raw.pendingLifeShare.createdAt = Date.now() - 5000;
  raw.pendingLifeShare.expiresAt = Date.now() - 1000;
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal((await second.inner.runJob('lifeShare', { force: true })).status, 'delivery-unconfirmed');
  assert.ok(second.inner.getState().pendingLifeShare?.delivery);
  assert.equal(attempts, 1);
  assert.equal(second.inner.getState().lifeShare.lastSentAt, 0);
  assert.match(second.ownerMessages.at(-1).msg, /核对/);
});

test('life approval: disabling, pausing or revoking the destination after preview blocks delivery', async t => {
  for (const change of ['disabled','paused','mode','target','sticker','inner']) {
    const h = approvalFixture(t, { isPaused: () => change === 'paused', getMode: () => change === 'mode' ? 'chat' : 'simulation' });
    writePending(h.tmp);
    if (change === 'disabled') h.cfg.simulation.lifeShare.enabled = false;
    if (change === 'inner') h.cfg.simulation.innerLife.enabled = false;
    if (change === 'target') h.cfg.allow.groups = [];
    if (change === 'sticker') h.cfg.simulation.sceneSticker.enabled = false;
    await h.decide();
    assert.equal(h.groupSends.length, 0, change);
    assert.equal(h.sceneSends.length, 0, change);
    assert.ok(h.inner.getState().pendingLifeShare);
  }
});

test('life approval: a late group receipt cannot clear or mark a replacement draft', async t => {
  let start, release;
  const entered = new Promise(resolve => { start = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const h = approvalFixture(t, { sendToQQ: async () => { start(); await wait; return true; } });
  const orig = writePending(h.tmp);
  const posting = h.decide();
  assert.ok(await Promise.race([entered.then(() => true), posting.then(() => false)]),
    'life approval finished before reaching transport');
  const busy = h.inner.isBusy();
  const replacement = writePending(h.tmp, { createdAt: orig.createdAt, text: '今天买了一小束花' });
  release();
  await posting;
  assert.equal(h.inner.getState().pendingLifeShare?.text, replacement.text);
  assert.equal(h.inner.getState().lifeShare.lastSentAt, 0);
  assert.equal(h.sceneSends.length, 0);
  assert.equal(busy, true);
  assert.equal(h.inner.isBusy(), false);
});

test('life approval: invalid image metadata cannot silently become an unchecked legacy image', async t => {
  const h = approvalFixture(t);
  writePending(h.tmp, { sceneDigest: 'broken' });
  await h.decide();
  assert.equal(h.groupSends.length, 0);
  assert.equal(h.sceneSends.length, 0);
});

test('life approval: a missing Qzone receipt cannot be counted as posted or publish twice', async t => {
  const h = approvalFixture(t);
  h.cfg.features.qzone = true;
  h.cfg.simulation.innerLife.qzone.enabled = true;
  const real = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async url => {
    assert.match(String(url), /send_qzone_msg$/);
    posts++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', retcode: 0, data: {} }) };
  };
  try {
    writePending(h.tmp, { target: 'qzone' });
    await h.decide();
    await h.decide();
    assert.equal(posts, 1);
    assert.equal(h.inner.getState().counts.qzone, 0);
    assert.ok(h.inner.getState().pendingLifeShare?.delivery);
    assert.doesNotMatch(h.ownerMessages.map(m => m.msg).join(' '), /已发空间/);
  } finally { globalThis.fetch = real; }
});

test('life approval: console binds even same-time replacements and distinguishes text-only receipt', async t => {
  const h = approvalFixture(t, { sendSceneSticker: async () => false });
  const orig = writePending(h.tmp);
  const review = () => h.inner.getLifeShareReview(h.inner.getState().pendingLifeShare);
  const first = review().draftId;
  writePending(h.tmp, { createdAt: orig.createdAt, expiresAt: orig.expiresAt, text: '今天换了一本书' });
  for (const action of ['cancel','approve','reviewed']) {
    assert.equal((await h.inner.reviewLifeShare(action, first)).status, 'draft-changed');
  }
  const current = review().draftId;
  assert.equal((await h.inner.reviewLifeShare('reviewed', current)).ok, false);
  assert.equal(h.groupSends.length, 0);
  const outcome = await h.inner.reviewLifeShare('approve', current);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.partial, true);
  assert.match(outcome.message, /贴纸未确认/);
  assert.equal(h.inner.getState().lifeShare.recent.at(-1).status, 'text-only');
  assert.equal((await h.inner.reviewLifeShare('approve', current)).ok, false);
  assert.equal(h.groupSends.length, 1);
});

test('life approval: uncertainty can only be retired against the current hold, without booking a success', async t => {
  let calls = 0;
  const h = approvalFixture(t, { sendToQQ: async () => { calls++; throw Error('deadline'); } });
  writePending(h.tmp);
  const review = () => h.inner.getLifeShareReview(h.inner.getState().pendingLifeShare);
  const before = review().draftId;
  assert.equal((await h.inner.reviewLifeShare('approve', before)).status, 'delivery-unconfirmed');
  assert.equal(review().deliveryPending, true);
  assert.equal((await h.inner.reviewLifeShare('reviewed', before)).ok, false);
  const held = review().draftId;
  assert.equal((await h.inner.reviewLifeShare('cancel', held)).ok, false);
  assert.equal((await h.inner.reviewLifeShare('reviewed', held)).status, 'reviewed');
  assert.equal(h.inner.getState().pendingLifeShare, null);
  assert.equal(h.inner.getState().lifeShare.lastSentAt, 0);
  assert.equal(h.inner.getState().lifeShare.recent.at(-1).status, 'reviewed');
  assert.equal(calls, 1);
});

test('life approval: missing text preview receipt cancels the draft, pending preview cannot publish', async t => {
  let pending, result;
  const h = approvalFixture(t, { onebotSend: async () => {
    if (pending) return null;
    pending = h.inner.getLifeShareReview(h.inner.getState().pendingLifeShare);
    result = await h.inner.reviewLifeShare('approve', pending.draftId);
    return {};
  } });
  assert.equal((await h.inner.runJob('lifeShare', { force: true })).status, 'preview-failed');
  assert.equal(pending.previewPending, true);
  assert.equal(result?.status, 'preview-pending');
  assert.equal(h.groupSends.length, 0);
  assert.equal(h.inner.getState().pendingLifeShare, null);
});

test('life approval: a different share finishing later preserves the uncertain life delivery', async t => {
  let attempts = 0;
  const h = approvalFixture(t, { sendToQQ: async (key, text) => {
    if (text !== 'ordinary') { attempts++; return false; }
    await h.decide();
    return true;
  } });
  h.cfg.simulation.shareModules = { natural: { enabled: false } };
  const file = path.join(h.tmp, 'inner-life.json');
  h.cfg.features.share = true;
  h.cfg.features.shareModule = true;
  const pendingLifeShare = writePending(h.tmp);
  const pendingShare = { expiresAt: Date.now() + 60000, target: 'group:456', text: 'ordinary' };
  fs.writeFileSync(file, JSON.stringify({ pendingLifeShare, pendingShare }));
  await h.decide('发分享');
  assert.equal(attempts, 1);
  const state = h.inner.getState();
  assert.equal(state.pendingShare, null);
  assert.equal(state.counts.groupShare, 1);
  assert.ok(state.pendingLifeShare?.delivery?.id);
  await h.decide();
  assert.equal(attempts, 1);
});

test('life approval: no receipt cannot borrow the last successful send for that target', async t => {
  const h = approvalFixture(t, { sendToQQ: async () => undefined, lastSendSucceeded: () => true });
  writePending(h.tmp);
  await h.decide();
  assert.equal(h.sceneSends.length, 0);
  assert.ok(h.inner.getState().pendingLifeShare?.delivery);
});

test('life approval: unrelated numbers, invalid IDs, contradictory responses and timeouts stay unconfirmed', async t => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  for (const body of [
    { status: 'ok', data: { owner: '12345678' } },
    { status: 'ok', data: { tid: 0 } },
    { status: 'ok', data: { tid: {} } },
    { status: 'ok', code: 12, data: { tid: 'abc' } },
    { data: { tid: 'abc' } },
    null
  ]) {
    const h = approvalFixture(t);
    h.cfg.features.qzone = true;
    h.cfg.simulation.innerLife.qzone.enabled = true;
    const calls = [];
    globalThis.fetch = async url => {
      calls.push(String(url).split('/').pop());
      if (!body) throw new Error('timeout');
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    writePending(h.tmp, { target: 'qzone' });
    await h.decide();
    await h.decide();
    assert.deepEqual(calls, ['send_qzone_msg']);
    assert.equal(h.inner.getState().counts.qzone, 0);
    assert.ok(h.inner.getState().pendingLifeShare?.delivery);
  }
});

test('life approval: damaged delivery evidence blocks publication and broken JSON cannot be silently overwritten', async t => {
  const h = approvalFixture(t);
  writePending(h.tmp, { delivery: null });
  await h.decide();
  assert.deepEqual(h.inner.getState().pendingLifeShare.delivery, { invalid: true });
  const file = path.join(h.tmp, 'inner-life.json');
  fs.writeFileSync(file, '{"pendingLifeShare":');
  assert.equal((await h.inner.reviewLifeShare('approve', 'a'.repeat(64))).status, 'state-error');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"pendingLifeShare":');
  assert.equal(h.groupSends.length, 0);
});

test('life approval: rendered controls bind to the selected draft and preserve failure and partial messages', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const page = fs.readFileSync(path.join(root, 'web', 'deck.html'), 'utf8').replace(/\r\n/g, '\n');
  const start = page.indexOf('    const lsDraft = ls.pending;');
  const end = page.indexOf('\n\n', start);
  const click = page.indexOf("document.getElementById('lifeShareDraft')?.addEventListener('click'");
  const stop = page.indexOf('\n});', click);
  assert.ok(start > 0 && end > start && click > end && stop > click);
  const render = new Function('ls', 'document', 'esc', 'contentTime', page.slice(start, end));
  const bind = new Function('document', 'api', 'confirm', 'refreshContent', 'setTimeout', page.slice(click, stop + 4));
  let handler, allow = false, result;
  const sent = [];
  const panel = { addEventListener: (key, fn) => { assert.equal(key, 'click'); handler = fn; } };
  const message = {};
  const doc = { getElementById: id => id === 'lifeShareDraft' ? panel : message };
  bind(doc, async (url, method, data) => { sent.push({ url, method, data }); return result; }, () => allow, () => {}, () => {});
  const show = flags => {
    render({ pending: { draftId: 'c'.repeat(64), ...flags } }, doc, String, String);
    return [...panel.innerHTML.matchAll(/data-lifeshare-action="(\w+)" data-draft-id="([a-f0-9]+)"/g)]
      .map(([, lifeshareAction, draftId]) => ({ lifeshareAction, draftId }));
  };
  const dispatch = dataset => handler({ target: { closest: () => ({ dataset }) } });
  const held = show({ deliveryPending: true });
  assert.deepEqual(held.map(b => b.lifeshareAction), ['reviewed']);
  await dispatch(held[0]);
  assert.equal(sent.length, 0);
  assert.deepEqual(show({ previewPending: true }).map(b => b.lifeshareAction), ['cancel']);
  const available = show({});
  assert.deepEqual(available.map(b => b.lifeshareAction), ['approve', 'cancel']);
  allow = true;
  result = { ok: false, error: '待核对' };
  await dispatch(available[0]);
  assert.equal(message.textContent, '待核对');
  assert.deepEqual(sent[0], { url: '/api/inner-life/life-share', method: 'POST',
    data: { action: 'approve', draftId: 'c'.repeat(64) } });
  result = { ok: true, message: '文字已发，贴纸未确认' };
  await dispatch(available[0]);
  assert.equal(message.textContent, result.message);
  result = { ok: true, message: '已关闭核对记录' };
  await dispatch(held[0]);
  assert.equal(sent.at(-1).data.action, 'reviewed');
});

test('life approval: storage failure before dispatch stops delivery, after dispatch retains the hold on disk', async t => {
  for (const failAt of [1, 2]) {
    const h = approvalFixture(t);
    writePending(h.tmp);
    const draft = h.inner.getState().pendingLifeShare;
    const id = h.inner.getLifeShareReview(draft).draftId;
    const dest = path.join(h.tmp, 'inner-life.json');
    const real = fs.renameSync;
    let writes = 0;
    let result;
    try {
      fs.renameSync = (from, to) => {
        if (to === dest && ++writes === failAt) throw Object.assign(new Error('test disk full'), { code: 'ENOSPC' });
        return real(from, to);
      };
      result = await h.inner.reviewLifeShare('approve', id);
    } finally { fs.renameSync = real; }
    assert.equal(writes, failAt);
    assert.equal(result.ok, false);
    assert.equal(result.status, failAt === 1 ? 'state-error' : 'delivery-unconfirmed');
    assert.equal(h.groupSends.length, failAt - 1);
    const persisted = JSON.parse(fs.readFileSync(dest, 'utf8')).pendingLifeShare;
    assert.equal(Boolean(persisted.delivery?.id), failAt === 2);
    if (failAt === 2) {
      await h.decide();
      assert.equal(h.groupSends.length, 1);
      assert.equal(h.inner.getState().lifeShare.lastSentAt, 0);
    }
  }
});

function contentFixture(t, deps = {}) {
  const h = approvalFixture(t, deps);
  h.cfg.features.qzone = true;
  h.cfg.features.shareModule = true;
  h.cfg.features.share = true;
  h.cfg.simulation.innerLife.qzone.enabled = true;
  h.cfg.simulation.shareModules = { natural: { enabled: false } };
  const file = path.join(h.tmp, 'inner-life.json');
  const now = Date.now();
  const draft = { text: 'a test draft', createdAt: now, expiresAt: now + 3600000 };
  const group = { ...draft, target: 'group:456' };
  const save = data => fs.writeFileSync(file, JSON.stringify(data));
  save({ pendingShare: group, pendingDraft: draft });
  const view = kind => h.inner.getContentReview(kind, h.inner.getState()[kind === 'share' ? 'pendingShare' : 'pendingDraft']);
  const decide = (kind, action = 'approve', id = view(kind).draftId) => h.inner.reviewContentDraft(kind, action, id);
  return { ...h, draft, group, save, view, decideContent: decide };
}

function editedPostFixture(t, sendPreview) {
  const sent = [], previews = [];
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /send_qzone_msg$/);
    sent.push(JSON.parse(options.body));
    return { ok: true, text: async () => JSON.stringify({ status: 'ok', data: { tid: 'fixture-post' } }) };
  };
  const h = contentFixture(t, {
    onebotSend: async (_kind, _id, msg) => {
      if (!msg.includes('revised post')) return { message_id: '123' };
      previews.push(msg);
      return sendPreview();
    }
  });
  h.cfg.simulation.innerLife.qzone.visibility = 4;
  h.setOutput('revised post');
  h.save({ pendingDraft: { ...h.draft, messageId: '100' } });
  const waitUntil = async check => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(check(), 'offline edit did not reach its checkpoint');
  };
  return { ...h, sent, previews, waitUntil, finish: () => waitUntil(() => !h.inner.isBusy()) };
}

for (const receipt of [null, {}, { message_id: 0 }]) {
  test('approval preview: a lost edit receipt cannot authorize a post, even across reload ' + JSON.stringify(receipt), async t => {
    const h = editedPostFixture(t, () => receipt);
    await h.decide('帮我改短一点');
    await h.finish();
    assert.equal(h.previews.length, 1);
    const saved = h.inner.getState();
    const fresh = contentFixture(t);
    fresh.save(saved);
    await fresh.decide('发说说');
    assert.equal(h.sent.length, 0, 'private approval sent a revision without a confirmed preview');
    assert.equal(fresh.view('qzone').previewPending, true);
    assert.equal((await fresh.decideContent('qzone')).status, 'preview-pending');
    assert.equal((await fresh.decideContent('qzone', 'cancel')).status, 'rejected');
    assert.equal(fresh.inner.getState().pendingDraft, null);
    assert.equal(h.sent.length, 0);
  });
}

test('approval preview: old, in-flight and confirmed edits are distinct, only the last may publish', async t => {
  let release;
  const receipt = new Promise(resolve => { release = resolve; });
  const h = editedPostFixture(t, () => receipt);
  const oldId = h.view('qzone').draftId;
  await h.decide('帮我改短一点');
  await h.waitUntil(() => h.previews.length === 1);
  const inFlight = h.view('qzone');
  try {
    assert.equal((await h.decideContent('qzone', 'approve', oldId)).status, 'draft-changed');
    assert.equal((await h.decideContent('qzone')).status, 'preview-pending');
    await h.decide('发说说');
    assert.equal(h.sent.length, 0);
  } finally {
    release({ message_id: '-230' });
    await h.finish();
  }
  assert.match(h.previews[0], /好友可见/);
  assert.equal(h.inner.getState().pendingDraft.messageId, '-230');
  assert.equal((await h.decideContent('qzone', 'approve', inFlight.draftId)).status, 'draft-changed');
  assert.equal((await h.decideContent('qzone')).status, 'posted');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].content, 'revised post');
  assert.equal(h.sent[0].ugc_right, 4);
});

test('approval preview: a later successful preview cannot revive a cancelled or replaced draft', async t => {
  for (const replace of [false, true]) {
    let release;
    const receipt = new Promise(resolve => { release = resolve; });
    const h = editedPostFixture(t, () => receipt);
    await h.decide('帮我改短一点');
    await h.waitUntil(() => h.previews.length === 1);
    if (replace) h.save({ pendingDraft: { ...h.draft, text: 'other post' } });
    else assert.equal((await h.decideContent('qzone', 'cancel')).ok, true);
    release({ message_id: 400 });
    await h.finish();
    assert.equal(h.inner.getState().pendingDraft?.text, replace ? 'other post' : undefined);
    assert.equal(h.sent.length, 0);
  }
});

test('approval preview: a wider Qzone audience needs a new decision after a private preview', async t => {
  const h = editedPostFixture(t, () => ({ message_id: '410' }));
  await h.decide('帮我改短一点');
  await h.finish();
  const oldId = h.view('qzone').draftId;
  h.cfg.simulation.innerLife.qzone.visibility = 1;
  await h.decide('发说说');
  assert.equal(h.sent.length, 0);
  assert.equal((await h.decideContent('qzone', 'approve', oldId)).status, 'draft-changed');
  assert.equal(h.view('qzone').visibilityLabel, '所有人可见');
  assert.equal((await h.decideContent('qzone')).status, 'posted');
  assert.equal(h.sent[0].ugc_right, 1);
});

test('approval preview: re-open the exact saved revision without a second model turn or a new expiry', async t => {
  let ack = null;
  const h = editedPostFixture(t, () => ack);
  await h.decide('帮我改短一点');
  await h.finish();
  const before = h.inner.getState().pendingDraft;
  h.setOutput('unrequested generation');
  ack = { messageId: '704' };
  await h.decide('重看说说草稿');
  await h.finish();
  const after = h.inner.getState().pendingDraft;
  assert.equal(h.previews.length, 2);
  assert.equal(after.text, 'revised post');
  assert.equal(after.expiresAt, before.expiresAt);
  assert.equal(after.messageId, '704');
  await h.inner.handleOwnerCommand('发说说', { kind: 'private', isOwner: true, replyToId: '100' });
  assert.equal(h.sent.length, 0);
  await h.inner.handleOwnerCommand('发说说', { kind: 'private', isOwner: true, replyToId: '704' });
  assert.equal(h.sent.length, 1);
});

test('approval preview: a matching id cannot authorize changed text from an older private preview', async t => {
  const h = editedPostFixture(t, () => ({ message_id: '320' }));
  await h.decide('帮我改短一点');
  await h.finish();
  const before = h.inner.getState().pendingDraft;
  h.save({ pendingDraft: { ...before, text: 'different text' } });
  await h.decide('发说说');
  assert.equal(h.sent.length, 0);
  await h.decide('不发说说');
  assert.equal(h.inner.getState().pendingDraft, null);
});

test('approval preview: a life post carries its actual audience through generation, stale clicks and reload', async t => {
  const real = globalThis.fetch, posts = [];
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (_url, options) => {
    posts.push(JSON.parse(options.body));
    return { ok: true, text: async () => JSON.stringify({ status: 'ok', data: { tid: 'fixture-life' } }) };
  };
  const h = approvalFixture(t, { listChatTargets: () => ({ groups: [] }) });
  h.cfg.features.qzone = true;
  h.cfg.simulation.innerLife.qzone = { enabled: true, visibility: 4 };
  assert.equal((await h.inner.runJob('lifeShare', { force: true })).status, 'pending-approval');
  const draft = h.inner.getState().pendingLifeShare;
  assert.equal(draft.target, 'qzone');
  const original = h.inner.getLifeShareReview(draft);
  h.cfg.simulation.innerLife.qzone.visibility = 1;
  await h.decide('发生活');
  assert.equal(posts.length, 0);
  assert.equal((await h.inner.reviewLifeShare('approve', original.draftId)).status, 'draft-changed');
  assert.match(h.ownerMessages[0].msg, /好友可见/);
  const current = h.inner.getLifeShareReview(h.inner.getState().pendingLifeShare);
  assert.equal(current.visibilityLabel, '所有人可见');
  assert.equal((await h.inner.reviewLifeShare('approve', current.draftId)).status, 'posted');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].ugc_right, 1);
});

test('approval preview: ambiguous shorthand leaves both current drafts untouched and the quote selects one', async t => {
  const h = contentFixture(t);
  const save = () => h.save({ pendingDraft: { ...h.draft, messageId: '312' }, pendingShare: { ...h.group, messageId: '313' } });
  save();
  await h.decide('不发');
  assert.ok(h.inner.getState().pendingDraft);
  assert.ok(h.inner.getState().pendingShare);
  await h.inner.handleOwnerCommand('不发', { kind: 'private', isOwner: true, replyToId: '313' });
  assert.equal(h.inner.getState().pendingShare, null);
  assert.ok(h.inner.getState().pendingDraft);
  await h.inner.handleOwnerCommand('不发', { kind: 'private', isOwner: true, replyToId: '312' });
  assert.equal(h.inner.getState().pendingDraft, null);
  assert.equal(h.groupSends.length, 0);
});

test('approval preview: legacy life posts need explicit review of the current audience', async t => {
  const real = globalThis.fetch;
  let writes = 0;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async () => { writes++; throw new Error('unexpected publication'); };
  const h = approvalFixture(t);
  h.cfg.features.qzone = true;
  h.cfg.simulation.innerLife.qzone = { enabled: true, visibility: 1 };
  writePending(h.tmp, { target: 'qzone', previewVisibility: undefined, messageId: undefined });
  await h.decide('发生活');
  assert.equal(writes, 0);
  assert.equal(h.inner.getLifeShareReview(h.inner.getState().pendingLifeShare).visibilityLabel, '所有人可见');
  assert.equal(h.inner.getState().pendingLifeShare.delivery, undefined);
  await h.decide('不发生活');
  assert.equal(h.inner.getState().pendingLifeShare, null);
});

test('content approval: same timestamp replacement and wrong draft type both reject, also on cancellation', async t => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('unexpected transport'); };
  t.after(() => { globalThis.fetch = real; });
  const h = contentFixture(t);
  const shareId = h.view('share').draftId;
  const qzoneId = h.view('qzone').draftId;
  assert.notEqual(shareId, qzoneId);
  h.save({ pendingShare: { ...h.group, text: 'new group text' }, pendingDraft: { ...h.draft, imageRef: 'changed' } });
  for (const action of ['approve', 'cancel']) {
    assert.equal((await h.decideContent('share', action, shareId)).status, 'draft-changed');
    assert.equal((await h.decideContent('qzone', action, qzoneId)).status, 'draft-changed');
    assert.equal((await h.decideContent('qzone', action, h.view('share').draftId)).status, 'draft-changed');
  }
  h.save({ pendingShare: h.group });
  assert.equal((await h.decideContent('qzone', 'approve', qzoneId)).status, 'no-draft');
  assert.equal(h.groupSends.length, 0);
  assert.ok(h.inner.getState().pendingShare);
});

test('content approval: unconfirmed group send survives simultaneous clicks, expiry, reload and cancellation', async t => {
  let sends = 0;
  const deps = { sendToQQ: async () => { sends++; return false; } };
  const h = contentFixture(t, deps);
  const outcomes = await Promise.all([h.decideContent('share'), h.decideContent('share')]);
  assert.equal(sends, 1);
  assert.ok(outcomes.every(r => !r.ok));
  const state = h.inner.getState();
  assert.ok(state.pendingShare.delivery?.id);
  assert.equal(state.counts.groupShare, 0);
  state.pendingShare.expiresAt = Date.now() - 1;
  h.save(state);
  const second = makeInner(h.tmp, { deps });
  t.after(() => second.inner.stop());
  for (const command of ['发分享','不发分享']) await second.inner.handleOwnerCommand(command, { kind: 'private', isOwner: true });
  assert.equal(sends, 1);
  assert.equal(h.view('share').deliveryPending, true);
  assert.equal((await h.decideContent('share','reviewed')).status, 'reviewed');
  assert.equal(h.inner.getState().pendingShare, null);
  assert.ok(h.inner.getState().pendingDraft);
});

test('content approval: expiry, disable, dry run and target removal never claim delivery', async t => {
  const h = contentFixture(t);
  h.cfg.simulation.innerLife.dryRun = true;
  assert.equal((await h.decideContent('share')).status, 'dryRun');
  h.cfg.simulation.innerLife.dryRun = false;
  h.cfg.features.qzone = false;
  assert.equal((await h.decideContent('qzone')).status, 'disabled');
  h.cfg.allow.groups = [];
  assert.equal((await h.decideContent('share')).status, 'not-allowed');
  assert.equal(h.view('share').deliveryPending, false);
  h.save({ pendingShare: { ...h.group, expiresAt: Date.now() - 1 } });
  assert.equal((await h.decideContent('share')).status, 'expired');
  assert.equal(h.groupSends.length, 0);
  assert.equal(h.inner.getState().pendingShare, null);
});

test('content approval: Qzone needs a real post id before booking approval and never repeats an uncertain post', async t => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  for (const ok of [false, true]) {
    const h = contentFixture(t);
    let calls = 0;
    globalThis.fetch = async url => {
      calls++;
      assert.match(String(url), /send_qzone_msg$/);
      return { ok: true, text: async () => JSON.stringify({ status: 'ok', data: ok ? { tid: 'test-id' } : {} }) };
    };
    const result = await h.decideContent('qzone');
    assert.equal(result.ok, ok);
    assert.equal(result.status, ok ? 'posted' : 'delivery-unconfirmed');
    await h.decide('发说说');
    assert.equal(calls, 1);
    const state = h.inner.getState();
    assert.equal(state.counts.qzone, Number(ok));
    assert.equal(state.qzone.approvedCount, Number(ok));
    assert.equal(Boolean(state.pendingDraft?.delivery), !ok);
    assert.equal(h.groupSends.length, 0);
  }
});

test('content approval: a changed Qzone image or a legacy image with no digest needs fresh approval', async t => {
  const { createHash } = await import('node:crypto');
  let dest;
  const h = contentFixture(t, { imageLibrary: {
    enabled: () => true, find: () => ({ name: 'fixture.png' }), pathFor: () => dest
  } });
  dest = path.join(h.tmp, 'fixture.png');
  const first = Buffer.from('mock one');
  const digest = createHash('sha256').update(first).digest('hex');
  const imageDraft = { ...h.draft, imageName: 'fixture.png', imageRef: 'fixture' };
  let calls = 0;
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url, options) => {
    calls++;
    assert.deepEqual(JSON.parse(options.body).images, ['base64://' + first.toString('base64')]);
    return { ok: true, text: async () => JSON.stringify({ status: 'ok', data: { tid: 'test-image' } }) };
  };
  fs.writeFileSync(dest, first);
  h.save({ pendingDraft: imageDraft });
  assert.equal((await h.decideContent('qzone')).status, 'asset-changed');
  h.save({ pendingDraft: { ...imageDraft, imageDigest: digest } });
  fs.writeFileSync(dest, 'replaced');
  assert.equal((await h.decideContent('qzone')).status, 'asset-changed');
  assert.equal(calls, 0);
  fs.writeFileSync(dest, first);
  assert.equal((await h.decideContent('qzone')).status, 'posted');
  assert.equal(calls, 1);
});

test('content approval: a late group send must preserve both a replacement and an outstanding Qzone draft', async t => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const receipt = new Promise(resolve => { release = resolve; });
  const h = contentFixture(t, { sendToQQ: async () => { entered(); await receipt; return true; } });
  const pending = h.decideContent('share');
  assert.ok(await Promise.race([started.then(() => true), pending.then(() => false)]),
    'group approval finished before reaching transport');
  const busy = h.inner.isBusy();
  const state = h.inner.getState();
  assert.ok(state.pendingShare.delivery.id);
  state.pendingShare = { ...h.group, text: 'replacement' };
  h.save(state);
  release();
  const status = await pending;
  assert.equal(busy, true);
  assert.equal(status.ok, false);
  assert.equal(h.inner.isBusy(), false);
  assert.equal(h.inner.getState().pendingShare.text, 'replacement');
  assert.ok(h.inner.getState().pendingDraft);
  assert.equal(h.sceneSends.length, 0);
});

test('content approval: console binds both target types to their own controls and shows a held state', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const page = fs.readFileSync(path.join(root, 'web', 'deck.html'), 'utf8').replace(/\r\n/g, '\n');
  const start = page.indexOf('    function contentReviewButtons(');
  const end = page.indexOf('    const sharePending = sh.pendingShare;', start);
  assert.ok(start > 0 && end > start);
  const render = new Function('esc', page.slice(start, end) + '\nreturn contentReviewButtons;')(String);
  for (const kind of ['share', 'qzone']) {
    const draftId = 'd'.repeat(64);
    const label = 'submit';
    const held = render(kind, { draftId, deliveryPending: true }, label);
    assert.ok(held.includes('data-' + kind + '-action="reviewed"'));
    assert.ok(!held.includes('action="approve"') && !held.includes('action="cancel"'));
    if (kind === 'qzone') {
      const preview = render(kind, { draftId, previewPending: true }, label);
      assert.ok(preview.includes('action="cancel"') && !preview.includes('action="approve"'));
      assert.match(preview, /重看说说草稿/);
    }
    const normal = render(kind, { draftId }, label);
    assert.ok(normal.includes('data-' + kind + '-action="approve" data-draft-id="' + draftId + '"'));
    const click = page.indexOf("document.getElementById('" + kind + "Draft')?.addEventListener('click'");
    const stop = page.indexOf('\n});', click);
    assert.ok(click > end && stop > click);
    const bind = new Function('document', 'api', 'confirm', 'refreshContent', 'setTimeout', page.slice(click, stop + 4));
    let handler, sent;
    const panel = { addEventListener: (_, fn) => { handler = fn; } };
    const doc = { getElementById: () => panel };
    bind(doc, async (url, method, data) => { sent = { url, method, data }; return { ok: false, error: '待核对' }; }, () => true, () => {}, () => {});
    await handler({ target: { closest: () => ({ dataset: { [kind + 'Action']: 'approve', draftId } }) } });
    assert.deepEqual(sent, { url: '/api/inner-life/' + kind, method: 'POST', data: { action: 'approve', draftId } });
    assert.equal(panel.textContent, '待核对');
  }
});
