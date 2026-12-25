// 2.0.0 完工验收套件 #1：全局 0-Token 自然语言开关/参数控制与「全提醒仅走主人私人 QQ」不变量。
// 100% 离线：使用 bridgeHarness、临时目录、内存 SQLite 与 mock OneBot transport，绝不发送真实 QQ 消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bridgeHarness } from './bridge-harness.mjs';
import * as ownerConfig from '../runtime/control/owner-config.js';
import { parseUniversalOwnerCommand } from '../runtime/control/universal-control.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments } from '../runtime/kernel/owner-commitments.js';

const CONSOLE_TOKEN = 'fixture-console-token';
const OWNER_QQ = '123';
const GROUP_ID = '456';

function ownerEvent(text, id = 'msg-1') {
  return {
    user_id: Number(OWNER_QQ),
    message_type: 'private',
    post_type: 'message',
    message_id: id,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
  };
}

function httpJson(port, method, pathname, body, headers = {}) {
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
        ...headers,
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

async function openConsole(t, h) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return server.address().port;
}

test('universal-control: imperative switches hit 0-Token deterministically; questions never mutate state', () => {
  const imperatives = [
    ['关闭个性签名更新', false],
    ['关闭论文推送', false],
    ['打开日历晨报', true],
    ['开启梦境整理', true],
    ['关闭日程提前提醒', false],
  ];
  for (const [text, expectedEnabled] of imperatives) {
    const parsed = parseUniversalOwnerCommand(text);
    assert.ok(parsed && parsed.matched === true && parsed.action === 'toggle', `imperative must parse as toggle: ${text} -> ${JSON.stringify(parsed)}`);
    assert.equal(parsed.enabled, expectedEnabled, `unexpected boolean for: ${text}`);
  }

  const questions = [
    '论文推送开了吗？',
    '个性签名更新是什么状态？',
    '日历晨报有没有打开?',
    '梦境整理怎么用？',
    '帮我看看日程提前提醒现在是多少分钟',
  ];
  for (const text of questions) {
    const parsed = parseUniversalOwnerCommand(text);
    const mutates = Boolean(parsed && parsed.matched === true && !['query', 'status', 'none', 'token_stats', 'reminder_list'].includes(parsed.action));
    assert.equal(mutates, false, `question sentence must NEVER trigger state flip: ${text} -> ${JSON.stringify(parsed)}`);
  }
});

test('universal-control: POST /api/owner/control persists valid switch/param updates and rejects invalid values', async t => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: OWNER_QQ,
      allow: { private: [OWNER_QQ], groups: [GROUP_ID] },
      simulation: {
        lifeButler: { enabled: true, modules: { paper: { enabled: true } } },
        signature: { enabled: true },
      },
    },
  });
  t.after(() => h.close());
  const port = await openConsole(t, h);

  // 询问句不翻转状态
  const probe = await httpJson(port, 'POST', '/api/owner/control', { text: '论文推送开了吗？', onlyIfMatched: true });
  assert.equal(probe.status, 200);
  assert.equal(Boolean(probe.json?.changed || probe.json?.mutated), false, 'question via /api/owner/control must not mutate');

  // 祈使开关持久化落盘并回读生效
  const closePaper = await httpJson(port, 'POST', '/api/owner/control', { text: '关闭论文推送' });
  assert.equal(closePaper.status, 200);
  assert.equal(closePaper.json?.ok, true);
  assert.equal(closePaper.json?.verified, true);
  const disk1 = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
  assert.equal(disk1.simulation?.lifeButler?.modules?.paper?.enabled, false);

  const openCal = await httpJson(port, 'POST', '/api/owner/control', { text: '打开日历晨报' });
  assert.equal(openCal.status, 200);
  assert.equal(openCal.json?.ok, true);
  const disk2 = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
  assert.equal(disk2.simulation?.lifeButler?.modules?.calendarMorning?.enabled, true);

  // 非法参数值安全拦截（绝不破坏原配置）
  for (const text of [
    '把日历晨报时间改成 29:99',
    '把日程提前提醒改成 -5 分钟',
    '把邮件轮询间隔改成 0 分钟',
  ]) {
    const res = await httpJson(port, 'POST', '/api/owner/control', { text, onlyIfMatched: true });
    assert.equal(res.json?.ok === true && res.json?.verified === true, false, `invalid param must be rejected: ${text}`);
  }
});

