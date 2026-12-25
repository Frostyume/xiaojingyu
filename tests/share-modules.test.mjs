import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createInnerLife } from '../services/persona/inner-life.js';
import assert from 'node:assert/strict';
import {
  normalizeShareConfig,
  normalizeShareModule,
  engineFacets,
  hasEngineFacets,
  facetRuntime,
  pickShareFacet,
  validateShareOutput,
  verificationPending,
  moduleDayTarget,
  inWindowAt,
  recentShareUrls,
  urlAlreadyShared,
  SHARE_LIMITS_DEFAULTS
} from '../runtime/share/share-modules.js';
import {
  localDayKey,
  loadShareState,
  groupBudgetCheck,
  shareQuotaView,
  recordGroupSend,
  recordModuleSend,
  migrateAiTipsState,
  setVerification,
  globalBudgetCheck,
  recordGlobalSend,
  nextGlobalWindowAt
} from '../runtime/share/share-state.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const at = (h, m = 0) => new Date(2026, 9, 29, h, m, 0, 0).getTime();

test('模块规范化：目标、facet、默认值', () => {
  const module = normalizeShareModule({
    label: 'S16',
    template: 'news',
    targets: 'group:1',
    facets: [
      { id: 'news', template: 'news', weight: 2 },
      { id: 'fun', template: 'fun', weight: 1, trigger: { windowStartHour: 10, windowEndHour: 21 } }
    ]
  }, 's16');
  assert.equal(module.id, 's16');
  assert.deepEqual(module.targets, ['group:1']);
  assert.equal(module.facets.length, 2);
  assert.equal(module.facets[0].weight, 2);
  assert.equal(module.facets[1].trigger.windowStartHour, 10);
  assert.equal(module.delivery.mode, 'approval');
  assert.equal(module.verification.status, 'pending');
});

test('配置表与加权抽样：窗口/上限/facet 权重', () => {
  const cfg = normalizeShareConfig({
    modules: {
      s16: {
        template: 'news',
        targets: ['group:1'],
        facets: [
          { id: 'news', template: 'news', weight: 2, trigger: { type: 'schedule', windowStartHour: 8, windowEndHour: 22 } },
          { id: 'fun', template: 'fun', weight: 1, trigger: { type: 'schedule', windowStartHour: 10, windowEndHour: 21 }, limits: { maxPerDay: 1 } }
        ]
      }
    }
  });
  const module = cfg.modules.s16;
  assert.equal(cfg.enabled, true);
  const state = { facets: {} };
  const facet = pickShareFacet(module, state, at(9), () => 0.1);
  assert.equal(facet.id, 'news');
  assert.equal(pickShareFacet(module, state, at(7), () => 0.1), null);
  state.facets = { fun: { day: localDayKey(at(9)), count: 1, lastAt: 0 } };
  assert.equal(pickShareFacet(module, state, at(11), () => 0.99).id, 'news');
});

test('输出校验：知识/金融/资讯/趣闻', () => {
  const knowledge = normalizeShareModule({ template: 'knowledge', content: { minChars: 20, maxChars: 300 } }, 'k');
  const ok = validateShareOutput('knowledge', {
    title: '协同过滤：推荐为什么越刷越准',
    techName: '协同过滤',
    text: '协同过滤会记录点击和停留，再找相似的人爱看什么，所以推荐越刷越像你。'.repeat(2),
    terms: [{ name: '相似度', plain: '两个人爱看的东西有多像' }, { name: '行为表', plain: '谁看过什么的记录' }]
  }, knowledge, knowledge.facets[0]);
  assert.equal(ok.ok, true);
  const missingTerm = validateShareOutput('knowledge', { title: 'x', techName: '协同过滤', text: '协同过滤'.repeat(20), terms: [] }, knowledge, knowledge.facets[0]);
  assert.equal(missingTerm.error, 'missing-terms');

  const finance = normalizeShareModule({ template: 'finance', content: { minChars: 20, maxChars: 300 } }, 'f');
  const fin = validateShareOutput('finance', {
    title: '利率：钱的价格',
    techName: '利率',
    text: '利率可以理解成借钱的价格。'.repeat(8),
    terms: [{ name: '利率', plain: '借钱的价格' }, { name: '复利', plain: '利息也生利息' }],
    riskNote: '以上只是常识科普，不构成投资建议。'
  }, finance, finance.facets[0]);
  assert.equal(fin.ok, true);
  assert.equal(validateShareOutput('finance', { title: 'x', text: '钱'.repeat(200), terms: [{ name: 'a', plain: 'b' }, { name: 'c', plain: 'd' }] }, finance, finance.facets[0]).error, 'missing-risk-note');

  const news = normalizeShareModule({ template: 'news' }, 'n');
  assert.equal(validateShareOutput('news', { title: '赛果', text: '比赛结束。'.repeat(10), time: '10 月 29 日 20:00', sourceUrl: 'https://example.com/a' }, news, news.facets[0]).ok, true);
  assert.equal(validateShareOutput('news', { title: '赛果', text: '比赛结束。'.repeat(10), time: '', sourceUrl: 'https://example.com/a' }, news, news.facets[0]).error, 'missing-time');

  const fun = normalizeShareModule({ template: 'fun' }, 'fun');
  assert.equal(validateShareOutput('fun', { text: '今天看到一个特别离谱的猫，居然会自己开冰箱。' }, fun, fun.facets[0]).ok, true);
});

test('技术词兜底：历史正文不再误报 tech-name-not-in-text', () => {
  const module = normalizeShareModule({ template: 'knowledge' }, 'llm_tips');
  const samples = [
    '问一件很具体的事，它答得又快又稳，连细枝末节都给你，可一查，压根没这回事。这就是为什么大模型会一本正经胡说，因为它说话求的是顺，不是准。这里有两个词得说清：自信语气是它答什么都笃定，输出里没有“不确定”这个挡箭牌；知识边界是它不清楚自己哪里不会，也没法在回答之前先翻一遍书。具体做法是它顺着眼前那几句话往下接，接得越顺越像真的。不过这毛病多出在冷门、具体的事上，多问一句出处，常能看出虚实。',
    '在手机上打一句话，它就能顺着说下去一大段，看着像很懂行。这背后就是大家说的大模型，简单说，它是个从海量文字里学出来的接话能手。这里有两个词得说清：参数是它学到的那些数值，像一本越记越厚的笔记；训练是拿海量文字反复练，让它学会每个位置接下来最可能是什么字。具体做法是先大量读、再一个字一个字往下接，所以看着像在琢磨，其实一直在猜。不过它没真去查过资料，碰上冷门、具体的事就可能说岔，写得长也不代表全对。'
  ];
  for (const text of samples) {
    const result = validateShareOutput('knowledge', {
      title: '大模型科普',
      techName: 'Transformer',
      text,
      terms: [{ name: '参数', plain: '学到的数值' }, { name: '训练', plain: '反复练' }]
    }, module, module.facets[0]);
    assert.notEqual(result.error, 'tech-name-not-in-text');
  }
});

