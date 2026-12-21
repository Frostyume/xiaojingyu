// Skill Studio：Skill Studio 声明式微技能编译器、校验器与干跑沙箱离线单测。
// 所有合成敏感样例均运行时拼接；干跑台账配合真实 createActionLedger() 验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  SKILL_SCHEMA_VERSION,
  SKILL_MAX_STEPS,
  SKILL_ALLOWED_TRIGGERS,
  SKILL_READ_STEPS,
  SKILL_PROPOSE_STEPS,
  SKILL_CODES,
  validateMicroSkill,
  compileMicroSkill,
  dryRunMicroSkill,
} from '../runtime/kernel/skill-studio.js';
import { createActionLedger } from '../runtime/kernel/action-envelope.js';

const PEM_HEADER = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const SK_TOKEN = 'sk-' + 'fixturetoken1234';
const GHP_TOKEN = 'ghp_' + 'abcdefghijklmnop';
const GL_TOKEN = 'glpat-' + 'abcdefgh1234';
const BEARER_TOKEN = 'Bearer ' + 'tok_fixture0123456789';
const WIN_USER_PATH = ['C:', 'Users', 'Alice', 'notes.md'].join('\\');
const WIN_PROGRAM_PATH = ['C:', 'Program Files', 'App', 'x.dll'].join('\\');
const WIN_APPDATA_PATH = ['D:', 'Data', 'AppData', 'Roaming', 'x.json'].join('\\');
const POSIX_HOME_PATH = '/home/' + 'alice/secret.txt';
const POSIX_USERS_PATH = '/Users/' + 'bob/Documents/a.md';

const baseSpec = () => ({
  id: 'morning-brief',
  name: '晨间简报',
  trigger: { kind: 'cron-daily', hour: 8, minute: 30 },
  steps: [
    { id: 'agenda', tool: 'query_agenda', args: { days: 1 } },
    { id: 'commit', tool: 'query_commitments', args: { limit: 3 } },
    { id: 'papers', tool: 'search_papers', args: { topic: 'memory' } },
    { id: 'sum', tool: 'summarize_template', args: { template: '日程[{{agenda}}] 委托[{{commit}}] 论文[{{papers}}] 未知[{{missing}}] 构造[{{constructor}}] 算式[{{1+1}}]' } },
    { id: 'draft', tool: 'propose_commitment', args: { title: '跟进 {{papers}}', due: '{{commit}}', nested: { note: '{{sum}}' }, count: 2 } },
  ],
});

const singleStep = (step, extra = {}) => ({
  id: 'unit-skill',
  name: '单步测试',
  trigger: { kind: 'manual' },
  steps: [step],
  ...extra,
});

