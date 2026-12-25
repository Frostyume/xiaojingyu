import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const EPOCH = '7'.repeat(32);

const CARD_DRAFTS = [
  '帮我核对今天日程和提醒的冲突，并建议新的空闲时段（请先预览再让我确认）',
  '帮我列出今天已逾期和待确认的委托，方便我逐条处理',
  '帮我整理今天需要关注的邮件重点，并先给出待确认的回复建议（未经我确认不要发送）',
];

const BRIEF = {
  ok: true,
  date: '2026-12-20',
  generatedAt: Date.now(),
  quietActive: false,
  headline: '今日汇总：日程与提醒有 2 处冲突；待处理委托 3 项（逾期 1 · 待确认 1）；高优未读邮件 1 封；追踪论文 2 篇。',
  sources: {
    agenda: { enabled: true, status: 'ok', count: 3, summary: '今日日历忙段 3 个，提醒冲突 2 项' },
    commitments: { enabled: true, status: 'ok', overdueCount: 1, todayCount: 1, waitingCount: 1, summary: '今日待办 3 项' },
    mail: { enabled: true, status: 'ok', priorityCount: 1, summary: '高优未读邮件 1 封' },
    papers: { enabled: true, status: 'ok', count: 2, summary: '最新追踪论文 2 篇' },
    pkm: { enabled: false, status: 'unconfigured', hitCount: 0, summary: '未开启' },
  },
  actionCards: [
    { id: 'pb_0123456789ab', priority: 1, kind: 'reschedule-conflict', title: '日程与提醒冲突 2 处，建议顺延',
      detail: '今日日历忙段 3 个，有 2 项提醒与忙段重叠；建议核对重叠提醒并顺延', source: 'agenda',
      chatDraft: CARD_DRAFTS[0], requiresConfirm: true },
    { id: 'pb_0123456789ac', priority: 2, kind: 'review-commitments', title: '处理逾期或待确认委托 2 项',
      detail: '已逾期 1 项、待你确认 1 项：提交季度报告、等待确认出差行程', source: 'commitments',
      chatDraft: CARD_DRAFTS[1], requiresConfirm: true },
    { id: 'pb_0123456789ad', priority: 3, kind: 'draft-mail-reply', title: '高优邮件：周报确认（涉及期限）',
      detail: '高优未读 1 封，最近 09:12，来自 b***@example.com；仅标题与原因，不含正文', source: 'mail',
      chatDraft: CARD_DRAFTS[2], requiresConfirm: true },
  ],
};

async function openHome(t, { briefReply, snapshotOverrides = {}, dialogFrames = [] } = {}) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch { return null; }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 860 } });
  const errors = [], network = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!/^(?:data|about):/.test(request.url())) network.push(request.url());
  });
  page.setDefaultTimeout(8000);
  const now = Date.now();
  const snapshot = {
    state: 'snapshot', taskAccess: true, appAccess: true, at: now, remainingMs: 30000, receive: 'ok', dsh: false,
    writable: true, storage: true, consolePort: 18080, volatileResult: true,
    delegations: { enabled: true, active: 2, awaiting: 0, paused: 0, blocked: 0, completedToday: 1,
      agenda: { at: now, today: { events: 2, reminders: 1, overlaps: 1 },
        tomorrow: { events: 0, reminders: 1, overlaps: 0 } } },
    ...snapshotOverrides,
  };
  await page.setContent('<html><body style="margin:0"><div id="root" class="wh-workspace" lang="zh-CN" style="height:100vh"></div></body></html>');
  await page.evaluate(() => {
    window.loaded = new Map();
    window.__ModuleLoader__ = { load: module => window.loaded.set(module.id, module) };
  });
  await page.addScriptTag({ content: client });
  await page.evaluate(({ snapshot, briefReply, epoch, dialogFrames }) => {
    const rootEl = document.querySelector('#root');
    const modules = new Map();
    window.briefCalls = [];
    window.taskCalls = [];
    window.briefReply = briefReply;
    window.snapshotValue = snapshot;
    window.taskFrames = dialogFrames;
    const clone = value => JSON.parse(JSON.stringify(value));
    const rpc = { call: async (_, method, payload) => {
      if (method === 'snapshot') return { ok: true, value: clone(window.snapshotValue) };
      if (method === 'console') {
        if (payload?.path === '/api/brief/proactive') {
          window.briefCalls.push(clone(payload));
          return clone(window.briefReply);
        }
        return { ok: true, value: { status: 200, json: {} } };
      }
      if (method === 'desktop') return { ok: true, value: { state: 'ready', messages: [], turn: '', epoch } };
      if (method === 'tasks') {
        window.taskCalls.push(clone(payload));
        const next = window.taskFrames.shift();
        return next ? { ok: true, value: clone(next) } : { ok: true, value: { state: 'snapshot' } };
      }
      return { ok: true, value: { status: 200, json: {} } };
    } };
    const entry = window.loaded.get('whale-workspace');
    const api = entry.factory(() => ({
      useRef: () => ({ current: rootEl }),
      createElement: () => null,
      useEffect: fn => { window.dispose = fn(); return window.dispose; },
    }));
    api.apply({
      slots: { inject: (_, fn) => fn(), register: (record, component) => modules.set(record.name, [record, component]) },
      connection: { isLoopback: true, generation: 1, rpc },
      layout: { selectPanel() {} },
    });
    const [record, component] = modules.get('main');
    component(record.inject());
  }, { snapshot, briefReply, epoch: EPOCH, dialogFrames });
  const homeTab = page.locator('button[aria-label="今日概览"]');
  await homeTab.waitFor({ state: 'visible' });
  await homeTab.click();
  await page.locator('.wh-body[data-page="home"]').waitFor({ state: 'attached' });
  return { page, errors, network };
}