test('技术词兜底：命中任一技术词即通过，没有技术词仍失败', () => {
  const module = normalizeShareModule({ template: 'knowledge' }, 'llm_tips');
  const hit = validateShareOutput('knowledge', {
    title: '大模型为什么会接话',
    techName: 'Transformer',
    text: '大模型会顺着上下文往下接话，所以听起来很自然。'.repeat(8),
    terms: [{ name: '上下文', plain: '前面说过的话' }, { name: '接话', plain: '顺着往下猜' }]
  }, module, module.facets[0]);
  assert.equal(hit.ok, true);
  const miss = validateShareOutput('knowledge', {
    title: '今天去公园',
    techName: 'Transformer',
    text: '今天天气不错，我们去公园散步，看到很多花开了。'.repeat(10),
    terms: [{ name: '散步', plain: '慢慢走' }, { name: '花', plain: '开了的花' }]
  }, module, module.facets[0]);
  assert.equal(miss.error, 'tech-name-not-in-text');
});

test('技术词兜底：模块或 facet 的 content.techTerms 生效', () => {
  const output = {
    title: '它是个会接话的大本子',
    techName: 'Transformer',
    text: '大本子只会顺着前一句往下接，像鹦鹉学舌一样复述，并不真懂意思。'.repeat(6),
    terms: [{ name: '复述', plain: '照着再说一遍' }, { name: '接话', plain: '顺着往下猜' }]
  };
  const plain = normalizeShareModule({ template: 'knowledge' }, 'llm_tips');
  assert.equal(validateShareOutput('knowledge', output, plain, plain.facets[0]).error, 'tech-name-not-in-text');
  const moduleLevel = normalizeShareModule({ template: 'knowledge', content: { techTerms: ['鹦鹉学舌'] } }, 'llm_tips');
  assert.equal(validateShareOutput('knowledge', output, moduleLevel, moduleLevel.facets[0]).ok, true);
  const facetLevel = normalizeShareModule({ template: 'knowledge', facets: [{ content: { techTerms: ['鹦鹉学舌'] } }] }, 'llm_tips');
  assert.equal(validateShareOutput('knowledge', output, facetLevel, facetLevel.facets[0]).ok, true);
});

test('验证状态：必须明确通过', () => {
  const module = normalizeShareModule({ template: 'fun' }, 'f');
  assert.equal(verificationPending(module, { verification: { status: 'pending' } }), true);
  assert.equal(verificationPending(module, { verification: { status: 'approved' } }), false);
});

test('每日目标与时间窗', () => {
  assert.equal(moduleDayTarget({ limits: { minPerDay: 2, maxPerDay: 5 } }, () => 0), 2);
  assert.equal(moduleDayTarget({ limits: { minPerDay: 2, maxPerDay: 5 } }, () => 0.99), 5);
  assert.equal(inWindowAt(at(9), 9, 22), true);
  assert.equal(inWindowAt(at(22), 9, 22), false);
  assert.equal(inWindowAt(at(23), 22, 6), true);
});

test('群级预算：每日/每小时/间隔', () => {
  const now = at(10);
  const state = { groups: {}, modules: {} };
  const limits = { perGroupPerDay: 2, perGroupPerHour: 3, crossModuleGapMs: 15 * 60000 };
  assert.equal(groupBudgetCheck(state, 'group:1', now, limits).ok, true);
  recordGroupSend(state, 'group:1', now);
  assert.equal(groupBudgetCheck(state, 'group:1', now + 1000, limits).reason, 'group-gap');
  assert.equal(groupBudgetCheck(state, 'group:1', now + 16 * 60000, { ...limits, perGroupPerHour: 1 }).reason, 'group-hourly-limit');
  recordGroupSend(state, 'group:1', now + 61 * 60000);
  assert.equal(groupBudgetCheck(state, 'group:1', now + 61 * 60000, limits).reason, 'group-daily-limit');
});