test('1. 冻结常量与合法微技能：validate / compile / skillHash / 深度冻结 / 权限', () => {
  assert.equal(SKILL_SCHEMA_VERSION, 1);
  assert.equal(SKILL_MAX_STEPS, 6);
  assert.deepEqual([...SKILL_ALLOWED_TRIGGERS], ['manual', 'cron-daily', 'cron-weekly']);
  assert.deepEqual([...SKILL_READ_STEPS], ['query_agenda', 'query_commitments', 'search_papers', 'search_pkm', 'list_mail_headers', 'summarize_template']);
  assert.deepEqual([...SKILL_PROPOSE_STEPS], ['propose_commitment', 'propose_reading_save', 'propose_calendar_event', 'propose_mail_draft']);
  assert.deepEqual({ ...SKILL_CODES }, {
    invalidSpec: 'skill-invalid-spec',
    unsafeStep: 'skill-unsafe-step',
    tooManySteps: 'skill-too-many-steps',
    escalationBlocked: 'skill-escalation-blocked',
    sensitiveBlocked: 'skill-sensitive-blocked',
    stepFailed: 'skill-step-failed',
  });
  for (const frozen of [SKILL_ALLOWED_TRIGGERS, SKILL_READ_STEPS, SKILL_PROPOSE_STEPS, SKILL_CODES]) {
    assert.ok(Object.isFrozen(frozen));
  }

  const spec = baseSpec();
  assert.deepEqual(validateMicroSkill(spec), { ok: true });
  // 合法边界：manual / cron-weekly / 最短最长 id、name、step id
  assert.equal(validateMicroSkill({ ...baseSpec(), trigger: { kind: 'manual' } }).ok, true);
  assert.equal(validateMicroSkill({ ...baseSpec(), trigger: { kind: 'cron-weekly', weekday: 6, hour: 23, minute: 59 } }).ok, true);
  assert.equal(validateMicroSkill({ ...baseSpec(), trigger: { kind: 'cron-daily', hour: 0, minute: 0 } }).ok, true);
  assert.equal(validateMicroSkill({ ...baseSpec(), id: 'ab' }).ok, true);
  assert.equal(validateMicroSkill({ ...baseSpec(), id: 'a'.repeat(48) }).ok, true);
  assert.equal(validateMicroSkill({ ...baseSpec(), name: '名'.repeat(60) }).ok, true);
  assert.equal(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda' })).ok, true);
  assert.equal(validateMicroSkill(singleStep({ id: 'a' + 'b'.repeat(31), tool: 'query_agenda' })).ok, true);

  // compile：规范化结构 / 权限 / 哈希确定性
  const compiled = compileMicroSkill(spec);
  assert.equal(compiled.ok, true);
  const plan = compiled.plan;
  assert.deepEqual(Object.keys(plan), ['schemaVersion', 'id', 'name', 'trigger', 'steps', 'permissions', 'skillHash']);
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.id, 'morning-brief');
  assert.equal(plan.name, '晨间简报');
  assert.deepEqual(plan.trigger, { kind: 'cron-daily', hour: 8, minute: 30 });
  assert.equal(plan.steps.length, 5);
  assert.deepEqual(plan.steps[0], { id: 'agenda', tool: 'query_agenda', args: { days: 1 } });
  assert.deepEqual(plan.steps[4].args, { title: '跟进 {{papers}}', due: '{{commit}}', nested: { note: '{{sum}}' }, count: 2 });
  assert.deepEqual(plan.permissions, {
    reads: ['query_agenda', 'query_commitments', 'search_papers', 'summarize_template'],
    proposals: ['propose_commitment'],
    maxLevel: 'L2',
  });
  assert.match(plan.skillHash, /^[0-9a-f]{64}$/);
  const { skillHash, ...canonical } = plan;
  assert.equal(skillHash, crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex'));
  // 确定性：同规格两次编译哈希相同；不同规格哈希不同
  assert.equal(compileMicroSkill(baseSpec()).plan.skillHash, plan.skillHash);
  assert.notEqual(compileMicroSkill({ ...baseSpec(), name: '晨间简报（改名）' }).plan.skillHash, plan.skillHash);

  // 深度冻结：计划对象不可变更
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.trigger));
  assert.ok(Object.isFrozen(plan.steps));
  assert.ok(Object.isFrozen(plan.steps[0]));
  assert.ok(Object.isFrozen(plan.steps[0].args));
  assert.ok(Object.isFrozen(plan.steps[4].args.nested));
  assert.ok(Object.isFrozen(plan.permissions));
  assert.ok(Object.isFrozen(plan.permissions.reads));
  assert.ok(Object.isFrozen(plan.permissions.proposals));
  assert.throws(() => { plan.name = 'x'; }, TypeError);
  assert.throws(() => { plan.steps[0].args.days = 9; }, TypeError);
  assert.throws(() => { plan.permissions.reads.push('x'); }, TypeError);

  // 只读微技能：maxLevel=L0，无 proposals；重复读工具去重
  const readOnly = compileMicroSkill({
    id: 'read-only', name: '只读技能', trigger: { kind: 'manual' },
    steps: [
      { id: 'a', tool: 'query_agenda' },
      { id: 'b', tool: 'query_agenda', args: { days: 2 } },
      { id: 'c', tool: 'list_mail_headers' },
    ],
  });
  assert.equal(readOnly.ok, true);
  assert.deepEqual(readOnly.plan.permissions, { reads: ['query_agenda', 'list_mail_headers'], proposals: [], maxLevel: 'L0' });
  assert.deepEqual(readOnly.plan.steps[0].args, {}, 'args 缺省规范化为 {}');

  // 输入隔离：编译后修改原始 spec 不影响已冻结 plan（args 为深拷贝）
  const mutable = baseSpec();
  const mutablePlan = compileMicroSkill(mutable).plan;
  mutable.name = '被篡改';
  mutable.steps[3].args.template = '被篡改';
  assert.equal(mutablePlan.name, '晨间简报');
  assert.equal(mutablePlan.steps[3].args.template, spec.steps[3].args.template);

  // compile 校验失败原样返回
  assert.deepEqual(compileMicroSkill({ id: 'Bad' }), { ok: false, code: SKILL_CODES.invalidSpec });
});

