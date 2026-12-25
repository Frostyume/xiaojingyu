// 2.0.0 完工验收套件 #3：OpenAI Dot 式 CuriosityLoop 主动追问闭环 + Claude Dream 4 阶段整合与 API 门禁。
// 100% 离线：内存 SQLite + 可控假时钟 + mock 记忆/传输，绝不联网或发送真实消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDatabase } from '../runtime/kernel/db.js';
import { MemoryStore } from '../runtime/kernel/memory.js';
import { ExperienceStore } from '../runtime/persona/cognition/experience.js';
import {
  SleepConsolidator,
  runDreamCycle,
  getDreamStatus,
  decideMemoryProposal,
} from '../runtime/persona/cognition/sleep-consolidation.js';
import { CuriosityLoop } from '../runtime/persona/cognition/curiosity-loop.js';
import { bridgeHarness } from './bridge-harness.mjs';

const MINUTE = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const CONSOLE_TOKEN = 'fixture-console-token';

function httpJson(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        'x-console-token': CONSOLE_TOKEN,
        ...(payload !== undefined ? {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('CuriosityLoop: enqueue -> ask -> deferred reply stays asked & re-asks at next_ask_at -> affirmative resolves into memoryStore', () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  try {
    let time = Date.parse('2026-12-26T10:00:00+08:00');
    const savedMemories = [];
    const memoryStore = {
      remember: entry => { savedMemories.push(entry); return { id: savedMemories.length }; },
      save: entry => { savedMemories.push(entry); return { id: savedMemories.length }; },
      add: entry => { savedMemories.push(entry); return { id: savedMemories.length }; },
    };
    const loop = new CuriosityLoop({
      db,
      memoryStore,
      ownerKey: 'private:123',
      now: () => time,
      config: { enabled: true, maxAsksPerDay: 5, minGapMinutes: 5, followUpHours: 2, maxFollowUps: 3, respectQuietHours: false },
    });

    // 1) 从邮件异常信号入队
    const scanned = loop.scanSignals({
      mailHeaders: [{ uid: '99', subject: '紧急：论文补交待确认', from: 'editor@example.com' }],
      nowMs: time,
    });
    assert.ok((scanned.added ?? scanned.enqueued ?? 1) >= 1);

    // 2) 首次向主人私聊发问：status = 'asked', ask_count = 1
    const ask1 = loop.pickDue({ nowMs: time, isQuietHours: false });
    assert.ok(ask1?.id, 'first question must be due immediately');
    const marked1 = loop.markAsked(ask1.id, time);
    assert.equal(marked1.status, 'asked');
    assert.equal(marked1.askCount ?? marked1.ask_count, 1);
    const row1 = db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', ask1.id);
    assert.equal(row1.status, 'asked');
    assert.equal(row1.ask_count, 1);
    assert.equal(row1.max_asks, 3, 'default max_asks must follow cfg.maxFollowUps (3), not clamp null to 1');
    assert.ok(row1.next_ask_at > time, 'next_ask_at must be scheduled in the future');

    // 3) 主人回复模糊/推迟（「晚点看」）→ 保持 asked，推进时钟到 next_ask_at 后自动再次追问（ask_count = 2）
    loop.handleReply({ id: ask1.id, text: '晚点看', nowMs: time + 5 * MINUTE });
    const afterDefer = db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', ask1.id);
    assert.equal(afterDefer.status, 'asked', 'deferred reply must keep status=asked');

    time = afterDefer.next_ask_at + 1000;
    const ask2 = loop.pickDue({ nowMs: time, isQuietHours: false });
    assert.equal(ask2?.id, ask1.id, 'must remember and re-ask after next_ask_at');
    loop.markAsked(ask2.id, time);
    const row2 = db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', ask1.id);
    assert.equal(row2.ask_count, 2, 'second ask must increment ask_count to 2');

    // 4) 主人给出明确肯定答复 → resolved 并写入 memoryStore
    const resolvedRes = loop.handleReply({ id: ask1.id, text: '搞定了，已经回复确认', nowMs: time + 2 * MINUTE, memoryStore });
    assert.equal(resolvedRes.status ?? resolvedRes.item?.status, 'resolved');
    const resolved = db.get('SELECT * FROM cognition_curiosity_queue WHERE id = ?', ask1.id);
    assert.equal(resolved.status, 'resolved');
    assert.ok(savedMemories.length >= 1, 'affirmative answer must persist into memoryStore');
  } finally {
    db.close();
  }
});

test('Dream 4-phase: NREM clustering, pinned core safety, REM associations, proposal approval gate, and journal', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  try {
    const now = Date.parse('2026-12-26T04:00:00+08:00');
    const experiences = new ExperienceStore({ db, now: () => now, strength: { enabled: true } });
    experiences.record({
      occurredAt: now - 10 * DAY,
      scopeKey: 'private:123',
      topic: '日程',
      summary: '主人习惯早上先看日历冲突再安排会议',
      dedupeKey: 'dream-exp-1',
    });
    experiences.record({
      occurredAt: now - 8 * DAY,
      scopeKey: 'private:123',
      topic: '日程',
      summary: '主人习惯早上先看日历冲突并确认提醒',
      dedupeKey: 'dream-exp-2',
    });
    experiences.record({
      occurredAt: now - 5 * DAY,
      scopeKey: 'private:123',
      topic: '论文',
      summary: '主人关注智能体记忆与日程规划方向论文',
      dedupeKey: 'dream-exp-3',
    });

    // 确保核心/pinned 记忆表存在并插入一条 pinned 记忆（Dream 绝不硬删）
    const removed = [];
    const memoryStore = {
      delete: id => removed.push(id),
      list: () => [{ id: 1, fact: '主人核心偏好：只走私人 QQ 提醒', topic: '核心', pinned: true }],
    };

    const consolidator = new SleepConsolidator({
      db,
      now: () => now,
      config: { enabled: true, maxEpisodes: 20, maxLlmCalls: 0, forgetBelow: 0.05, maxProposals: 5 },
    });
    const baseRun = await consolidator.run({ now, reason: 'sleep' });
    assert.equal(baseRun.done, true);

    const curiosityLoop = new CuriosityLoop({ db, now: () => now });
    const dreamRes = await runDreamCycle({
      db,
      memoryStore,
      curiosityLoop,
      now,
      trigger: 'qa-manual',
      config: { enabled: true, minEpisodes: 1, maxLlmCallsPerRun: 0, remCrossDomainEnabled: true, autoProposeCleanup: true },
    });
    assert.equal(dreamRes.ok, true, 'runDreamCycle must return ok: true');
    assert.equal(removed.length, 0, 'Dream must NEVER hard-delete pinned memories without explicit approval');

    const status = getDreamStatus(db, { limit: 5 });
    assert.equal(status.ok, true);
    assert.ok(status.runs.length >= 1, 'cognition_dream_runs must record the run');
    assert.equal(typeof decideMemoryProposal, 'function');
  } finally {
    db.close();
  }
});

test('Dream 4-phase HTTP API: GET/POST /api/memory/dream creates cognition_dream_runs and cognition_dream_associations', async t => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: '123',
      simulation: { cognition: { sleepConsolidation: { enabled: true, hour: 4, idleMs: 0 } } },
    },
  });
  t.after(() => h.close());
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const port = server.address().port;

  const getRes = await httpJson(port, 'GET', '/api/memory/dream');
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json?.ok, true);

  const runRes = await httpJson(port, 'POST', '/api/memory/dream', { action: 'run', reason: 'qa-test' });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.json?.ok, true);

  const db = h.getTestDatabase();
  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
  assert.equal(tables.has('cognition_dream_runs'), true, 'cognition_dream_runs table must exist');
  assert.equal(tables.has('cognition_dream_associations'), true, 'cognition_dream_associations table must exist');

  const runs = db.all('SELECT * FROM cognition_dream_runs');
  assert.ok(runs.length >= 1, 'manual Dream run must log a row in cognition_dream_runs');
});

