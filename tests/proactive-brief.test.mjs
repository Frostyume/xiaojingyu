import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './bridge-harness.mjs';
import {
  BRIEF_LIMITS,
  buildProactiveBrief,
  selectPkmKeywords,
} from '../runtime/kernel/proactive-brief.js';
import * as proactiveBrief from '../runtime/kernel/proactive-brief.js';
import { latestTodayTasks, todayRows } from '../runtime/kernel/today-plan.js';
import { mailBrief } from '../runtime/kernel/mail-brief.js';
import { createMailVault } from '../runtime/kernel/mail-vault.js';
import { createPkmIndex } from '../runtime/kernel/pkm-index.js';

const briefGlobals = { ...proactiveBrief, latestTodayTasks, todayRows, mailBrief, createMailVault, createPkmIndex };
const NOW = new Date(2026, 11, 20, 9, 30, 0).getTime();

const FULL_INPUT = () => ({
  now: NOW,
  date: '2026-12-20',
  quietActive: false,
  agenda: {
    enabled: true, busyCount: 3, conflictCount: 2, freeHint: '下午 15:00 后有空档',
    intervals: [{ start: NOW, end: NOW + 1800000 }],
  },
  commitments: {
    enabled: true,
    overdue: [{ title: '提交季度报告' }, { title: '回复导师邮件' }],
    today: [{ title: '晚上八点锻炼', time: '20:00' }],
    waiting: [{ title: '等待确认出差行程' }],
  },
  mail: { enabled: true, priority: [{ subject: '周报确认', from: 'boss@example.com', time: '09:12', reason: '涉及期限' }] },
  papers: {
    enabled: true,
    recent: [{ id: '2501.00001', title: 'Attention Is All You Need', topic: 'cs.CL', url: 'https://arxiv.org/abs/2501.00001' }],
  },
  pkm: {
    enabled: true,
    hits: [{ refId: 'k_0123456789abcdef', relPath: 'notes/weekly.md', heading: '季度复盘', snippet: '季度报告要点整理' }],
  },
});

test('BRIEF_LIMITS exposes the frozen contract values', () => {
  assert.equal(Object.isFrozen(BRIEF_LIMITS), true);
  assert.deepEqual({ ...BRIEF_LIMITS }, {
    maxActionCards: 3,
    maxItemsPerSource: 5,
    maxTitleChars: 96,
    maxDetailChars: 180,
    maxPromptChars: 240,
  });
});

