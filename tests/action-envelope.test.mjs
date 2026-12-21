// Action Envelope：Action Envelope L0–L3 分级信任策略引擎 + SQLite 行动与花费每日账单离线单测。
// 仅使用 node:sqlite 与 Node 内置模块；所有合成敏感样例均运行时拼接。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACTION_LEVELS,
  ENVELOPE_DEFAULTS,
  ENVELOPE_CODES,
  evaluateActionPolicy,
  sanitizeAuditText,
  csvCell,
  createActionLedger,
} from '../runtime/kernel/action-envelope.js';

const UTC_EVENING = Date.UTC(2026, 11, 20, 16, 30, 0); // 上海 2026-12-21 00:30
const PEM_HEADER = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const SK_TOKEN = 'sk-' + 'fixturetoken1234';
const GHP_TOKEN = 'ghp_' + 'abcdefghijklmnop';
const GL_TOKEN = 'glpat-' + 'abcdefgh1234';
const BEARER_TOKEN = 'Bearer ' + 'tok_fixture0123456789';
const WIN_PATH = ['C:', 'Users', 'Alice', 'projects', 'notes.txt'].join('\\');
const POSIX_PATH = '/home/' + 'alice/.ssh/id_rsa';

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

test('1. 冻结常量与 evaluateActionPolicy：L0/L1/L2 与非法输入', () => {
  assert.deepEqual([...ACTION_LEVELS], ['L0', 'L1', 'L2', 'L3']);
  assert.ok(Object.isFrozen(ACTION_LEVELS));
  assert.ok(Object.isFrozen(ENVELOPE_DEFAULTS) && Object.isFrozen(ENVELOPE_DEFAULTS.l3Allowlist));
  assert.ok(Object.isFrozen(ENVELOPE_CODES));
  assert.deepEqual({ ...ENVELOPE_DEFAULTS }, {
    defaultWriteLevel: 'L2',
    l3Enabled: false,
    l3DailyQuota: 5,
    l3Allowlist: [],
    emergencyStop: false,
    confirmTtlMs: 120000,
    timeZone: 'Asia/Shanghai',
  });
  assert.deepEqual({ ...ENVELOPE_CODES }, {
    invalidAction: 'envelope-invalid-action',
    invalidLevel: 'envelope-invalid-level',
    emergencyStopActive: 'emergency-stop-active',
    l3Disabled: 'l3-disabled',
    l3NotAllowlisted: 'l3-not-allowlisted',
    l3WildcardForbidden: 'l3-wildcard-forbidden',
    l3QuotaExceeded: 'l3-quota-exceeded',
    requiresConfirmation: 'requires-confirmation',
    allowed: 'allowed',
  });

  // 非法 actionType
  for (const bad of [undefined, null, '', 'a', 'A.task', '1task', 'task name', 'task/name', 'task*', 'a'.repeat(65), 123]) {
    assert.deepEqual(
      evaluateActionPolicy({ actionType: bad, requestedLevel: 'L0' }),
      { ok: false, decision: 'deny', code: ENVELOPE_CODES.invalidAction },
      '应拒绝 actionType: ' + String(bad),
    );
  }
  // 非法 level
  for (const bad of ['', 'L4', 'l0', 'admin', null, 2]) {
    assert.deepEqual(
      evaluateActionPolicy({ actionType: 'schedule.write', requestedLevel: bad }),
      { ok: false, decision: 'deny', code: ENVELOPE_CODES.invalidLevel },
    );
  }
  // L0：只读查证放行，急停下仍可读
  assert.deepEqual(evaluateActionPolicy({ actionType: 'calendar.read', requestedLevel: 'L0' }), {
    ok: true, decision: 'allow', level: 'L0', requiresConfirmation: false, mutatesExternal: false, code: ENVELOPE_CODES.allowed,
  });
  assert.equal(evaluateActionPolicy({ actionType: 'calendar.read', requestedLevel: 'L0', policy: { emergencyStop: true } }).ok, true);
  // L1：仅预览；急停阻断
  assert.deepEqual(evaluateActionPolicy({ actionType: 'mail.draft', requestedLevel: 'L1' }), {
    ok: true, decision: 'preview', level: 'L1', requiresConfirmation: false, mutatesExternal: false, code: ENVELOPE_CODES.allowed,
  });
  assert.deepEqual(evaluateActionPolicy({ actionType: 'mail.draft', requestedLevel: 'L1', policy: { emergencyStop: true } }), {
    ok: false, decision: 'deny', code: ENVELOPE_CODES.emergencyStopActive,
  });
  // L2：默认档位（requestedLevel 缺省 = L2）需确认并带 TTL
  assert.deepEqual(evaluateActionPolicy({ actionType: 'schedule.write' }), {
    ok: true, decision: 'confirm', level: 'L2', requiresConfirmation: true, mutatesExternal: true, ttlMs: 120000, code: ENVELOPE_CODES.requiresConfirmation,
  });
  assert.equal(evaluateActionPolicy({ actionType: 'schedule.write', requestedLevel: 'L2', policy: { confirmTtlMs: 60000 } }).ttlMs, 60000);
  assert.deepEqual(evaluateActionPolicy({ actionType: 'schedule.write', requestedLevel: 'L2', policy: { emergencyStop: true } }), {
    ok: false, decision: 'deny', code: ENVELOPE_CODES.emergencyStopActive,
  });
  // 急停优先于 L3 其它闸门
  assert.deepEqual(evaluateActionPolicy({ actionType: 'schedule.write', requestedLevel: 'L3', policy: { emergencyStop: true } }), {
    ok: false, decision: 'deny', code: ENVELOPE_CODES.emergencyStopActive,
  });
  // actionType 长度边界：1 + 63 = 64 合法，65 已在上方拒绝
  assert.equal(evaluateActionPolicy({ actionType: 'a' + 'b'.repeat(63), requestedLevel: 'L0' }).ok, true);
});