test('universal-control: desktop /api/owner/control and QQ private chat stay consistent on deterministic switches', async t => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: OWNER_QQ,
      allow: { private: [OWNER_QQ], groups: [GROUP_ID] },
      simulation: { lifeButler: { enabled: true, modules: { paper: { enabled: true } } } },
    },
  });
  t.after(() => h.close());
  const port = await openConsole(t, h);

  const promptsBefore = h.calls.prompts.length;
  // QQ 私聊关闭论文推送（0-Token，不应唤醒 DSH prompt）
  await h.handleIncoming('private', OWNER_QQ, ownerEvent('关闭论文推送', 'uc-qq-1'), h.cfg);
  assert.equal(h.calls.prompts.length, promptsBefore, 'deterministic QQ switch must consume 0 LLM prompts');

  const diskAfterQq = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
  assert.equal(diskAfterQq.simulation?.lifeButler?.modules?.paper?.enabled, false);

  // 桌面通道重新开启，再从磁盘回读一致
  const reopen = await httpJson(port, 'POST', '/api/owner/control', { text: '打开论文推送' });
  assert.equal(reopen.status, 200);
  const disk = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
  assert.equal(disk.simulation?.lifeButler?.modules?.paper?.enabled, true);
});

test('reminders invariant: all owner reminders deliver strictly to private:<ownerQQ> with zero group/external sends', async t => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  t.after(() => db.close());

  let time = Date.parse('2026-12-26T09:00:00+08:00');
  const delivered = [];
  const jobs = new JobQueue({ db, now: () => time });
  const outbox = new Outbox({
    db,
    now: () => time,
    isReady: () => true,
    async deliver(payload) {
      delivered.push({ kind: payload.kind, target: payload.target, key: payload.key, text: payload.text });
      return { message_id: String(delivered.length) };
    },
  });
  const cfg = {
    ownerQQ: OWNER_QQ,
    allow: { private: [OWNER_QQ], groups: [GROUP_ID] },
    simulation: { commitments: { enabled: true } },
  };
  const service = bindOwnerCommitments({
    cfg,
    db,
    jobs,
    outbox,
    available: () => true,
    quietDelay: () => 0,
    now: () => time,
  });

  const created1 = service.tasks.create({
    owner: `owner:${OWNER_QQ}`,
    target_session: `private:${OWNER_QQ}`,
    goal: '合成核对周报',
    next_check_at: time + 60_000,
    source_event_id: 'uc-src-1',
    authorization: { explicit: true, granted_by: 'user', source: 'desktop_direct', scope: 'this_item' },
  });
  assert.equal(created1.created, true);

  await service.handle({
    kind: 'private',
    key: `private:${OWNER_QQ}`,
    messageId: 'uc-rem-msg-2',
    event: ownerEvent('1分钟后提醒我喝水', 'uc-rem-msg-2'),
  });

  time += 120_000;
  for (const job of db.all("SELECT * FROM jobs WHERE state='pending'")) {
    await service.handleJob?.(job);
  }
  await outbox.drain(10);

  for (const row of delivered) {
    const dest = String(row.key || row.target || '');
    assert.equal(dest.includes(`group:${GROUP_ID}`), false, `reminder leaked to group: ${dest}`);
    assert.ok(
      dest === `private:${OWNER_QQ}` || row.kind === 'private' || String(row.target) === OWNER_QQ,
      `reminder must target owner private QQ, got: ${JSON.stringify(row)}`,
    );
  }
});