test('buildProactiveBrief: all five sources hit, caps at three cards sorted by priority with stable ids', () => {
  const result = buildProactiveBrief(FULL_INPUT());
  assert.equal(result.ok, true);
  assert.equal(result.date, '2026-12-20');
  assert.equal(result.generatedAt, NOW);
  assert.equal(result.quietActive, false);
  assert.ok(result.headline.includes('今日汇总'), result.headline);
  assert.ok(result.headline.includes('日程与提醒有 2 处冲突'), result.headline);
  assert.ok(result.headline.includes('待处理委托 3 项'), result.headline);

  assert.deepEqual(result.sources.agenda, {
    enabled: true, status: 'ok', count: 3, summary: '今日日历忙段 3 个，提醒冲突 2 项；下午 15:00 后有空档',
  });
  assert.equal(result.sources.commitments.enabled, true);
  assert.equal(result.sources.commitments.status, 'ok');
  assert.equal(result.sources.commitments.overdueCount, 2);
  assert.equal(result.sources.commitments.todayCount, 1);
  assert.equal(result.sources.commitments.waitingCount, 1);
  assert.match(result.sources.commitments.summary, /今日待办 4 项：已逾期 2、今日待提醒 1、待你确认 1/);
  assert.deepEqual(result.sources.mail, {
    enabled: true, status: 'ok', priorityCount: 1, summary: '高优未读邮件 1 封（仅统计标题与原因，不读取正文）',
  });
  assert.equal(result.sources.papers.enabled, true);
  assert.equal(result.sources.papers.status, 'ok');
  assert.equal(result.sources.papers.count, 1);
  assert.equal(result.sources.pkm.enabled, true);
  assert.equal(result.sources.pkm.status, 'ok');
  assert.equal(result.sources.pkm.hitCount, 1);

  // 5 路全部满足条件，也只输出优先级最高的 3 张。
  assert.equal(result.actionCards.length, 3);
  assert.deepEqual(result.actionCards.map((card) => card.priority), [1, 2, 3]);
  assert.deepEqual(result.actionCards.map((card) => card.kind), ['reschedule-conflict', 'review-commitments', 'draft-mail-reply']);
  assert.deepEqual(result.actionCards.map((card) => card.source), ['agenda', 'commitments', 'mail']);
  const expectedDrafts = [
    '帮我核对今天日程和提醒的冲突，并建议新的空闲时段（请先预览再让我确认）',
    '帮我列出今天已逾期和待确认的委托，方便我逐条处理',
    '帮我整理今天需要关注的邮件重点，并先给出待确认的回复建议（未经我确认不要发送）',
  ];
  assert.deepEqual(result.actionCards.map((card) => card.chatDraft), expectedDrafts);
  for (const card of result.actionCards) {
    assert.match(card.id, /^pb_[a-f0-9]{12}$/);
    assert.equal(card.requiresConfirm, true);
    assert.deepEqual(Object.keys(card).sort(), ['chatDraft', 'detail', 'id', 'kind', 'priority', 'requiresConfirm', 'source', 'title']);
    assert.ok(Array.from(card.title).length <= BRIEF_LIMITS.maxTitleChars);
    assert.ok(Array.from(card.detail).length <= BRIEF_LIMITS.maxDetailChars);
  }
  assert.equal(new Set(result.actionCards.map((card) => card.id)).size, 3);
  assert.match(result.actionCards[0].title, /日程与提醒冲突 2 处/);
  assert.match(result.actionCards[1].detail, /提交季度报告/);
  assert.match(result.actionCards[2].title, /周报确认.*涉及期限/);
  assert.equal(JSON.stringify(result).includes('alice@'), false);
  assert.ok(!JSON.stringify(result).includes('boss@example.com'), '发件人须脱敏');
  assert.ok(JSON.stringify(result).includes('b***@example.com'));

  // 确定性：相同输入重复构建结果完全一致。
  assert.deepEqual(buildProactiveBrief(FULL_INPUT()), result);
});

test('buildProactiveBrief: missing sources degrade to unconfigured, empty data yields no fabricated cards', () => {
  const empty = buildProactiveBrief();
  assert.equal(empty.ok, true);
  assert.equal(empty.headline, '今日暂无待处理冲突或高优事项');
  assert.deepEqual(empty.actionCards, []);
  assert.equal(empty.quietActive, false);
  assert.match(empty.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Number.isSafeInteger(empty.generatedAt) && empty.generatedAt > 0);
  assert.deepEqual(empty.sources.agenda, { enabled: false, status: 'unconfigured', count: 0, summary: '未开启' });
  assert.deepEqual(empty.sources.commitments, {
    enabled: false, status: 'unconfigured', overdueCount: 0, todayCount: 0, waitingCount: 0, summary: '未开启',
  });
  assert.deepEqual(empty.sources.mail, { enabled: false, status: 'unconfigured', priorityCount: 0, summary: '未开启' });
  assert.deepEqual(empty.sources.papers, { enabled: false, status: 'unconfigured', count: 0, summary: '未开启' });
  assert.deepEqual(empty.sources.pkm, { enabled: false, status: 'unconfigured', hitCount: 0, summary: '未开启' });

  // 畸形输入不抛错，同样降级为未开启。
  for (const bad of [null, [], 'x', 123, { agenda: [], commitments: 'x', mail: 5, papers: null, pkm: {} }]) {
    const result = buildProactiveBrief(bad);
    assert.equal(result.ok, true);
    assert.deepEqual(result.actionCards, []);
    for (const key of ['agenda', 'commitments', 'mail', 'papers', 'pkm']) {
      assert.equal(result.sources[key].enabled, false, key);
      assert.equal(result.sources[key].status, 'unconfigured', key);
    }
  }

  // enabled:false 的源即便带数据也不产生卡片。
  const offWithData = buildProactiveBrief({
    now: NOW,
    agenda: { enabled: false, busyCount: 9, conflictCount: 9 },
    commitments: { enabled: false, overdue: [{ title: '不应出现' }], waiting: [{ title: '不应出现' }] },
    mail: { enabled: false, priority: [{ subject: '不应出现', reason: 'x' }] },
    papers: { enabled: false, recent: [{ title: '不应出现' }] },
    pkm: { enabled: false, hits: [{ relPath: 'a.md', heading: '不应出现' }] },
  });
  assert.deepEqual(offWithData.actionCards, []);
  assert.equal(JSON.stringify(offWithData).includes('不应出现'), false);

  // 已开启但为空：status=empty，不编造假任务。
  const enabledEmpty = buildProactiveBrief({
    now: NOW,
    agenda: { enabled: true, busyCount: 0, conflictCount: 0 },
    commitments: { enabled: true, overdue: [], today: [], waiting: [] },
    mail: { enabled: true, priority: [] },
    papers: { enabled: true, recent: [] },
    pkm: { enabled: true, hits: [] },
  });
  assert.deepEqual(enabledEmpty.actionCards, []);
  assert.equal(enabledEmpty.headline, '今日暂无待处理冲突或高优事项');
  for (const key of ['agenda', 'commitments', 'mail', 'papers', 'pkm']) {
    assert.equal(enabledEmpty.sources[key].enabled, true, key);
    assert.equal(enabledEmpty.sources[key].status, 'empty', key);
  }
});