test('2. L3 五道失败关闭闸门逐一验证', () => {
  const action = 'schedule.write';
  // 闸门 1：未启用（严格 === true）
  assert.deepEqual(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3' }), { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3Disabled });
  assert.deepEqual(
    evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { l3Enabled: 'true', l3Allowlist: [action] } }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3Disabled },
  );
  // 闸门 2：白名单任何条目含 * → 拒收（优先于未命中检查）
  for (const allow of [['*'], ['mail.*', action], ['a*b'], [action, '*']]) {
    assert.deepEqual(
      evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { l3Enabled: true, l3Allowlist: allow } }),
      { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3WildcardForbidden },
      JSON.stringify(allow),
    );
  }
  assert.deepEqual(
    evaluateActionPolicy({ actionType: 'other.task', requestedLevel: 'L3', policy: { l3Enabled: true, l3Allowlist: ['*'] } }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3WildcardForbidden },
  );
  // 闸门 3：不在精确白名单
  assert.deepEqual(
    evaluateActionPolicy({ actionType: 'mail.send', requestedLevel: 'L3', policy: { l3Enabled: true, l3Allowlist: [action] } }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3NotAllowlisted },
  );
  assert.deepEqual(
    evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { l3Enabled: true, l3Allowlist: [] } }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3NotAllowlisted },
  );
  // 闸门 4：超日配额
  const enabledPolicy = { l3Enabled: true, l3Allowlist: [action] };
  assert.deepEqual(
    evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { ...enabledPolicy, l3DailyQuota: 2 }, l3UsedToday: 2 }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3QuotaExceeded },
  );
  assert.deepEqual(
    evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: enabledPolicy, l3UsedToday: 5 }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3QuotaExceeded },
  );
  assert.deepEqual(
    evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { ...enabledPolicy, l3DailyQuota: 1 }, l3UsedToday: 1 }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3QuotaExceeded },
  );
  // 闸门 5：全部满足放行并返回 remainingQuota
  assert.deepEqual(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: enabledPolicy }), {
    ok: true, decision: 'allow-l3', level: 'L3', requiresConfirmation: false, mutatesExternal: true, remainingQuota: 4, code: ENVELOPE_CODES.allowed,
  });
  assert.deepEqual(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { ...enabledPolicy, l3DailyQuota: 2 }, l3UsedToday: 1 }), {
    ok: true, decision: 'allow-l3', level: 'L3', requiresConfirmation: false, mutatesExternal: true, remainingQuota: 0, code: ENVELOPE_CODES.allowed,
  });
  // 配额夹取 1..100
  assert.equal(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { ...enabledPolicy, l3DailyQuota: 0 }, l3UsedToday: 0 }).remainingQuota, 0, 'quota 0 夹取为 1');
  assert.deepEqual(
    evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { ...enabledPolicy, l3DailyQuota: 0 }, l3UsedToday: 1 }),
    { ok: false, decision: 'deny', code: ENVELOPE_CODES.l3QuotaExceeded },
  );
  assert.equal(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { ...enabledPolicy, l3DailyQuota: 999 }, l3UsedToday: 99 }).remainingQuota, 0, 'quota 999 夹取为 100');
  // l3UsedToday 非法/负数按 0 处理
  assert.equal(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: enabledPolicy, l3UsedToday: -3 }).remainingQuota, 4);
  assert.equal(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: enabledPolicy, l3UsedToday: 'abc' }).remainingQuota, 4);
  // 白名单条目首尾空白不影响精确命中
  assert.equal(evaluateActionPolicy({ actionType: action, requestedLevel: 'L3', policy: { l3Enabled: true, l3Allowlist: [' ' + action + ' '] } }).ok, true);
});

