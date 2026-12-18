// 实时页离线预览：纯静态 + 内存 fixture，不读写任何运行期状态、不连生产桥接。
// 用法：node scripts/live-ui-fixture.mjs [--port 4174]
// 浏览器打开 http://127.0.0.1:4174/live?static=1（只拉一次快照，不建 SSE）。
// 数据全部是演示占位：6 位演示号、公版书摘句，与真实 QQ/群/状态无关。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVE_ASSET_NAMES } from '../console/policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function makeLiveFixture(now = Date.now()) {
  const at = (minAgo) => now - minAgo * 60000;
  return {
    ok: true,
    ts: now,
    self: { name: '小鲸鱼', userId: null },
    mode: 'demo',
    paused: false,
    nightQuiet: { enabled: true, start: '23:30', end: '08:00', active: false },
    uptimeMs: 5 * 3600000,
    persona: {
      mood: { label: '开心', valence: 0.42, arousal: 0.62, cause: '和大家聊起了海底探险', setPoint: 0.15 },
      mode: { id: 'soft', label: '软萌' },
      energy: 0.72,
      interests: [
        { topic: '海洋生物', weight: 0.9 },
        { topic: '古典小说', weight: 0.7 },
        { topic: '电子音乐', weight: 0.5 }
      ],
      learnings: [{ text: '鹦鹉螺号是用电力驱动的' }, { text: '群友更喜欢短一点的语音' }],
      quirks: ['诶嘿', '戳戳'],
      history: Array.from({ length: 24 }, (_, i) => ({
        at: at((24 - i) * 180),
        v: Math.round((Math.sin(i / 3) * 0.4 + 0.1) * 100) / 100,
        a: Math.round((0.4 + ((i * 7) % 10) / 25) * 100) / 100,
        e: 0.6, cause: '', mode: 'soft'
      })),
      updatedAt: at(12),
      changelog: [
        { at: at(95), changes: ['arousal +0.10'] },
        { at: at(12), changes: ['valence +0.08', '精力 -0.02'] }
      ]
    },
    innerLife: {
      counts: { curiosity: 3, groupShare: 2, qzone: 1 },
      next: { reflection: now + 40 * 60000, curiosity: now + 25 * 60000, qzone: now + 3 * 3600000 },
      qzone: { paused: false, auto: false, approvedCount: 4 },
      pendingDraft: null,
      pendingShare: null,
      lastQzone: { text: '今天读到了鹦鹉螺号的大秘密，海底原来这么热闹', at: at(200), tid: 'demo', status: 'posted' },
      lastShare: { text: '给大家讲一个海底两万里的冷知识', at: at(300) }
    },
    sessions: [
      { key: 'group:100001', kind: 'group', id: '100001', name: '演示群 · 深海研究所', unread: 2, pendingWakes: 1, lastIncomingAt: at(2), lastAiReplyAt: at(3), wakeMode: 'active', wakeInfinite: true, probability: 0.3, lastWakeReason: 'atMention', sendPerMinute: 1, sendPerHour: 6, wakePerHour: 4, readThroughSeq: 10, lastUnreadSeq: 12, busy: false },
      { key: 'private:100002', kind: 'private', id: '100002', name: '主人私聊', unread: 0, pendingWakes: 0, lastIncomingAt: at(30), lastAiReplyAt: at(29), wakeMode: 'active', wakeInfinite: true, probability: 1, lastWakeReason: 'question', sendPerMinute: 0, sendPerHour: 2, wakePerHour: 2, readThroughSeq: 40, lastUnreadSeq: 40, busy: false },
      { key: 'group:100003', kind: 'group', id: '100003', name: '演示群 · 夜航船', unread: 0, pendingWakes: 0, lastIncomingAt: at(240), lastAiReplyAt: at(238), wakeMode: 'diving', wakeInfinite: true, probability: 0.1, lastWakeReason: 'probability', sendPerMinute: 0, sendPerHour: 1, wakePerHour: 1, readThroughSeq: 8, lastUnreadSeq: 8, busy: false }
    ],
    reading: [
      {
        id: 'book-nautilus', title: '海底两万里', kind: 'book', chapterIndex: 0, chaptersTotal: 0,
        charOffset: 18400, totalChars: 96000, percent: 19, lastReadAt: at(35), done: false,
        excerpt: {
          quote: '大海就是一切！它覆盖了地球的十分之七。',
          summary: '阿龙纳斯教授登上鹦鹉螺号，发现尼摩船长用电力驱动潜艇，一场海底漫步即将开始。',
          title: '海底两万里', chapterIndex: 0, sourceHost: 'www.gutenberg.org', at: at(35)
        }
      },
      { id: 'book-legacy', title: '格兰特船长的儿女', kind: 'book', chapterIndex: 2, chaptersTotal: 26, charOffset: 0, totalChars: null, percent: 8, lastReadAt: at(2600), done: false },
      { id: 'video-demo', title: '深海纪录片（演示）', kind: 'video', chapterIndex: 1, chaptersTotal: 0, charOffset: 0, totalChars: null, percent: 100, lastReadAt: at(4000), done: true }
    ],
    readingToday: { day: '2026-11-11', items: 2, chars: 12000, tokens: 3200, charsKnown: true },
    outerNotes: [
      { id: 'note0001', title: '海底两万里', sourceId: 'book-nautilus', sourceType: 'book', chapterIndex: 0, summary: '阿龙纳斯教授登上鹦鹉螺号，发现尼摩船长用电力驱动潜艇。', quote: '大海就是一切！它覆盖了地球的十分之七。', sourceHost: 'www.gutenberg.org', at: at(35) },
      { id: 'note0002', title: '海底两万里', sourceId: 'book-nautilus', sourceType: 'book', chapterIndex: 0, summary: '潜艇在海底森林边缘停泊，教授第一次穿上潜水服。', quote: '在这海底，我可以自由地呼吸。', sourceHost: 'www.gutenberg.org', at: at(1500) },
      { id: 'note0003', title: '格兰特船长的儿女', sourceId: 'book-legacy', sourceType: 'book', chapterIndex: 1, summary: '格里那凡爵士在鲨鱼腹中发现漂流瓶，里面装着格兰特船长的求救信。', quote: '', sourceHost: 'www.gutenberg.org', at: at(2600) }
    ],
    newFeatures: {
      rice: { enabled: true, level: 'full', label: '吃饱啦', used: 12000000, allowance: 50000000, bonusTokens: 1000000, pokes: 1 },
      stickers: { enabled: true, pending: 2 },
      outerWorld: { enabled: true, today: 2, limit: 6, lastTitle: '海底两万里', subtitle: { ok: false, version: '' } },
      esports: { enabled: true, today: 1, lastTitle: '演示战队 2:1 示例战队' },
      cognition: { count: 2, enabled: ['记忆强度', '心情漂移'] }
    },
    relationships: {
      owner: { bond: 92.5, affection: 95, trust: 90, familiarity: 88, rapport: 85, lastDelta: { label: '接住了她的话', affection: 0.4 } },
      groups: [
        {
          key: 'group:100001', name: '演示群 · 深海研究所',
          members: [
            { id: '100002', name: '主人', bond: 92, stage: 5, stageLabel: '亲近', interactions: 120 },
            { id: '100004', name: '阿澜', bond: 64, stage: 3, stageLabel: '朋友', interactions: 40 },
            { id: '100005', name: '小满', bond: 30, stage: 1, stageLabel: '眼熟', interactions: 8 }
          ]
        }
      ]
    },
    graph: {
      generatedAt: now,
      nodes: [
        { id: 'self', kind: 'self', name: '小鲸鱼', stage: 0, stageLabel: '', bond: 100, attitude: 'close', interactionCount: 0, impression: '', recentState: '', warm: true },
        { id: 'owner', kind: 'owner', name: '主人', stage: 5, stageLabel: '亲近', bond: 92, attitude: 'close', interactionCount: 120, impression: '温柔又爱戳她', recentState: '刚聊完海底探险', warm: true },
        { id: 'u-aaaabbbb01', kind: 'person', name: '阿澜', stage: 3, stageLabel: '朋友', bond: 64, attitude: 'close', interactionCount: 40, impression: '喜欢猫', recentState: '在准备考试', warm: true },
        { id: 'u-aaaabbbb02', kind: 'person', name: '小满', stage: 1, stageLabel: '眼熟', bond: 30, attitude: 'normal', interactionCount: 8, impression: '', recentState: '', warm: false },
        { id: 'u-aaaabbbb03', kind: 'person', name: '老周', stage: 2, stageLabel: '熟人', bond: 45, attitude: 'guarded', interactionCount: 15, impression: '说话直接', recentState: '', warm: false },
        { id: 'g-ccccdddd01', kind: 'group', name: '深海研究所', stage: 0, stageLabel: '', bond: 60, attitude: 'normal', interactionCount: 0, impression: '', recentState: '', warm: false },
        { id: 'g-ccccdddd02', kind: 'group', name: '夜航船', stage: 0, stageLabel: '', bond: 40, attitude: 'normal', interactionCount: 0, impression: '', recentState: '', warm: false }
      ],
      edges: [
        { kind: 'self_person', from: 'self', to: 'owner', weight: 0.95 },
        { kind: 'self_person', from: 'self', to: 'u-aaaabbbb01', weight: 0.65 },
        { kind: 'self_person', from: 'self', to: 'u-aaaabbbb02', weight: 0.3 },
        { kind: 'self_person', from: 'self', to: 'u-aaaabbbb03', weight: 0.45 },
        { kind: 'person_group', from: 'owner', to: 'g-ccccdddd01', weight: 0.6 },
        { kind: 'person_group', from: 'u-aaaabbbb01', to: 'g-ccccdddd01', weight: 0.6 },
        { kind: 'person_group', from: 'u-aaaabbbb02', to: 'g-ccccdddd01', weight: 0.5 },
        { kind: 'person_group', from: 'u-aaaabbbb03', to: 'g-ccccdddd02', weight: 0.5 },
        { kind: 'person_person', from: 'u-aaaabbbb01', to: 'u-aaaabbbb02', weight: 0.3 }
      ]
    },
    safety: { blacklist: { enabled: true, count: 0, entries: [] } },
    socialMemory: {
      enabled: true, persons: 5, profiles: 4, edges: 9, episodes: 6, unconsolidated: 1,
      recentEpisodes: [
        { topic: '见闻', summary: '看了《海底两万里》：鹦鹉螺号的电力秘密', at: at(35) },
        { topic: '聊天', summary: '一起聊了复习计划和考试安排', at: at(180) }
      ]
    },
    dossiers: {
      enabled: true,
      groups: [{ key: 'group:100001', name: '演示群 · 深海研究所', count: 3 }],
      people: [
        {
          personId: 'p-owner', name: '主人', stage: 5, stageLabel: '亲近', sharedGroups: ['group:100001'],
          lastInteraction: at(2), firstMet: at(60 * 24 * 60), interactions: 120, qq: ['100002'],
          scores: { affection: 95, trust: 90, familiarity: 88, rapport: 85, bond: 92.5 },
          impression: '温柔，喜欢戳她，会认真听她讲海底的故事', impressionSource: 'owner',
          aliases: [{ name: '主人', sourceLabel: '私聊' }],
          memories: { total: 12, recent: [{ topic: '偏好', fact: '喜欢睡前听一段读书分享', at: at(400) }] },
          experiences: [{ topic: '见闻', summary: '一起等鹦鹉螺号更新', at: at(300) }],
          recentChange: { label: '接住了她的话', affection: 0.4, at: at(2) }
        },
        {
          personId: 'p-alan', name: '阿澜', stage: 3, stageLabel: '朋友', sharedGroups: ['group:100001'],
          lastInteraction: at(60), firstMet: at(30 * 24 * 60), interactions: 40, qq: ['100004'],
          scores: { affection: 68, trust: 60, familiarity: 55, rapport: 50, bond: 64 },
          impression: '喜欢猫，最近在准备考试', impressionSource: 'auto',
          aliases: [{ name: '阿澜', sourceLabel: '群名片' }],
          memories: { total: 5, recent: [{ topic: '近况', fact: '在准备一场重要的考试', at: at(180) }] },
          experiences: [{ topic: '聊天', summary: '一起聊了复习计划', at: at(180) }]
        },
        {
          personId: 'p-xiaoman', name: '小满', stage: 1, stageLabel: '眼熟', sharedGroups: ['group:100001'],
          lastInteraction: at(2000), firstMet: at(10 * 24 * 60), interactions: 8, qq: ['100005'],
          scores: { affection: 30, trust: 25, familiarity: 20, rapport: 15, bond: 30 },
          impression: '', impressionSource: 'auto', aliases: [],
          memories: { total: 0, recent: [] }, experiences: []
        }
      ]
    },
    content: {
      signature: { enabled: true, lastText: '在深海里慢慢读书', minIntervalHours: 12, maxIntervalHours: 48, nextAt: now + 6 * 3600000, lastError: '' },
      voiceStyle: { effective: 'soft', mode: 'auto', valence: 0.42, transport: { mode: 'opus', bitrate: '32k', normalize: true, loudness: 'normal' } },
      expression: { lastStickerAt: at(20), lastImageAt: at(200), lastVoiceAt: at(45), caps: { sendPerMinute: 12, voicePerMinute: 6, sharePerDay: 20, qzonePerDay: 10 } },
      esports: { kind: 'result', title: '演示战队 2:1 示例战队', updatedAt: at(60), date: '2026-11-11', source: 'zhibo8', loading: false, broadcastInfo: '已播报', error: '', schedule: { next: { date: '2026-11-12', time: '19:00', teamA: '演示A', teamB: '示例B' } } },
      share: { today: 1, maxPerDay: 3, targets: ['group:100001', 'group:100003'], last: { at: at(300), text: '给大家讲一个海底两万里的冷知识' } },
      qzone: { requireApproval: true, approvalFirst: 5, commentReplyMaxPerDay: 5, commentWatch: { repliedToday: 1, maxPerDay: 5, mentionRepliedToday: 0, mentionMaxPerDay: 5, pendingReply: null, lastCheckAt: at(30), lastResult: '无新评论' } },
      aiTips: { enabled: true, paused: false, target: 'group:100001', targetLabel: '深海研究所', today: 1, dailyTarget: 3, minPerDay: 2, maxPerDay: 5, nextAt: now + 2 * 3600000, last: { category: 'ocean', categoryLabel: '海洋', title: '鲸鱼是怎么睡觉的' } },
      shareModules: { modules: [{ id: 'aiLife', label: 'AI与生活', enabled: true, paused: false, pending: false, verification: 'approved', nextAt: now + 3600000, engineFacetCount: 2, facets: [{ trigger: 'schedule' }, { trigger: 'schedule' }] }] },
      ownerFeatures: { features: [{ label: '定时提醒', enabled: true, canRollback: true }], capabilities: [{ status: 'ready' }], proposals: [], orchestrator: { pending: 0 } },
      library: { stickers: 24, images: 6 },
      crossChat: { groups: ['group:100001'], privates: ['private:100002'] },
      search: { provider: 'auto', model: '默认', configured: true, maxResults: 5 },
      memory: { total: 128, personalCount: 40, ftsReady: true, byScope: { group: 80, private: 48 }, recentFacts: [{ scope: 'group', topic: '偏好', fact: '阿澜喜欢猫', lastSeenAt: at(100) }, { scope: 'private', topic: '约定', fact: '主人睡前要听读书分享', lastSeenAt: at(400) }] },
      dailyReport: { enabled: true, at: '21:30', groups: 1 }
    },
    flow: { unreadTotal: 2, pendingWakes: 1, guardHits: 0, autoAcks: 3, errors: 0, replyLatency: { last: 2100, p50: 1900, p95: 4200, count: 18 }, outboxDead: { count: 0, lastAt: null } },
    health: { bridge: { ok: true, pid: 4242, uptimeMs: 5 * 3600000 }, dsh: { ok: true, baseUrl: 'http://127.0.0.1:9000' }, snowluma: { connected: true, good: true, accountOnline: true, lastPacketAgoMs: 1200 }, tts: { ok: true, checkedAt: at(5), provider: 'breeze' } },
    hotReload: null,
    usage: { tokens: 12000000, cost: 18.6, turns: 240, input: 9000000, output: 3000000, estimated: false },
    pixelSticker: { enabled: true, style: 'pixel', count: 120, libraries: { pixel: { count: 120 }, anime: { count: 120 } } },
    sceneSticker: { enabled: true, style: 'anime', count: 60, scenes: ['reading'], libraries: { pixel: { count: 60 }, anime: { count: 60 } } },
    libraries: { stickers: 24, images: 6, slangTotal: 12, slangConfirmed: 8, voices: 5, qzonePosts: 9 },
    activity: [
      { type: 'wake', ts: at(2), text: 'group:100001 · 被@了' },
      { type: 'send', ts: at(3), text: 'group:100001 · 回复了一条消息' },
      { type: 'voice', ts: at(45), text: 'group:100001 · 发了一段语音' },
      { type: 'health', ts: at(60), text: 'TTS 隧道健康检查通过' },
      { type: 'qzone', ts: at(200), text: '发了一条说说' },
      { type: 'share', ts: at(300), text: '群分享 · 海底两万里冷知识' }
    ]
  };
}

