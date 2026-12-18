import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

const settled = async (ui, pattern) => {
  await ui.page.waitForFunction(
    source => new RegExp(source).test(document.querySelector('.wh-center .wh-live-status')?.textContent || ''),
    pattern.source,
  );
};

function usageFixtures() {
  const now = Date.UTC(2026, 11, 17, 10, 0);
  const summary = {
    ok: true,
    symbol: '¥',
    nowTier: { tier: 'peak', tierLabel: '高峰时段', estimated: true, model: 'custom-fast' },
    ledger: { pendingBudget: 2, journalDirty: true },
    totals: {
      cost: 12.34,
      byTier: { peak: 8.1, off: 4.24 },
      totalTokens: 15000,
      inputTokens: 12000,
      cacheHitRate: 0.75,
      avgCostPerTurn: 0.0045,
      turns: 20,
      steps: 42,
      unattributedCost: 1.5,
      estimated: true,
      buckets: { cacheHit: 9000, cacheMiss: 3000, output: 3000 },
    },
    conversations: [
      { key: 'group:111', turns: 10, steps: 20, cost: 8.0, buckets: { cacheMiss: 1000, cacheHit: 3000, output: 1000 } },
      { key: 'private:222', turns: 6, steps: 14, cost: 3.0, buckets: { cacheMiss: 500, cacheHit: 1500, output: 500 } },
      { key: 'internal:daily', turns: 4, steps: 8, cost: 1.34, buckets: { cacheMiss: 200, cacheHit: 800, output: 300 } },
    ],
    priceTable: {
      version: '2026-12',
      holidayCount: 11,
      peakWindows: [[9, 12], [14, 18]],
      models: { 'deepseek-chat': { label: 'DeepSeek', off: { cacheHit: 0.2, cacheMiss: 2, output: 3 } } },
    },
  };
  const series = {
    ok: true,
    symbol: '¥',
    bucketMs: 1800000,
    estimated: true,
    offChartCost: 0.85,
    offChartTokens: 2100,
    countedSamples: 0,
    busiest: { t: now, cost: 0.0045 },
    buckets: [
      { t: now - 1800000, cost: 0, tokens: 0, turns: 0, steps: 0, cacheMiss: 0, cacheHit: 0, output: 0, tier: 'off', keys: [] },
      { t: now, cost: 0.0045, tokens: 1200, turns: 2, steps: 3, cacheMiss: 200, cacheHit: 800, output: 200, tier: 'peak', keys: ['group:111'] },
    ],
  };
  const recent = {
    ok: true,
    symbol: '¥',
    entries: [{ time: now, key: 'group:111', turn: 1, step: 1, cacheMiss: 100, cacheHit: 400, output: 50, cost: 0.0025, tier: 'peak' }],
  };
  const turnsByKey = {
    'group:111': {
      ok: true,
      key: 'group:111',
      symbol: '¥',
      attributedCost: 6.5,
      unattributedCost: 1.5,
      turns: [{ turn: 1, endedAt: now, steps: 2, cost: 0.0045, tier: 'peak', buckets: { cacheMiss: 100, cacheHit: 300, output: 50 } }],
    },
    'private:222': {
      ok: true,
      key: 'private:222',
      symbol: '¥',
      attributedCost: 3.0,
      unattributedCost: 0,
      turns: [{ turn: 7, endedAt: now, steps: 1, cost: 0.002, tier: 'mixed', buckets: { cacheMiss: 50, cacheHit: 150, output: 20 } }],
    },
  };
  return { summary, series, recent, turnsByKey };
}