test('3. sanitizeAuditText 脱敏与 csvCell 防公式注入单元', () => {
  // 私钥头
  assert.equal(sanitizeAuditText('写入前检查 ' + PEM_HEADER + ' 尾部'), '写入前检查 [REDACTED] 尾部');
  // 常见令牌
  assert.equal(sanitizeAuditText('令牌 ' + SK_TOKEN + ' 访问'), '令牌 [REDACTED] 访问');
  assert.equal(sanitizeAuditText('凭据 ' + GHP_TOKEN), '凭据 [REDACTED]');
  assert.equal(sanitizeAuditText('凭据 ' + GL_TOKEN), '凭据 [REDACTED]');
  assert.equal(sanitizeAuditText('头 Authorization: ' + BEARER_TOKEN), '头 Authorization: [REDACTED]');
  // 本机绝对路径
  assert.equal(sanitizeAuditText('读取 ' + WIN_PATH + ' 完成'), '读取 [REDACTED] 完成');
  assert.equal(sanitizeAuditText('读取 ' + POSIX_PATH + ' 完成'), '读取 [REDACTED] 完成');
  assert.equal(sanitizeAuditText('读取 /Users/' + 'alice/notes.md'), '读取 [REDACTED]');
  // 控制符 / bidi / 换行规范化（换行归一为空格）
  assert.equal(sanitizeAuditText('标\u0007题\u202e文\n本'), '标题文 本');
  // 零宽字符混淆的令牌同样命中
  assert.equal(sanitizeAuditText('令牌 sk-' + 'fixture' + '\u200b' + 'token1234'), '令牌 [REDACTED]');
  // 普通文本不变；按码点截断；非字符串返回空
  assert.equal(sanitizeAuditText('普通审计描述，没有敏感内容。'), '普通审计描述，没有敏感内容。');
  assert.equal(Array.from(sanitizeAuditText('😀'.repeat(300))).length, 240);
  assert.equal(sanitizeAuditText('abcdef', 2), 'ab');
  assert.equal(sanitizeAuditText(null), '');
  assert.equal(sanitizeAuditText(123), '');

  // csvCell：六种危险首字符（= + - @ \t \r）前置单引号
  assert.equal(csvCell('=CMD|calc'), `"'=CMD|calc"`);
  assert.equal(csvCell('+1'), `"'+1"`);
  assert.equal(csvCell('-1'), `"'-1"`);
  assert.equal(csvCell('@SUM(A1:A2)'), `"'@SUM(A1:A2)"`);
  assert.equal(csvCell('\tfoo'), `"'\tfoo"`);
  assert.equal(csvCell('\rfoo'), `"'\rfoo"`);
  assert.equal(csvCell('正常文本'), '"正常文本"');
  assert.equal(csvCell('a"b'), `"a""b"`);
  assert.equal(csvCell(123), '"123"');
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(undefined), '""');
  assert.equal(csvCell('=1+2,"x"'), `"'=1+2,""x"""`);
});

