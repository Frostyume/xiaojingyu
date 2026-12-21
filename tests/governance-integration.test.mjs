// 治理集成：单实例状态锁 + /api/governance/* 路由接入 + console-transport 白名单离线验收。
// 100% 离线：仅本机 http 与临时目录；合成凭据/口令均运行时拼接。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { acquireInstanceLock, defaultIsPidAlive } from '../runtime/kernel/instance-lock.js';
import { createGovernanceRouteHandler } from '../console/routes-governance.js';
import { exportWhaleBundle } from '../runtime/kernel/memory-sovereignty.js';
import { createActionLedger } from '../runtime/kernel/action-envelope.js';
import { consoleSurface } from '../integrations/dsh/whale-workspace/lib/console-transport.js';
import { bridgeHarness } from './bridge-harness.mjs';

function collectSend() {
  const calls = [];
  const sendJson = (obj, status = 200) => { calls.push({ obj, status }); };
  return { calls, sendJson };
}

async function callHandler(handler, { method = 'GET', pathname, body } = {}) {
  const { calls, sendJson } = collectSend();
  const readCalls = [];
  const readBody = async (limit) => {
    readCalls.push(limit);
    return body;
  };
  const handled = await handler({
    req: { method },
    url: new URL(pathname, 'http://127.0.0.1:3100'),
    readBody,
    sendJson,
  });
  return { handled, calls, readCalls };
}