test('usage: tiles, warnings, chart, conversation types, turn persistence across refresh, prices, and reset', async t => {
  const data = usageFixtures();
  let resetCalls = 0;
  let resetFail = true;
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path.startsWith('/api/tokens/summary')) return { status: 200, json: data.summary };
      if (path.startsWith('/api/tokens/series')) return { status: 200, json: data.series };
      if (path.startsWith('/api/tokens/recent')) return { status: 200, json: data.recent };
      if (path.startsWith('/api/tokens/turns')) {
        const key = new URL('http://local' + path).searchParams.get('key');
        return { status: 200, json: data.turnsByKey[key] || { ok: true, key, turns: [], attributedCost: 0, unattributedCost: 0 } };
      }
      if (path === '/api/tokens/reset' && method === 'POST') {
        resetCalls++;
        if (resetFail) return { status: 503, json: { ok: false, error: '未能清空用量账本，请检查待补记预算和账本文件' } };
        data.summary = { ...data.summary, ledger: {}, totals: { ...data.summary.totals, cost: 0, unattributedCost: 0, estimated: false }, conversations: [] };
        return { status: 200, json: { ok: true } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('令牌与花费');

  const bodyText = await page.locator('.wh-center-body').innerText();
  // U1 & U2 & U3
  for (const expected of [
    '高峰 ¥8.10 ｜ 空闲 ¥4.24',
    '输入 1.2 万 ｜ 输出 3,000',
    '命中 9,000 ｜ 未命中 3,000',
    '¥0.0045',
    '20 轮 ｜ 42 步 ｜ 当前高峰时段',
    '预算待补记 2 条，今日用量可能偏低',
    '用量明细未能完整保存或核实，请检查账本文件',
    '其中 ¥1.50 来自更早的回合',
    '按 deepseek-flash 兜底价估算',
  ]) assert.ok(bodyText.includes(expected), 'missing usage text: ' + expected);

  // U4: chart hint, off-chart, countedSamples===0, legend, tooltip
  for (const expected of [
    '窗口内合计 ｜ 每格 30 分钟 ｜ 最贵一格：',
    '⚠️ 含按兜底价估算的模型',
    '另有 ¥0.85（约 2,100 token）属于更早的历史',
    '所选时间窗内没有采样',
    '空闲时段',
    '高峰时段（单价 ×2）',
    '跨时段',
  ]) assert.ok(bodyText.includes(expected), 'missing chart text: ' + expected);
  const tooltip = await page.locator('.wh-chart title').last().textContent();
  assert.match(tooltip || '', /未命中输入：200 ｜ 命中输入：800 ｜ 输出：200/);
  assert.match(tooltip || '', /会话：group:111/);

  // U5 & U7: internal: label, share bar, auto-loaded first turns, scope header
  const convRows = page.locator('.wh-panel', { hasText: '按会话（群 / 私聊）' });
  const convText = await convRows.innerText();
  assert.ok(convText.includes('内部'));
  assert.ok(await convRows.locator('.wh-us-bar').count() === 3);
  assert.ok(ui.calls.filter(c => c.path.startsWith('/api/tokens/turns')).length === 1);
  assert.ok(convText.includes('group:111 ｜ 共 1 轮可追溯 ｜ 已归属 ¥6.50 ｜ 未逐轮归属 ¥1.50'));
  assert.ok(convText.includes('75.0%'));

  // U6: click private:222, then refresh本页 (simulating poll) preserves selection without re-fetching turns
  await convRows.locator('button.wh-us-key-btn', { hasText: 'private:222' }).click();
  await convRows.getByText('private:222 ｜ 共 1 轮可追溯 ｜ 已归属 ¥3.00').waitFor();
  assert.ok((await convRows.innerText()).includes('跨时段'));
  const turnsBefore = ui.calls.filter(c => c.path.startsWith('/api/tokens/turns')).length;
  await page.getByRole('button', { name: '刷新本页' }).click();
  await settled(ui, /^令牌与花费 · /);
  assert.equal(ui.calls.filter(c => c.path.startsWith('/api/tokens/turns')).length, turnsBefore);
  assert.ok((await page.locator('.wh-panel', { hasText: '按会话（群 / 私聊）' }).innerText()).includes('private:222 ｜ 共 1 轮可追溯'));

  // U9: price table formatting
  const priceText = await page.locator('.wh-panel', { has: page.locator('h3', { hasText: '价目表' }) }).innerText();
  assert.ok(priceText.includes('9:00-12:00、14:00-18:00'));
  assert.ok(priceText.includes('已内置 11 天假期'));
  assert.ok(priceText.includes('¥0.2'));
  assert.ok(priceText.includes('当前时刻属于 高峰时段，且价目表里没有 custom-fast，按兜底价估算'));

  // U10: reset confirm wording + failure restores button & refreshes + success clears ui.usage
  const metrics = page.locator('.wh-panel', { hasText: '能耗仪表' });
  await metrics.getByRole('button', { name: '清空账本' }).click();
  assert.match(await metrics.innerText(), /确定清空本地用量明细和累计值？逐轮明细删除后不可恢复。此操作保留每日预算记录，后续同步会重新读取 DSH 会话累计值。/);
  await metrics.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /未能清空用量账本/);
  // Confirm button restored after failure (G1)
  await metrics.getByRole('button', { name: '清空账本' }).waitFor();
  resetFail = false;
  await metrics.getByRole('button', { name: '清空账本' }).click();
  await metrics.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /✅ 账本已清空/);
  assert.equal(resetCalls, 2);
  assert.ok((await page.locator('.wh-panel', { hasText: '按会话（群 / 私聊）' }).innerText()).includes('还没有用量记录'));
  assert.deepEqual(ui.errors, []);
});