test('home proactive brief: renders headline, five source pills, action cards and refreshes read-only', async t => {
  const ui = await openHome(t, { briefReply: { ok: true, value: { status: 200, json: BRIEF } } });
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const panel = page.locator('.wh-proactive-brief');
  await panel.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('.wh-proactive-headline')?.textContent.includes('今日汇总'));

  assert.equal(await panel.getAttribute('aria-label'), '跨源行动简报');
  assert.equal(await panel.locator('.wh-proactive-head h3').innerText(), '跨源行动简报');
  assert.equal(await panel.locator('.wh-proactive-date').innerText(), BRIEF.date);
  assert.equal(await panel.locator('.wh-proactive-headline').innerText(), BRIEF.headline);

  const pills = panel.locator('.wh-proactive-source');
  assert.equal(await pills.count(), 5);
  assert.deepEqual(await pills.evaluateAll(list => list.map(el => el.dataset.source)), ['agenda', 'commitments', 'mail', 'papers', 'pkm']);
  assert.deepEqual(await pills.evaluateAll(list => list.map(el => el.dataset.enabled)), ['true', 'true', 'true', 'true', 'false']);
  const pillTexts = await pills.allInnerTexts();
  assert.ok(pillTexts[0].includes('日程 · 3 个忙段'), pillTexts[0]);
  assert.ok(pillTexts[1].includes('委托 · 3 项'), pillTexts[1]);
  assert.ok(pillTexts[2].includes('邮件 · 1 封'), pillTexts[2]);
  assert.ok(pillTexts[3].includes('论文 · 2 篇'), pillTexts[3]);
  assert.ok(pillTexts[4].includes('知识库 · 未开启'), pillTexts[4]);
  assert.match(await panel.locator('.wh-proactive-sources-meta').innerText(), /数据源已开启 4 \/ 5/);

  const cards = panel.locator('.wh-brief-action-card');
  assert.equal(await cards.count(), 3);
  assert.deepEqual(await cards.evaluateAll(list => list.map(el => el.dataset.kind)),
    ['reschedule-conflict', 'review-commitments', 'draft-mail-reply']);
  const firstText = await cards.nth(0).innerText();
  for (const expected of ['日程与提醒冲突 2 处，建议顺延', '需确认才执行', '带去对话预览']) {
    assert.ok(firstText.includes(expected), expected);
  }
  assert.equal(await cards.nth(0).getByRole('button', { name: '带去对话预览', exact: true }).isVisible(), true);
  assert.equal(await cards.nth(1).getByRole('button', { name: '带去对话预览', exact: true }).isVisible(), true);

  // 新面板追加在「今日概览」现有卡片之后（页面底部），不替换原有 drawBrief / 连接状态 / 委托状态卡片。
  const layout = await page.locator('.wh-body[data-page="home"]').evaluate(el => {
    const content = el.querySelector(':scope > section');
    const brief = content.querySelector('.wh-proactive-brief');
    const children = [...content.children];
    const text = content.textContent;
    return {
      last: children.indexOf(brief) === children.length - 1,
      hasStatus: text.includes('QQ 接收') && text.includes('DSH 连接诊断'),
      hasDelegations: text.includes('今日委托') || text.includes('委托状态'),
    };
  });
  assert.deepEqual(layout, { last: true, hasStatus: true, hasDelegations: true });

  // 打开即只读 GET 一次；点「刷新简报」再发一次 GET，没有写操作。
  const callsBefore = await page.evaluate(() => window.briefCalls);
  assert.ok(callsBefore.length >= 1);
  assert.deepEqual(callsBefore[0], { method: 'GET', path: '/api/brief/proactive' });
  assert.equal(callsBefore.every(call => call.method === 'GET' && call.path === '/api/brief/proactive'), true);
  await panel.getByRole('button', { name: '刷新简报', exact: true }).click();
  await page.waitForFunction(count => window.briefCalls.length > count, callsBefore.length);
  assert.equal((await page.evaluate(() => window.briefCalls)).every(call => call.method === 'GET' && call.path === '/api/brief/proactive'), true);
  assert.deepEqual(await page.evaluate(() => window.taskCalls), []);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('action card 带去对话预览 navigates to 与我对话, prefills chatDraft only after grant and never auto-sends', async t => {
  const now = Date.now();
  const dialogFrames = [
    { state: 'pending', code: 'abcdef123456', until: now + 120000, remainingMs: 120000 },
    { state: 'ready', until: now + 300000, remainingMs: 300000,
      dialog: { model: 'offline', messages: [{ role: 'user', text: '既有合成消息', cards: [] }] } },
  ];
  const ui = await openHome(t, { briefReply: { ok: true, value: { status: 200, json: BRIEF } }, dialogFrames });
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  await page.waitForFunction(() => document.querySelectorAll('.wh-brief-action-card').length === 3);

  const draft = CARD_DRAFTS[0];
  await page.locator('.wh-brief-action-card').first().getByRole('button', { name: '带去对话预览', exact: true }).click();

  // 跳转到「与我对话」：只带过去待填入的草稿，不自动连接、不自动发送、不写库。
  await page.waitForFunction(() => document.querySelector('.wh-body')?.dataset.page === 'chat');
  assert.equal(await page.locator('button[aria-label="与我对话"]').getAttribute('aria-current'), 'page');
  await page.getByText('待填入“' + draft + '”。连接后请核对，再按“发送”。', { exact: false }).waitFor({ state: 'visible' });
  assert.deepEqual(await page.evaluate(() => window.taskCalls), [], '点击行动卡本身不得发起任何任务/写入 RPC');

  // 走既有的 QQ 授权对话流程：连接对话 → 待授权 → 检查授权 → 草稿框填入 chatDraft。
  await page.getByRole('button', { name: '连接对话', exact: true }).click();
  await page.getByRole('button', { name: '检查授权', exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '检查授权', exact: true }).click();
  const input = page.getByLabel('给小鲸鱼的消息');
  await input.waitFor({ state: 'visible' });
  await page.waitForFunction(text => document.querySelector('textarea[aria-label="给小鲸鱼的消息"]')?.value === text, draft);
  assert.equal(await input.inputValue(), draft);

  const taskCalls = await page.evaluate(() => window.taskCalls);
  assert.deepEqual(taskCalls.map(call => call.request?.op), ['dialogConnect', 'dialogRead']);
  assert.equal(taskCalls.some(call => call.request?.op === 'dialogSend'), false, '绝不自动发送草稿');
  const logText = await page.locator('.wh-dialog-log').innerText();
  assert.equal(logText.includes(draft), false, '草稿未被自动发进消息记录');
  assert.equal(logText.includes('既有合成消息'), true, '既有对话内容正常显示');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());
});