test('2. 非法拒绝：结构/工具/步数/cron/原型污染/敏感内容', () => {
  // 非纯对象
  for (const bad of [null, undefined, [], 'spec', 123, new Date()]) {
    assert.deepEqual(validateMicroSkill(bad), { ok: false, code: SKILL_CODES.invalidSpec }, String(bad));
  }
  // 非法 id / name
  for (const id of ['', 'a', 'A-bad', '-bad', 'has space', 'a'.repeat(49), 123]) {
    assert.deepEqual(validateMicroSkill({ ...baseSpec(), id }), { ok: false, code: SKILL_CODES.invalidSpec }, 'id=' + String(id));
  }
  for (const name of ['', '   ', '名'.repeat(61), 123, null]) {
    assert.deepEqual(validateMicroSkill({ ...baseSpec(), name }), { ok: false, code: SKILL_CODES.invalidSpec }, 'name=' + String(name));
  }
  // 非法 trigger / cron 参数
  const badTriggers = [
    undefined, null, [], {}, { kind: 'cron-hourly' },
    { kind: 'cron-daily', hour: 8 },
    { kind: 'cron-daily', hour: 24, minute: 0 },
    { kind: 'cron-daily', hour: -1, minute: 0 },
    { kind: 'cron-daily', hour: 8.5, minute: 0 },
    { kind: 'cron-daily', hour: '8', minute: 0 },
    { kind: 'cron-daily', hour: 8, minute: 60 },
    { kind: 'cron-daily', hour: 8, minute: -1 },
    { kind: 'cron-daily', hour: 8, minute: 1.5 },
    { kind: 'cron-weekly', weekday: 7, hour: 8, minute: 0 },
    { kind: 'cron-weekly', weekday: -1, hour: 8, minute: 0 },
    { kind: 'cron-weekly', weekday: 1.5, hour: 8, minute: 0 },
    { kind: 'cron-weekly', weekday: 1, hour: 8 },
  ];
  for (const trigger of badTriggers) {
    assert.deepEqual(validateMicroSkill({ ...baseSpec(), trigger }), { ok: false, code: SKILL_CODES.invalidSpec }, JSON.stringify(trigger));
  }
  assert.equal(validateMicroSkill({ ...baseSpec(), trigger: { kind: 'manual', hour: 99 } }).ok, true, 'manual 忽略无关字段');

  // 步骤结构：非数组 / 空 / 超 6 步
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), steps: 'x' }), { ok: false, code: SKILL_CODES.invalidSpec });
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), steps: [] }), { ok: false, code: SKILL_CODES.invalidSpec });
  const sevenSteps = Array.from({ length: 7 }, (_, i) => ({ id: 's' + i, tool: 'query_agenda' }));
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), steps: sevenSteps }), { ok: false, code: SKILL_CODES.tooManySteps });
  assert.equal(validateMicroSkill({ ...baseSpec(), steps: sevenSteps.slice(0, 6) }).ok, true, '恰好 6 步合法');

  // 步骤字段
  assert.deepEqual(validateMicroSkill(singleStep('not-an-object')), { ok: false, code: SKILL_CODES.invalidSpec });
  assert.deepEqual(validateMicroSkill(singleStep(null)), { ok: false, code: SKILL_CODES.invalidSpec });
  for (const id of ['', 'Bad', '-x', 'has space', 'a' + 'b'.repeat(32), 123]) {
    assert.deepEqual(validateMicroSkill(singleStep({ id, tool: 'query_agenda' })), { ok: false, code: SKILL_CODES.invalidSpec }, 'step id=' + String(id));
  }
  assert.deepEqual(validateMicroSkill({
    ...baseSpec(),
    steps: [{ id: 'dup', tool: 'query_agenda' }, { id: 'dup', tool: 'query_commitments' }],
  }), { ok: false, code: SKILL_CODES.invalidSpec }, '重复 step id 拒绝');
  for (const args of ['x', [], null, 5]) {
    assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', args })), { ok: false, code: SKILL_CODES.invalidSpec }, 'args=' + JSON.stringify(args));
  }

  // 未列工具（含危险工具）→ unsafeStep
  for (const tool of ['exec', 'shell', 'http', 'fs', 'eval', 'mail_send', 'delete_file', 'write_file', 'query_unknown', '', undefined]) {
    assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool })), { ok: false, code: SKILL_CODES.unsafeStep }, 'tool=' + String(tool));
  }
  for (const tool of [...SKILL_READ_STEPS, ...SKILL_PROPOSE_STEPS]) {
    assert.equal(validateMicroSkill(singleStep({ id: 'a', tool })).ok, true, '白名单工具应通过: ' + tool);
  }

  // 原型污染键（自有键 __proto__ / constructor / prototype）→ invalidSpec
  const protoSpec = JSON.parse('{"id":"pollute","name":"x","trigger":{"kind":"manual"},"steps":[{"id":"a","tool":"query_agenda"}],"__proto__":{"polluted":true}}');
  assert.deepEqual(validateMicroSkill(protoSpec), { ok: false, code: SKILL_CODES.invalidSpec });
  assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', args: JSON.parse('{"prototype":{"polluted":true}}') })), { ok: false, code: SKILL_CODES.invalidSpec });
  assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', args: JSON.parse('{"constructor":{"prototype":{"polluted":true}}}') })), { ok: false, code: SKILL_CODES.invalidSpec });
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), constructor: 'own-key' }), { ok: false, code: SKILL_CODES.invalidSpec });
  assert.equal(({}).polluted, undefined, '不得发生原型污染');

  // 敏感内容 → sensitiveBlocked（名称 / 模板 / args 字符串 / 键名；含零宽混淆）
  const sensitiveTexts = [
    PEM_HEADER,
    '令牌 ' + SK_TOKEN,
    '凭据 ' + GHP_TOKEN,
    '凭据 ' + GL_TOKEN,
    '头 ' + BEARER_TOKEN,
    '路径 ' + WIN_USER_PATH,
    '路径 ' + WIN_PROGRAM_PATH,
    '路径 ' + WIN_APPDATA_PATH,
    '路径 ' + POSIX_HOME_PATH,
    '路径 ' + POSIX_USERS_PATH,
    '令牌 sk-' + 'fixture' + '\u200b' + 'token1234',
  ];
  for (const text of sensitiveTexts) {
    assert.deepEqual(
      validateMicroSkill(singleStep({ id: 'a', tool: 'summarize_template', args: { template: text } })),
      { ok: false, code: SKILL_CODES.sensitiveBlocked },
      '模板应被敏感扫描拦截: ' + text,
    );
  }
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), name: '名称含 ' + SK_TOKEN }), { ok: false, code: SKILL_CODES.sensitiveBlocked });
  assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', args: { [SK_TOKEN]: 1 } })), { ok: false, code: SKILL_CODES.sensitiveBlocked }, '键名同样扫描');
  assert.deepEqual(compileMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', args: { note: PEM_HEADER } })), { ok: false, code: SKILL_CODES.sensitiveBlocked });
});