test('状态落盘与旧 ai-tips 迁移', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-state-'));
  const file = path.join(dir, 'share-modules.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, groups: {}, modules: { ai_tips: { day: '2000-01-01', sentToday: 4 } } }));
  const state = loadShareState(file, { now: at(10), moduleIds: ['ai_tips'] });
  assert.equal(state.modules.ai_tips.sentToday, 0);
  assert.equal(state.modules.ai_tips.verification.status, 'pending');
  const migrated = migrateAiTipsState({ day: localDayKey(at(10)), sentToday: 2, history: [{ title: 't', text: 'x' }] }, { now: at(10), nextAt: at(12) });
  assert.equal(migrated.sentToday, 2);
  assert.equal(migrated.history.length, 1);
  assert.equal(migrated.verification.status, 'approved');
  assert.equal(migrated.nextAt, at(12));
  state.modules.ai_tips = migrated;
  setVerification(state, 'ai_tips', 'pending');
  assert.equal(state.modules.ai_tips.verification.status, 'pending');
  // pending / 迁移标记必须原样保留，否则草稿会在下一次读盘时丢失。
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    groups: {},
    modules: { finance: { day: localDayKey(at(10)), pending: { title: '复利' }, _migrated: true, _verificationSet: true, verification: { status: 'pending' } } }
  }));
  const again = loadShareState(file, { now: at(10), moduleIds: ['finance'] });
  assert.equal(again.modules.finance.pending.title, '复利');
  assert.equal(again.modules.finance._migrated, true);
  assert.equal(again.modules.finance._verificationSet, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('模块记账：facet 计数与历史', () => {
  const state = { groups: {}, modules: { s16: { day: localDayKey(at(10)), sentToday: 0, facets: { news: { day: localDayKey(at(10)), count: 0, lastAt: 0 } }, history: [], stats: { sent: 0 } } } };
  recordModuleSend(state, 's16', 'news', at(10), { title: '赛果', text: 'x', links: [] });
  assert.equal(state.modules.s16.sentToday, 1);
  assert.equal(state.modules.s16.facets.news.count, 1);
  assert.equal(state.modules.s16.history[0].title, '赛果');
});

test('运行时隔离：legacy facet 不参与引擎调度，避免同一期发两次', () => {
  const module = normalizeShareModule({
    template: 'news',
    runtime: 'legacy-s16',
    targets: ['group:1'],
    facets: [
      { id: 'news', template: 'news', runtime: 'legacy-s16', trigger: { type: 'feed-event' } },
      { id: 'fun', template: 'fun', runtime: 'engine', trigger: { type: 'schedule', windowStartHour: 10, windowEndHour: 21 }, limits: { maxPerDay: 1 } }
    ]
  }, 's16');
  assert.equal(facetRuntime(module.facets[0], module), 'legacy-s16');
  assert.equal(facetRuntime(module.facets[1], module), 'engine');
  const engineList = engineFacets(module);
  assert.deepEqual(engineList.map((f) => f.id), ['fun']);
  assert.equal(hasEngineFacets(module), true);
  // 任何时间都不会抽到 legacy news
  for (const hour of [10, 12, 18, 20]) {
    const facet = pickShareFacet(module, { facets: {} }, at(hour), () => 0.5);
    assert.equal(facet?.id, 'fun');
  }
  // 只有 legacy facet 的模块整体不进引擎
  const legacyOnly = normalizeShareModule({ template: 'fun', runtime: 'legacy-curiosity', facets: [{ id: 'default', template: 'fun', runtime: 'legacy-curiosity' }] }, 'life_fun');
  assert.equal(hasEngineFacets(legacyOnly), false);
  assert.equal(pickShareFacet(legacyOnly, { facets: {} }, at(12)), null);
});

test('跨模块链接去重：同一期只发一次', () => {
  const history = [
    { sourceUrl: 'https://news.example.com/a?x=1#frag' },
    { links: [{ url: 'https://b.example.com/v/2/' }] }
  ];
  const urls = recentShareUrls(history);
  assert.equal(urlAlreadyShared('https://news.example.com/a?x=1', urls), true);
  assert.equal(urlAlreadyShared('https://b.example.com/v/2', urls), true);
  assert.equal(urlAlreadyShared('https://new.example.com/z', urls), false);
  assert.equal(urlAlreadyShared('', urls), false);
});

test('模块记账保留 url/source，供跨期去重与 UI 使用', () => {
  const state = { groups: {}, modules: { s16: { day: localDayKey(at(10)), sentToday: 0, facets: {}, history: [], stats: { sent: 0 } } } };
  recordModuleSend(state, 's16', 'fun', at(10), { text: 'x', url: 'https://a.example.com/1', source: 's16', links: [] });
  assert.equal(state.modules.s16.history[0].url, 'https://a.example.com/1');
  assert.equal(state.modules.s16.history[0].source, 's16');
});

const nextDayAt = (h, m = 0) => new Date(2026, 9, 30, h, m, 0, 0).getTime();
const globalState = (day = at(8)) => ({ daily: { day: localDayKey(day), sent: 0, windows: {} } });

test('全局总闸默认值：每天 2 条，上午/下午各 1 条', () => {
  assert.equal(SHARE_LIMITS_DEFAULTS.globalMaxPerDay, 2);
  const cfg = normalizeShareConfig({});
  assert.equal(cfg.limits.globalMaxPerDay, 2);
  assert.deepEqual(cfg.limits.windows, [{ start: 7, end: 12 }, { start: 12, end: 21 }]);
  const custom = normalizeShareConfig({ limits: { globalMaxPerDay: 99, windows: [{ start: 9, end: 11 }] } });
  assert.equal(custom.limits.globalMaxPerDay, 10);
  assert.deepEqual(custom.limits.windows, [{ start: 9, end: 11 }]);
  assert.deepEqual(normalizeShareConfig({ limits: { windows: [{ start: 12, end: 12 }] } }).limits.windows, [{ start: 7, end: 12 }, { start: 12, end: 21 }]);
});

test('全局总闸：窗口外不发，窗口内放行', () => {
  const limits = normalizeShareConfig({}).limits;
  const state = globalState();
  const early = globalBudgetCheck(state, at(6), limits);
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'global-outside-window');
  assert.equal(early.nextAt, at(7));
  assert.equal(globalBudgetCheck(state, at(6, 50), limits).nextAt, at(7));
  const morning = globalBudgetCheck(state, at(8), limits);
  assert.equal(morning.ok, true);
  assert.equal(morning.window, 7);
  assert.equal(morning.sentToday, 0);
  const evening = globalBudgetCheck(state, at(21), limits);
  assert.equal(evening.reason, 'global-outside-window');
  assert.equal(evening.nextAt, nextDayAt(7));
});

test('全局总闸：每个窗口最多 1 条，用满后推到下一个窗口', () => {
  const limits = normalizeShareConfig({}).limits;
  const state = globalState();
  recordGlobalSend(state, at(8), limits);
  assert.equal(state.daily.sent, 1);
  assert.equal(state.daily.windows['7'], 1);
  const blocked = globalBudgetCheck(state, at(9), limits);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'global-window-limit');
  assert.equal(blocked.sentToday, 1);
  assert.equal(blocked.nextAt, at(12));
  const afternoon = globalBudgetCheck(state, at(12), limits);
  assert.equal(afternoon.ok, true);
  assert.equal(afternoon.window, 12);
});

test('全局总闸：全天用满后不再发，nextAt 跨到次日首窗', () => {
  const limits = normalizeShareConfig({}).limits;
  const state = globalState();
  recordGlobalSend(state, at(8), limits);
  recordGlobalSend(state, at(13), limits);
  assert.equal(state.daily.sent, 2);
  const blocked = globalBudgetCheck(state, at(14), limits);
  assert.equal(blocked.reason, 'global-daily-limit');
  assert.equal(blocked.sentToday, 2);
  assert.equal(blocked.nextAt, nextDayAt(7));
  const limited = { ...limits, globalMaxPerDay: 1 };
  const one = globalState();
  recordGlobalSend(one, at(8), limited);
  assert.equal(globalBudgetCheck(one, at(13), limited).reason, 'global-daily-limit');
});

