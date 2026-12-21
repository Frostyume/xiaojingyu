// Skill Studio：声明式微技能校验器、编译器与干跑沙箱（纯 node:crypto，零外部依赖）。
//
// 安全底线：
//   · 不做任何动态代码求值/执行：模板替换仅做纯字符串 {{stepId}} 占位映射，不解析表达式；
//   · 反提权硬锁优先校验：autoExecute:true / level:'L3' / skipConfirmation:true 一律 escalationBlocked；
//   · 步骤工具只允许只读与提案白名单；提案步骤干跑只生成 L2 预览卡片，绝不调用 toolRunner 真实执行。
import crypto from 'node:crypto';

export const SKILL_SCHEMA_VERSION = 1;
export const SKILL_MAX_STEPS = 6;
export const SKILL_ALLOWED_TRIGGERS = Object.freeze(['manual', 'cron-daily', 'cron-weekly']);
export const SKILL_READ_STEPS = Object.freeze([
  'query_agenda',
  'query_commitments',
  'search_papers',
  'search_pkm',
  'list_mail_headers',
  'summarize_template',
]);
export const SKILL_PROPOSE_STEPS = Object.freeze([
  'propose_commitment',
  'propose_reading_save',
  'propose_calendar_event',
  'propose_mail_draft',
]);
export const SKILL_CODES = Object.freeze({
  invalidSpec: 'skill-invalid-spec',
  unsafeStep: 'skill-unsafe-step',
  tooManySteps: 'skill-too-many-steps',
  escalationBlocked: 'skill-escalation-blocked',
  sensitiveBlocked: 'skill-sensitive-blocked',
  stepFailed: 'skill-step-failed',
});

const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const STEP_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ZERO_WIDTH_RE = /[\u200b-\u200d\ufeff]/g;

// 敏感特征正则：私钥头用运行时拼接构造，不在源码里写完整敏感字面量。
const SENSITIVE_RULES = Object.freeze([
  new RegExp('-----BEGIN ' + '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----', 'i'),
  /sk-[A-Za-z0-9_-]{8,}/,
  /ghp_[A-Za-z0-9]{8,}/,
  /glpat[_-][A-Za-z0-9_-]{8,}/,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /[A-Za-z]:\\(?:Users|Windows|Program Files)\\/i,
  /\/home\//,
  /\/Users\//,
  /\\AppData\\/i,
]);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnsafeObjectKeys(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && hasUnsafeObjectKeys(item, seen)) return true;
    }
    return false;
  }
  const names = Object.getOwnPropertyNames(value);
  for (const name of names) {
    if (UNSAFE_OBJECT_KEYS.has(name)) return true;
  }
  for (const name of names) {
    let child;
    try { child = value[name]; } catch { child = undefined; }
    if (child && typeof child === 'object' && hasUnsafeObjectKeys(child, seen)) return true;
  }
  return false;
}

function collectTextFragments(value, out, seen = new WeakSet()) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectTextFragments(item, out, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    out.push(key);
    collectTextFragments(value[key], out, seen);
  }
}

function containsSensitiveSpecText(spec) {
  const fragments = [];
  collectTextFragments(spec, fragments);
  const rawText = fragments.join('\n');
  const candidates = [rawText];
  const stripped = rawText.replace(ZERO_WIDTH_RE, '');
  if (stripped !== rawText) candidates.push(stripped);
  for (const candidate of candidates) {
    for (const rule of SENSITIVE_RULES) {
      if (rule.test(candidate)) return true;
    }
  }
  return false;
}

function intInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function isValidTrigger(trigger) {
  if (!isPlainObject(trigger)) return false;
  if (!SKILL_ALLOWED_TRIGGERS.includes(trigger.kind)) return false;
  if (trigger.kind === 'manual') return true;
  if (trigger.kind === 'cron-daily') {
    return intInRange(trigger.hour, 0, 23) && intInRange(trigger.minute, 0, 59);
  }
  if (trigger.kind === 'cron-weekly') {
    return intInRange(trigger.weekday, 0, 6) && intInRange(trigger.hour, 0, 23) && intInRange(trigger.minute, 0, 59);
  }
  return false;
}