test('3. 反提权硬锁：autoExecute / level L3 / skipConfirmation 一律 escalationBlocked（且优先）', () => {
  // 声明层
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), autoExecute: true }), { ok: false, code: SKILL_CODES.escalationBlocked });
  assert.deepEqual(validateMicroSkill({ ...baseSpec(), level: 'L3' }), { ok: false, code: SKILL_CODES.escalationBlocked });
  assert.deepEqual(compileMicroSkill({ ...baseSpec(), autoExecute: true }), { ok: false, code: SKILL_CODES.escalationBlocked });
  // 步骤层：在合法 spec 任一步上叠加自我提权字段
  for (const patch of [{ autoExecute: true }, { level: 'L3' }, { skipConfirmation: true }]) {
    const spec = baseSpec();
    spec.steps[0] = { ...spec.steps[0], ...patch };
    assert.deepEqual(validateMicroSkill(spec), { ok: false, code: SKILL_CODES.escalationBlocked }, JSON.stringify(patch));
  }
  // 优先于 unsafeStep / 其它结构错误
  assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool: 'exec', autoExecute: true })), { ok: false, code: SKILL_CODES.escalationBlocked });
  assert.deepEqual(validateMicroSkill(singleStep({ id: 'a', tool: 'shell', skipConfirmation: true })), { ok: false, code: SKILL_CODES.escalationBlocked });
  assert.deepEqual(validateMicroSkill({ autoExecute: true }), { ok: false, code: SKILL_CODES.escalationBlocked }, '硬锁优先于字段校验');
  assert.deepEqual(validateMicroSkill({ level: 'L3' }), { ok: false, code: SKILL_CODES.escalationBlocked });
  // 非严格 true / 非 L3 不误伤
  assert.equal(validateMicroSkill({ ...baseSpec(), autoExecute: 'true', level: 'L2' }).ok, true);
  assert.equal(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', autoExecute: false, skipConfirmation: false, level: 'L1' })).ok, true);
  assert.equal(validateMicroSkill(singleStep({ id: 'a', tool: 'query_agenda', skipConfirmation: 1 })).ok, true);
});