test('全局总闸：跨天归零，老状态缺字段按空处理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-global-'));
  const file = path.join(dir, 'share-modules.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    groups: {},
    modules: {},
    daily: { day: localDayKey(at(8)), sent: 2, windows: { 7: 1, 12: 1 } }
  }));
  const sameDay = loadShareState(file, { now: at(10), moduleIds: [] });
  assert.equal(sameDay.daily.sent, 2);
  assert.equal(sameDay.daily.windows['7'], 1);
  const nextDay = loadShareState(file, { now: nextDayAt(8), moduleIds: [] });
  assert.equal(nextDay.daily.day, localDayKey(nextDayAt(8)));
  assert.equal(nextDay.daily.sent, 0);
  assert.deepEqual(nextDay.daily.windows, {});
  fs.writeFileSync(file, JSON.stringify({ version: 1, groups: {}, modules: {} }));
  const legacy = loadShareState(file, { now: at(10), moduleIds: [] });
  assert.deepEqual(legacy.daily, { day: localDayKey(at(10)), sent: 0, windows: {} });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('nextGlobalWindowAt：跨窗口与跨天', () => {
  const limits = normalizeShareConfig({}).limits;
  assert.equal(nextGlobalWindowAt(at(6), limits), at(7));
  assert.equal(nextGlobalWindowAt(at(8), limits), at(12));
  assert.equal(nextGlobalWindowAt(at(12), limits), nextDayAt(7));
  assert.equal(nextGlobalWindowAt(at(12), limits, { afterDay: true }), nextDayAt(7));
  assert.equal(nextGlobalWindowAt(at(22), limits), nextDayAt(7));
  const single = { ...limits, windows: [{ start: 9, end: 11 }] };
  assert.equal(nextGlobalWindowAt(at(12), single), nextDayAt(9));
});

test('recordGlobalSend：成功后计数并给所在窗口 +1，旧日期自动重置', () => {
  const limits = normalizeShareConfig({}).limits;
  const state = { daily: { day: '2000-01-01', sent: 5, windows: { 7: 9 } } };
  recordGlobalSend(state, at(8), limits);
  assert.equal(state.daily.day, localDayKey(at(8)));
  assert.equal(state.daily.sent, 1);
  assert.deepEqual(state.daily.windows, { 7: 1 });
  recordGlobalSend(state, at(13), limits);
  assert.equal(state.daily.sent, 2);
  assert.deepEqual(state.daily.windows, { 7: 1, 12: 1 });
  // 窗口外强制发送只累加全天，不伪造窗口计数。
  recordGlobalSend(state, at(23), limits);
  assert.equal(state.daily.sent, 3);
  assert.deepEqual(state.daily.windows, { 7: 1, 12: 1 });
});

// Real draft and state handlers, with no scheduler, model, network or image services.
function draftFixture(t, send = async () => true, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'share-modules.json');
  const target = 'group:123', id = 'fixture';
  const module = { id, targets: [target], enabled: true, template: 'fun', media: { mode: 'none' },
    facets: [{ id: 'note', template: 'fun' }], limits: { minPerDay: 2, maxPerDay: 2 } };
  const settings = { nightQuiet: { enabled: false }, innerLife: { enabled: true, quiet: { enabled: false } },
    shareModules: { modules: { [id]: module }, limits: { windows: [{ start: 0, end: 24 }] },
      natural: { enabled: false } } };
  const cfg = { features: { shareModule: true, customShare: true }, simulation: settings };
  const pending = { moduleId: id, target, title: 'sample', text: 'fixture message', facetId: 'note',
    links: [], createdAt: Date.now(), expiresAt: Date.now() + 600000 };
  const init = { modules: { [id]: { pending } } };
  fs.writeFileSync(file, JSON.stringify(init));
  const deps = { cfg, stateDir: dir, log() {}, getMode: () => 'simulation', isPaused: () => false,
    isSessionAllowedInCurrentMode: key => key === target, sendToQQ: send, ...options };
  const start = () => createInnerLife(deps);
  const inner = start();
  return { file, id, target, module, inner, settings, start, cfg, pending,
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')), publish: () => inner.publishShareDraft(id) };
}

test('concurrent approval for a single draft delivers once', async t => {
  let calls = 0;
  const h = draftFixture(t, async () => { calls++; await new Promise(resolve => setImmediate(resolve)); return true; });
  const results = await Promise.all([h.publish(), h.publish()]);
  assert.equal(calls, 1);
  assert.equal(results.filter(r => r.status === 'sent').length, 1);
  assert.equal(h.read().modules[h.id].pending, null);
  assert.equal(h.read().daily.sent, 1);
});

test('approval checks pause and destination changes before delivery', async t => {
  for (const change of ['pause', 'remove-target', 'disabled', 'engine-off']) {
    let calls = 0;
    const h = draftFixture(t, async () => { calls++; return true; });
    if (change === 'pause') h.inner.setShareModulePaused(h.id, true);
    if (change === 'remove-target') h.module.targets = ['group:456'];
    if (change === 'disabled') h.module.enabled = false;
    if (change === 'engine-off') h.settings.shareModules.enabled = false;
    const result = await h.publish();
    assert.notEqual(result.status, 'sent', change);
    assert.equal(calls, 0, change);
    assert.ok(h.read().modules[h.id].pending);
  }
});

test('a pause while transport is pending remains effective after the receipt', async t => {
  const h = draftFixture(t, async () => {
    h.inner.setShareModulePaused(h.id, true);
    return true;
  });
  assert.equal((await h.publish()).status, 'sent');
  const result = h.read();
  assert.equal(result.modules[h.id].paused, true);
  assert.equal(result.modules[h.id].nextAt, 0);
  assert.equal(result.daily.sent, 1);
});

test('corrupt share state does not reset pauses, pending approvals or budgets', t => {
  const h = draftFixture(t);
  for (const raw of ['{', '{"modules":[]}', '{"modules":{"fixture":{"history":{}}}}',
    '{"modules":{"fixture":{"paused":"false"}}}', '{"modules":{},"daily":{"sent":-1}}']) {
    fs.writeFileSync(h.file, raw);
    assert.throws(() => loadShareState(h.file, { moduleIds: [h.id] }));
    assert.ok(h.inner.getShareModulesStatus().error);
    assert.ok(h.inner.getAiTipsStatus().error);
    assert.equal(fs.readFileSync(h.file, 'utf8'), raw);
  }
});