function httpRequest(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('1. instance-lock：原子抢锁、活 PID 拒抢、死锁/损坏脏锁回收、release 不误删他人锁', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-instance-lock-'));
  try {
    const lockFile = path.join(dir, 'nested', 'state.lock');
    // 非法路径
    for (const bad of ['', '   ', null, undefined, 123]) {
      assert.deepEqual(acquireInstanceLock({ lockFile: bad }), { ok: false, code: 'instance-lock-invalid-path' });
    }
    // defaultIsPidAlive 基础行为
    assert.equal(defaultIsPidAlive(0), false);
    assert.equal(defaultIsPidAlive(-5), false);
    assert.equal(defaultIsPidAlive(1.5), false);
    assert.equal(defaultIsPidAlive('123'), false);
    assert.equal(defaultIsPidAlive(null), false);
    assert.equal(defaultIsPidAlive(process.pid), true, '当前进程 PID 必然存活');

    // 原子抢锁成功（自动建父目录）
    const clock = 1782000000000;
    const first = acquireInstanceLock({ lockFile, ownerTag: 'desktop-shell', pid: 4242, now: () => clock, isPidAlive: () => true });
    assert.equal(first.ok, true);
    assert.equal(first.lockFile, path.resolve(lockFile));
    assert.deepEqual(first.inspect(), { pid: 4242, ownerTag: 'desktop-shell', acquiredAt: clock });

    // 存活 PID：拒绝抢占并返回 holder，绝不改动锁文件
    const second = acquireInstanceLock({ lockFile, ownerTag: 'dsh-plugin', pid: 5353, isPidAlive: (p) => p === 4242 });
    assert.deepEqual(second, { ok: false, code: 'instance-lock-held', holder: { pid: 4242, ownerTag: 'desktop-shell', acquiredAt: clock } });
    assert.deepEqual(first.inspect(), { pid: 4242, ownerTag: 'desktop-shell', acquiredAt: clock });
    // 默认 isPidAlive（使用真实存活的当前进程 PID）同样拒绝抢占
    const liveSelfFile = lockFile + '.self';
    const liveSelf = acquireInstanceLock({ lockFile: liveSelfFile, ownerTag: 'self-proc' });
    assert.equal(liveSelf.ok, true);
    const liveCheck = acquireInstanceLock({ lockFile: liveSelfFile, ownerTag: 'other' });
    assert.equal(liveCheck.ok, false);
    assert.equal(liveCheck.code, 'instance-lock-held');
    assert.equal(liveSelf.release(), true);

    // release 绝不误删他人锁：锁文件被另一进程接管后不得删除
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 7777, ownerTag: 'other-proc', acquiredAt: clock + 1 }));
    assert.equal(first.release(), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockFile, 'utf8')), { pid: 7777, ownerTag: 'other-proc', acquiredAt: clock + 1 });
    // 同 PID 不同 ownerTag 也不得删除
    const altFile = lockFile + '.alt';
    const alt = acquireInstanceLock({ lockFile: altFile, ownerTag: 'tag-a', pid: 8888, now: () => clock, isPidAlive: () => true });
    assert.equal(alt.ok, true);
    fs.writeFileSync(altFile, JSON.stringify({ pid: 8888, ownerTag: 'tag-b', acquiredAt: clock }));
    assert.equal(alt.release(), false);
    assert.equal(fs.existsSync(altFile), true);
    fs.unlinkSync(altFile);

    // 死锁（PID 不存在）：安全回收并抢锁成功
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 31337, ownerTag: 'dead-proc', acquiredAt: clock }));
    const reclaim = acquireInstanceLock({ lockFile, ownerTag: 'new-holder', pid: 9001, now: () => clock + 10, isPidAlive: () => false });
    assert.equal(reclaim.ok, true);
    assert.deepEqual(reclaim.inspect(), { pid: 9001, ownerTag: 'new-holder', acquiredAt: clock + 10 });
    // 正常 release 后可再次抢锁；release 幂等
    assert.equal(reclaim.release(), true);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(reclaim.release(), false, '重复 release 幂等且不报错');

    // 损坏 JSON 脏锁：安全回收
    fs.writeFileSync(lockFile, '{broken json');
    const afterCorrupt = acquireInstanceLock({ lockFile, ownerTag: 'recover', pid: 9002, now: () => clock + 20, isPidAlive: () => true });
    assert.equal(afterCorrupt.ok, true);
    assert.deepEqual(afterCorrupt.inspect(), { pid: 9002, ownerTag: 'recover', acquiredAt: clock + 20 });
    assert.equal(afterCorrupt.release(), true);
    assert.equal(afterCorrupt.inspect(), null, '释放后 inspect 返回 null');

    // 非法 pid 的脏锁同样回收
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 'not-a-pid', ownerTag: 'x' }));
    const afterBadPid = acquireInstanceLock({ lockFile, ownerTag: 'recover2', pid: 9003, now: () => clock + 30, isPidAlive: () => true });
    assert.equal(afterBadPid.ok, true);
    assert.deepEqual(afterBadPid.inspect(), { pid: 9003, ownerTag: 'recover2', acquiredAt: clock + 30 });
    assert.equal(afterBadPid.release(), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('2. createGovernanceRouteHandler 直测：status / inspect-bundle / receipt / emergency-stop / dry-run', async () => {
  const appId = 'cli_' + 'fixture01';
  const appSecret = 'sec_' + 'fixture01';
  const handler = createGovernanceRouteHandler({
    getCfg: () => ({ channels: { feishu: { enabled: false, dryRun: true, outboundArmed: false, appId, appSecret } } }),
    getProviderSummary: () => [{ id: 'ollama', local: true, configured: true }],
    getInstanceLockInfo: () => ({ held: true, ownerTag: 'whale-bridge', pid: 4242 }),
  });

  // 未命中路径/方法立即返回 false，且不读请求体、不回写
  for (const [method, pathname] of [
    ['GET', '/api/governance/unknown'], ['POST', '/api/governance/status'], ['GET', '/api/governance/skills/dry-run'], ['DELETE', '/api/governance/audit/receipt'],
  ]) {
    const res = await callHandler(handler, { method, pathname });
    assert.equal(res.handled, false, method + ' ' + pathname);
    assert.equal(res.calls.length, 0);
    assert.equal(res.readCalls.length, 0);
  }

  // GET /api/governance/status：零凭据回显
  const st = await callHandler(handler, { method: 'GET', pathname: '/api/governance/status' });
  assert.equal(st.handled, true);
  assert.equal(st.calls.length, 1);
  assert.equal(st.calls[0].status, 200);
  const status = st.calls[0].obj;
  assert.equal(status.ok, true);
  assert.equal(status.feishu.id, 'feishu');
  assert.equal(status.feishu.enabled, false);
  assert.equal(status.feishu.dryRun, true);
  assert.equal(status.feishu.outboundArmed, false);
  assert.equal(status.feishu.allowRealEndpoint, false);
  assert.equal(status.feishu.configured, true);
  assert.deepEqual(status.providers, [{ id: 'ollama', local: true, configured: true }]);
  assert.equal(status.emergencyStop, false);
  assert.deepEqual(status.instanceLock, { held: true, ownerTag: 'whale-bridge', pid: 4242 });
  const statusText = JSON.stringify(status);
  assert.equal(statusText.includes(appSecret), false, 'status 不得回显 appSecret');
  assert.equal(statusText.includes(appId), false, 'status 不得回显 appId');

  // 默认 deps（无 getCfg 等）：安全默认
  const bare = createGovernanceRouteHandler();
  const bareSt = await callHandler(bare, { method: 'GET', pathname: '/api/governance/status' });
  assert.equal(bareSt.calls[0].obj.ok, true);
  assert.equal(bareSt.calls[0].obj.feishu.dryRun, true);
  assert.equal(bareSt.calls[0].obj.feishu.outboundArmed, false);
  assert.deepEqual(bareSt.calls[0].obj.providers, []);
  assert.equal(bareSt.calls[0].obj.instanceLock, null);

  // POST /api/governance/memory/inspect-bundle：有效 .whale 头通过，仅头部元数据
  const passphrase = 'whale-' + 'sovereign-' + 'pass01';
  const exported = exportWhaleBundle({
    passphrase,
    persona: { name: '路由测试人格' },
    memories: [{ id: 'm1', fact: '只读头查验不应泄露正文', domain: 'L-DM' }],
    relationships: [],
    preferences: { language: 'zh-CN' },
    exportedAt: Date.now() - 1000,
  });
  assert.equal(exported.ok, true);
  const validBase64 = exported.bundle.toString('base64');
  const inspected = await callHandler(handler, { method: 'POST', pathname: '/api/governance/memory/inspect-bundle', body: { dataBase64: validBase64 } });
  assert.equal(inspected.handled, true);
  assert.equal(inspected.calls[0].status, 200);
  assert.equal(inspected.calls[0].obj.ok, true);
  assert.deepEqual(inspected.calls[0].obj.header, exported.header);
  assert.equal(JSON.stringify(inspected.calls[0].obj).includes('只读头查验不应泄露正文'), false, '头查验不得泄露正文');
  assert.equal(JSON.stringify(inspected.calls[0].obj).includes(passphrase), false, '头查验不得泄露口令');
  assert.deepEqual(inspected.readCalls, [1024 * 1024], 'inspect-bundle 必须 readBody(1024 * 1024)');

  const emptyBundle = await callHandler(handler, { method: 'POST', pathname: '/api/governance/memory/inspect-bundle', body: {} });
  assert.equal(emptyBundle.calls[0].status, 400);
  assert.deepEqual(emptyBundle.calls[0].obj, { ok: false, code: 'bundle-invalid' });
  const badBodies = [
    { dataBase64: '' },
    { dataBase64: 123 },
    { dataBase64: Buffer.from('not-a-whale-bundle').toString('base64') },
    { dataBase64: Buffer.concat([Buffer.from('XHALE1', 'ascii'), Buffer.alloc(80)]).toString('base64') },
    { dataBase64: exported.bundle.subarray(0, 20).toString('base64') },
  ];
  for (const body of badBodies) {
    const badRes = await callHandler(handler, { method: 'POST', pathname: '/api/governance/memory/inspect-bundle', body });
    assert.equal(badRes.calls[0].status, 400, JSON.stringify(body).slice(0, 40));
    assert.equal(badRes.calls[0].obj.ok, false);
  }

  // POST /api/governance/audit/emergency-stop：切换即持久于闭包台账
  const stopOn = await callHandler(handler, { method: 'POST', pathname: '/api/governance/audit/emergency-stop', body: { active: true } });
  assert.equal(stopOn.calls[0].status, 200);
  assert.deepEqual(stopOn.calls[0].obj, { ok: true, emergencyStop: true });
  const statusAfterStop = await callHandler(handler, { method: 'GET', pathname: '/api/governance/status' });
  assert.equal(statusAfterStop.calls[0].obj.emergencyStop, true);
  const stopOff = await callHandler(handler, { method: 'POST', pathname: '/api/governance/audit/emergency-stop', body: { active: false } });
  assert.deepEqual(stopOff.calls[0].obj, { ok: true, emergencyStop: false });
  for (const badBody of [{}, { active: 'yes' }, { active: 1 }, null]) {
    const badStop = await callHandler(handler, { method: 'POST', pathname: '/api/governance/audit/emergency-stop', body: badBody });
    assert.equal(badStop.calls[0].status, 400);
    assert.deepEqual(badStop.calls[0].obj, { ok: false, error: 'active 必须是布尔值' });
  }

  // POST /api/governance/skills/dry-run：合法微技能走默认安全只读桩，绝不真实写入
  const spec = {
    id: 'skill-demo',
    name: '微技能干跑演示',
    trigger: { kind: 'manual' },
    steps: [
      { id: 'agenda', tool: 'query_agenda', args: { days: 1 } },
      { id: 'sum', tool: 'summarize_template', args: { template: '日程：{{agenda}}' } },
      { id: 'draft', tool: 'propose_commitment', args: { title: '跟进 {{agenda}}' } },
    ],
  };
  const stubOut = '{"ok":true,"stub":true,"tool":"query_agenda"}';
  const dry = await callHandler(handler, { method: 'POST', pathname: '/api/governance/skills/dry-run', body: { spec } });
  assert.equal(dry.calls[0].status, 200);
  const dryObj = dry.calls[0].obj;
  assert.equal(dryObj.ok, true);
  assert.match(dryObj.skillHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(dryObj.executedSteps, [
    { id: 'agenda', tool: 'query_agenda', level: 'L0', output: { ok: true, stub: true, tool: 'query_agenda' } },
    { id: 'sum', tool: 'summarize_template', level: 'L0', output: '日程：' + stubOut },
  ]);
  assert.deepEqual(dryObj.previews, [{
    id: 'draft',
    kind: 'proposal-preview',
    tool: 'propose_commitment',
    args: { title: '跟进 ' + stubOut },
    requiresConfirmation: true,
    level: 'L2',
  }]);
  assert.deepEqual(dryObj.permissions, { reads: ['query_agenda', 'summarize_template'], proposals: ['propose_commitment'], maxLevel: 'L2' });

  // 反提权 / 未列工具 / 非法 spec → 400 拦截且不记台账
  const esc = await callHandler(handler, { method: 'POST', pathname: '/api/governance/skills/dry-run', body: { spec: { ...spec, level: 'L3' } } });
  assert.equal(esc.calls[0].status, 400);
  assert.equal(esc.calls[0].obj.code, 'skill-escalation-blocked');
  const escStep = await callHandler(handler, { method: 'POST', pathname: '/api/governance/skills/dry-run', body: { spec: { ...spec, steps: [{ id: 'x', tool: 'query_agenda', skipConfirmation: true }] } } });
  assert.equal(escStep.calls[0].status, 400);
  assert.equal(escStep.calls[0].obj.code, 'skill-escalation-blocked');
  const unsafe = await callHandler(handler, { method: 'POST', pathname: '/api/governance/skills/dry-run', body: { spec: { ...spec, steps: [{ id: 'x', tool: 'exec' }] } } });
  assert.equal(unsafe.calls[0].status, 400);
  assert.equal(unsafe.calls[0].obj.code, 'skill-unsafe-step');
  const badSpec = await callHandler(handler, { method: 'POST', pathname: '/api/governance/skills/dry-run', body: {} });
  assert.equal(badSpec.calls[0].status, 400);
  assert.equal(badSpec.calls[0].obj.code, 'skill-invalid-spec');

  // GET /api/governance/audit/receipt：JSON 账单严格对应上述 3 条干跑记录
  const receiptRes = await callHandler(handler, { method: 'GET', pathname: '/api/governance/audit/receipt' });
  assert.equal(receiptRes.calls[0].status, 200);
  const receipt = receiptRes.calls[0].obj;
  assert.equal(receipt.ok, true);
  assert.match(receipt.dayKey, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(receipt.emergencyStop, false);
  assert.equal(receipt.totalActions, 3, '被拒/失败的干跑不得入账');
  assert.deepEqual(receipt.byLevel, { L0: 2, L1: 1, L2: 0, L3: 0 });
  assert.equal(receipt.totalTokens, 0);
  assert.equal(receipt.totalCostCny, 0);
  assert.deepEqual(
    receipt.entries.map((entry) => ({ level: entry.level, actionType: entry.actionType, decision: entry.decision, targetSummary: entry.targetSummary })),
    [
      { level: 'L0', actionType: 'skill.query_agenda', decision: 'allow', targetSummary: 'agenda' },
      { level: 'L0', actionType: 'skill.summarize_template', decision: 'allow', targetSummary: 'sum' },
      { level: 'L1', actionType: 'skill.propose_commitment', decision: 'preview', targetSummary: 'draft' },
    ],
  );

  // format=csv
  const csvRes = await callHandler(handler, { method: 'GET', pathname: '/api/governance/audit/receipt?format=csv' });
  assert.equal(csvRes.calls[0].status, 200);
  const csvObj = csvRes.calls[0].obj;
  assert.equal(csvObj.ok, true);
  assert.equal(csvObj.format, 'csv');
  assert.equal(csvObj.dayKey, receipt.dayKey);
  assert.ok(csvObj.csv.startsWith('"id","at","dayKey","level"'));
  assert.ok(csvObj.csv.includes('skill.query_agenda'));
  assert.ok(csvObj.csv.includes('skill.propose_commitment'));

  // 指定合法日期（无记录）→ 空账单；非法日期 → 400
  const emptyDay = await callHandler(handler, { method: 'GET', pathname: '/api/governance/audit/receipt?day=2026-01-01' });
  assert.equal(emptyDay.calls[0].status, 200);
  assert.equal(emptyDay.calls[0].obj.dayKey, '2026-01-01');
  assert.equal(emptyDay.calls[0].obj.totalActions, 0);
  assert.deepEqual(emptyDay.calls[0].obj.byLevel, { L0: 0, L1: 0, L2: 0, L3: 0 });
  for (const badDay of ['2026-1-1', '2026/01/01', 'not-a-day', '2026-12-21x', 'abcd-ef-gh']) {
    const badReceipt = await callHandler(handler, { method: 'GET', pathname: '/api/governance/audit/receipt?day=' + encodeURIComponent(badDay) });
    assert.equal(badReceipt.calls[0].status, 400, '非法日期应 400: ' + badDay);
    assert.equal(badReceipt.calls[0].obj.ok, false);
  }

  // deps.getActionLedger 注入：优先使用外部台账；deps.skillToolRunner 可覆写安全桩
  const externalLedger = createActionLedger({ now: () => Date.UTC(2026, 11, 20, 16, 30, 0), timeZone: 'Asia/Shanghai' });
  try {
    const withLedger = createGovernanceRouteHandler({
      getActionLedger: () => externalLedger,
      skillToolRunner: async (tool) => 'custom:' + tool,
    });
    const customSpec = {
      id: 'custom-demo', name: '自定义桩', trigger: { kind: 'manual' },
      steps: [
        { id: 'a', tool: 'query_agenda' },
        { id: 's', tool: 'summarize_template', args: { template: '桩输出={{a}}' } },
      ],
    };
    const dryCustom = await callHandler(withLedger, { method: 'POST', pathname: '/api/governance/skills/dry-run', body: { spec: customSpec } });
    assert.equal(dryCustom.calls[0].status, 200);
    assert.equal(dryCustom.calls[0].obj.executedSteps[0].output, 'custom:query_agenda');
    assert.equal(dryCustom.calls[0].obj.executedSteps[1].output, '桩输出=custom:query_agenda');
    assert.equal(externalLedger.listDay('2026-12-21').length, 2);
    const extReceipt = await callHandler(withLedger, { method: 'GET', pathname: '/api/governance/audit/receipt?day=2026-12-21' });
    assert.equal(extReceipt.calls[0].status, 200);
    assert.equal(extReceipt.calls[0].obj.totalActions, 2);
    const extStatus = await callHandler(withLedger, { method: 'GET', pathname: '/api/governance/status' });
    assert.equal(extStatus.calls[0].obj.emergencyStop, false);
  } finally {
    externalLedger.close();
  }
});

test('3. bridgeHarness 真起控制台：/api/governance/* 未带令牌一律 401，带令牌 status 200 且飞书默认干跑未武装', async () => {
  const h = await bridgeHarness();
  let server;
  try {
    server = h.startConsoleServer();
    await new Promise((resolve, reject) => {
      if (server.listening) { resolve(); return; }
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const port = server.address().port;
    const token = String(h.cfg.consoleToken);
    assert.equal(h.saveExitState(), true, '启动控制台初始化 actionLedger 后不得破坏 saveExitState() 退出保存契约');

    const routes = [
      ['GET', '/api/governance/status'],
      ['GET', '/api/governance/audit/receipt'],
      ['POST', '/api/governance/memory/inspect-bundle'],
      ['POST', '/api/governance/audit/emergency-stop'],
      ['POST', '/api/governance/skills/dry-run'],
    ];
    for (const [method, pathname] of routes) {
      const res = await httpRequest(port, pathname, {
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 401, method + ' ' + pathname + ' 未带令牌必须 401');
      assert.match(res.body, /未授权/);
    }

    const authHeaders = { 'x-console-token': token };
    const statusRes = await httpRequest(port, '/api/governance/status', { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.feishu.id, 'feishu');
    assert.equal(statusJson.feishu.dryRun, true);
    assert.equal(statusJson.feishu.outboundArmed, false);
    assert.equal(statusJson.feishu.enabled, false);
    assert.equal(statusJson.emergencyStop, false);
    assert.ok(Array.isArray(statusJson.providers));
    assert.deepEqual(statusJson.instanceLock, { held: true, ownerTag: 'whale-bridge', pid: process.pid });
    assert.equal(statusRes.body.includes('appSecret'), false);
    assert.equal(statusRes.body.includes('appId'), false);

    // 急停切换持久于闭包台账
    const stopOn = await httpRequest(port, '/api/governance/audit/emergency-stop', {
      method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ active: true }),
    });
    assert.equal(stopOn.status, 200);
    assert.deepEqual(JSON.parse(stopOn.body), { ok: true, emergencyStop: true });
    const statusAfter = JSON.parse((await httpRequest(port, '/api/governance/status', { headers: authHeaders })).body);
    assert.equal(statusAfter.emergencyStop, true);
    const stopOff = await httpRequest(port, '/api/governance/audit/emergency-stop', {
      method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ active: false }),
    });
    assert.equal(stopOff.status, 200);
    assert.equal(JSON.parse(stopOff.body).emergencyStop, false);

    // 干跑（默认安全只读桩）+ 账单
    const dryRes = await httpRequest(port, '/api/governance/skills/dry-run', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        spec: { id: 'harness-demo', name: '夹具干跑', trigger: { kind: 'manual' }, steps: [{ id: 'p', tool: 'propose_commitment', args: { title: '只生成预览' } }] },
      }),
    });
    assert.equal(dryRes.status, 200);
    const dryJson = JSON.parse(dryRes.body);
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.previews.length, 1);
    assert.equal(dryJson.previews[0].requiresConfirmation, true);
    assert.equal(dryJson.previews[0].level, 'L2');
    assert.deepEqual(dryJson.permissions, { reads: [], proposals: ['propose_commitment'], maxLevel: 'L2' });
    const receiptRes = await httpRequest(port, '/api/governance/audit/receipt', { headers: authHeaders });
    assert.equal(receiptRes.status, 200);
    const receiptJson = JSON.parse(receiptRes.body);
    assert.equal(receiptJson.totalActions, 1);
    assert.deepEqual(receiptJson.byLevel, { L0: 0, L1: 1, L2: 0, L3: 0 });

    // 非法日期 400；坏包 400；反提权 400
    const badDay = await httpRequest(port, '/api/governance/audit/receipt?day=bad-day', { headers: authHeaders });
    assert.equal(badDay.status, 400);
    const badBundle = await httpRequest(port, '/api/governance/memory/inspect-bundle', {
      method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ dataBase64: 'AAAA' }),
    });
    assert.equal(badBundle.status, 400);
    const escRes = await httpRequest(port, '/api/governance/skills/dry-run', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ spec: { id: 'esc', name: '提权', trigger: { kind: 'manual' }, autoExecute: true, steps: [{ id: 'a', tool: 'query_agenda' }] } }),
    });
    assert.equal(escRes.status, 400);
    assert.equal(JSON.parse(escRes.body).code, 'skill-escalation-blocked');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

test('4. console-transport.js 白名单包含 5 条 /api/governance/* 且方法归属正确', () => {
  const transportSrc = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/console-transport.js', import.meta.url), 'utf8');
  const expected = [
    '/api/governance/status', '/api/governance/audit/receipt',
    '/api/governance/memory/inspect-bundle', '/api/governance/audit/emergency-stop', '/api/governance/skills/dry-run',
  ];
  for (const p of expected) {
    assert.ok(transportSrc.includes("'" + p + "'"), 'console-transport 源码缺少: ' + p);
  }
  assert.equal(consoleSurface.get.has('/api/governance/status'), true);
  assert.equal(consoleSurface.get.has('/api/governance/audit/receipt'), true);
  assert.equal(consoleSurface.post.has('/api/governance/memory/inspect-bundle'), true);
  assert.equal(consoleSurface.post.has('/api/governance/audit/emergency-stop'), true);
  assert.equal(consoleSurface.post.has('/api/governance/skills/dry-run'), true);
  assert.equal(consoleSurface.get.has('/api/governance/skills/dry-run'), false, 'POST 路由不得进 GET 白名单');
  assert.equal(consoleSurface.post.has('/api/governance/status'), false, 'GET 路由不得进 POST 白名单');
});