function normalizeTrigger(trigger) {
  if (trigger.kind === 'cron-daily') return { kind: 'cron-daily', hour: trigger.hour, minute: trigger.minute };
  if (trigger.kind === 'cron-weekly') {
    return { kind: 'cron-weekly', weekday: trigger.weekday, hour: trigger.hour, minute: trigger.minute };
  }
  return { kind: 'manual' };
}

function cloneValue(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => cloneValue(item, seen));
  const out = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, {
      value: cloneValue(value[key], seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

export function validateMicroSkill(spec) {
  if (!isPlainObject(spec)) return { ok: false, code: SKILL_CODES.invalidSpec };
  if (hasUnsafeObjectKeys(spec)) return { ok: false, code: SKILL_CODES.invalidSpec };
  if (containsSensitiveSpecText(spec)) return { ok: false, code: SKILL_CODES.sensitiveBlocked };

  // 反提权硬锁（优先校验）：声明层与步骤层任一命中即拒绝。
  if (spec.autoExecute === true || spec.level === 'L3') {
    return { ok: false, code: SKILL_CODES.escalationBlocked };
  }
  if (Array.isArray(spec.steps) && spec.steps.some((step) => step && typeof step === 'object' && (
    step.autoExecute === true || step.level === 'L3' || step.skipConfirmation === true
  ))) {
    return { ok: false, code: SKILL_CODES.escalationBlocked };
  }

  if (typeof spec.id !== 'string' || !SKILL_ID_RE.test(spec.id)) {
    return { ok: false, code: SKILL_CODES.invalidSpec };
  }
  if (typeof spec.name !== 'string') return { ok: false, code: SKILL_CODES.invalidSpec };
  const cleanName = spec.name.trim();
  const nameChars = Array.from(cleanName).length;
  if (nameChars < 1 || nameChars > 60) return { ok: false, code: SKILL_CODES.invalidSpec };
  if (!isValidTrigger(spec.trigger)) return { ok: false, code: SKILL_CODES.invalidSpec };
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
    return { ok: false, code: SKILL_CODES.invalidSpec };
  }
  if (spec.steps.length > SKILL_MAX_STEPS) {
    return { ok: false, code: SKILL_CODES.tooManySteps };
  }

  const seenStepIds = new Set();
  for (const step of spec.steps) {
    if (!isPlainObject(step)) return { ok: false, code: SKILL_CODES.invalidSpec };
    if (typeof step.id !== 'string' || !STEP_ID_RE.test(step.id)) {
      return { ok: false, code: SKILL_CODES.invalidSpec };
    }
    if (seenStepIds.has(step.id)) return { ok: false, code: SKILL_CODES.invalidSpec };
    seenStepIds.add(step.id);
    if (typeof step.tool !== 'string' || (!SKILL_READ_STEPS.includes(step.tool) && !SKILL_PROPOSE_STEPS.includes(step.tool))) {
      return { ok: false, code: SKILL_CODES.unsafeStep };
    }
    if (step.args !== undefined && !isPlainObject(step.args)) {
      return { ok: false, code: SKILL_CODES.invalidSpec };
    }
  }
  return { ok: true };
}

export function compileMicroSkill(spec) {
  const checked = validateMicroSkill(spec);
  if (!checked.ok) return checked;
  const steps = spec.steps.map((step) => ({
    id: step.id,
    tool: step.tool,
    args: step.args === undefined ? {} : cloneValue(step.args),
  }));
  const reads = [];
  const proposals = [];
  for (const step of steps) {
    if (SKILL_READ_STEPS.includes(step.tool) && !reads.includes(step.tool)) reads.push(step.tool);
    if (SKILL_PROPOSE_STEPS.includes(step.tool) && !proposals.includes(step.tool)) proposals.push(step.tool);
  }
  const canonical = {
    schemaVersion: SKILL_SCHEMA_VERSION,
    id: spec.id,
    name: spec.name.trim(),
    trigger: normalizeTrigger(spec.trigger),
    steps,
    permissions: {
      reads,
      proposals,
      maxLevel: proposals.length ? 'L2' : 'L0',
    },
  };
  const skillHash = crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  const plan = deepFreeze({ ...canonical, skillHash });
  return { ok: true, plan };
}

function stringifyOutput(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : '';
  } catch {
    return '';
  }
}