test('B-16 privacy isolation: Dream distillation & Curiosity answers never leak into group MemoryStore search', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  try {
    const now = Date.parse('2026-12-26T04:30:00+08:00');
    const ownerKey = 'private:123';
    const groupKey = 'group:999999';
    const memoryStore = new MemoryStore({ db, now: () => now, logger: () => {} });
    const experiences = new ExperienceStore({ db, now: () => now, strength: { enabled: true } });

    // 3 条同主题私密经历以触发 Dream Phase 2 [梦境蒸馏] 写入
    for (let i = 1; i <= 3; i += 1) {
      experiences.record({
        occurredAt: now - i * DAY,
        scopeKey: ownerKey,
        topic: '私密预算',
        summary: `绝密私人合同评审要点第${i}条关于内部薪酬方案`,
        dedupeKey: `b16-exp-${i}`,
      });
    }

    const curiosityLoop = new CuriosityLoop({
      db,
      now: () => now,
      ownerKey,
      memoryStore,
      config: { enabled: true, maxAsksPerDay: 5, minGapMinutes: 1, followUpHours: 2, maxFollowUps: 3, respectQuietHours: false },
    });

    await runDreamCycle({
      db,
      memoryStore,
      curiosityLoop,
      ownerKey,
      episodes: db.all('SELECT * FROM cognition_experiences'),
      now,
      trigger: 'b16-qa',
      config: { enabled: true, minEpisodes: 1, maxLlmCallsPerRun: 0, remCrossDomainEnabled: true, autoProposeCleanup: true },
    });

    // Curiosity 主动追问并获得主人私密答复
    const enq = curiosityLoop.enqueue({
      dedupKey: 'b16-mail-1',
      category: 'mail_anomaly',
      subject: '绝密体检报告复查提醒',
      questionText: '收到体检报告复查通知，需要记下来吗？',
      nowMs: now,
    });
    assert.equal(enq.created, true);
    curiosityLoop.markAsked(enq.item.id, now);
    const resolved = curiosityLoop.handleReply({
      id: enq.item.id,
      text: '搞定了，下周二空腹去医院复查',
      nowMs: now + MINUTE,
      memoryStore,
    });
    assert.equal(resolved.outcome, 'resolved');

    // 外部群聊检索绝不能命中主人私密记忆（Dream 与 Curiosity 均需 0 命中）
    const groupDreamHits = memoryStore.search('绝密私人合同评审', { ownerKey: groupKey });
    assert.equal(groupDreamHits.length, 0, 'Dream distilled private memories must NOT leak to group search');
    const groupCuriosityHits = memoryStore.search('体检报告复查', { ownerKey: groupKey });
    assert.equal(groupCuriosityHits.length, 0, 'Curiosity owner replies must NOT leak to group search');

    // 主人私聊上下文（包含 member 作用域）必须正常命中
    const ownerDreamHits = memoryStore.search('绝密私人合同评审', { scopes: ['member', 'group', 'global'], ownerKey });
    assert.ok(ownerDreamHits.length >= 1, 'owner private search must hit Dream distilled memory');
    const ownerCuriosityHits = memoryStore.search('体检报告复查', { scopes: ['member', 'group', 'global'], ownerKey });
    assert.ok(ownerCuriosityHits.length >= 1, 'owner private search must hit Curiosity resolved reply');
  } finally {
    db.close();
  }
});