test('access: whitelist ownerOverridden, reharden result & refresh, and token validation without secret exposure', async t => {
  let hardened = false;
  const secretToken = 'sup3r-s3cret-token-1234';
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/whitelist' && method === 'GET') {
        return { status: 200, json: { ok: true, allow: { groups: ['111'], private: [] }, deny: { groups: [], private: [] }, configuredOwnerQQ: '222', ownerOverridden: true } };
      }
      if (path === '/api/whitelist' && method === 'POST') {
        return { status: 200, json: { ok: true, ownerOverridden: true } };
      }
      if (path === '/api/security' && method === 'GET') {
        return { status: 200, json: { ok: true, security: { interceptNotify: true }, stateDir: { hardened, path: 'C:/state', manualCommand: 'icacls state' } } };
      }
      if (path === '/api/security' && method === 'POST') {
        if (body.rehardenStateDir) {
          const ok = hardened;
          return { status: 200, json: { ok, hardened } };
        }
        return { status: 200, json: { ok: true } };
      }
      if (path === '/api/status') return { status: 200, json: { ok: true, consoleAuthEnabled: true } };
      if (path === '/api/console/token' && method === 'POST') {
        if (body.token === '') return { status: 200, json: { ok: true, generated: true, token: secretToken } };
        if (body.token === 'bad-token-chars!!!') return { status: 400, json: { ok: false, error: 'only A-Za-z0-9_-' } };
        return { status: 200, json: { ok: true, generated: false, token: body.token } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('访问与安全');

  const wlPanel = page.locator('.wh-panel', { hasText: '白名单与管理员' });
  assert.ok((await wlPanel.innerText()).includes('请先在 DSH 设置中清空管理员，才能使用本地配置'));
  await wlPanel.getByLabel('管理员 QQ（最高权限）').fill('  222  ');
  await wlPanel.getByRole('button', { name: '保存白名单' }).click();
  const wlCall = await ui.waitForCall(c => c.path === '/api/whitelist' && c.method === 'POST');
  assert.equal(wlCall.body.ownerQQ, '222');
  await settled(ui, /白名单已保存，当前管理员仍由 DSH 指定/);

  // A1: reharden still false (HTTP 200 ok:false) -> shows ❌ 仍未收紧 & refreshes
  const secCountBefore = ui.calls.filter(c => c.path === '/api/security' && c.method === 'GET').length;
  const guardPanel = page.locator('.wh-panel', { hasText: '安全拦截通知' });
  await guardPanel.getByRole('button', { name: '重新检测' }).click();
  await settled(ui, /❌ 仍未收紧（改 ACL 需要管理员权限；请按上面两种做法之一操作后复检）/);
  assert.ok(ui.calls.filter(c => c.path === '/api/security' && c.method === 'GET').length > secCountBefore);

  hardened = true;
  await guardPanel.getByRole('button', { name: '重新检测' }).click();
  await settled(ui, /✅ 权限已收紧/);
  await page.getByText('state/ 目录权限已收紧。').waitFor();

  // A6: client 16-char check, save, random token, never expose secret
  const tokenPanel = page.locator('.wh-panel', { hasText: '控制台访问令牌' });
  const input = tokenPanel.locator('input');
  assert.equal(await input.getAttribute('type'), 'password');
  await input.fill('short');
  const callsBefore = ui.calls.length;
  await tokenPanel.getByRole('button', { name: '保存令牌' }).click();
  await tokenPanel.getByText('❌ 令牌至少需要 16 位').waitFor();
  assert.equal(ui.calls.length, callsBefore);

  await input.fill('valid-token-123456');
  await tokenPanel.getByRole('button', { name: '保存令牌' }).click();
  await settled(ui, /^已保存新令牌$/);

  await tokenPanel.getByRole('button', { name: '生成随机令牌' }).click();
  await tokenPanel.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /已生成随机令牌，当前页面已自动使用。/);
  assert.ok(!(await page.locator('.wh-center').innerText()).includes(secretToken));
  assert.equal(await tokenPanel.locator('input').inputValue(), '');
  assert.deepEqual(ui.errors, []);
});