test('4. dryRunMicroSkill：只读串联 + 模板纯字符串替换 + 提案仅预览 + 失败安全终止', async () => {
  const spec = baseSpec();
  delete spec.steps[0].args; // 验证缺省 args 归一化为 {}
  const compiled = compileMicroSkill(spec);
  assert.equal(compiled.ok, true);
  const plan = compiled.plan;

  const calls = [];
  const toolRunner = async (tool, args, outputs) => {
    calls.push({ tool, args, outputs });
    if (tool === 'query_agenda') return { busy: 2, hint: '下午空闲' };
    if (tool === 'query_commitments') return '3 项待办';
    if (tool === 'search_papers') return ['论文A', '论文B'];
    throw new Error('unexpected tool ' + tool);
  };
  const result = await dryRunMicroSkill(plan, { toolRunner });
  assert.equal(result.ok, true);
  assert.equal(result.skillHash, plan.skillHash);
  assert.equal(calls.length, 3, '提案步骤绝不调用 toolRunner');
  assert.deepEqual(calls.map((call) => call.tool), ['query_agenda', 'query_commitments', 'search_papers']);
  assert.deepEqual(calls[0].args, {});
  assert.deepEqual(calls[1].args, { limit: 3 });
  assert.deepEqual(calls[1].outputs, { agenda: { busy: 2, hint: '下午空闲' } });
  assert.deepEqual(calls[2].outputs, { agenda: { busy: 2, hint: '下午空闲' }, commit: '3 项待办' });

  const expectedSummary = '日程[{"busy":2,"hint":"下午空闲"}] 委托[3 项待办] 论文[["论文A","论文B"]] 未知[{{missing}}] 构造[{{constructor}}] 算式[{{1+1}}]';
  assert.equal(result.executedSteps.length, 4);
  assert.deepEqual(result.executedSteps[0], { id: 'agenda', tool: 'query_agenda', level: 'L0', output: { busy: 2, hint: '下午空闲' } });
  assert.deepEqual(result.executedSteps[1], { id: 'commit', tool: 'query_commitments', level: 'L0', output: '3 项待办' });
  assert.deepEqual(result.executedSteps[2], { id: 'papers', tool: 'search_papers', level: 'L0', output: ['论文A', '论文B'] });
  assert.deepEqual(result.executedSteps[3], { id: 'sum', tool: 'summarize_template', level: 'L0', output: expectedSummary });
  assert.equal(result.previews.length, 1);
  assert.deepEqual(result.previews[0], {
    id: 'draft',
    kind: 'proposal-preview',
    tool: 'propose_commitment',
    args: {
      title: '跟进 ["论文A","论文B"]',
      due: '3 项待办',
      nested: { note: expectedSummary },
      count: 2,
    },
    requiresConfirmation: true,
    level: 'L2',
  });

  // 仅提案技能：无需 toolRunner，绝不调用真实执行
  const propOnly = compileMicroSkill({
    id: 'draft-only', name: '仅提案', trigger: { kind: 'manual' },
    steps: [{ id: 'mail', tool: 'propose_mail_draft', args: { subject: '周报草稿', body: '内容 {{unknown}}' } }],
  }).plan;
  const propRun = await dryRunMicroSkill(propOnly);
  assert.equal(propRun.ok, true);
  assert.deepEqual(propRun.executedSteps, []);
  assert.deepEqual(propRun.previews, [{
    id: 'mail', kind: 'proposal-preview', tool: 'propose_mail_draft',
    args: { subject: '周报草稿', body: '内容 {{unknown}}' },
    requiresConfirmation: true, level: 'L2',
  }]);

  // 仅模板技能：无需 toolRunner；{{constructor}} / {{1+1}} / 未知占位符原样保留不求值
  const sumOnly = compileMicroSkill({
    id: 'sum-only', name: '只读模板', trigger: { kind: 'manual' },
    steps: [{ id: 'shape', tool: 'summarize_template', args: { template: '{{constructor}}{{prototype}}{{1+1}}{{toString}}结尾' } }],
  }).plan;
  const sumRun = await dryRunMicroSkill(sumOnly);
  assert.equal(sumRun.ok, true);
  assert.equal(sumRun.executedSteps[0].output, '{{constructor}}{{prototype}}{{1+1}}{{toString}}结尾');

  // 只读步骤缺 toolRunner → stepFailed 安全终止
  const needRunner = compileMicroSkill({
    id: 'need-runner', name: '需要 runner', trigger: { kind: 'manual' },
    steps: [{ id: 'q1', tool: 'query_agenda' }],
  }).plan;
  assert.deepEqual(await dryRunMicroSkill(needRunner), { ok: false, code: SKILL_CODES.stepFailed, failedStep: 'q1', executedSteps: [], previews: [] });

  // 单步异常安全终止：保留失败前已执行步骤，后续步骤不执行
  const failPlan = compileMicroSkill({
    id: 'will-fail', name: '中途失败', trigger: { kind: 'manual' },
    steps: [
      { id: 'a', tool: 'query_agenda' },
      { id: 'bad', tool: 'search_papers', args: { topic: 'x' } },
      { id: 's', tool: 'summarize_template', args: { template: '不应执行' } },
      { id: 'p', tool: 'propose_commitment', args: { title: '不应预览' } },
    ],
  }).plan;
  const failCalls = [];
  const failingRunner = async (tool) => {
    failCalls.push(tool);
    if (tool === 'query_agenda') return 'ok-agenda';
    throw new Error('upstream down');
  };
  const failRes = await dryRunMicroSkill(failPlan, { toolRunner: failingRunner });
  assert.deepEqual(failRes, {
    ok: false,
    code: SKILL_CODES.stepFailed,
    failedStep: 'bad',
    executedSteps: [{ id: 'a', tool: 'query_agenda', level: 'L0', output: 'ok-agenda' }],
    previews: [],
  });
  assert.deepEqual(failCalls, ['query_agenda', 'search_papers']);

  // 非法 plan 输入 → invalidSpec；手工伪造计划里的未列工具 → unsafeStep（失败关闭）
  for (const badPlan of [null, undefined, {}, { steps: 'x', skillHash: 'h' }, { steps: [], skillHash: 123 }]) {
    assert.deepEqual(await dryRunMicroSkill(badPlan), { ok: false, code: SKILL_CODES.invalidSpec });
  }
  assert.deepEqual(
    await dryRunMicroSkill({ steps: [{ id: 'x', tool: 'exec', args: {} }], skillHash: 'h' }),
    { ok: false, code: SKILL_CODES.unsafeStep, failedStep: 'x', executedSteps: [], previews: [] },
  );
  assert.deepEqual(await dryRunMicroSkill({ steps: [{ tool: 'query_agenda' }], skillHash: 'h' }), { ok: false, code: SKILL_CODES.invalidSpec });
});