test('module and hourly counts cannot carry into the same hour of the next day', t => {
  const h = draftFixture(t);
  const state = loadShareState(h.file, { moduleIds: [h.id], now: at(10) });
  recordGroupSend(state, h.target, at(10));
  recordModuleSend(state, h.id, 'note', at(10), {});
  const tomorrow = at(10) + 86400000;
  assert.equal(groupBudgetCheck(state, h.target, tomorrow, { perGroupPerHour: 1 }).ok, true);
  recordGroupSend(state, h.target, tomorrow);
  recordModuleSend(state, h.id, 'note', tomorrow, {});
  assert.equal(state.groups[h.target].hourCount, 1);
  assert.equal(state.modules[h.id].sentToday, 1);
});

test('an ambiguous or partial delivery stays quarantined after restart and expiry', async t => {
  for (const reason of ['queued', 'timeout', 'partial']) {
    let calls = 0;
    const h = draftFixture(t, async () => {
      calls++;
      if (reason === 'timeout') throw new Error('simulated');
      return reason === 'partial' && calls === 1;
    });
    if (reason === 'partial') {
      h.settings.shareModules.natural.enabled = true;
      h.pending.sourceUrl = 'https://example.com/news';
      fs.writeFileSync(h.file, JSON.stringify({ modules: { [h.id]: { pending: h.pending } } }));
    }
    assert.equal((await h.publish()).status, 'delivery-unconfirmed', reason);
    const held = h.read();
    assert.ok(held.modules[h.id].pending.delivery.id);
    held.modules[h.id].pending.expiresAt = 1;
    fs.writeFileSync(h.file, JSON.stringify(held));
    const restarted = h.start();
    assert.equal((await restarted.publishShareDraft(h.id, { force: true })).status, 'delivery-unconfirmed');
    assert.equal((await restarted.runShareModule(h.id, { force: true })).status, 'delivery-unconfirmed');
    assert.equal(calls, reason === 'partial' ? 2 : 1);
    assert.equal(h.read().modules[h.id].sentToday, 0);
  }
});

test('approvals bind to the clicked draft and cannot add unreviewed media', async t => {
  for (const change of ['replace', 'image', 'legacy-image', 'caption']) {
    let calls = 0;
    const h = draftFixture(t, async () => { calls++; return true; });
    const save = changes => fs.writeFileSync(h.file, JSON.stringify({ modules: {
      [h.id]: { pending: { ...h.pending, ...changes } }
    } }));
    if (change === 'image') save({ imageSource: 'web', imageDigests: ['old'] });
    if (change === 'legacy-image') save({ imageSource: 'card' });
    if (change === 'caption') save({ caption: 'a different preview' });
    const result = h.publish();
    if (change === 'replace') save({ text: 'new draft' });
    assert.equal((await result).status, 'draft-changed', change);
    assert.equal(calls, 0, change);
    assert.ok(h.read().modules[h.id].pending);
  }
});

test('forced approval cannot bypass inner dry run, pause, allow list, mode or expiry', async t => {
  for (const change of ['dry', 'paused', 'denied', 'mode', 'expired', 'inner-off']) {
    let calls = 0;
    const h = draftFixture(t, async () => { calls++; return true; }, {
      isPaused: () => change === 'paused',
      isSessionAllowedInCurrentMode: () => change !== 'denied',
      ...(change === 'mode' ? { getMode: () => 'off' } : {})
    });
    if (change === 'dry') h.settings.innerLife.dryRun = true;
    if (change === 'inner-off') h.settings.innerLife.enabled = false;
    if (change === 'expired') {
      const s = h.read();
      s.modules[h.id].pending.expiresAt = 1;
      fs.writeFileSync(h.file, JSON.stringify(s));
    }
    assert.notEqual((await h.inner.publishShareDraft(h.id, { force: true })).status, 'sent', change);
    assert.equal(calls, 0, change);
  }
});

test('an old console approval cannot authorize a replacement, and held drafts expose no retry action', async t => {
  let calls = 0;
  const h = draftFixture(t, async () => { calls++; return false; });
  const status = () => h.inner.getShareModulesStatus().modules.find(m => m.id === h.id).pending;
  const first = status();
  assert.ok(first.draftId);
  const s = h.read();
  s.modules[h.id].pending.target = h.target;
  s.modules[h.id].pending.text = 'updated content';
  fs.writeFileSync(h.file, JSON.stringify(s));
  assert.notEqual(status().draftId, first.draftId);
  for (const draftId of [first.draftId, '']) {
    const res = await h.inner.publishShareDraft(h.id, { draftId });
    assert.equal(res.status, 'draft-changed');
  }
  assert.equal(calls, 0);
  const res = await h.inner.publishShareDraft(h.id, { draftId: status().draftId });
  assert.equal(res.status, 'delivery-unconfirmed');
  assert.equal(calls, 1);
  assert.equal(status().needsReview, true);
  assert.equal(status().draftId, '');
});

test('approval receipt: an earlier target success does not confirm this draft', async t => {
  const h = draftFixture(t, async () => undefined, { lastSendSucceeded: () => true });
  assert.equal((await h.publish()).status, 'delivery-unconfirmed');
  assert.equal(h.read().modules[h.id].sentToday, 0);
  assert.ok(h.read().modules[h.id].pending?.delivery);
});

test('share budget: a scheduling minimum cannot increase a hard cap or revive a zero limit', () => {
  const mod = normalizeShareModule({ limits: { minPerDay: 7, maxPerDay: 4 } }, 'fixture');
  assert.equal(moduleDayTarget(mod, () => 0), 4);
  for (const [cap, expected] of [[0, 0], [1, 1], ['2', 2], [2.9, 2], [-1, 0], [99, 4], ['invalid', 3]]) {
    const { limits } = normalizeShareConfig({ limits: { moduleMaxPerDay: cap } });
    assert.equal(moduleDayTarget(mod, () => 0.99, limits), expected);
  }
  const disabled = normalizeShareModule({ limits: { minPerDay: 2, maxPerDay: 0 } }, 'off');
  assert.equal(moduleDayTarget(disabled), 0);
  assert.equal(groupBudgetCheck({}, 'group:1', at(10), { perGroupPerDay: 0 }).reason, 'group-daily-limit');
  assert.equal(groupBudgetCheck({}, 'group:1', at(10), { perGroupPerHour: 0 }).reason, 'group-hourly-limit');
});