test('operations: test-send, notify-ai validation & sessionId, workspace reset, and restart verification + unmount stop', async t => {
  let statusQueue = [];
  let restartSeq = 0;
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/test-send' && method === 'POST') return { status: 200, json: { ok: true, message_id: 'mid-42' } };
      if (path === '/api/console/notify-ai' && method === 'POST') return { status: 200, json: { ok: true, sessionId: 'sess-99' } };
      if (path === '/api/workspace/reset' && method === 'POST') return { status: 200, json: { ok: true, archivedCount: 3 } };
      if (path === '/api/restart' && method === 'POST') {
        restartSeq++;
        return {
          status: 202,
          json: {
            ok: true, id: 'rst-' + restartSeq, previousRunId: 'run-old',
            targetBuild: { version: '2.0.0', entryHash: '0123456789abcdef' },
          },
        };
      }
      if (path === '/api/status') {
        if (statusQueue.length) return { status: 200, json: statusQueue.shift() };
        return { status: 200, json: { ok: true, supervisor: { guarded: true } } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await page.evaluate(() => { window.__whRestartPollMs = 15; window.__whRestartTimeoutMs = 450; });
  await ui.view('调试与运维');

  // O1: test-send
  const sendPanel = page.locator('.wh-panel', { hasText: '测试发送' });
  await sendPanel.getByLabel('群号 / QQ 号').fill('111');
  await sendPanel.getByLabel('消息内容').fill('hello');
  await sendPanel.getByRole('button', { name: '发送测试消息' }).click();
  await sendPanel.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /✅ 已发送 message_id=mid-42/);
  await sendPanel.getByRole('button', { name: '发送测试消息' }).waitFor();

  // O2: notify-ai client validation + kind/id + sessionId
  const notifyPanel = page.locator('.wh-panel', { hasText: '后台控制端引导' });
  const callsBeforeNotify = ui.calls.length;
  await notifyPanel.getByRole('button', { name: '发送到 DSH' }).click();
  await notifyPanel.getByRole('button', { name: '确认执行' }).click();
  await notifyPanel.getByText('请填写群号/QQ 号和提醒内容').waitFor();
  assert.equal(ui.calls.length, callsBeforeNotify);

  await notifyPanel.getByLabel('目标类型').selectOption('private');
  await notifyPanel.getByLabel('群号 / QQ 号').fill(' 222 ');
  await notifyPanel.getByLabel('提醒内容').fill('  请多关注群消息  ');
  await notifyPanel.getByRole('button', { name: '发送到 DSH' }).click();
  await notifyPanel.getByRole('button', { name: '确认执行' }).click();
  const notifyCall = await ui.waitForCall(c => c.path === '/api/console/notify-ai');
  assert.deepEqual(notifyCall.body, { key: 'private:222', message: '请多关注群消息' });
  await settled(ui, /✅ 已投递到 DSH：sess-99/);

  // O4: workspace reset
  const ctlPanel = page.locator('.wh-panel', { hasText: '桥接控制' });
  await ctlPanel.getByRole('button', { name: '清空 QQ 聊天工作区' }).click();
  assert.match(await ctlPanel.innerText(), /确定清空整个「QQ 聊天」工作区？.*独立提醒会保留。此操作不可撤销。/);
  await ctlPanel.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /✅ 已归档 3 个会话，工作区已清空/);

  // O3: restart verification across refused reasons, instance change, replaced readiness, and alive() stop
  const triggerRestart = async statuses => {
    statusQueue = statuses;
    await ctlPanel.getByRole('button', { name: '重启桥接' }).click();
    await ctlPanel.getByRole('button', { name: '确认执行' }).click();
  };

  await triggerRestart([{ ok: true, supervisor: { restart: { id: 'rst-1', state: 'refused', reason: 'private' } } }]);
  await settled(ui, /后台静默记录写入未确认，已拒绝重启/);

  await triggerRestart([{ ok: true, supervisor: { restart: { id: 'rst-2', state: 'refused', reason: 'usage' } } }]);
  await settled(ui, /预算用量仅存于内存，已拒绝重启/);

  await triggerRestart([{ ok: true, supervisor: { restart: { id: 'rst-3', state: 'refused', reason: 'settlement' } } }]);
  await settled(ui, /任务结果仅存于内存，已拒绝重启/);

  await triggerRestart([{ ok: true, supervisor: { queued: 5, flushing: 2, backlog: { held: 1 }, restart: { id: 'rst-4', state: 'refused', reason: 'busy' } } }]);
  await settled(ui, /桥接忙碌，已拒绝重启。当前 DSH 离线请求中，窗口内待核验 4 条，过期隔离待核对 1 条（含时钟异常，不自动补投），处理中 2 条/);

  await triggerRestart([{ ok: true, supervisor: { restart: { id: 'rst-5', state: 'refused', reason: 'other' } } }]);
  await settled(ui, /原实例拒绝退出，请检查会话文件与存储权限/);

  const replacedBase = {
    runId: 'run-new', guarded: true, console: true, consolePort: 18080,
    version: '2.0.0', entryHash: '0123456789abcdef',
    storage: true, backupError: false, stateWritable: true, volatileJobResult: false,
    privateStateUnverified: false, privateSessions: 0,
  };
  await triggerRestart([
    {
      ok: true, dshReady: false, privateStateUnverified: false, privateSessions: 0, replyCheckpointConflicts: 0,
      snowluma: { connected: true, good: true, accountOnline: true, lastPacketAgoMs: 100 },
      supervisor: { ...replacedBase, qq: true, receive: 'ok', dsh: false, restart: { id: 'rst-6', state: 'replaced' } },
    },
    {
      ok: true, dshReady: true, privateStateUnverified: false, privateSessions: 0, replyCheckpointConflicts: 0,
      snowluma: { connected: true, good: true, accountOnline: true, lastPacketAgoMs: 100 },
      supervisor: { ...replacedBase, runId: 'run-third', qq: true, receive: 'ok', dsh: true, restart: { id: 'rst-6', state: 'replaced' } },
    },
  ]);
  await settled(ui, /实例或重启回执再次变化，已停止本次核验/);

  await triggerRestart([
    {
      ok: true, dshReady: true, privateStateUnverified: false, privateSessions: 0, replyCheckpointConflicts: 0,
      snowluma: { connected: true, good: true, accountOnline: true, lastPacketAgoMs: 100 },
      supervisor: { ...replacedBase, qq: true, receive: 'ok', dsh: true, restart: { id: 'rst-7', state: 'replaced' } },
    },
  ]);
  await settled(ui, /新实例与目标版本一致，QQ 接收自检和 DSH 就绪检查通过。/);

  // Stop polling when navigating away (alive() === false)
  statusQueue = [];
  await ctlPanel.getByRole('button', { name: '重启桥接' }).click();
  await ctlPanel.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/restart' && restartSeq === 8);
  await ui.view('工具参考');
  const statusCallsAtSwitch = ui.calls.filter(c => c.path === '/api/status').length;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(ui.calls.filter(c => c.path === '/api/status').length - statusCallsAtSwitch <= 1);
  assert.match(await ui.status(), /^工具参考 · /);
  // Reference smoke check (Section 6)
  const refText = await page.locator('.wh-center-body').innerText();
  assert.ok(refText.includes('qq_status') && refText.includes('群聊剧场模式工具'));
  assert.deepEqual(ui.errors, []);
});