test('4. SQLite 台账：dayKey 时区、record/listDay/countL3Today 与每日账单严格对账', () => {
  let clock = UTC_EVENING;
  const ledger = createActionLedger({ now: () => clock, timeZone: 'Asia/Shanghai' });
  try {
    // 时区：UTC 16:30 = 上海次日 00:30
    assert.equal(ledger.dayKey(), '2026-12-21');
    assert.equal(ledger.dayKey(Date.UTC(2026, 11, 20, 15, 59, 59)), '2026-12-20');
    const utcLedger = createActionLedger({ now: () => UTC_EVENING, timeZone: 'UTC' });
    assert.equal(utcLedger.dayKey(), '2026-12-20');
    utcLedger.close();

    assert.equal(ledger.isEmergencyStop(), false);
    assert.equal(ledger.countL3Today(), 0);
    assert.deepEqual(ledger.listDay(), []);
    assert.deepEqual(ledger.buildDailyReceipt(), {
      ok: true, dayKey: '2026-12-21', emergencyStop: false, totalActions: 0,
      byLevel: { L0: 0, L1: 0, L2: 0, L3: 0 }, byDecision: {}, totalTokens: 0, totalCostCny: 0, entries: [],
    });

    // 写入多样记录
    const r1 = ledger.record({ level: 'L0', actionType: 'calendar.read', decision: 'allow', targetSummary: '读取今日日程', tokenCount: 10, costCny: 0 });
    assert.equal(r1.id, 1);
    assert.equal(r1.dayKey, '2026-12-21');
    clock += 1000;
    const r2 = ledger.record({ level: 'L1', actionType: 'mail.draft', decision: 'preview', targetSummary: '邮件草稿预览', tokenCount: 20, costCny: 0.1, detail: { chars: 120 } });
    assert.equal(r2.id, 2);
    clock += 1000;
    ledger.record({ level: 'L2', actionType: 'schedule.write', decision: 'confirm', targetSummary: '写入日程：周五 14:00 复盘', confirmedBy: 'owner', tokenCount: 30, costCny: 0.2, status: 'pending-confirm' });
    clock += 1000;
    ledger.record({ level: 'L2', actionType: 'schedule.write', decision: 'deny', targetSummary: '被策略拒绝的写入', tokenCount: 0, costCny: 0 });
    clock += 1000;
    ledger.record({ level: 'L3', actionType: 'schedule.write', decision: 'allow-l3', targetSummary: 'L3 自动写入 1', tokenCount: 5, costCny: 0.000001 });
    clock += 1000;
    ledger.record({ level: 'L3', actionType: 'schedule.write', decision: 'allow-l3', targetSummary: 'L3 自动写入 2', tokenCount: 5, costCny: 0 });
    clock += 1000;
    ledger.record({ level: 'L3', actionType: 'mail.send', decision: 'deny', targetSummary: 'L3 被配额拒绝', tokenCount: 0, costCny: 0 });

    // countL3Today：仅统计当日 level=L3 且 decision=allow-l3 的实际记录
    assert.equal(ledger.countL3Today(), 2);
    assert.equal(ledger.countL3Today('schedule.write'), 2);
    assert.equal(ledger.countL3Today('mail.send'), 0);

    const rows = ledger.listDay();
    assert.equal(rows.length, 7);
    assert.deepEqual(rows.map((row) => row.id), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(rows[2], {
      id: 3, at: UTC_EVENING + 2000, dayKey: '2026-12-21', level: 'L2', actionType: 'schedule.write', decision: 'confirm',
      targetSummary: '写入日程：周五 14:00 复盘', confirmedBy: 'owner', tokenCount: 30, costCny: 0.2, status: 'pending-confirm', detail: {},
    });
    assert.deepEqual(rows[1].detail, { chars: 120 });
    assert.equal(rows[1].status, 'recorded');

    // 严格对账：100% 依据 SQLite 当日实际行
    const receipt = ledger.buildDailyReceipt();
    assert.equal(receipt.ok, true);
    assert.equal(receipt.dayKey, '2026-12-21');
    assert.equal(receipt.emergencyStop, false);
    assert.equal(receipt.totalActions, 7);
    assert.deepEqual(receipt.byLevel, { L0: 1, L1: 1, L2: 2, L3: 3 });
    assert.deepEqual(receipt.byDecision, { allow: 1, preview: 1, confirm: 1, deny: 2, 'allow-l3': 2 });
    assert.equal(receipt.totalTokens, 10 + 20 + 30 + 0 + 5 + 5 + 0);
    assert.equal(receipt.totalCostCny, 0.300001);
    assert.equal(receipt.totalCostCny, Math.round((0 + 0.1 + 0.2 + 0 + 0.000001 + 0 + 0) * 1e6) / 1e6);
    assert.deepEqual(receipt.entries, rows);
    // extraTokenCostCny 与 6 位小数四舍五入
    assert.equal(ledger.buildDailyReceipt({ extraTokenCostCny: 0.0000006 }).totalCostCny, 0.300002);
    assert.equal(ledger.buildDailyReceipt({ extraTokenCostCny: -5 }).totalCostCny, 0.300001, '负额外成本按 0 处理');

    // 排序：按 at ASC（clock 回拨后插入的较早记录排最前，而非按 id）
    clock = UTC_EVENING - 500;
    const lateId = ledger.record({ level: 'L0', actionType: 'calendar.read', decision: 'allow', targetSummary: '较早时间戳的记录', tokenCount: 1, costCny: 0 });
    assert.equal(lateId.id, 8);
    const sorted = ledger.listDay('2026-12-21');
    assert.equal(sorted[0].id, 8, 'at 最小者排最前（即便 id 最大）');
    assert.equal(sorted[0].at, UTC_EVENING - 500);
    assert.deepEqual(sorted.slice(1).map((row) => row.id), [1, 2, 3, 4, 5, 6, 7]);
  } finally {
    ledger.close();
    ledger.close(); // 幂等关闭
  }
});

test('5. record 校验与脱敏：私钥/令牌/路径落库前替换为 [REDACTED]', () => {
  const ledger = createActionLedger({ now: () => UTC_EVENING, timeZone: 'Asia/Shanghai' });
  try {
    const dirty = '私钥 ' + PEM_HEADER + ' 令牌 ' + SK_TOKEN + ' 与 ' + GHP_TOKEN + ' 路径 ' + WIN_PATH + ' 以及 ' + POSIX_PATH + ' 结束';
    const saved = ledger.record({
      level: 'L2', actionType: 'mail.send', decision: 'confirm',
      targetSummary: dirty,
      confirmedBy: 'owner ' + SK_TOKEN,
      tokenCount: 3, costCny: 0.5,
      detail: { note: '含路径 ' + WIN_PATH },
    });
    assert.equal(saved.id, 1);
    const [row] = ledger.listDay();
    for (const raw of [PEM_HEADER, SK_TOKEN, GHP_TOKEN, WIN_PATH, POSIX_PATH, 'BEGIN RSA', 'Alice']) {
      assert.equal(row.targetSummary.includes(raw), false, 'targetSummary 不得含原文: ' + raw);
    }
    assert.ok(row.targetSummary.includes('[REDACTED]'));
    assert.equal(row.targetSummary.includes('结束'), true);
    assert.equal(row.confirmedBy, 'owner [REDACTED]');
    assert.equal(row.detail.note, '含路径 [REDACTED]');
    const csv = ledger.exportReceiptCsv();
    assert.equal(csv.includes(SK_TOKEN), false);
    assert.equal(csv.includes(GHP_TOKEN), false);
    assert.equal(csv.includes('Alice'), false);

    // 非法字段一律拒绝（抛错，不落库）
    const base = { level: 'L2', actionType: 'schedule.write', decision: 'confirm' };
    assert.throws(() => ledger.record({ ...base, level: 'L9' }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, actionType: 'Bad Action' }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, decision: '   ' }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, tokenCount: -1 }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, tokenCount: 1.5 }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, tokenCount: '5' }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, costCny: -0.1 }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, costCny: Number.NaN }), /action-ledger-invalid-record/);
    assert.throws(() => ledger.record({ ...base, costCny: Infinity }), /action-ledger-invalid-record/);
    assert.equal(ledger.listDay().length, 1, '非法 record 不得落库');

    // costCny 四舍五入到 6 位小数
    ledger.record({ ...base, costCny: 1.2345678, tokenCount: 0 });
    ledger.record({ ...base, costCny: 0.0000004, tokenCount: 0 });
    const rows = ledger.listDay();
    assert.equal(rows[1].costCny, 1.234568);
    assert.equal(rows[2].costCny, 0);
  } finally {
    ledger.close();
  }
});