test('buildProactiveBrief: partial sources produce only matching cards (papers + pkm priority 4/5, today-only commitments no card)', () => {
  const papersOnly = buildProactiveBrief({
    now: NOW,
    papers: { enabled: true, recent: [{ id: '2501.00001', title: 'Attention Is All You Need', topic: 'cs.CL' }] },
    pkm: { enabled: true, hits: [{ refId: 'k_0123456789abcdef', relPath: 'notes/a.md', heading: '注意力笔记', snippet: '速读摘要' }] },
  });
  assert.deepEqual(papersOnly.actionCards.map((card) => card.kind), ['save-paper-reading', 'review-pkm-note']);
  assert.deepEqual(papersOnly.actionCards.map((card) => card.priority), [4, 5]);
  assert.equal(papersOnly.actionCards[0].chatDraft, '帮我速读最新追踪的这篇论文，如果值得跟进再生成加入阅读清单的确认卡片');
  assert.equal(papersOnly.actionCards[1].chatDraft, '结合我最近相关的本地笔记，帮我整理今天的复盘要点');
  assert.ok(papersOnly.actionCards[1].title.includes('注意力笔记'));
  assert.ok(papersOnly.actionCards[1].detail.includes('notes/a.md'));
  assert.deepEqual(papersOnly.actionCards[1].source, 'pkm');

  // 仅「今日待提醒」不触发 review-commitments（规则只针对逾期 + 待确认）。
  const todayOnly = buildProactiveBrief({
    now: NOW,
    commitments: { enabled: true, overdue: [], today: [{ title: '晚上八点锻炼', time: '20:00' }], waiting: [] },
  });
  assert.deepEqual(todayOnly.actionCards, []);
  assert.equal(todayOnly.sources.commitments.status, 'ok');
  assert.equal(todayOnly.sources.commitments.todayCount, 1);
  assert.match(todayOnly.headline, /今日待提醒 1 项/);

  // 只有等待确认也触发第 2 张卡。
  const waitingOnly = buildProactiveBrief({
    now: NOW,
    commitments: { enabled: true, overdue: [], today: [], waiting: [{ title: '等待确认出差行程' }] },
  });
  assert.deepEqual(waitingOnly.actionCards.map((card) => card.kind), ['review-commitments']);

  // 静默期：quietActive 透传并在 headline 前标注。
  const quiet = buildProactiveBrief({ ...FULL_INPUT(), quietActive: true });
  assert.equal(quiet.quietActive, true);
  assert.match(quiet.headline, /^夜间静默中 · 今日汇总：/);
});