test('share budget: generation stops before selecting a target or calling a model, even when forced', async t => {
  let calls = 0;
  const h = draftFixture(t, async () => { calls++; return true; });
  h.settings.shareModules.limits.moduleMaxPerDay = 0;
  fs.writeFileSync(h.file, JSON.stringify({ modules: { [h.id]: {} } }));
  for (const force of [false, true]) {
    assert.equal((await h.inner.runShareModule(h.id, { force })).status, 'daily-done');
    assert.equal(h.read().modules[h.id].pending, null);
  }
  assert.equal(calls, 0);
});

test('quota receipt: today, hourly limits, the group gap and a midnight rollover use the receipt time', () => {
  const now = at(10, 15);
  const day = localDayKey(now);
  const limits = { perGroupPerDay: 4, perGroupPerHour: 2, crossModuleGapMs: 300000, windows: [{ start: 9, end: 12 }] };
  const state = { daily: { day, sent: 1, windows: { 9: 1 }, deliveryIds: ['settled'] },
    groups: { room: { day, hour: 10, sentToday: 1, hourCount: 1, lastAt: at(10, 5) } } };
  const before = JSON.stringify(state);
  const row = (id, at) => ({ id, moduleId: 'article', key: 'room', at });
  const receipts = [row('settled', at(10, 5)), row('early', at(9, 20)), row('late', at(10, 14)), row('late', at(10, 14))];
  const view = shareQuotaView(state, receipts, now, limits);
  assert.equal(view.daily.sent, 3);
  assert.equal(view.daily.windows[9], 3);
  assert.equal(view.moduleHolds.get('article'), 2);
  assert.equal(view.groups.room.sentToday, 3);
  assert.equal(view.groups.room.hourCount, 2);
  assert.equal(groupBudgetCheck(view, 'room', now, limits).reason, 'group-hourly-limit');
  assert.equal(groupBudgetCheck(view, 'room', now, { ...limits, perGroupPerHour: 4 }).reason, 'group-gap');
  const own = shareQuotaView(state, receipts, now, limits, 'late');
  assert.equal(own.daily.sent, 2);
  assert.equal(own.groups.room.lastAt, at(10, 5));
  assert.equal(groupBudgetCheck(own, 'room', now, limits).ok, true);
  const midnight = at(0, 1);
  const previous = shareQuotaView({}, [row('night', midnight - 120000)], midnight, limits);
  assert.equal(previous.daily.sent, 0);
  assert.equal(previous.moduleHolds.size, 0);
  assert.equal(groupBudgetCheck(previous, 'room', midnight, limits).reason, 'group-gap');
  assert.equal(JSON.stringify(state), before);
});

test('quota receipt: committed delivery IDs survive reload and cannot suppress an unrelated share', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'share-modules.json');
  const limits = normalizeShareConfig({}).limits;
  const state = { modules: {} };
  const deliveryId = randomUUID();
  const now = at(10);
  recordGlobalSend(state, now, limits, deliveryId);
  recordGlobalSend(state, now, limits, deliveryId);
  fs.writeFileSync(file, JSON.stringify(state));
  const loaded = loadShareState(file, { now });
  const receipt = { id: deliveryId, at: now, key: 'room', moduleId: 'article' };
  assert.equal(loaded.daily.sent, 1);
  assert.equal(shareQuotaView(loaded, [receipt], now, limits).daily.sent, 1);
  assert.equal(shareQuotaView(loaded, [receipt, { ...receipt, id: 'different' }], now, limits).daily.sent, 2);
  const tomorrow = loadShareState(file, { now: now + 86400000 });
  assert.equal(tomorrow.daily.sent, 0);
  assert.equal(tomorrow.daily.deliveryIds, undefined);
  for (const [sent, deliveryIds] of [[1, ['bad-id']], [0, [deliveryId]], [2, [deliveryId, deliveryId]]]) {
    Object.assign(state.daily, { sent, deliveryIds });
    fs.writeFileSync(file, JSON.stringify(state));
    assert.throws(() => loadShareState(file, { now }));
  }
});

// All upstream activity in these cases stays in memory, including the model stream.
function spaceReplyFixture(t, { automatic = false, threads = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'space-reply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'qzone-comments.json');
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const put = value => fs.writeFileSync(file, JSON.stringify(value));
  const cr = { enabled: true, requireApproval: !automatic, maxPerDay: 5, mentionEnabled: false };
  const settings = { enabled: true, qzone: { enabled: true, commentReply: cr } };
  const cfg = { ownerQQ: '123', features: { qzoneCommentReply: true },
    snowluma: { httpUrl: 'https://fixture.invalid' },
    simulation: { innerLife: settings, nightQuiet: { enabled: false } } };
  const messages = [], calls = [], deliveries = [];
  const items = Array.from({ length: threads }, (_, i) => ({ tid: 'post' + i, content: 'context ' + i, comment_num: 1 }));
  const hooks = { async deliver() { return { code: 0, subcode: 0 }; } };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const endpoint = new URL(input).pathname.split('/').at(-1);
    calls.push(endpoint);
    const json = value => new Response(JSON.stringify(value));
    if (endpoint === 'get_qzone_msg_list') {
      await hooks.beforeList?.();
      return json({ status: 'ok', retcode: 0, data: { msglist: items } });
    }
    if (endpoint === 'get_cookies') {
      hooks.onCookies?.();
      return json({ data: { cookies: 'uin=o123;' } });
    }
    if (endpoint === 'emotion_cgi_msgdetail_v6') {
      const row = { tid: '1', uin: '456', name: 'sample', content: 'incoming' };
      return json({ code: 0, cmtnum: hooks.total ?? 1, commentlist: hooks.comments ?? [row] });
    }
    if (endpoint === 'get_qzone_feeds') return json({ status: 'ok', retcode: 0, data: { feeds: hooks.feeds ?? [] } });
    if (endpoint === 'emotion_cgi_re_feeds' || endpoint === 'comment_qzone') {
      deliveries.push(endpoint);
      return json(await hooks.deliver(endpoint, options));
    }
    throw new Error('Unexpected fixture endpoint');
  });
  fs.writeFileSync(path.join(dir, 'inner-session.json'), JSON.stringify({ sessionId: 'inner', preset: 'test' }));
  let instance, prompts = 0;
  function start() {
    instance = createInnerLife({
      stateDir: dir, cfg, log() {}, resolvePresetName: () => 'test', getRoleText: () => 'fixture',
      getRoleName: () => 'fixture', getMode: () => hooks.mode ?? 'simulation', isPaused: () => !!hooks.paused,
      ensureChatModel: async () => {}, isDshReady: () => true,
      onebotSend: async (_kind, _id, text) => { messages.push(text); return { message_id: messages.length }; },
      api: { events: { follow() {} }, sessions: { async prompt({ sessionId }) {
        const turn = ++prompts;
        await hooks.beforeAnswer?.();
        instance.handleEvent(sessionId, { type: 'turn/start', data: { turn } });
        instance.handleEvent(sessionId, { type: 'assistant/message',
          data: { turn, message: { content: [{ type: 'text', text: 'fixture reply ' + turn }] } } });
        instance.handleEvent(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
        return { result: { ok: true } };
      } } }
    });
    return instance;
  }
  start();
  const command = text => instance.handleOwnerCommand(text, { kind: 'private', isOwner: true });
  return { start, get life() { return instance; }, get prompts() { return prompts; }, state, put, file, calls,
    deliveries, messages, hooks, cfg, cr, settings, items, command,
    check: () => instance.checkQzoneComments(), status: () => instance.getQzoneCommentStatus() };
}