test('6. SQLite 落盘与重启：急停状态持久化在 action_ledger_meta 表，重启不丢失', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-action-ledger-'));
  const dbPath = path.join(dir, 'nested', 'ledger.db');
  try {
    const first = createActionLedger({ dbPath, now: () => UTC_EVENING, timeZone: 'Asia/Shanghai' });
    assert.equal(first.isEmergencyStop(), false);
    first.record({ level: 'L2', actionType: 'schedule.write', decision: 'confirm', targetSummary: '重启前记录', tokenCount: 7, costCny: 0.25 });
    assert.equal(first.setEmergencyStop(true), true);
    assert.equal(first.isEmergencyStop(), true);
    first.close();
    first.close();

    const second = createActionLedger({ dbPath, now: () => UTC_EVENING + 60_000, timeZone: 'Asia/Shanghai' });
    assert.equal(second.isEmergencyStop(), true, 'close + 重新打开后急停仍为 true');
    const rows = second.listDay('2026-12-21');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].targetSummary, '重启前记录');
    assert.equal(second.buildDailyReceipt().emergencyStop, true);
    assert.equal(second.buildDailyReceipt().totalCostCny, 0.25);
    assert.equal(second.setEmergencyStop(false), false);
    assert.equal(second.isEmergencyStop(), false);
    second.record({ level: 'L0', actionType: 'calendar.read', decision: 'allow', tokenCount: 1, costCny: 0 });
    second.close();

    const third = createActionLedger({ dbPath, now: () => UTC_EVENING + 120_000, timeZone: 'Asia/Shanghai' });
    assert.equal(third.isEmergencyStop(), false, '解除急停同样持久化');
    assert.equal(third.listDay('2026-12-21').length, 2);
    assert.equal(third.countL3Today(), 0);
    third.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('7. 多日隔离、CSV 导出防公式注入与 JSON 回解', () => {
  let clock = UTC_EVENING;
  const ledger = createActionLedger({ now: () => clock, timeZone: 'Asia/Shanghai' });
  try {
    ledger.record({ level: 'L2', actionType: 'mail.send', decision: 'confirm', targetSummary: '=CMD|/C calc', confirmedBy: 'owner', tokenCount: 12, costCny: 0.12, detail: { to: 'a@b.c', quota: 2 } });
    ledger.record({ level: 'L1', actionType: 'mail.draft', decision: 'preview', targetSummary: '+1+2', tokenCount: 3, costCny: 0.03 });
    ledger.record({ level: 'L0', actionType: 'calendar.read', decision: 'allow', targetSummary: '-1', tokenCount: 1, costCny: 0.01 });
    ledger.record({ level: 'L3', actionType: 'schedule.write', decision: 'allow-l3', targetSummary: '@SUM(A1:A2)', tokenCount: 4, costCny: 0.04, status: 'done' });
    ledger.record({ level: 'L2', actionType: 'schedule.write', decision: 'confirm', targetSummary: '写入了 "日程A", 备注', tokenCount: 6, costCny: 0.06 });

    // 次日记录不得混入当日账单
    clock = UTC_EVENING + 24 * 3600 * 1000;
    ledger.record({ level: 'L2', actionType: 'schedule.write', decision: 'confirm', targetSummary: '次日记录', tokenCount: 100, costCny: 1 });

    const day1 = ledger.buildDailyReceipt({ dayKey: '2026-12-21' });
    const day2 = ledger.buildDailyReceipt({ dayKey: '2026-12-22' });
    assert.equal(day1.totalActions, 5);
    assert.equal(day1.totalTokens, 12 + 3 + 1 + 4 + 6);
    assert.equal(day1.totalCostCny, 0.26);
    assert.equal(day1.byLevel.L0 + day1.byLevel.L1 + day1.byLevel.L2 + day1.byLevel.L3, 5);
    assert.deepEqual(day1.byLevel, { L0: 1, L1: 1, L2: 2, L3: 1 });
    assert.deepEqual(day1.byDecision, { confirm: 2, preview: 1, allow: 1, 'allow-l3': 1 });
    assert.equal(day2.totalActions, 1);
    assert.equal(day2.totalTokens, 100);
    assert.equal(day2.totalCostCny, 1);
    assert.equal(day2.entries[0].targetSummary, '次日记录');
    assert.equal(ledger.buildDailyReceipt().dayKey, '2026-12-22', '默认 dayKey 跟随 now() 当前日期');

    // CSV：表头 + 5 行；解析后逐格核对；公式注入全部前置单引号
    const csv = ledger.exportReceiptCsv('2026-12-21');
    const parsed = parseCsv(csv);
    assert.deepEqual(parsed[0], ['id', 'at', 'dayKey', 'level', 'actionType', 'decision', 'targetSummary', 'confirmedBy', 'tokenCount', 'costCny', 'status', 'detail']);
    assert.equal(parsed.length, 6);
    assert.equal(parsed[1][6], `'=CMD|/C calc`);
    assert.equal(parsed[2][6], `'+1+2`);
    assert.equal(parsed[3][6], `'-1`);
    assert.equal(parsed[4][6], `'@SUM(A1:A2)`);
    assert.equal(parsed[5][6], '写入了 "日程A", 备注');
    for (const cellText of [`"'=CMD|/C calc"`, `"'+1+2"`, `"'-1"`, `"'@SUM(A1:A2)"`]) {
      assert.ok(csv.includes(cellText), 'CSV 应包含防注入单元格: ' + cellText);
    }
    assert.equal(parsed[1][10], 'recorded');
    assert.equal(parsed[4][10], 'done');
    assert.deepEqual(JSON.parse(parsed[1][11]), { to: 'a@b.c', quota: 2 });

    // JSON 导出可回解且与 buildDailyReceipt 完全一致
    const parsedJson = JSON.parse(ledger.exportReceiptJson('2026-12-21'));
    assert.deepEqual(parsedJson, day1);
    assert.equal(parsedJson.ok, true);
    assert.equal(parsedJson.totalActions, 5);
    assert.equal(parsedJson.totalCostCny, 0.26);
    // 跨日清单互不污染
    assert.equal(ledger.listDay('2026-12-21').length, 5);
    assert.equal(ledger.listDay('2026-12-22').length, 1);
    assert.equal(ledger.listDay('2026-12-23').length, 0);
  } finally {
    ledger.close();
  }
});