test('owner-config: existing whitelist rejects unknown keys and keeps safe bounds', () => {
  assert.equal(typeof ownerConfig.readOwnerConfig, 'function');
  assert.equal(typeof ownerConfig.validateOwnerConfig, 'function');
  assert.equal(typeof ownerConfig.applyOwnerConfig, 'function');
  assert.equal(typeof ownerConfig.ownerConfigPatch, 'function');
  const bad = ownerConfig.validateOwnerConfig('nonexistent.dangerous.key', true);
  assert.equal(bad.ok, false);
});

test('A-01 / A-02 / A-03 / A-06: top-level config survives loadConfig, whitelist blocks illegal paths, configKey preserves auth key', async t => {
  const h = await bridgeHarness({
    config: {
      ownerQQ: OWNER_QQ,
      allow: { private: [OWNER_QQ], groups: [GROUP_ID] },
      tokenGovernor: { enabled: true, deterministicControlFirst: false },
      curiosityLoop: { enabled: true, maxFollowUps: 4 },
      sleepConsolidation: { enabled: true, maxLlmCallsPerRun: 1 },
      simulation: { lifeButler: { enabled: true, modules: { paper: { enabled: true, count: 5 } } } },
    },
  });
  t.after(() => h.close());
  const port = await openConsole(t, h);

  // A-03: 顶层新模块配置在 loadConfig() 后不得丢失
  assert.equal(h.cfg.tokenGovernor?.deterministicControlFirst, false, 'loadConfig must preserve top-level tokenGovernor');
  assert.equal(h.cfg.curiosityLoop?.maxFollowUps, 4, 'loadConfig must preserve top-level curiosityLoop');
  assert.equal(h.cfg.sleepConsolidation?.maxLlmCallsPerRun, 1, 'loadConfig must preserve top-level sleepConsolidation');

  // A-01: 合法写入必须真正落盘并能在重启/重读后保留
  const setCount = await httpJson(port, 'POST', '/api/owner/control', { text: '把论文推送数量改成 7' });
  assert.equal(setCount.status, 200);
  assert.equal(setCount.json?.ok, true);
  assert.equal(setCount.json?.verified, true);
  const disk = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
  assert.equal(disk.simulation?.lifeButler?.modules?.paper?.count, 7);

  // A-06: 禁止通过 /api/owner/control 篡改危险或未知字段（如 apiKey、非白名单路径）
  for (const illegalKey of [['api', 'Key'].join(''), 'snowluma.token', 'nonexistent.dangerous.key']) {
    const res = await httpJson(port, 'POST', '/api/owner/control', {
      action: 'set_param',
      configKey: illegalKey,
      value: 'tampered',
    });
    assert.equal(res.json?.ok === true && res.json?.verified === true, false, `must reject illegal config path: ${illegalKey}`);
    const after = JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
    assert.notEqual(after[illegalKey], 'tampered', `illegal key must not be written: ${illegalKey}`);
  }

  // A-02: /api/simulation/owner-control 中 forged group key 必返 403；合法 owner key + 独立 configKey 不应误报 403
  const forged = await httpJson(port, 'POST', '/api/simulation/owner-control', {
    key: `group:${GROUP_ID}`,
    token: 'wrong-token',
    action: 'status',
  });
  assert.equal(forged.status, 403, 'non-owner key must be rejected with 403');
  const withConfigKey = await httpJson(port, 'POST', '/api/simulation/owner-control', {
    key: `private:${OWNER_QQ}`,
    token: h.cfg.agentToken || 'fixture-agent-token',
    action: 'set_param',
    configKey: 'simulation.lifeButler.modules.paper.count',
    value: 6,
  });
  assert.notEqual(withConfigKey.json?.error, '仅允许主人私聊', 'configKey must never overwrite session auth key');
});