test('reliability: R1 outcomes + 409 refresh, R2 confirm wordings (job vs outbox), and R3 status lines', async t => {
  let retryShouldConflict = true;
  const board = {
    ok: true,
    storage: { ready: true, schemaVersion: 3, dbPath: 'state/qq.db' },
    outbox: {
      enabled: false, pending: 2, uncertain: 1, dead: 1, oldestPendingAgeMs: 90000,
      pendingHistoryUpdates: 2, pendingReadUpdates: 1,
    },
    jobs: { enabled: false, pending: 2, dead: 0, pendingSettlements: 1 },
    inbox: { unprocessed: 1, buffered: 2, uncertain: 0, expired: 1, rejected: 0, dropped: 3, total: 19 },
    prompts: { privateSessions: 2, queued: 5, flushing: 1, backlog: { held: 2 } },
    recentOutbox: [
      { id: 10, key: 'group:111', state: 'uncertain', attempts: 1, maxAttempts: 3, revision: 'rev-1', lastError: 'timeout' },
      { id: 11, key: 'private:222', state: 'dead', attempts: 3, maxAttempts: 3, revision: 'rev-2', lastError: 'blocked' },
    ],
    recentJobs: [
      { id: 20, type: 'social-wake', state: 'failed', attempts: 1, maxAttempts: 3, revision: 'jrev-1', confirmUncertain: true, canAcknowledge: true, lastError: 'err' },
      { id: 21, type: 'slang-research', state: 'failed', attempts: 1, maxAttempts: 3, revision: 'jrev-2', confirmUncertain: false, lastError: 'err2' },
    ],
  };
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path.startsWith('/api/reliability?')) return { status: 200, json: board };
      if (path === '/api/reliability') return { status: 200, json: board };
      if (path === '/api/outbox/dead') return { status: 200, json: { ok: true, count: 0, entries: [] } };
      if (path === '/api/config/schema') return { status: 200, json: { ok: true, fileVersion: 1, configVersion: 1, fields: [] } };
      if (path === '/api/reliability/outbox/retry') {
        if (retryShouldConflict) {
          retryShouldConflict = false;
          return { status: 409, json: { ok: false, error: '队列记录已变化' } };
        }
        return { status: 200, json: { ok: true } };
      }
      if (path === '/api/reliability/outbox/discard') {
        return { status: 200, json: { ok: true, warning: '当前队列已丢弃该回复，会话进度尚未核实。' } };
      }
      if (path === '/api/reliability/jobs/retry') return { status: 200, json: { ok: true } };
      if (path === '/api/reliability/jobs/acknowledge') return { status: 200, json: { ok: true } };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('可靠性与配置');

  const boardPanel = page.locator('.wh-panel', { hasText: '存储与队列' });
  const boardText = await boardPanel.innerText();
  for (const expected of [
    '待落盘 2 / 待核对 0 / 过期 1 / 入站拒收 0 / 本次丢弃 3 / 累计落盘 19',
    '入站异常，请核对处理结果，勿直接重发',
    '后台静默保护 2 个会话，回退版本前请核对 DSH 回合',
    'DSH 内存队列 5 条，窗口内待核验 3 条，过期隔离待核对 2 条',
    '出站队列已停用，自动同步暂停',
    '任务队列已停用，自动补写暂停',
  ]) assert.ok(boardText.includes(expected), 'missing reliability status: ' + expected);

  // R1 + R2: Outbox retry (409 refreshOnFailure, then success) & discard wording + warning
  const outboxPanel = page.locator('.wh-panel', { hasText: '出站队列' });
  const row10 = outboxPanel.locator('tbody tr').nth(0);
  await row10.getByRole('button', { name: '重试' }).click();
  assert.match(await row10.innerText(), /请先核对聊天记录。原投递结果未知，重试可能让对方收到两条相同消息。仍要重试吗？/);
  const relGetsBefore = ui.calls.filter(c => c.path === '/api/reliability').length;
  await row10.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /队列记录已变化/);
  assert.ok(ui.calls.filter(c => c.path === '/api/reliability').length > relGetsBefore);

  await outboxPanel.locator('tbody tr').nth(0).getByRole('button', { name: '重试' }).click();
  await outboxPanel.locator('tbody tr').nth(0).getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /已重新入队，请核对执行结果/);

  const row11 = outboxPanel.locator('tbody tr').nth(1);
  await row11.getByRole('button', { name: '丢弃' }).click();
  assert.match(await row11.innerText(), /若为提醒，将取消整条提醒的剩余投递。已送达的内容无法撤回。确定丢弃吗？/);
  await row11.getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /已停止后续投递。注意：当前队列已丢弃该回复，会话进度尚未核实。/);

  // R2: Job retry wordings (stopped settlement vs normal) and acknowledge
  const jobsPanel = page.locator('.wh-panel', { hasText: '任务队列' });
  const job20 = jobsPanel.locator('tbody tr').nth(0);
  await job20.getByRole('button', { name: '重试' }).click();
  const j20Text = await job20.innerText();
  assert.match(j20Text, /任务结果记录异常，原任务可能已执行。请先核对外部回执，确认需要再次执行吗？/);
  assert.ok(!j20Text.includes('两条相同消息'));
  await job20.getByRole('button', { name: '确认执行' }).click();
  const j20Call = await ui.waitForCall(c => c.path === '/api/reliability/jobs/retry' && c.body.id === 20);
  assert.equal(j20Call.body.confirmUncertain, true);

  await jobsPanel.locator('tbody tr').nth(0).getByRole('button', { name: '已核对，保持停止' }).click();
  assert.match(await jobsPanel.locator('tbody tr').nth(0).innerText(), /已核对实际执行结果，确认保持停止吗？/);
  await jobsPanel.locator('tbody tr').nth(0).getByRole('button', { name: '确认执行' }).click();
  await settled(ui, /已记录核对结果，任务保持停止/);

  const job21 = jobsPanel.locator('tbody tr').nth(1);
  await job21.getByRole('button', { name: '重试' }).click();
  assert.match(await job21.innerText(), /将重新执行此任务。请先核对原任务的执行结果，确认继续吗？/);
  await job21.getByRole('button', { name: '确认执行' }).click();
  const j21Call = await ui.waitForCall(c => c.path === '/api/reliability/jobs/retry' && c.body.id === 21);
  assert.equal(j21Call.body.confirmUncertain, undefined);
  assert.deepEqual(ui.errors, []);
});