test('buildProactiveBrief: redacts Windows paths, credentials and control characters everywhere; truncates within limits', () => {
  const dirty = buildProactiveBrief({
    now: NOW,
    date: '2026-12-20',
    agenda: { enabled: true, busyCount: 1, conflictCount: 1, freeHint: '见 C:\\Users\\secret\\a.md 与 sk-1234567890abcdef' },
    commitments: {
      enabled: true,
      overdue: [{ title: '改 C:\\Users\\secret\\a.md 用 sk-1234567890abcdef 提交\u202e隐藏' }],
      today: [],
      waiting: [{ title: 'bearer abc.def/+=' }],
    },
    mail: {
      enabled: true,
      priority: [{ subject: '请查收 C:\\Users\\secret\\a.md', from: 'x@y.com', time: '09:00', reason: '含 sk-1234567890abcdef' }],
    },
    papers: {
      enabled: true,
      recent: [{ id: 'ghp_abcdef123456', title: 'leak sk-1234567890abcdef token', topic: 'cs.AI', url: 'https://' + 'user' + ':' + 'pass@example.com/x' }],
    },
    pkm: {
      enabled: true,
      hits: [{ refId: 'k_0123456789abcdef', relPath: 'C:\\Users\\secret\\a.md', heading: 'sk-1234567890abcdef', snippet: 'ghp_abcdef123456 与 C:\\Users\\secret\\a.md' }],
    },
  });
  const serialized = JSON.stringify(dirty);
  for (const needle of ['C:\\Users\\secret\\a.md', 'C:\\\\Users\\\\secret', 'sk-1234567890abcdef', 'ghp_abcdef123456', 'bearer abc', 'user:pass', 'secret']) {
    assert.equal(serialized.includes(needle), false, `脱敏失败：${needle}`);
  }
  assert.ok(serialized.includes('[path]'));
  assert.ok(serialized.includes('[redacted]'));
  assert.equal(serialized.includes('\u202e'), false, '双向控制符须被清除');
  assert.equal(/[\u202a-\u202e\u2066-\u2069]/.test(serialized), false);
});

test('buildProactiveBrief: long titles/details are truncated by code points within published limits', () => {
  const longTitle = '超长标题'.repeat(60);
  const longDetail = '细节'.repeat(200);
  const result = buildProactiveBrief({
    now: NOW,
    commitments: { enabled: true, overdue: [{ title: longTitle }], waiting: [] },
    pkm: { enabled: true, hits: [{ refId: 'k_1', relPath: 'notes/a.md', heading: longTitle, snippet: longDetail }] },
    papers: { enabled: true, recent: [{ title: longTitle, topic: 'cs.CL' }] },
  });
  assert.ok(result.actionCards.length >= 2);
  for (const card of result.actionCards) {
    assert.ok(Array.from(card.title).length <= BRIEF_LIMITS.maxTitleChars, card.kind);
    assert.ok(Array.from(card.detail).length <= BRIEF_LIMITS.maxDetailChars, card.kind);
    assert.ok(Array.from(card.chatDraft).length <= BRIEF_LIMITS.maxPromptChars, card.kind);
  }
  assert.ok(result.actionCards.some((card) => card.title.endsWith('…')), '超长标题应带省略号截断');
  assert.ok(result.sources.pkm.summary.length <= BRIEF_LIMITS.maxDetailChars);
});

test('selectPkmKeywords: at most three deterministic 2–24 char keywords from commitments and papers', () => {
  const keywords = selectPkmKeywords({ commitments: FULL_INPUT().commitments, papers: FULL_INPUT().papers });
  assert.deepEqual(keywords, ['提交季度报告', '回复导师邮件', '晚上八点锻炼']);
  assert.deepEqual(selectPkmKeywords({ commitments: FULL_INPUT().commitments, papers: FULL_INPUT().papers }), keywords);
  assert.ok(keywords.length <= 3);

  const fromPaper = selectPkmKeywords({ papers: { recent: [{ title: 'Attention Is All You Need' }] } });
  assert.deepEqual(fromPaper, ['Attention', 'Need']);
  for (const word of fromPaper) {
    const length = Array.from(word).length;
    assert.ok(length >= 2 && length <= 24, word);
  }

  // 空输入、停止词、数字与脱敏残留都不会变成关键词；路径/凭据绝不进入关键词。
  assert.deepEqual(selectPkmKeywords({}), []);
  assert.deepEqual(selectPkmKeywords(), []);
  assert.deepEqual(selectPkmKeywords({ commitments: { today: [{ title: 'the and of' }] } }), []);
  const dirty = selectPkmKeywords({ commitments: { today: [{ title: 'C:\\Users\\secret\\a.md sk-1234567890abcdef' }] } });
  assert.deepEqual(dirty, []);
  // 支持纯字符串数组输入。
  const strings = selectPkmKeywords({ commitments: { overdue: ['季度复盘计划'] }, papers: ['Forecast'] });
  assert.ok(strings.includes('季度复盘计划'));
  assert.ok(strings.includes('Forecast'));
  assert.ok(strings.length <= 3);
});