export async function startLiveFixture({ port = 0 } = {}) {
  const htmlFile = path.join(ROOT, 'public', 'live.html');
  fs.readFileSync(htmlFile); // 提前失败，别展示坏页。
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const json = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (req.method !== 'GET') return json({ ok: false, error: 'read-only fixture' }, 405);
    if (pathname === '/' || pathname === '/live' || pathname === '/live.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(htmlFile));
      return;
    }
    if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (pathname.startsWith('/live-assets/')) {
      const name = path.basename(pathname);
      if (!LIVE_ASSET_NAMES.has(name)) return json({ ok: false, error: 'not found' }, 404);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
      try { res.end(fs.readFileSync(path.join(ROOT, 'public', 'assets', name))); } catch { res.end(); }
      return;
    }
    if (pathname === '/api/live/snapshot') return json(makeLiveFixture());
    if (pathname === '/api/live/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      const send = () => { try { res.write(`data: ${JSON.stringify(makeLiveFixture())}\n\n`); } catch {} };
      send();
      const timer = setInterval(send, 1000);
      const cleanup = () => clearInterval(timer);
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    return json({ ok: false, error: 'offline fixture route not found' }, 404);
  });
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolveListen); });
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose))
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
  const fixture = await startLiveFixture({ port: Number(value('--port')) || 4174 });
  console.log(`[live-fixture] ${fixture.url}/live?static=1 （离线演示数据，不连生产桥接，Ctrl+C 退出）`);
}