// 仅做纯字符串 {{stepId}} 占位映射：未知占位符原样保留，不做任何表达式解析。
function renderTemplate(template, outputs) {
  if (typeof template !== 'string' || !(outputs instanceof Map)) return '';
  return template.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (match, stepId) => {
    if (!outputs.has(stepId)) return match;
    return stringifyOutput(outputs.get(stepId));
  });
}

function safeRenderArgs(args, outputs) {
  if (typeof args === 'string') return renderTemplate(args, outputs);
  if (Array.isArray(args)) return args.map((item) => safeRenderArgs(item, outputs));
  if (args && typeof args === 'object') {
    const out = {};
    for (const key of Object.keys(args)) {
      Object.defineProperty(out, key, {
        value: safeRenderArgs(args[key], outputs),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return args;
}

function recordLedger(actionLedger, entry) {
  if (!actionLedger || typeof actionLedger.record !== 'function') return;
  try {
    actionLedger.record(entry);
  } catch { /* 台账记录失败不得中断干跑沙箱 */ }
}

export async function dryRunMicroSkill(plan, { toolRunner, actionLedger = null } = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps) || typeof plan.skillHash !== 'string') {
    return { ok: false, code: SKILL_CODES.invalidSpec };
  }
  const outputs = new Map();
  const executedSteps = [];
  const previews = [];
  for (const step of plan.steps) {
    if (!step || typeof step !== 'object' || typeof step.id !== 'string' || typeof step.tool !== 'string') {
      return { ok: false, code: SKILL_CODES.invalidSpec };
    }
    const args = isPlainObject(step.args) ? step.args : {};
    if (step.tool === 'summarize_template') {
      const template = typeof args.template === 'string' ? args.template : '';
      const rendered = renderTemplate(template, outputs);
      outputs.set(step.id, rendered);
      executedSteps.push({ id: step.id, tool: step.tool, level: 'L0', output: rendered });
      recordLedger(actionLedger, { level: 'L0', actionType: 'skill.summarize_template', decision: 'allow', targetSummary: step.id });
      continue;
    }
    if (SKILL_READ_STEPS.includes(step.tool)) {
      if (typeof toolRunner !== 'function') {
        return { ok: false, code: SKILL_CODES.stepFailed, failedStep: step.id, executedSteps, previews };
      }
      let output;
      try {
        output = await toolRunner(step.tool, args, Object.fromEntries(outputs));
      } catch {
        return { ok: false, code: SKILL_CODES.stepFailed, failedStep: step.id, executedSteps, previews };
      }
      outputs.set(step.id, output);
      executedSteps.push({ id: step.id, tool: step.tool, level: 'L0', output });
      recordLedger(actionLedger, { level: 'L0', actionType: 'skill.' + step.tool, decision: 'allow', targetSummary: step.id });
      continue;
    }
    if (SKILL_PROPOSE_STEPS.includes(step.tool)) {
      // 提案步骤绝不调用 toolRunner：只生成 L2 只读预览卡片，等待人工确认。
      previews.push({
        id: step.id,
        kind: 'proposal-preview',
        tool: step.tool,
        args: safeRenderArgs(args, outputs),
        requiresConfirmation: true,
        level: 'L2',
      });
      recordLedger(actionLedger, { level: 'L1', actionType: 'skill.' + step.tool, decision: 'preview', targetSummary: step.id });
      continue;
    }
    return { ok: false, code: SKILL_CODES.unsafeStep, failedStep: step.id, executedSteps, previews };
  }
  return { ok: true, skillHash: plan.skillHash, executedSteps, previews };
}