test('space reply: one scan cannot replace an outstanding approval with a second post', async t => {
  const f = spaceReplyFixture(t, { threads: 2 });
  const result = await f.check();
  assert.equal(result.status, 'pending-approval');
  assert.equal(f.prompts, 1);
  assert.equal(f.messages.length, 1);
  assert.equal(f.state().pendingCommentReply.tid, 'post0');
  assert.equal(f.deliveries.length, 0);
});

test('space reply: timer and console share one in-flight check and hold the restart guard', async t => {
  const f = spaceReplyFixture(t);
  const gate = Promise.withResolvers();
  f.hooks.beforeList = () => gate.promise;
  const first = f.check();
  const second = f.check();
  const busy = f.life.isBusy();
  gate.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(busy, true);
  assert.deepEqual(results.map(x => x.status), ['pending-approval', 'busy']);
  assert.equal(f.calls.filter(x => x === 'get_qzone_msg_list').length, 1);
  assert.equal(f.prompts, 1);
  assert.equal(f.life.isBusy(), false);
});

test('space reply: dry run and a zero daily limit do not submit a prompt or post a comment', async t => {
  const f = spaceReplyFixture(t, { automatic: true });
  f.cr.maxPerDay = 0;
  assert.equal(f.status().maxPerDay, 0);
  assert.equal((await f.check()).status, 'daily-limit');
  f.cr.maxPerDay = 5;
  f.settings.dryRun = true;
  assert.equal((await f.check()).status, 'dryRun');
  assert.deepEqual(f.calls, []);
  assert.equal(f.prompts, 0);
});

test('space reply: a partial comment list and duplicate entries cannot advance the watermark', async t => {
  const f = spaceReplyFixture(t, { automatic: true });
  f.hooks.total = 2;
  const row = { tid: '1', uin: '456', name: 'sample', content: 'incoming' };
  f.hooks.comments = [row, row];
  await f.check();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.state().posts.post0?.lastCommentNum ?? 0, 0);
  f.hooks.total = 3;
  f.hooks.comments = [row, { ...row, tid: '2', content: 'second' }, { ...row, tid: '3', content: 'third' }];
  await f.check();
  assert.equal(f.deliveries.length, 3);
  assert.equal(f.state().posts.post0.lastCommentNum, 3);
});

test('space reply: an expired draft cannot swallow an unrelated private message', async t => {
  const f = spaceReplyFixture(t);
  f.put({ pendingCommentReply: { tid: 'test', expiresAt: Date.now() - 1, reply: 'old' } });
  assert.equal(await f.command('ordinary private message'), false);
  assert.deepEqual(f.messages, []);
});

test('space reply: unreadable state never gets replaced by a new automatic reply', async t => {
  const f = spaceReplyFixture(t, { automatic: true });
  for (const raw of ['{broken', 'null', '[]', '{"pendingCommentReply":true}', '{"count":-1}', '{"replied":{}}']) {
    fs.writeFileSync(f.file, raw);
    assert.equal((await f.check()).status, 'state-unavailable');
    assert.equal(f.status().unavailable, true);
    assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
    assert.equal(await f.command('ordinary private message'), false);
  }
  assert.deepEqual(f.calls, []);
});

test('space reply: a timeout leaves a durable hold even after a reload and expiry', async t => {
  const f = spaceReplyFixture(t, { automatic: true });
  f.hooks.deliver = async () => { throw new Error('fixture reply interrupted'); };
  const result = await f.check();
  assert.equal(f.deliveries.length, 1);
  assert.equal(result.status, 'delivery-unconfirmed');
  const snapshot = f.state();
  assert.ok(snapshot.pendingCommentReply.delivery);
  snapshot.pendingCommentReply.expiresAt = 1;
  f.put(snapshot);
  f.start();
  assert.equal((await f.check()).status, 'delivery-unconfirmed');
  assert.equal(f.status().pendingReply.deliveryPending, true);
  await f.command('发回复');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.state().count, 0);
});

test('space reply: a stale approval or a group command cannot send another draft', async t => {
  const f = spaceReplyFixture(t, { threads: 2 });
  await f.check();
  const first = f.status().pendingReply.reviewCode;
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.ok(f.messages[0].includes('发回复 ' + first));
  await f.command('不发回复 ' + first);
  assert.equal(f.state().replied.at(-1).skipped, true);
  assert.equal(f.state().count, 0);
  await f.check();
  const second = f.status().pendingReply.reviewCode;
  assert.notEqual(first, second);
  assert.equal(f.state().pendingCommentReply.tid, 'post1');
  for (const cmd of ['发回复', '发回复 ' + first, '不发回复 ' + first, '查看回复']) await f.command(cmd);
  for (const where of [{ kind: 'group', isOwner: true }, { kind: 'private', isOwner: false }]) {
    assert.equal(await f.life.handleOwnerCommand('发回复 ' + second, where), false);
  }
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.status().pendingReply.reviewCode, second);
  await f.command('发回复 ' + second);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.state().count, 1);
  assert.equal(f.state().pendingCommentReply, null);
  await f.command('发回复 ' + second);
  await f.check();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.prompts, 2);
});