function request(port, pathname, { method = 'GET', token = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { host: `127.0.0.1:${port}` };
    if (token) headers['x-console-token'] = token;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers.origin = `http://127.0.0.1:${port}`;
    }
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function startHarness(t, options) {
  const h = await bridgeHarness({ globals: briefGlobals, ...options });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await h.close();
  });
  server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const token = String(h.cfg.consoleToken);
  return { h, call: (pathname, opts = {}) => request(port, pathname, { token, ...opts }), port };
}

test('bridge route GET /api/brief/proactive: guarded by console auth, returns ok with complete five-source structure', async t => {
  const { call, port, h } = await startHarness(t, {
    config: { simulation: { innerLife: { enabled: true }, commitments: { enabled: true } } },
  });
  const anonymous = await request(port, '/api/brief/proactive');
  assert.equal(anonymous.status, 401, '未带控制台令牌必须 401');

  const res = await call('/api/brief/proactive');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.match(res.json.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Number.isSafeInteger(res.json.generatedAt) && res.json.generatedAt > 0);
  assert.equal(typeof res.json.quietActive, 'boolean');
  assert.equal(res.json.quietActive, false, '离线夹具已关闭夜间静默');
  assert.equal(typeof res.json.headline, 'string');
  assert.ok(res.json.headline.length > 0);
  assert.deepEqual(res.json.actionCards, [], '离线夹具无数据时不得编造行动卡');
  assert.equal(res.json.headline, '今日暂无待处理冲突或高优事项');
  assert.deepEqual(Object.keys(res.json.sources).sort(), ['agenda', 'commitments', 'mail', 'papers', 'pkm']);
  for (const key of ['agenda', 'commitments', 'mail', 'papers', 'pkm']) {
    const source = res.json.sources[key];
    assert.equal(typeof source.enabled, 'boolean', key);
    assert.equal(typeof source.status, 'string', key);
    assert.match(source.status, /^(?:ok|empty|unconfigured)$/, key);
    assert.equal(typeof source.summary, 'string', key);
  }
  // 夹具未启用日历/论文/PKM/邮箱授权：缺失源降级为 enabled:false，不抛 500。
  assert.equal(res.json.sources.agenda.enabled, false);
  assert.equal(res.json.sources.agenda.status, 'unconfigured');
  assert.equal(res.json.sources.mail.enabled, false);
  assert.equal(res.json.sources.papers.enabled, false);
  assert.equal(res.json.sources.pkm.enabled, false);
  // 委托已开启：服务可读但无任务 → enabled:true + empty。
  assert.equal(res.json.sources.commitments.enabled, true);
  assert.equal(res.json.sources.commitments.status, 'empty');
  assert.equal(res.json.sources.commitments.overdueCount, 0);
  assert.equal(res.json.sources.commitments.todayCount, 0);
  assert.equal(res.json.sources.commitments.waitingCount, 0);
  assert.equal(res.text.includes(String(h.cfg.consoleToken)), false, '响应不得包含控制台令牌');
});

test('bridge route GET /api/brief/proactive: disabled sources stay unconfigured and a throwing collector degrades without 500', async t => {
  const disabled = await startHarness(t, { config: {} });
  const off = await disabled.call('/api/brief/proactive');
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.ok, true);
  assert.equal(off.json.sources.commitments.enabled, false);
  assert.equal(off.json.sources.commitments.status, 'unconfigured');

  // 注入会抛错的 todayRows：委托源必须被单独捕获降级，接口仍 200。
  const faulted = await startHarness(t, {
    config: { simulation: { commitments: { enabled: true } } },
    globals: { ...briefGlobals, todayRows: () => { throw new Error('fixture-collector-boom'); } },
  });
  const res = await faulted.call('/api/brief/proactive');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.sources.commitments.enabled, false);
  assert.equal(res.json.sources.commitments.status, 'unconfigured');
  assert.equal(res.text.includes('fixture-collector-boom'), false, '异常细节不得泄露给客户端');
});