test('5. 干跑 + 真实 createActionLedger：读/模板记 L0、提案预览记 L1，L3 恒为 0', async () => {
  const ledger = createActionLedger({ now: () => Date.UTC(2026, 11, 20, 16, 30, 0), timeZone: 'Asia/Shanghai' });
  try {
    const plan = compileMicroSkill(baseSpec()).plan;
    const toolRunner = async (tool) => {
      if (tool === 'query_agenda') return '日程文本';
      if (tool === 'query_commitments') return '委托文本';
      if (tool === 'search_papers') return '论文文本';
      throw new Error('unexpected');
    };
    const res = await dryRunMicroSkill(plan, { toolRunner, actionLedger: ledger });
    assert.equal(res.ok, true);
    const rows = ledger.listDay();
    assert.equal(rows.length, 5);
    assert.deepEqual(
      rows.map((row) => ({ level: row.level, actionType: row.actionType, decision: row.decision, targetSummary: row.targetSummary })),
      [
        { level: 'L0', actionType: 'skill.query_agenda', decision: 'allow', targetSummary: 'agenda' },
        { level: 'L0', actionType: 'skill.query_commitments', decision: 'allow', targetSummary: 'commit' },
        { level: 'L0', actionType: 'skill.search_papers', decision: 'allow', targetSummary: 'papers' },
        { level: 'L0', actionType: 'skill.summarize_template', decision: 'allow', targetSummary: 'sum' },
        { level: 'L1', actionType: 'skill.propose_commitment', decision: 'preview', targetSummary: 'draft' },
      ],
    );
    const receipt = ledger.buildDailyReceipt();
    assert.equal(receipt.totalActions, 5);
    assert.deepEqual(receipt.byLevel, { L0: 4, L1: 1, L2: 0, L3: 0 });
    assert.equal(ledger.countL3Today(), 0, '提案步骤绝不产生任何 L3 记录');

    // 中途失败：只记录失败前已成功执行的步骤，后续模板/提案不落账
    const failPlan = compileMicroSkill({
      id: 'fail-mid', name: '中途失败记录', trigger: { kind: 'manual' },
      steps: [
        { id: 'ok', tool: 'query_agenda' },
        { id: 'boom', tool: 'query_commitments' },
        { id: 'never', tool: 'propose_commitment', args: { title: 't' } },
      ],
    }).plan;
    const midRes = await dryRunMicroSkill(failPlan, {
      actionLedger: ledger,
      toolRunner: async (tool) => {
        if (tool === 'query_agenda') return 'ok';
        throw new Error('boom');
      },
    });
    assert.equal(midRes.ok, false);
    assert.equal(midRes.code, SKILL_CODES.stepFailed);
    assert.equal(midRes.failedStep, 'boom');
    const afterRows = ledger.listDay();
    assert.equal(afterRows.length, 6, '仅新增失败前成功执行的 1 条记录');
    assert.equal(afterRows[5].actionType, 'skill.query_agenda');
    assert.equal(afterRows[5].targetSummary, 'ok');
    assert.equal(ledger.listDay().some((row) => row.targetSummary === 'never'), false);
  } finally {
    ledger.close();
  }
});