test('space reply: duplicate approval and cancellation cannot race a pending gateway response', async t => {
  const f = spaceReplyFixture(t);
  await f.check();
  const code = f.status().pendingReply.reviewCode;
  const gate = Promise.withResolvers();
  f.hooks.deliver = () => gate.promise;
  const first = f.command('发回复 ' + code);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(f.life.isBusy(), true);
    assert.ok(f.state().pendingCommentReply.delivery);
    await f.command('发回复 ' + code);
    await f.command('不发回复 ' + code);
    assert.equal((await f.check()).status, 'busy');
    assert.equal(f.deliveries.length, 1);
    assert.equal(f.state().count, 0);
  } finally {
    gate.resolve({ code: 0 });
    await first;
  }
  assert.equal(f.life.isBusy(), false);
  assert.equal(f.state().count, 1);
});

test('space reply: an approval rechecks all live switches and the cap, including after cookie retrieval', async t => {
  const f = spaceReplyFixture(t);
  await f.check();
  const code = f.status().pendingReply.reviewCode;
  const approve = () => f.command('发回复 ' + code);
  for (const [obj, field, value] of [[f.hooks, 'paused', true], [f.hooks, 'mode', 'closed-agent'],
    [f.cfg.features, 'qzoneCommentReply', false], [f.settings, 'enabled', false],
    [f.settings.qzone, 'enabled', false], [f.cr, 'enabled', false], [f.cr, 'maxPerDay', 0],
    [f.settings, 'dryRun', true]]) {
    const original = obj[field];
    obj[field] = value;
    await approve();
    obj[field] = original;
    assert.equal(f.deliveries.length, 0, field);
    assert.equal(f.status().pendingReply.reviewCode, code);
  }
  f.hooks.onCookies = () => { f.cr.enabled = false; };
  await approve();
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.status().pendingReply.deliveryPending, false);
  f.cr.enabled = true;
  delete f.hooks.onCookies;
  await approve();
  assert.equal(f.deliveries.length, 1);
});

test('space reply: automatic dispatch stops on policy change during generation', async t => {
  const f = spaceReplyFixture(t, { automatic: true });
  f.hooks.beforeAnswer = () => { f.settings.dryRun = true; };
  assert.equal((await f.check()).status, 'dryRun');
  assert.equal(f.deliveries.length, 0);
  f.settings.dryRun = false;
  f.hooks.beforeAnswer = () => { f.cr.requireApproval = true; };
  assert.ok(['pending-approval', 'policy-changed'].includes((await f.check()).status));
  assert.equal(f.deliveries.length, 0);
});

test('space reply: a changed snapshot during generation is preserved without dispatch', async t => {
  const f = spaceReplyFixture(t, { automatic: true });
  f.hooks.beforeAnswer = () => f.put({ count: 5, posts: { changed: {} } });
  assert.equal((await f.check()).status, 'state-unavailable');
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.state(), { count: 5, posts: { changed: {} } });
});

for (const failure of ['before', 'after']) {
  test('space reply: failed ' + failure + '-dispatch persistence never blindly retries', async t => {
    const f = spaceReplyFixture(t);
    await f.check();
    const code = f.status().pendingReply.reviewCode;
    const original = fs.renameSync;
    const rename = t.mock.method(fs, 'renameSync', function (src, dest) {
      if (dest === f.file && (failure === 'before' || f.deliveries.length)) throw new Error('fixture disk error');
      return original(src, dest);
    });
    await f.command('发回复 ' + code);
    rename.mock.restore();
    f.start();
    const after = failure === 'after';
    assert.equal(f.deliveries.length, after ? 1 : 0);
    assert.equal(f.status().pendingReply.deliveryPending, after);
    if (!after) {
      assert.equal(f.status().pendingReply.reviewCode, code);
      await f.command('发回复 ' + code);
    } else {
      await f.command('发回复 ' + code);
      const current = f.status().pendingReply.reviewCode;
      assert.notEqual(current, code);
      await f.command('已发回复 ' + code);
      assert.equal(f.state().count, 0);
      await f.command('已发回复 ' + current);
      assert.equal(f.state().replied[0].ownerConfirmed, true);
    }
    await f.check();
    assert.equal(f.deliveries.length, 1);
    assert.equal(f.state().count, 1);
    assert.equal(f.state().pendingCommentReply, null);
  });
}

for (const nested of [false, true]) {
  test('space reply: malformed ' + (nested ? 'nested' : 'top-level') + ' receipts require owner review without claiming success', async t => {
    const f = spaceReplyFixture(t, { automatic: true });
    if (!nested) f.hooks.comments = [{ uin: '456', name: 'sample', content: 'incoming' }];
    f.hooks.deliver = async () => nested ? { code: null } : {};
    assert.equal((await f.check()).status, 'delivery-unconfirmed');
    assert.deepEqual(f.deliveries, [nested ? 'emotion_cgi_re_feeds' : 'comment_qzone']);
    const current = f.status().pendingReply.reviewCode;
    await f.command('不发回复 ' + current);
    assert.equal(f.status().pendingReply.deliveryPending, true);
    await f.command('跳过回复 ' + current);
    await f.check();
    assert.equal(f.state().count, 0);
    assert.equal(f.state().replied.at(-1).skipped, true);
    assert.equal(f.deliveries.length, 1);
  });
}

test('space reply: a mention uses its own quota and a verified top-level acknowledgement', async t => {
  const f = spaceReplyFixture(t, { automatic: true, threads: 0 });
  f.cr.mentionEnabled = true;
  f.cr.mentionMaxPerDay = 0;
  f.hooks.feeds = [{ key: 'thread', uin: '456', html: '<div class="f-info">@fixture test</div>' }];
  await f.check();
  assert.equal(f.prompts, 0);
  f.cr.mentionMaxPerDay = 2;
  f.hooks.deliver = async () => ({ status: 'ok', retcode: 0 });
  assert.equal((await f.check()).status, 'replied');
  assert.equal(f.status().mentionRepliedToday, 1);
  assert.equal(f.status().repliedToday, 0);
  f.start();
  await f.check();
  assert.deepEqual(f.deliveries, ['comment_qzone']);
});