test('home proactive brief: request failure and missing console port degrade gracefully without breaking 今日概览', async t => {
  const ui = await openHome(t, { briefReply: { ok: false, error: { code: 'unavailable', message: 'offline' } } });
  if (!ui) return t.skip(SKIP);
  const { page, errors, network } = ui;
  const panel = page.locator('.wh-proactive-brief');
  await panel.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('.wh-proactive-status')?.textContent.includes('跨源简报暂不可用'));
  const statusText = await panel.locator('.wh-proactive-status').innerText();
  assert.match(statusText, /跨源简报暂不可用/);
  assert.equal(await panel.locator('.wh-brief-action-card').count(), 0, '失败时不渲染假卡片');
  const homeText = await page.locator('.wh-body[data-page="home"] > section').innerText();
  assert.ok(homeText.includes('QQ 接收') && homeText.includes('DSH 连接诊断'), '既有今日概览卡片保持可见');
  assert.ok(homeText.includes('今日委托') || homeText.includes('委托状态'), '既有委托卡片保持可见');

  // 恢复：把桩改回成功响应，点「刷新简报」即可重新汇总。
  await page.evaluate(brief => { window.briefReply = { ok: true, value: { status: 200, json: brief } }; }, BRIEF);
  await panel.getByRole('button', { name: '刷新简报', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-proactive-headline')?.textContent.includes('今日汇总'));
  assert.equal(await panel.locator('.wh-brief-action-card').count(), 3);

  // HTTP 500 / 非 JSON 约定响应：同样优雅降级。
  await page.evaluate(() => { window.briefReply = { ok: true, value: { status: 500, json: { ok: false } } }; });
  await panel.getByRole('button', { name: '刷新简报', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wh-proactive-status')?.textContent.includes('跨源简报暂不可用'));
  assert.equal(await panel.locator('.wh-brief-action-card').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  await page.evaluate(() => window.dispose());

  // 未核对到控制台端口：不发请求，直接给出优雅提示，其余今日概览不受影响。
  const noPort = await openHome(t, { briefReply: { ok: true, value: { status: 200, json: BRIEF } }, snapshotOverrides: { consolePort: null } });
  if (!noPort) return;
  await noPort.page.locator('.wh-proactive-brief .wh-proactive-status').waitFor({ state: 'visible' });
  const msg = await noPort.page.locator('.wh-proactive-brief .wh-proactive-status').innerText();
  assert.match(msg, /尚未核对到本机控制台端口|本机控制台未连接/);
  assert.deepEqual(await noPort.page.evaluate(() => window.briefCalls), [], '端口未核实时不得请求简报接口');
  assert.deepEqual(noPort.errors, []);
  assert.deepEqual(noPort.network, []);
  await noPort.page.evaluate(() => window.dispose());
});
